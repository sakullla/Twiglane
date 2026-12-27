//! R10：忽略规则编辑与取消跟踪。
//!
//! - `.gitignore`（仓库根）与 `info/exclude`（`git rev-parse --git-path` 解析，兼容附属工作区）的读取
//!   返回内容 + SHA-256；保存在写锁内复核 `expected_hash`，不一致返回 `file_changed`，一致才原子替换。
//! - 「被忽略但仍跟踪」的文件：`ls-files -z --cached --ignored --exclude-standard` 流式读取，
//!   最多保留 5000 条，其余只计数得到总数。
//! - 取消跟踪：`git rm --cached -r --ignore-unmatch --pathspec-from-file=- --pathspec-file-nul`，
//!   路径经 stdin 传入；写锁 + generation 保护，只动索引，不删除工作区文件。

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Instant;

use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use crate::error::AppError;
use crate::git::command::{git_path_command, ignored_tracked_files_command, untrack_paths_command};
use crate::git::gate::action_key;
use crate::git::ops::{git_failure, repo_key, require_git, safe_relative, Backend};
use crate::git::resolve::{ensure_no_index_lock, read_status, repo_root, run_read};
use crate::git::schedule::{internal_request_id, CommandSpec};
use crate::model::{
    GitActivityKind, GitActivityStatus, IgnoreFileContent, IgnoreFileKind, IgnoreFileWriteResult,
    IgnoredTrackedFiles, UntrackResult,
};

/// 忽略规则文件大小上限。
pub const MAX_IGNORE_FILE_BYTES: usize = 1024 * 1024;
/// 「被忽略但仍跟踪」最多返回的条数；也是单次取消跟踪的路径上限。
pub const MAX_IGNORED_TRACKED: usize = 5_000;
const MAX_GIT_PATH_BYTES: usize = 64 * 1024;
const MAX_STDERR_BYTES: usize = 16 * 1024;

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn display_relative(root: &Path, target: &Path) -> String {
    match target.strip_prefix(root) {
        Ok(relative) => relative.to_string_lossy().replace('\\', "/"),
        Err(_) => target.to_string_lossy().into_owned(),
    }
}

/// 解析忽略规则文件的绝对路径。`info/exclude` 交给 Git 解析（附属工作区位于公共 gitdir）。
fn resolve_target(
    root: &Path,
    kind: IgnoreFileKind,
    git_path_output: Option<&[u8]>,
) -> Result<PathBuf, AppError> {
    match kind {
        IgnoreFileKind::Gitignore => Ok(root.join(".gitignore")),
        IgnoreFileKind::Exclude => {
            let raw = git_path_output.unwrap_or_default();
            let text = String::from_utf8_lossy(raw);
            let line = text.lines().next().unwrap_or("").trim();
            if line.is_empty() {
                return Err(AppError::new(
                    "ignore_file_unsupported",
                    "无法定位 info/exclude 文件，没有读取或写入。",
                ));
            }
            let path = PathBuf::from(line);
            Ok(if path.is_absolute() {
                path
            } else {
                root.join(path)
            })
        }
    }
}

/// 读取当前文件内容（不存在时为 `None`）。拒绝符号链接、目录、超限与非 UTF-8 内容。
fn read_current(target: &Path) -> Result<Option<Vec<u8>>, AppError> {
    let meta = match fs::symlink_metadata(target) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(AppError::new(
                "ignore_file_read",
                "无法读取忽略规则文件。",
            ))
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(AppError::new(
            "ignore_file_unsupported",
            "忽略规则文件是符号链接或不是普通文件，未读取或写入。",
        ));
    }
    if meta.len() > MAX_IGNORE_FILE_BYTES as u64 {
        return Err(too_large_file());
    }
    let bytes =
        fs::read(target).map_err(|_| AppError::new("ignore_file_read", "无法读取忽略规则文件。"))?;
    if bytes.len() > MAX_IGNORE_FILE_BYTES {
        return Err(too_large_file());
    }
    if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
        return Err(AppError::new(
            "ignore_file_unsupported",
            "忽略规则文件不是 UTF-8 文本，未在应用内编辑。",
        ));
    }
    Ok(Some(bytes))
}

fn too_large_file() -> AppError {
    AppError::new(
        "ignore_file_too_large",
        "忽略规则文件超过 1 MiB，未在应用内编辑。",
    )
}

fn content_of(
    generation: u64,
    kind: IgnoreFileKind,
    display: String,
    bytes: Option<Vec<u8>>,
) -> IgnoreFileContent {
    match bytes {
        Some(bytes) => IgnoreFileContent {
            generation,
            kind,
            path: display,
            exists: true,
            hash: sha256_hex(&bytes),
            content: String::from_utf8(bytes).unwrap_or_default(),
        },
        None => IgnoreFileContent {
            generation,
            kind,
            path: display,
            exists: false,
            content: String::new(),
            hash: String::new(),
        },
    }
}

pub async fn ignore_file_read(
    backend: &Backend,
    path: &str,
    kind: IgnoreFileKind,
    generation: u64,
    request_id: u64,
) -> Result<IgnoreFileContent, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let git_path_output = match kind {
        IgnoreFileKind::Gitignore => None,
        IgnoreFileKind::Exclude => {
            let git = require_git(backend).await?;
            let (output, _) = run_read(
                backend,
                &root,
                generation,
                request_id,
                git_path_command(&git.path, &root, "info/exclude"),
            )
            .await?;
            if output.exit_code != 0 {
                return Err(git_failure(
                    "ignore_file_read",
                    &output,
                    "无法定位 info/exclude 文件。",
                ));
            }
            Some(output.stdout)
        }
    };
    let target = resolve_target(&root, kind, git_path_output.as_deref())?;
    let display = display_relative(&root, &target);
    let bytes = backend
        .scheduler
        .execute_blocking_read(&key, request_id, generation, move |_| {
            read_current(&target)
        })
        .await?;
    Ok(content_of(generation, kind, display, bytes))
}

fn validate_ignore_content(content: &str) -> Result<(), AppError> {
    if content.len() > MAX_IGNORE_FILE_BYTES {
        return Err(AppError::new(
            "ignore_file_too_large",
            "忽略规则超过 1 MiB，未保存。",
        ));
    }
    if content.contains('\0') {
        return Err(AppError::new(
            "ignore_file_invalid",
            "忽略规则不能包含 NUL 字符，未保存。",
        ));
    }
    Ok(())
}

/// 保存忽略规则；`expected_hash` 为读取时的哈希（文件原本不存在时为空串或 `None`）。
#[allow(clippy::too_many_arguments)]
pub async fn ignore_file_write(
    backend: &Backend,
    path: &str,
    kind: IgnoreFileKind,
    content: &str,
    expected_hash: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<IgnoreFileWriteResult, AppError> {
    validate_ignore_content(content)?;
    let expected = expected_hash
        .map(|hash| hash.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let git = require_git(backend).await?;
    let _gate = backend.actions.enter(action_key("ignore-file", &key))?;
    let mut guard = backend
        .scheduler
        .lock_write(&key, request_id, generation)
        .await?;
    let git_path_output = match kind {
        IgnoreFileKind::Gitignore => None,
        IgnoreFileKind::Exclude => {
            let (program, args) = git_path_command(&git.path, &root, "info/exclude");
            let output = guard
                .run(CommandSpec {
                    program,
                    args,
                    stdin: None,
                    truncate_stdout: false,
                    output_limit: Some(MAX_GIT_PATH_BYTES),
                    writes: false,
                })
                .await?;
            if output.exit_code != 0 {
                return Err(git_failure(
                    "ignore_file_write",
                    &output,
                    "无法定位 info/exclude 文件，未保存。",
                ));
            }
            Some(output.stdout)
        }
    };
    let target = resolve_target(&root, kind, git_path_output.as_deref())?;
    let display = display_relative(&root, &target);
    let current = read_current(&target)?;
    let current_hash = current.as_deref().map(sha256_hex).unwrap_or_default();
    if current_hash != expected {
        return Err(AppError::new(
            "file_changed",
            "忽略规则文件在读取后已被修改，未保存。请重新加载或对比后再保存。",
        ));
    }
    let bytes = content.as_bytes().to_vec();
    if let Err(error) = crate::atomic::atomic_write(&target, &bytes) {
        // 替换失败时目标可能已有变化：照常推进 generation，让界面重新读取。
        guard.mark_written();
        let next = guard.finish();
        return Err(AppError::new(
            "ignore_file_write",
            format!(
                "保存忽略规则失败：{}",
                crate::redact::redact_error_text(&error.to_string())
            ),
        )
        .with_generation(next));
    }
    guard.mark_written();
    let next_generation = guard.finish();
    let snapshot = settle_read!(backend, &root, next_generation, |current| {
        read_status(backend, &root, current, internal_request_id()).await
    })?;
    Ok(IgnoreFileWriteResult {
        generation: snapshot.generation,
        file: content_of(snapshot.generation, kind, display, Some(bytes)),
        snapshot,
    })
}

/// 流式统计 NUL 分隔的路径：保留前 `limit` 条，其余只计数，内存不随总数增长。
#[derive(Debug, Default)]
struct NulPathCollector {
    paths: Vec<String>,
    total: u64,
    pending: Vec<u8>,
    limit: usize,
}

impl NulPathCollector {
    fn new(limit: usize) -> Self {
        Self {
            limit,
            ..Self::default()
        }
    }

    fn feed(&mut self, chunk: &[u8]) {
        let mut rest = chunk;
        while let Some(index) = rest.iter().position(|byte| *byte == 0) {
            let (record, tail) = rest.split_at(index);
            if self.pending.is_empty() {
                self.push(record);
            } else {
                let mut joined = std::mem::take(&mut self.pending);
                joined.extend_from_slice(record);
                self.push(&joined);
            }
            rest = &tail[1..];
        }
        if !rest.is_empty() {
            if self.paths.len() < self.limit {
                self.pending.extend_from_slice(rest);
            } else if self.pending.is_empty() {
                // 超过上限后只需知道残段非空，不再缓存内容。
                self.pending.push(b'x');
            }
        }
    }

    fn push(&mut self, record: &[u8]) {
        if record.is_empty() {
            return;
        }
        self.total += 1;
        if self.paths.len() < self.limit {
            self.paths.push(String::from_utf8_lossy(record).into_owned());
        }
    }

    fn finish(mut self) -> (Vec<String>, u64) {
        if !self.pending.is_empty() {
            let pending = std::mem::take(&mut self.pending);
            self.push(&pending);
        }
        (self.paths, self.total)
    }
}

type StreamedList = ((Vec<String>, u64), Option<i32>, Vec<u8>);

pub async fn ignored_tracked_files(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<IgnoredTrackedFiles, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let git = require_git(backend).await?;
    let (program, args) = ignored_tracked_files_command(&git.path, &root);
    let log_args: Vec<OsString> = args.clone();
    let started = Instant::now();
    let collected: Result<StreamedList, AppError> = backend
        .scheduler
        .execute_streaming_read(&key, request_id, generation, |_| async {
            let mut command = tokio::process::Command::new(&program);
            #[cfg(windows)]
            command.creation_flags(0x0800_0000);
            command
                .args(&args)
                .envs(backend.runner.extra_env.iter().cloned())
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            let mut child = command
                .spawn()
                .map_err(|_| AppError::new("git_spawn", "无法启动 Git。"))?;
            let mut stdout = child
                .stdout
                .take()
                .ok_or_else(|| AppError::new("git_io", "无法读取 Git 输出。"))?;
            let mut stderr = child
                .stderr
                .take()
                .ok_or_else(|| AppError::new("git_io", "无法读取 Git 输出。"))?;
            // stderr 在独立任务里排空并只保留有界前缀，避免与 stdout 互相阻塞。
            let stderr_task = tokio::spawn(async move {
                let mut kept = Vec::new();
                let mut buffer = [0u8; 4096];
                loop {
                    match stderr.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            if kept.len() < MAX_STDERR_BYTES {
                                kept.extend_from_slice(&buffer[..read]);
                            }
                        }
                    }
                }
                kept
            });
            let mut collector = NulPathCollector::new(MAX_IGNORED_TRACKED);
            let mut buffer = vec![0u8; 64 * 1024];
            loop {
                let read = stdout
                    .read(&mut buffer)
                    .await
                    .map_err(|_| AppError::new("git_io", "读取 Git 输出失败。"))?;
                if read == 0 {
                    break;
                }
                collector.feed(&buffer[..read]);
            }
            let status = child
                .wait()
                .await
                .map_err(|_| AppError::new("git_io", "Git 进程中断。"))?;
            let stderr_bytes = stderr_task.await.unwrap_or_default();
            Ok((collector.finish(), status.code(), stderr_bytes))
        })
        .await;
    let ((paths, total), exit_code, stderr) = match collected {
        Ok(result) => result,
        Err(error) => {
            if error.code != "stale" {
                let status = if error.code == "cancelled" {
                    GitActivityStatus::Cancelled
                } else {
                    GitActivityStatus::Error
                };
                backend.scheduler.activity().record_custom(
                    &key,
                    GitActivityKind::Read,
                    &log_args,
                    started.elapsed(),
                    status,
                    None,
                    &[],
                    error.message.as_bytes(),
                );
            }
            return Err(error);
        }
    };
    let ok = exit_code == Some(0);
    backend.scheduler.activity().record_custom(
        &key,
        GitActivityKind::Read,
        &log_args,
        started.elapsed(),
        if ok {
            GitActivityStatus::Ok
        } else {
            GitActivityStatus::Error
        },
        exit_code,
        &[],
        &stderr,
    );
    if !ok {
        let output = crate::git::runner::ProcessOutput {
            exit_code: exit_code.unwrap_or(-1),
            stdout: Vec::new(),
            stderr,
            stdout_truncated: false,
        };
        return Err(git_failure(
            "ignored_tracked_failed",
            &output,
            "无法列出被忽略但仍跟踪的文件。",
        ));
    }
    let truncated = total > paths.len() as u64;
    Ok(IgnoredTrackedFiles {
        generation,
        paths,
        total,
        truncated,
    })
}

/// 校验并规范化要取消跟踪的路径（仓库相对、去重、不含换行）。
fn normalize_untrack_paths(paths: &[String]) -> Result<Vec<String>, AppError> {
    if paths.is_empty() {
        return Err(AppError::new(
            "untrack_empty",
            "请先选择要取消跟踪的文件，未做任何修改。",
        ));
    }
    if paths.len() > MAX_IGNORED_TRACKED {
        return Err(AppError::new(
            "untrack_too_many",
            format!("一次最多取消跟踪 {MAX_IGNORED_TRACKED} 个文件，未做任何修改。"),
        ));
    }
    let mut seen = HashSet::new();
    let mut normalized = Vec::with_capacity(paths.len());
    for raw in paths {
        let relative = safe_relative(raw)?;
        let text = relative.to_string_lossy().replace('\\', "/");
        let text = text.trim_start_matches("./").to_string();
        if text.is_empty() || text == "." {
            return Err(AppError::new(
                "invalid_path",
                "不能取消跟踪整个仓库，未做任何修改。",
            ));
        }
        if seen.insert(text.clone()) {
            normalized.push(text);
        }
    }
    Ok(normalized)
}

/// 解析 `git rm` 逐条输出的 `rm '<path>'`（该行不做本地化与引号转义；路径已拒绝换行）。
fn parse_rm_output(stdout: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(stdout)
        .lines()
        .filter_map(|line| {
            line.trim_end_matches('\r')
                .strip_prefix("rm '")
                .and_then(|rest| rest.strip_suffix('\''))
                .map(str::to_string)
        })
        .collect()
}

pub async fn untrack_paths(
    backend: &Backend,
    path: &str,
    paths: &[String],
    generation: u64,
    request_id: u64,
) -> Result<UntrackResult, AppError> {
    let normalized = normalize_untrack_paths(paths)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend.actions.enter(action_key("untrack", &key))?;
    let mut guard = backend
        .scheduler
        .lock_write(&key, request_id, generation)
        .await?;
    ensure_no_index_lock(&root)?;
    let mut stdin = Vec::new();
    for entry in &normalized {
        stdin.extend_from_slice(entry.as_bytes());
        stdin.push(0);
    }
    let (program, args) = untrack_paths_command(&git.path, &root);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: Some(stdin),
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await;
    let next_generation = guard.finish();
    let output = output.map_err(|error| error.with_generation(next_generation))?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "untrack_failed",
            &output,
            "取消跟踪失败，工作区文件未被删除。",
        )
        .with_generation(next_generation));
    }
    let untracked = parse_rm_output(&output.stdout);
    let snapshot = settle_read!(backend, &root, next_generation, |current| {
        read_status(backend, &root, current, internal_request_id()).await
    })?;
    Ok(UntrackResult {
        generation: snapshot.generation,
        untracked,
        snapshot,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::git::ops::open_repository;

    fn git(repo: &Path, args: &[&str]) {
        let status = std::process::Command::new(crate::test_support::system_git())
            .current_dir(repo)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    fn init_repo(fixture: &crate::test_support::GitFixture) -> PathBuf {
        let repo = fixture.repo("app");
        git(&repo, &["init", "-b", "main"]);
        repo
    }

    /// 忽略文件写入检测冲突、保留原内容，目标不能越出仓库。
    #[test]
    fn ignore_files_stay_inside_the_repository_and_detect_conflicts() {
        crate::test_support::steps![
            untrack_paths_are_relative_deduplicated_and_bounded,
            async reads_and_writes_ignore_files_with_hash_conflict_detection,
            async lists_ignored_tracked_files_and_untracks_without_deleting,
            crate::git::workspace::tests::appending_keeps_existing_content_and_line_endings,
            crate::git::workspace::tests::targets_must_stay_inside_the_repository,
            crate::git::workspace::tests::ignore_rules_are_single_line_and_not_negations,
            async crate::git::workspace::tests::status_lists_files_and_local_exclude_does_not_enter_the_commit,
        ];
    }

    fn untrack_paths_are_relative_deduplicated_and_bounded() {
        assert_eq!(
            normalize_untrack_paths(&["a/b.log".into(), "./a/b.log".into(), "c.log".into()])
                .unwrap(),
            ["a/b.log", "c.log"]
        );
        assert_eq!(
            normalize_untrack_paths(&[]).unwrap_err().code,
            "untrack_empty"
        );
        for bad in ["../x", "a\nb", "", "."] {
            assert!(
                normalize_untrack_paths(&[bad.to_string()]).is_err(),
                "{bad:?}"
            );
        }
        let many: Vec<String> = (0..=MAX_IGNORED_TRACKED).map(|i| format!("f{i}")).collect();
        assert_eq!(
            normalize_untrack_paths(&many).unwrap_err().code,
            "untrack_too_many"
        );
        assert_eq!(
            parse_rm_output(b"rm 'a b.log'\nrm 'dir/c.log'\n"),
            ["a b.log", "dir/c.log"]
        );
    }

    async fn reads_and_writes_ignore_files_with_hash_conflict_detection() {
        let fixture = crate::test_support::git_fixture("ignore-file-edit");
        let repo = init_repo(&fixture);
        let backend = fixture.backend();
        let key = repo_key(&repo);
        let opened = open_repository(&backend, &key, 1).await.unwrap();

        // 不存在：空内容、空哈希
        let missing = ignore_file_read(&backend, &key, IgnoreFileKind::Gitignore, opened.generation, 2)
            .await
            .unwrap();
        assert!(!missing.exists);
        assert_eq!(missing.hash, "");
        assert_eq!(missing.path, ".gitignore");

        // 以空哈希创建
        let created = ignore_file_write(
            &backend,
            &key,
            IgnoreFileKind::Gitignore,
            "*.log\n",
            Some(""),
            opened.generation,
            3,
        )
        .await
        .unwrap();
        assert!(created.file.exists);
        assert_eq!(created.file.hash, sha256_hex(b"*.log\n"));
        assert!(created.generation > opened.generation);
        assert_eq!(fs::read_to_string(repo.join(".gitignore")).unwrap(), "*.log\n");

        let read = ignore_file_read(&backend, &key, IgnoreFileKind::Gitignore, created.generation, 4)
            .await
            .unwrap();
        assert_eq!(read.content, "*.log\n");
        assert_eq!(read.hash, created.file.hash);

        // 外部修改后用旧哈希保存 -> file_changed，文件保持外部内容
        fs::write(repo.join(".gitignore"), "*.tmp\n").unwrap();
        let conflict = ignore_file_write(
            &backend,
            &key,
            IgnoreFileKind::Gitignore,
            "*.bak\n",
            Some(&read.hash),
            created.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(conflict.code, "file_changed");
        assert_eq!(fs::read_to_string(repo.join(".gitignore")).unwrap(), "*.tmp\n");
        // 文件已存在却按「不存在」保存，同样冲突
        let conflict = ignore_file_write(
            &backend,
            &key,
            IgnoreFileKind::Gitignore,
            "*.bak\n",
            None,
            created.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(conflict.code, "file_changed");

        // info/exclude：经 git rev-parse --git-path 定位
        let exclude = ignore_file_read(&backend, &key, IgnoreFileKind::Exclude, created.generation, 7)
            .await
            .unwrap();
        assert!(exclude.path.ends_with("info/exclude"), "{}", exclude.path);
        let expected = exclude.exists.then_some(exclude.hash.as_str());
        let saved = ignore_file_write(
            &backend,
            &key,
            IgnoreFileKind::Exclude,
            "secret.txt\n",
            expected,
            created.generation,
            8,
        )
        .await
        .unwrap();
        assert_eq!(saved.file.content, "secret.txt\n");
        assert_eq!(
            fs::read_to_string(repo.join(".git").join("info").join("exclude")).unwrap(),
            "secret.txt\n"
        );

        // 过期 generation 拒绝
        let stale = ignore_file_write(
            &backend,
            &key,
            IgnoreFileKind::Exclude,
            "x\n",
            Some(&saved.file.hash),
            created.generation,
            9,
        )
        .await
        .unwrap_err();
        assert_eq!(stale.code, "stale");
        let invalid = ignore_file_write(
            &backend,
            &key,
            IgnoreFileKind::Gitignore,
            "a\0b",
            None,
            saved.generation,
            10,
        )
        .await
        .unwrap_err();
        assert_eq!(invalid.code, "ignore_file_invalid");
    }

    async fn lists_ignored_tracked_files_and_untracks_without_deleting() {
        let fixture = crate::test_support::git_fixture("ignore-untrack");
        let repo = init_repo(&fixture);
        fs::create_dir_all(repo.join("build")).unwrap();
        fs::write(repo.join("keep.txt"), "keep\n").unwrap();
        fs::write(repo.join("debug.log"), "log\n").unwrap();
        fs::write(repo.join("build").join("out file.bin"), "bin\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "init"]);
        fs::write(repo.join(".gitignore"), "*.log\nbuild/\n").unwrap();

        let backend = fixture.backend();
        let key = repo_key(&repo);
        let opened = open_repository(&backend, &key, 1).await.unwrap();
        let listed = ignored_tracked_files(&backend, &key, opened.generation, 2)
            .await
            .unwrap();
        let mut paths = listed.paths.clone();
        paths.sort();
        assert_eq!(paths, ["build/out file.bin", "debug.log"]);
        assert_eq!(listed.total, 2);
        assert!(!listed.truncated);

        let result = untrack_paths(&backend, &key, &listed.paths, opened.generation, 3)
            .await
            .unwrap();
        let mut untracked = result.untracked.clone();
        untracked.sort();
        assert_eq!(untracked, ["build/out file.bin", "debug.log"]);
        assert!(result.generation > opened.generation);
        // 工作区文件保留
        assert!(repo.join("debug.log").exists());
        assert!(repo.join("build").join("out file.bin").exists());

        let after = ignored_tracked_files(&backend, &key, result.generation, 4)
            .await
            .unwrap();
        assert_eq!(after.total, 0);
        assert!(after.paths.is_empty());

        // 过期 generation 拒绝
        let stale = untrack_paths(&backend, &key, &["keep.txt".to_string()], opened.generation, 5)
            .await
            .unwrap_err();
        assert_eq!(stale.code, "stale");
        // 越界路径拒绝
        let escaped = untrack_paths(&backend, &key, &["../x".to_string()], result.generation, 6)
            .await
            .unwrap_err();
        assert_eq!(escaped.code, "invalid_path");
    }
}
