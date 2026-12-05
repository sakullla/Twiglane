//! HEAD 操作记录（reflog）与恢复。
//!
//! 列表与预览只读；恢复只用 `reset --keep`，并在写锁内重新核对：必须在本地分支上、
//! HEAD 仍是预览时的提交、没有进行中的合并/变基等操作、暂存区与已跟踪文件没有未提交改动。
//! 任何一项不满足都整体拒绝，不写入。恢复不推送。

use std::path::Path;

use crate::error::AppError;
use crate::git::command::{commit_brief_log_command, reflog_list_command, reset_keep_command, rev_parse_command};
use crate::git::gate::action_key;
use crate::git::ops::{git_failure, repo_key, require_git, Backend};
use crate::git::resolve::{
    attach_generation, ensure_no_index_lock, operation_from_snapshot, operation_in_guard,
    read_status, repo_root, run_read, run_spec, status_in_guard, write_lock,
};
use crate::git::runner::RealRunner;
use crate::git::schedule::{internal_request_id, WriteGuard};
use crate::model::{
    CommitBrief, ReflogEntry, ReflogList, ReflogRestorePreview, ReflogRestoreResult, StatusSnapshot,
};

/// 列表最多返回的记录数。
pub const REFLOG_LIMIT: usize = 100;
/// 预览里每一侧最多列出的提交数。
const PREVIEW_LIMIT: usize = 100;
const MAX_LISTED_PATHS: usize = 200;

/// 只读：HEAD 最近 100 条操作记录（动作、时间、提交）。
pub async fn reflog_list(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<ReflogList, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let (output, generation) = run_read(
        backend,
        &root,
        snapshot.generation,
        internal_request_id(),
        reflog_list_command(&git.path, &root, REFLOG_LIMIT + 1),
    )
    .await?;
    let mut entries = if output.exit_code == 0 {
        parse_reflog(&output.stdout)
    } else if snapshot.branch.unborn {
        // 还没有任何提交：没有可显示的记录。
        Vec::new()
    } else {
        return Err(git_failure("reflog_failed", &output, "无法读取操作记录。").with_generation(generation));
    };
    let truncated = entries.len() > REFLOG_LIMIT || output.stdout_truncated;
    entries.truncate(REFLOG_LIMIT);
    Ok(ReflogList {
        generation,
        head_oid: snapshot.branch.head_oid.clone(),
        branch: current_branch(&snapshot),
        detached: snapshot.branch.detached,
        entries,
        truncated,
    })
}

/// 只读：恢复到 `target` 后，当前分支将不再包含与重新找回的提交，以及能否恢复。
pub async fn reflog_restore_preview(
    backend: &Backend,
    path: &str,
    target: &str,
    generation: u64,
    request_id: u64,
) -> Result<ReflogRestorePreview, AppError> {
    let target = validate_target(target)?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let operation =
        operation_from_snapshot(backend, &root, &git.path, &snapshot, internal_request_id())
            .await?;
    let (verified, mut generation) = run_read(
        backend,
        &root,
        snapshot.generation,
        internal_request_id(),
        rev_parse_command(&git.path, &root, &format!("{target}^{{commit}}")),
    )
    .await?;
    if verified.exit_code != 0 {
        return Err(missing_target().with_generation(generation));
    }
    let blocked = blocker(&snapshot, &operation, None, &target);
    let head = snapshot.branch.head_oid.clone();
    let (mut dropped, mut dropped_truncated, mut recovered, mut recovered_truncated) =
        (Vec::new(), false, Vec::new(), false);
    if let Some(head) = head.as_deref().filter(|head| *head != target) {
        (dropped, dropped_truncated, generation) =
            read_briefs(backend, &root, &git.path, &format!("{target}..{head}"), generation).await?;
        (recovered, recovered_truncated, generation) =
            read_briefs(backend, &root, &git.path, &format!("{head}..{target}"), generation).await?;
    }
    let (can_restore, blocker_code, note) = match blocked {
        Some(error) => (false, Some(error.code), error.message),
        None => (
            true,
            None,
            format!(
                "将把 {} 恢复到 {}（reset --keep）。未提交的内容无法通过操作记录找回；恢复不会推送。",
                current_branch(&snapshot).unwrap_or_default(),
                short(&target)
            ),
        ),
    };
    Ok(ReflogRestorePreview {
        generation,
        target,
        head_oid: head,
        branch: current_branch(&snapshot),
        dropped,
        dropped_truncated,
        recovered,
        recovered_truncated,
        can_restore,
        blocker: blocker_code,
        note,
        local_paths: tracked_changes(&snapshot).into_iter().take(MAX_LISTED_PATHS).collect(),
    })
}

/// 确认后的恢复：写锁内复查后执行 `reset --keep <target>`。不推送。
pub async fn reflog_restore(
    backend: &Backend,
    path: &str,
    target: &str,
    expected_head: &str,
    generation: u64,
    request_id: u64,
) -> Result<ReflogRestoreResult, AppError> {
    let target = validate_target(target)?;
    let expected_head = validate_oid(expected_head).ok_or_else(|| {
        AppError::new("reflog_head_changed", "预览时的当前提交无效，未恢复。请重新打开操作记录。")
    })?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    ensure_no_index_lock(&root)?;
    let _gate = backend
        .actions
        .enter(action_key("reflog", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome =
        restore_in_guard(&mut guard, backend, &git.path, &root, &target, &expected_head).await;
    let generation = guard.finish();
    let branch = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    if snapshot.branch.head_oid.as_deref() != Some(target.as_str())
        || current_branch(&snapshot).as_deref() != Some(branch.as_str())
    {
        return Err(AppError::new(
            "reflog_unverified",
            "恢复命令已返回，但当前分支或提交与预期不一致。请刷新后核对，不要再次恢复。",
        )
        .with_generation(snapshot.generation));
    }
    Ok(ReflogRestoreResult {
        generation: snapshot.generation,
        previous_head: expected_head,
        head_oid: target,
        branch,
        snapshot,
    })
}

async fn restore_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    target: &str,
    expected_head: &str,
) -> Result<String, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if let Some(error) = blocker(&snapshot, &operation, Some(expected_head), target) {
        return Err(error);
    }
    let verified = run_spec(
        guard,
        rev_parse_command(git, root, &format!("{target}^{{commit}}")),
        false,
        false,
    )
    .await?;
    if verified.exit_code != 0 {
        return Err(missing_target());
    }
    let branch = current_branch(&snapshot).unwrap_or_default();
    let output = run_spec(guard, reset_keep_command(git, root, target), true, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "reflog_failed",
            &output,
            "没有恢复，当前分支与工作区保持原样。",
        ));
    }
    Ok(branch)
}

/// 恢复的前置条件。`expected_head` 为空时是预览（不核对 HEAD 是否变化）。
fn blocker(
    snapshot: &StatusSnapshot,
    operation: &str,
    expected_head: Option<&str>,
    target: &str,
) -> Option<AppError> {
    if snapshot.branch.unborn || snapshot.branch.detached || current_branch(snapshot).is_none() {
        return Some(AppError::new(
            "reflog_detached",
            "当前不在本地分支上（游离 HEAD）。请先切换到要恢复的分支，未恢复。",
        ));
    }
    if let Some(expected) = expected_head {
        if snapshot.branch.head_oid.as_deref() != Some(expected) {
            return Some(AppError::new(
                "reflog_head_changed",
                "当前提交在预览后已经变化，未恢复。请重新打开操作记录核对。",
            ));
        }
    }
    if operation != "none" {
        return Some(AppError::new(
            "reflog_operation",
            "仓库有进行中的合并、变基或冲突。请先完成或中止，未恢复。",
        ));
    }
    let dirty = tracked_changes(snapshot);
    if !dirty.is_empty() {
        return Some(AppError::new(
            "reflog_dirty",
            format!(
                "暂存区或工作区有 {} 处未提交改动。请先提交或临时保存，未恢复。",
                dirty.len()
            ),
        ));
    }
    if snapshot.branch.head_oid.as_deref() == Some(target) {
        return Some(AppError::new(
            "reflog_same",
            "当前分支已经在这个提交上，不需要恢复。",
        ));
    }
    None
}

fn tracked_changes(snapshot: &StatusSnapshot) -> Vec<String> {
    snapshot
        .files
        .iter()
        .filter(|file| !file.untracked)
        .map(|file| file.path.clone())
        .collect()
}

fn current_branch(snapshot: &StatusSnapshot) -> Option<String> {
    if snapshot.branch.detached || snapshot.branch.unborn {
        None
    } else {
        snapshot.branch.name.clone().filter(|name| !name.is_empty())
    }
}

fn missing_target() -> AppError {
    AppError::new(
        "reflog_target",
        "这条记录指向的提交已不存在或不是提交，未恢复。",
    )
}

fn validate_oid(oid: &str) -> Option<String> {
    let oid = oid.trim().to_ascii_lowercase();
    ((oid.len() == 40 || oid.len() == 64) && oid.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then_some(oid)
}

fn validate_target(target: &str) -> Result<String, AppError> {
    validate_oid(target).ok_or_else(|| AppError::new("reflog_target", "操作记录的提交标识无效，未恢复。"))
}

fn short(oid: &str) -> &str {
    &oid[..oid.len().min(7)]
}

async fn read_briefs(
    backend: &Backend,
    root: &Path,
    git: &Path,
    range: &str,
    generation: u64,
) -> Result<(Vec<CommitBrief>, bool, u64), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        commit_brief_log_command(git, root, range, PREVIEW_LIMIT + 1),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure("history_failed", &output, "无法读取提交列表。").with_generation(generation));
    }
    let mut commits = parse_briefs(&output.stdout);
    let truncated = commits.len() > PREVIEW_LIMIT || output.stdout_truncated;
    commits.truncate(PREVIEW_LIMIT);
    Ok((commits, truncated, generation))
}

fn parse_briefs(bytes: &[u8]) -> Vec<CommitBrief> {
    String::from_utf8_lossy(bytes)
        .split('\u{1e}')
        .filter_map(|record| {
            let record = record.trim_start_matches(['\n', '\r']);
            let mut fields = record.splitn(4, '\u{1f}');
            let oid = validate_oid(fields.next()?)?;
            let author_name = fields.next()?.to_string();
            let authored_at = fields.next()?.trim().parse().unwrap_or(0);
            let summary = fields.next().unwrap_or("").trim_end().to_string();
            Some(CommitBrief { oid, summary, author_name, authored_at })
        })
        .collect()
}

/// 解析 `%H\x1f%gd\x1f%gs\x1f%s\x1e`：`%gd` 在 `--date=unix` 下是 `HEAD@{<秒>}`。
pub(crate) fn parse_reflog(bytes: &[u8]) -> Vec<ReflogEntry> {
    String::from_utf8_lossy(bytes)
        .split('\u{1e}')
        .filter_map(|record| {
            let record = record.trim_start_matches(['\n', '\r']);
            let mut fields = record.splitn(4, '\u{1f}');
            let oid = validate_oid(fields.next()?)?;
            let selector = fields.next()?;
            let message = fields.next()?.trim().to_string();
            let summary = fields.next().unwrap_or("").trim_end().to_string();
            let at = selector
                .rsplit_once("@{")
                .and_then(|(_, rest)| rest.strip_suffix('}'))
                .and_then(|value| value.parse().ok())
                .unwrap_or(0);
            Some((oid, message, summary, at))
        })
        .enumerate()
        .map(|(index, (oid, message, summary, at))| ReflogEntry {
            index: index as u32,
            action: reflog_action(&message).to_string(),
            oid,
            message,
            at,
            summary,
        })
        .collect()
}

/// 由 `%gs` 的前缀归类动作：`commit (amend): …`、`rebase (finish): …`、`checkout: moving from …`。
pub(crate) fn reflog_action(message: &str) -> &'static str {
    let head = message.split(':').next().unwrap_or("").trim().to_ascii_lowercase();
    if head.starts_with("commit (amend)") {
        "amend"
    } else if head.starts_with("commit (merge)") {
        "merge"
    } else if head.starts_with("commit") {
        "commit"
    } else if head.starts_with("checkout") || head.starts_with("switch") {
        "checkout"
    } else if head.starts_with("rebase") {
        "rebase"
    } else if head.starts_with("reset") {
        "reset"
    } else if head.starts_with("merge") {
        "merge"
    } else if head.starts_with("pull") {
        "pull"
    } else if head.starts_with("cherry-pick") {
        "cherry-pick"
    } else if head.starts_with("revert") {
        "revert"
    } else if head.starts_with("clone") {
        "clone"
    } else if head.starts_with("branch") {
        "branch"
    } else {
        "other"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    use crate::git::ops::open_repository;

    fn git(dir: &Path, args: &[&str]) {
        let output = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .output()
            .unwrap();
        assert!(output.status.success(), "{args:?} {}", String::from_utf8_lossy(&output.stderr));
    }

    fn git_text(dir: &Path, args: &[&str]) -> String {
        let output = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .output()
            .unwrap();
        assert!(output.status.success(), "{args:?}");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn commit_file(repo: &Path, name: &str, text: &str, message: &str) {
        fs::write(repo.join(name), text).unwrap();
        git(repo, &["add", "--", name]);
        git(repo, &["commit", "-m", message]);
    }

    /// main: base → main-1；feature: base → feat-1 → feat-2。
    fn diverged(repo: &Path) {
        git(repo, &["init", "-b", "main"]);
        commit_file(repo, "base.txt", "base\n", "base");
        git(repo, &["switch", "-c", "feature"]);
        commit_file(repo, "feat.txt", "one\n", "feat-1");
        commit_file(repo, "feat.txt", "one\ntwo\n", "feat-2");
        git(repo, &["switch", "main"]);
        commit_file(repo, "main.txt", "main\n", "main-1");
        git(repo, &["switch", "feature"]);
    }

    #[test]
    fn parses_reflog_records_with_actions_and_times() {
        let a = "a".repeat(40);
        let b = "b".repeat(40);
        let raw = format!(
            "{a}\x1fHEAD@{{1700000100}}\x1frebase (finish): returning to refs/heads/feature\x1ffeat-2\x1e\n\
             {b}\x1fHEAD@{{1700000000}}\x1fcommit (amend): fix: typo\x1ffix: typo\x1e\n\
             not-an-oid\x1fHEAD@{{1}}\x1fcommit: x\x1fx\x1e\n"
        );
        let entries = parse_reflog(raw.as_bytes());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].index, 0);
        assert_eq!(entries[0].action, "rebase");
        assert_eq!(entries[0].at, 1_700_000_100);
        assert_eq!(entries[0].summary, "feat-2");
        assert_eq!(entries[1].index, 1);
        assert_eq!(entries[1].action, "amend");
        assert_eq!(entries[1].message, "commit (amend): fix: typo");
        for (message, action) in [
            ("commit: x", "commit"),
            ("commit (initial): x", "commit"),
            ("commit (merge): x", "merge"),
            ("checkout: moving from main to feature", "checkout"),
            ("reset: moving to HEAD~1", "reset"),
            ("merge topic: Fast-forward", "merge"),
            ("pull: Fast-forward", "pull"),
            ("cherry-pick: x", "cherry-pick"),
            ("something else", "other"),
        ] {
            assert_eq!(reflog_action(message), action, "{message}");
        }
    }

    #[tokio::test]
    async fn restores_the_branch_to_before_a_rebase() {
        let fixture = crate::test_support::git_fixture("reflog-rebase");
        let repo = fixture.repo("demo");
        diverged(&repo);
        let before = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["rebase", "main"]);
        let rebased = git_text(&repo, &["rev-parse", "HEAD"]);
        assert_ne!(before, rebased);
        fs::write(repo.join("scratch.txt"), "untracked stays\n").unwrap();

        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let opened = open_repository(&backend, &path, 1).await.unwrap();
        let list = reflog_list(&backend, &path, opened.generation, 2).await.unwrap();
        assert_eq!(list.branch.as_deref(), Some("feature"));
        assert_eq!(list.head_oid.as_deref(), Some(rebased.as_str()));
        assert!(!list.truncated);
        assert_eq!(list.entries[0].oid, rebased);
        assert_eq!(list.entries[0].action, "rebase");
        assert!(list.entries[0].at > 0);
        // 变基前的那一条：变基开始之前 HEAD 停在原来的 feature 上。
        let target = list
            .entries
            .iter()
            .find(|entry| entry.action != "rebase" && entry.oid == before)
            .expect("变基前的记录")
            .clone();

        let preview = reflog_restore_preview(&backend, &path, &target.oid, list.generation, 3)
            .await
            .unwrap();
        assert!(preview.can_restore, "{}", preview.note);
        assert!(preview.note.contains("未提交的内容无法"));
        assert_eq!(preview.head_oid.as_deref(), Some(rebased.as_str()));
        let dropped: Vec<_> = preview.dropped.iter().map(|commit| commit.summary.as_str()).collect();
        let recovered: Vec<_> = preview.recovered.iter().map(|commit| commit.summary.as_str()).collect();
        assert_eq!(dropped, ["feat-2", "feat-1", "main-1"]);
        assert_eq!(recovered, ["feat-2", "feat-1"]);

        let restored = reflog_restore(&backend, &path, &target.oid, &rebased, preview.generation, 4)
            .await
            .unwrap();
        assert_eq!(restored.head_oid, before);
        assert_eq!(restored.previous_head, rebased);
        assert_eq!(restored.branch, "feature");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), before);
        assert_eq!(git_text(&repo, &["symbolic-ref", "--short", "HEAD"]), "feature");
        assert!(!repo.join("main.txt").exists(), "工作区跟随恢复后的提交");
        assert_eq!(fs::read_to_string(repo.join("scratch.txt")).unwrap(), "untracked stays\n");
        assert_eq!(restored.snapshot.branch.head_oid.as_deref(), Some(before.as_str()));
        // 恢复本身也进入记录，可以再恢复回去。
        let again = reflog_list(&backend, &path, restored.generation, 5).await.unwrap();
        assert_eq!(again.entries[0].action, "reset");
        assert_eq!(again.entries[0].oid, before);
    }

    #[tokio::test]
    async fn refuses_dirty_detached_changed_head_and_running_operations() {
        let fixture = crate::test_support::git_fixture("reflog-refuse");
        let repo = fixture.repo("demo");
        diverged(&repo);
        let before = git_text(&repo, &["rev-parse", "HEAD"]);
        let older = git_text(&repo, &["rev-parse", "HEAD~1"]);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        open_repository(&backend, &path, 1).await.unwrap();
        let key = repo_key(&repo.canonicalize().unwrap());
        let generation_now = || backend.scheduler.current_generation(&key);

        // 已跟踪文件有未提交修改：预览标出原因，恢复整体拒绝且文件原样保留。
        fs::write(repo.join("feat.txt"), "local edit\n").unwrap();
        let preview = reflog_restore_preview(&backend, &path, &older, generation_now(), 2).await.unwrap();
        assert!(!preview.can_restore);
        assert_eq!(preview.blocker.as_deref(), Some("reflog_dirty"));
        assert_eq!(preview.local_paths, ["feat.txt"]);
        let dirty = reflog_restore(&backend, &path, &older, &before, generation_now(), 3).await.unwrap_err();
        assert_eq!(dirty.code, "reflog_dirty");
        assert_eq!(fs::read_to_string(repo.join("feat.txt")).unwrap(), "local edit\n");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), before);

        // 只暂存的改动同样拒绝。
        git(&repo, &["add", "--", "feat.txt"]);
        let staged = reflog_restore(&backend, &path, &older, &before, generation_now(), 4).await.unwrap_err();
        assert_eq!(staged.code, "reflog_dirty");
        git(&repo, &["reset", "-q", "--", "feat.txt"]);
        git(&repo, &["checkout", "--", "feat.txt"]);

        // 预览之后 HEAD 已变化：写锁内复查发现，拒绝。
        commit_file(&repo, "late.txt", "late\n", "late");
        let changed = reflog_restore(&backend, &path, &older, &before, generation_now(), 5).await.unwrap_err();
        assert_eq!(changed.code, "reflog_head_changed");
        let late = git_text(&repo, &["rev-parse", "HEAD"]);
        assert!(changed.generation.is_some());

        // 游离 HEAD：拒绝。
        git(&repo, &["switch", "--detach", "HEAD"]);
        let preview = reflog_restore_preview(&backend, &path, &older, generation_now(), 6).await.unwrap();
        assert_eq!(preview.blocker.as_deref(), Some("reflog_detached"));
        let detached = reflog_restore(&backend, &path, &older, &late, generation_now(), 7).await.unwrap_err();
        assert_eq!(detached.code, "reflog_detached");
        git(&repo, &["switch", "feature"]);

        // 无效与不存在的目标。
        let invalid = reflog_restore(&backend, &path, "HEAD~1", &late, generation_now(), 8).await.unwrap_err();
        assert_eq!(invalid.code, "reflog_target");
        let missing = reflog_restore(&backend, &path, &"0".repeat(40), &late, generation_now(), 9).await.unwrap_err();
        assert_eq!(missing.code, "reflog_target");

        // 进行中的合并（停在冲突上，仍在分支上）：拒绝。
        git(&repo, &["switch", "-c", "conflict", "main"]);
        commit_file(&repo, "feat.txt", "other\n", "conflicting");
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        let merged = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["merge", "feature"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .output()
            .unwrap();
        assert!(!merged.status.success(), "合并应停在冲突上");
        let running = reflog_restore(&backend, &path, &older, &head, generation_now(), 10).await.unwrap_err();
        assert_eq!(running.code, "reflog_operation");
        git(&repo, &["merge", "--abort"]);
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
    }
}
