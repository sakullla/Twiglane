// The shared Git activity log also compiles in the Agent crate, which defines `agent`.
#![allow(unexpected_cfgs)]

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex as StdMutex;
use std::time::Duration;

use crate::error::AppError;
use crate::git::ops::{canonical_existing, repo_key, validate_input_path, Backend};
use crate::git::runner::{ProcessOutput, RunnerError};
use crate::model::{GitActivityEntry, GitActivityKind, GitActivitySource, GitActivityStatus};
use crate::redact::{redact_arg, redact_excerpt};

/// 每个仓库最多保留的活动日志条数（内存环形缓冲，不落盘）。
pub const MAX_ACTIVITY_ENTRIES_PER_REPO: usize = 200;
/// 单条活动日志 stdout / stderr 摘要字节上限（2 KiB）。
pub const MAX_ACTIVITY_EXCERPT_BYTES: usize = 2 * 1024;
/// 内存态活动日志最多同时保留的仓库数量；超出时按 LRU 淘汰最久未使用的仓库。
pub const MAX_ACTIVITY_REPOS: usize = 24;

#[derive(Default)]
struct ActivityRepos {
    entries: HashMap<String, VecDeque<GitActivityEntry>>,
    /// 按最近使用顺序排列的仓库键：队头最旧，队尾最新。
    order: VecDeque<String>,
}

impl ActivityRepos {
    fn touch(&mut self, repo_key: &str) {
        if self.order.back().map(String::as_str) == Some(repo_key) {
            return;
        }
        if let Some(pos) = self.order.iter().position(|key| key == repo_key) {
            self.order.remove(pos);
        }
        self.order.push_back(repo_key.to_string());
    }

    fn record(&mut self, repo_key: &str, entry: GitActivityEntry, max_repos: usize) {
        if max_repos == 0 {
            return;
        }
        if !self.entries.contains_key(repo_key) {
            while self.entries.len() >= max_repos {
                let Some(evicted) = self.order.pop_front() else {
                    break;
                };
                self.entries.remove(&evicted);
            }
        }
        self.touch(repo_key);
        let queue = self
            .entries
            .entry(repo_key.to_string())
            .or_insert_with(|| VecDeque::with_capacity(MAX_ACTIVITY_ENTRIES_PER_REPO.min(32)));
        while queue.len() >= MAX_ACTIVITY_ENTRIES_PER_REPO {
            queue.pop_front();
        }
        queue.push_back(entry);
    }

    fn list(&mut self, repo_key: &str) -> Vec<GitActivityEntry> {
        let entries = match self.entries.get(repo_key) {
            Some(queue) => queue.iter().rev().cloned().collect(),
            None => return Vec::new(),
        };
        self.touch(repo_key);
        entries
    }

    fn remove(&mut self, repo_key: &str) -> bool {
        let existed = self.entries.remove(repo_key).is_some();
        if let Some(pos) = self.order.iter().position(|key| key == repo_key) {
            self.order.remove(pos);
        }
        existed
    }
}

fn default_source() -> GitActivitySource {
    #[cfg(feature = "agent")]
    {
        GitActivitySource::Remote
    }
    #[cfg(not(feature = "agent"))]
    {
        GitActivitySource::Local
    }
}

/// 按仓库隔离的内存态 Git 命令活动日志存储。
///
/// 写入前对 `args`、`stdout`、`stderr` 强制脱敏并截断，绝不接收或读取 `extra_env` 与 `stdin`。
pub struct ActivityLogStore {
    next_id: AtomicU64,
    source: GitActivitySource,
    max_repos: usize,
    repos: StdMutex<ActivityRepos>,
}

impl Default for ActivityLogStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ActivityLogStore {
    pub fn new() -> Self {
        Self::with_source(default_source())
    }

    pub fn with_source(source: GitActivitySource) -> Self {
        Self::with_source_and_cap(source, MAX_ACTIVITY_REPOS)
    }

    pub fn with_source_and_cap(source: GitActivitySource, max_repos: usize) -> Self {
        Self {
            next_id: AtomicU64::new(1),
            source,
            max_repos: max_repos.max(1),
            repos: StdMutex::new(ActivityRepos::default()),
        }
    }

    /// 记录一次 `ProcessRunner` / `run_process` 的执行结果。
    pub fn record_outcome(
        &self,
        repo_key: &str,
        kind: GitActivityKind,
        args: &[OsString],
        duration: Duration,
        result: &Result<ProcessOutput, RunnerError>,
    ) {
        match result {
            Ok(output) => {
                let status = if output.exit_code == 0 {
                    GitActivityStatus::Ok
                } else {
                    GitActivityStatus::Error
                };
                self.record_custom(
                    repo_key,
                    kind,
                    args,
                    duration,
                    status,
                    Some(output.exit_code),
                    &output.stdout,
                    &output.stderr,
                );
            }
            Err(RunnerError::Cancelled) => {
                self.record_custom(
                    repo_key,
                    kind,
                    args,
                    duration,
                    GitActivityStatus::Cancelled,
                    None,
                    &[],
                    "操作已取消。".as_bytes(),
                );
            }
            Err(RunnerError::Timeout) => {
                self.record_custom(
                    repo_key,
                    kind,
                    args,
                    duration,
                    GitActivityStatus::Error,
                    None,
                    &[],
                    "操作超时并已停止。".as_bytes(),
                );
            }
            Err(RunnerError::OutputLimit) => {
                self.record_custom(
                    repo_key,
                    kind,
                    args,
                    duration,
                    GitActivityStatus::Error,
                    None,
                    &[],
                    "命令输出超过上限，已停止读取。".as_bytes(),
                );
            }
            Err(RunnerError::Spawn(message)) | Err(RunnerError::Io(message)) => {
                self.record_custom(
                    repo_key,
                    kind,
                    args,
                    duration,
                    GitActivityStatus::Error,
                    None,
                    &[],
                    message.as_bytes(),
                );
            }
        }
    }

    /// 记录一次流式或其他直接执行的仓库 Git 命令。
    #[allow(clippy::too_many_arguments)]
    pub fn record_custom(
        &self,
        repo_key: &str,
        kind: GitActivityKind,
        args: &[OsString],
        duration: Duration,
        status: GitActivityStatus,
        exit_code: Option<i32>,
        stdout: &[u8],
        stderr: &[u8],
    ) {
        if repo_key.is_empty() {
            return;
        }
        let redacted_args: Vec<String> = args
            .iter()
            .map(|arg| redact_arg(&arg.to_string_lossy()))
            .collect();
        let entry = GitActivityEntry {
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            timestamp_ms: crate::state::now_ms(),
            source: self.source,
            kind,
            args: redacted_args,
            duration_ms: u64::try_from(duration.as_millis()).unwrap_or(u64::MAX),
            status,
            exit_code,
            stdout_excerpt: redact_excerpt(stdout, MAX_ACTIVITY_EXCERPT_BYTES),
            stderr_excerpt: redact_excerpt(stderr, MAX_ACTIVITY_EXCERPT_BYTES),
        };
        let mut repos = self
            .repos
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        repos.record(repo_key, entry, self.max_repos);
    }

    /// 返回指定仓库的脱敏活动日志（按时间倒序，最新在前），并刷新该仓库的 LRU 活跃位次。
    #[allow(dead_code)]
    pub fn list(&self, repo_key: &str) -> Vec<GitActivityEntry> {
        let mut repos = self
            .repos
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        repos.list(repo_key)
    }

    /// 清空指定仓库的活动日志，不影响其他仓库。
    #[allow(dead_code)]
    pub fn clear(&self, repo_key: &str) {
        let _ = self.prune_repo(repo_key);
    }

    /// 主动移除指定仓库的内存活动日志条目，释放其环形缓冲。若仓库原本存在则返回 `true`。
    #[allow(dead_code)]
    pub fn prune_repo(&self, repo_key: &str) -> bool {
        let mut repos = self
            .repos
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        repos.remove(repo_key)
    }

    /// 当前内存中保留活动日志的仓库数。
    #[allow(dead_code)]
    pub fn retained_repo_count(&self) -> usize {
        self.repos
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .entries
            .len()
    }
}

#[allow(dead_code)]
fn activity_repo_key(path: &str) -> Result<String, AppError> {
    let input = validate_input_path(path)?;
    match canonical_existing(&input) {
        Ok(root) => Ok(repo_key(&root)),
        Err(_) => Ok(repo_key(&input)),
    }
}

/// 读取当前仓库的内存态 Git 活动日志（按时间倒序）。
// T3 接入 Tauri IPC 与 remote-agent/v2 前仅由本模块测试调用。
#[allow(dead_code)]
pub fn git_activity_log(backend: &Backend, path: &str) -> Result<Vec<GitActivityEntry>, AppError> {
    let key = activity_repo_key(path)?;
    Ok(backend.scheduler.activity().list(&key))
}

/// 清空当前仓库的内存态 Git 活动日志。
#[allow(dead_code)]
pub fn clear_git_activity_log(backend: &Backend, path: &str) -> Result<(), AppError> {
    let key = activity_repo_key(path)?;
    backend.scheduler.activity().clear(&key);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ops::open_repository;

    #[test]
    fn enforces_ring_buffer_cap_repo_isolation_and_redaction() {
        let store = ActivityLogStore::with_source(GitActivitySource::Local);
        for index in 0..(MAX_ACTIVITY_ENTRIES_PER_REPO + 25) {
            store.record_outcome(
                "/repo/a",
                if index % 2 == 0 {
                    GitActivityKind::Read
                } else {
                    GitActivityKind::Write
                },
                &[
                    OsString::from("-c"),
                    OsString::from("http.extraHeader=Authorization: Basic YWxpY2U6c2VjcmV0"),
                    OsString::from("fetch"),
                    OsString::from("https://bob:ghp_abcdefghijklmnopqrstuvwxyz1234@example.com/org/repo.git"),
                    OsString::from(format!("step-{index}")),
                ],
                Duration::from_millis(12),
                &Ok(ProcessOutput {
                    exit_code: if index % 5 == 0 { 1 } else { 0 },
                    stdout: format!(
                        "token=supersecret_stdout_val {}",
                        "x".repeat(MAX_ACTIVITY_EXCERPT_BYTES + 1000)
                    )
                    .into_bytes(),
                    stderr: b"fatal: https://alice:my_pass@git.example.com/a.git Authorization: Bearer tok_1234567890"
                        .to_vec(),
                    stdout_truncated: false,
                }),
            );
        }
        store.record_outcome(
            "/repo/b",
            GitActivityKind::Read,
            &[OsString::from("status")],
            Duration::from_millis(3),
            &Err(RunnerError::Cancelled),
        );

        let entries_a = store.list("/repo/a");
        assert_eq!(entries_a.len(), MAX_ACTIVITY_ENTRIES_PER_REPO);
        // 倒序：最新在前，最早的 25 条已被淘汰
        assert_eq!(
            entries_a[0].args.last().map(String::as_str),
            Some("step-224")
        );
        assert_eq!(
            entries_a.last().unwrap().args.last().map(String::as_str),
            Some("step-25")
        );
        assert!(entries_a[0].id > entries_a.last().unwrap().id);

        // 脱敏与 2 KiB 上限验证
        let latest = &entries_a[0];
        assert_eq!(latest.source, GitActivitySource::Local);
        assert!(latest.stdout_excerpt.len() <= MAX_ACTIVITY_EXCERPT_BYTES);
        assert!(latest.stderr_excerpt.len() <= MAX_ACTIVITY_EXCERPT_BYTES);
        let serialized = serde_json::to_string(latest).unwrap();
        assert!(!serialized.contains("YWxpY2U6c2VjcmV0"), "{serialized}");
        assert!(!serialized.contains("ghp_abcdefghijklmnopqrstuvwxyz1234"), "{serialized}");
        assert!(!serialized.contains("supersecret_stdout_val"), "{serialized}");
        assert!(!serialized.contains("my_pass"), "{serialized}");
        assert!(!serialized.contains("tok_1234567890"), "{serialized}");

        // 跨仓隔离与清空
        let entries_b = store.list("/repo/b");
        assert_eq!(entries_b.len(), 1);
        assert_eq!(entries_b[0].status, GitActivityStatus::Cancelled);
        assert_eq!(entries_b[0].exit_code, None);

        store.clear("/repo/a");
        assert!(store.list("/repo/a").is_empty());
        assert_eq!(store.list("/repo/b").len(), 1);
    }

    #[tokio::test]
    async fn backend_operations_record_and_clear_activity_for_repository() {
        let fixture = crate::test_support::git_fixture("activity-backend");
        let repo = fixture.repo("demo");
        let run = |args: &[&str]| {
            let status = std::process::Command::new(crate::test_support::system_git())
                .current_dir(&repo)
                .args(args)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
                .env("GIT_AUTHOR_NAME", "Twiglane Test")
                .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
                .env("GIT_COMMITTER_NAME", "Twiglane Test")
                .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run(&["init", "-b", "main"]);
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        run(&["add", "README.md"]);
        run(&["commit", "-m", "init"]);

        let backend = fixture.backend();
        let opened = open_repository(&backend, &repo_key(&repo), 1).await.unwrap();
        assert_eq!(opened.summary.path, repo_key(&repo));

        let entries = git_activity_log(&backend, &repo_key(&repo)).unwrap();
        assert!(!entries.is_empty(), "open_repository should record git commands");
        assert!(
            entries
                .iter()
                .any(|entry| entry.args.iter().any(|arg| arg == "status")),
            "expected status command in activity log: {entries:?}"
        );

        clear_git_activity_log(&backend, &repo_key(&repo)).unwrap();
        assert!(git_activity_log(&backend, &repo_key(&repo)).unwrap().is_empty());
    }

    #[test]
    fn enforces_lru_repo_cap_and_supports_prune_repo() {
        let store = ActivityLogStore::with_source(GitActivitySource::Local);
        let record = |repo: &str, label: &str| {
            store.record_custom(
                repo,
                GitActivityKind::Read,
                &[OsString::from(label)],
                Duration::from_millis(1),
                GitActivityStatus::Ok,
                Some(0),
                b"ok",
                b"",
            );
        };

        for idx in 0..MAX_ACTIVITY_REPOS {
            record(&format!("/repo/{idx}"), &format!("cmd-{idx}"));
        }
        assert_eq!(store.retained_repo_count(), MAX_ACTIVITY_REPOS);

        // 访问 /repo/0 使其变为最近活跃；随后再插入 2 个新仓库应淘汰 /repo/1 与 /repo/2。
        assert_eq!(store.list("/repo/0").len(), 1);
        record("/repo/new-a", "cmd-a");
        record("/repo/new-b", "cmd-b");

        assert_eq!(store.retained_repo_count(), MAX_ACTIVITY_REPOS);
        assert_eq!(store.list("/repo/0").len(), 1, "最近访问过的仓库应保留");
        assert!(store.list("/repo/1").is_empty(), "最久未使用的仓库应被 LRU 淘汰");
        assert!(store.list("/repo/2").is_empty(), "次久未使用的仓库应被 LRU 淘汰");
        assert_eq!(store.list("/repo/3").len(), 1);
        assert_eq!(store.list("/repo/new-a").len(), 1);
        assert_eq!(store.list("/repo/new-b").len(), 1);

        // prune_repo 精确移除目标仓库并返回是否存在。
        assert!(store.prune_repo("/repo/new-a"));
        assert!(!store.prune_repo("/repo/new-a"));
        assert!(store.list("/repo/new-a").is_empty());
        assert_eq!(store.retained_repo_count(), MAX_ACTIVITY_REPOS - 1);
    }
}
