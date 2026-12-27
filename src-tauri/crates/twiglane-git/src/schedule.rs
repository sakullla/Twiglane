use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use tokio::sync::{Mutex, OwnedMutexGuard, Semaphore};

use crate::error::AppError;
use crate::activity::ActivityLogStore;
use crate::runner::{PinnedDirectory, ProcessOutput, ProcessRunner, RunRequest, RunnerError};
use crate::model::{GitActivityKind, GitActivitySource};
use crate::shutdown::Shutdown;

pub(crate) const MAX_CONCURRENT_READS: usize = 2;
/// 超大区间的流式长读（变更日志导出、区间文件分页）单独排队：一次只跑一个，
/// 既不占普通读槽，也不持写锁，长时间运行时界面上的普通读取照常进行。
pub(crate) const MAX_CONCURRENT_LONG_READS: usize = 1;
/// 调度器常驻的仓库通道上限：超出时仅清理当前无在途引用（`Arc::strong_count == 1`）的空闲通道，
/// 防止多仓轮询导致 `lanes` 单调增长，同时严格保留在途读写与写锁串行语义。
pub(crate) const MAX_RETAINED_LANES: usize = 64;

const INTERNAL_REQUEST_BIT: u64 = 1 << 63;
static INTERNAL_REQUEST_SEQ: AtomicU64 = AtomicU64::new(1);

// Frontend request ids are sequential JSON integers. Internal Git steps stay above this bit
// so an in-flight diff, stage, or commit cannot occupy the next user command.
pub fn internal_request_id() -> u64 {
    let seq = INTERNAL_REQUEST_SEQ.fetch_add(1, Ordering::Relaxed);
    INTERNAL_REQUEST_BIT | (seq & (INTERNAL_REQUEST_BIT - 1))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobKind {
    Read,
    Write,
}

pub struct GitJob {
    pub repo_key: String,
    pub kind: JobKind,
    pub request_id: u64,
    pub generation: u64,
    pub program: PathBuf,
    pub args: Vec<std::ffi::OsString>,
    pub stdin: Option<Vec<u8>>,
    pub truncate_stdout: bool,
    pub output_limit: Option<usize>,
    /// 只给这一个进程的环境变量（例如一次性的认证头）；不写入配置，也不出现在命令行参数里。
    pub env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
}

pub(crate) struct CommandSpec {
    pub program: PathBuf,
    pub args: Vec<std::ffi::OsString>,
    pub stdin: Option<Vec<u8>>,
    pub truncate_stdout: bool,
    pub output_limit: Option<usize>,
    pub writes: bool,
}

#[derive(Debug)]
pub struct ScheduledOutput {
    pub output: ProcessOutput,
    pub generation: u64,
}

struct RepoLane {
    repo_key: String,
    write: Arc<Mutex<()>>,
    generation: AtomicU64,
    /// 远程操作（推送、获取、删除远程分支）的取消令牌：用户主动取消时只停这个仓库的网络命令。
    remote_cancel: StdMutex<Arc<Shutdown>>,
    /// 最近一次写入任务（请求 id，它自己把代次推进到的值）。代次只在写入任务里加一，
    /// 调用方据此确认「这次写入确实执行了、推进到哪一格」，不被同时发生的外部变更混淆。
    last_write: StdMutex<(u64, u64)>,
    /// 单调递减/递增的最近使用序号，用于超出 `MAX_RETAINED_LANES` 时按 LRU 清理空闲通道。
    last_used: AtomicU64,
}

pub struct GitScheduler<R> {
    runner: R,
    read_limit: Arc<Semaphore>,
    lanes: StdMutex<HashMap<String, Arc<RepoLane>>>,
    lane_seq: AtomicU64,
    max_retained_lanes: usize,
    inflight: StdMutex<HashSet<u64>>,
    long_read_limit: Arc<Semaphore>,
    shutdown: Arc<Shutdown>,
    timeout: Duration,
    output_limit: usize,
    extra_env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    read_cancel: StdMutex<Arc<Shutdown>>,
    activity: ActivityLogStore,
}

impl<R: ProcessRunner> GitScheduler<R> {
    pub fn new(
        runner: R,
        shutdown: Arc<Shutdown>,
        timeout: Duration,
        output_limit: usize,
        extra_env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    ) -> Self {
        Self {
            runner,
            read_limit: Arc::new(Semaphore::new(MAX_CONCURRENT_READS)),
            lanes: StdMutex::new(HashMap::new()),
            lane_seq: AtomicU64::new(0),
            max_retained_lanes: MAX_RETAINED_LANES,
            inflight: StdMutex::new(HashSet::new()),
            long_read_limit: Arc::new(Semaphore::new(MAX_CONCURRENT_LONG_READS)),
            shutdown,
            timeout,
            output_limit,
            extra_env,
            read_cancel: StdMutex::new(Arc::new(Shutdown::new())),
            activity: ActivityLogStore::new(),
        }
    }

    pub fn with_activity_source(mut self, source: GitActivitySource) -> Self {
        self.activity = ActivityLogStore::with_source(source);
        self
    }

    pub fn activity(&self) -> &ActivityLogStore {
        &self.activity
    }

    /// 应用关闭令牌：流式长读在关闭时同样终止子进程。
    pub(crate) fn shutdown_token(&self) -> Arc<Shutdown> {
        self.shutdown.clone()
    }

    /// 每个 Git 进程都带的环境变量（测试隔离配置、非交互设置等）。
    pub(crate) fn extra_env(&self) -> &[(std::ffi::OsString, std::ffi::OsString)] {
        &self.extra_env
    }

    /// 进入独立的长读通道（并发 1）。
    ///
    /// 不占 `MAX_CONCURRENT_READS` 的普通读槽、不持写锁，也不受 `cancel_reads` 影响；
    /// 排队和运行期间可由任务自己的取消令牌（`cancel_job`）或应用关闭中止。
    /// 返回的守卫在整个长任务期间持有：流式读取函数要求出示它，避免嵌套再次排队造成死锁。
    pub(crate) async fn long_read(
        &self,
        request_id: u64,
        cancel: &Shutdown,
    ) -> Result<LongReadGuard<'_>, AppError> {
        if self.shutdown.is_cancelled() {
            return Err(AppError::new("cancelled", "读取调度已关闭。"));
        }
        if cancel.is_cancelled() {
            return Err(AppError::new("cancelled", "任务已取消。"));
        }
        let request = RequestGuard::enter(&self.inflight, request_id)?;
        let permit = tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => return Err(AppError::new("cancelled", "读取调度已关闭。")),
            _ = cancel.cancelled() => return Err(AppError::new("cancelled", "任务已取消。")),
            permit = self.long_read_limit.clone().acquire_owned() => permit
                .map_err(|_| AppError::new("cancelled", "读取调度已关闭。"))?,
        };
        Ok(LongReadGuard {
            _permit: permit,
            _request: request,
        })
    }

    pub fn cancel_reads(&self) {
        let mut slot = self
            .read_cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        slot.cancel();
        *slot = Arc::new(Shutdown::new());
    }

    fn read_cancel_token(&self) -> Arc<Shutdown> {
        self.read_cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    /// 停止这个仓库正在运行或排队中的远程命令。之后启动的远程命令拿到新令牌，不受影响。
    pub fn cancel_remote(&self, repo_key: &str) {
        let lane = self.lane(repo_key);
        let mut slot = lane
            .remote_cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        slot.cancel();
        *slot = Arc::new(Shutdown::new());
    }

    #[cfg(test)]
    pub(crate) fn remote_token_for_test(&self, repo_key: &str) -> Arc<Shutdown> {
        Self::remote_cancel_token(&self.lane(repo_key))
    }

    fn remote_cancel_token(lane: &RepoLane) -> Arc<Shutdown> {
        lane.remote_cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub fn current_generation(&self, repo_key: &str) -> u64 {
        self.lane(repo_key).generation.load(Ordering::SeqCst)
    }

    /// 这个请求 id 的写入任务是否真正执行过（已进入运行、推进了代次），以及它推进到的代次。
    /// 只认最近一次写入：之后又有别的写入时返回 None，调用方按「无法确认」处理。
    pub(crate) fn written_generation(&self, repo_key: &str, request_id: u64) -> Option<u64> {
        let lane = self.lane(repo_key);
        let (request, written) = *lane.last_write.lock().unwrap_or_else(|error| error.into_inner());
        (request == request_id && written != 0).then_some(written)
    }

    pub(crate) fn bump_generation(&self, repo_key: &str) -> u64 {
        self.lane(repo_key)
            .generation
            .fetch_add(1, Ordering::SeqCst)
            + 1
    }

    pub async fn execute(&self, job: GitJob) -> Result<ScheduledOutput, AppError> {
        self.execute_in(job, None).await
    }

    pub(crate) async fn execute_in(
        &self, job: GitJob, directory: Option<Arc<PinnedDirectory>>,
    ) -> Result<ScheduledOutput, AppError> {
        self.run_job(job, false, directory, None).await
    }

    pub(crate) async fn execute_clone(
        &self,
        job: GitJob,
        directory: Option<Arc<PinnedDirectory>>,
        task: Arc<super::clone_task::Task>,
    ) -> Result<ScheduledOutput, AppError> {
        self.run_job(job, false, directory, Some(task)).await
    }

    /// Keep one cancellation epoch across a multi-repository read. Inner steps
    /// still acquire their own permits and validate their repository generation.
    pub async fn read_batch<T>(
        &self,
        request_id: u64,
        work: impl std::future::Future<Output = Result<T, AppError>>,
    ) -> Result<T, AppError> {
        let _request = RequestGuard::enter(&self.inflight, request_id)?;
        let cancel = self.read_cancel_token();
        tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => Err(AppError::new("cancelled", "读取已关闭。")),
            _ = cancel.cancelled() => Err(AppError::new("cancelled", "读取已取消。")),
            result = work => result,
        }
    }

    /// A multi-step read keeps one caller identity/cancellation epoch. Each inner
    /// Git/filesystem step takes its own read permit, so no nested permit is held.
    pub(crate) async fn read_session<T, F, Fut>(
        &self,
        repo_key: &str,
        request_id: u64,
        generation: u64,
        work: F,
    ) -> Result<T, AppError>
    where
        F: FnOnce(Arc<Shutdown>) -> Fut,
        Fut: std::future::Future<Output = Result<T, AppError>>,
    {
        let _request = RequestGuard::enter(&self.inflight, request_id)?;
        let cancel = self.read_cancel_token();
        let check = || {
            let current = self.current_generation(repo_key);
            if current != generation {
                Err(AppError::new("stale", "仓库状态已变化，请重新读取文档。")
                    .with_generation(current))
            } else {
                Ok(())
            }
        };
        check()?;
        let result = tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => return Err(AppError::new("cancelled", "读取已关闭。")),
            _ = cancel.cancelled() => return Err(AppError::new("cancelled", "读取已取消。")),
            result = work(cancel.clone()) => result?,
        };
        check()?;
        Ok(result)
    }

    /// 与 execute 相同，但这条命令会访问远程：可由 cancel_remote 中途停止（排队中或运行中）。
    pub(crate) async fn execute_remote(&self, job: GitJob) -> Result<ScheduledOutput, AppError> {
        self.run_job(job, true, None, None).await
    }

    /// Bounded streaming consumers share the same permits, cancellation and timeout.
    pub(crate) async fn execute_streaming_read<T, F, Fut>(
        &self,
        repo_key: &str,
        request_id: u64,
        generation: u64,
        work: F,
    ) -> Result<T, AppError>
    where
        F: FnOnce(Arc<Shutdown>) -> Fut,
        Fut: std::future::Future<Output = Result<T, AppError>>,
    {
        self.read_session(repo_key, request_id, generation, |cancel| async move {
            let _permit = self
                .read_limit
                .acquire()
                .await
                .map_err(|_| AppError::new("cancelled", "读取调度已关闭。"))?;
            tokio::time::timeout(self.timeout, work(cancel))
                .await
                .map_err(|_| AppError::new("timeout", "文档读取超时。"))?
        })
        .await
    }

    /// 文件系统阻塞读取与 Git 读取共用请求 id、并发许可、取消域和代次检查。
    pub(crate) async fn execute_blocking_read<T, F>(
        &self,
        repo_key: &str,
        request_id: u64,
        generation: u64,
        work: F,
    ) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<Shutdown>) -> Result<T, AppError> + Send + 'static,
    {
        if self.shutdown.is_cancelled() {
            return Err(AppError::new("cancelled", "读取已取消。"));
        }
        let _request = RequestGuard::enter(&self.inflight, request_id)?;
        let lane = self.lane(repo_key);
        let cancel = self.read_cancel_token();
        let _permit = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(AppError::new("cancelled", "读取已取消。")),
            _ = self.shutdown.cancelled() => return Err(AppError::new("cancelled", "读取调度已关闭。")),
            permit = self.read_limit.clone().acquire_owned() => permit
                .map_err(|_| AppError::new("cancelled", "读取调度已关闭。"))?,
        };
        let current = lane.generation.load(Ordering::SeqCst);
        if current != generation {
            return Err(
                AppError::new("stale", "仓库状态已变化，请查看刷新后的结果。")
                    .with_generation(current),
            );
        }
        if cancel.is_cancelled() {
            return Err(AppError::new("cancelled", "读取已取消。"));
        }
        let task = tokio::task::spawn_blocking(move || work(cancel));
        let result = task
            .await
            .map_err(|_| AppError::new("file_read", "文件读取已中断。"))??;
        let after = lane.generation.load(Ordering::SeqCst);
        if after != generation {
            return Err(
                AppError::new("stale", "仓库状态已变化，请查看刷新后的结果。")
                    .with_generation(after),
            );
        }
        Ok(result)
    }

    async fn run_job(
        &self, job: GitJob, remote: bool, directory: Option<Arc<PinnedDirectory>>,
        clone_task: Option<Arc<super::clone_task::Task>>,
    ) -> Result<ScheduledOutput, AppError> {
        // 装箱异步主体，避免在 remote-agent/v2 等大型多分支分发器内联展开导致调试构建工作线程栈溢出。
        Box::pin(async move {
            if self.shutdown.is_cancelled() {
                return Err(AppError::new("cancelled", "操作已取消。"));
            }
            let _request = RequestGuard::enter(&self.inflight, job.request_id)?;
            let lane = self.lane(&job.repo_key);
            // 取消令牌必须在入队前取得，否则旧队列会在取消后拿到新令牌，继续启动 Git。
            let cancel = match job.kind {
                JobKind::Read if remote => Some(Self::remote_cancel_token(&lane)),
                JobKind::Read => Some(self.read_cancel_token()),
                JobKind::Write if remote => Some(Self::remote_cancel_token(&lane)),
                JobKind::Write => clone_task.as_ref().map(|task| Arc::clone(&task.cancel)),
            };
            let _read_permit;
            let _write_guard;
            match job.kind {
                JobKind::Read => {
                    let token = cancel.as_ref().expect("read cancellation token");
                    _read_permit = tokio::select! {
                        biased;
                        _ = token.cancelled() => return Err(AppError::new("cancelled", "读取已取消。")),
                        _ = self.shutdown.cancelled() => return Err(AppError::new("cancelled", "读取调度已关闭。")),
                        permit = self.read_limit.clone().acquire_owned() => permit
                            .map_err(|_| AppError::new("cancelled", "读取调度已关闭。"))?,
                    };
                }
                JobKind::Write => {
                    _write_guard = match cancel.as_ref() {
                        Some(token) => tokio::select! {
                            biased;
                            _ = token.cancelled() => return Err(AppError::new("cancelled", "操作已取消。")),
                            guard = lane.write.lock() => guard,
                        },
                        None => lane.write.lock().await,
                    };
                }
            }
            let generation = lane.generation.load(Ordering::SeqCst);
            if generation != job.generation {
                return Err(
                    AppError::new("stale", "仓库状态已变化，请查看刷新后的结果。")
                        .with_generation(generation),
                );
            }
            if self.shutdown.is_cancelled() {
                return Err(AppError::new("cancelled", "操作已取消。"));
            }
            if cancel.as_ref().is_some_and(|token| token.is_cancelled()) {
                return Err(AppError::new("cancelled", "操作已取消。"));
            }
            let log_args = job.args.clone();
            let activity_kind = match job.kind {
                JobKind::Read => GitActivityKind::Read,
                JobKind::Write => GitActivityKind::Write,
            };
            let started = Instant::now();
            let result = self
                .runner
                .run(RunRequest {
                    program: job.program,
                    args: job.args,
                    directory,
                    extra_env: self.extra_env.iter().cloned().chain(job.env).collect(),
                    timeout: self.timeout,
                    output_limit: job.output_limit.unwrap_or(self.output_limit),
                    shutdown: self.shutdown.clone(),
                    cancel,
                    clone_task,
                    stdin: job.stdin,
                    truncate_stdout: job.truncate_stdout,
                })
                .await;
            self.activity.record_outcome(
                &job.repo_key,
                activity_kind,
                &log_args,
                started.elapsed(),
                &result,
            );
            if job.kind == JobKind::Write {
                let written = lane.generation.fetch_add(1, Ordering::SeqCst) + 1;
                *lane.last_write.lock().unwrap_or_else(|error| error.into_inner()) = (job.request_id, written);
            }
            let output = map_runner(result)?;
            let after = lane.generation.load(Ordering::SeqCst);
            if job.kind == JobKind::Read && after != job.generation {
                return Err(
                    AppError::new("stale", "仓库状态已变化，请查看刷新后的结果。")
                        .with_generation(after),
                );
            }
            Ok(ScheduledOutput {
                output,
                generation: after,
            })
        })
        .await
    }

    /// 主动清理超出阈值的空闲仓库通道（只移除 `Arc::strong_count == 1` 且无写锁持有的通道）。
    #[allow(dead_code)]
    pub(crate) fn prune_idle_lanes(&self) -> usize {
        let mut lanes = self.lanes.lock().unwrap_or_else(|error| error.into_inner());
        Self::prune_idle_lanes_locked(&mut lanes, None, self.max_retained_lanes)
    }

    fn prune_idle_lanes_locked(
        lanes: &mut HashMap<String, Arc<RepoLane>>,
        keep_key: Option<&str>,
        max_retained: usize,
    ) -> usize {
        if lanes.len() <= max_retained {
            return 0;
        }
        // 持有 `lanes` 锁期间检查 strong_count == 1：此时映射本身是唯一强引用，
        // 不可能有在途读写、WriteGuard 或远程取消任务持有该通道。
        let mut removable: Vec<(String, bool, u64)> = lanes
            .iter()
            .filter(|(key, lane)| {
                keep_key != Some(key.as_str())
                    && Arc::strong_count(lane) == 1
                    && Arc::strong_count(&lane.write) == 1
            })
            .map(|(key, lane)| {
                let mutated = lane.generation.load(Ordering::SeqCst) > 1
                    || *lane
                        .last_write
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        != (0, 0);
                (key.clone(), mutated, lane.last_used.load(Ordering::Relaxed))
            })
            .collect();
        // 优先回收仅被只读探测过（未推进代次）的空闲通道，其次按最久未使用顺序回收。
        removable.sort_by_key(|(_, mutated, last_used)| (*mutated, *last_used));
        let mut removed = 0usize;
        for (key, _, _) in removable {
            if lanes.len() <= max_retained {
                break;
            }
            if lanes.remove(&key).is_some() {
                removed += 1;
            }
        }
        removed
    }

    fn lane(&self, repo_key: &str) -> Arc<RepoLane> {
        let seq = self.lane_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let mut lanes = self.lanes.lock().unwrap_or_else(|error| error.into_inner());
        let lane = lanes
            .entry(repo_key.to_string())
            .or_insert_with(|| {
                Arc::new(RepoLane {
                    repo_key: repo_key.to_string(),
                    write: Arc::new(Mutex::new(())),
                    generation: AtomicU64::new(1),
                    remote_cancel: StdMutex::new(Arc::new(Shutdown::new())),
                    last_write: StdMutex::new((0, 0)),
                    last_used: AtomicU64::new(seq),
                })
            })
            .clone();
        lane.last_used.store(seq, Ordering::Relaxed);
        if lanes.len() > self.max_retained_lanes {
            Self::prune_idle_lanes_locked(&mut lanes, Some(repo_key), self.max_retained_lanes);
        }
        lane
    }
}

/// 长读通道的占用凭证：持有期间同一进程内的其他长读排队等待。
pub(crate) struct LongReadGuard<'a> {
    _permit: tokio::sync::OwnedSemaphorePermit,
    _request: RequestGuard<'a>,
}

pub(crate) struct WriteGuard<'a, R: ProcessRunner> {
    scheduler: &'a GitScheduler<R>,
    lane: Arc<RepoLane>,
    _write: OwnedMutexGuard<()>,
    _request: RequestGuard<'a>,
    wrote: bool,
}

impl<'a, R: ProcessRunner> WriteGuard<'a, R> {
    pub fn repo_key(&self) -> &str {
        &self.lane.repo_key
    }

    pub async fn run(&mut self, spec: CommandSpec) -> Result<ProcessOutput, AppError> {
        self.run_with_env(spec, Vec::new()).await
    }

    #[allow(dead_code)]
    pub(crate) async fn run_with_env(
        &mut self,
        spec: CommandSpec,
        env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    ) -> Result<ProcessOutput, AppError> {
        // 装箱异步主体，控制多步写操作状态机栈占用。
        Box::pin(async move {
            if self.scheduler.shutdown.is_cancelled() {
                return Err(AppError::new("cancelled", "操作已取消。"));
            }
            if spec.writes {
                self.wrote = true;
            }
            let log_args = spec.args.clone();
            let activity_kind = if spec.writes {
                GitActivityKind::Write
            } else {
                GitActivityKind::Read
            };
            let started = Instant::now();
            let output = self
                .scheduler
                .runner
                .run(RunRequest {
                    program: spec.program,
                    args: spec.args,
                    directory: None,
                    extra_env: self
                        .scheduler
                        .extra_env
                        .iter()
                        .cloned()
                        .chain(env)
                        .collect(),
                    timeout: self.scheduler.timeout,
                    output_limit: spec.output_limit.unwrap_or(self.scheduler.output_limit),
                    shutdown: self.scheduler.shutdown.clone(),
                    cancel: None,
                    clone_task: None,
                    stdin: spec.stdin,
                    truncate_stdout: spec.truncate_stdout,
                })
                .await;
            self.scheduler.activity.record_outcome(
                &self.lane.repo_key,
                activity_kind,
                &log_args,
                started.elapsed(),
                &output,
            );
            map_runner(output)
        })
        .await
    }

    /// 标记这次持锁期间写了仓库（例如直接改写 .gitignore 这类非 Git 命令的写入），
    /// 让 generation 照常递增，过期响应仍会被拒绝。
    pub(crate) fn mark_written(&mut self) {
        self.wrote = true;
    }

    pub fn finish(mut self) -> u64 {
        if self.wrote {
            self.wrote = false;
            self.lane.generation.fetch_add(1, Ordering::SeqCst) + 1
        } else {
            self.lane.generation.load(Ordering::SeqCst)
        }
    }
}

impl<R: ProcessRunner> Drop for WriteGuard<'_, R> {
    fn drop(&mut self) {
        if self.wrote {
            self.lane.generation.fetch_add(1, Ordering::SeqCst);
        }
    }
}

impl<R: ProcessRunner> GitScheduler<R> {
    pub(crate) async fn lock_write(
        &self,
        repo_key: &str,
        request_id: u64,
        generation: u64,
    ) -> Result<WriteGuard<'_, R>, AppError> {
        if self.shutdown.is_cancelled() {
            return Err(AppError::new("cancelled", "操作已取消。"));
        }
        let request = RequestGuard::enter(&self.inflight, request_id)?;
        let lane = self.lane(repo_key);
        let write = lane.write.clone().lock_owned().await;
        let current = lane.generation.load(Ordering::SeqCst);
        if current != generation {
            return Err(
                AppError::new("stale", "仓库状态已变化，请查看刷新后的结果。")
                    .with_generation(current),
            );
        }
        Ok(WriteGuard {
            scheduler: self,
            lane,
            _write: write,
            _request: request,
            wrote: false,
        })
    }
}

struct RequestGuard<'a> {
    inflight: &'a StdMutex<HashSet<u64>>,
    id: u64,
}

impl<'a> RequestGuard<'a> {
    fn enter(inflight: &'a StdMutex<HashSet<u64>>, id: u64) -> Result<Self, AppError> {
        let mut guard = inflight.lock().unwrap_or_else(|error| error.into_inner());
        if !guard.insert(id) {
            return Err(AppError::new("duplicate", "该操作正在执行，未重复启动。"));
        }
        drop(guard);
        Ok(Self { inflight, id })
    }
}

impl Drop for RequestGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inflight.lock() {
            guard.remove(&self.id);
        }
    }
}

/// 把运行器错误翻译为界面可读的错误（流式读取与缓冲读取共用同一套文案）。
pub(crate) fn runner_error(error: RunnerError) -> AppError {
    match map_runner(Err(error)) {
        Err(error) => error,
        Ok(_) => unreachable!("runner errors never map to output"),
    }
}

fn map_runner(result: Result<ProcessOutput, RunnerError>) -> Result<ProcessOutput, AppError> {
    match result {
        Ok(output) => Ok(output),
        Err(RunnerError::Timeout) => Err(AppError::new("timeout", "操作超时并已停止。")),
        Err(RunnerError::OutputLimit) => Err(AppError::new(
            "output_limit",
            "命令输出超过上限，已停止读取。",
        )),
        Err(RunnerError::Cancelled) => Err(AppError::new("cancelled", "操作已取消。")),
        Err(RunnerError::Spawn(message)) => Err(AppError::new(
            "git_spawn",
            format!(
                "无法启动 Git：{}",
                crate::redact::redact_error_text(&message)
            ),
        )),
        Err(RunnerError::Io(message)) => Err(AppError::new(
            "git_io",
            format!(
                "读取 Git 输出失败：{}",
                crate::redact::redact_error_text(&message)
            ),
        )),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Mutex as StdMutex;

    struct GateRunner {
        current: Arc<AtomicUsize>,
        max: Arc<AtomicUsize>,
        delay: Duration,
        started: StdMutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release: Option<Arc<tokio::sync::Notify>>,
    }

    impl ProcessRunner for GateRunner {
        async fn run(&self, _request: RunRequest) -> Result<ProcessOutput, RunnerError> {
            let now = self.current.fetch_add(1, Ordering::SeqCst) + 1;
            self.max.fetch_max(now, Ordering::SeqCst);
            if let Some(sender) = self
                .started
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take()
            {
                let _ = sender.send(());
            }
            if let Some(release) = &self.release {
                release.notified().await;
            } else {
                tokio::time::sleep(self.delay).await;
            }
            self.current.fetch_sub(1, Ordering::SeqCst);
            Ok(ProcessOutput {
                exit_code: 0,
                stdout: Vec::new(),
                stderr: Vec::new(),
                stdout_truncated: false,
            })
        }
    }

    fn gated(runner: GateRunner) -> Arc<GitScheduler<GateRunner>> {
        Arc::new(GitScheduler::new(
            runner,
            Arc::new(Shutdown::new()),
            Duration::from_secs(5),
            1024,
            Vec::new(),
        ))
    }

    fn job(repo: &str, kind: JobKind, id: u64, generation: u64) -> GitJob {
        GitJob {
            repo_key: repo.into(),
            kind,
            request_id: id,
            generation,
            program: PathBuf::from("git"),
            args: vec!["status".into()],
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            env: Vec::new(),
        }
    }

    /// 代次变化与取消只影响对应请求，过期请求不启动、不返回。
    #[test]
    fn stale_or_cancelled_work_never_starts_or_returns() {
        crate::test_support::steps![
            async cancelling_a_batch_stops_later_repositories_and_releases_its_request,
            async cancel_remote_stops_a_queued_remote_write_of_that_repo_only,
            async generation_change_discards_the_read_and_duplicate_ids_do_not_reenter,
            async stale_generation_does_not_start_work,
            async cancel_reads_stops_the_current_read_only,
            async blocking_file_read_observes_cancel_and_stale_generation,
            internal_request_ids_stay_outside_the_user_sequence,
            async reads_stop_at_two_concurrent_processes,
            async cancel_reads_drops_waiting_reads_without_starting_git,
            async blocking_file_reads_share_the_read_limit,
            crate::stream::tests::job_registry_cancels_and_unregisters,
            async crate::stream::tests::long_read_lane_is_exclusive_and_cancellable_while_queued,
            async crate::range_files::tests::cancelled_jobs_do_not_return_a_page,
        ];
    }

    async fn cancelling_a_batch_stops_later_repositories_and_releases_its_request() {
        let scheduler = gated(GateRunner {
            current: Arc::new(AtomicUsize::new(0)),
            max: Arc::new(AtomicUsize::new(0)),
            delay: Duration::ZERO,
            started: StdMutex::new(None),
            release: None,
        });
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let later = Arc::new(AtomicUsize::new(0));
        let running = {
            let scheduler = scheduler.clone();
            let later = later.clone();
            tokio::spawn(async move {
                scheduler.read_batch(71, async {
                    scheduler.execute(job("first", JobKind::Read, 72, 1)).await?;
                    started_tx.send(()).unwrap();
                    let _ = resume_rx.await;
                    later.fetch_add(1, Ordering::SeqCst);
                    scheduler.execute(job("second", JobKind::Read, 73, 1)).await
                }).await
            })
        };
        started_rx.await.unwrap();
        scheduler.cancel_reads();
        let _ = resume_tx.send(());
        let result = tokio::time::timeout(Duration::from_secs(2), running).await.unwrap().unwrap();
        assert_eq!(result.unwrap_err().code, "cancelled");
        assert_eq!(later.load(Ordering::SeqCst), 0);
        assert!(scheduler.read_batch(71, async { Ok(()) }).await.is_ok());
    }

    /// 同一仓库的写入串行，跨进程锁互斥、可回收，重复操作不重入。
    #[test]
    fn repository_writes_are_serial_across_threads_and_processes() {
        crate::test_support::steps![
            async same_repo_writes_are_serial_and_other_repos_can_overlap,
            crate::gate::tests::repo_write_lock_excludes_a_second_owner_and_releases_on_drop,
            crate::gate::tests::stale_lock_is_reclaimed_without_waiting_for_the_deadline,
            crate::gate::tests::the_same_action_cannot_enter_twice,
            async prunes_idle_lanes_above_threshold_without_evicting_active_or_writing_lanes,
        ];
    }

    async fn same_repo_writes_are_serial_and_other_repos_can_overlap() {
        let current = Arc::new(AtomicUsize::new(0));
        let max = Arc::new(AtomicUsize::new(0));
        let scheduler = gated(GateRunner {
            current,
            max: max.clone(),
            delay: Duration::from_millis(80),
            started: StdMutex::new(None),
            release: None,
        });
        let first = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move { scheduler.execute(job("same", JobKind::Write, 1, 1)).await })
        };
        let second = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move { scheduler.execute(job("same", JobKind::Write, 2, 1)).await })
        };
        let mut results = [first.await.unwrap(), second.await.unwrap()];
        results.sort_by_key(|result| result.is_err());
        assert!(results[0].is_ok());
        assert_eq!(results[1].as_ref().unwrap_err().code, "stale");
        assert_eq!(max.load(Ordering::SeqCst), 1);

        let current = Arc::new(AtomicUsize::new(0));
        let max = Arc::new(AtomicUsize::new(0));
        let scheduler = gated(GateRunner {
            current,
            max: max.clone(),
            delay: Duration::from_millis(80),
            started: StdMutex::new(None),
            release: None,
        });
        let left = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move {
                scheduler
                    .execute(job("a", JobKind::Write, 3, 1))
                    .await
                    .unwrap();
            })
        };
        let right = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move {
                scheduler
                    .execute(job("b", JobKind::Write, 4, 1))
                    .await
                    .unwrap();
            })
        };
        left.await.unwrap();
        right.await.unwrap();
        assert_eq!(max.load(Ordering::SeqCst), 2);
    }

    async fn cancel_remote_stops_a_queued_remote_write_of_that_repo_only() {
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let release = Arc::new(tokio::sync::Notify::new());
        let scheduler = gated(GateRunner {
            current: Arc::new(AtomicUsize::new(0)),
            max: Arc::new(AtomicUsize::new(0)),
            delay: Duration::from_secs(5),
            started: StdMutex::new(Some(started_tx)),
            release: Some(release.clone()),
        });
        let holder = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move { scheduler.execute(job("repo", JobKind::Write, 1, 1)).await })
        };
        started_rx.await.unwrap();
        let queued = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move {
                scheduler
                    .execute_remote(job("repo", JobKind::Write, 2, 2))
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(30)).await;
        scheduler.cancel_remote("other");
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!queued.is_finished());
        scheduler.cancel_remote("repo");
        let cancelled = tokio::time::timeout(Duration::from_secs(2), queued)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancelled.unwrap_err().code, "cancelled");
        release.notify_one();
        assert!(holder.await.unwrap().is_ok());
        // 取消只作用于当时已排队的命令：之后的远程写入照常执行。
        release.notify_one();
        let generation = scheduler.current_generation("repo");
        assert!(scheduler
            .execute_remote(job("repo", JobKind::Write, 3, generation))
            .await
            .is_ok());
    }

    async fn generation_change_discards_the_read_and_duplicate_ids_do_not_reenter() {
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let release = Arc::new(tokio::sync::Notify::new());
        let scheduler = gated(GateRunner {
            current: Arc::new(AtomicUsize::new(0)),
            max: Arc::new(AtomicUsize::new(0)),
            delay: Duration::from_secs(5),
            started: StdMutex::new(Some(started_tx)),
            release: Some(release.clone()),
        });
        let running = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move { scheduler.execute(job("repo", JobKind::Read, 7, 1)).await })
        };
        started_rx.await.unwrap();
        let duplicate = scheduler
            .execute(job("repo", JobKind::Read, 7, 1))
            .await
            .unwrap_err();
        assert_eq!(duplicate.code, "duplicate");
        let current = scheduler.bump_generation("repo");
        assert_eq!(current, 2);
        release.notify_one();
        let stale = running.await.unwrap().unwrap_err();
        assert_eq!(stale.code, "stale");
        assert_eq!(stale.generation, Some(2));

        release.notify_one();
        scheduler
            .execute(job("repo", JobKind::Read, 7, 2))
            .await
            .unwrap();
    }

    struct RefuseRunner;

    impl ProcessRunner for RefuseRunner {
        async fn run(&self, _request: RunRequest) -> Result<ProcessOutput, RunnerError> {
            panic!("过期请求不应启动 Git");
        }
    }

    async fn stale_generation_does_not_start_work() {
        let scheduler = Arc::new(GitScheduler::new(
            RefuseRunner,
            Arc::new(Shutdown::new()),
            Duration::from_secs(2),
            1024,
            Vec::new(),
        ));
        assert_eq!(scheduler.bump_generation("repo"), 2);
        let error = scheduler
            .execute(job("repo", JobKind::Read, 1, 1))
            .await
            .unwrap_err();
        assert_eq!(error.code, "stale");
        assert_eq!(error.generation, Some(2));
    }

    struct CancelAwareRunner {
        started: Arc<AtomicUsize>,
    }

    impl ProcessRunner for CancelAwareRunner {
        async fn run(&self, request: RunRequest) -> Result<ProcessOutput, RunnerError> {
            self.started.fetch_add(1, Ordering::SeqCst);
            let Some(cancel) = request.cancel else {
                return Err(RunnerError::Io("read was not cancellable".into()));
            };
            cancel.cancelled().await;
            Err(RunnerError::Cancelled)
        }
    }

    async fn until_started(counter: &AtomicUsize, value: usize) {
        let began = std::time::Instant::now();
        while counter.load(Ordering::SeqCst) < value {
            if began.elapsed() > Duration::from_secs(2) {
                panic!("runner did not start");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn cancel_reads_stops_the_current_read_only() {
        let started = Arc::new(AtomicUsize::new(0));
        let scheduler = Arc::new(GitScheduler::new(
            CancelAwareRunner {
                started: Arc::clone(&started),
            },
            Arc::new(Shutdown::new()),
            Duration::from_secs(5),
            1024,
            Vec::new(),
        ));
        let running = Arc::clone(&scheduler);
        let first =
            tokio::spawn(async move { running.execute(job("repo", JobKind::Read, 1, 1)).await });
        until_started(&started, 1).await;
        scheduler.cancel_reads();
        assert_eq!(first.await.unwrap().unwrap_err().code, "cancelled");

        let running = Arc::clone(&scheduler);
        let second =
            tokio::spawn(async move { running.execute(job("repo", JobKind::Read, 2, 1)).await });
        until_started(&started, 2).await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(!second.is_finished());
        scheduler.cancel_reads();
        assert_eq!(second.await.unwrap().unwrap_err().code, "cancelled");
    }

    async fn blocking_file_read_observes_cancel_and_stale_generation() {
        let started = Arc::new(AtomicUsize::new(0));
        let scheduler = Arc::new(GitScheduler::new(
            RefuseRunner,
            Arc::new(Shutdown::new()),
            Duration::from_secs(2),
            1024,
            Vec::new(),
        ));
        let running = scheduler.clone();
        let running_started = started.clone();
        let task = tokio::spawn(async move {
            running
                .execute_blocking_read("repo", 20, 1, move |cancel| -> Result<(), AppError> {
                    running_started.fetch_add(1, Ordering::SeqCst);
                    while !cancel.is_cancelled() {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(AppError::new("cancelled", "读取已取消。"))
                })
                .await
        });
        until_started(&started, 1).await;
        scheduler.cancel_reads();
        assert_eq!(task.await.unwrap().unwrap_err().code, "cancelled");
        scheduler.bump_generation("repo");
        let error = scheduler
            .execute_blocking_read("repo", 21, 1, |_| -> Result<(), AppError> {
                panic!("stale filesystem read must not start")
            })
            .await
            .unwrap_err();
        assert_eq!(error.code, "stale");
        assert_eq!(error.generation, Some(2));
    }

    pub(crate) async fn activity_log_records_run_job_and_write_guard_without_env_or_stdin() {
        let scheduler = gated(GateRunner {
            current: Arc::new(AtomicUsize::new(0)),
            max: Arc::new(AtomicUsize::new(0)),
            delay: Duration::ZERO,
            started: StdMutex::new(None),
            release: None,
        });
        let mut read_job = job("repo-x", JobKind::Read, 100, 1);
        read_job.args = vec![
            "-c".into(),
            "http.extraHeader=Authorization: Basic c2VjcmV0X2Jhc2lj".into(),
            "fetch".into(),
        ];
        read_job.env = vec![(
            "GIT_CONFIG_VALUE_0".into(),
            "ENV_SECRET_DO_NOT_RECORD".into(),
        )];
        read_job.stdin = Some(b"password=STDIN_SECRET_DO_NOT_RECORD\n".to_vec());
        scheduler.execute(read_job).await.unwrap();

        let mut guard = scheduler.lock_write("repo-x", 101, 1).await.unwrap();
        guard
            .run(CommandSpec {
                program: PathBuf::from("git"),
                args: vec!["commit".into(), "-m".into(), "demo".into()],
                stdin: Some(b"ANOTHER_STDIN_SECRET".to_vec()),
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            })
            .await
            .unwrap();
        let next_gen = guard.finish();
        assert_eq!(next_gen, 2);

        let entries = scheduler.activity().list("repo-x");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].kind, GitActivityKind::Write);
        assert_eq!(entries[0].args, vec!["commit", "-m", "demo"]);
        assert_eq!(entries[1].kind, GitActivityKind::Read);
        assert_eq!(
            entries[1].args,
            vec!["-c", "http.extraHeader=[redacted]", "fetch"]
        );
        let serialized = serde_json::to_string(&entries).unwrap();
        assert!(!serialized.contains("ENV_SECRET_DO_NOT_RECORD"));
        assert!(!serialized.contains("STDIN_SECRET_DO_NOT_RECORD"));
        assert!(!serialized.contains("ANOTHER_STDIN_SECRET"));
        assert!(!serialized.contains("c2VjcmV0X2Jhc2lj"));
    }

    pub(crate) fn internal_request_ids_stay_outside_the_user_sequence() {
        let first = internal_request_id();
        let second = internal_request_id();
        assert!(first >= INTERNAL_REQUEST_BIT);
        assert!(second > first);
        for user in [1_u64, 2, 5, 41] {
            assert_ne!(first, user);
            assert_ne!(second, user);
            assert_ne!(first, user.wrapping_add(1));
            assert_ne!(second, user.wrapping_add(1));
        }
    }

    pub(crate) async fn reads_stop_at_two_concurrent_processes() {
        let current = Arc::new(AtomicUsize::new(0));
        let max = Arc::new(AtomicUsize::new(0));
        let scheduler = gated(GateRunner {
            current,
            max: max.clone(),
            delay: Duration::from_millis(80),
            started: StdMutex::new(None),
            release: None,
        });
        let mut tasks = Vec::new();
        for id in 1..=6 {
            let scheduler = scheduler.clone();
            tasks.push(tokio::spawn(async move {
                scheduler
                    .execute(job("repo", JobKind::Read, id, 1))
                    .await
                    .unwrap();
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }
        assert_eq!(max.load(Ordering::SeqCst), MAX_CONCURRENT_READS);
    }

    pub(crate) async fn cancel_reads_drops_waiting_reads_without_starting_git() {
        let started = Arc::new(AtomicUsize::new(0));
        let scheduler = Arc::new(GitScheduler::new(
            CancelAwareRunner {
                started: started.clone(),
            },
            Arc::new(Shutdown::new()),
            Duration::from_secs(5),
            1024,
            Vec::new(),
        ));
        // 占满读取许可，直接轮询后续 future 到排队态，避免依赖计时碰运气。
        let permits = scheduler
            .read_limit
            .clone()
            .acquire_many_owned(MAX_CONCURRENT_READS as u32)
            .await
            .unwrap();
        let read = scheduler.execute(job("repo", JobKind::Read, 1, 1));
        tokio::pin!(read);
        std::future::poll_fn(|cx| {
            assert!(std::future::Future::poll(read.as_mut(), cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        scheduler.cancel_reads();
        assert_eq!(read.await.unwrap_err().code, "cancelled");
        drop(permits);
        assert_eq!(started.load(Ordering::SeqCst), 0);
    }

    pub(crate) async fn blocking_file_reads_share_the_read_limit() {
        let current = Arc::new(AtomicUsize::new(0));
        let max = Arc::new(AtomicUsize::new(0));
        let scheduler = gated(GateRunner {
            current: Arc::new(AtomicUsize::new(0)),
            max: Arc::new(AtomicUsize::new(0)),
            delay: Duration::from_secs(1),
            started: StdMutex::new(None),
            release: None,
        });
        let mut tasks = Vec::new();
        for id in 1..=6 {
            let scheduler = scheduler.clone();
            let current = current.clone();
            let max = max.clone();
            tasks.push(tokio::spawn(async move {
                scheduler
                    .execute_blocking_read("repo", id, 1, move |_| {
                        let now = current.fetch_add(1, Ordering::SeqCst) + 1;
                        max.fetch_max(now, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(40));
                        current.fetch_sub(1, Ordering::SeqCst);
                        Ok(())
                    })
                    .await
                    .unwrap();
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }
        assert_eq!(max.load(Ordering::SeqCst), MAX_CONCURRENT_READS);
    }

    impl<R: ProcessRunner> GitScheduler<R> {
        fn lane_count(&self) -> usize {
            self.lanes
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .len()
        }
    }

    pub(crate) async fn prunes_idle_lanes_above_threshold_without_evicting_active_or_writing_lanes() {
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let release = Arc::new(tokio::sync::Notify::new());
        let scheduler = gated(GateRunner {
            current: Arc::new(AtomicUsize::new(0)),
            max: Arc::new(AtomicUsize::new(0)),
            delay: Duration::ZERO,
            started: StdMutex::new(Some(started_tx)),
            release: Some(release.clone()),
        });

        // 1) 一个持写锁的仓库（WriteGuard）+ 一个正在执行的写任务，均不得被回收。
        let write_guard = scheduler.lock_write("active-lock", 1, 1).await.unwrap();
        let running_write = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move {
                scheduler
                    .execute(job("active-running", JobKind::Write, 2, 1))
                    .await
            })
        };
        started_rx.await.unwrap();
        // 2) 一个已推进过代次的仓库：相比纯只读探测仓库应优先保留。
        assert_eq!(scheduler.bump_generation("mutated-repo"), 2);

        // 3) 模拟大量多仓轮询，创建远超 MAX_RETAINED_LANES 的只读空闲通道。
        let probe_total = MAX_RETAINED_LANES + 40;
        for idx in 0..probe_total {
            assert_eq!(scheduler.current_generation(&format!("probe-{idx}")), 1);
        }

        assert_eq!(
            scheduler.lane_count(),
            MAX_RETAINED_LANES,
            "空闲只读通道应在超出上限时自动回收"
        );
        // 正在持锁与运行中的通道未被回收，同一仓库后续写入仍按原写锁串行化。
        {
            let lanes_snapshot = scheduler
                .lanes
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            assert!(lanes_snapshot.contains_key("active-lock"));
            assert!(lanes_snapshot.contains_key("active-running"));
            assert!(
                lanes_snapshot.contains_key("mutated-repo"),
                "已推进代次的仓库应优先于纯只读探测仓库保留"
            );
            assert!(
                !lanes_snapshot.contains_key("probe-0"),
                "最旧的只读探测通道应被优先回收"
            );
        }

        // 确认写锁串行仍作用于同一个 RepoLane：另一条写入必须等待 write_guard 释放。
        let queued_write = {
            let scheduler = scheduler.clone();
            tokio::spawn(async move {
                scheduler.lock_write("active-lock", 3, 1).await.map(|g| g.finish())
            })
        };
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !queued_write.is_finished(),
            "通道未被替换，后续写入必须继续等待原 WriteGuard 释放"
        );
        drop(write_guard);
        assert_eq!(queued_write.await.unwrap().unwrap(), 1);

        // 释放运行中的写任务，并确认代次已推进到 2。
        release.notify_one();
        let finished = running_write.await.unwrap().unwrap();
        assert_eq!(finished.generation, 2);
        assert_eq!(scheduler.current_generation("active-running"), 2);
        assert_eq!(scheduler.current_generation("mutated-repo"), 2);
    }
}
