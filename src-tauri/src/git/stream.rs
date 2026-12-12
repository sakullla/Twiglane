//! R6：流式 Git 读取、单任务取消与进度通道基础设施。
//!
//! 现有 runner 全量缓冲输出（8 MiB / 120 s 上限），无法支撑超大区间。这里提供：
//! - [`run_git_streaming`]：逐块读取 stdout、按分隔符切记录回调，不累积全部输出；stderr 只保留
//!   前 64 KiB；没有总输出上限；超时为「空闲超时」（默认 60 s 无输出即失败）+ 可选总时长上限；
//!   必须在调度器的独立「长读」通道（并发 1，[`GitScheduler::long_read`]）内调用，不占普通读槽、
//!   不持写锁。
//! - 任务登记表：`jobId → 取消令牌`；[`cancel_job`] 取消即终止子进程。
//! - 进度节流 [`ProgressThrottle`]：每 1000 条或 200 ms 回报一次。
//!
//! [`GitScheduler::long_read`]: crate::git::schedule::GitScheduler::long_read

use std::collections::HashMap;
use std::ffi::OsString;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use crate::error::AppError;
use crate::git::ops::{canonical_existing, repo_key, validate_input_path, Backend};
use crate::git::runner::{apply_noninteractive, ProcessOutput, RunnerError};
use crate::git::schedule::{runner_error, LongReadGuard};
use crate::model::GitActivityKind;
use crate::shutdown::Shutdown;

/// `jobId` 的长度上限：前端生成的短标识（如 UUID 或 `changelog-<n>`）。
pub const MAX_JOB_ID_LEN: usize = 64;
/// 默认空闲超时：这么久没有任何 stdout 输出即判定卡死。
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// stderr 只保留前这么多字节（其余照常读走丢弃，避免管道写满卡住子进程）。
pub const STDERR_LIMIT: usize = 64 * 1024;
/// 单条记录的上限：超过即视为输出异常（正常的提交元数据、路径远小于此）。
pub const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;
/// 进度回报节奏：每这么多条或每 [`PROGRESS_INTERVAL`] 一次。
pub const PROGRESS_EVERY: u64 = 1_000;
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

const READ_CHUNK_BYTES: usize = 64 * 1024;

/// 校验前端给出的任务标识：1–64 个 ASCII 字母、数字、下划线或连字符。
pub fn validate_job_id(job_id: &str) -> Result<(), AppError> {
    let valid = !job_id.is_empty()
        && job_id.len() <= MAX_JOB_ID_LEN
        && job_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    if valid {
        Ok(())
    } else {
        Err(AppError::new("invalid_job", "任务标识无效，没有执行。"))
    }
}

static JOBS: LazyLock<Mutex<HashMap<String, Shutdown>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn jobs() -> std::sync::MutexGuard<'static, HashMap<String, Shutdown>> {
    JOBS.lock().unwrap_or_else(|error| error.into_inner())
}

/// 一个在途长任务的取消令牌。登记过的任务在句柄释放时自动注销。
pub struct JobHandle {
    id: Option<String>,
    token: Shutdown,
}

impl JobHandle {
    /// 以 `jobId` 登记任务；同一标识已有任务在运行时拒绝（避免两次导出互相取消）。
    pub fn register(job_id: &str) -> Result<Self, AppError> {
        validate_job_id(job_id)?;
        let mut jobs = jobs();
        if jobs.contains_key(job_id) {
            return Err(AppError::new(
                "job_running",
                "同一任务正在进行，没有重复启动。",
            ));
        }
        let token = Shutdown::new();
        jobs.insert(job_id.to_string(), token.clone());
        Ok(Self {
            id: Some(job_id.to_string()),
            token,
        })
    }

    /// 没有 `jobId` 的任务（例如远端 agent 内部调用）：只能随应用关闭而停止。
    pub fn anonymous() -> Self {
        Self {
            id: None,
            token: Shutdown::new(),
        }
    }

    /// `jobId` 可选：给出时登记，否则匿名。
    pub fn optional(job_id: Option<&str>) -> Result<Self, AppError> {
        match job_id {
            Some(id) => Self::register(id),
            None => Ok(Self::anonymous()),
        }
    }

    pub fn token(&self) -> &Shutdown {
        &self.token
    }

    /// 已取消时返回 `cancelled`，供阶段之间检查。
    pub fn check(&self) -> Result<(), AppError> {
        if self.token.is_cancelled() {
            Err(cancelled_error())
        } else {
            Ok(())
        }
    }
}

impl Drop for JobHandle {
    fn drop(&mut self) {
        // `register` 保证句柄释放前同名任务不会被再次登记，按名移除即是移除自己。
        if let Some(id) = self.id.take() {
            jobs().remove(&id);
        }
    }
}

pub(crate) fn cancelled_error() -> AppError {
    AppError::new("cancelled", "任务已取消，没有留下不完整的结果。")
}

/// 取消一个在途的长任务（变更日志导出、区间文件分页）。
///
/// 返回 `true` 表示找到该任务并已发出取消；任务已结束或不存在时返回 `false`（不是错误）。
pub fn cancel_job(job_id: &str) -> Result<bool, AppError> {
    validate_job_id(job_id)?;
    match jobs().get(job_id) {
        Some(token) => {
            token.cancel();
            Ok(true)
        }
        None => Ok(false),
    }
}

/// 流式读取的选项。
#[derive(Debug, Clone)]
pub struct StreamOptions {
    /// 记录分隔符（NUL、RS 等）。
    pub delimiter: u8,
    /// 这么久没有 stdout 输出即失败。
    pub idle_timeout: Duration,
    /// 可选的总时长上限。
    pub total_timeout: Option<Duration>,
    /// 单条记录的上限。
    pub max_record_bytes: usize,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            delimiter: 0,
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
            total_timeout: None,
            max_record_bytes: MAX_RECORD_BYTES,
        }
    }
}

impl StreamOptions {
    pub fn delimited(delimiter: u8) -> Self {
        Self {
            delimiter,
            ..Self::default()
        }
    }
}

/// 流式读取的结果：只有退出码、stderr 片段与计数，stdout 已全部交给回调。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamOutput {
    pub exit_code: i32,
    pub stderr: Vec<u8>,
    /// 回调要求提前停止（子进程已被终止，退出码没有意义）。
    pub stopped: bool,
    pub records: u64,
    pub stdout_bytes: u64,
}

impl StreamOutput {
    /// 正常读完且退出码为 0。提前停止也算成功（调用方已拿到需要的内容）。
    pub fn succeeded(&self) -> bool {
        self.stopped || self.exit_code == 0
    }

    fn as_process_output(&self) -> ProcessOutput {
        ProcessOutput {
            exit_code: self.exit_code,
            stdout: Vec::new(),
            stderr: self.stderr.clone(),
            stdout_truncated: self.stopped,
        }
    }
}

/// 把 stdout 按分隔符切成记录；跨块的半条记录暂存，不累积已处理的输出。
struct RecordSplitter {
    delimiter: u8,
    pending: Vec<u8>,
    limit: usize,
}

impl RecordSplitter {
    fn new(delimiter: u8, limit: usize) -> Self {
        Self {
            delimiter,
            pending: Vec::new(),
            limit,
        }
    }

    /// 送入一块输出，逐条回调。返回 `Break` 表示回调要求停止。
    fn feed<F>(
        &mut self,
        mut chunk: &[u8],
        records: &mut u64,
        on_record: &mut F,
    ) -> Result<ControlFlow<()>, RunnerError>
    where
        F: FnMut(&[u8]) -> ControlFlow<()>,
    {
        while let Some(position) = chunk.iter().position(|byte| *byte == self.delimiter) {
            let flow = if self.pending.is_empty() {
                on_record(&chunk[..position])
            } else {
                self.pending.extend_from_slice(&chunk[..position]);
                let flow = on_record(&self.pending);
                self.pending.clear();
                flow
            };
            *records += 1;
            chunk = &chunk[position + 1..];
            if flow.is_break() {
                return Ok(ControlFlow::Break(()));
            }
        }
        if self.pending.len() + chunk.len() > self.limit {
            return Err(RunnerError::OutputLimit);
        }
        self.pending.extend_from_slice(chunk);
        // 大块之后把缓冲还给系统，避免一条超长记录之后长期占着内存。
        if self.pending.is_empty() && self.pending.capacity() > READ_CHUNK_BYTES * 4 {
            self.pending.shrink_to(READ_CHUNK_BYTES);
        }
        Ok(ControlFlow::Continue(()))
    }

    /// 输出结束：末尾没有分隔符的最后一条也交给回调。
    fn finish<F>(&mut self, records: &mut u64, on_record: &mut F) -> ControlFlow<()>
    where
        F: FnMut(&[u8]) -> ControlFlow<()>,
    {
        if self.pending.is_empty() {
            return ControlFlow::Continue(());
        }
        let last = std::mem::take(&mut self.pending);
        *records += 1;
        on_record(&last)
    }
}

/// 读 stderr：保留前 `limit` 字节，其余读走丢弃。
async fn drain_capped<R>(mut reader: R, limit: usize) -> Result<Vec<u8>, RunnerError>
where
    R: AsyncRead + Unpin,
{
    let mut kept = Vec::new();
    let mut chunk = [0_u8; 8192];
    loop {
        let read = reader
            .read(&mut chunk)
            .await
            .map_err(|error| RunnerError::Io(error.to_string()))?;
        if read == 0 {
            return Ok(kept);
        }
        let room = limit.saturating_sub(kept.len());
        kept.extend_from_slice(&chunk[..read.min(room)]);
    }
}

/// 一次流式进程运行的请求（与具体 Git 无关，便于测试）。
pub(crate) struct StreamRequest<'a> {
    pub program: &'a Path,
    pub args: &'a [OsString],
    pub extra_env: &'a [(OsString, OsString)],
    pub shutdown: &'a Shutdown,
    pub cancel: &'a Shutdown,
    pub options: &'a StreamOptions,
}

/// 运行一个进程并流式切分 stdout。取消、超时、回调停止时都会终止并回收子进程。
pub(crate) async fn stream_process<F>(
    request: StreamRequest<'_>,
    mut on_record: F,
) -> Result<StreamOutput, RunnerError>
where
    F: FnMut(&[u8]) -> ControlFlow<()>,
{
    if request.shutdown.is_cancelled() || request.cancel.is_cancelled() {
        return Err(RunnerError::Cancelled);
    }
    let mut command = Command::new(request.program);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command
        .args(request.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in request.extra_env {
        command.env(key, value);
    }
    apply_noninteractive(&mut command, request.extra_env);
    let mut child = command
        .spawn()
        .map_err(|error| RunnerError::Spawn(error.to_string()))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| RunnerError::Io("缺少 stdout".into()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| RunnerError::Io("缺少 stderr".into()))?;
    let mut stderr_read = Box::pin(drain_capped(stderr, STDERR_LIMIT));
    let mut stderr_buf: Option<Vec<u8>> = None;
    let mut splitter = RecordSplitter::new(request.options.delimiter, request.options.max_record_bytes);
    let mut buffer = vec![0_u8; READ_CHUNK_BYTES];
    let mut records = 0_u64;
    let mut stdout_bytes = 0_u64;
    let mut stdout_done = false;
    let mut stopped = false;
    let idle = tokio::time::sleep(request.options.idle_timeout);
    tokio::pin!(idle);
    let total = async {
        match request.options.total_timeout {
            Some(limit) => tokio::time::sleep(limit).await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(total);
    let mut failure: Option<RunnerError> = None;
    while !(stdout_done && stderr_buf.is_some()) {
        tokio::select! {
            biased;
            _ = request.shutdown.cancelled() => failure = Some(RunnerError::Cancelled),
            _ = request.cancel.cancelled() => failure = Some(RunnerError::Cancelled),
            _ = &mut total => failure = Some(RunnerError::Timeout),
            _ = &mut idle, if !stdout_done => failure = Some(RunnerError::Timeout),
            read = stdout.read(&mut buffer), if !stdout_done => match read {
                Ok(0) => {
                    stdout_done = true;
                    if splitter.finish(&mut records, &mut on_record).is_break() {
                        stopped = true;
                    }
                }
                Ok(read) => {
                    stdout_bytes += read as u64;
                    idle.as_mut().reset(tokio::time::Instant::now() + request.options.idle_timeout);
                    match splitter.feed(&buffer[..read], &mut records, &mut on_record) {
                        Ok(ControlFlow::Continue(())) => {
                            // 回调可能耗时较久：处理完一块后立即响应取消。
                            if request.cancel.is_cancelled() || request.shutdown.is_cancelled() {
                                failure = Some(RunnerError::Cancelled);
                            }
                        }
                        Ok(ControlFlow::Break(())) => {
                            stopped = true;
                            stdout_done = true;
                            let _ = child.start_kill();
                        }
                        Err(error) => failure = Some(error),
                    }
                }
                Err(error) => failure = Some(RunnerError::Io(error.to_string())),
            },
            result = &mut stderr_read, if stderr_buf.is_none() => match result {
                Ok(bytes) => stderr_buf = Some(bytes),
                Err(error) => failure = Some(error),
            },
        }
        if let Some(error) = failure.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(error);
        }
    }
    drop(stdout);
    let status = tokio::select! {
        biased;
        _ = request.shutdown.cancelled() => None,
        _ = request.cancel.cancelled(), if !stopped => None,
        status = child.wait() => Some(status),
    };
    let status = match status {
        Some(status) => status.map_err(|error| RunnerError::Io(error.to_string()))?,
        None => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(RunnerError::Cancelled);
        }
    };
    Ok(StreamOutput {
        exit_code: status.code().unwrap_or(-1),
        stderr: stderr_buf.unwrap_or_default(),
        stopped,
        records,
        stdout_bytes,
    })
}

/// 在长读通道内流式运行一条 Git 读命令，逐条记录回调。
///
/// - `lane`：调用方已通过 `scheduler.long_read` 占用的长读通道（并发 1，不持写锁）；
/// - `job`：任务取消令牌，`cancel_job(jobId)` 后子进程被终止并返回 `cancelled`；
/// - 回调返回 `Break` 时提前停止（结果 `stopped = true`），不算失败。
///
/// 输出没有总量上限；单条记录超过 `max_record_bytes` 返回 `output_limit`。
#[allow(clippy::too_many_arguments)]
pub async fn run_git_streaming<F>(
    backend: &Backend,
    _lane: &LongReadGuard<'_>,
    job: &JobHandle,
    root: &Path,
    program: &Path,
    args: Vec<OsString>,
    options: &StreamOptions,
    on_record: F,
) -> Result<StreamOutput, AppError>
where
    F: FnMut(&[u8]) -> ControlFlow<()>,
{
    let shutdown = backend.scheduler.shutdown_token();
    let started = Instant::now();
    let result = stream_process(
        StreamRequest {
            program,
            args: &args,
            extra_env: backend.scheduler.extra_env(),
            shutdown: &shutdown,
            cancel: job.token(),
            options,
        },
        on_record,
    )
    .await;
    let logged = result.as_ref().map(StreamOutput::as_process_output).map_err(Clone::clone);
    backend.scheduler.activity().record_outcome(
        &repo_key(root),
        GitActivityKind::Read,
        &args,
        started.elapsed(),
        &logged,
    );
    result.map_err(|error| match error {
        RunnerError::Cancelled => cancelled_error(),
        RunnerError::Timeout => AppError::new(
            "timeout",
            "Git 长时间没有输出，已停止读取，没有留下不完整的结果。",
        ),
        RunnerError::OutputLimit => AppError::new(
            "output_limit",
            "Git 输出中有一条记录过大，已停止读取。",
        ),
        other => runner_error(other),
    })
}

/// 按「每 1000 条或 200 ms」节流进度回报。
pub struct ProgressThrottle {
    last_at: Instant,
    last_done: u64,
}

impl ProgressThrottle {
    pub fn new() -> Self {
        Self {
            last_at: Instant::now(),
            last_done: 0,
        }
    }

    /// 是否应在 `done` 时回报一次；返回 `true` 时内部已记下这次回报。
    pub fn due(&mut self, done: u64) -> bool {
        if done.saturating_sub(self.last_done) >= PROGRESS_EVERY
            || (done > self.last_done && self.last_at.elapsed() >= PROGRESS_INTERVAL)
        {
            self.last_done = done;
            self.last_at = Instant::now();
            true
        } else {
            false
        }
    }
}

impl Default for ProgressThrottle {
    fn default() -> Self {
        Self::new()
    }
}

// ----- 长任务共用的仓库与提交辅助 -----

/// 仓库根：规范化的绝对路径，且含 `.git`。
pub(crate) fn repo_root(path: &str) -> Result<PathBuf, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    if !root.join(".git").exists() {
        return Err(AppError::new(
            "not_repository",
            "该目录不是 Git 仓库，未执行此操作。",
        ));
    }
    Ok(root)
}

/// 只读 Git 命令的公共前缀：路径按原样输出、字面路径规格、不抢可选锁。
pub(crate) fn read_prefix(root: &Path) -> Vec<OsString> {
    vec![
        OsString::from("-c"),
        OsString::from("core.quotePath=false"),
        OsString::from("--literal-pathspecs"),
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
        OsString::from("--no-optional-locks"),
    ]
}

/// 端点的用户输入（标签名、分支、提交哈希）：不允许以 `-` 开头、空白或控制字符。
pub(crate) fn validate_revision(rev: &str) -> Result<String, AppError> {
    let trimmed = rev.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > 256
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(AppError::new(
            "invalid_revision",
            "区间端点无效，未读取仓库。",
        ));
    }
    Ok(trimmed.to_string())
}

fn is_oid(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// 把端点固定为提交 oid：之后的所有读取都用 oid，生成期间仓库变化不影响结果。
pub(crate) async fn resolve_commit(
    backend: &Backend,
    root: &Path,
    git: &Path,
    rev: &str,
) -> Result<String, AppError> {
    let rev = validate_revision(rev)?;
    let mut args = read_prefix(root);
    args.extend([
        OsString::from("rev-parse"),
        OsString::from("--verify"),
        OsString::from("--quiet"),
        OsString::from("--end-of-options"),
        OsString::from(format!("{rev}^{{commit}}")),
    ]);
    let output = crate::git::ops::run_git(
        backend,
        &repo_key(root),
        crate::git::schedule::JobKind::Read,
        crate::git::schedule::internal_request_id(),
        git.to_path_buf(),
        args,
        None,
    )
    .await?
    .output;
    let oid = String::from_utf8_lossy(&output.stdout).trim().to_ascii_lowercase();
    if output.exit_code != 0 || !is_oid(&oid) {
        return Err(AppError::new(
            "commit_missing",
            format!("找不到区间端点「{rev}」对应的提交，请刷新后重试。"),
        ));
    }
    Ok(oid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_ids_are_short_tokens() {
        assert!(validate_job_id("changelog-1").is_ok());
        assert!(validate_job_id("a_B-9").is_ok());
        for bad in ["", "has space", "slash/1", "x".repeat(65).as_str(), "中文"] {
            assert_eq!(validate_job_id(bad).unwrap_err().code, "invalid_job", "{bad}");
        }
    }

    #[test]
    fn job_registry_cancels_and_unregisters() {
        assert!(!cancel_job("registry-missing").unwrap());
        let handle = JobHandle::register("registry-a").unwrap();
        assert_eq!(
            JobHandle::register("registry-a").err().unwrap().code,
            "job_running"
        );
        assert!(!handle.token().is_cancelled());
        assert!(cancel_job("registry-a").unwrap());
        assert!(handle.token().is_cancelled());
        assert_eq!(handle.check().unwrap_err().code, "cancelled");
        drop(handle);
        assert!(!cancel_job("registry-a").unwrap());
        // 释放后可再次登记，新任务不继承旧的取消状态。
        let again = JobHandle::register("registry-a").unwrap();
        assert!(!again.token().is_cancelled());
        assert!(JobHandle::anonymous().check().is_ok());
        assert_eq!(cancel_job("bad id").unwrap_err().code, "invalid_job");
    }

    #[test]
    fn splitter_handles_records_across_chunks_and_trailing_record() {
        let mut splitter = RecordSplitter::new(0, 1024);
        let mut seen = Vec::new();
        let mut records = 0;
        let mut collect = |record: &[u8]| {
            seen.push(String::from_utf8_lossy(record).into_owned());
            ControlFlow::Continue(())
        };
        assert!(splitter.feed(b"ab\0c", &mut records, &mut collect).unwrap().is_continue());
        assert!(splitter.feed(b"d\0\0e", &mut records, &mut collect).unwrap().is_continue());
        assert!(splitter.finish(&mut records, &mut collect).is_continue());
        assert_eq!(seen, ["ab", "cd", "", "e"]);
        assert_eq!(records, 4);

        let mut splitter = RecordSplitter::new(b'\n', 4);
        assert_eq!(
            splitter.feed(b"toolong", &mut records, &mut |_: &[u8]| ControlFlow::Continue(())),
            Err(RunnerError::OutputLimit)
        );

        let mut splitter = RecordSplitter::new(b'\n', 1024);
        let mut taken = 0;
        let flow = splitter
            .feed(b"1\n2\n3\n", &mut records, &mut |_: &[u8]| {
                taken += 1;
                if taken == 2 {
                    ControlFlow::Break(())
                } else {
                    ControlFlow::Continue(())
                }
            })
            .unwrap();
        assert!(flow.is_break());
        assert_eq!(taken, 2);
    }

    #[test]
    fn throttle_reports_every_thousand_or_interval() {
        let mut throttle = ProgressThrottle::new();
        assert!(!throttle.due(1));
        assert!(throttle.due(1_000));
        assert!(!throttle.due(1_500));
        assert!(throttle.due(2_000));
        std::thread::sleep(PROGRESS_INTERVAL + Duration::from_millis(20));
        assert!(throttle.due(2_001));
        // 没有新进展时不重复回报。
        std::thread::sleep(PROGRESS_INTERVAL + Duration::from_millis(20));
        assert!(!throttle.due(2_001));
    }

    #[test]
    fn revisions_reject_options_and_ranges() {
        assert_eq!(validate_revision(" v1.0 ").unwrap(), "v1.0");
        for bad in ["", "-x", "--output=/tmp/x", "a..b", "a b", "a\nb"] {
            assert_eq!(validate_revision(bad).unwrap_err().code, "invalid_revision", "{bad}");
        }
    }

    fn python() -> PathBuf {
        std::env::var_os("PYTHON")
            .map(PathBuf::from)
            .or_else(|| {
                ["python3", "python"].iter().find_map(|name| {
                    std::env::var_os("PATH").and_then(|path| {
                        std::env::split_paths(&path).find_map(|dir| {
                            let candidate =
                                dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
                            candidate.is_file().then_some(candidate)
                        })
                    })
                })
            })
            .expect("需要 Python 来验证流式读取")
    }

    async fn stream_python(
        script: &str,
        extra: &[OsString],
        cancel: &Shutdown,
        options: &StreamOptions,
        on_record: impl FnMut(&[u8]) -> ControlFlow<()>,
    ) -> Result<StreamOutput, RunnerError> {
        let program = python();
        let mut args = vec![OsString::from("-c"), OsString::from(script)];
        args.extend(extra.iter().cloned());
        let shutdown = Shutdown::new();
        stream_process(
            StreamRequest {
                program: &program,
                args: &args,
                extra_env: &[],
                shutdown: &shutdown,
                cancel,
                options,
            },
            on_record,
        )
        .await
    }

    #[tokio::test]
    async fn streams_far_more_than_the_buffered_limit_without_accumulating() {
        // 约 24 MiB 输出：远超 runner 的 8 MiB 缓冲上限，逐条回调、只计数。
        let script = "import sys\nline = b'x' * 250 + b'\\n'\nw = sys.stdout.buffer\nfor _ in range(100000): w.write(line)\nsys.stderr.write('e' * 200000)\n";
        let mut count = 0_u64;
        let output = stream_python(
            script,
            &[],
            &Shutdown::new(),
            &StreamOptions::delimited(b'\n'),
            |record| {
                assert_eq!(record.len(), 250);
                count += 1;
                ControlFlow::Continue(())
            },
        )
        .await
        .unwrap();
        assert_eq!(count, 100_000);
        assert_eq!(output.records, 100_000);
        assert_eq!(output.exit_code, 0);
        assert!(!output.stopped);
        // stderr 只保留上限内的部分，但读完了（子进程没有被写满的管道卡住）。
        assert_eq!(output.stderr.len(), STDERR_LIMIT);
    }

    #[tokio::test]
    async fn breaking_from_the_callback_stops_the_child() {
        let script = "import sys, time\nfor i in range(10):\n    sys.stdout.write(f'{i}\\n'); sys.stdout.flush()\ntime.sleep(30)\n";
        let started = Instant::now();
        let mut seen = 0;
        let output = stream_python(
            script,
            &[],
            &Shutdown::new(),
            &StreamOptions::delimited(b'\n'),
            |_| {
                seen += 1;
                if seen == 3 {
                    ControlFlow::Break(())
                } else {
                    ControlFlow::Continue(())
                }
            },
        )
        .await
        .unwrap();
        assert!(output.stopped);
        assert!(output.succeeded());
        assert_eq!(seen, 3);
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[tokio::test]
    async fn cancelling_a_job_kills_the_child_process() {
        let dir = crate::test_support::TempDir::new("stream-cancel");
        let marker = dir.path().join("still-alive");
        // 子进程先输出一条，再睡 3 秒后写标记文件：被终止则标记永远不会出现。
        let script = "import sys, time, pathlib\nsys.stdout.buffer.write(b'started\\n'); sys.stdout.flush()\ntime.sleep(3)\npathlib.Path(sys.argv[1]).write_text('alive')\nsys.stdout.buffer.write(b'late\\n')\n";
        let job = JobHandle::register("stream-cancel-test").unwrap();
        let started = Instant::now();
        let mut first = true;
        let result = stream_python(
            script,
            &[marker.as_os_str().to_os_string()],
            job.token(),
            &StreamOptions::delimited(b'\n'),
            |record| {
                assert_eq!(record, b"started");
                if first {
                    first = false;
                    assert!(cancel_job("stream-cancel-test").unwrap());
                }
                ControlFlow::Continue(())
            },
        )
        .await;
        assert_eq!(result, Err(RunnerError::Cancelled));
        assert!(started.elapsed() < Duration::from_secs(3));
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert!(!marker.exists(), "取消后子进程仍在运行");
    }

    #[tokio::test]
    async fn idle_timeout_stops_a_silent_child() {
        // Windows 上 Python 启动可能接近 1 秒：空闲超时取 3 秒，持续输出的进程总时长超过它。
        let options = StreamOptions {
            idle_timeout: Duration::from_secs(3),
            ..StreamOptions::delimited(b'\n')
        };
        let started = Instant::now();
        let result = stream_python(
            "import sys, time\nsys.stdout.write('a\\n'); sys.stdout.flush()\ntime.sleep(30)\n",
            &[],
            &Shutdown::new(),
            &options,
            |_| ControlFlow::Continue(()),
        )
        .await;
        assert_eq!(result, Err(RunnerError::Timeout));
        assert!(started.elapsed() < Duration::from_secs(15));

        // 持续有输出时不触发空闲超时，即使总时长超过空闲超时。
        let output = stream_python(
            "import sys, time\nfor i in range(10):\n    sys.stdout.write('a\\n'); sys.stdout.flush(); time.sleep(0.5)\n",
            &[],
            &Shutdown::new(),
            &options,
            |_| ControlFlow::Continue(()),
        )
        .await
        .unwrap();
        assert_eq!(output.records, 10);

        let options = StreamOptions {
            total_timeout: Some(Duration::from_millis(300)),
            ..StreamOptions::delimited(b'\n')
        };
        let result = stream_python(
            "import sys, time\nwhile True:\n    sys.stdout.write('a\\n'); sys.stdout.flush(); time.sleep(0.05)\n",
            &[],
            &Shutdown::new(),
            &options,
            |_| ControlFlow::Continue(()),
        )
        .await;
        assert_eq!(result, Err(RunnerError::Timeout));
    }

    #[tokio::test]
    async fn long_read_lane_is_exclusive_and_cancellable_while_queued() {
        let fixture = crate::test_support::git_fixture("stream-lane");
        let backend = fixture.backend();
        let first_job = JobHandle::anonymous();
        let held = backend.scheduler.long_read(9_001, first_job.token()).await.unwrap();
        // 同一请求 id 不能重复进入。
        let duplicate = JobHandle::anonymous();
        assert_eq!(
            backend.scheduler.long_read(9_001, duplicate.token()).await.err().unwrap().code,
            "duplicate"
        );
        // 第二个长读排队等待；取消它的任务后立即返回 cancelled。
        let queued = JobHandle::register("stream-lane-queued").unwrap();
        let waiting = backend.scheduler.long_read(9_002, queued.token());
        tokio::pin!(waiting);
        assert!(tokio::time::timeout(Duration::from_millis(150), &mut waiting).await.is_err());
        assert!(cancel_job("stream-lane-queued").unwrap());
        assert_eq!(waiting.await.err().unwrap().code, "cancelled");
        drop(held);
        // 释放后下一个长读立即获得通道。
        let next = JobHandle::anonymous();
        let lane = tokio::time::timeout(
            Duration::from_secs(5),
            backend.scheduler.long_read(9_003, next.token()),
        )
        .await
        .unwrap()
        .unwrap();
        drop(lane);
    }
}
