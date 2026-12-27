//! 删除 `git worktree add` 建出来的附属工作区。
//!
//! 约束：
//! - 只接受附属工作区；主工作区、子模块、普通目录一律拒绝，绝不退化成删目录；
//! - 删除交给 `git worktree remove`，在主仓库的写锁里执行，参数逐个传入不经过 shell；
//! - 默认不带 `--force`：有未提交改动或未跟踪文件时 Git 拒绝，返回 `worktree_dirty`，
//!   由界面再确认一次才带 `--force`；锁定的工作区（`git worktree lock`）始终拒绝；
//! - 成功后把它移出最近列表，分支本身和提交都保留。

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::AppError;
use crate::git::command::{
    worktree_list_command, worktree_lock_command, worktree_prune_command, worktree_remove_command,
    worktree_unlock_command,
};
use crate::git::gate::action_key;
use crate::git::heads::{linked_main, parse_worktree_list, resolve_git_dir};
use crate::git::ops::{
    canonical_existing, forget_recent, git_failure, repo_key, require_git, run_git,
    validate_input_path, Backend,
};
use crate::git::resolve::{attach_generation, run_spec, write_lock};
use crate::git::schedule::{internal_request_id, JobKind};
use crate::model::{
    BranchListing, RecentRepo, WorktreeLockResult, WorktreePruneEntry, WorktreePrunePreview,
    WorktreePruneResult,
};
use crate::redact::redact_error_text;

/// 兼容 4 参调用方（如 `remote-agent/v2`）；委托给 [`remove_worktree_with_main`]。
#[allow(dead_code)]
pub async fn remove_worktree(
    backend: &Backend,
    path: &str,
    force: bool,
    request_id: u64,
) -> Result<Vec<RecentRepo>, AppError> {
    remove_worktree_with_main(backend, path, force, request_id, None).await
}

/// 删除附属工作区；当目标目录已不存在时，借助 `main_path`（或最近列表兜底）定位主仓库，
/// 在主仓库写锁内通过 `git worktree list --porcelain` 精确核实后仅移除该单条失效记录。
pub async fn remove_worktree_with_main(
    backend: &Backend,
    path: &str,
    force: bool,
    request_id: u64,
    main_path: Option<&str>,
) -> Result<Vec<RecentRepo>, AppError> {
    let input = validate_input_path(path)?;
    match canonical_existing(&input) {
        Ok(root) => {
            let main = resolve_git_dir(&root)
                .and_then(|git_dir| linked_main(&root, &git_dir))
                .ok_or_else(|| {
                    AppError::new(
                        "not_worktree",
                        "这个目录不是附属工作区（git worktree），未删除任何文件。",
                    )
                })?;
            remove_linked_worktree(backend, &main, None, &root, force, request_id).await?;
            forget_recent(backend, path)
        }
        Err(error) => {
            if matches!(
                std::fs::symlink_metadata(&input),
                Err(io_error) if io_error.kind() == std::io::ErrorKind::NotFound
            ) {
                remove_missing_worktree(backend, &input, path, request_id, main_path).await
            } else {
                Err(error)
            }
        }
    }
}

async fn find_main_for_missing_worktree(
    backend: &Backend,
    git_path: &Path,
    target_key: &str,
    main_path: Option<&str>,
) -> Result<PathBuf, AppError> {
    if let Some(provided) = main_path.map(str::trim).filter(|value| !value.is_empty()) {
        let (_, main) = repo_anchor(provided)?;
        return Ok(main);
    }
    let recents = backend.store.snapshot().recent;
    let mut seen = HashSet::new();
    for repo in recents {
        let Ok((_, candidate_main)) = repo_anchor(&repo.path) else {
            continue;
        };
        let norm = normalize_worktree_key(&candidate_main);
        if !seen.insert(norm) {
            continue;
        }
        let (program, args) = worktree_list_command(git_path, &candidate_main);
        let Ok(listed) = run_git(
            backend,
            &repo_key(&candidate_main),
            JobKind::Read,
            internal_request_id(),
            program,
            args,
            None,
        )
        .await
        else {
            continue;
        };
        if listed.output.exit_code != 0 {
            continue;
        }
        let entries = parse_worktree_list(&String::from_utf8_lossy(&listed.output.stdout));
        if entries
            .iter()
            .any(|entry| normalize_worktree_key(&entry.path) == target_key)
        {
            return Ok(candidate_main);
        }
    }
    Err(AppError::new(
        "not_worktree",
        "找不到注册该工作区的主仓库，未删除任何文件。",
    ))
}

async fn remove_missing_worktree(
    backend: &Backend,
    input: &Path,
    raw_path: &str,
    request_id: u64,
    main_path: Option<&str>,
) -> Result<Vec<RecentRepo>, AppError> {
    let target_key = normalize_worktree_key(input);
    let git = require_git(backend).await?;
    let main = find_main_for_missing_worktree(backend, &git.path, &target_key, main_path).await?;
    let main_repo_key = repo_key(&main);
    let main_norm = normalize_worktree_key(&main);
    let _gate = backend
        .actions
        .enter(action_key("worktree", &main_repo_key))?;
    let mut guard = match write_lock(
        backend,
        &main,
        backend.scheduler.current_generation(&main_repo_key),
        request_id,
    )
    .await
    {
        Err(error) if error.code == "stale" => {
            let next = error
                .generation
                .unwrap_or_else(|| backend.scheduler.current_generation(&main_repo_key));
            write_lock(backend, &main, next, request_id).await?
        }
        other => other?,
    };
    let outcome = async {
        let listed = run_spec(
            &mut guard,
            worktree_list_command(&git.path, &main),
            false,
            false,
        )
        .await?;
        if listed.exit_code != 0 {
            return Err(git_failure(
                "worktree_remove_failed",
                &listed,
                "无法读取工作区列表，未执行删除。",
            ));
        }
        let entries = parse_worktree_list(&String::from_utf8_lossy(&listed.stdout));
        let Some((index, matched)) = entries
            .into_iter()
            .enumerate()
            .find(|(_, entry)| normalize_worktree_key(&entry.path) == target_key)
        else {
            return Err(AppError::new(
                "not_worktree",
                "该路径未在主仓库的工作区列表中注册，未删除任何文件。",
            ));
        };
        if index == 0 || normalize_worktree_key(&matched.path) == main_norm || matched.bare {
            return Err(AppError::new(
                "not_worktree",
                "这个目录不是附属工作区（git worktree），未删除任何文件。",
            ));
        }
        if matched.locked {
            return Err(AppError::new(
                "worktree_locked",
                "该工作区已被锁定（git worktree lock），未删除。请先解锁该工作区后再试。",
            ));
        }
        // 写锁内复核目录仍缺失：若在拿锁前目录重新出现，绝不走空工作区路径，也不带 --force。
        if !matches!(
            std::fs::symlink_metadata(&matched.path),
            Err(io_error) if io_error.kind() == std::io::ErrorKind::NotFound
        ) || !matches!(
            std::fs::symlink_metadata(input),
            Err(io_error) if io_error.kind() == std::io::ErrorKind::NotFound
        ) {
            return Err(AppError::new(
                "worktree_exists",
                "目标工作区目录现已存在，请刷新列表后按常规工作区重新确认删除。",
            ));
        }
        let removed = run_spec(
            &mut guard,
            worktree_remove_command(&git.path, &main, None, &matched.path, false),
            true,
            false,
        )
        .await?;
        if removed.exit_code != 0 {
            return Err(classify_worktree_remove_error(&removed.stderr));
        }
        Ok(matched.path)
    }
    .await;
    let _generation = guard.finish();
    let matched_path = outcome?;
    let mut recent = forget_recent(backend, raw_path)?;
    let matched_key = repo_key(&matched_path);
    if matched_key != raw_path {
        recent = backend.store.forget_recent(&matched_key)?;
    }
    Ok(recent)
}

/// 删除工作区时可以顺手处理的分支：工作区检出的本地分支，以及它的同名远程分支。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBranchPlan {
    /// 工作区当前检出的本地分支；游离 HEAD 时为空。
    pub branch: Option<String>,
    pub branch_merged: bool,
    /// 同名远程分支（remote/name）：优先同名的上游，否则 origin/同名。
    /// 名称不同的上游不算——顺手删掉一个别名的远程分支太容易出意外。
    pub remote_branch: Option<String>,
    pub remote_merged: bool,
    /// 判定合入用到的主干（例如 main、origin/main）。
    pub merge_bases: Vec<String>,
}

/// 工作区已删除后，分支处理各自的结果：部分失败不回滚，如实说明哪一步没完成。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoval {
    pub recent: Vec<RecentRepo>,
    pub branch: Option<String>,
    pub branch_deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch_error: Option<AppError>,
    pub remote_branch: Option<String>,
    pub remote_deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_error: Option<AppError>,
}

fn linked_root(path: &str) -> Result<(PathBuf, PathBuf), AppError> {
    let input = validate_input_path(path)?;
    let root = canonical_existing(&input)?;
    let main = resolve_git_dir(&root)
        .and_then(|git_dir| linked_main(&root, &git_dir))
        .ok_or_else(|| {
            AppError::new(
                "not_worktree",
                "这个目录不是附属工作区（git worktree），未删除任何文件。",
            )
        })?;
    Ok((root, main))
}

/// 主仓库的分支列表（带合入标记）。主仓库不一定是当前打开的仓库，按调度器的当前代次读，
/// 读的过程中代次变了就跟上再读一次。
async fn main_branches(backend: &Backend, main: &Path) -> Result<BranchListing, AppError> {
    let key = repo_key(main);
    let generation = backend.scheduler.current_generation(&key);
    match crate::git::sync::branch_list(backend, &key, generation, internal_request_id()).await {
        Err(error) if error.code == "stale" => {
            let next = error.generation.unwrap_or_else(|| backend.scheduler.current_generation(&key));
            crate::git::sync::branch_list(backend, &key, next, internal_request_id()).await
        }
        other => other,
    }
}

fn same_dir(left: &str, right: &Path) -> bool {
    canonical_existing(Path::new(left)).is_ok_and(|path| path == right)
}

fn plan_from(listing: &BranchListing, root: &Path) -> WorktreeBranchPlan {
    let local = listing
        .branches
        .iter()
        .find(|branch| !branch.remote && branch.worktree.as_deref().is_some_and(|path| same_dir(path, root)));
    let remote_named = |full: &str| listing.branches.iter().find(|branch| branch.remote && branch.name == full);
    let twin = local.and_then(|local| {
        let same_name_upstream = local.upstream.as_deref().filter(|upstream| {
            upstream
                .split_once('/')
                .is_some_and(|(remote, name)| !remote.is_empty() && name == local.name)
        });
        same_name_upstream
            .and_then(remote_named)
            .or_else(|| remote_named(&format!("origin/{}", local.name)))
    });
    WorktreeBranchPlan {
        branch: local.map(|branch| branch.name.clone()),
        branch_merged: local.is_some_and(|branch| branch.merged),
        remote_branch: twin.map(|branch| branch.name.clone()),
        remote_merged: twin.is_some_and(|branch| branch.merged),
        merge_bases: listing.merge_bases.clone(),
    }
}

/// 删除前的只读预览：界面据此决定是否给出「同时删除本地/远程分支」的选项。
pub async fn worktree_branch_plan(backend: &Backend, path: &str) -> Result<WorktreeBranchPlan, AppError> {
    let (root, main) = linked_root(path)?;
    let listing = main_branches(backend, &main).await?;
    Ok(plan_from(&listing, &root))
}

/// 删除工作区，并按选择删除它的分支。
///
/// 顺序保证不会丢提交：先删工作区（分支被检出时删不掉），再删远程分支，最后用 `git branch -d`
/// 删本地分支。本地分支不带 `-D`：未合入时 Git 拒绝并保留它，即使远程副本已经删掉，提交仍在本地。
pub async fn remove_worktree_with_branches(
    backend: &Backend,
    path: &str,
    force: bool,
    delete_branch: bool,
    delete_remote: bool,
    request_id: u64,
) -> Result<WorktreeRemoval, AppError> {
    let (root, main) = linked_root(path)?;
    let plan = if delete_branch || delete_remote {
        Some(plan_from(&main_branches(backend, &main).await?, &root))
    } else {
        None
    };
    remove_linked_worktree(backend, &main, None, &root, force, request_id).await?;
    let recent = forget_recent(backend, path)?;
    let mut outcome = WorktreeRemoval {
        recent,
        branch: plan.as_ref().and_then(|plan| plan.branch.clone()),
        branch_deleted: false,
        branch_error: None,
        remote_branch: plan.as_ref().and_then(|plan| plan.remote_branch.clone()),
        remote_deleted: false,
        remote_error: None,
    };
    let key = repo_key(&main);
    if delete_remote {
        if let Some((remote, name)) = outcome.remote_branch.as_deref().and_then(|full| full.split_once('/')) {
            for attempt in 0..=2 {
                let generation = backend.scheduler.current_generation(&key);
                match crate::git::sync::delete_remote_branch(backend, &key, remote, name, true, generation, internal_request_id(), None).await {
                    Ok(_) => {
                        outcome.remote_deleted = true;
                        outcome.remote_error = None;
                        break;
                    }
                    Err(error) if error.code == "stale" && error.sync_effect.is_none() && attempt < 2 => {
                        continue;
                    }
                    Err(error) => {
                        outcome.remote_error = Some(error);
                        break;
                    }
                }
            }
        }
    }
    if delete_branch {
        if let Some(name) = outcome.branch.clone() {
            for attempt in 0..=2 {
                let generation = backend.scheduler.current_generation(&key);
                match crate::git::sync::delete_branch(backend, &key, &name, false, generation, internal_request_id()).await {
                    Ok(_) => {
                        outcome.branch_deleted = true;
                        outcome.branch_error = None;
                        break;
                    }
                    Err(error) if error.code == "stale" && attempt < 2 => {
                        continue;
                    }
                    Err(error) => {
                        outcome.branch_error = Some(error);
                        break;
                    }
                }
            }
        }
    }
    Ok(outcome)
}

fn classify_worktree_remove_error(stderr: &[u8]) -> AppError {
    let detail = redact_error_text(String::from_utf8_lossy(stderr).trim());
    let lower = detail.to_ascii_lowercase();
    if lower.contains("cannot remove a locked working tree") {
        AppError::new(
            "worktree_locked",
            "该工作区已被锁定（git worktree lock），未删除。请先解锁该工作区后再试。",
        )
    } else if lower.contains("contains modified or untracked files") {
        AppError::new(
            "worktree_dirty",
            "该工作区有未提交的改动或未跟踪文件，未删除。",
        )
    } else {
        let validation_failed = lower.contains("validation failed, cannot remove working tree")
            || lower.contains("is not a working tree")
            || lower.contains("is a main working tree");
        if validation_failed {
            AppError::new(
                "worktree_remove_failed",
                format!("Git 拒绝删除工作区。{detail}"),
            )
        } else {
            // Git may have removed files or the worktree registration before
            // returning a filesystem error. Keep the operation queryable.
            AppError::new(
                "worktree_remove_failed",
                format!("无法确认 Git 是否已删除该工作区。{detail}"),
            )
            .after_unconfirmed_write()
        }
    }
}

/// Callers that already verified membership bind Git to the verified common
/// directory. Looking up the target's owning repository again could choose a
/// different repository if the target path was replaced.
pub(crate) async fn remove_linked_worktree(
    backend: &Backend,
    anchor: &Path,
    common_git_dir: Option<&Path>,
    target: &Path,
    force: bool,
    request_id: u64,
) -> Result<(), AppError> {
    let git = require_git(backend).await?;
    let (program, args) = worktree_remove_command(&git.path, anchor, common_git_dir, target, force);
    let scheduled = run_git(
        backend,
        &repo_key(anchor),
        JobKind::Write,
        request_id,
        program,
        args,
        None,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(classify_worktree_remove_error(&scheduled.output.stderr));
    }
    Ok(())
}

const MAX_LOCK_REASON_CHARS: usize = 500;

fn repo_anchor(path: &str) -> Result<(PathBuf, PathBuf), AppError> {
    let input = validate_input_path(path)?;
    let root = canonical_existing(&input)?;
    let Some(git_dir) = resolve_git_dir(&root) else {
        return Err(AppError::new(
            "not_repository",
            "该目录不是 Git 仓库，未执行工作区操作。",
        ));
    };
    let main = linked_main(&root, &git_dir).unwrap_or_else(|| root.clone());
    Ok((root, main))
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canonical) = dunce::canonicalize(path) {
        return canonical;
    }
    let mut suffix = Vec::new();
    let mut cursor = Some(path);
    while let Some(current) = cursor {
        if let Ok(canonical) = dunce::canonicalize(current) {
            let mut resolved = canonical;
            for part in suffix.into_iter().rev() {
                resolved.push(part);
            }
            return resolved;
        }
        match current.file_name() {
            Some(name) => {
                suffix.push(name.to_os_string());
                cursor = current.parent();
            }
            None => break,
        }
    }
    path.to_path_buf()
}

fn normalize_worktree_key(path: &Path) -> String {
    let canonical = canonicalize_best_effort(path);
    #[cfg(windows)]
    {
        canonical
            .to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase()
    }
    #[cfg(not(windows))]
    {
        let key = repo_key(&canonical);
        if key.len() > 1 {
            key.trim_end_matches('/').to_string()
        } else {
            key
        }
    }
}

fn parse_prune_entries(list_stdout: &[u8], prune_output: &str) -> Vec<WorktreePruneEntry> {
    let listed = parse_worktree_list(&String::from_utf8_lossy(list_stdout));
    let mut entries: Vec<WorktreePruneEntry> = listed
        .into_iter()
        .filter(|entry| entry.prunable)
        .map(|entry| WorktreePruneEntry {
            path: repo_key(&entry.path),
            reason: entry
                .prunable_reason
                .unwrap_or_else(|| "工作区目录已不存在，可清理元数据。".to_string()),
        })
        .collect();
    // 某些损坏或手动删除的 admin 记录可能只在 `prune --dry-run --verbose` 里出现。
    if entries.is_empty() {
        for line in prune_output.lines() {
            let trimmed = line.trim();
            let Some(rest) = trimmed.strip_prefix("Removing ") else {
                continue;
            };
            let (name, reason) = match rest.split_once(':') {
                Some((name, reason)) => (name.trim(), reason.trim()),
                None => (rest.trim(), "失效的工作区管理记录"),
            };
            if !name.is_empty() {
                entries.push(WorktreePruneEntry {
                    path: name.to_string(),
                    reason: reason.to_string(),
                });
            }
        }
    }
    entries
}

fn validate_lock_reason(reason: Option<&str>) -> Result<Option<String>, AppError> {
    let Some(raw) = reason else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_LOCK_REASON_CHARS {
        return Err(AppError::new(
            "worktree_lock_reason_invalid",
            "锁定原因过长（最多 500 个字符），未锁定工作区。",
        ));
    }
    if trimmed.chars().any(|ch| ch.is_control()) {
        return Err(AppError::new(
            "worktree_lock_reason_invalid",
            "锁定原因包含无法安全传递的控制字符，未锁定工作区。",
        ));
    }
    Ok(Some(trimmed.to_string()))
}

/// R6：只读预览可清理的失效工作区记录（`git worktree prune --dry-run --verbose`）。
#[allow(dead_code)]
pub async fn worktree_prune_preview(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<WorktreePrunePreview, AppError> {
    let (root, _) = repo_anchor(path)?;
    let git = require_git(backend).await?;
    let key = repo_key(&root);
    let (list_program, list_args) = worktree_list_command(&git.path, &root);
    let listed = run_git(
        backend,
        &key,
        JobKind::Read,
        request_id,
        list_program,
        list_args,
        Some(generation),
    )
    .await?;
    if listed.output.exit_code != 0 {
        return Err(git_failure(
            "worktree_prune_failed",
            &listed.output,
            "无法读取工作区列表，未执行清理预览。",
        )
        .with_generation(listed.generation));
    }
    let (prune_program, prune_args) = worktree_prune_command(&git.path, &root, true);
    let dry = run_git(
        backend,
        &key,
        JobKind::Read,
        internal_request_id(),
        prune_program,
        prune_args,
        Some(listed.generation),
    )
    .await?;
    if dry.output.exit_code != 0 {
        return Err(git_failure(
            "worktree_prune_failed",
            &dry.output,
            "无法预览可清理的失效工作区记录。",
        )
        .with_generation(dry.generation));
    }
    let prune_text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&dry.output.stdout),
        String::from_utf8_lossy(&dry.output.stderr)
    );
    let entries = parse_prune_entries(&listed.output.stdout, &prune_text);
    let note = if entries.is_empty() {
        "没有需要清理的失效工作区记录。".to_string()
    } else {
        format!(
            "发现 {} 条失效工作区记录，确认后将清理这些元数据记录（不会删除已有文件）。",
            entries.len()
        )
    };
    Ok(WorktreePrunePreview {
        generation: dry.generation,
        entries,
        note,
    })
}

/// R6：执行失效工作区记录清理（`git worktree prune --verbose`）。
#[allow(dead_code)]
pub async fn worktree_prune(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<WorktreePruneResult, AppError> {
    let (root, main) = repo_anchor(path)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("worktree", &repo_key(&main)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = async {
        let listed = run_spec(
            &mut guard,
            worktree_list_command(&git.path, &root),
            false,
            false,
        )
        .await?;
        if listed.exit_code != 0 {
            return Err(git_failure(
                "worktree_prune_failed",
                &listed,
                "无法读取工作区列表，未执行清理。",
            ));
        }
        let dry = run_spec(
            &mut guard,
            worktree_prune_command(&git.path, &root, true),
            false,
            false,
        )
        .await?;
        if dry.exit_code != 0 {
            return Err(git_failure(
                "worktree_prune_failed",
                &dry,
                "无法检查失效工作区记录，未执行清理。",
            ));
        }
        let dry_text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&dry.stdout),
            String::from_utf8_lossy(&dry.stderr)
        );
        let pruned = parse_prune_entries(&listed.stdout, &dry_text);
        if pruned.is_empty() {
            return Ok(pruned);
        }
        let run = run_spec(
            &mut guard,
            worktree_prune_command(&git.path, &root, false),
            true,
            false,
        )
        .await?;
        if run.exit_code != 0 {
            return Err(git_failure(
                "worktree_prune_failed",
                &run,
                "清理失效工作区记录失败。",
            ));
        }
        Ok(pruned)
    }
    .await;
    let generation = guard.finish();
    let pruned = outcome.map_err(|error| attach_generation(error, generation))?;
    let note = if pruned.is_empty() {
        "没有需要清理的失效工作区记录。".to_string()
    } else {
        format!("已清理 {} 条失效工作区记录。", pruned.len())
    };
    Ok(WorktreePruneResult {
        generation,
        pruned,
        note,
    })
}

/// R6：锁定附属工作区（可选填写锁定原因）。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn lock_worktree(
    backend: &Backend,
    path: &str,
    target_path: &str,
    reason: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<WorktreeLockResult, AppError> {
    let reason = validate_lock_reason(reason)?;
    set_worktree_lock(backend, path, target_path, true, reason, generation, request_id).await
}

/// R6：解锁附属工作区。
#[allow(dead_code)]
pub async fn unlock_worktree(
    backend: &Backend,
    path: &str,
    target_path: &str,
    generation: u64,
    request_id: u64,
) -> Result<WorktreeLockResult, AppError> {
    set_worktree_lock(backend, path, target_path, false, None, generation, request_id).await
}

#[allow(clippy::too_many_arguments)]
async fn set_worktree_lock(
    backend: &Backend,
    path: &str,
    target_path: &str,
    lock: bool,
    reason: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<WorktreeLockResult, AppError> {
    let (root, main) = repo_anchor(path)?;
    let target_input = validate_input_path(target_path)?;
    let target_canonical = canonical_existing(&target_input).unwrap_or(target_input);
    let target_key = normalize_worktree_key(&target_canonical);
    let main_key = normalize_worktree_key(&main);
    if target_key == main_key {
        return Err(AppError::new(
            "worktree_main_not_lockable",
            "主工作区不支持锁定或解锁，只有附属工作区可以锁定。",
        )
        .with_generation(generation));
    }
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("worktree", &repo_key(&main)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = async {
        let listed = run_spec(
            &mut guard,
            worktree_list_command(&git.path, &root),
            false,
            false,
        )
        .await?;
        if listed.exit_code != 0 {
            return Err(git_failure(
                "worktree_lock_failed",
                &listed,
                "无法读取工作区列表，未修改锁定状态。",
            ));
        }
        let entries = parse_worktree_list(&String::from_utf8_lossy(&listed.stdout));
        let Some(matched) = entries
            .into_iter()
            .find(|entry| normalize_worktree_key(&entry.path) == target_key)
        else {
            return Err(AppError::new(
                "not_worktree",
                "目标目录不属于当前仓库的附属工作区，未修改锁定状态。",
            ));
        };
        let command = if lock {
            worktree_lock_command(&git.path, &root, &matched.path, reason.as_deref())
        } else {
            worktree_unlock_command(&git.path, &root, &matched.path)
        };
        let output = run_spec(&mut guard, command, true, false).await?;
        if output.exit_code != 0 {
            let detail = redact_error_text(String::from_utf8_lossy(&output.stderr).trim());
            let lower = detail.to_ascii_lowercase();
            if lower.contains("already locked") {
                return Err(AppError::new(
                    "worktree_already_locked",
                    "该工作区已经处于锁定状态。",
                ));
            }
            if lower.contains("is not locked") {
                return Err(AppError::new(
                    "worktree_not_locked",
                    "该工作区当前未锁定，无需解锁。",
                ));
            }
            if lower.contains("main working tree") {
                return Err(AppError::new(
                    "worktree_main_not_lockable",
                    "主工作区不支持锁定或解锁，只有附属工作区可以锁定。",
                ));
            }
            let fallback = if lock {
                "锁定工作区失败。"
            } else {
                "解锁工作区失败。"
            };
            return Err(git_failure("worktree_lock_failed", &output, fallback));
        }
        Ok(repo_key(&matched.path))
    }
    .await;
    let generation = guard.finish();
    let canonical_target = outcome.map_err(|error| attach_generation(error, generation))?;
    let note = if lock {
        match &reason {
            Some(text) => format!("已锁定工作区（原因：{text}）。"),
            None => "已锁定工作区，删除保护已生效。".to_string(),
        }
    } else {
        "已解锁工作区。".to_string()
    };
    Ok(WorktreeLockResult {
        generation,
        path: canonical_target,
        locked: lock,
        reason: if lock { reason } else { None },
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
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
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// 工作区创建、锁定、清理与删除：核对原目标，保留分支与相邻工作区。
    #[test]
    fn worktree_creation_lock_and_removal_are_guarded() {
        crate::test_support::steps![
            async anchored_removal_does_not_follow_a_replacement_worktree,
            async removes_clean_linked_worktree_and_keeps_branch,
            async removal_can_also_delete_merged_local_and_remote_branches,
            async locked_worktree_is_refused_even_with_force,
            async worktree_lock_unlock_and_prune_preview_execute_on_real_git,
            async removes_missing_linked_worktree_with_main_path_and_keeps_siblings_and_branch,
            async refuses_missing_worktree_when_unregistered_or_locked,
            async crate::git::sync::tests::create_worktree_adds_branch_in_new_directory_without_touching_current_work,
        ];
    }

    async fn anchored_removal_does_not_follow_a_replacement_worktree() {
        let fixture = crate::test_support::git_fixture("wt-remove-replaced");
        let backend = fixture.backend();
        let anchor = fixture.repo("anchor");
        let foreign = fixture.repo("foreign");
        for repo in [&anchor, &foreign] {
            git(repo, &["init", "-b", "main"]);
            fs::write(repo.join("kept.txt"), "base\n").unwrap();
            git(repo, &["add", "--", "kept.txt"]);
            git(repo, &["commit", "-m", "base"]);
        }
        let target = fixture.path().join("selected worktree");
        let neighbor = fixture.path().join("anchor worktree");
        let other = fixture.path().join("foreign worktree");
        git(&anchor, &["worktree", "add", "-b", "selected", &repo_key(&target)]);
        git(&anchor, &["worktree", "add", "-b", "neighbor", &repo_key(&neighbor)]);
        git(&foreign, &["worktree", "add", "-b", "foreign", &repo_key(&other)]);

        let common = canonical_existing(&anchor.join(".git")).unwrap();
        let displaced = fixture.path().join("displaced worktree");
        fs::rename(&target, &displaced).unwrap();
        git(&foreign, &["worktree", "move", &repo_key(&other), &repo_key(&target)]);
        fs::write(target.join("kept.txt"), "foreign data\n").unwrap();

        let error = remove_linked_worktree(&backend, &anchor, Some(&common), &target, true, 1)
            .await
            .unwrap_err();
        assert_eq!(error.code, "worktree_remove_failed");
        assert!(!error.write_unconfirmed);
        assert_eq!(fs::read_to_string(target.join("kept.txt")).unwrap(), "foreign data\n");
        assert_eq!(fs::read_to_string(displaced.join("kept.txt")).unwrap(), "base\n");
        assert_eq!(git(&target, &["symbolic-ref", "HEAD"]), "refs/heads/foreign");
        assert!(git(&foreign, &["worktree", "list", "--porcelain"]).contains("branch refs/heads/foreign"));

        git(&foreign, &["worktree", "move", &repo_key(&target), &repo_key(&other)]);
        fs::rename(&displaced, &target).unwrap();
        remove_linked_worktree(&backend, &neighbor, Some(&common), &target, true, 2)
            .await
            .unwrap();
        assert!(!target.exists());
        assert!(neighbor.join("kept.txt").is_file());
        assert_eq!(fs::read_to_string(other.join("kept.txt")).unwrap(), "foreign data\n");
    }

    async fn removes_clean_linked_worktree_and_keeps_branch() {
        let fixture = crate::test_support::git_fixture("wt-remove");
        let backend = fixture.backend();
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);
        let linked = fixture.path().join("linked");
        git(&main, &["worktree", "add", "-b", "feature", repo_key(&linked).as_str()]);
        let key = repo_key(&canonical_existing(&linked).unwrap());
        backend.store.touch_recent("linked".into(), key.clone()).unwrap();
        backend.store.touch_recent("main".into(), repo_key(&main)).unwrap();

        // 主工作区不是附属工作区，拒绝且不动文件。
        let refused = remove_worktree(&backend, &repo_key(&main), true, 1).await.unwrap_err();
        assert_eq!(refused.code, "not_worktree");
        assert!(main.join("a.txt").exists());

        // 有未跟踪文件时不带 force 被拒绝，文件还在。
        fs::write(linked.join("scratch.txt"), "keep\n").unwrap();
        let dirty = remove_worktree(&backend, &key, false, 2).await.unwrap_err();
        assert_eq!(dirty.code, "worktree_dirty");
        assert!(linked.join("scratch.txt").exists());

        let left = remove_worktree(&backend, &key, true, 3).await.unwrap();
        assert!(!linked.exists());
        assert!(left.iter().all(|repo| repo.path != key));
        assert!(left.iter().any(|repo| repo.path == repo_key(&main)));
        assert_eq!(git(&main, &["branch", "--list", "feature"]), "feature");
        assert!(!git(&main, &["worktree", "list"]).contains("linked"));
    }

    async fn removal_can_also_delete_merged_local_and_remote_branches() {
        let fixture = crate::test_support::git_fixture("wt-remove-branches");
        let backend = fixture.backend();
        let origin = fixture.path().join("origin.git");
        let main = fixture.repo("main");
        git(fixture.path(), &["init", "--bare", "-b", "main", repo_key(&origin).as_str()]);
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);
        git(&main, &["remote", "add", "origin", repo_key(&origin).as_str()]);
        git(&main, &["push", "-u", "origin", "main"]);
        let linked = fixture.path().join("linked");
        git(&main, &["worktree", "add", "-b", "feature", repo_key(&linked).as_str()]);
        git(&linked, &["push", "-u", "origin", "feature"]);
        // 未合入的分支：另一个工作区多一个提交。
        let busy = fixture.path().join("busy");
        git(&main, &["worktree", "add", "-b", "wip", repo_key(&busy).as_str()]);
        fs::write(busy.join("a.txt"), "wip\n").unwrap();
        git(&busy, &["commit", "-am", "wip"]);
        git(&busy, &["push", "-u", "origin", "wip"]);
        let key = repo_key(&canonical_existing(&linked).unwrap());

        let plan = worktree_branch_plan(&backend, &key).await.unwrap();
        assert_eq!(plan.branch.as_deref(), Some("feature"));
        assert_eq!(plan.remote_branch.as_deref(), Some("origin/feature"));
        assert!(plan.branch_merged && plan.remote_merged);

        let done = remove_worktree_with_branches(&backend, &key, false, true, true, 1).await.unwrap();
        assert!(done.branch_deleted && done.remote_deleted, "{:?} {:?}", done.branch_error, done.remote_error);
        assert!(!linked.exists());
        assert_eq!(git(&main, &["branch", "--list", "feature"]), "");
        assert_eq!(git(&origin, &["branch", "--list", "feature"]), "");

        // 未合入：远程按选择删除，本地分支被 Git 拒绝并保留，提交不丢。
        let busy_key = repo_key(&canonical_existing(&busy).unwrap());
        let partial = remove_worktree_with_branches(&backend, &busy_key, false, true, true, 2).await.unwrap();
        assert!(partial.remote_deleted);
        assert!(!partial.branch_deleted);
        assert_eq!(partial.branch_error.map(|error| error.code).as_deref(), Some("branch_unmerged"));
        assert_eq!(git(&main, &["branch", "--list", "wip"]), "wip");
    }

    async fn locked_worktree_is_refused_even_with_force() {
        let fixture = crate::test_support::git_fixture("wt-locked");
        let backend = fixture.backend();
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);
        let linked = fixture.path().join("locked");
        git(&main, &["worktree", "add", "-b", "held", repo_key(&linked).as_str()]);
        git(&main, &["worktree", "lock", repo_key(&linked).as_str()]);
        let error = remove_worktree(&backend, &repo_key(&linked), true, 1).await.unwrap_err();
        assert_eq!(error.code, "worktree_locked");
        assert!(linked.join("a.txt").exists());
    }

    async fn worktree_lock_unlock_and_prune_preview_execute_on_real_git() {
        let fixture = crate::test_support::git_fixture("wt-r6-lock-prune");
        let backend = fixture.backend();
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);

        let linked = fixture.path().join("wt-lockable");
        git(&main, &["worktree", "add", "-b", "feat-lock", repo_key(&linked).as_str()]);
        let stale = fixture.path().join("wt-stale");
        git(&main, &["worktree", "add", "-b", "feat-stale", repo_key(&stale).as_str()]);

        let main_path = repo_key(&main);
        let opened = crate::git::ops::open_repository(&backend, &main_path, 1)
            .await
            .unwrap();

        // Main worktree cannot be locked.
        let main_lock_err = lock_worktree(
            &backend,
            &main_path,
            &main_path,
            Some("nope"),
            opened.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(main_lock_err.code, "worktree_main_not_lockable");

        // Lock linked worktree with a reason; verify overview sees lock_reason and remove is blocked.
        let locked = lock_worktree(
            &backend,
            &main_path,
            &repo_key(&linked),
            Some("on removable drive"),
            opened.generation,
            3,
        )
        .await
        .unwrap();
        assert!(locked.locked);
        assert_eq!(locked.reason.as_deref(), Some("on removable drive"));

        let overview =
            crate::git::heads::worktree_overview(&backend, std::slice::from_ref(&main_path), 4)
                .await
                .unwrap();
        let item = overview
            .items
            .iter()
            .find(|it| it.branch.as_deref() == Some("feat-lock"))
            .unwrap();
        assert!(item.locked);
        assert_eq!(item.lock_reason.as_deref(), Some("on removable drive"));

        // Unlock linked worktree.
        let unlocked = unlock_worktree(
            &backend,
            &main_path,
            &repo_key(&linked),
            locked.generation,
            5,
        )
        .await
        .unwrap();
        assert!(!unlocked.locked);

        // No prunable worktrees before directory removal.
        let empty_preview = worktree_prune_preview(&backend, &main_path, unlocked.generation, 6)
            .await
            .unwrap();
        assert!(empty_preview.entries.is_empty());

        // Manually delete `wt-stale` directory to make it prunable.
        fs::remove_dir_all(&stale).unwrap();
        let preview = worktree_prune_preview(&backend, &main_path, empty_preview.generation, 7)
            .await
            .unwrap();
        assert_eq!(preview.entries.len(), 1);
        assert!(preview.entries[0].path.contains("wt-stale"));

        let pruned = worktree_prune(&backend, &main_path, preview.generation, 8)
            .await
            .unwrap();
        assert_eq!(pruned.pruned.len(), 1);

        // After prune, preview is empty again.
        let after = worktree_prune_preview(&backend, &main_path, pruned.generation, 9)
            .await
            .unwrap();
        assert!(after.entries.is_empty());
    }

    async fn removes_missing_linked_worktree_with_main_path_and_keeps_siblings_and_branch() {
        let fixture = crate::test_support::git_fixture("wt-remove-missing-single");
        let backend = fixture.backend();
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);

        let missing_one = fixture.path().join("wt-missing-one");
        let missing_two = fixture.path().join("wt-missing-two");
        git(&main, &["worktree", "add", "-b", "feat-one", repo_key(&missing_one).as_str()]);
        git(&main, &["worktree", "add", "-b", "feat-two", repo_key(&missing_two).as_str()]);
        let one_key = repo_key(&canonical_existing(&missing_one).unwrap());
        let two_key = repo_key(&canonical_existing(&missing_two).unwrap());
        let main_key = repo_key(&canonical_existing(&main).unwrap());

        backend.store.touch_recent("wt-missing-one".into(), one_key.clone()).unwrap();
        backend.store.touch_recent("main".into(), main_key.clone()).unwrap();

        // Manually remove both worktree directories from disk.
        fs::remove_dir_all(&missing_one).unwrap();
        fs::remove_dir_all(&missing_two).unwrap();

        // Removing missing_one with explicit main_path only removes missing_one, leaving missing_two and branch intact.
        let left = remove_worktree_with_main(&backend, &one_key, false, 1, Some(&main_key))
            .await
            .unwrap();
        assert!(left.iter().all(|repo| repo.path != one_key));
        assert!(left.iter().any(|repo| repo.path == main_key));
        let listed = git(&main, &["worktree", "list", "--porcelain"]);
        assert!(!listed.contains("wt-missing-one"));
        assert!(listed.contains("wt-missing-two"));
        assert_eq!(git(&main, &["branch", "--list", "feat-one"]), "feat-one");

        // Fallback without main_path locates main from recent_repos and removes missing_two.
        let left_two = remove_worktree(&backend, &two_key, false, 2).await.unwrap();
        assert!(left_two.iter().any(|repo| repo.path == main_key));
        let listed_after = git(&main, &["worktree", "list", "--porcelain"]);
        assert!(!listed_after.contains("wt-missing-two"));
        assert_eq!(git(&main, &["branch", "--list", "feat-two"]), "feat-two");
    }

    async fn refuses_missing_worktree_when_unregistered_or_locked() {
        let fixture = crate::test_support::git_fixture("wt-remove-missing-refused");
        let backend = fixture.backend();
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);

        let locked_wt = fixture.path().join("wt-locked-gone");
        git(&main, &["worktree", "add", "-b", "feat-locked", repo_key(&locked_wt).as_str()]);
        let locked_key = repo_key(&canonical_existing(&locked_wt).unwrap());
        let main_key = repo_key(&canonical_existing(&main).unwrap());
        git(&main, &["worktree", "lock", &locked_key]);
        fs::remove_dir_all(&locked_wt).unwrap();

        // Locked missing worktree is refused even with force = true.
        let locked_err = remove_worktree_with_main(&backend, &locked_key, true, 1, Some(&main_key))
            .await
            .unwrap_err();
        assert_eq!(locked_err.code, "worktree_locked");
        assert!(git(&main, &["worktree", "list", "--porcelain"]).contains("wt-locked-gone"));

        // Unregistered missing path is refused.
        let ghost = repo_key(&fixture.path().join("never-registered"));
        let ghost_err = remove_worktree_with_main(&backend, &ghost, false, 2, Some(&main_key))
            .await
            .unwrap_err();
        assert_eq!(ghost_err.code, "not_worktree");

        // Unregistered missing path without main_path is also refused.
        let no_main_err = remove_worktree(&backend, &ghost, false, 3).await.unwrap_err();
        assert_eq!(no_main_err.code, "not_worktree");

        // Main worktree itself is always refused even when passed as main_path.
        let main_err = remove_worktree_with_main(&backend, &main_key, true, 4, Some(&main_key))
            .await
            .unwrap_err();
        assert_eq!(main_err.code, "not_worktree");
        assert!(main.join("a.txt").exists());

        // If the directory reappeared on disk before acquiring the write lock,
        // remove_missing_worktree refuses with worktree_exists without touching files.
        let existing_wt = fixture.path().join("wt-still-exists");
        git(&main, &["worktree", "add", "-b", "feat-exists", repo_key(&existing_wt).as_str()]);
        fs::write(existing_wt.join("dirty.txt"), "keep\n").unwrap();
        let existing_key = repo_key(&canonical_existing(&existing_wt).unwrap());
        let exists_err = remove_missing_worktree(
            &backend,
            Path::new(&existing_key),
            &existing_key,
            5,
            Some(&main_key),
        )
        .await
        .unwrap_err();
        assert_eq!(exists_err.code, "worktree_exists");
        assert!(existing_wt.join("dirty.txt").exists());
    }
}
