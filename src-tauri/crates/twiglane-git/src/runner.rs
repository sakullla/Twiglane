use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::shutdown::Shutdown;

pub(crate) const MAX_GIT_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const DEFAULT_GIT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessOutput {
    pub exit_code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunnerError {
    Spawn(String),
    Io(String),
    Timeout,
    OutputLimit,
    Cancelled,
}

pub struct RunRequest {
    pub program: PathBuf,
    pub args: Vec<std::ffi::OsString>,
    pub directory: Option<Arc<PinnedDirectory>>,
    pub extra_env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    pub timeout: Duration,
    pub output_limit: usize,
    pub shutdown: Arc<Shutdown>,
    pub cancel: Option<Arc<Shutdown>>,
    pub(crate) clone_task: Option<Arc<super::clone_task::Task>>,
    pub stdin: Option<Vec<u8>>,
    /// When set, stdout stops at `output_limit` and the process is killed instead of failing.
    pub truncate_stdout: bool,
}

/// Keeps Git's working directory bound to the selected directory during provisioning.
pub struct PinnedDirectory {
    path: PathBuf,
    #[cfg(unix)]
    handle: Arc<File>,
    #[cfg(windows)]
    _handles: Vec<File>,
}

impl PinnedDirectory {
    #[cfg(unix)]
    #[allow(dead_code)] // Opened by the Agent.
    pub fn open(path: &Path) -> io::Result<Self> {
        use std::os::unix::fs::OpenOptionsExt;

        let handle = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(path)?;
        Ok(Self { path: path.to_owned(), handle: Arc::new(handle) })
    }

    #[cfg(windows)]
    #[allow(dead_code)] // Opened by the Agent.
    pub fn open(path: &Path) -> io::Result<Self> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use windows::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
        };

        // Pin the ancestors too so that the absolute path used by CreateProcess
        // remains bound even while the Git child is starting.
        let mut ancestors: Vec<_> = path.ancestors().collect();
        ancestors.reverse();
        let mut handles = Vec::with_capacity(ancestors.len());
        for ancestor in ancestors {
            let access = if ancestor == path { FILE_LIST_DIRECTORY } else { FILE_TRAVERSE };
            let file = OpenOptions::new()
                // Listing or traversal access participates in Windows sharing checks.
                .access_mode(access.0 | FILE_READ_ATTRIBUTES.0)
                .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0 | FILE_FLAG_OPEN_REPARSE_POINT.0)
                .open(ancestor)?;
            let attributes = file.metadata()?.file_attributes();
            if attributes & (FILE_ATTRIBUTE_DIRECTORY.0 | FILE_ATTRIBUTE_REPARSE_POINT.0) != FILE_ATTRIBUTE_DIRECTORY.0 {
                return Err(io::Error::other("working directory must not be a reparse point"));
            }
            handles.push(file);
        }
        Ok(Self { path: path.to_owned(), _handles: handles })
    }

    #[cfg(unix)]
    pub fn check(&self) -> io::Result<()> {
        use std::os::unix::fs::MetadataExt;

        let current = std::fs::symlink_metadata(&self.path)?;
        let pinned = self.handle.metadata()?;
        if !current.is_dir() || (current.dev(), current.ino()) != (pinned.dev(), pinned.ino()) {
            return Err(io::Error::other("working directory changed"));
        }
        Ok(())
    }

    #[cfg(windows)]
    #[allow(dead_code)] // The Agent uses the same check on both platforms.
    pub fn check(&self) -> io::Result<()> {
        // The directory and every ancestor were opened without FILE_SHARE_DELETE.
        Ok(())
    }

    #[cfg(unix)]
    fn apply(&self, command: &mut Command) -> io::Result<()> {
        use std::os::fd::AsRawFd;

        self.check()?;
        let handle = Arc::clone(&self.handle);
        // The Arc keeps the descriptor open until the child calls fchdir. The
        // child only performs fchdir and reads errno before exec.
        unsafe {
            command.pre_exec(move || {
                if libc::fchdir(handle.as_raw_fd()) == -1 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        Ok(())
    }

    #[cfg(windows)]
    fn apply(&self, command: &mut Command) -> io::Result<()> {
        command.current_dir(&self.path);
        Ok(())
    }
}

pub trait ProcessRunner: Send + Sync {
    fn run(
        &self,
        request: RunRequest,
    ) -> impl std::future::Future<Output = Result<ProcessOutput, RunnerError>> + Send;
}

#[derive(Clone)]
pub struct RealRunner {
    pub timeout: Duration,
    pub output_limit: usize,
    pub extra_env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
}

impl Default for RealRunner {
    fn default() -> Self {
        Self {
            timeout: DEFAULT_GIT_TIMEOUT,
            output_limit: MAX_GIT_OUTPUT_BYTES,
            extra_env: Vec::new(),
        }
    }
}

impl RealRunner {
    pub(crate) fn base_request(
        &self,
        program: PathBuf,
        args: Vec<std::ffi::OsString>,
        shutdown: Arc<Shutdown>,
    ) -> RunRequest {
        RunRequest {
            program,
            args,
            directory: None,
            extra_env: self.extra_env.clone(),
            timeout: self.timeout,
            output_limit: self.output_limit,
            shutdown,
            cancel: None,
            clone_task: None,
            stdin: None,
            truncate_stdout: false,
        }
    }
}

impl ProcessRunner for RealRunner {
    async fn run(&self, request: RunRequest) -> Result<ProcessOutput, RunnerError> {
        run_process(request).await
    }
}

pub(crate) const SSH_BATCH_COMMAND: &str = "ssh -o BatchMode=yes";

pub(crate) fn apply_noninteractive(
    command: &mut Command,
    extra_env: &[(std::ffi::OsString, std::ffi::OsString)],
) {
    let overridden = |name: &str| extra_env.iter().any(|(key, _)| key == name);
    command.env("GIT_TERMINAL_PROMPT", "0");
    // 错误分类按英文提示识别。只换提示语言，不动 LC_ALL，免得改变钩子和外部工具的字符编码。
    if !overridden("LANGUAGE") {
        command.env("LANGUAGE", "en");
    }
    if !overridden("GCM_INTERACTIVE") {
        command.env("GCM_INTERACTIVE", "Never");
    }
    let ssh_overridden = overridden("GIT_SSH_COMMAND") || overridden("GIT_SSH");
    let ssh_inherited =
        std::env::var_os("GIT_SSH_COMMAND").is_some() || std::env::var_os("GIT_SSH").is_some();
    if !ssh_overridden && !ssh_inherited {
        command.env("GIT_SSH_COMMAND", SSH_BATCH_COMMAND);
    }
}

pub(crate) async fn run_process(request: RunRequest) -> Result<ProcessOutput, RunnerError> {
    if request.shutdown.is_cancelled()
        || request
            .cancel
            .as_ref()
            .is_some_and(|cancel| cancel.is_cancelled())
    {
        return Err(RunnerError::Cancelled);
    }
    let mut command = Command::new(&request.program);
    if let Some(directory) = &request.directory {
        directory.apply(&mut command).map_err(|error| RunnerError::Spawn(error.to_string()))?;
    }
    // Git runs behind the desktop UI. Piped output alone does not prevent
    // Windows from creating a console for every status/diff/refresh process.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command
        .args(&request.args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if request.stdin.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    for (key, value) in &request.extra_env {
        command.env(key, value);
    }
    apply_noninteractive(&mut command, &request.extra_env);
    let cloning = request.clone_task.is_some();
    if cloning {
        command.env("LC_ALL", "C");
        #[cfg(unix)]
        command.process_group(0);
    }
    #[cfg(windows)]
    let job = cloning.then(crate::job_object::JobObject::create).transpose()
        .map_err(|error| RunnerError::Spawn(error.to_string()))?;
    let mut child = command
        .spawn()
        .map_err(|error| RunnerError::Spawn(error.to_string()))?;
    #[cfg(windows)]
    if let Some(job) = &job {
        let assigned = child.raw_handle().ok_or_else(|| io::Error::other("无法关联克隆进程"))
            // SAFETY: child 在本作用域内持有这个进程句柄。
            .and_then(|handle| unsafe { job.assign(handle) });
        if let Err(error) = assigned {
            let _ = child.kill().await;
            return Err(RunnerError::Spawn(error.to_string()));
        }
    }
    // batch-check 一边读对象名一边输出结果。输入和输出必须同时推进，
    // 否则两边的管道填满后互相等待，且 stdin 写入也绕过了超时和取消。
    let stdin = child.stdin.take();
    let mut stdin_write = Some(Box::pin(async move {
        if let Some(bytes) = request.stdin {
            let mut stdin = stdin.ok_or_else(|| RunnerError::Io("缺少 stdin".into()))?;
            stdin
                .write_all(&bytes)
                .await
                .map_err(|error| RunnerError::Io(error.to_string()))?;
        }
        Ok::<(), RunnerError>(())
    }));
    let mut stdin_result = None;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| RunnerError::Io("缺少 stdout".into()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| RunnerError::Io("缺少 stderr".into()))?;
    let mut stdout_read = Box::pin(read_capped(
        stdout,
        request.output_limit,
        request.truncate_stdout,
        None,
    ));
    let mut stderr_read = Box::pin(read_capped(stderr, request.output_limit, false, request.clone_task.as_deref()));
    let mut stdout_buf = None;
    let mut stderr_buf = None;
    let mut stdout_truncated = false;
    let mut status = None;
    let mut stop: Option<RunnerError> = None;
    let sleep = tokio::time::sleep(request.timeout);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            result = async {
                match stdin_write.as_mut() {
                    Some(write) => write.await,
                    None => std::future::pending().await,
                }
            }, if stdin_result.is_none() => {
                stdin_result = Some(result);
            }
            result = &mut stdout_read, if stdout_buf.is_none() => {
                match result {
                    Ok((buf, truncated)) => {
                        stdout_truncated = truncated;
                        stdout_buf = Some(buf);
                    }
                    Err(error) => stop = Some(error),
                }
            }
            result = &mut stderr_read, if stderr_buf.is_none() => {
                match result {
                    Ok((buf, _)) => stderr_buf = Some(buf),
                    Err(error) => stop = Some(error),
                }
            }
            result = child.wait(), if status.is_none() => {
                match result {
                    Ok(value) => status = Some(value),
                    Err(error) => stop = Some(RunnerError::Io(error.to_string())),
                }
            }
            _ = &mut sleep => {
                stop = Some(RunnerError::Timeout);
            }
            _ = request.shutdown.cancelled() => {
                stop = Some(RunnerError::Cancelled);
            }
            _ = async {
                match &request.cancel {
                    Some(cancel) => cancel.cancelled().await,
                    None => std::future::pending::<()>().await,
                }
            }, if !cloning || status.is_none() => {
                stop = Some(RunnerError::Cancelled);
            }
        }
        if let Some(error) = stop.take() {
            // Git 先结束时按真实退出状态处理，尤其不能把已完成的克隆标成已取消。
            if cloning && status.is_none() && error == RunnerError::Cancelled && !request.shutdown.is_cancelled() {
                if let Ok(Some(exited)) = child.try_wait() {
                    status = Some(exited);
                    continue;
                }
            }
            // 先丢掉写端，Windows 上写满的管道不会因为子进程退出而结束这次写入。
            drop(stdin_write.take());
            if cloning {
                #[cfg(windows)]
                if let Some(job) = &job {
                    job.terminate().map_err(|e| RunnerError::Io(e.to_string()))?;
                }
                #[cfg(unix)]
                if let Some(pid) = child.id() {
                    // SAFETY: process_group(0) 建立只属于本次 git clone 的进程组。
                    if unsafe { libc::kill(-(pid as i32), libc::SIGKILL) } == -1 {
                        let failure = io::Error::last_os_error();
                        if failure.raw_os_error() != Some(libc::ESRCH) {
                            return Err(RunnerError::Io(failure.to_string()));
                        }
                    }
                }
            }
            let _ = child.start_kill();
            let exited = child.wait().await.map_err(|e| RunnerError::Io(e.to_string()))?;
            if cloning && error == RunnerError::Cancelled && exited.success() {
                return Ok(ProcessOutput {
                    exit_code: 0,
                    stdout: stdout_buf.unwrap_or_default(),
                    stderr: stderr_buf.unwrap_or_default(),
                    stdout_truncated,
                });
            }
            return Err(error);
        }
        if stdout_truncated && stdin_write.take().is_some() {
            if stdin_result.is_none() {
                stdin_result = Some(Ok(()));
            }
            let _ = child.kill().await;
        }
        if stdout_buf.is_some()
            && stderr_buf.is_some()
            && status.is_some()
            && stdin_result.is_some()
        {
            break;
        }
    }
    // 主动截断输出时杀进程，可能同时中断 stdin；这不应把成功的预览变成 I/O 错误。
    if !stdout_truncated {
        stdin_result.expect("stdin checked")?;
    }
    let status = status.expect("status checked");
    Ok(ProcessOutput {
        exit_code: status.code().unwrap_or(-1),
        stdout: stdout_buf.unwrap_or_default(),
        stderr: stderr_buf.unwrap_or_default(),
        stdout_truncated,
    })
}

async fn read_capped<R>(
    mut reader: R,
    limit: usize,
    truncate: bool,
    clone_task: Option<&super::clone_task::Task>,
) -> Result<(Vec<u8>, bool), RunnerError>
where
    R: AsyncRead + Unpin,
{
    let mut buf = Vec::new();
    let mut progress = super::clone_task::ProgressReader::default();
    let mut chunk = [0_u8; 8192];
    loop {
        let read = reader
            .read(&mut chunk)
            .await
            .map_err(|error| RunnerError::Io(error.to_string()))?;
        if read == 0 {
            return Ok((buf, false));
        }
        if let Some(task) = clone_task {
            progress.feed(task, &chunk[..read]);
        }
        if buf.len().saturating_add(read) > limit {
            if !truncate {
                return Err(RunnerError::OutputLimit);
            }
            let room = limit.saturating_sub(buf.len());
            buf.extend_from_slice(&chunk[..room]);
            return Ok((buf, true));
        }
        buf.extend_from_slice(&chunk[..read]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 子进程输入输出、超时、取消、超限与退出都能回收；Windows 固定目录且不弹窗口。
    #[test]
    fn child_processes_are_drained_bounded_and_reaped() {
        crate::test_support::steps![
            git_messages_stay_english_without_changing_encoding,
            #[cfg(windows)]
            pinned_directory_blocks_target_and_ancestor_renames,
            #[cfg(windows)]
            async background_process_has_no_console_window_and_preserves_output,
            async stdin_and_output_are_drained_together,
            async timeout_covers_a_child_that_never_reads_stdin,
            async cancelling_and_truncating_also_work_during_stdin_write,
            async output_limit_stops_a_flood_of_bytes,
            async shutdown_kills_a_sleeping_process,
            async crate::stream::tests::cancelling_a_job_kills_the_child_process,
            async already_cancelled_reads_do_not_spawn_a_process,
            #[cfg(unix)]
            async output_limit_reaps_the_child_before_returning,
            async crate::stream::tests::breaking_from_the_callback_stops_the_child,
            async crate::stream::tests::idle_timeout_stops_a_silent_child,
        ];
    }

    fn git_messages_stay_english_without_changing_encoding() {
        let env_of = |extra: &[(std::ffi::OsString, std::ffi::OsString)], name: &str| {
            let mut command = Command::new("git");
            for (key, value) in extra {
                command.env(key, value);
            }
            apply_noninteractive(&mut command, extra);
            command
                .as_std()
                .get_envs()
                .find(|(key, _)| *key == name)
                .and_then(|(_, value)| value.map(ToOwned::to_owned))
        };
        assert_eq!(env_of(&[], "LANGUAGE"), Some("en".into()));
        assert_eq!(env_of(&[], "LC_ALL"), None, "不改字符编码");
        assert_eq!(env_of(&[("LANGUAGE".into(), "C".into())], "LANGUAGE"), Some("C".into()));
    }

    #[cfg(windows)]
    fn pinned_directory_blocks_target_and_ancestor_renames() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().join("parent");
        let target = parent.join("selected");
        let moved = parent.join("moved");
        std::fs::create_dir_all(&target).unwrap();
        let pinned = PinnedDirectory::open(&target).unwrap();
        assert!(std::fs::rename(&target, &moved).is_err());
        assert!(std::fs::rename(&parent, root.path().join("other")).is_err());
        drop(pinned);
        std::fs::rename(&target, &moved).unwrap();
    }
    use std::time::Instant;

    fn python() -> Option<PathBuf> {
        std::env::var_os("PYTHON").map(PathBuf::from).or_else(|| {
            ["python3", "python"].iter().find_map(|name| {
                std::env::var_os("PATH").and_then(|path| {
                    std::env::split_paths(&path).find_map(|dir| {
                        let candidate = dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
                        candidate.is_file().then_some(candidate)
                    })
                })
            })
        })
    }

    #[cfg(windows)]
    async fn background_process_has_no_console_window_and_preserves_output() {
        let program = python().expect("需要 Python 来验证 Windows 后台进程");
        // CREATE_NO_WINDOW retains a private console (and its code page), so
        // inspect its window and membership rather than GetConsoleCP(). This
        // also detects accidental inheritance of a headless test terminal.
        let probe = format!(
            "import ctypes, sys; k=ctypes.windll.kernel32; pids=(ctypes.c_ulong*256)(); k.GetConsoleProcessList(pids, 256); print(int(bool(k.GetConsoleWindow())), int({} in pids)); print('diagnostic', file=sys.stderr); sys.exit(7)",
            std::process::id(),
        );
        let request = RealRunner::default().base_request(
            program,
            vec!["-c".into(), probe.into()],
            Arc::new(Shutdown::new()),
        );
        let output = run_process(request).await.unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "0 0");
        assert_eq!(String::from_utf8_lossy(&output.stderr).trim(), "diagnostic");
        assert_eq!(output.exit_code, 7);
    }

    async fn stdin_and_output_are_drained_together() {
        let program = python().expect("需要 Python 来验证双向管道");
        let bytes = vec![b'x'; 2 * 1024 * 1024];
        let mut request = RealRunner::default().base_request(
            program,
            vec!["-c".into(), "import sys\nwhile True:\n data = sys.stdin.buffer.read1(8192)\n if not data: break\n sys.stdout.buffer.write(data)\n sys.stdout.buffer.flush()\n sys.stderr.buffer.write(data)\n sys.stderr.buffer.flush()".into()],
            Arc::new(Shutdown::new()),
        );
        request.stdin = Some(bytes.clone());
        // 挂起保护：正常回显一瞬间就结束；真卡死才会耗到上限。放宽到 15s 吸收 CI（尤其 Windows）
        // 进程启动与 2MB 管道的抖动，又远低于子进程里的 sleep，死锁仍会被判失败。
        let result = tokio::time::timeout(Duration::from_secs(15), run_process(request)).await;
        let output = result.expect("stdin 写入和输出读取互相阻塞").unwrap();
        assert_eq!(output.exit_code, 0);
        assert_eq!(output.stdout, bytes);
        assert_eq!(output.stderr, bytes);
    }

    async fn timeout_covers_a_child_that_never_reads_stdin() {
        let program = python().expect("需要 Python 来验证 stdin 超时");
        let mut request = RealRunner::default().base_request(
            program,
            vec!["-c".into(), "import time; time.sleep(30)".into()],
            Arc::new(Shutdown::new()),
        );
        request.stdin = Some(vec![b'x'; 2 * 1024 * 1024]);
        request.timeout = Duration::from_millis(100);
        // 挂起保护：超时生效应在 100ms 量级返回；子进程 sleep(30) 只在超时失效时才会撑满。
        // 15s 远高于 CI 启动抖动、远低于 30s，超时被破坏仍能判失败。
        let result = tokio::time::timeout(Duration::from_secs(15), run_process(request)).await;
        assert_eq!(
            result.expect("stdin 写入也必须受超时保护"),
            Err(RunnerError::Timeout)
        );
    }

    async fn cancelling_and_truncating_also_work_during_stdin_write() {
        let program = python().expect("需要 Python 来验证 stdin 期间的取消和截断");
        let cancel = Arc::new(Shutdown::new());
        let signal = cancel.clone();
        let mut request = RealRunner::default().base_request(
            program.clone(),
            vec!["-c".into(), "import time; time.sleep(30)".into()],
            Arc::new(Shutdown::new()),
        );
        request.stdin = Some(vec![b'x'; 2 * 1024 * 1024]);
        request.cancel = Some(cancel);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            signal.cancel();
        });
        // 挂起保护：取消在 80ms 后触发，正常应随即返回；取消失效会拖到子进程 sleep(30)。
        // 15s 吸收 CI 抖动且远低于 30s，取消被破坏仍判失败。
        let result = tokio::time::timeout(Duration::from_secs(15), run_process(request)).await;
        assert_eq!(result.unwrap(), Err(RunnerError::Cancelled));

        let mut request = RealRunner::default().base_request(
            program,
            vec!["-c".into(), "import sys, time; sys.stdout.buffer.write(b'x'*2000000); sys.stdout.buffer.flush(); time.sleep(30)".into()],
            Arc::new(Shutdown::new()),
        );
        request.stdin = Some(vec![b'x'; 2 * 1024 * 1024]);
        request.output_limit = 1024;
        request.truncate_stdout = true;
        // 挂起保护：截断命中上限后应立即收尾；截断失效会读完 2MB 再卡在 sleep(30)。
        // 15s 吸收 CI 抖动且远低于 30s，截断被破坏仍判失败。
        let result = tokio::time::timeout(Duration::from_secs(15), run_process(request)).await;
        let output = result.unwrap().unwrap();
        assert!(output.stdout_truncated);
        assert_eq!(output.stdout.len(), 1024);
    }

    async fn output_limit_stops_a_flood_of_bytes() {
        let Some(program) = python() else {
            panic!("需要 Python 来验证输出上限");
        };
        let shutdown = Arc::new(Shutdown::new());
        let started = Instant::now();
        let error = run_process(RunRequest {
            program,
            args: vec![
                "-c".into(),
                "import sys; sys.stdout.buffer.write(b'a'*2000000)".into(),
            ],
            directory: None,
            extra_env: Vec::new(),
            timeout: Duration::from_secs(10),
            output_limit: 1024,
            shutdown,
            cancel: None,
            clone_task: None,
            stdin: None,
            truncate_stdout: false,
        })
        .await
        .unwrap_err();
        assert_eq!(error, RunnerError::OutputLimit);
        assert!(started.elapsed() < Duration::from_secs(8));
    }

    async fn shutdown_kills_a_sleeping_process() {
        let Some(program) = python() else {
            panic!("需要 Python 来验证关闭时停止子进程");
        };
        let shutdown = Arc::new(Shutdown::new());
        let cancel = shutdown.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            cancel.cancel();
        });
        let started = Instant::now();
        let error = run_process(RunRequest {
            program,
            args: vec!["-c".into(), "import time; time.sleep(30)".into()],
            directory: None,
            extra_env: Vec::new(),
            timeout: Duration::from_secs(10),
            output_limit: 1024,
            shutdown,
            cancel: None,
            clone_task: None,
            stdin: None,
            truncate_stdout: false,
        })
        .await
        .unwrap_err();
        assert_eq!(error, RunnerError::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    pub(crate) async fn already_cancelled_reads_do_not_spawn_a_process() {
        let cancel = Arc::new(Shutdown::new());
        cancel.cancel();
        let mut request = RealRunner::default().base_request(
            PathBuf::from("missing-program-must-not-spawn"),
            Vec::new(),
            Arc::new(Shutdown::new()),
        );
        request.cancel = Some(cancel);
        assert_eq!(run_process(request).await, Err(RunnerError::Cancelled));
    }

    #[cfg(unix)]
    pub(crate) async fn output_limit_reaps_the_child_before_returning() {
        let dir = crate::test_support::TempDir::new("runner-limit-reap");
        let pid_file = dir.path().join("pid");
        let mut request = RealRunner::default().base_request(
            python().expect("需要 Python 验证进程回收"),
            vec!["-c".into(), "import os,sys,time,pathlib; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); sys.stdout.buffer.write(b'x'*2000000); sys.stdout.buffer.flush(); time.sleep(30)".into(), pid_file.as_os_str().to_os_string()],
            Arc::new(Shutdown::new()),
        );
        request.output_limit = 1024;
        assert_eq!(run_process(request).await, Err(RunnerError::OutputLimit));
        let pid: i32 = std::fs::read_to_string(pid_file).unwrap().parse().unwrap();
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );
    }
}
