use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::atomic::atomic_write;
use crate::error::AppError;
use crate::git::advice::{classify_problem, problem_error, GitProblem};
use crate::git::command::{
    add_command, amend_head_record_command, ancestor_command, branch_contains_command,
    cached_diff_quiet_command, cached_raw_diff_command, cat_blob_command,
    checkout_index_stage_command, checkout_side_command, cherry_pick_abort_command,
    cherry_pick_continue_command, cherry_pick_range_command, clean_files_command,
    commit_amend_command, commit_brief_log_command, commit_command, commit_header_command,
    commit_no_edit_command, commits_between_count_command, detach_at_command, diff_tree_command,
    fetch_one_command, git_path_command, git_paths_command, hash_object_command, head_command,
    head_match_command, head_message_command, head_record_command, history_details_command,
    ls_remote_tags_command, merge_abort_command, merge_base_command, merge_divergence_command,
    merge_ff_only_command, merge_incoming_files_command, merge_incoming_log_command,
    merge_no_commit_command, merge_squash_command, merge_tree_command, push_reflog_command,
    rebase_abort_command, rebase_command, rebase_continue_command, remote_names_command,
    remote_tracking_command, remove_path_command, reset_branch_command, reset_merge_head_command,
    reset_soft_command, restore_worktree_command, rev_parse_command, revert_abort_command,
    revert_command, revert_continue_command, stash_list_command, status_command, switch_command,
    unmerged_index_command, update_index_info_command,
};
use crate::git::changes::classify_amend;
use crate::git::gate::action_key;
use crate::git::history::{parse_history_records, parse_name_status, validate_oid as history_oid};
use crate::git::ops::{
    canonical_existing, git_failure, repo_key, require_git, run_git, safe_relative,
    status_from_output, validate_input_path, Backend,
};
use crate::git::parse::parse_status;
use crate::git::patch::DIFF_PREVIEW_BYTES;
use crate::git::runner::{ProcessOutput, RealRunner};
use crate::git::schedule::{internal_request_id, CommandSpec, JobKind, WriteGuard};
use crate::model::{
    AbortImpact, AmendOutcome, ChangeKind, CherryPickOutcome, CommitBrief, CommitFileChange,
    ConflictEntry, ConflictSide, ConflictView, DiscardFilePlan, DiscardResult, FileChange,
    HistoryCommit, MergeComplete, MergePreview, MergeSession, ResetMode, ResetPreview, ResetResult,
    RevertOutcome, RevertTarget, StatusSnapshot, UndoResult, MAX_DRAFT_CHARS,
};
use crate::redact::{contains_secret, redact_error_text};
use sha2::{Digest, Sha256};

const MAX_LISTED_PATHS: usize = 200;
const MERGE_MSG_LIMIT: usize = 8 * 1024;

struct Stages {
    #[allow(dead_code)]
    base: Option<String>,
    ours: Option<String>,
    theirs: Option<String>,
    ours_mode: String,
    theirs_mode: String,
}

#[derive(Debug)]
struct HeadRecord {
    oid: String,
    parents: Vec<String>,
    summary: String,
}

struct SideBytes {
    present: bool,
    truncated: bool,
    bytes: Vec<u8>,
}

pub async fn merge_preview(
    backend: &Backend,
    path: &str,
    source: &str,
    target: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<MergePreview, AppError> {
    let root = repo_root(path)?;
    let source = validate_branch_name(source)?;
    let target = match target.map(str::trim).filter(|name| !name.is_empty()) {
        Some(name) => Some(validate_branch_name(name)?),
        None => None,
    };
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let operation =
        operation_from_snapshot(backend, &root, &git.path, &snapshot, internal_request_id())
            .await?;
    // MR/PR：只接受明确的两端跟踪引用。先固定对象，再用同一对 OID 读取提交、
    // 共同祖先和文件。不能用本地同名分支替代，也不做写入对象库的试合并。
    if let Some(tracking_target) = target
        .as_deref()
        .filter(|name| name.starts_with("refs/remotes/"))
    {
        let mut preview = preview_from(&snapshot, &source, Some(tracking_target), &operation);
        if source.starts_with("refs/remotes/") {
            let source_oid = tracking_tip(backend, &root, &git.path, &source, snapshot.generation).await?;
            let target_oid = tracking_tip(backend, &root, &git.path, tracking_target, snapshot.generation).await?;
            let facts = read_merge_facts(
                backend, &root, &git.path, &target_oid, &source_oid, snapshot.generation, true,
            ).await?;
            apply_facts(&mut preview, facts);
            preview.needs_switch = false;
            block_preview(&mut preview, "tracking_preview", "远程跟踪分支间的只读预览。".into());
        } else {
            block_preview(&mut preview, "remote_target", "只能合并到本地分支。".into());
        }
        return Ok(preview);
    }
    ensure_ref(
        backend,
        &root,
        &git.path,
        &source,
        snapshot.generation,
        internal_request_id(),
    )
    .await?;
    let mut preview = preview_from(&snapshot, &source, target.as_deref(), &operation);
    let target_name = preview.target.clone();
    let target_local = if target.is_none() && (snapshot.branch.detached || snapshot.branch.unborn) {
        false
    } else {
        ref_exists(
            backend,
            &root,
            &git.path,
            &format!("refs/heads/{target_name}"),
            preview.generation,
        )
        .await?
    };
    if !target_local {
        if target.is_some() {
            block_preview(
                &mut preview,
                "remote_target",
                format!("{target_name} 不是本地分支。只能合并到本地分支，未开始合并。"),
            );
        }
        return Ok(preview);
    }
    if source == target_name {
        return Ok(preview);
    }
    let facts = read_merge_facts(
        backend,
        &root,
        &git.path,
        &target_name,
        &source,
        preview.generation,
        false,
    )
    .await?;
    apply_facts(&mut preview, facts);
    Ok(preview)
}

#[allow(clippy::too_many_arguments)]
pub async fn start_merge(
    backend: &Backend,
    path: &str,
    source: &str,
    target: Option<&str>,
    mode: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<MergeSession, AppError> {
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let source = validate_branch_name(source)?;
    let target = match target.map(str::trim).filter(|name| !name.is_empty()) {
        Some(name) => Some(validate_branch_name(name)?),
        None => None,
    };
    if target.as_deref().is_some_and(|name| name.starts_with("refs/remotes/")) {
        return Err(AppError::new("remote_target", "远程跟踪分支只能预览，未开始合并。"));
    }
    let mode = match mode.unwrap_or("merge") {
        "merge" | "no-ff" => IntegrationMode::Merge,
        "ff-only" => IntegrationMode::FastForward,
        "rebase" => IntegrationMode::Rebase,
        "squash" => IntegrationMode::Squash,
        _ => {
            return Err(AppError::new(
                "merge_mode_invalid",
                "不支持的合并方式，未开始合并。",
            ))
        }
    };
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("merge", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = start_in_guard(
        &mut guard,
        backend,
        &git.path,
        &root,
        &source,
        target.as_deref(),
        mode,
    )
    .await;
    let generation = guard.finish();
    let started = outcome.map_err(|error| attach_generation(error, generation))?;
    let mut session = settle_read!(backend, &root, generation, |current| merge_session(
        backend,
        path,
        current,
        internal_request_id()
    )
    .await)?;
    session.switched_from = started.switched_from;
    session.fast_forwarded = started.fast_forwarded;
    session.rebased = started.rebased;
    session.squashed = started.squashed;
    if started.squash_message.is_some() {
        session.squash_message = started.squash_message;
    }
    if session.squashed {
        session.note = "已完成压缩合并（Squash），来源分支的净改动已汇总到暂存区，当前分支尚未创建提交。请回到改动视图核对后提交。".to_string();
    }
    Ok(session)
}

pub async fn merge_session(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<MergeSession, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let operation =
        operation_from_snapshot(backend, &root, &git.path, &snapshot, internal_request_id())
            .await?;
    let stages = if conflict_operation(&operation) {
        read_stages(
            backend,
            &root,
            &git.path,
            snapshot.generation,
            internal_request_id(),
        )
        .await?
    } else {
        (snapshot.generation, BTreeMap::new())
    };
    let message = if operation == "merge" {
        read_named_file(
            backend,
            &root,
            &git.path,
            "MERGE_MSG",
            stages.0,
            internal_request_id(),
        )
        .await?
    } else if operation == "squash" {
        read_named_file(
            backend,
            &root,
            &git.path,
            "SQUASH_MSG",
            stages.0,
            internal_request_id(),
        )
        .await?
    } else {
        (stages.0, String::new())
    };
    let stalled = matches!(operation.as_str(), "revert" | "cherry-pick")
        && !head_marker_present(backend, &root, &git.path, &operation, message.0).await?;
    let mut session = session_from(
        &snapshot, &operation, &stages.1, &message.1, message.0,
    );
    if operation == "squash" && !message.1.trim().is_empty() {
        session.squash_message = Some(message.1);
    }
    if stalled {
        // 没有 REVERT_HEAD/CHERRY_PICK_HEAD 但 sequencer 仍有指令：
        // Git 的 --continue 只会清理序列，不会应用剩余目标，因此不能再算可继续。
        session.can_continue = false;
        session.note = sequencer_paused_note(&operation);
    }
    Ok(session)
}

pub async fn conflict_view(
    backend: &Backend,
    path: &str,
    relative: &str,
    generation: u64,
    request_id: u64,
) -> Result<ConflictView, AppError> {
    let root = repo_root(path)?;
    let relative_path = safe_relative(relative)?;
    let git = require_git(backend).await?;
    let operation = operation_kind(backend, &root, &git.path, generation, request_id).await?;
    if !resolvable_operation(&operation) {
        return Err(AppError::new(
            "unsupported_operation",
            "当前不是可继续的合并、变基、拣选或未合并文件，不能逐个处理冲突。",
        ));
    }
    let key = git_index_path(&relative_path);
    let (generation, stages) =
        read_stages(backend, &root, &git.path, generation, internal_request_id()).await?;
    let Some(entry) = stages.get(&key) else {
        return Err(AppError::new(
            "conflict_resolved",
            "这个文件已经不在冲突列表中，未读取为可编辑的合并结果。",
        )
        .with_generation(generation));
    };
    let limit = capture_limit(backend);
    let ours = read_side_blob(
        backend,
        &root,
        &git.path,
        entry.ours.as_deref(),
        &entry.ours_mode,
        generation,
        internal_request_id(),
        limit,
    )
    .await?;
    let theirs = read_side_blob(
        backend,
        &root,
        &git.path,
        entry.theirs.as_deref(),
        &entry.theirs_mode,
        ours.0,
        internal_request_id(),
        limit,
    )
    .await?;
    let result = read_worktree_side(&root, &relative_path, limit)?;
    Ok(view_from(
        &key, entry, &ours.1, &theirs.1, &result, theirs.0,
    ))
}

pub async fn resolve_conflict(
    backend: &Backend,
    path: &str,
    relative: &str,
    choice: &str,
    content: Option<String>,
    generation: u64,
    request_id: u64,
) -> Result<MergeSession, AppError> {
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let relative_path = safe_relative(relative)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("merge", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = resolve_in_guard(
        &mut guard,
        backend,
        &git.path,
        &root,
        &relative_path,
        choice,
        content.as_deref(),
    )
    .await;
    let generation = guard.finish();
    let was_squash = outcome.map_err(|error| attach_generation(error, generation))?;
    let mut session = settle_read!(backend, &root, generation, |current| merge_session(
        backend,
        path,
        current,
        internal_request_id()
    )
    .await)?;
    if was_squash && session.operation == "none" {
        if let Ok((gen, msg)) = settle_read!(backend, &root, session.generation, |current| {
            read_named_file(
                backend,
                &root,
                &git.path,
                "SQUASH_MSG",
                current,
                internal_request_id(),
            )
            .await
        }) {
            session.generation = session.generation.max(gen);
            if !msg.trim().is_empty() {
                session.squash_message = Some(msg);
            }
        }
        session.squashed = true;
        session.note = "压缩合并（Squash）的冲突已全部解决，改动已汇总到暂存区，当前分支尚未创建提交。请回到改动视图核对后提交。".to_string();
    }
    Ok(session)
}

pub async fn complete_merge(
    backend: &Backend,
    path: &str,
    message: &str,
    generation: u64,
    request_id: u64,
) -> Result<MergeComplete, AppError> {
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("merge", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = complete_in_guard(&mut guard, backend, &git.path, &root, message).await;
    let generation = guard.finish();
    let prepared = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    if snapshot.branch.head_oid.as_deref() != Some(prepared.oid.as_str()) {
        return Err(AppError::new(
            "commit_unverified",
            "合并提交命令已返回，但 HEAD 与预期不一致。请刷新后查看历史，不要重复完成。",
        )
        .with_generation(snapshot.generation));
    }
    Ok(MergeComplete {
        operation: prepared.operation,
        oid: prepared.oid,
        generation: snapshot.generation,
        summary: prepared.summary,
        files: prepared.files,
        snapshot,
    })
}

pub async fn abort_merge(
    backend: &Backend,
    path: &str,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<AbortImpact, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    if !confirm {
        return abort_preview(backend, &root, &git.path, generation, request_id).await;
    }
    ensure_no_index_lock(&root)?;
    let _gate = backend
        .actions
        .enter(action_key("merge", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = abort_in_guard(&mut guard, backend, &git.path, &root).await;
    let generation = guard.finish();
    let impact = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    Ok(AbortImpact {
        generation: snapshot.generation,
        wrote: true,
        paths: impact.paths,
        stash_oids: impact.stash_oids,
        note: impact.note,
        snapshot,
    })
}

pub async fn undo_commit(
    backend: &Backend,
    path: &str,
    expected_head: &str,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<UndoResult, AppError> {
    let expected_head = validate_oid(expected_head)?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    if !confirm {
        return undo_preview(
            backend,
            &root,
            &git.path,
            &expected_head,
            generation,
            request_id,
        )
        .await;
    }
    ensure_no_index_lock(&root)?;
    let _gate = backend
        .actions
        .enter(action_key("undo", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = undo_in_guard(&mut guard, backend, &git.path, &root, &expected_head).await;
    let generation = guard.finish();
    let undone = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    if snapshot.branch.head_oid.as_deref() != Some(undone.parent.as_str()) {
        return Err(AppError::new(
            "undo_unverified",
            "撤销命令已返回，但 HEAD 与父提交不一致。请刷新后确认，不要再次撤销。",
        )
        .with_generation(snapshot.generation));
    }
    Ok(UndoResult {
        generation: snapshot.generation,
        code: "ok".to_string(),
        eligible: true,
        wrote: true,
        head_oid: undone.parent.clone(),
        parent_oid: Some(undone.parent),
        summary: undone.summary,
        reason: "已撤销最近一次未推送的普通提交，文件改动仍保留在暂存区。".to_string(),
        snapshot,
    })
}

pub async fn discard_changes(
    backend: &Backend,
    path: &str,
    paths: &[String],
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<DiscardResult, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let mut plan = discard_plan(&snapshot, paths)
        .map_err(|error| attach_generation(error, snapshot.generation))?;
    if !confirm {
        let backup_skipped =
            crate::git::discard_backup::preview_skipped(&root, &backup_targets(&plan));
        mark_unbacked(&mut plan, &backup_skipped);
        return Ok(DiscardResult {
            generation: snapshot.generation,
            wrote: false,
            files: plan,
            boundary: discard_boundary(),
            snapshot,
            backup_id: None,
            backup_skipped,
        });
    }
    ensure_no_index_lock(&root)?;
    let _gate = backend
        .actions
        .enter(action_key("discard", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, snapshot.generation, internal_request_id()).await?;
    let outcome = discard_in_guard(&mut guard, backend, &git.path, &root, paths).await;
    let generation = guard.finish();
    let (mut files, backup_id, backup_skipped) =
        outcome.map_err(|error| attach_generation(error, generation))?;
    mark_unbacked(&mut files, &backup_skipped);
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    Ok(DiscardResult {
        generation: snapshot.generation,
        wrote: true,
        files,
        boundary: discard_boundary(),
        snapshot,
        backup_id,
        backup_skipped,
    })
}

/// 放弃计划涉及的全部路径（重命名含原路径），用于 R17 备份。
fn backup_targets(plan: &[DiscardFilePlan]) -> Vec<crate::git::discard_backup::BackupTarget> {
    use crate::git::discard_backup::BackupTarget;
    let mut targets = Vec::new();
    for item in plan {
        targets.push(BackupTarget::new(&item.path, item.untracked));
        if let Some(original) = &item.original_path {
            targets.push(BackupTarget::new(original, false));
        }
    }
    targets
}

/// 不会备份的文件改写恢复说明，确认弹窗里不承诺能找回。
fn mark_unbacked(plan: &mut [DiscardFilePlan], skipped: &[String]) {
    for item in plan {
        let unbacked = skipped.iter().any(|path| {
            path == &item.path || item.original_path.as_deref() == Some(path.as_str())
        });
        if unbacked {
            item.recovery = if item.untracked {
                "文件过大或不是普通文件，不会备份。删除后不能通过 Git 或本应用恢复。"
            } else {
                "文件过大或不是普通文件，不会备份。放弃后 Git 不保留这份未提交内容，本应用也不能恢复。"
            }
            .to_string();
        }
    }
}

fn preview_from(
    snapshot: &StatusSnapshot,
    source: &str,
    target: Option<&str>,
    operation: &str,
) -> MergePreview {
    let current = if snapshot.branch.detached || snapshot.branch.unborn {
        None
    } else {
        snapshot.branch.name.clone()
    };
    let explicit = target.is_some();
    let target = target
        .map(str::to_string)
        .unwrap_or_else(|| target_name(snapshot));
    let needs_switch = current.as_deref() != Some(target.as_str());
    // 未跟踪文件不阻止合并：Git 只会在合并或切换要覆盖它们时拒绝，且拒绝时不写入任何内容。
    // 只有已跟踪文件的未提交改动才需要先提交或临时保存。
    let local_paths: Vec<String> = snapshot
        .files
        .iter()
        .filter(|file| !file.untracked)
        .map(|file| file.path.clone())
        .collect();
    let dirty = !local_paths.is_empty();
    let same = source == target;
    let (blocker, note) = if operation != "none" {
        (Some("operation"), operation_note(operation, None, 0))
    } else if current.is_none() && !explicit {
        (
            Some("detached"),
            "当前不在可合并的本地分支上。请先选择一个本地分支作为目标，未开始合并。".to_string(),
        )
    } else if same {
        (
            Some("same"),
            "来源和目标是同一个分支，未开始合并。".to_string(),
        )
    } else if dirty {
        let omitted = local_paths.len().saturating_sub(MAX_LISTED_PATHS);
        let action = if needs_switch {
            "切换分支并合并前"
        } else {
            "合并前"
        };
        let note = if omitted > 0 {
            format!(
                "工作区有 {} 处未提交改动，下面只展示 {} 条，还有 {omitted} 条未展示。{action}请先提交或临时保存，避免覆盖。未开始合并。",
                local_paths.len(),
                local_paths.len() - omitted
            )
        } else {
            format!(
                "工作区有 {} 处未提交改动，{action}请先提交或临时保存，避免覆盖。未开始合并。",
                local_paths.len()
            )
        };
        (Some("dirty"), note)
    } else if needs_switch {
        (
            None,
            format!("将先切换到 {target}，再把 {source} 合并进去。当前没有未提交改动。"),
        )
    } else {
        (
            None,
            format!("将把 {source} 合并到 {target}。当前没有未提交改动。"),
        )
    };
    let shown = local_paths.iter().take(MAX_LISTED_PATHS).cloned().collect();
    MergePreview {
        generation: snapshot.generation,
        source: source.to_string(),
        target,
        head_oid: snapshot.branch.head_oid.clone(),
        dirty,
        local_paths: shown,
        can_start: blocker.is_none(),
        operation: operation.to_string(),
        note,
        current,
        needs_switch,
        incoming: 0,
        outgoing: 0,
        up_to_date: false,
        fast_forward: false,
        commits: Vec::new(),
        files: Vec::new(),
        files_total: 0,
        conflict_check: "unknown".to_string(),
        conflict_paths: Vec::new(),
        blocker: blocker.map(str::to_string),
        base_oid: None,
        source_oid: None,
    }
}

fn block_preview(preview: &mut MergePreview, code: &str, note: String) {
    preview.can_start = false;
    preview.blocker = Some(code.to_string());
    preview.note = note;
}

struct MergeFacts {
    generation: u64,
    incoming: u32,
    outgoing: u32,
    commits: Vec<HistoryCommit>,
    files: Vec<CommitFileChange>,
    files_total: u32,
    conflict_check: String,
    conflict_paths: Vec<String>,
    base_oid: Option<String>,
    source_oid: Option<String>,
}

fn apply_facts(preview: &mut MergePreview, facts: MergeFacts) {
    preview.generation = facts.generation;
    preview.incoming = facts.incoming;
    preview.outgoing = facts.outgoing;
    preview.up_to_date = facts.incoming == 0;
    preview.fast_forward = facts.incoming > 0 && facts.outgoing == 0;
    preview.commits = facts.commits;
    preview.files = facts.files;
    preview.files_total = facts.files_total;
    preview.conflict_check = facts.conflict_check;
    preview.conflict_paths = facts.conflict_paths;
    preview.base_oid = facts.base_oid;
    preview.source_oid = facts.source_oid;
    // 目标已经包含全部提交比「工作区有改动」更根本：什么都不用做。
    if preview.up_to_date && preview.operation == "none" {
        let note = format!(
            "{} 已经包含 {} 的全部提交，不需要合并。",
            preview.target, preview.source
        );
        block_preview(preview, "up_to_date", note);
    }
}

async fn ref_exists(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    generation: u64,
) -> Result<bool, AppError> {
    let (output, _) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        rev_parse_command(git, root, name),
    )
    .await?;
    Ok(output.exit_code == 0)
}

const MAX_PREVIEW_COMMITS: u32 = 100;

async fn tracking_tip(
    backend: &Backend,
    root: &Path,
    git: &Path,
    reference: &str,
    generation: u64,
) -> Result<String, AppError> {
    // rev-parse 允许短名回退；即使存在 refs/heads/refs/remotes/... 也必须精确匹配。
    let args = vec![
        "-C".into(), root.as_os_str().to_owned(), "--no-optional-locks".into(),
        "show-ref".into(), "--verify".into(), "--hash".into(), "--".into(), reference.into(),
    ];
    let (tip, _) = run_read(
        backend, root, generation, internal_request_id(), (git.to_owned(), args),
    ).await?;
    (tip.exit_code == 0)
        .then(|| first_line_oid(&tip.stdout))
        .flatten()
        .ok_or_else(|| AppError::new("branch_missing", "找不到远程跟踪分支，请先获取更新后重试。"))
}

async fn read_merge_facts(
    backend: &Backend,
    root: &Path,
    git: &Path,
    target: &str,
    source: &str,
    generation: u64,
    tracking: bool,
) -> Result<MergeFacts, AppError> {
    let (counts, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        merge_divergence_command(git, root, target, source),
    )
    .await?;
    if counts.exit_code != 0 {
        return Err(git_failure(
            "merge_preview_failed",
            &counts,
            "无法比较两个分支，未开始合并。",
        )
        .with_generation(generation));
    }
    let (outgoing, incoming) = parse_divergence(&counts.stdout)?;
    if incoming == 0 {
        return Ok(MergeFacts {
            generation,
            incoming,
            outgoing,
            commits: Vec::new(),
            files: Vec::new(),
            files_total: 0,
            conflict_check: "clean".to_string(),
            conflict_paths: Vec::new(),
            base_oid: tracking.then(|| source.to_string()),
            source_oid: tracking.then(|| source.to_string()),
        });
    }
    // 预览里点开文件看差异要用到两端的确切提交：共同祖先 → 来源顶端。读不到时只是不能点开，不影响结论。
    let (tip, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        rev_parse_command(git, root, &format!("{source}^{{commit}}")),
    )
    .await?;
    let source_oid = (tip.exit_code == 0).then(|| first_line_oid(&tip.stdout)).flatten();
    let (base, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        merge_base_command(git, root, target, source),
    )
    .await?;
    let base_oid = (base.exit_code == 0).then(|| first_line_oid(&base.stdout)).flatten();
    let diff_base = if tracking {
        base_oid.as_deref().ok_or_else(|| {
            AppError::new("merge_preview_failed", "找不到共同祖先，请检查分支或补全本地历史。")
        })?
    } else {
        target
    };
    let (log, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        merge_incoming_log_command(git, root, target, source, MAX_PREVIEW_COMMITS),
    )
    .await?;
    let commits = if tracking {
        if log.exit_code != 0 || log.stdout_truncated {
            return Err(AppError::new("merge_preview_failed", "提交列表读取失败或超出预览上限。"));
        }
        parse_history_records(&log.stdout)?
    } else if log.exit_code == 0 {
        parse_history_records(&log.stdout).unwrap_or_default()
    } else {
        Vec::new()
    };
    let (names, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        merge_incoming_files_command(git, root, diff_base, source),
    )
    .await?;
    let mut files = if tracking {
        if names.exit_code != 0 || names.stdout_truncated {
            return Err(AppError::new("merge_preview_failed", "文件清单读取失败或超出预览上限。"));
        }
        parse_name_status(&names.stdout)?
    } else if names.exit_code == 0 && !names.stdout_truncated {
        parse_name_status(&names.stdout).unwrap_or_default()
    } else {
        Vec::new()
    };
    let files_total = u32::try_from(files.len()).unwrap_or(u32::MAX);
    files.truncate(MAX_LISTED_PATHS);
    let (conflict_check, conflict_paths, generation) = if tracking {
        ("unknown".to_string(), Vec::new(), generation)
    } else if outgoing == 0 {
        ("clean".to_string(), Vec::new(), generation)
    } else {
        let (tree, generation) = run_read(
            backend,
            root,
            generation,
            internal_request_id(),
            merge_tree_command(git, root, target, source),
        )
        .await?;
        match tree.exit_code {
            0 => ("clean".to_string(), Vec::new(), generation),
            1 => (
                "conflicts".to_string(),
                parse_merge_tree_conflicts(&tree.stdout),
                generation,
            ),
            _ => ("unknown".to_string(), Vec::new(), generation),
        }
    };
    Ok(MergeFacts {
        generation,
        incoming,
        outgoing,
        commits,
        files,
        files_total,
        conflict_check,
        conflict_paths,
        base_oid,
        source_oid,
    })
}

fn first_line_oid(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    let line = text.lines().next()?.trim().to_ascii_lowercase();
    ((line.len() == 40 || line.len() == 64) && line.chars().all(|c| c.is_ascii_hexdigit())).then_some(line)
}

fn parse_divergence(bytes: &[u8]) -> Result<(u32, u32), AppError> {
    let text = String::from_utf8_lossy(bytes);
    let mut parts = text.split_whitespace().map(str::parse::<u32>);
    match (parts.next(), parts.next()) {
        (Some(Ok(left)), Some(Ok(right))) => Ok((left, right)),
        _ => Err(AppError::new(
            "merge_preview_failed",
            "无法解析分支差异，未开始合并。",
        )),
    }
}

/// `merge-tree --write-tree --name-only -z` 的输出：树 oid、冲突路径（各以 NUL 结尾），
/// 之后是空段与（已用 --no-messages 关闭的）消息区。
fn parse_merge_tree_conflicts(bytes: &[u8]) -> Vec<String> {
    let mut paths: Vec<String> = Vec::new();
    for (index, part) in bytes.split(|byte| *byte == 0).enumerate() {
        if index == 0 {
            continue;
        }
        if part.is_empty() {
            break;
        }
        let path = String::from_utf8_lossy(part).to_string();
        if !paths.contains(&path) {
            paths.push(path);
        }
        if paths.len() >= MAX_LISTED_PATHS {
            break;
        }
    }
    paths
}

fn session_from(
    snapshot: &StatusSnapshot,
    operation: &str,
    stages: &BTreeMap<String, Stages>,
    merge_message: &str,
    generation: u64,
) -> MergeSession {
    let conflicts = conflict_entries(stages);
    let unresolved = u32::try_from(conflicts.len()).unwrap_or(u32::MAX);
    let source = parse_merge_source(merge_message);
    let can_abort = abortable_operation(operation);
    let can_continue = abortable_operation(operation) && operation != "squash" && unresolved == 0;
    let note = operation_note(operation, source.as_deref(), unresolved);
    MergeSession {
        generation,
        operation: operation.to_string(),
        can_continue,
        can_abort,
        source,
        target: snapshot.branch.name.clone(),
        head_oid: snapshot.branch.head_oid.clone(),
        conflicts,
        unresolved,
        note,
        snapshot: snapshot.clone(),
        switched_from: None,
        fast_forwarded: false,
        rebased: false,
        squashed: false,
        squash_message: None,
    }
}

fn conflict_operation(operation: &str) -> bool {
    matches!(
        operation,
        "merge" | "squash" | "unmerged" | "rebase" | "cherry-pick" | "revert"
    )
}

fn abortable_operation(operation: &str) -> bool {
    matches!(
        operation,
        "merge" | "squash" | "rebase" | "cherry-pick" | "revert"
    )
}

fn resolvable_operation(operation: &str) -> bool {
    conflict_operation(operation)
}

fn operation_note(operation: &str, source: Option<&str>, unresolved: u32) -> String {
    match operation {
        "merge" if unresolved == 0 => {
            let source = source.unwrap_or("来源分支");
            format!("正在把 {source} 合并到当前分支，冲突已全部标记。完成前不会结束合并；中止会撤销合并中的编辑。")
        }
        "merge" => {
            let source = source.unwrap_or("来源分支");
            format!("正在把 {source} 合并到当前分支。还有 {unresolved} 个未解决冲突，不能完成。中止会撤销合并中的编辑，并恢复合并前的状态。")
        }
        "squash" => format!(
            "正在进行压缩合并（Squash）。还有 {unresolved} 个未解决冲突。全部解决后改动会留在暂存区供核对提交；中止会恢复到合并前的状态并保留已有临时保存。"
        ),
        "rebase" if unresolved == 0 => {
            "正在变基（rebase）。冲突已全部标记，可以继续应用后续提交；交互式变基会按确认的计划写入说明。不能跳过。中止会让当前分支回到变基前。不会推送。".to_string()
        }
        "rebase" => format!(
            "正在变基（rebase）。还有 {unresolved} 个未解决冲突，不能完成。解决后可以继续，也可以中止回到变基前。不能跳过。"
        ),
        "cherry-pick" if unresolved == 0 => {
            "正在拣选（cherry-pick）。冲突已全部标记，可以继续。不能跳过。中止会让当前分支回到拣选前。不会推送。".to_string()
        }
        "cherry-pick" => format!(
            "正在拣选（cherry-pick）。还有 {unresolved} 个未解决冲突，不能完成。解决后可以继续，也可以中止。不能跳过。"
        ),
        "revert" if unresolved == 0 => {
            "正在还原（revert）。冲突已全部标记；可以继续，或在后续目标无法应用时中止。不能跳过。中止会让当前分支回到本次还原开始前。不会推送。".to_string()
        }
        "revert" => format!(
            "正在还原（revert）。还有 {unresolved} 个未解决冲突，不能完成。解决后可以继续，也可以中止。不能跳过。"
        ),
        "bisect" => "检测到 bisect 进行中。这里不会伪造 bisect 操作。".to_string(),
        "unmerged" => "工作区有未合并文件，但没有分支合并进行中。这不是合并，不能完成合并，也不能中止合并。可以逐个文件编辑结果、选择一侧或处理修改/删除。若来自临时保存，原记录仍保留。".to_string(),
        "none" => "当前没有进行中的合并。".to_string(),
        _ => "检测到未支持的进行中状态。不会伪造对应操作。".to_string(),
    }
}

fn conflict_entries(stages: &BTreeMap<String, Stages>) -> Vec<ConflictEntry> {
    stages
        .iter()
        .map(|(path, entry)| {
            let kind = stage_kind(entry);
            ConflictEntry {
                path: path.clone(),
                summary: kind_summary(kind).to_string(),
                kind: kind.to_string(),
            }
        })
        .collect()
}

fn stage_kind(entry: &Stages) -> &'static str {
    match (entry.ours.is_some(), entry.theirs.is_some()) {
        (true, true) => "content",
        (true, false) => "modify_delete",
        (false, true) => "delete_modify",
        (false, false) => "both_deleted",
    }
}

fn kind_summary(kind: &str) -> &'static str {
    match kind {
        "text" => "文本冲突，可以对照三方并编辑合并结果。",
        "binary" => "二进制冲突，不能按文本合并，只能选择一侧的完整版本。",
        "content" => "双方都改了这个文件。打开后可以按文本编辑，或在二进制时选择一侧。",
        "modify_delete" => "当前分支修改了文件，来源分支删除了它。",
        "delete_modify" => "当前分支删除了文件，来源分支修改了它。",
        "both_deleted" => "双方都删除了这个文件。",
        _ => "冲突",
    }
}

fn view_from(
    path: &str,
    entry: &Stages,
    ours: &SideBytes,
    theirs: &SideBytes,
    result: &SideBytes,
    generation: u64,
) -> ConflictView {
    let ours_side = side_from(ours, "本地版本");
    let theirs_side = side_from(theirs, "另一分支版本");
    let result_side = side_from(result, "当前合并结果");
    let binary = ours_side.binary || theirs_side.binary || result_side.binary;
    let truncated = ours_side.truncated || theirs_side.truncated || result_side.truncated;
    let stage_kind = stage_kind(entry);
    let kind = match stage_kind {
        "content" if binary => "binary",
        "content" => "text",
        other => other,
    };
    let editable = kind == "text" && !truncated && !binary;
    let note = if kind == "binary" {
        "这是二进制冲突，不能按文本合并。请明确保留本地版本或另一分支版本。".to_string()
    } else if truncated {
        "内容超过预览上限。不能把截断文本写回；可以改用本地或另一分支的完整版本。".to_string()
    } else if kind == "text" {
        "可以编辑合并结果。标记后只解决这个文件，其他冲突保持不变。".to_string()
    } else {
        kind_summary(kind).to_string()
    };
    ConflictView {
        generation,
        path: path.to_string(),
        kind: kind.to_string(),
        editable,
        ours: ours_side,
        theirs: theirs_side,
        result: result_side,
        note,
    }
}

fn side_from(side: &SideBytes, label: &str) -> ConflictSide {
    // 截断的读取只知道「超过上限」，不冒充真实大小。
    let size = (!side.truncated).then_some(side.bytes.len() as u64);
    if !side.present {
        return ConflictSide {
            present: false,
            binary: false,
            truncated: false,
            text: None,
            summary: format!("{label}不存在。"),
            size: None,
        };
    }
    if side.bytes.contains(&0) || std::str::from_utf8(&side.bytes).is_err() {
        return ConflictSide {
            present: true,
            binary: true,
            truncated: side.truncated,
            text: None,
            summary: match size {
                Some(bytes) => format!("{label}是二进制，{}，不显示伪文本。", crate::git::sizes::format_size(bytes)),
                None => format!("{label}是二进制，不显示伪文本。"),
            },
            size,
        };
    }
    if side.truncated {
        return ConflictSide {
            present: true,
            binary: false,
            truncated: true,
            text: None,
            summary: format!("{label}超过预览上限，未当作可编辑全文。"),
            size,
        };
    }
    let text = String::from_utf8(side.bytes.clone()).unwrap_or_default();
    ConflictSide {
        present: true,
        binary: false,
        truncated: false,
        summary: format!("{label}，{} 个字符。", text.chars().count()),
        text: Some(text),
        size,
    }
}

enum IntegrationMode {
    Merge,
    FastForward,
    Rebase,
    Squash,
}

struct StartedMerge {
    switched_from: Option<String>,
    fast_forwarded: bool,
    rebased: bool,
    squashed: bool,
    squash_message: Option<String>,
}

async fn start_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    source: &str,
    target: Option<&str>,
    mode: IntegrationMode,
) -> Result<StartedMerge, AppError> {
    let mut snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation != "none" {
        return Err(AppError::new(
            "unsupported_operation",
            operation_note(&operation, None, 0),
        ));
    }
    if target == Some(source) {
        return Err(AppError::new(
            "merge_same",
            "来源和目标是同一个分支，未开始合并。",
        ));
    }
    let rebasing = matches!(mode, IntegrationMode::Rebase);
    if snapshot.files.iter().any(|file| !file.untracked) {
        return Err(AppError::new(
            "merge_dirty",
            if rebasing {
                "工作区有未提交改动。请先提交或临时保存，未开始变基。"
            } else {
                "工作区有未提交改动。请先提交或临时保存，未开始合并。"
            },
        ));
    }
    if !ref_in_guard(guard, git, root, source).await? {
        return Err(AppError::new(
            "branch_missing",
            if rebasing {
                "找不到基底分支，未开始变基。"
            } else {
                "找不到来源分支，未开始合并。"
            },
        ));
    }
    let original = if snapshot.branch.detached || snapshot.branch.unborn {
        None
    } else {
        snapshot.branch.name.clone()
    };
    if rebasing {
        return start_rebase(guard, git, root, source, target, &snapshot, original.as_deref()).await;
    }
    let mut switched_from = None;
    if let Some(target) = target.filter(|name| original.as_deref() != Some(*name)) {
        if !ref_in_guard(guard, git, root, &format!("refs/heads/{target}")).await? {
            return Err(AppError::new(
                "merge_target_invalid",
                format!("{target} 不是本地分支。只能合并到本地分支，未开始合并。"),
            ));
        }
        let output = run_spec(guard, switch_command(git, root, target), true, false).await?;
        if output.exit_code != 0 {
            return Err(git_failure(
                "switch_failed",
                &output,
                &format!("无法切换到 {target}，未开始合并。"),
            ));
        }
        switched_from = Some(original.clone().unwrap_or_else(|| "游离 HEAD".to_string()));
        snapshot = status_in_guard(guard, backend, git, root).await?;
    }
    let landed = |message: String| -> String {
        match (&switched_from, target) {
            (Some(_), Some(target)) => {
                format!("{message}（已切换到 {target}，可以从分支菜单切回。）")
            }
            _ => message,
        }
    };
    if snapshot.branch.detached || snapshot.branch.unborn {
        return Err(AppError::new(
            "merge_detached",
            "当前不在可合并的本地分支上，未开始合并。",
        ));
    }
    if snapshot.branch.name.as_deref() == Some(source) {
        return Err(AppError::new(
            "merge_same",
            landed("来源分支就是当前分支，未开始合并。".to_string()),
        ));
    }
    if matches!(mode, IntegrationMode::FastForward) {
        let output = run_spec(guard, merge_ff_only_command(git, root, source), true, false).await?;
        if output.exit_code != 0 {
            let error = git_failure(
                "merge_ff_failed",
                &output,
                "两个分支已经分叉，不能快进。请改用「创建合并提交」。",
            );
            return Err(AppError::new(error.code, landed(error.message)));
        }
        return Ok(StartedMerge {
            switched_from,
            fast_forwarded: true,
            rebased: false,
            squashed: false,
            squash_message: None,
        });
    }
    if matches!(mode, IntegrationMode::Squash) {
        let output = run_spec(guard, merge_squash_command(git, root, source), true, false).await?;
        let after = status_in_guard(guard, backend, git, root).await?;
        let has_unmerged = after.files.iter().any(|file| file.unmerged);
        let has_squash_msg = path_exists_in_guard(guard, git, root, "SQUASH_MSG").await?;
        if has_unmerged && has_squash_msg {
            return Ok(StartedMerge {
                switched_from,
                fast_forwarded: false,
                rebased: false,
                squashed: false,
                squash_message: None,
            });
        }
        if output.exit_code == 0 {
            let squash_message = read_named_file_in_guard(guard, git, root, "SQUASH_MSG")
                .await
                .filter(|msg| !msg.trim().is_empty());
            return Ok(StartedMerge {
                switched_from,
                fast_forwarded: false,
                rebased: false,
                squashed: true,
                squash_message,
            });
        }
        let error = git_failure("merge_failed", &output, "压缩合并没有开始，工作区应保持原样。");
        return Err(AppError::new(error.code, landed(error.message)));
    }
    let output = run_spec(
        guard,
        merge_no_commit_command(git, root, source),
        true,
        false,
    )
    .await?;
    let started = path_exists_in_guard(guard, git, root, "MERGE_HEAD").await?;
    if started || output.exit_code == 0 {
        return Ok(StartedMerge {
            switched_from,
            fast_forwarded: false,
            rebased: false,
            squashed: false,
            squash_message: None,
        });
    }
    let error = git_failure("merge_failed", &output, "合并没有开始，工作区应保持原样。");
    Err(AppError::new(error.code, landed(error.message)))
}

async fn start_rebase(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    base: &str,
    target: Option<&str>,
    snapshot: &StatusSnapshot,
    current: Option<&str>,
) -> Result<StartedMerge, AppError> {
    if snapshot.branch.detached || snapshot.branch.unborn || current.is_none() {
        return Err(AppError::new(
            "merge_detached",
            "当前不在可改写的本地分支上，未开始变基。",
        ));
    }
    if let Some(target) = target {
        if current != Some(target) {
            return Err(AppError::new(
                "rebase_target",
                "变基只会改写当前分支。请把目标留在当前分支，未开始变基。",
            ));
        }
    }
    if current == Some(base) {
        return Err(AppError::new(
            "merge_same",
            "基底就是当前分支，未开始变基。",
        ));
    }
    let output = run_spec(guard, rebase_command(git, root, base), true, false).await?;
    let still = operation_in_guard(guard, git, root, snapshot).await?;
    if still == "rebase" {
        // 会覆盖未提交内容时 Git 可能已经留下变基目录。这种失败不算开始，先中止再返回。
        if classify_problem(&command_text(&output)) == Some(GitProblem::LocalChanges) {
            let _ = run_spec(guard, rebase_abort_command(git, root), true, false).await;
            return Err(classified_git(
                "rebase_failed",
                &output,
                "变基没有开始，当前分支和工作区应保持原样。",
            ));
        }
        return Ok(StartedMerge {
            switched_from: None,
            fast_forwarded: false,
            rebased: false,
            squashed: false,
            squash_message: None,
        });
    }
    if output.exit_code == 0 && still == "none" {
        return Ok(StartedMerge {
            switched_from: None,
            fast_forwarded: false,
            rebased: true,
            squashed: false,
            squash_message: None,
        });
    }
    Err(classified_git(
        "rebase_failed",
        &output,
        "变基没有开始，当前分支和工作区应保持原样。",
    ))
}

async fn resolve_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    relative: &Path,
    choice: &str,
    content: Option<&str>,
) -> Result<bool, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if !resolvable_operation(&operation) {
        return Err(AppError::new(
            "unsupported_operation",
            "当前不是可继续的合并、变基、拣选或未合并文件，未写入解决结果。",
        ));
    }
    let stages = stages_in_guard(guard, git, root).await?;
    let key = git_index_path(relative);
    let Some(entry) = stages.get(&key) else {
        return Err(AppError::new(
            "conflict_resolved",
            "这个文件已经不在冲突列表中，未再次写入。",
        ));
    };
    let is_squash = operation == "squash";
    apply_choice(
        guard,
        git,
        root,
        ConflictResolution {
            relative,
            entry,
            choice,
            content,
            // Squash 冲突没有 MERGE_HEAD，沿用无 MERGE_HEAD 的安全索引写回路径。
            sequencer: abortable_operation(&operation) && !is_squash,
        },
    )
    .await?;
    Ok(is_squash)
}

struct ConflictResolution<'a> {
    relative: &'a Path,
    entry: &'a Stages,
    choice: &'a str,
    content: Option<&'a str>,
    sequencer: bool,
}

async fn apply_choice(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    request: ConflictResolution<'_>,
) -> Result<(), AppError> {
    let ConflictResolution {
        relative,
        entry,
        choice,
        content,
        sequencer,
    } = request;
    let limit = DIFF_PREVIEW_BYTES;
    match choice {
        "text" => {
            if entry.ours.is_none() || entry.theirs.is_none() {
                return Err(AppError::new(
                    "resolve_choice",
                    "修改/删除冲突不能按文本结果写回。请选择保留的一侧。",
                ));
            }
            if entry.ours_mode == "160000" || entry.theirs_mode == "160000" {
                return Err(AppError::new(
                    "resolve_binary",
                    "子模块或非文本冲突不能按编辑文本写回，未修改这个文件。",
                ));
            }
            let ours = blob_in_guard(guard, git, root, entry.ours.as_deref(), limit).await?;
            let theirs = blob_in_guard(guard, git, root, entry.theirs.as_deref(), limit).await?;
            if side_blocks_text(&ours) || side_blocks_text(&theirs) {
                return Err(AppError::new(
                    "resolve_binary",
                    "二进制或超过预览上限的文件不能按编辑文本写回，未修改这个文件。",
                ));
            }
            let Some(content) = content else {
                return Err(AppError::new("resolve_empty", "合并结果是空的，未写入。"));
            };
            if content.len() > DIFF_PREVIEW_BYTES {
                return Err(AppError::new(
                    "resolve_too_large",
                    "合并结果超过预览上限，未写入。",
                ));
            }
            write_conflict_file(root, relative, content.as_bytes())?;
            if sequencer {
                add_path(guard, git, root, relative).await
            } else {
                stage_unmerged_worktree(
                    guard,
                    git,
                    root,
                    relative,
                    &resolution_mode(entry),
                    entry_oid_width(entry),
                )
                .await
            }
        }
        "ours" | "theirs" => {
            let selected = if choice == "ours" {
                (
                    entry.ours.as_deref(),
                    entry.ours_mode.as_str(),
                    "2",
                    "--ours",
                )
            } else {
                (
                    entry.theirs.as_deref(),
                    entry.theirs_mode.as_str(),
                    "3",
                    "--theirs",
                )
            };
            let Some(oid) = selected.0 else {
                return Err(AppError::new("resolve_choice", "这一侧没有版本，未写入。"));
            };
            if sequencer {
                let output = run_spec(
                    guard,
                    checkout_side_command(git, root, selected.3, relative),
                    true,
                    false,
                )
                .await?;
                if output.exit_code != 0 {
                    return Err(git_failure("resolve_failed", &output, "没有取回所选版本。"));
                }
                add_path(guard, git, root, relative).await
            } else if selected.1 != "100644" && selected.1 != "100755" {
                Err(AppError::new(
                    "resolve_choice",
                    "这个冲突不是普通文件，未写入。",
                ))
            } else {
                // Without MERGE_HEAD, checkout --ours/--theirs restores HEAD and leaves the conflict.
                let output = run_spec(
                    guard,
                    checkout_index_stage_command(git, root, selected.2, relative),
                    true,
                    false,
                )
                .await?;
                if output.exit_code != 0 {
                    return Err(git_failure("resolve_failed", &output, "没有取回所选版本。"));
                }
                replace_unmerged_entry(
                    guard,
                    git,
                    root,
                    relative,
                    Some(oid),
                    selected.1,
                    entry_oid_width(entry),
                )
                .await
            }
        }
        "delete" => {
            if entry.ours.is_some() && entry.theirs.is_some() {
                return Err(AppError::new(
                    "resolve_choice",
                    "双方都有版本时不能直接删除，请编辑结果或选择一侧。",
                ));
            }
            if sequencer {
                let output = run_spec(
                    guard,
                    remove_path_command(git, root, &[relative.to_path_buf()]),
                    true,
                    false,
                )
                .await?;
                if output.exit_code != 0 {
                    return Err(git_failure("resolve_failed", &output, "没有接受删除。"));
                }
                Ok(())
            } else {
                remove_worktree_file(root, relative)?;
                replace_unmerged_entry(
                    guard,
                    git,
                    root,
                    relative,
                    None,
                    "100644",
                    entry_oid_width(entry),
                )
                .await
            }
        }
        _ => Err(AppError::new(
            "resolve_choice",
            "不支持的解决方式，未写入。",
        )),
    }
}

fn side_blocks_text(side: &SideBytes) -> bool {
    !side.present
        || side.truncated
        || side.bytes.contains(&0)
        || std::str::from_utf8(&side.bytes).is_err()
}

fn resolution_mode(entry: &Stages) -> String {
    if entry.ours_mode == "100755" || entry.theirs_mode == "100755" {
        "100755".to_string()
    } else {
        "100644".to_string()
    }
}

fn git_index_path(relative: &Path) -> String {
    relative
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(part) => Some(part.to_string_lossy()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn entry_oid_width(entry: &Stages) -> usize {
    entry
        .ours
        .as_deref()
        .or(entry.theirs.as_deref())
        .or(entry.base.as_deref())
        .map(str::len)
        .filter(|&len| len == 40 || len == 64)
        .unwrap_or(40)
}

async fn stage_unmerged_worktree(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    relative: &Path,
    mode: &str,
    oid_width: usize,
) -> Result<(), AppError> {
    let output = run_spec(guard, hash_object_command(git, root, relative), true, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "resolve_failed",
            &output,
            "文件内容已保留，但还没有标记为已解决。请修正后重试。",
        ));
    }
    let oid = String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_ascii_lowercase();
    if !is_oid(&oid) {
        return Err(AppError::new(
            "resolve_failed",
            "无法核对写入后的文件内容，未把它标记为已解决。",
        ));
    }
    replace_unmerged_entry(guard, git, root, relative, Some(&oid), mode, oid_width).await
}

async fn replace_unmerged_entry(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    relative: &Path,
    oid: Option<&str>,
    mode: &str,
    oid_width: usize,
) -> Result<(), AppError> {
    let path = git_index_path(relative);
    let bytes = index_resolution_bytes(&path, oid, mode, oid_width)?;
    let (program, args) = update_index_info_command(git, root);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: Some(bytes),
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "resolve_failed",
            &output,
            "文件内容已保留，但还没有标记为已解决。请修正后重试。",
        ));
    }
    Ok(())
}

fn quote_index_info_path(path: &str) -> String {
    if !path.starts_with('"') {
        return path.to_string();
    }
    let mut quoted = String::with_capacity(path.len() + 4);
    quoted.push('"');
    for ch in path.chars() {
        match ch {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            other => quoted.push(other),
        }
    }
    quoted.push('"');
    quoted
}

fn index_resolution_bytes(
    path: &str,
    oid: Option<&str>,
    mode: &str,
    oid_width: usize,
) -> Result<Vec<u8>, AppError> {
    if path.contains(['\t', '\n', '\0']) || path.is_empty() {
        return Err(AppError::new(
            "invalid_path",
            "冲突路径无法安全写入索引，未标记为已解决。",
        ));
    }
    if let Some(oid) = oid {
        if !is_oid(oid) || (mode != "100644" && mode != "100755") {
            return Err(AppError::new(
                "resolve_choice",
                "这个冲突不是普通文件，未写入。",
            ));
        }
    }
    let width = oid.map(|item| item.len()).unwrap_or(oid_width);
    let zero = "0".repeat(width);
    let formatted_path = quote_index_info_path(path);
    let mut body = String::new();
    for stage in ["1", "2", "3"] {
        body.push_str(&format!("0 {zero} {stage}\t{formatted_path}\n"));
    }
    if let Some(oid) = oid {
        body.push_str(&format!("{mode} {oid} 0\t{formatted_path}\n"));
    }
    Ok(body.into_bytes())
}

fn remove_worktree_file(root: &Path, relative: &Path) -> Result<(), AppError> {
    let target = root.join(relative);
    let metadata = match target.symlink_metadata() {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(AppError::new(
                "resolve_failed",
                "无法删除冲突文件，未把它标记为已解决。",
            ))
        }
    };
    if metadata.file_type().is_symlink() || metadata.is_file() {
        std::fs::remove_file(&target).map_err(|_| {
            AppError::new("resolve_failed", "无法删除冲突文件，未把它标记为已解决。")
        })?;
        return Ok(());
    }
    Err(AppError::new(
        "resolve_choice",
        "冲突路径不是普通文件，未删除。",
    ))
}

async fn add_path(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    relative: &Path,
) -> Result<(), AppError> {
    let output = run_spec(
        guard,
        add_command(git, root, &[relative.to_path_buf()]),
        true,
        false,
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "resolve_failed",
            &output,
            "文件内容已保留，但还没有标记为已解决。请修正后重试。",
        ));
    }
    Ok(())
}

fn write_conflict_file(root: &Path, relative: &Path, bytes: &[u8]) -> Result<(), AppError> {
    let target = root.join(relative);
    let parent = target.parent().unwrap_or(root);
    let canon_root = canonical_existing(root)?;
    let canon_parent = canonical_existing(parent)
        .map_err(|_| AppError::new("invalid_path", "冲突文件的目录不可用，未写入合并结果。"))?;
    if !canon_parent.starts_with(&canon_root) {
        return Err(AppError::new("invalid_path", "合并结果必须留在仓库内部。"));
    }
    if target
        .symlink_metadata()
        .is_ok_and(|meta| meta.file_type().is_symlink())
    {
        return Err(AppError::new(
            "resolve_link",
            "冲突路径是符号链接，不能按文本覆盖，未写入。",
        ));
    }
    atomic_write(&target, bytes).map_err(|_| {
        AppError::new(
            "resolve_failed",
            "无法写入合并结果，原文件保持写入前的内容。",
        )
    })
}

struct CompletedMerge {
    operation: String,
    oid: String,
    summary: String,
    files: Vec<String>,
}

async fn complete_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    message: &str,
) -> Result<CompletedMerge, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation == "rebase" || operation == "cherry-pick" || operation == "revert" {
        return continue_sequencer(guard, backend, git, root, &snapshot, &operation).await;
    }
    if operation != "merge" {
        return Err(AppError::new(
            "unsupported_operation",
            format!("{} 未创建提交。", operation_note(&operation, None, 0)),
        ));
    }
    let message = normalize_message(message)?;
    let stages = stages_in_guard(guard, git, root).await?;
    if !stages.is_empty() {
        return Err(AppError::new(
            "conflicts_open",
            "还有未解决的冲突，不能完成合并。已填写的说明和文件内容都还保留。",
        ));
    }
    let files: Vec<String> = snapshot
        .files
        .iter()
        .filter(|file| file.staged != ChangeKind::None || file.unstaged != ChangeKind::None)
        .map(|file| file.path.clone())
        .collect();
    let before = head_in_guard(guard, git, root).await?;
    let output = run_spec(guard, commit_command(git, root, &message), true, false).await?;
    if output.exit_code != 0 {
        return Err(classify_commit(&output));
    }
    let after = head_in_guard(guard, git, root).await?;
    if after.is_empty() || after == before {
        return Err(AppError::new(
            "commit_unverified",
            "提交命令已返回，但没有确认新的合并提交。请刷新后查看，不要重复完成。说明和暂存内容都还保留。",
        ));
    }
    if !path_exists_in_guard(guard, git, root, "MERGE_HEAD").await? {
        return Ok(CompletedMerge {
            operation: operation.to_owned(),
            oid: after,
            summary: format!("已完成合并提交，包含 {} 个路径。", files.len()),
            files,
        });
    }
    Err(AppError::new(
        "commit_unverified",
        "提交命令已返回，但合并仍在进行。请刷新后查看，不要重复完成。",
    ))
}

async fn continue_sequencer(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    snapshot: &StatusSnapshot,
    operation: &str,
) -> Result<CompletedMerge, AppError> {
    if !head_marker_present_in_guard(guard, git, root, operation).await? {
        // 没有 REVERT_HEAD/CHERRY_PICK_HEAD 时，Git 的 --continue 只会清理序列，
        // 不会应用剩余目标；这里只能如实报告停在后续目标，由用户明确中止。
        let created = sequencer_created_in_guard(guard, git, root).await?;
        return Err(AppError::new(
            "sequencer_paused",
            format!(
                "{}{}序列停在后续目标，无法继续应用。可以中止回到本次{}开始前。不能跳过。没有推送。",
                sequencer_progress(operation, created),
                operation_verb(operation),
                operation_verb(operation)
            ),
        ));
    }
    let stages = stages_in_guard(guard, git, root).await?;
    if !stages.is_empty() {
        return Err(AppError::new(
            "conflicts_open",
            "还有未解决的冲突，不能完成。可以解决后继续，或中止回到操作前。不能跳过。",
        ));
    }
    let files: Vec<String> = snapshot
        .files
        .iter()
        .filter(|file| file.staged != ChangeKind::None || file.unstaged != ChangeKind::None)
        .map(|file| file.path.clone())
        .collect();
    // 本程序按计划发起的交互式变基：不自行提交，交给 `rebase --continue` 按当前指令（改说明/压缩）
    // 提交暂存内容，说明由编辑器助手按计划写入。
    let plan_dir = if operation == "rebase" {
        crate::git::rebase_editor::active_plan_in_guard(guard, git, root).await?
    } else {
        None
    };
    let quiet = run_spec(guard, cached_diff_quiet_command(git, root), false, false).await?;
    if quiet.exit_code > 1 {
        return Err(git_failure(
            "commit_failed",
            &quiet,
            "无法确认暂存内容，未继续。",
        ));
    }
    if quiet.exit_code == 1 && plan_dir.is_none() {
        let committed = run_spec(guard, commit_no_edit_command(git, root), true, false).await?;
        if committed.exit_code != 0 {
            let text = command_text(&committed).to_ascii_lowercase();
            let empty = text.contains("nothing to commit")
                || text.contains("no changes added")
                || text.contains("没有需要提交");
            if empty {
                return Err(AppError::new(
                    "sequencer_paused",
                    "这次没有可以提交的内容，不能算完成，也没有跳过。可以中止回到操作前。",
                ));
            }
            return Err(classify_commit(&committed));
        }
    }
    let mid = status_in_guard(guard, backend, git, root).await?;
    let now = operation_in_guard(guard, git, root, &mid).await?;
    // commit --no-edit removes CHERRY_PICK_HEAD / REVERT_HEAD before later
    // items run. sequencer/todo still lists those items, so this is not completion.
    let sequencer_remains = if now == "none" && matches!(operation, "cherry-pick" | "revert") {
        sequencer_todo_pending(guard, git, root, operation).await?
    } else {
        false
    };
    if now == "none" && !sequencer_remains {
        return Ok(CompletedMerge {
            operation: operation.to_owned(),
            oid: head_in_guard(guard, git, root).await?,
            summary: continue_summary(operation),
            files,
        });
    }
    if now != operation && !sequencer_remains {
        return Err(AppError::new(
            "unsupported_operation",
            format!("{} 未继续。", operation_note(&now, None, 0)),
        ));
    }
    let command = match operation {
        "rebase" => rebase_continue_command(git, root),
        "cherry-pick" => cherry_pick_continue_command(git, root),
        "revert" => revert_continue_command(git, root),
        _ => {
            return Err(AppError::new(
                "unsupported_operation",
                "不能继续这个操作，也没有跳过。",
            ))
        }
    };
    let output = match plan_dir.as_deref() {
        Some(plan_dir) => {
            crate::git::rebase_editor::run_with_editor(guard, backend, command, plan_dir).await?
        }
        None => run_spec(guard, command, true, false).await?,
    };
    let after = status_in_guard(guard, backend, git, root).await?;
    let after_op = operation_in_guard(guard, git, root, &after).await?;
    if after_op == "none" && plan_dir.is_some() {
        crate::git::rebase_editor::remove_plan_in_guard(guard, git, root).await?;
    }
    if after_op == "none" && output.exit_code == 0 {
        if matches!(operation, "cherry-pick" | "revert")
            && sequencer_todo_pending(guard, git, root, operation).await?
        {
            return Err(AppError::new(
                "sequencer_paused",
                format!(
                    "{}还有后续提交，不能算完成。可以继续，或中止回到操作前。不能跳过。",
                    operation_verb(operation)
                ),
            ));
        }
        return Ok(CompletedMerge {
            operation: operation.to_owned(),
            oid: head_in_guard(guard, git, root).await?,
            summary: continue_summary(operation),
            files,
        });
    }
    if matches!(after_op.as_str(), "rebase" | "cherry-pick" | "revert") {
        let paused = stages_in_guard(guard, git, root).await?;
        let marker_present =
            head_marker_present_in_guard(guard, git, root, &after_op).await?;
        if !paused.is_empty() && marker_present {
            return Err(AppError::new(
                "sequencer_paused",
                "这次继续又遇到冲突，不能算完成。后面的提交还没有应用。可以解决后继续，或中止回到操作前。不能跳过。",
            ));
        }
        if !marker_present {
            // 后续目标无法应用（例如空目标）时 Git 会留下 sequencer 但移除操作标记；
            // 这时不能算完成，也不能继续，只能由用户明确中止。
            let created = sequencer_created_in_guard(guard, git, root).await?;
            return Err(AppError::new(
                "sequencer_paused",
                format!(
                    "{}{}序列停在后续目标，无法继续应用。可以中止回到本次{}开始前。不能跳过。没有推送。",
                    sequencer_progress(&after_op, created),
                    operation_verb(&after_op),
                    operation_verb(&after_op)
                ),
            ));
        }
        return Err(classified_git(
            "sequencer_paused",
            &output,
            "不能继续，也没有跳过。可以中止回到操作前。",
        ));
    }
    Err(classified_git(
        "commit_failed",
        &output,
        "没有完成。没有跳过。",
    ))
}

fn continue_summary(operation: &str) -> String {
    match operation {
        "rebase" => "已把当前分支上尚未进入基底的提交接到基底顶端。没有推送。".to_string(),
        "cherry-pick" => "已继续拣选。没有推送。".to_string(),
        "revert" => "已继续还原，后续目标已处理。没有推送。".to_string(),
        _ => "已继续。没有推送。".to_string(),
    }
}

pub(crate) fn classified_git(code: &str, output: &ProcessOutput, fallback: &str) -> AppError {
    let text = command_text(output);
    if let Some(problem) = classify_problem(&text) {
        return problem_error(problem, &text);
    }
    git_failure(code, output, fallback)
}

struct AbortPreview {
    paths: Vec<String>,
    stash_oids: Vec<String>,
    note: String,
}

async fn abort_preview(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<AbortImpact, AppError> {
    let snapshot = read_status(backend, root, generation, request_id).await?;
    let operation =
        operation_from_snapshot(backend, root, git, &snapshot, internal_request_id()).await?;
    if !abortable_operation(&operation) {
        return Err(AppError::new(
            "unsupported_operation",
            format!("{} 未中止任何合并。", operation_note(&operation, None, 0)),
        )
        .with_generation(snapshot.generation));
    }
    let (generation, stash_oids) = stash_oids(
        backend,
        root,
        git,
        snapshot.generation,
        internal_request_id(),
    )
    .await?;
    let (paths, note) = abort_listing(&snapshot, &operation);
    Ok(AbortImpact {
        generation,
        wrote: false,
        note,
        paths,
        stash_oids,
        snapshot,
    })
}

async fn abort_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
) -> Result<AbortPreview, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if !abortable_operation(&operation) {
        return Err(AppError::new(
            "unsupported_operation",
            format!("{} 未中止任何合并。", operation_note(&operation, None, 0)),
        ));
    }
    let before = stash_oids_in_guard(guard, git, root).await?;
    let (paths, total) = listed_path_counts(&snapshot);
    let output = run_spec(guard, abort_command(&operation, git, root)?, true, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "merge_abort_failed",
            &output,
            "没有中止。编辑和临时保存都还保留。",
        ));
    }
    if operation == "squash" {
        remove_git_file_in_guard(guard, git, root, "SQUASH_MSG").await?;
    }
    let refreshed = status_in_guard(guard, backend, git, root).await?;
    let after_op = operation_in_guard(guard, git, root, &refreshed).await?;
    if operation == "rebase" && after_op == "none" {
        // 交互式变基的计划只服务这一次变基：中止后一并清理。
        crate::git::rebase_editor::remove_plan_in_guard(guard, git, root).await?;
    }
    if after_op != "none" {
        return Err(AppError::new(
            "merge_abort_failed",
            "中止命令已返回，但操作标记仍在。请刷新后确认，不要假设已经恢复。",
        ));
    }
    let after = stash_oids_in_guard(guard, git, root).await?;
    if after != before {
        return Err(AppError::new(
            "stash_changed",
            "操作已中止，但临时保存记录与中止前不一致。请先核对临时保存，不要继续删除。",
        ));
    }
    let verb = operation_verb(&operation);
    Ok(AbortPreview {
        paths,
        stash_oids: after,
        note: if operation == "merge" {
            format!(
                "已中止合并，工作区恢复到合并前的状态。合并中的编辑共 {total} 处，已全部撤销。预先存在的临时保存仍保留。"
            )
        } else {
            format!(
                "已中止{verb}，当前分支回到操作前。{verb}中的编辑共 {total} 处，已全部撤销。预先存在的临时保存仍保留。"
            )
        },
    })
}

fn abort_command(
    operation: &str,
    git: &Path,
    root: &Path,
) -> Result<(PathBuf, Vec<std::ffi::OsString>), AppError> {
    Ok(match operation {
        "merge" => merge_abort_command(git, root),
        "squash" => reset_merge_head_command(git, root),
        "rebase" => rebase_abort_command(git, root),
        "cherry-pick" => cherry_pick_abort_command(git, root),
        "revert" => revert_abort_command(git, root),
        _ => {
            return Err(AppError::new(
                "unsupported_operation",
                "不能中止这个操作。",
            ))
        }
    })
}

fn operation_verb(operation: &str) -> &'static str {
    match operation {
        "rebase" => "变基",
        "cherry-pick" => "拣选",
        "revert" => "还原",
        "squash" => "压缩合并",
        _ => "合并",
    }
}

fn abort_listing(snapshot: &StatusSnapshot, operation: &str) -> (Vec<String>, String) {
    let (paths, total) = listed_path_counts(snapshot);
    let note = abort_note(operation, paths.len(), total);
    (paths, note)
}

fn abort_note(operation: &str, shown: usize, total: usize) -> String {
    if operation == "merge" {
        if total == 0 {
            return "中止会撤销合并中的编辑，并把暂存区和工作区恢复到合并前。预先存在的临时保存会保留。取消不会写入。".to_string();
        }
        if shown < total {
            return format!(
                "中止会撤销全部 {total} 处合并中的编辑，包括已经标记但尚未完成提交的内容，并恢复到合并前的状态。下面只展示 {shown} 条，还有 {} 条未展示；未列出的编辑也会被撤销。预先存在的临时保存会保留。取消不会写入。",
                total - shown
            );
        }
        return format!(
            "中止会撤销全部 {total} 处合并中的编辑，包括已经标记但尚未完成提交的内容，并恢复到合并前的状态。预先存在的临时保存会保留。取消不会写入。"
        );
    }
    let verb = operation_verb(operation);
    if total == 0 {
        format!("中止会撤销这次{verb}，并把当前分支、暂存区和工作区恢复到操作前。预先存在的临时保存会保留。取消不会写入。")
    } else if shown < total {
        format!(
            "中止会撤销全部 {total} 处{verb}中的编辑，并恢复到操作前的状态。下面只展示 {shown} 条，还有 {} 条未展示；未列出的编辑也会被撤销。预先存在的临时保存会保留。取消不会写入。",
            total - shown
        )
    } else {
        format!(
            "中止会撤销全部 {total} 处{verb}中的编辑，并恢复到操作前的状态。预先存在的临时保存会保留。取消不会写入。"
        )
    }
}

struct UndoPlan {
    code: String,
    eligible: bool,
    head_oid: String,
    parent_oid: Option<String>,
    summary: String,
    reason: String,
    remote: Option<String>,
}

async fn undo_preview(
    backend: &Backend,
    root: &Path,
    git: &Path,
    expected_head: &str,
    generation: u64,
    request_id: u64,
) -> Result<UndoResult, AppError> {
    let snapshot = read_status(backend, root, generation, request_id).await?;
    let operation =
        operation_from_snapshot(backend, root, git, &snapshot, internal_request_id()).await?;
    let record = read_head_record(
        backend,
        root,
        git,
        snapshot.generation,
        internal_request_id(),
        "撤销",
    )
    .await?;
    let dirty = index_dirty(backend, root, git, record.0, internal_request_id()).await?;
    let remotes = remote_names(backend, root, git, dirty.0, internal_request_id()).await?;
    let plan = undo_plan(
        &snapshot,
        &operation,
        record.1.as_ref(),
        dirty.1,
        &remotes.1,
        expected_head,
        false,
    );
    if !plan.eligible {
        return Ok(undo_result(remotes.0, &plan, false, snapshot));
    }
    let remote = plan
        .remote
        .clone()
        .ok_or_else(|| AppError::new("undo_unclear", "没有可核对的单个远程，未撤销提交。"))?;
    ensure_no_index_lock(root)?;
    let _gate = backend.actions.enter(action_key("undo", &repo_key(root)))?;
    let mut guard = write_lock(backend, root, remotes.0, internal_request_id()).await?;
    let outcome = assess_unpushed(&mut guard, git, root, &remote, expected_head).await;
    let generation = guard.finish();
    let refreshed = settle_read!(backend, root, generation, |current| read_status(
        backend,
        root,
        current,
        internal_request_id()
    )
    .await);
    match outcome {
        Ok(ready) => {
            let snapshot = refreshed.map_err(|error| attach_generation(error, generation))?;
            Ok(UndoResult {
                generation: snapshot.generation,
                code: "ok".to_string(),
                eligible: true,
                wrote: false,
                head_oid: ready.oid,
                parent_oid: Some(ready.parent),
                summary: ready.summary,
                reason: "已核对唯一远程的分支、tag 和本地推送记录，没有发现这个提交。确认后会再核对一次；离线、已发布或记录无法解析都不会撤销。".to_string(),
                snapshot,
            })
        }
        Err(error) => {
            let error = attach_generation(error, generation);
            if !preview_refusal_code(&error.code) {
                return Err(error);
            }
            let snapshot = match refreshed {
                Ok(snapshot) => snapshot,
                Err(read_error) => return Err(attach_generation(read_error, generation)),
            };
            Ok(UndoResult {
                generation: snapshot.generation,
                code: error.code,
                eligible: false,
                wrote: false,
                head_oid: plan.head_oid,
                parent_oid: plan.parent_oid,
                summary: plan.summary,
                reason: error.message,
                snapshot,
            })
        }
    }
}

struct Undone {
    parent: String,
    summary: String,
}

async fn undo_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    expected_head: &str,
) -> Result<Undone, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    let record = head_record_in_guard(guard, git, root, "撤销").await?;
    let dirty = cached_dirty_in_guard(guard, git, root).await?;
    let remotes = remote_names_in_guard(guard, git, root).await?;
    let plan = undo_plan(
        &snapshot,
        &operation,
        record.as_ref(),
        dirty,
        &remotes,
        expected_head,
        true,
    );
    if !plan.eligible {
        return Err(AppError::new(plan.code, plan.reason));
    }
    let remote = plan
        .remote
        .clone()
        .ok_or_else(|| AppError::new("undo_unclear", "没有可核对的单个远程，未撤销提交。"))?;
    let ready = assess_unpushed(guard, git, root, &remote, expected_head).await?;
    let output = run_spec(
        guard,
        reset_soft_command(git, root, &ready.parent),
        true,
        false,
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "undo_failed",
            &output,
            "没有撤销提交，HEAD 应保持原样。",
        ));
    }
    Ok(Undone {
        parent: ready.parent,
        summary: ready.summary,
    })
}

struct ReadyUndo {
    oid: String,
    parent: String,
    summary: String,
}

fn preview_refusal_code(code: &str) -> bool {
    matches!(
        code,
        "undo_pushed" | "undo_unclear" | "undo_offline" | "undo_head_changed" | "undo_dirty_index"
    )
}

async fn assess_unpushed(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    remote: &str,
    expected_head: &str,
) -> Result<ReadyUndo, AppError> {
    if !remote_ref_name_ok(remote) {
        return Err(AppError::new(
            "undo_unclear",
            "远程名称无法安全核对，未撤销提交。",
        ));
    }
    let fetched = run_spec(guard, fetch_one_command(git, root, remote), true, false).await?;
    if fetched.exit_code != 0 {
        return Err(git_failure(
            "undo_offline",
            &fetched,
            "无法检查远程分支和 tag，不能确认这次提交是否已经传播。未撤销提交。",
        ));
    }
    let reread = head_record_in_guard(guard, git, root, "撤销").await?;
    let Some(reread) = reread else {
        return Err(AppError::new(
            "undo_head_changed",
            "当前提交已经变化，未撤销。",
        ));
    };
    if reread.oid != expected_head || reread.parents.len() != 1 {
        return Err(AppError::new(
            "undo_head_changed",
            "写入前核对时 HEAD 已变化，未撤销提交。",
        ));
    }
    if cached_dirty_in_guard(guard, git, root).await? {
        return Err(AppError::new(
            "undo_dirty_index",
            "暂存区在写入前发生了变化，未撤销提交。",
        ));
    }
    ensure_not_published(guard, git, root, remote, &reread.oid).await?;
    let parent = reread.parents[0].clone();
    Ok(ReadyUndo {
        oid: reread.oid,
        parent,
        summary: reread.summary,
    })
}

/// 远程传播政策：撤销与修订共用同一组检查，只替换原因代码和动作文案。
struct PropagationPolicy {
    unclear: &'static str,
    offline: &'static str,
    pushed: &'static str,
    action: &'static str,
}

const UNDO_PROPAGATION: PropagationPolicy = PropagationPolicy {
    unclear: "undo_unclear",
    offline: "undo_offline",
    pushed: "undo_pushed",
    action: "撤销提交",
};

const AMEND_PROPAGATION: PropagationPolicy = PropagationPolicy {
    unclear: "amend_unclear",
    offline: "amend_offline",
    pushed: "amend_pushed",
    action: "修订提交",
};

async fn ensure_not_published(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    remote: &str,
    oid: &str,
) -> Result<(), AppError> {
    verify_not_published(guard, git, root, remote, oid, &UNDO_PROPAGATION).await
}

async fn verify_not_published(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    remote: &str,
    oid: &str,
    policy: &PropagationPolicy,
) -> Result<(), AppError> {
    let contained = run_spec(guard, branch_contains_command(git, root, oid), false, false).await?;
    if contained.exit_code != 0 && contained.exit_code != 1 {
        return Err(git_failure(
            policy.unclear,
            &contained,
            &format!("无法确认提交是否已在远程分支上，未{}。", policy.action),
        ));
    }
    if contained.stdout_truncated {
        return Err(AppError::new(
            policy.unclear,
            format!("远程分支列表不完整，不能确认传播范围。未{}。", policy.action),
        ));
    }
    if remote_contains(&contained.stdout).map_err(|_| {
        AppError::new(
            policy.unclear,
            format!("远程分支列表无法安全解析，未{}。", policy.action),
        )
    })? {
        return Err(AppError::new(
            policy.pushed,
            "这个提交已经出现在该远程的分支上，未改写共享历史。",
        ));
    }
    let tags = run_spec(
        guard,
        ls_remote_tags_command(git, root, remote),
        false,
        false,
    )
    .await?;
    if tags.exit_code != 0 {
        return Err(git_failure(
            policy.offline,
            &tags,
            &format!(
                "无法读取远程 tag，不能确认这次提交是否已经传播。未{}。",
                policy.action
            ),
        ));
    }
    if tags.stdout_truncated {
        return Err(AppError::new(
            policy.unclear,
            format!("远程 tag 列表不完整，不能确认传播范围。未{}。", policy.action),
        ));
    }
    if remote_tag_contains(&tags.stdout, oid).map_err(|_| {
        AppError::new(
            policy.unclear,
            format!("远程 tag 记录无法解析，未{}。", policy.action),
        )
    })? {
        return Err(AppError::new(
            policy.pushed,
            "这个提交已经出现在该远程的 tag 上，未改写共享历史。",
        ));
    }
    // A rewritten remote branch drops `branch -r --contains`, but the local
    // remote-tracking reflog still records `update by push` for that OID.
    if push_reflog_contains(guard, git, root, remote, oid, policy).await? {
        return Err(AppError::new(
            policy.pushed,
            "本地推送记录显示这个提交曾经推送到该远程，未改写共享历史。",
        ));
    }
    Ok(())
}

async fn push_reflog_contains(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    remote: &str,
    oid: &str,
    policy: &PropagationPolicy,
) -> Result<bool, AppError> {
    let listed = run_spec(
        guard,
        remote_tracking_command(git, root, remote),
        false,
        false,
    )
    .await?;
    if listed.exit_code != 0 || listed.stdout_truncated {
        return Err(git_failure(
            policy.unclear,
            &listed,
            &format!("无法读取远程跟踪记录，不能确认传播范围。未{}。", policy.action),
        ));
    }
    let refs = parse_remote_refs(&listed.stdout, remote).map_err(|_| {
        AppError::new(
            policy.unclear,
            format!("远程跟踪记录无法解析，未{}。", policy.action),
        )
    })?;
    for refname in refs {
        let output = run_spec(
            guard,
            push_reflog_command(git, root, &refname),
            false,
            false,
        )
        .await?;
        if output.exit_code != 0 || output.stdout_truncated {
            return Err(git_failure(
                policy.unclear,
                &output,
                &format!("本地推送记录无法解析，不能确认传播范围。未{}。", policy.action),
            ));
        }
        if parse_push_reflog(&output.stdout, oid).map_err(|_| {
            AppError::new(
                policy.unclear,
                format!("本地推送记录无法解析，未{}。", policy.action),
            )
        })? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn undo_plan(
    snapshot: &StatusSnapshot,
    operation: &str,
    record: Option<&HeadRecord>,
    dirty_index: bool,
    remotes: &[String],
    expected_head: &str,
    confirming: bool,
) -> UndoPlan {
    let head_oid = record.map(|item| item.oid.clone()).unwrap_or_default();
    let parent_oid = record.and_then(|item| item.parents.first().cloned());
    let summary = record.map(|item| item.summary.clone()).unwrap_or_default();
    let blocked = |code: &str, reason: &str| UndoPlan {
        code: code.to_string(),
        eligible: false,
        head_oid: head_oid.clone(),
        parent_oid: parent_oid.clone(),
        summary: summary.clone(),
        reason: reason.to_string(),
        remote: None,
    };
    if operation != "none" {
        return blocked("undo_in_progress", "有进行中的操作，未撤销提交。");
    }
    if snapshot.branch.detached {
        return blocked("undo_detached", "当前不在分支上，不能用这个入口撤销提交。");
    }
    let Some(record) = record else {
        return blocked("undo_root", "还没有可以撤销的普通提交。");
    };
    if record.oid != expected_head {
        return blocked(
            "undo_head_changed",
            "当前提交与打开撤销时看到的不一致，未写入。",
        );
    }
    if record.parents.is_empty() {
        return blocked("undo_root", "这是首个提交，不能撤销并保留改动。");
    }
    if record.parents.len() != 1 {
        return blocked("undo_merge", "这是合并提交，不能用这个入口撤销。");
    }
    if dirty_index {
        return blocked(
            "undo_dirty_index",
            "暂存区已有内容。撤销会和它混在一起，未撤销提交。",
        );
    }
    if remotes.len() != 1 {
        return blocked(
            "undo_unclear",
            "需要且仅能核对一个远程。没有唯一远程时，传播范围不明，未撤销提交。",
        );
    }
    let remote = remotes[0].clone();
    if !confirming {
        return UndoPlan {
            code: "needs_remote".to_string(),
            eligible: true,
            head_oid,
            parent_oid,
            summary,
            reason: format!(
                "确认时会检查远程 {remote}。离线、已推送或 HEAD 已变化都会停止，不会撤销。"
            ),
            remote: Some(remote),
        };
    }
    UndoPlan {
        code: "ok".to_string(),
        eligible: true,
        head_oid,
        parent_oid,
        summary,
        reason: String::new(),
        remote: Some(remote),
    }
}

fn undo_result(
    generation: u64,
    plan: &UndoPlan,
    wrote: bool,
    snapshot: StatusSnapshot,
) -> UndoResult {
    UndoResult {
        generation,
        code: plan.code.clone(),
        eligible: plan.eligible,
        wrote,
        head_oid: plan.head_oid.clone(),
        parent_oid: plan.parent_oid.clone(),
        summary: plan.summary.clone(),
        reason: plan.reason.clone(),
        snapshot,
    }
}

struct AmendPreviewData {
    record: Option<HeadRecord>,
    message: Result<String, AppError>,
    files: Vec<CommitFileChange>,
    staged_paths: Vec<String>,
    staged_token: Option<String>,
}

impl AmendPreviewData {
    fn outcome(
        self,
        snapshot: StatusSnapshot,
        code: &str,
        eligible: bool,
        note: String,
    ) -> AmendOutcome {
        let record = self.record;
        AmendOutcome {
            generation: snapshot.generation,
            code: code.to_string(),
            eligible,
            wrote: false,
            head_oid: record.as_ref().map(|item| item.oid.clone()),
            parent_oid: record
                .as_ref()
                .and_then(|item| item.parents.first().cloned()),
            summary: record.map(|item| item.summary).unwrap_or_default(),
            message: self.message.unwrap_or_default(),
            files: self.files,
            staged_paths: self.staged_paths,
            staged_token: self.staged_token,
            note,
            snapshot,
        }
    }
}

/// 预览并确认修订当前 HEAD。`confirm=false` 只读取；确认在写锁内复核 HEAD、
/// 暂存快照令牌、操作状态和远程传播范围，再改写最近提交。不推送。
#[allow(clippy::too_many_arguments)]
pub async fn amend_commit(
    backend: &Backend,
    path: &str,
    expected_head: &str,
    message: Option<&str>,
    include_staged: bool,
    staged_token: Option<&str>,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<AmendOutcome, AppError> {
    let expected_head = history_oid(expected_head)?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    if !confirm {
        return amend_preview(
            backend,
            &root,
            &git.path,
            &expected_head,
            message,
            include_staged,
            generation,
            request_id,
        )
        .await;
    }
    // 输入校验在取锁前完成：空说明或超限说明不应产生任何 Git 写入。
    let requested = match message {
        Some(value) => Some(normalize_amend_message(value)?),
        None => None,
    };
    let token = validate_staged_token(staged_token)?;
    ensure_no_index_lock(&root)?;
    let _gate = backend
        .actions
        .enter(action_key("amend", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = amend_in_guard(
        &mut guard,
        backend,
        &git.path,
        &root,
        &expected_head,
        requested.as_deref(),
        include_staged,
        &token,
    )
    .await;
    let generation = guard.finish();
    let amended = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    if snapshot.branch.head_oid.as_deref() != Some(amended.oid.as_str()) {
        return Err(AppError::new(
            "amend_unverified",
            "修订命令已返回，但 HEAD 与预期不一致。请刷新后确认，不要重复修订。",
        )
        .with_generation(snapshot.generation));
    }
    Ok(AmendOutcome {
        generation: snapshot.generation,
        code: "ok".to_string(),
        eligible: true,
        wrote: true,
        head_oid: Some(amended.oid),
        parent_oid: amended.parent,
        summary: amended.summary,
        message: amended.message,
        files: amended.files,
        staged_paths: staged_paths(&snapshot),
        staged_token: amended.staged_token,
        note: amend_success_note(include_staged),
        snapshot,
    })
}

#[allow(clippy::too_many_arguments)]
async fn amend_preview(
    backend: &Backend,
    root: &Path,
    git: &Path,
    expected_head: &str,
    message: Option<&str>,
    include_staged: bool,
    generation: u64,
    request_id: u64,
) -> Result<AmendOutcome, AppError> {
    let snapshot = read_status(backend, root, generation, request_id).await?;
    let mut data = AmendPreviewData {
        record: None,
        message: Ok(String::new()),
        files: Vec::new(),
        staged_paths: staged_paths(&snapshot),
        staged_token: None,
    };
    let operation =
        operation_from_snapshot(backend, root, git, &snapshot, internal_request_id()).await?;
    if operation != "none" {
        let (code, note) = if operation == "unmerged" {
            (
                "amend_unmerged",
                "还有未解决的冲突，不能修订最近提交。仓库没有改动。",
            )
        } else {
            (
                "amend_in_progress",
                "已有进行中的操作，不能修订最近提交。仓库没有改动。",
            )
        };
        return Ok(data.outcome(snapshot, code, false, note.to_string()));
    }
    if snapshot.branch.unborn {
        return Ok(data.outcome(
            snapshot,
            "amend_no_commit",
            false,
            "当前分支还没有提交，没有可以修订的最近提交。仓库没有改动。".to_string(),
        ));
    }
    if snapshot.branch.detached || snapshot.branch.name.is_none() {
        return Ok(data.outcome(
            snapshot,
            "amend_detached",
            false,
            "当前不在本地分支上，不能修订最近提交。仓库没有改动。".to_string(),
        ));
    }
    let (next, record) = amend_head_record(
        backend,
        root,
        git,
        snapshot.generation,
        internal_request_id(),
    )
    .await?;
    data.record = record;
    let mut generation = next;
    let Some(record) = data.record.as_ref() else {
        return Ok(data.outcome(
            snapshot,
            "amend_no_commit",
            false,
            "当前分支还没有提交，没有可以修订的最近提交。仓库没有改动。".to_string(),
        ));
    };
    if record.oid != expected_head {
        return Ok(data.outcome(
            snapshot,
            "amend_head_changed",
            false,
            "当前提交与打开修订时看到的不一致，未写入。请重新预览。".to_string(),
        ));
    }
    let parent_oid = record.parents.first().cloned();
    let merge = record.parents.len() > 1;
    let oid = record.oid.clone();
    let (next, message_read) =
        read_amend_message(backend, root, git, generation, internal_request_id()).await?;
    generation = next;
    data.message = message_read;
    if let Err(error) = &data.message {
        let code = error.code.clone();
        let note = error.message.clone();
        return Ok(data.outcome(snapshot, &code, false, note));
    }
    if let Some(record) = data.record.as_mut() {
        record.summary = data
            .message
            .as_ref()
            .map(|message| message.lines().next().unwrap_or("").to_string())
            .unwrap_or_default();
    }
    let (next, files) = head_files(backend, root, git, &oid, parent_oid.as_deref(), generation)
        .await?;
    generation = next;
    data.files = files;
    let (next, token) =
        staged_token_for_amend(backend, root, git, generation, internal_request_id()).await?;
    generation = next;
    match token {
        Ok(token) => data.staged_token = Some(token),
        Err(error) => {
            let code = error.code.clone();
            let note = error.message.clone();
            return Ok(data.outcome(snapshot, &code, false, note));
        }
    }
    if let Some(value) = message {
        if let Err(error) = normalize_amend_message(value) {
            let code = error.code.clone();
            let note = error.message.clone();
            return Ok(data.outcome(snapshot, &code, false, note));
        }
    }
    if merge {
        return Ok(data.outcome(
            snapshot,
            "amend_merge",
            false,
            "这是合并提交，不能用这个入口修订。仓库没有改动。".to_string(),
        ));
    }
    let (next, remotes) = amend_remote_names(backend, root, git, generation, internal_request_id())
        .await?;
    generation = next;
    if remotes.len() != 1 {
        return Ok(data.outcome(
            snapshot,
            "amend_unclear",
            false,
            "需要且仅能核对一个远程。没有唯一远程时，传播范围不明，未修订提交。".to_string(),
        ));
    }
    let remote = remotes[0].clone();
    ensure_no_index_lock(root)?;
    let _gate = backend.actions.enter(action_key("amend", &repo_key(root)))?;
    let mut guard = write_lock(backend, root, generation, internal_request_id()).await?;
    let assessed =
        assess_amend_in_guard(&mut guard, backend, git, root, &remote, expected_head).await;
    let generation = guard.finish();
    let refreshed = settle_read!(backend, root, generation, |current| read_status(
        backend,
        root,
        current,
        internal_request_id()
    )
    .await);
    match assessed {
        Ok((_ready, token, paths)) => {
            let snapshot = refreshed.map_err(|error| attach_generation(error, generation))?;
            data.staged_token = Some(token);
            data.staged_paths = paths;
            Ok(data.outcome(
                snapshot,
                "ok",
                true,
                amend_preview_note(&remote, include_staged),
            ))
        }
        Err(error) => {
            let error = attach_generation(error, generation);
            if !amend_preview_refusal(&error.code) {
                return Err(error);
            }
            let snapshot = match refreshed {
                Ok(snapshot) => snapshot,
                Err(read_error) => return Err(attach_generation(read_error, generation)),
            };
            let code = error.code.clone();
            let note = error.message;
            Ok(data.outcome(snapshot, &code, false, note))
        }
    }
}

struct Amended {
    oid: String,
    parent: Option<String>,
    summary: String,
    message: String,
    files: Vec<CommitFileChange>,
    staged_token: Option<String>,
}

#[allow(clippy::too_many_arguments)]
async fn amend_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    expected_head: &str,
    message: Option<&str>,
    include_staged: bool,
    staged_token: &str,
) -> Result<Amended, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation == "unmerged" {
        return Err(AppError::new(
            "amend_unmerged",
            "还有未解决的冲突，不能修订最近提交。原 HEAD 和暂存区都没有改动。",
        ));
    }
    if operation != "none" {
        return Err(AppError::new(
            "amend_in_progress",
            "已有进行中的操作，不能修订最近提交。原 HEAD 和暂存区都没有改动。",
        ));
    }
    if snapshot.branch.unborn {
        return Err(AppError::new(
            "amend_no_commit",
            "当前分支还没有提交，没有可以修订的最近提交。仓库没有改动。",
        ));
    }
    if snapshot.branch.detached || snapshot.branch.name.is_none() {
        return Err(AppError::new(
            "amend_detached",
            "当前不在本地分支上，不能修订最近提交。原 HEAD 和暂存区都没有改动。",
        ));
    }
    let Some(record) = amend_head_record_in_guard(guard, git, root).await? else {
        return Err(AppError::new(
            "amend_no_commit",
            "当前分支还没有提交，没有可以修订的最近提交。仓库没有改动。",
        ));
    };
    if record.oid != expected_head {
        return Err(AppError::new(
            "amend_head_changed",
            "当前提交与确认修订时看到的不一致，未写入。请重新预览后再确认。",
        ));
    }
    if record.parents.len() > 1 {
        return Err(AppError::new(
            "amend_merge",
            "这是合并提交，不能用这个入口修订。原 HEAD 和暂存区都没有改动。",
        ));
    }
    let original = amend_message_in_guard(guard, git, root).await?;
    let requested = match message {
        Some(value) => normalize_amend_message(value)?,
        None => normalize_amend_message(&original)?,
    };
    let staged = staged_paths(&snapshot);
    if requested == original.trim() && (!include_staged || staged.is_empty()) {
        return Err(AppError::new(
            "amend_no_change",
            "说明没有变化，也没有选择纳入非空的暂存改动，未修订。原 HEAD 和暂存区都没有改动。",
        ));
    }
    let current_token = staged_token_in_guard(guard, git, root).await?;
    if current_token != staged_token {
        return Err(AppError::new(
            "amend_stale_index",
            "暂存区在预览后已经变化，未修订提交。请重新预览后再确认；已暂存内容仍然保留。",
        ));
    }
    let files = head_files_in_guard(guard, git, root, &record.oid, record.parents.first().map(String::as_str)).await?;
    let remotes = amend_remote_names_in_guard(guard, git, root).await?;
    if remotes.len() != 1 {
        return Err(AppError::new(
            "amend_unclear",
            "需要且仅能核对一个远程。没有唯一远程时，传播范围不明，未修订提交。",
        ));
    }
    assess_amend_ready(guard, git, root, &remotes[0], expected_head).await?;
    // fetch 可能持续一段时间：外部 git add/merge/checkout 若在这段时间改变工作区，
    // 必须在真正写入前重新核对，不能只依赖 fetch 前的暂存令牌与操作状态。
    recheck_amend_after_fetch(guard, backend, git, root, staged_token).await?;
    let mut message = requested.clone().into_bytes();
    if !message.ends_with(b"\n") {
        message.push(b'\n');
    }
    let output = run_spec_with_input(
        guard,
        commit_amend_command(git, root, !include_staged),
        Some(message),
        true,
        false,
    )
    .await?;
    if output.exit_code != 0 {
        return Err(classify_amend(root, &output));
    }
    let oid = head_in_guard(guard, git, root).await?;
    if !is_oid(&oid) || oid == expected_head {
        return Err(AppError::new(
            "amend_unverified",
            "修订命令已返回，但无法确认新的 HEAD。请刷新后查看历史，不要重复修订。",
        ));
    }
    let staged_token = staged_token_in_guard(guard, git, root).await.ok();
    Ok(Amended {
        oid,
        parent: record.parents.first().cloned(),
        summary: requested.lines().next().unwrap_or("").to_string(),
        message: requested,
        files,
        staged_token,
    })
}

async fn assess_amend_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    remote: &str,
    expected_head: &str,
) -> Result<(HeadRecord, String, Vec<String>), AppError> {
    let ready = assess_amend_ready(guard, git, root, remote, expected_head).await?;
    let token = staged_token_in_guard(guard, git, root).await?;
    let status = status_in_guard(guard, backend, git, root).await?;
    Ok((ready, token, staged_paths(&status)))
}

async fn assess_amend_ready(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    remote: &str,
    expected_head: &str,
) -> Result<HeadRecord, AppError> {
    if !remote_ref_name_ok(remote) {
        return Err(AppError::new(
            "amend_unclear",
            "远程名称无法安全核对，未修订提交。",
        ));
    }
    let fetched = run_spec(guard, fetch_one_command(git, root, remote), true, false).await?;
    if fetched.exit_code != 0 {
        return Err(git_failure(
            "amend_offline",
            &fetched,
            "无法检查远程分支和 tag，不能确认这次提交是否已经传播。未修订提交。",
        ));
    }
    let Some(reread) = amend_head_record_in_guard(guard, git, root).await? else {
        return Err(AppError::new(
            "amend_head_changed",
            "当前提交已经变化，未修订。请重新预览后再确认。",
        ));
    };
    if reread.oid != expected_head {
        return Err(AppError::new(
            "amend_head_changed",
            "写入前核对时 HEAD 已变化，未修订提交。请重新预览后再确认。",
        ));
    }
    if reread.parents.len() > 1 {
        return Err(AppError::new(
            "amend_merge",
            "这是合并提交，不能用这个入口修订。原 HEAD 和暂存区都没有改动。",
        ));
    }
    verify_not_published(guard, git, root, remote, &reread.oid, &AMEND_PROPAGATION).await?;
    Ok(reread)
}

/// fetch 结束后再核对一次操作、分支与暂存令牌，覆盖远程核验期间的并发变化。
async fn recheck_amend_after_fetch(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    staged_token: &str,
) -> Result<(), AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    if snapshot.branch.unborn {
        return Err(AppError::new(
            "amend_no_commit",
            "当前分支还没有提交，没有可以修订的最近提交。仓库没有改动。",
        ));
    }
    if snapshot.branch.detached || snapshot.branch.name.is_none() {
        return Err(AppError::new(
            "amend_detached",
            "当前不在本地分支上，不能修订最近提交。仓库没有改动。",
        ));
    }
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation == "unmerged" {
        return Err(AppError::new(
            "amend_unmerged",
            "还有未解决的冲突，不能修订最近提交。仓库没有改动。",
        ));
    }
    if operation != "none" {
        return Err(AppError::new(
            "amend_in_progress",
            "已有进行中的操作，不能修订最近提交。仓库没有改动。",
        ));
    }
    let current_token = staged_token_in_guard(guard, git, root).await?;
    if current_token != staged_token {
        return Err(AppError::new(
            "amend_stale_index",
            "暂存区在远程核验期间已经变化，未修订提交。请重新预览后再确认；已暂存内容仍然保留。",
        ));
    }
    Ok(())
}

fn amend_preview_refusal(code: &str) -> bool {
    matches!(
        code,
        "amend_pushed"
            | "amend_unclear"
            | "amend_offline"
            | "amend_head_changed"
            | "amend_stale_index"
            | "amend_token_unreadable"
            | "amend_in_progress"
            | "amend_unmerged"
            | "amend_merge"
            | "amend_detached"
            | "amend_no_commit"
    )
}

fn amend_preview_note(remote: &str, include_staged: bool) -> String {
    let effect = if include_staged {
        "确认后会把当前暂存改动纳入新提交；未暂存和未跟踪内容不会加入。"
    } else {
        "确认后只更新说明，原提交树和当前暂存区保持不变。"
    };
    format!(
        "已核对唯一远程 {remote} 的分支、tag 和本地推送记录，没有发现这个提交。确认时会再次核对；离线、已发布、记录无法解析或暂存区变化都会停止。{effect}不会推送。"
    )
}

fn amend_success_note(include_staged: bool) -> String {
    if include_staged {
        "已用新的修订提交替换最近提交，当前暂存改动已纳入；未暂存和未跟踪文件没有加入。没有推送。".to_string()
    } else {
        "已用新的修订提交替换最近提交，只更新了说明；原提交树和当前暂存区保持不变。没有推送。".to_string()
    }
}

fn normalize_amend_message(message: &str) -> Result<String, AppError> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(
            "empty_message",
            "请先填写修订后的提交说明。原 HEAD、修订草稿和暂存区都未改动。",
        ));
    }
    if trimmed.chars().count() > MAX_DRAFT_CHARS {
        return Err(AppError::new(
            "message_too_large",
            "修订说明超过 64 KiB 草稿上限，未修订提交。修订草稿和暂存区都还保留。",
        ));
    }
    if trimmed.contains('\0') {
        return Err(AppError::new(
            "invalid_message",
            "修订说明包含无法保存的字符，未修订提交。修订草稿和暂存区都还保留。",
        ));
    }
    if contains_secret(trimmed) {
        return Err(AppError::new(
            "draft_secret",
            "修订说明包含疑似凭据或私钥，未修订提交。修订草稿和暂存区都还保留。",
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_staged_token(token: Option<&str>) -> Result<String, AppError> {
    let Some(token) = token else {
        return Err(AppError::new(
            "amend_stale_index",
            "确认缺少暂存区快照令牌，未修订提交。请重新预览后再确认。",
        ));
    };
    let token = token.trim().to_ascii_lowercase();
    if token.len() != 64 || !token.chars().all(|character| character.is_ascii_hexdigit()) {
        return Err(AppError::new(
            "amend_stale_index",
            "暂存区快照令牌无效，未修订提交。请重新预览后再确认。",
        ));
    }
    Ok(token)
}

fn decode_amend_message(bytes: &[u8]) -> Result<String, AppError> {
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "amend_message_unreadable",
            "原提交说明包含无法安全显示的内容，不能修订。原 HEAD 和暂存区都没有改动。",
        )
    })?;
    if text.chars().count() > MAX_DRAFT_CHARS {
        return Err(AppError::new(
            "amend_message_too_large",
            "原提交说明超过 64 KiB 草稿上限，不能修订。原 HEAD 和暂存区都没有改动。",
        ));
    }
    Ok(text.trim_end_matches(['\r', '\n']).to_string())
}

fn parse_amend_head_record(bytes: &[u8]) -> Result<Option<HeadRecord>, AppError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let text = String::from_utf8(bytes.to_vec())
        .map_err(|_| AppError::new("history_parse", "当前提交标识无法核对，未修订。"))?;
    let line = text.lines().next().unwrap_or("").trim();
    if line.is_empty() {
        return Ok(None);
    }
    let mut parts = line.splitn(2, '\u{1f}');
    let oid = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let parents = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    if !is_oid(&oid) {
        return Err(AppError::new(
            "history_parse",
            "当前提交标识无法核对，未修订。",
        ));
    }
    let parents = if parents.is_empty() {
        Vec::new()
    } else {
        parents
            .split_whitespace()
            .map(|item| item.to_ascii_lowercase())
            .collect()
    };
    if parents.iter().any(|item| !is_oid(item)) {
        return Err(AppError::new(
            "history_parse",
            "父提交标识无法核对，未修订。",
        ));
    }
    Ok(Some(HeadRecord {
        oid,
        parents,
        summary: String::new(),
    }))
}

async fn amend_head_record(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, Option<HeadRecord>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        amend_head_record_command(git, root),
    )
    .await?;
    if output.exit_code != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        if stderr.contains("does not have any commits") {
            return Ok((generation, None));
        }
        return Err(git_failure(
            "history_failed",
            &output,
            "无法读取当前提交，未修订。",
        )
        .with_generation(generation));
    }
    Ok((generation, parse_amend_head_record(&output.stdout)?))
}

async fn amend_head_record_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Option<HeadRecord>, AppError> {
    let output = run_spec(guard, amend_head_record_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        if stderr.contains("does not have any commits") {
            return Ok(None);
        }
        return Err(git_failure(
            "history_failed",
            &output,
            "无法读取当前提交，未修订。",
        ));
    }
    parse_amend_head_record(&output.stdout)
}

async fn read_amend_message(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, Result<String, AppError>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        head_message_command(git, root),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "amend_message_unreadable",
            &output,
            "无法读取原提交说明，未修订。原 HEAD 和暂存区都没有改动。",
        )
        .with_generation(generation));
    }
    if output.stdout_truncated {
        return Ok((
            generation,
            Err(AppError::new(
                "amend_message_too_large",
                "原提交说明超过可读取上限，不能修订。原 HEAD 和暂存区都没有改动。",
            )),
        ));
    }
    Ok((generation, decode_amend_message(&output.stdout)))
}

async fn amend_message_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<String, AppError> {
    let output = run_spec(guard, head_message_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "amend_message_unreadable",
            &output,
            "无法读取原提交说明，未修订。原 HEAD 和暂存区都没有改动。",
        ));
    }
    if output.stdout_truncated {
        return Err(AppError::new(
            "amend_message_too_large",
            "原提交说明超过可读取上限，不能修订。原 HEAD 和暂存区都没有改动。",
        ));
    }
    decode_amend_message(&output.stdout)
}

async fn head_files(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: &str,
    parent: Option<&str>,
    generation: u64,
) -> Result<(u64, Vec<CommitFileChange>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        diff_tree_command(git, root, parent, oid),
    )
    .await?;
    if output.exit_code != 0 || output.stdout_truncated {
        return Err(git_failure(
            "amend_files_failed",
            &output,
            "无法完整读取原提交文件，未修订。原 HEAD 和暂存区都没有改动。",
        )
        .with_generation(generation));
    }
    let files = parse_name_status(&output.stdout).map_err(|error| attach_generation(error, generation))?;
    Ok((generation, files))
}

async fn head_files_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    oid: &str,
    parent: Option<&str>,
) -> Result<Vec<CommitFileChange>, AppError> {
    let output = run_spec(
        guard,
        diff_tree_command(git, root, parent, oid),
        false,
        false,
    )
    .await?;
    if output.exit_code != 0 || output.stdout_truncated {
        return Err(git_failure(
            "amend_files_failed",
            &output,
            "无法完整读取原提交文件，未修订。原 HEAD 和暂存区都没有改动。",
        ));
    }
    parse_name_status(&output.stdout)
}

async fn staged_token_for_amend(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, Result<String, AppError>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        cached_raw_diff_command(git, root),
    )
    .await?;
    if output.exit_code != 0 || output.stdout_truncated {
        return Ok((
            generation,
            Err(AppError::new(
                "amend_token_unreadable",
                "无法完整读取暂存区，不能确认修订范围。原 HEAD 和暂存区都没有改动。",
            )),
        ));
    }
    Ok((generation, Ok(sha256_hex(&output.stdout))))
}

async fn staged_token_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<String, AppError> {
    let output = run_spec(guard, cached_raw_diff_command(git, root), false, false).await?;
    if output.exit_code != 0 || output.stdout_truncated {
        return Err(AppError::new(
            "amend_token_unreadable",
            "无法完整读取暂存区，不能确认修订范围。原 HEAD 和暂存区都没有改动。",
        ));
    }
    Ok(sha256_hex(&output.stdout))
}

async fn amend_remote_names(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, Vec<String>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        remote_names_command(git, root),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "amend_unclear",
            &output,
            "无法读取远程列表，未修订提交。",
        )
        .with_generation(generation));
    }
    Ok((
        generation,
        parse_remote_names(&output.stdout, "amend_unclear", "修订提交")?,
    ))
}

async fn amend_remote_names_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Vec<String>, AppError> {
    let output = run_spec(guard, remote_names_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "amend_unclear",
            &output,
            "无法读取远程列表，未修订提交。",
        ));
    }
    parse_remote_names(&output.stdout, "amend_unclear", "修订提交")
}

fn staged_paths(snapshot: &StatusSnapshot) -> Vec<String> {
    let mut paths: Vec<String> = snapshot
        .files
        .iter()
        .filter(|file| !file.untracked && file.staged != ChangeKind::None)
        .map(|file| file.path.clone())
        .collect();
    paths.sort();
    paths.dedup();
    paths
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn discard_plan(
    snapshot: &StatusSnapshot,
    paths: &[String],
) -> Result<Vec<DiscardFilePlan>, AppError> {
    if paths.is_empty() {
        return Err(AppError::new(
            "discard_empty",
            "没有选择文件，未放弃任何改动。",
        ));
    }
    if paths.len() > MAX_LISTED_PATHS {
        return Err(AppError::new(
            "discard_too_many",
            "一次放弃的文件过多。请缩小范围，未写入。",
        ));
    }
    let mut selected = Vec::new();
    for path in paths {
        let relative = safe_relative(path)?;
        let key = relative.to_string_lossy();
        let Some(file) = snapshot.files.iter().find(|file| file.path == key) else {
            return Err(AppError::new(
                "discard_unknown",
                format!("未在当前改动中找到 {path}，没有放弃任何文件。"),
            ));
        };
        if file.unmerged {
            return Err(AppError::new(
                "discard_unmerged",
                "冲突文件不能用放弃改动处理。请在合并里解决，或中止合并。未写入。",
            ));
        }
        selected.push(discard_file(file));
    }
    Ok(selected)
}

fn discard_file(file: &FileChange) -> DiscardFilePlan {
    let original_path = rename_original(file);
    let (impact, recovery) = if file.untracked {
        (
            "这是未跟踪文件。确认后会删除该文件。".to_string(),
            "删除后不能通过 Git 恢复；放弃前会先备份，可在「最近放弃」中恢复（保留 7 天，最多保留最近 50 次）。".to_string(),
        )
    } else if let Some(original) = &original_path {
        (
            format!(
                "这是重命名：{original} → {}。确认后原路径和新路径都会回到当前提交。",
                file.path
            ),
            "放弃后 Git 不保留这份未提交内容；放弃前会先备份，可在「最近放弃」中恢复（保留 7 天，最多保留最近 50 次）。".to_string(),
        )
    } else {
        let staged = file.staged != ChangeKind::None;
        let unstaged = file.unstaged != ChangeKind::None;
        let impact = match (staged, unstaged) {
            (true, true) => "暂存区和未暂存的修改都会回到当前提交。",
            (true, false) => "已暂存的修改会从暂存区和工作区移除，回到当前提交。",
            (false, true) => "未暂存的修改会回到当前提交。",
            (false, false) => "这个文件没有可放弃的本地修改。",
        };
        (
            impact.to_string(),
            "放弃后 Git 不保留这份未提交内容；放弃前会先备份，可在「最近放弃」中恢复（保留 7 天，最多保留最近 50 次）。".to_string(),
        )
    };
    DiscardFilePlan {
        path: file.path.clone(),
        original_path,
        staged: file.staged,
        unstaged: file.unstaged,
        untracked: file.untracked,
        impact,
        recovery,
    }
}

fn rename_original(file: &FileChange) -> Option<String> {
    if file.staged == ChangeKind::Renamed || file.unstaged == ChangeKind::Renamed {
        file.original_path.clone()
    } else {
        None
    }
}

fn discard_boundary() -> String {
    "确认只影响所选文件。取消不写入，未选择的文件保持原内容。已放弃的内容不能用撤销提交找回。"
        .to_string()
}

async fn discard_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    paths: &[String],
) -> Result<(Vec<DiscardFilePlan>, Option<String>, Vec<String>), AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation == "merge"
        || operation == "rebase"
        || operation == "cherry-pick"
        || operation == "revert"
        || operation == "bisect"
        || operation == "squash"
    {
        return Err(AppError::new(
            "discard_busy",
            "有进行中的合并、变基或二分排查等操作时，不能放弃文件。未写入。",
        ));
    }
    let plan = discard_plan(&snapshot, paths)?;
    let (tracked, untracked) = restore_targets(&snapshot, &plan)?;
    // R17：同一写锁内、任何改写之前备份；备份失败则不放弃。
    let pending =
        crate::git::discard_backup::begin_in_guard(guard, git, root, &backup_targets(&plan)).await?;
    let skipped = pending.skipped().to_vec();
    let outcome = discard_writes_in_guard(guard, git, root, &tracked, &untracked).await;
    // 无论成功与否都记下放弃后的状态：中途失败时已改写的路径仍可恢复。
    let backup_id = crate::git::discard_backup::finish_in_guard(guard, git, root, pending).await;
    outcome?;
    Ok((plan, backup_id, skipped))
}

async fn discard_writes_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    tracked: &[PathBuf],
    untracked: &[PathBuf],
) -> Result<(), AppError> {
    if !tracked.is_empty() {
        let output = run_spec(
            guard,
            restore_worktree_command(git, root, tracked),
            true,
            false,
        )
        .await?;
        if output.exit_code != 0 {
            return Err(git_failure("discard_failed", &output, "没有放弃所选文件。"));
        }
    }
    if !untracked.is_empty() {
        let output = run_spec(
            guard,
            clean_files_command(git, root, untracked),
            true,
            false,
        )
        .await?;
        if output.exit_code != 0 {
            return Err(git_failure(
                "discard_failed",
                &output,
                "已跟踪文件可能已经恢复，未跟踪文件没有全部删除。请刷新后确认范围。",
            ));
        }
    }
    if !tracked.is_empty() {
        ensure_matches_head(guard, git, root, tracked).await?;
    }
    Ok(())
}

fn restore_targets(
    snapshot: &StatusSnapshot,
    plan: &[DiscardFilePlan],
) -> Result<(Vec<PathBuf>, Vec<PathBuf>), AppError> {
    let mut tracked = Vec::new();
    let mut untracked = Vec::new();
    for item in plan {
        let Some(file) = snapshot.files.iter().find(|file| file.path == item.path) else {
            return Err(AppError::new(
                "discard_unknown",
                "所选文件在写入前已变化，未放弃。",
            ));
        };
        if file.untracked {
            untracked.push(safe_relative(&file.path)?);
            continue;
        }
        push_unique_path(&mut tracked, safe_relative(&file.path)?);
        if let Some(original) = rename_original(file) {
            push_unique_path(&mut tracked, safe_relative(&original)?);
        }
    }
    Ok((tracked, untracked))
}

fn push_unique_path(paths: &mut Vec<PathBuf>, path: PathBuf) {
    if !paths.iter().any(|existing| existing == &path) {
        paths.push(path);
    }
}

async fn ensure_matches_head(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    paths: &[PathBuf],
) -> Result<(), AppError> {
    for cached in [false, true] {
        let output = run_spec(
            guard,
            head_match_command(git, root, cached, paths),
            false,
            false,
        )
        .await?;
        if output.exit_code == 0 {
            continue;
        }
        if output.exit_code == 1 {
            return Err(AppError::new(
                "discard_unverified",
                "放弃后所选路径没有全部回到当前提交。重命名需要原路径和新路径都一致。请刷新后查看，不要假设已经恢复。",
            ));
        }
        return Err(git_failure(
            "discard_unverified",
            &output,
            "放弃后无法核对路径是否回到当前提交。请刷新后查看，不要假设已经恢复。",
        ));
    }
    Ok(())
}

fn listed_path_counts(snapshot: &StatusSnapshot) -> (Vec<String>, usize) {
    let total = snapshot.files.len();
    let paths = snapshot
        .files
        .iter()
        .take(MAX_LISTED_PATHS)
        .map(|file| file.path.clone())
        .collect();
    (paths, total)
}

fn target_name(snapshot: &StatusSnapshot) -> String {
    if snapshot.branch.detached {
        "游离 HEAD".to_string()
    } else {
        snapshot
            .branch
            .name
            .clone()
            .unwrap_or_else(|| "当前分支".to_string())
    }
}

fn parse_merge_source(message: &str) -> Option<String> {
    let line = message.lines().next()?.trim();
    let start = line.find('\'')?;
    let end = line[start + 1..].find('\'')?;
    let name = &line[start + 1..start + 1 + end];
    validate_branch_name(name).ok()
}

fn normalize_message(message: &str) -> Result<String, AppError> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(
            "empty_message",
            "请先填写合并说明。冲突处理结果未改动。",
        ));
    }
    if trimmed.chars().count() > MAX_DRAFT_CHARS {
        return Err(AppError::new(
            "message_too_large",
            "合并说明过长，未创建提交。已标记的结果都还保留。",
        ));
    }
    if contains_secret(trimmed) {
        return Err(AppError::new(
            "draft_secret",
            "合并说明包含疑似凭据或私钥，未创建提交。已标记的结果都还保留。",
        ));
    }
    Ok(trimmed.to_string())
}

fn classify_commit(output: &ProcessOutput) -> AppError {
    let detail = redact_error_text(command_text(output).trim());
    let lower = detail.to_ascii_lowercase();
    if lower.contains("author identity unknown")
        || lower.contains("committer identity unknown")
        || lower.contains("empty ident")
        || detail.contains("作者身份未知")
    {
        return AppError::new(
            "identity_missing",
            format!("缺少提交身份，合并没有完成。说明和已标记的结果都还保留。{detail}"),
        );
    }
    if crate::git::changes::is_signing_failure(&detail) {
        return crate::git::changes::signing_error(&detail, "合并没有完成。说明和已标记的结果都还保留。");
    }
    if lower.contains("hook") {
        return AppError::new(
            "hook_rejected",
            format!("提交钩子拒绝了合并完成。说明和已标记的结果都还保留。{detail}"),
        );
    }
    AppError::new(
        "commit_failed",
        format!("合并没有完成。说明和已标记的结果都还保留。{detail}"),
    )
}

fn validate_branch_name(name: &str) -> Result<String, AppError> {
    let name = name.trim();
    if name.is_empty()
        || name.starts_with('-')
        || name
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
        || name.contains(['~', '^', ':', '?', '*', '[', '\\'])
        || name.contains("..")
        || name.contains("@{")
        || name.ends_with('.')
        || name.ends_with(".lock")
        || name == "HEAD"
    {
        return Err(AppError::new(
            "branch_invalid",
            "分支名称无效，未开始合并。",
        ));
    }
    Ok(name.to_string())
}

fn validate_oid(oid: &str) -> Result<String, AppError> {
    let oid = oid.trim().to_ascii_lowercase();
    if (oid.len() == 40 || oid.len() == 64)
        && oid.chars().all(|character| character.is_ascii_hexdigit())
    {
        Ok(oid)
    } else {
        Err(AppError::new(
            "invalid_revision",
            "提交标识无效，未撤销提交。",
        ))
    }
}

fn remote_contains(bytes: &[u8]) -> Result<bool, ()> {
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| ())?;
    Ok(text.lines().any(|line| {
        let line = line.trim();
        !line.is_empty() && !line.starts_with('(')
    }))
}

fn remote_ref_name_ok(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
        })
        && !name.ends_with('.')
        && !name.contains("..")
}

fn remote_tag_contains(bytes: &[u8], oid: &str) -> Result<bool, ()> {
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| ())?;
    let mut found = false;
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let Some((left, right)) = line.split_once('\t') else {
            return Err(());
        };
        let left = left.trim().to_ascii_lowercase();
        if !is_oid(&left) || !right.starts_with("refs/tags/") {
            return Err(());
        }
        if left == oid {
            found = true;
        }
    }
    Ok(found)
}

fn parse_remote_refs(bytes: &[u8], remote: &str) -> Result<Vec<String>, ()> {
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| ())?;
    let prefix = format!("refs/remotes/{remote}/");
    let mut refs = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with(&prefix)
            || line
                .chars()
                .any(|character| character.is_whitespace() || character == '\\')
            || line.contains("..")
        {
            return Err(());
        }
        refs.push(line.to_string());
    }
    Ok(refs)
}

pub(crate) fn parse_push_reflog(bytes: &[u8], oid: &str) -> Result<bool, ()> {
    if bytes.is_empty() {
        return Ok(false);
    }
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| ())?;
    let mut found = false;
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let Some((raw_oid, subject)) = line.split_once('\u{1f}') else {
            return Err(());
        };
        let raw_oid = raw_oid.trim().to_ascii_lowercase();
        if !is_oid(&raw_oid) {
            return Err(());
        }
        if raw_oid == oid && subject.contains("update by push") {
            found = true;
        }
    }
    Ok(found)
}

fn parse_stages(bytes: &[u8]) -> Result<BTreeMap<String, Stages>, AppError> {
    let mut stages = BTreeMap::new();
    for part in bytes.split(|byte| *byte == 0) {
        if part.is_empty() {
            continue;
        }
        let text = std::str::from_utf8(part).map_err(|_| {
            AppError::new("status_encoding", "冲突路径无法安全显示，未据此修改仓库。")
        })?;
        let Some((meta, path)) = text.split_once('\t') else {
            return Err(AppError::new(
                "status_parse",
                "冲突索引不完整，未据此修改仓库。",
            ));
        };
        let mut fields = meta.split_whitespace();
        let raw_mode = fields.next();
        let oid = fields.next().unwrap_or("");
        let stage = fields.next().unwrap_or("");
        if !is_oid(oid) {
            return Err(AppError::new(
                "status_parse",
                "冲突索引中的对象无效，未据此修改仓库。",
            ));
        }
        let entry = stages.entry(path.to_string()).or_insert_with(|| Stages {
            base: None,
            ours: None,
            theirs: None,
            ours_mode: "100644".to_string(),
            theirs_mode: "100644".to_string(),
        });
        let mode = raw_mode.unwrap_or("100644");
        match stage {
            "1" => entry.base = Some(oid.to_string()),
            "2" => {
                entry.ours = Some(oid.to_string());
                entry.ours_mode = mode.to_string();
            }
            "3" => {
                entry.theirs = Some(oid.to_string());
                entry.theirs_mode = mode.to_string();
            }
            _ => {
                return Err(AppError::new(
                    "status_parse",
                    "冲突阶段无法识别，未据此修改仓库。",
                ))
            }
        }
    }
    Ok(stages)
}

fn is_oid(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64)
        && value.chars().all(|character| character.is_ascii_hexdigit())
}

fn parse_head_record(bytes: &[u8], action: &str) -> Result<Option<HeadRecord>, AppError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "history_parse",
            format!("当前提交无法安全显示，未{action}。"),
        )
    })?;
    let line = text.lines().next().unwrap_or("").trim();
    if line.is_empty() {
        return Ok(None);
    }
    let mut parts = line.splitn(3, '\u{1f}');
    let oid = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let parents = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let summary = parts.next().unwrap_or("").trim().to_string();
    if !is_oid(&oid) {
        return Err(AppError::new(
            "history_parse",
            format!("当前提交标识无法核对，未{action}。"),
        ));
    }
    let parents = if parents.is_empty() {
        Vec::new()
    } else {
        parents
            .split_whitespace()
            .map(|item| item.to_ascii_lowercase())
            .collect()
    };
    if parents.iter().any(|item| !is_oid(item)) {
        return Err(AppError::new(
            "history_parse",
            format!("父提交标识无法核对，未{action}。"),
        ));
    }
    Ok(Some(HeadRecord {
        oid,
        parents,
        summary,
    }))
}

fn parse_remote_names(
    bytes: &[u8],
    code: &'static str,
    action: &str,
) -> Result<Vec<String>, AppError> {
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(code, format!("远程名称无法安全显示，未{action}。"))
    })?;
    let mut names = Vec::new();
    for line in text.lines() {
        let name = line.trim();
        if name.is_empty() {
            continue;
        }
        if name.starts_with('-')
            || name
                .chars()
                .any(|character| character.is_whitespace() || character.is_control())
        {
            return Err(AppError::new(
                code,
                format!("远程名称无法安全核对，未{action}。"),
            ));
        }
        names.push(name.to_string());
    }
    Ok(names)
}

fn parse_stash_oids(bytes: &[u8]) -> Result<Vec<String>, AppError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8(bytes.to_vec())
        .map_err(|_| AppError::new("stash_failed", "临时保存记录无法安全显示，未继续写入。"))?;
    let mut oids = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let oid = line
            .split('\u{1f}')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !is_oid(&oid) {
            return Err(AppError::new(
                "stash_failed",
                "临时保存标识无法核对，未继续写入。",
            ));
        }
        oids.push(oid);
    }
    Ok(oids)
}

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

pub(crate) fn ensure_no_index_lock(root: &Path) -> Result<(), AppError> {
    if root.join(".git").join("index.lock").exists() {
        return Err(AppError::new(
            "index_lock",
            "索引锁仍在，可能有另一个 Git 进程正在写入。未删除该锁，也没有继续。",
        ));
    }
    Ok(())
}

fn capture_limit(backend: &Backend) -> usize {
    backend.runner.output_limit.min(DIFF_PREVIEW_BYTES)
}

pub(crate) async fn write_lock<'a>(
    backend: &'a Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<WriteGuard<'a, RealRunner>, AppError> {
    backend
        .scheduler
        .lock_write(&repo_key(root), request_id, generation)
        .await
}

pub(crate) async fn run_spec(
    guard: &mut WriteGuard<'_, RealRunner>,
    command: (PathBuf, Vec<std::ffi::OsString>),
    writes: bool,
    truncate: bool,
) -> Result<ProcessOutput, AppError> {
    run_spec_with_input(guard, command, None, writes, truncate).await
}

async fn run_spec_with_input(
    guard: &mut WriteGuard<'_, RealRunner>,
    command: (PathBuf, Vec<std::ffi::OsString>),
    input: Option<Vec<u8>>,
    writes: bool,
    truncate: bool,
) -> Result<ProcessOutput, AppError> {
    let (program, args) = command;
    guard
        .run(CommandSpec {
            program,
            args,
            stdin: input,
            truncate_stdout: truncate,
            output_limit: None,
            writes,
        })
        .await
}

pub(crate) async fn run_read(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    command: (PathBuf, Vec<std::ffi::OsString>),
) -> Result<(ProcessOutput, u64), AppError> {
    let (program, args) = command;
    let scheduled = run_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        request_id,
        program,
        args,
        Some(generation),
    )
    .await?;
    Ok((scheduled.output, scheduled.generation))
}

pub(crate) async fn read_status(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let git = require_git(backend).await?;
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        status_command(&git.path, root),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(
            git_failure("status_failed", &output, "无法读取仓库状态。").with_generation(generation)
        );
    }
    status_from_output(
        backend,
        root,
        &crate::git::schedule::ScheduledOutput { output, generation },
    )
    .await
}

pub(crate) async fn status_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
) -> Result<StatusSnapshot, AppError> {
    let output = run_spec(guard, status_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure("status_failed", &output, "无法读取仓库状态。"));
    }
    let mut snapshot = parse_status(&output.stdout)?;
    snapshot.generation = backend.scheduler.current_generation(&repo_key(root));
    crate::git::ops::decorate_guard_status(guard, git, root, &mut snapshot).await;
    Ok(snapshot)
}

async fn operation_kind(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<String, AppError> {
    let snapshot = read_status(backend, root, generation, request_id).await?;
    operation_from_snapshot(backend, root, git, &snapshot, internal_request_id()).await
}

pub(crate) async fn operation_from_snapshot(
    backend: &Backend,
    root: &Path,
    git: &Path,
    snapshot: &StatusSnapshot,
    request_id: u64,
) -> Result<String, AppError> {
    let mut names: Vec<_> = sequencer_markers().iter().map(|(name, _)| *name).collect();
    names.push(SEQUENCER_TODO);
    names.push(SQUASH_MSG);
    let (output, _) = run_read(
        backend,
        root,
        snapshot.generation,
        request_id,
        git_paths_command(git, root, &names),
    )
    .await?;
    operation_from_paths(root, snapshot, &output)
}

pub(crate) async fn operation_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    snapshot: &StatusSnapshot,
) -> Result<String, AppError> {
    let mut names: Vec<_> = sequencer_markers().iter().map(|(name, _)| *name).collect();
    names.push(SEQUENCER_TODO);
    names.push(SQUASH_MSG);
    let output = run_spec(guard, git_paths_command(git, root, &names), false, false).await?;
    operation_from_paths(root, snapshot, &output)
}

fn operation_from_paths(
    root: &Path,
    snapshot: &StatusSnapshot,
    output: &ProcessOutput,
) -> Result<String, AppError> {
    if output.exit_code != 0 {
        return Err(git_failure(
            "operation_failed",
            output,
            "无法读取仓库操作状态。",
        ));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let paths: Vec<_> = text.lines().collect();
    let markers = sequencer_markers();
    if paths.len() != markers.len() + 2 {
        return Err(AppError::new(
            "operation_failed",
            "仓库操作状态路径不完整，未修改仓库。",
        ));
    }
    for (path, (_, kind)) in paths.iter().zip(markers) {
        if git_path_exists(root, path.as_bytes()) {
            return Ok(kind.to_string());
        }
    }
    // 没有 REVERT_HEAD/CHERRY_PICK_HEAD 时，sequencer/todo 仍可能停在某个目标上。
    // 按未完成指令的类型继续把它当作进行中的操作，避免把它误判为空闲后破坏仓库。
    if let Some(todo) = paths.get(markers.len()) {
        if let Some(kind) = sequencer_todo_kind(root, todo.as_bytes())? {
            return Ok(kind);
        }
    }
    if snapshot.files.iter().any(|file| file.unmerged) {
        if paths
            .get(markers.len() + 1)
            .is_some_and(|squash| git_path_exists(root, squash.as_bytes()))
        {
            return Ok("squash".to_string());
        }
        return Ok("unmerged".to_string());
    }
    Ok("none".to_string())
}

const SQUASH_MSG: &str = "SQUASH_MSG";

fn sequencer_markers() -> [(&'static str, &'static str); 6] {
    [
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
        ("BISECT_START", "bisect"),
        ("MERGE_HEAD", "merge"),
    ]
}

fn git_path_exists(root: &Path, stdout: &[u8]) -> bool {
    resolved_git_path(root, stdout).is_some_and(|path| path.exists())
}

fn resolved_git_path(root: &Path, stdout: &[u8]) -> Option<PathBuf> {
    let text = String::from_utf8_lossy(stdout);
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let path = PathBuf::from(text);
    Some(if path.is_absolute() {
        path
    } else {
        root.join(path)
    })
}

fn sequencer_todo_has_instruction(contents: &str) -> bool {
    contents.lines().any(|line| {
        let line = line.trim();
        !line.is_empty() && !line.starts_with('#') && !line.starts_with("hint:")
    })
}

const SEQUENCER_TODO: &str = "sequencer/todo";

/// 从 sequencer/todo 的未完成指令推断操作类型。
/// 空 todo、只有注释/提示、混合或未知指令都返回 None，不把完成状态当成进行中。
fn sequencer_todo_operation(contents: &str) -> Option<String> {
    let mut found: Option<&str> = None;
    for line in contents.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("hint:") {
            continue;
        }
        let kind = match line.split_whitespace().next()? {
            "revert" => "revert",
            "pick" => "cherry-pick",
            _ => return None,
        };
        if found.is_some_and(|existing| existing != kind) {
            return None;
        }
        found = Some(kind);
    }
    found.map(str::to_string)
}

fn sequencer_todo_kind(root: &Path, path_stdout: &[u8]) -> Result<Option<String>, AppError> {
    let Some(path) = resolved_git_path(root, path_stdout) else {
        return Ok(None);
    };
    match std::fs::read_to_string(&path) {
        Ok(contents) => Ok(sequencer_todo_operation(&contents)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(AppError::new(
            "operation_failed",
            "无法读取拣选或还原序列状态，未修改仓库。",
        )),
    }
}

fn sequencer_head_marker(operation: &str) -> Option<&'static str> {
    match operation {
        "revert" => Some("REVERT_HEAD"),
        "cherry-pick" => Some("CHERRY_PICK_HEAD"),
        _ => None,
    }
}

/// 操作仍在当前目标上时 Git 会保留 REVERT_HEAD/CHERRY_PICK_HEAD；
/// 只有它还在，`--continue` 才能提交当前项并继续后续目标。
async fn head_marker_present(
    backend: &Backend,
    root: &Path,
    git: &Path,
    operation: &str,
    generation: u64,
) -> Result<bool, AppError> {
    match sequencer_head_marker(operation) {
        Some(name) => {
            path_present(
                backend,
                root,
                git,
                name,
                generation,
                internal_request_id(),
            )
            .await
        }
        None => Ok(true),
    }
}

async fn path_present(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<bool, AppError> {
    let (output, _) = run_read(
        backend,
        root,
        generation,
        request_id,
        git_path_command(git, root, name),
    )
    .await?;
    Ok(output.exit_code == 0 && git_path_exists(root, &output.stdout))
}

async fn sequencer_todo_pending(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    operation: &str,
) -> Result<bool, AppError> {
    let verb = operation_verb(operation);
    let note = format!("无法确认{verb}是否还有后续提交，未把它标成完成。");
    let output = run_spec(
        guard,
        git_path_command(git, root, SEQUENCER_TODO),
        false,
        false,
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure("operation_failed", &output, &note));
    }
    let Some(path) = resolved_git_path(root, &output.stdout) else {
        return Err(AppError::new("operation_failed", note));
    };
    let contents = match std::fs::read_to_string(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(AppError::new("operation_failed", note)),
    };
    Ok(sequencer_todo_has_instruction(&contents))
}

async fn path_exists_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    name: &str,
) -> Result<bool, AppError> {
    let output = run_spec(guard, git_path_command(git, root, name), false, false).await?;
    if output.exit_code != 0 {
        return Ok(false);
    }
    Ok(git_path_exists(root, &output.stdout))
}

async fn head_marker_present_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    operation: &str,
) -> Result<bool, AppError> {
    match sequencer_head_marker(operation) {
        Some(name) => path_exists_in_guard(guard, git, root, name).await,
        None => Ok(true),
    }
}

/// Git 在 sequencer/head 保存本次序列开始前的 HEAD；用它与当前 HEAD 计算已创建的提交数。
async fn sequencer_created_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Option<u32>, AppError> {
    let output = run_spec(
        guard,
        git_path_command(git, root, "sequencer/head"),
        false,
        false,
    )
    .await?;
    if output.exit_code != 0 {
        return Ok(None);
    }
    let Some(path) = resolved_git_path(root, &output.stdout) else {
        return Ok(None);
    };
    let Ok(contents) = std::fs::read_to_string(path) else {
        return Ok(None);
    };
    let start = contents.trim().to_ascii_lowercase();
    if !is_oid(&start) {
        return Ok(None);
    }
    let current = head_in_guard(guard, git, root).await?;
    if start == current {
        return Ok(Some(0));
    }
    let counted = run_spec(
        guard,
        commits_between_count_command(git, root, &start, &current),
        false,
        false,
    )
    .await?;
    if counted.exit_code != 0 {
        return Ok(None);
    }
    Ok(String::from_utf8_lossy(&counted.stdout)
        .trim()
        .parse::<u32>()
        .ok())
}

fn sequencer_progress(operation: &str, created: Option<u32>) -> String {
    let verb = operation_verb(operation);
    match created {
        Some(0) => format!("本次{verb}还没有创建提交。"),
        Some(count) => format!("本次{verb}已创建 {count} 个提交。"),
        None => format!("本次{verb}的部分进度可能已经写入。"),
    }
}

fn sequencer_paused_note(operation: &str) -> String {
    let verb = operation_verb(operation);
    format!(
        "{verb}序列停在后续目标，无法继续应用。可以中止回到本次{verb}开始前；已经创建的{verb}提交和冲突编辑会在中止时撤销。不能跳过。没有推送。"
    )
}

async fn ensure_ref(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<(), AppError> {
    let (output, _) = run_read(
        backend,
        root,
        generation,
        request_id,
        rev_parse_command(git, root, name),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(AppError::new(
            "branch_missing",
            "找不到来源分支，未开始合并。",
        ));
    }
    Ok(())
}

async fn ref_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    name: &str,
) -> Result<bool, AppError> {
    let output = run_spec(guard, rev_parse_command(git, root, name), false, false).await?;
    Ok(output.exit_code == 0)
}

async fn read_stages(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, BTreeMap<String, Stages>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        unmerged_index_command(git, root),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(
            git_failure("status_failed", &output, "无法读取冲突索引。").with_generation(generation)
        );
    }
    Ok((generation, parse_stages(&output.stdout)?))
}

async fn stages_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<BTreeMap<String, Stages>, AppError> {
    let output = run_spec(guard, unmerged_index_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure("status_failed", &output, "无法读取冲突索引。"));
    }
    parse_stages(&output.stdout)
}

#[allow(clippy::too_many_arguments)]
async fn read_side_blob(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: Option<&str>,
    mode: &str,
    generation: u64,
    request_id: u64,
    limit: usize,
) -> Result<(u64, SideBytes), AppError> {
    if oid.is_some() && mode == "160000" {
        return Ok((
            generation,
            SideBytes {
                present: true,
                truncated: false,
                bytes: vec![0],
            },
        ));
    }
    read_blob(backend, root, git, oid, generation, request_id, limit).await
}

async fn read_blob(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: Option<&str>,
    generation: u64,
    request_id: u64,
    limit: usize,
) -> Result<(u64, SideBytes), AppError> {
    let Some(oid) = oid else {
        return Ok((
            generation,
            SideBytes {
                present: false,
                truncated: false,
                bytes: Vec::new(),
            },
        ));
    };
    let (program, args) = cat_blob_command(git, root, oid);
    let scheduled = backend
        .scheduler
        .execute(crate::git::schedule::GitJob {
            repo_key: repo_key(root),
            kind: JobKind::Read,
            request_id,
            generation,
            program,
            args,
            stdin: None,
            truncate_stdout: true,
            output_limit: Some(limit),
            env: Vec::new(),
        })
        .await?;
    if scheduled.output.exit_code != 0 {
        return Err(
            git_failure("conflict_read", &scheduled.output, "无法读取冲突中的版本。")
                .with_generation(scheduled.generation),
        );
    }
    Ok((
        scheduled.generation,
        SideBytes {
            present: true,
            truncated: scheduled.output.stdout_truncated,
            bytes: scheduled.output.stdout,
        },
    ))
}

async fn blob_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    oid: Option<&str>,
    limit: usize,
) -> Result<SideBytes, AppError> {
    let Some(oid) = oid else {
        return Ok(SideBytes {
            present: false,
            truncated: false,
            bytes: Vec::new(),
        });
    };
    let (program, args) = cat_blob_command(git, root, oid);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: true,
            output_limit: Some(limit),
            writes: false,
        })
        .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "conflict_read",
            &output,
            "无法读取冲突中的版本。",
        ));
    }
    Ok(SideBytes {
        present: true,
        truncated: output.stdout_truncated,
        bytes: output.stdout,
    })
}

fn read_worktree_side(root: &Path, relative: &Path, limit: usize) -> Result<SideBytes, AppError> {
    let target = root.join(relative);
    let meta = match target.symlink_metadata() {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SideBytes {
                present: false,
                truncated: false,
                bytes: Vec::new(),
            });
        }
        Err(_) => {
            return Err(AppError::new(
                "conflict_read",
                "无法读取当前合并结果，未修改仓库。",
            ));
        }
    };
    if meta.file_type().is_symlink() || meta.is_dir() {
        return Ok(SideBytes {
            present: true,
            truncated: false,
            bytes: vec![0],
        });
    }
    let (bytes, truncated) = read_prefix(&target, limit)
        .map_err(|_| AppError::new("conflict_read", "无法读取当前合并结果，未修改仓库。"))?;
    Ok(SideBytes {
        present: true,
        truncated,
        bytes,
    })
}

fn read_prefix(path: &Path, limit: usize) -> std::io::Result<(Vec<u8>, bool)> {
    let mut file = File::open(path)?;
    let mut buf = vec![0_u8; limit + 1];
    let mut read = 0;
    while read <= limit {
        let size = file.read(&mut buf[read..])?;
        if size == 0 {
            break;
        }
        read += size;
    }
    let truncated = read > limit;
    buf.truncate(read.min(limit));
    Ok((buf, truncated))
}

async fn read_named_file(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<(u64, String), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        git_path_command(git, root, name),
    )
    .await?;
    if output.exit_code != 0 {
        return Ok((generation, String::new()));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let path = PathBuf::from(text.trim());
    let full = if path.is_absolute() {
        path
    } else {
        root.join(path)
    };
    if !full.is_file() {
        return Ok((generation, String::new()));
    }
    let (bytes, _) = read_prefix(&full, MERGE_MSG_LIMIT).unwrap_or((Vec::new(), false));
    Ok((generation, String::from_utf8_lossy(&bytes).into_owned()))
}

async fn read_head_record(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
    action: &str,
) -> Result<(u64, Option<HeadRecord>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        head_record_command(git, root),
    )
    .await?;
    if output.exit_code != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        if stderr.contains("does not have any commits") {
            return Ok((generation, None));
        }
        return Err(git_failure(
            "history_failed",
            &output,
            &format!("无法读取当前提交，未{action}。"),
        )
        .with_generation(generation));
    }
    Ok((generation, parse_head_record(&output.stdout, action)?))
}

async fn head_record_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    action: &str,
) -> Result<Option<HeadRecord>, AppError> {
    let output = run_spec(guard, head_record_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        if stderr.contains("does not have any commits") {
            return Ok(None);
        }
        return Err(git_failure(
            "history_failed",
            &output,
            &format!("无法读取当前提交，未{action}。"),
        ));
    }
    parse_head_record(&output.stdout, action)
}

async fn head_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<String, AppError> {
    let output = run_spec(guard, head_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure("history_failed", &output, "无法读取 HEAD。"));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_ascii_lowercase())
}

async fn index_dirty(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, bool), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        cached_diff_quiet_command(git, root),
    )
    .await?;
    match output.exit_code {
        0 => Ok((generation, false)),
        1 => Ok((generation, true)),
        _ => Err(
            git_failure("status_failed", &output, "无法核对暂存区，未撤销。")
                .with_generation(generation),
        ),
    }
}

async fn cached_dirty_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<bool, AppError> {
    let output = run_spec(guard, cached_diff_quiet_command(git, root), false, false).await?;
    match output.exit_code {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(git_failure(
            "status_failed",
            &output,
            "无法核对暂存区，未撤销。",
        )),
    }
}

async fn remote_names(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, Vec<String>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        remote_names_command(git, root),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(
            git_failure("undo_unclear", &output, "无法读取远程列表，未撤销提交。")
                .with_generation(generation),
        );
    }
    Ok((
        generation,
        parse_remote_names(&output.stdout, "undo_unclear", "撤销提交")?,
    ))
}

async fn remote_names_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Vec<String>, AppError> {
    let output = run_spec(guard, remote_names_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "undo_unclear",
            &output,
            "无法读取远程列表，未撤销提交。",
        ));
    }
    parse_remote_names(&output.stdout, "undo_unclear", "撤销提交")
}

async fn stash_oids(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, Vec<String>), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        request_id,
        stash_list_command(git, root),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(
            git_failure("stash_failed", &output, "无法读取临时保存，未中止合并。")
                .with_generation(generation),
        );
    }
    Ok((generation, parse_stash_oids(&output.stdout)?))
}

async fn stash_oids_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Vec<String>, AppError> {
    let output = run_spec(guard, stash_list_command(git, root), false, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "stash_failed",
            &output,
            "无法读取临时保存，未继续写入。",
        ));
    }
    parse_stash_oids(&output.stdout)
}

fn command_text(output: &ProcessOutput) -> String {
    format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    )
}

pub(crate) fn attach_generation(error: AppError, generation: u64) -> AppError {
    if error.generation.is_some() {
        error
    } else {
        error.with_generation(generation)
    }
}

const MAX_CHERRY_PICKS: usize = 100;

pub async fn cherry_pick_commits(
    backend: &Backend,
    path: &str,
    oids: &[String],
    generation: u64,
    request_id: u64,
) -> Result<CherryPickOutcome, AppError> {
    if oids.is_empty() {
        return Err(AppError::new("cherry_pick_empty", "没有选择提交，未拣选。"));
    }
    if oids.len() > MAX_CHERRY_PICKS {
        return Err(AppError::new(
            "cherry_pick_limit",
            "一次最多拣选 100 个提交，未执行。",
        ));
    }
    let mut seen = HashSet::new();
    let mut unique = Vec::new();
    for oid in oids {
        let oid = history_oid(oid)?;
        if seen.insert(oid.clone()) {
            unique.push(oid);
        }
    }
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    if snapshot.branch.detached || snapshot.branch.unborn || snapshot.branch.name.is_none() {
        return Err(AppError::new(
            "detached",
            "当前不在分支上，不能拣选到当前分支。仓库没有改动。",
        )
        .with_generation(snapshot.generation));
    }
    let operation = operation_from_snapshot(
        backend,
        &root,
        &git.path,
        &snapshot,
        internal_request_id(),
    )
    .await?;
    if operation != "none" {
        return Err(AppError::new(
            "unsupported_operation",
            "已有进行中的合并、变基、拣选或还原，未开始新的拣选。",
        )
        .with_generation(snapshot.generation));
    }
    let commits = load_commits_for_action(
        backend,
        &root,
        &git.path,
        &unique,
        snapshot.generation,
        "拣选",
    )
    .await?;
    if commits.iter().any(|commit| commit.parents.len() != 1) {
        return Err(AppError::new(
            "cherry_pick_merge",
            "合并提交或没有父提交的提交不能拣选，未执行。仓库没有改动。",
        )
        .with_generation(snapshot.generation));
    }
    let mut ordered = commits;
    ordered.sort_by(|left, right| {
        left.authored_at
            .cmp(&right.authored_at)
            .then_with(|| left.oid.cmp(&right.oid))
    });
    let mut skipped = Vec::new();
    let mut todo = Vec::new();
    let mut generation = snapshot.generation;
    for commit in &ordered {
        let (output, next) = run_read(
            backend,
            &root,
            generation,
            internal_request_id(),
            ancestor_command(&git.path, &root, &commit.oid, "HEAD"),
        )
        .await?;
        generation = next;
        if output.exit_code == 0 {
            skipped.push(commit.oid.clone());
        } else if output.exit_code == 1 {
            todo.push(commit.oid.clone());
        } else {
            return Err(git_failure(
                "cherry_pick_failed",
                &output,
                "无法确认提交是否已在当前分支中，未拣选。",
            )
            .with_generation(generation));
        }
    }
    if todo.is_empty() {
        return Ok(CherryPickOutcome {
            generation,
            created: 0,
            head_oid: None,
            conflicted: false,
            skipped: skipped.clone(),
            note: only_skipped_note(&skipped),
            snapshot,
        });
    }
    let _gate = backend
        .actions
        .enter(action_key("cherry-pick", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = cherry_pick_in_guard(&mut guard, backend, &git.path, &root, &todo, &skipped).await;
    let generation = guard.finish();
    let outcome = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id(),
    )
    .await)?;
    if outcome.created > 0 && snapshot.branch.head_oid != outcome.head_oid {
        return Err(AppError::new("cherry_pick_unverified", "拣选后的 HEAD 已变化，请刷新核对，未声明提交结果。").with_generation(snapshot.generation));
    }
    Ok(CherryPickOutcome {
        generation: snapshot.generation,
        created: outcome.created,
        head_oid: outcome.head_oid,
        conflicted: outcome.conflicted,
        skipped,
        note: outcome.note,
        snapshot,
    })
}

pub async fn checkout_commit(
    backend: &Backend,
    path: &str,
    oid: &str,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let oid = history_oid(oid)?;
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let operation = operation_from_snapshot(
        backend,
        &root,
        &git.path,
        &snapshot,
        internal_request_id(),
    )
    .await?;
    if operation != "none" {
        return Err(AppError::new(
            "unsupported_operation",
            "已有进行中的合并、变基、拣选或还原，未检出。当前分支没有移动。",
        )
        .with_generation(snapshot.generation));
    }
    let _gate = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, snapshot.generation, request_id).await?;
    let outcome = detach_in_guard(&mut guard, backend, &git.path, &root, &oid).await;
    let generation = guard.finish();
    outcome.map_err(|error| attach_generation(error, generation))?;
    settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id(),
    )
    .await)
}

async fn load_commits_for_action(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oids: &[String],
    generation: u64,
    action: &str,
) -> Result<Vec<HistoryCommit>, AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        history_details_command(git, root, oids),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "commit_missing",
            &output,
            &format!("找不到所选提交，未{action}。"),
        )
        .with_generation(generation));
    }
    let commits = parse_history_records(&output.stdout)
        .map_err(|error| attach_generation(error, generation))?;
    if oids.iter().any(|oid| commits.iter().all(|commit| commit.oid != *oid)) {
        return Err(
            AppError::new("commit_missing", format!("找不到所选提交，未{action}。"))
                .with_generation(generation),
        );
    }
    Ok(commits)
}

async fn load_commits_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    oids: &[String],
    action: &str,
) -> Result<Vec<HistoryCommit>, AppError> {
    let output = run_spec(guard, history_details_command(git, root, oids), false, false).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "commit_missing",
            &output,
            &format!("找不到所选提交，未{action}。"),
        ));
    }
    let commits = parse_history_records(&output.stdout)?;
    if oids.iter().any(|oid| commits.iter().all(|commit| commit.oid != *oid)) {
        return Err(AppError::new(
            "commit_missing",
            format!("找不到所选提交，未{action}。"),
        ));
    }
    Ok(commits)
}

struct PickedCommits {
    conflicted: bool,
    note: String,
    created: u32,
    head_oid: Option<String>,
}

async fn cherry_pick_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    todo: &[String],
    skipped: &[String],
) -> Result<PickedCommits, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    if snapshot.branch.detached || snapshot.branch.unborn || snapshot.branch.name.is_none() {
        return Err(AppError::new(
            "detached",
            "当前不在分支上，不能拣选到当前分支。仓库没有改动。",
        ));
    }
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation != "none" {
        return Err(AppError::new(
            "unsupported_operation",
            "已有进行中的合并、变基、拣选或还原，未开始新的拣选。",
        ));
    }
    let before = head_in_guard(guard, git, root).await?;
    let output = run_spec(
        guard,
        cherry_pick_range_command(git, root, todo),
        true,
        false,
    )
    .await?;
    let after = status_in_guard(guard, backend, git, root).await?;
    let after_op = operation_in_guard(guard, git, root, &after).await?;
    let created = created_action_commits_in_guard(guard, git, root, &before, "cherry_pick_unverified", "拣选").await?;
    if created as usize > todo.len() {
        return Err(AppError::new("cherry_pick_unverified", "拣选期间出现了计划之外的提交，请刷新核对。"));
    }
    let head_oid = if created > 0 { Some(head_in_guard(guard, git, root).await?) } else { None };
    if after_op == "cherry-pick" {
        return Ok(PickedCommits { conflicted: true, note: conflict_note(skipped), created, head_oid });
    }
    if output.exit_code != 0 {
        return Err(classified_git(
            "cherry_pick_failed",
            &output,
            "拣选没有完成。会覆盖未提交修改时不会开始，当前分支应保持原样。",
        ));
    }
    Ok(PickedCommits { conflicted: false, note: success_note(skipped), created, head_oid })
}

const MAX_REVERTS: usize = 100;

/// 预览并确认还原一组普通提交。`oids` 保持调用方（历史列表）的由新到旧顺序；
/// 确认后逐个生成逆向提交，不推送。遇冲突时结果如实给出已创建数量和是否暂停。
#[allow(clippy::too_many_arguments)]
pub async fn revert_commits(
    backend: &Backend,
    path: &str,
    oids: &[String],
    expected_head: &str,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<RevertOutcome, AppError> {
    if oids.is_empty() {
        return Err(AppError::new("revert_empty", "没有选择提交，未还原。"));
    }
    if oids.len() > MAX_REVERTS {
        return Err(AppError::new(
            "revert_limit",
            format!("一次最多还原 {MAX_REVERTS} 个提交，未执行。"),
        ));
    }
    let mut seen = HashSet::new();
    let mut ordered = Vec::new();
    for oid in oids {
        let oid = history_oid(oid)?;
        if seen.insert(oid.clone()) {
            ordered.push(oid);
        }
    }
    let expected_head = history_oid(expected_head)?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    if !confirm {
        return revert_preview(
            backend,
            &root,
            &git.path,
            &ordered,
            &expected_head,
            generation,
            request_id,
        )
        .await;
    }
    ensure_no_index_lock(&root)?;
    let _gate = backend
        .actions
        .enter(action_key("revert", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome =
        revert_in_guard(&mut guard, backend, &git.path, &root, &ordered, &expected_head).await;
    let generation = guard.finish();
    let outcome = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    Ok(RevertOutcome {
        generation: snapshot.generation,
        code: if outcome.conflicted {
            "revert_conflict".to_string()
        } else {
            "ok".to_string()
        },
        eligible: true,
        wrote: true,
        head_oid: snapshot.branch.head_oid.clone(),
        targets: outcome.targets,
        created: outcome.created,
        conflicted: outcome.conflicted,
        note: outcome.note,
        snapshot,
    })
}

#[allow(clippy::too_many_arguments)]
async fn revert_preview(
    backend: &Backend,
    root: &Path,
    git: &Path,
    ordered: &[String],
    expected_head: &str,
    generation: u64,
    request_id: u64,
) -> Result<RevertOutcome, AppError> {
    let snapshot = read_status(backend, root, generation, request_id).await?;
    let operation =
        operation_from_snapshot(backend, root, git, &snapshot, internal_request_id()).await?;
    let commits =
        load_commits_for_action(backend, root, git, ordered, snapshot.generation, "还原").await?;
    let mut plan = revert_plan(&snapshot, &operation, ordered, &commits, expected_head);
    if plan.eligible {
        if let Some(oid) =
            unreachable_target_in_read(backend, root, git, ordered, snapshot.generation).await?
        {
            plan.eligible = false;
            plan.code = "revert_unrelated".to_string();
            plan.note = format!(
                "提交 {} 不在当前分支的历史中，不能还原。仓库没有改动。",
                short_oid(&oid)
            );
        }
    }
    Ok(RevertOutcome {
        generation: snapshot.generation,
        code: plan.code,
        eligible: plan.eligible,
        wrote: false,
        head_oid: plan.head_oid,
        targets: plan.targets,
        created: 0,
        conflicted: false,
        note: plan.note,
        snapshot,
    })
}

struct RevertPlan {
    code: String,
    eligible: bool,
    head_oid: Option<String>,
    targets: Vec<RevertTarget>,
    note: String,
}

fn revert_plan(
    snapshot: &StatusSnapshot,
    operation: &str,
    ordered: &[String],
    commits: &[HistoryCommit],
    expected_head: &str,
) -> RevertPlan {
    let targets = revert_targets(ordered, commits);
    let head_oid = snapshot.branch.head_oid.clone();
    let blocked = |code: &str, note: String| RevertPlan {
        code: code.to_string(),
        eligible: false,
        head_oid: head_oid.clone(),
        targets: targets.clone(),
        note,
    };
    if operation != "none" {
        return blocked(
            "revert_in_progress",
            "已有进行中的操作，未开始还原。仓库没有改动。".to_string(),
        );
    }
    if snapshot.branch.detached || snapshot.branch.unborn || snapshot.branch.name.is_none() {
        return blocked(
            "revert_detached",
            "当前不在本地分支上，不能还原提交。仓库没有改动。".to_string(),
        );
    }
    if head_oid.as_deref() != Some(expected_head) {
        return blocked(
            "revert_head_changed",
            "当前提交与打开还原时看到的不一致，未写入。".to_string(),
        );
    }
    if let Some(commit) = commits.iter().find(|commit| commit.parents.len() > 1) {
        return blocked(
            "revert_merge",
            format!(
                "提交 {} 是合并提交，不能还原。本轮不支持选择父提交方向。仓库没有改动。",
                short_oid(&commit.oid)
            ),
        );
    }
    RevertPlan {
        code: "ok".to_string(),
        eligible: true,
        head_oid,
        targets,
        note: format!(
            "将按由新到旧的顺序还原 {} 个提交，为每个目标创建对应的逆向提交。不会推送。取消不会写入。",
            ordered.len()
        ),
    }
}

fn revert_targets(ordered: &[String], commits: &[HistoryCommit]) -> Vec<RevertTarget> {
    ordered
        .iter()
        .filter_map(|oid| commits.iter().find(|commit| commit.oid == *oid))
        .map(|commit| RevertTarget {
            oid: commit.oid.clone(),
            summary: commit.summary.clone(),
            author_name: commit.author_name.clone(),
            authored_at: commit.authored_at,
        })
        .collect()
}

struct Reverted {
    created: u32,
    conflicted: bool,
    targets: Vec<RevertTarget>,
    note: String,
}

async fn revert_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    ordered: &[String],
    expected_head: &str,
) -> Result<Reverted, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    let commits = load_commits_in_guard(guard, git, root, ordered, "还原").await?;
    let plan = revert_plan(&snapshot, &operation, ordered, &commits, expected_head);
    if !plan.eligible {
        return Err(AppError::new(plan.code, plan.note));
    }
    ensure_reachable_in_guard(guard, git, root, ordered).await?;
    let before = head_in_guard(guard, git, root).await?;
    let output = run_spec(guard, revert_command(git, root, ordered), true, false).await?;
    let after = status_in_guard(guard, backend, git, root).await?;
    let after_op = operation_in_guard(guard, git, root, &after).await?;
    let created = created_commits_in_guard(guard, git, root, &before).await?;
    let head_marker = path_exists_in_guard(guard, git, root, "REVERT_HEAD").await?;
    if after_op == "revert" && head_marker {
        return Ok(Reverted {
            created,
            conflicted: true,
            targets: plan.targets,
            note: revert_conflict_note(created, ordered.len()),
        });
    }
    if output.exit_code != 0 || after_op != "none" {
        // 没有 REVERT_HEAD 却留下 sequencer/todo 是 Git 在目标之间失败后的半成品状态。
        // 不自动中止（已经创建的提交必须由用户明确中止才会撤销），只如实报告部分进度。
        let residue = path_exists_in_guard(guard, git, root, "sequencer").await?;
        // 已经创建部分提交或留下 sequencer 时，不能再声称分支和工作区保持原样；
        // 只有完全未写入的失败才使用“保持原样”的兜底文案。
        let fallback = if residue || after_op == "revert" || created > 0 {
            "还原没有完成。请刷新后核对当前分支、工作区和暂存区。"
        } else {
            "还原没有完成。会覆盖未提交内容时不会写入，当前分支和工作区应保持原样。"
        };
        let mut error = classified_git("revert_failed", &output, fallback);
        if residue || after_op == "revert" {
            error.message = format!(
                "本次还原没有完成。{}Git 仍处于还原进行中；可以中止回到本次还原开始前，不能跳过。{}",
                sequencer_progress("revert", Some(created)),
                error.message
            );
        } else if created > 0 {
            error = prefix_created(error, created);
        }
        return Err(error);
    }
    Ok(Reverted {
        created,
        conflicted: false,
        targets: plan.targets,
        note: revert_success_note(created, ordered.len()),
    })
}

async fn unreachable_target_in_read(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oids: &[String],
    generation: u64,
) -> Result<Option<String>, AppError> {
    let mut generation = generation;
    for oid in oids {
        let (output, next) = run_read(
            backend,
            root,
            generation,
            internal_request_id(),
            ancestor_command(git, root, oid, "HEAD"),
        )
        .await?;
        generation = next;
        match output.exit_code {
            0 => {}
            1 => return Ok(Some(oid.clone())),
            _ => {
                return Err(git_failure(
                    "revert_failed",
                    &output,
                    "无法确认提交是否在当前分支上，未还原。",
                )
                .with_generation(generation))
            }
        }
    }
    Ok(None)
}

async fn ensure_reachable_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    oids: &[String],
) -> Result<(), AppError> {
    for oid in oids {
        let output = run_spec(guard, ancestor_command(git, root, oid, "HEAD"), false, false).await?;
        match output.exit_code {
            0 => {}
            1 => {
                return Err(AppError::new(
                    "revert_unrelated",
                    format!(
                        "提交 {} 不在当前分支的历史中，不能还原。仓库没有改动。",
                        short_oid(oid)
                    ),
                ))
            }
            _ => {
                return Err(git_failure(
                    "revert_failed",
                    &output,
                    "无法确认提交是否在当前分支上，未还原。",
                ))
            }
        }
    }
    Ok(())
}

async fn created_commits_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>, git: &Path, root: &Path, before: &str,
) -> Result<u32, AppError> {
    created_action_commits_in_guard(guard, git, root, before, "revert_unverified", "还原").await
}

async fn created_action_commits_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>, git: &Path, root: &Path, before: &str, code: &'static str, verb: &str,
) -> Result<u32, AppError> {
    let after = head_in_guard(guard, git, root).await?;
    let output = run_spec(
        guard,
        commits_between_count_command(git, root, before, &after),
        false,
        false,
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            code,
            &output,
            &format!("无法确认本次{verb}创建了多少提交，请刷新后核对历史。"),
        ));
    }
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u32>()
        .map_err(|_| {
            AppError::new(
                code,
                format!("无法确认本次{verb}创建了多少提交，请刷新后核对历史。"),
            )
        })
}

fn revert_success_note(created: u32, total: usize) -> String {
    if created as usize == total {
        format!(
            "已按由新到旧的顺序创建 {created} 个逆向提交。原提交仍在历史中。没有推送。"
        )
    } else {
        format!(
            "只创建了 {created} 个逆向提交，计划还原 {total} 个提交。请核对历史。没有推送。"
        )
    }
}

fn revert_conflict_note(created: u32, total: usize) -> String {
    let progress = if created == 0 {
        "还没有创建还原提交。".to_string()
    } else {
        format!("已创建 {created} 个还原提交，计划共 {total} 个。")
    };
    format!(
        "{progress}还原停在冲突，后面的提交还没有处理。解决冲突后可以继续，也可以中止回到本次还原开始前。不能跳过。没有推送。"
    )
}

fn prefix_created(mut error: AppError, created: u32) -> AppError {
    if created > 0 {
        error.message = format!(
            "本次还原已创建 {created} 个还原提交，后续没有执行。{}",
            error.message
        );
    }
    error
}

fn short_oid(oid: &str) -> &str {
    &oid[..oid.len().min(7)]
}

async fn detach_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    oid: &str,
) -> Result<(), AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation != "none" {
        return Err(AppError::new(
            "unsupported_operation",
            "已有进行中的合并、变基、拣选或还原，未检出。当前分支没有移动。",
        ));
    }
    let output = run_spec(guard, detach_at_command(git, root, oid), true, false).await?;
    if output.exit_code != 0 {
        return Err(classified_git(
            "checkout_failed",
            &output,
            "没有检出这个提交。会覆盖未提交修改时不会切换，当前分支和工作区应保持原样。",
        ));
    }
    Ok(())
}

fn oid_list(oids: &[String]) -> String {
    oids.iter()
        .take(8)
        .map(|oid| &oid[..oid.len().min(7)])
        .collect::<Vec<_>>()
        .join("、")
}

fn only_skipped_note(skipped: &[String]) -> String {
    format!(
        "这些提交已经在当前分支中，已跳过，没有新增提交：{}。",
        oid_list(skipped)
    )
}

fn success_note(skipped: &[String]) -> String {
    if skipped.is_empty() {
        "已按从旧到新拣选到当前分支。没有推送。".to_string()
    } else {
        format!(
            "已跳过已在当前分支中的提交：{}。其余提交已按从旧到新拣选。没有推送。",
            oid_list(skipped)
        )
    }
}

fn conflict_note(skipped: &[String]) -> String {
    let skipped = if skipped.is_empty() {
        String::new()
    } else {
        format!("已跳过已在当前分支中的提交：{}。", oid_list(skipped))
    };
    format!("{skipped}拣选停在冲突，更晚的提交还没有应用。解决后可以继续，也可以中止回到拣选前。不能跳过。")
}

async fn read_named_file_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    name: &str,
) -> Option<String> {
    let output = run_spec(guard, git_path_command(git, root, name), false, false)
        .await
        .ok()?;
    if output.exit_code != 0 {
        return None;
    }
    let full = resolved_git_path(root, &output.stdout)?;
    if !full.is_file() {
        return None;
    }
    let (bytes, _) = read_prefix(&full, MERGE_MSG_LIMIT).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

async fn remove_git_file_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    name: &str,
) -> Result<(), AppError> {
    let output = run_spec(guard, git_path_command(git, root, name), false, false).await?;
    if output.exit_code != 0 {
        return Ok(());
    }
    let Some(full) = resolved_git_path(root, &output.stdout) else {
        return Ok(());
    };
    match std::fs::remove_file(&full) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(AppError::new(
            "merge_abort_failed",
            format!("无法清理 {name}，请刷新后确认仓库状态。"),
        )),
    }
}

const RESET_PREVIEW_LIMIT: usize = 100;

/// R1：受保护任意提交重置只读预览。
#[allow(dead_code)]
pub async fn reset_preview(
    backend: &Backend,
    path: &str,
    target: &str,
    generation: u64,
    request_id: u64,
) -> Result<ResetPreview, AppError> {
    let target_input = validate_reset_target_input(target)?;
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
        rev_parse_command(&git.path, &root, &format!("{target_input}^{{commit}}")),
    )
    .await?;
    if verified.exit_code != 0 {
        return Err(reset_missing_target().with_generation(generation));
    }
    let resolved_target = String::from_utf8_lossy(&verified.stdout)
        .trim()
        .to_ascii_lowercase();
    if !is_oid(&resolved_target) {
        return Err(reset_missing_target().with_generation(generation));
    }

    let (target_header, next_gen) = read_commit_header_brief(
        backend,
        &root,
        &git.path,
        &resolved_target,
        generation,
    )
    .await?;
    generation = next_gen;

    let head = snapshot.branch.head_oid.clone();
    let head_summary = if let Some(head_oid) = head.as_deref() {
        let (brief, next_gen) =
            read_commit_header_brief(backend, &root, &git.path, head_oid, generation).await?;
        generation = next_gen;
        Some(brief.summary)
    } else {
        None
    };

    let (mut dropped, mut dropped_truncated, mut recovered, mut recovered_truncated) =
        (Vec::new(), false, Vec::new(), false);
    if let Some(head_oid) = head.as_deref().filter(|head_oid| *head_oid != resolved_target) {
        (dropped, dropped_truncated, generation) = read_reset_briefs(
            backend,
            &root,
            &git.path,
            &format!("{resolved_target}..{head_oid}"),
            generation,
        )
        .await?;
        (recovered, recovered_truncated, generation) = read_reset_briefs(
            backend,
            &root,
            &git.path,
            &format!("{head_oid}..{resolved_target}"),
            generation,
        )
        .await?;
    }

    let (staged_all, unstaged_all, untracked_all, has_dirty_tracked) =
        partition_reset_files(&snapshot);
    let branch = reset_current_branch(&snapshot);
    let blocked = reset_blocker(&snapshot, &operation, None, None);
    let (can_reset, blocker_code, note) = match blocked {
        Some(error) => (false, Some(error.code), error.message),
        None => (
            true,
            None,
            format!(
                "将把分支 {} 重置到 {}（{}）。仅在当前仓库生效，不会自动推送。",
                branch.as_deref().unwrap_or(""),
                &resolved_target[..resolved_target.len().min(7)],
                target_header.summary
            ),
        ),
    };

    Ok(ResetPreview {
        generation,
        target: resolved_target,
        target_summary: target_header.summary,
        target_author_name: target_header.author_name,
        target_authored_at: target_header.authored_at,
        head_oid: head,
        head_summary,
        branch,
        dropped,
        dropped_truncated,
        recovered,
        recovered_truncated,
        staged_count: u32::try_from(staged_all.len()).unwrap_or(u32::MAX),
        unstaged_count: u32::try_from(unstaged_all.len()).unwrap_or(u32::MAX),
        untracked_count: u32::try_from(untracked_all.len()).unwrap_or(u32::MAX),
        staged_paths: staged_all.into_iter().take(MAX_LISTED_PATHS).collect(),
        unstaged_paths: unstaged_all.into_iter().take(MAX_LISTED_PATHS).collect(),
        untracked_paths: untracked_all.into_iter().take(MAX_LISTED_PATHS).collect(),
        has_dirty_tracked,
        can_reset,
        blocker: blocker_code,
        note,
    })
}

/// R1：受保护任意提交重置写入。写锁内重新核对分支、HEAD、进行中操作与 `--hard` 脏工作区二次确认。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn reset_branch(
    backend: &Backend,
    path: &str,
    target: &str,
    mode: ResetMode,
    expected_branch: &str,
    expected_head: &str,
    confirm_dirty_hard: bool,
    generation: u64,
    request_id: u64,
) -> Result<ResetResult, AppError> {
    let target_input = validate_reset_target_input(target)?;
    let expected_branch = expected_branch.trim();
    if expected_branch.is_empty() {
        return Err(AppError::new(
            "reset_branch_changed",
            "预览时的分支信息缺失，未重置。请重新预览。",
        ));
    }
    let expected_head = validate_oid(expected_head).map_err(|_| {
        AppError::new(
            "reset_head_changed",
            "预览时的当前提交标识无效，未重置。请重新预览。",
        )
    })?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    ensure_no_index_lock(&root)?;
    let _gate = backend
        .actions
        .enter(action_key("reset", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = reset_in_guard(
        &mut guard,
        backend,
        &git.path,
        &root,
        &target_input,
        mode,
        expected_branch,
        &expected_head,
        confirm_dirty_hard,
    )
    .await;
    let generation = guard.finish();
    let (branch, resolved_target) =
        outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    if snapshot.branch.head_oid.as_deref() != Some(resolved_target.as_str())
        || reset_current_branch(&snapshot).as_deref() != Some(branch.as_str())
    {
        return Err(AppError::new(
            "reset_unverified",
            "重置命令已返回，但当前分支或提交与预期不一致。请刷新后核对，不要重复重置。",
        )
        .with_generation(snapshot.generation));
    }
    let note = format!(
        "已将分支 {branch} 以 {} 模式重置到 {}。未自动推送。",
        mode.as_flag(),
        &resolved_target[..resolved_target.len().min(7)]
    );
    Ok(ResetResult {
        generation: snapshot.generation,
        mode,
        previous_head: expected_head,
        head_oid: resolved_target,
        branch,
        note,
        snapshot,
    })
}

#[allow(clippy::too_many_arguments)]
async fn reset_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    target_input: &str,
    mode: ResetMode,
    expected_branch: &str,
    expected_head: &str,
    confirm_dirty_hard: bool,
) -> Result<(String, String), AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if let Some(error) = reset_blocker(
        &snapshot,
        &operation,
        Some(expected_branch),
        Some(expected_head),
    ) {
        return Err(error);
    }
    let verified = run_spec(
        guard,
        rev_parse_command(git, root, &format!("{target_input}^{{commit}}")),
        false,
        false,
    )
    .await?;
    if verified.exit_code != 0 {
        return Err(reset_missing_target());
    }
    let resolved_target = String::from_utf8_lossy(&verified.stdout)
        .trim()
        .to_ascii_lowercase();
    if !is_oid(&resolved_target) {
        return Err(reset_missing_target());
    }
    let (_, _, _, has_dirty_tracked) = partition_reset_files(&snapshot);
    if mode == ResetMode::Hard && has_dirty_tracked && !confirm_dirty_hard {
        return Err(AppError::new(
            "dirty_hard_confirmation_required",
            "暂存区或工作区存在未提交改动，执行 --hard 重置将永久丢弃这些改动且无法找回。请完成二次确认后再试。",
        ));
    }
    let branch = reset_current_branch(&snapshot).unwrap_or_default();
    let output = run_spec(
        guard,
        reset_branch_command(git, root, mode, &resolved_target),
        true,
        false,
    )
    .await?;
    if output.exit_code != 0 {
        return Err(classified_git(
            "reset_failed",
            &output,
            "没有完成重置，当前分支与工作区保持原样。",
        ));
    }
    Ok((branch, resolved_target))
}

fn validate_reset_target_input(target: &str) -> Result<String, AppError> {
    let trimmed = target.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(AppError::new(
            "reset_target",
            "目标提交标识无效，未重置。",
        ));
    }
    Ok(trimmed.to_string())
}

fn reset_missing_target() -> AppError {
    AppError::new(
        "reset_target",
        "目标提交不存在或不是有效提交，未重置。",
    )
}

fn reset_current_branch(snapshot: &StatusSnapshot) -> Option<String> {
    if snapshot.branch.detached || snapshot.branch.unborn {
        None
    } else {
        snapshot.branch.name.clone().filter(|name| !name.is_empty())
    }
}

fn reset_blocker(
    snapshot: &StatusSnapshot,
    operation: &str,
    expected_branch: Option<&str>,
    expected_head: Option<&str>,
) -> Option<AppError> {
    if snapshot.branch.unborn {
        return Some(AppError::new(
            "reset_empty",
            "当前仓库还没有任何提交，不能重置。",
        ));
    }
    let branch = reset_current_branch(snapshot);
    if snapshot.branch.detached || branch.is_none() {
        return Some(AppError::new(
            "reset_detached",
            "当前处于游离 HEAD，不在本地分支上，不能重置。请先切换到本地分支。",
        ));
    }
    if operation != "none" {
        return Some(AppError::new(
            "reset_operation",
            "当前仓库存在进行中的合并、变基、拣选、还原或冲突操作，不能重置。请先完成或中止。",
        ));
    }
    if let Some(expected) = expected_branch {
        if branch.as_deref() != Some(expected) {
            return Some(AppError::new(
                "reset_branch_changed",
                "当前分支在预览后已变化，未重置。请重新预览后再试。",
            ));
        }
    }
    if let Some(expected) = expected_head {
        if snapshot.branch.head_oid.as_deref() != Some(expected) {
            return Some(AppError::new(
                "reset_head_changed",
                "当前提交在预览后已变化，未重置。请重新预览后再试。",
            ));
        }
    }
    None
}

fn partition_reset_files(snapshot: &StatusSnapshot) -> (Vec<String>, Vec<String>, Vec<String>, bool) {
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();
    let mut has_unmerged = false;
    for file in &snapshot.files {
        if file.unmerged {
            has_unmerged = true;
        }
        if file.untracked {
            untracked.push(file.path.clone());
            continue;
        }
        if file.staged != ChangeKind::None {
            staged.push(file.path.clone());
        }
        if file.unstaged != ChangeKind::None {
            unstaged.push(file.path.clone());
        }
    }
    let has_dirty_tracked = !staged.is_empty() || !unstaged.is_empty() || has_unmerged;
    (staged, unstaged, untracked, has_dirty_tracked)
}

async fn read_commit_header_brief(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: &str,
    generation: u64,
) -> Result<(CommitBrief, u64), AppError> {
    let (output, generation) = run_read(
        backend,
        root,
        generation,
        internal_request_id(),
        commit_header_command(git, root, oid),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(reset_missing_target().with_generation(generation));
    }
    let commits = parse_history_records(&output.stdout)?;
    let Some(commit) = commits.into_iter().next() else {
        return Err(reset_missing_target().with_generation(generation));
    };
    Ok((
        CommitBrief {
            oid: commit.oid,
            summary: commit.summary,
            author_name: commit.author_name,
            authored_at: commit.authored_at,
        },
        generation,
    ))
}

async fn read_reset_briefs(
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
        commit_brief_log_command(git, root, range, RESET_PREVIEW_LIMIT + 1),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "reset_preview_failed",
            &output,
            "无法读取受影响的提交列表，未重置。",
        )
        .with_generation(generation));
    }
    let mut commits = Vec::new();
    for record in String::from_utf8_lossy(&output.stdout).split('\u{1e}') {
        let record = record.trim_matches(['\r', '\n']);
        if record.is_empty() {
            continue;
        }
        let mut fields = record.splitn(4, '\u{1f}');
        let (Some(oid), Some(author_name), Some(authored_at), Some(summary)) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        commits.push(CommitBrief {
            oid: oid.to_string(),
            summary: summary.to_string(),
            author_name: author_name.to_string(),
            authored_at: authored_at.parse::<i64>().unwrap_or(0),
        });
    }
    let truncated = commits.len() > RESET_PREVIEW_LIMIT || output.stdout_truncated;
    commits.truncate(RESET_PREVIEW_LIMIT);
    Ok((commits, truncated, generation))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "{args:?}");
    }

    fn git_text(dir: &Path, args: &[&str]) -> String {
        let output = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?} {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn generation(backend: &Backend, root: &Path) -> u64 {
        backend.scheduler.current_generation(&repo_key(root))
    }

    fn git_bytes(dir: &Path, args: &[&str]) -> Vec<u8> {
        let output = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?} {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }

    fn git_stdin(dir: &Path, args: &[&str], input: &[u8]) -> String {
        use std::io::Write;
        let mut child = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{args:?} {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn amend_token(dir: &Path) -> String {
        use sha2::{Digest, Sha256};
        format!(
            "{:x}",
            Sha256::digest(git_bytes(
                dir,
                &["diff", "--cached", "--raw", "-z", "--full-index"]
            ))
        )
    }

    fn init_amend_repo(repo: &Path) -> (PathBuf, String, String) {
        let bare = repo
            .parent()
            .expect("fixture parent")
            .join("remote.git");
        git(repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        git(repo, &["add", "--", "a.txt", "b.txt"]);
        git(repo, &["commit", "-m", "base"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(
            repo,
            &["remote", "add", "origin", bare.to_str().unwrap()],
        );
        git(repo, &["push", "-u", "origin", "main"]);
        fs::write(repo.join("a.txt"), "local\n").unwrap();
        fs::write(repo.join("b.txt"), "local\n").unwrap();
        git(
            repo,
            &[
                "commit",
                "-am",
                "subject line\n\nbody line one\nbody line two",
            ],
        );
        let head = git_text(repo, &["rev-parse", "HEAD"]);
        (bare, head, git_text(repo, &["rev-parse", "HEAD^{tree}"]))
    }

    fn init_pair(repo: &Path) {
        git(repo, &["init", "-b", "main"]);
        fs::write(repo.join("my file.txt"), "base\n").unwrap();
        fs::write(repo.join("other.txt"), "other\n").unwrap();
        git(repo, &["add", "--", "my file.txt", "other.txt"]);
        git(repo, &["commit", "-m", "base"]);
        git(repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("my file.txt"), "theirs\n").unwrap();
        fs::write(repo.join("other.txt"), "other-theirs\n").unwrap();
        git(repo, &["commit", "-am", "feature"]);
        git(repo, &["checkout", "main"]);
        fs::write(repo.join("my file.txt"), "ours\n").unwrap();
        fs::write(repo.join("other.txt"), "other-ours\n").unwrap();
        git(repo, &["commit", "-am", "ours"]);
    }

    #[test]
    fn stage_parser_keeps_modify_delete_sides() {
        let raw = b"100644 abcdefabcdefabcdefabcdefabcdefabcdefabcd 2\tmy file.txt\0";
        let stages = parse_stages(raw).unwrap();
        assert!(stages["my file.txt"].ours.is_some());
        assert!(stages["my file.txt"].theirs.is_none());
        assert_eq!(stage_kind(&stages["my file.txt"]), "modify_delete");
        let record = parse_head_record(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\u{1f}bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\u{1f}subject\n"
                .as_bytes(),
            "撤销",
        )
        .unwrap()
        .unwrap();
        assert_eq!(record.parents.len(), 1);
        assert_eq!(record.summary, "subject");
        assert!(parse_head_record(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\u{1f}\u{1f}root\n".as_bytes(),
            "撤销",
        )
        .unwrap()
        .unwrap()
        .parents
        .is_empty());
        // 共享解析保留各自动作的失败文案：撤销不应写成“未继续写入”。
        let undo_head = parse_head_record(b"\xff", "撤销").unwrap_err();
        assert!(undo_head.message.contains("未撤销"), "{}", undo_head.message);
        let amend_head = parse_head_record(b"\xff", "修订").unwrap_err();
        assert!(amend_head.message.contains("未修订"), "{}", amend_head.message);
        let undo_remote =
            parse_remote_names(b"\xff", "undo_unclear", "撤销提交").unwrap_err();
        assert!(
            undo_remote.message.contains("未撤销提交"),
            "{}",
            undo_remote.message
        );
        let amend_remote =
            parse_remote_names(b"\xff", "amend_unclear", "修订提交").unwrap_err();
        assert!(
            amend_remote.message.contains("未修订提交"),
            "{}",
            amend_remote.message
        );
    }

    #[tokio::test]
    async fn idle_merge_probe_scans_status_once_and_batches_marker_paths() {
        let fixture = crate::test_support::git_fixture("merge-probe-cost");
        let trace = fixture.path().join("git-trace.log");
        let backend = fixture
            .backend_with_extra_env(vec![("GIT_TRACE".into(), trace.as_os_str().to_os_string())]);
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let session = merge_session(&backend, &repo_key(&repo), generation(&backend, &repo), 1)
            .await
            .unwrap();
        assert_eq!(session.operation, "none");
        let log = fs::read_to_string(trace).unwrap();
        let statuses = log
            .lines()
            .filter(|line| line.contains("built-in: git status "))
            .count();
        let paths = log
            .lines()
            .filter(|line| line.contains("built-in: git rev-parse "))
            .count();
        assert_eq!(
            statuses, 1,
            "a merge probe must not scan the worktree twice"
        );
        assert_eq!(paths, 1, "resolve all sequencer paths with one Git process");
    }

    #[tokio::test]
    async fn tracking_preview_pins_pushed_commits_and_never_merges() {
        let fixture = crate::test_support::git_fixture("tracking-preview");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("pushed.txt"), "pushed").unwrap();
        git(&repo, &["add", "pushed.txt"]);
        git(&repo, &["commit", "-m", "pushed"]);
        let pushed = git_text(&repo, &["rev-parse", "HEAD"]);
        let source = "refs/remotes/origin/feature";
        let target = "refs/remotes/origin/main";
        git(&repo, &["update-ref", source, &pushed]);
        git(&repo, &["checkout", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "target"]);
        git(&repo, &["update-ref", target, "HEAD"]);
        git(&repo, &["checkout", "feature"]);
        fs::write(repo.join("local.txt"), "not pushed").unwrap();
        git(&repo, &["add", "local.txt"]);
        git(&repo, &["commit", "-m", "local only"]);
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["branch", "origin/feature"]);
        git(&repo, &["branch", "origin/main"]);
        git(&repo, &["branch", "refs/remotes/origin/missing"]);
        let path = repo_key(&repo);
        let gen = generation(&backend, &repo);
        let preview = merge_preview(&backend, &path, source, Some(target), gen, 1).await.unwrap();
        assert!(!preview.can_start);
        assert_eq!(preview.blocker.as_deref(), Some("tracking_preview"));
        assert_eq!(preview.incoming, 1);
        assert_eq!(preview.outgoing, 1);
        assert_eq!(preview.commits[0].summary, "pushed");
        assert_eq!(preview.base_oid.as_ref(), Some(&base));
        assert_eq!(preview.source_oid.as_ref(), Some(&pushed));
        assert_eq!(preview.files_total, 1);
        assert_eq!(preview.files[0].path, "pushed.txt");
        let missing = merge_preview(
            &backend, &path, source, Some("refs/remotes/origin/missing"), gen, 2,
        ).await.unwrap_err();
        assert_eq!(missing.code, "branch_missing");
        let denied = start_merge(&backend, &path, source, Some(target), None, gen, 3).await.unwrap_err();
        assert_eq!(denied.code, "remote_target");
        let equal = merge_preview(&backend, &path, source, Some(source), gen, 4).await.unwrap();
        assert_eq!(equal.incoming, 0);
        assert!(equal.files.is_empty());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(git_text(&repo, &["branch", "--show-current"]), "feature");
        assert_eq!(git_text(&repo, &["status", "--porcelain"]), "");
    }

    #[tokio::test]
    async fn merge_into_another_branch_switches_first_and_can_fast_forward() {
        let fixture = crate::test_support::git_fixture("merge-reverse");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(
            repo.join("a.txt"),
            "base
",
        )
        .unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(
            repo.join("b.txt"),
            "feature
",
        )
        .unwrap();
        git(&repo, &["add", "--", "b.txt"]);
        git(&repo, &["commit", "-m", "add b"]);
        let path = repo_key(&repo);

        // 站在 feature 上，把 feature 合并到 main：预览只读，不切换分支。
        let preview = merge_preview(
            &backend,
            &path,
            "feature",
            Some("main"),
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.can_start, "{}", preview.note);
        assert!(preview.needs_switch);
        assert_eq!(preview.current.as_deref(), Some("feature"));
        assert_eq!(preview.incoming, 1);
        assert_eq!(preview.outgoing, 0);
        assert!(preview.fast_forward);
        assert_eq!(preview.conflict_check, "clean");
        assert_eq!(git_text(&repo, &["branch", "--show-current"]), "feature");

        // 远程或不存在的本地分支不能作为目标。
        let remote = merge_preview(
            &backend,
            &path,
            "main",
            Some("origin/main"),
            generation(&backend, &repo),
            2,
        )
        .await
        .unwrap();
        assert!(!remote.can_start);
        assert_eq!(remote.blocker.as_deref(), Some("remote_target"));

        let session = start_merge(
            &backend,
            &path,
            "feature",
            Some("main"),
            Some("ff-only"),
            preview.generation,
            3,
        )
        .await
        .unwrap();
        assert_eq!(session.operation, "none");
        assert!(session.fast_forwarded);
        assert_eq!(session.switched_from.as_deref(), Some("feature"));
        assert_eq!(git_text(&repo, &["branch", "--show-current"]), "main");
        assert_eq!(
            git_text(&repo, &["rev-parse", "main"]),
            git_text(&repo, &["rev-parse", "feature"])
        );

        // 合并完成后目标已包含来源：再次预览明确提示不需要合并。
        let again = merge_preview(
            &backend,
            &path,
            "feature",
            Some("main"),
            session.generation,
            4,
        )
        .await
        .unwrap();
        assert!(!again.can_start);
        assert!(again.up_to_date);
        assert_eq!(again.blocker.as_deref(), Some("up_to_date"));
    }

    #[test]
    fn merge_tree_conflict_output_lists_unique_paths() {
        let raw = b"0123456789abcdef0123456789abcdef01234567\0a.txt\0dir/b c.txt\0a.txt\0\0";
        assert_eq!(
            parse_merge_tree_conflicts(raw),
            vec!["a.txt".to_string(), "dir/b c.txt".to_string()]
        );
        assert_eq!(parse_divergence(b"3\t5\n").unwrap(), (3, 5));
        assert!(parse_divergence(b"oops").is_err());
    }

    #[tokio::test]
    async fn text_merge_edits_one_file_and_blocks_until_both_are_resolved() {
        let fixture = crate::test_support::git_fixture("merge-text");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        init_pair(&repo);
        let path = repo_key(&repo);
        let generation = generation(&backend, &repo);
        let preview = merge_preview(&backend, &path, "feature", None, generation, 1)
            .await
            .unwrap();
        assert_eq!(preview.source, "feature");
        assert_eq!(preview.target, "main");
        assert!(!preview.dirty);
        assert!(preview.can_start);
        assert!(preview.note.contains("feature"));
        assert!(!preview.needs_switch);
        assert_eq!(preview.incoming, 1);
        assert_eq!(preview.outgoing, 1);
        assert!(!preview.fast_forward);
        assert_eq!(preview.commits.len(), 1);
        assert_eq!(preview.commits[0].summary, "feature");
        assert_eq!(preview.files_total, 2);
        assert_eq!(preview.conflict_check, "conflicts");
        assert!(preview
            .conflict_paths
            .iter()
            .any(|path| path == "my file.txt"));
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        let session = start_merge(
            &backend,
            &path,
            "feature",
            None,
            None,
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(session.operation, "merge");
        assert_eq!(session.unresolved, 2);
        assert!(!session.can_continue);
        assert!(session.can_abort);
        assert!(repo.join(".git/MERGE_HEAD").exists());
        let blocked = complete_merge(&backend, &path, "应该失败", session.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(blocked.code, "conflicts_open");
        assert!(fs::read_to_string(repo.join("my file.txt"))
            .unwrap()
            .contains("<<<<<<<"));
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "ours");
        let view = conflict_view(&backend, &path, "my file.txt", session.generation, 4)
            .await
            .unwrap();
        assert_eq!(view.kind, "text");
        assert!(view.editable);
        assert_eq!(view.ours.text.as_deref(), Some("ours\n"));
        assert_eq!(view.theirs.text.as_deref(), Some("theirs\n"));
        assert!(view.result.text.unwrap().contains("<<<<<<<"));
        let resolved = resolve_conflict(
            &backend,
            &path,
            "my file.txt",
            "text",
            Some("final\n".to_string()),
            session.generation,
            5,
        )
        .await
        .unwrap();
        assert_eq!(resolved.unresolved, 1);
        assert_eq!(
            fs::read_to_string(repo.join("my file.txt")).unwrap(),
            "final\n"
        );
        assert!(fs::read_to_string(repo.join("other.txt"))
            .unwrap()
            .contains("<<<<<<<"));
        let still = complete_merge(&backend, &path, "还不行", resolved.generation, 6)
            .await
            .unwrap_err();
        assert_eq!(still.code, "conflicts_open");
        assert_eq!(
            fs::read_to_string(repo.join("my file.txt")).unwrap(),
            "final\n"
        );
        let both = resolve_conflict(
            &backend,
            &path,
            "other.txt",
            "ours",
            None,
            resolved.generation,
            7,
        )
        .await
        .unwrap();
        assert_eq!(both.unresolved, 0);
        assert!(both.can_continue);
        let done = complete_merge(&backend, &path, "合并结果", both.generation, 8)
            .await
            .unwrap();
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        assert_eq!(
            done.snapshot.branch.head_oid.as_deref(),
            Some(done.oid.as_str())
        );
        assert_eq!(
            fs::read_to_string(repo.join("my file.txt")).unwrap(),
            "final\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "other-ours\n"
        );
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "合并结果");
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%P"])
                .split_whitespace()
                .count(),
            2
        );
        let quiet = merge_session(&backend, &path, done.generation, 9)
            .await
            .unwrap();
        assert_eq!(quiet.operation, "none");
        assert!(!quiet.can_abort);
    }

    #[tokio::test]
    async fn hook_rejection_keeps_the_resolved_file_and_message_is_not_committed() {
        let fixture = crate::test_support::git_fixture("merge-hook");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        init_pair(&repo);
        let path = repo_key(&repo);
        let session = start_merge(
            &backend,
            &path,
            "feature",
            None,
            None,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        let first = resolve_conflict(
            &backend,
            &path,
            "my file.txt",
            "text",
            Some("kept\n".to_string()),
            session.generation,
            2,
        )
        .await
        .unwrap();
        let ready = resolve_conflict(
            &backend,
            &path,
            "other.txt",
            "theirs",
            None,
            first.generation,
            3,
        )
        .await
        .unwrap();
        let hook = repo.join(".git/hooks/commit-msg");
        fs::write(&hook, "#!/bin/sh\necho hook refused >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = fs::metadata(&hook).unwrap().permissions();
            permissions.set_mode(0o755);
            fs::set_permissions(&hook, permissions).unwrap();
        }
        let rejected = complete_merge(&backend, &path, "保留的说明", ready.generation, 4)
            .await
            .unwrap_err();
        assert_eq!(rejected.code, "hook_rejected");
        assert!(rejected.message.contains("保留"));
        assert_eq!(
            fs::read_to_string(repo.join("my file.txt")).unwrap(),
            "kept\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "other-theirs\n"
        );
        assert!(repo.join(".git/MERGE_HEAD").exists());
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "ours");
        fs::remove_file(&hook).unwrap();
        let done = complete_merge(
            &backend,
            &path,
            "保留的说明",
            rejected.generation.unwrap(),
            5,
        )
        .await
        .unwrap();
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "保留的说明");
        assert_eq!(fs::read(repo.join("my file.txt")).unwrap(), b"kept\n");
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        assert!(done.files.iter().any(|file| file == "my file.txt"));
    }

    #[tokio::test]
    async fn binary_choice_and_modify_delete_follow_the_selected_side() {
        let fixture = crate::test_support::git_fixture("merge-binary");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("bin.dat"), b"bin\0ours").unwrap();
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        fs::write(repo.join("gone.txt"), "base-gone\n").unwrap();
        git(&repo, &["add", "--", "bin.dat", "file.txt", "gone.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("bin.dat"), b"bin\0theirs").unwrap();
        git(&repo, &["rm", "file.txt"]);
        fs::write(repo.join("gone.txt"), "theirs-gone\n").unwrap();
        git(&repo, &["add", "--", "bin.dat", "gone.txt"]);
        git(&repo, &["commit", "-m", "feature"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("bin.dat"), b"bin\0local").unwrap();
        fs::write(repo.join("file.txt"), "ours-file\n").unwrap();
        git(&repo, &["rm", "gone.txt"]);
        git(&repo, &["add", "--", "bin.dat", "file.txt"]);
        git(&repo, &["commit", "-m", "ours"]);
        let path = repo_key(&repo);
        let session = start_merge(
            &backend,
            &path,
            "feature",
            None,
            None,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        let binary = conflict_view(&backend, &path, "bin.dat", session.generation, 2)
            .await
            .unwrap();
        assert_eq!(binary.kind, "binary");
        assert!(!binary.editable);
        assert!(binary.ours.text.is_none());
        assert!(binary.note.contains("二进制"));
        let text_choice = resolve_conflict(
            &backend,
            &path,
            "bin.dat",
            "text",
            Some("nope".to_string()),
            session.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(text_choice.code, "resolve_binary");
        assert!(fs::read(repo.join("bin.dat")).unwrap().contains(&0));
        let after_bin = resolve_conflict(
            &backend,
            &path,
            "bin.dat",
            "theirs",
            None,
            session.generation,
            4,
        )
        .await
        .unwrap();
        assert_eq!(fs::read(repo.join("bin.dat")).unwrap(), b"bin\0theirs");
        let modify_delete = conflict_view(&backend, &path, "file.txt", after_bin.generation, 5)
            .await
            .unwrap();
        assert_eq!(modify_delete.kind, "modify_delete");
        let delete_modify = conflict_view(&backend, &path, "gone.txt", after_bin.generation, 6)
            .await
            .unwrap();
        assert_eq!(delete_modify.kind, "delete_modify");
        let kept = resolve_conflict(
            &backend,
            &path,
            "file.txt",
            "ours",
            None,
            after_bin.generation,
            7,
        )
        .await
        .unwrap();
        assert_eq!(
            fs::read_to_string(repo.join("file.txt")).unwrap(),
            "ours-file\n"
        );
        let deleted = resolve_conflict(
            &backend,
            &path,
            "gone.txt",
            "delete",
            None,
            kept.generation,
            8,
        )
        .await
        .unwrap();
        assert_eq!(deleted.unresolved, 0);
        let done = complete_merge(&backend, &path, "选择版本", deleted.generation, 9)
            .await
            .unwrap();
        assert_eq!(fs::read(repo.join("bin.dat")).unwrap(), b"bin\0theirs");
        assert_eq!(
            fs::read_to_string(repo.join("file.txt")).unwrap(),
            "ours-file\n"
        );
        assert!(!repo.join("gone.txt").exists());
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        assert!(done.summary.contains("完成"));
    }

    #[tokio::test]
    async fn dirty_worktree_is_not_merged_and_abort_restores_without_dropping_stash() {
        let fixture = crate::test_support::git_fixture("merge-abort");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        init_pair(&repo);
        fs::write(repo.join("notes.txt"), "stashed\n").unwrap();
        git(&repo, &["add", "--", "notes.txt"]);
        git(&repo, &["stash", "push", "-m", "keep-me"]);
        let stashed = git_text(&repo, &["rev-parse", "stash@{0}"]);
        fs::write(repo.join("other.txt"), "dirty\n").unwrap();
        // 未跟踪文件不算阻止合并的本地改动。
        fs::write(repo.join("scratch.txt"), "untracked\n").unwrap();
        let path = repo_key(&repo);
        let generation = generation(&backend, &repo);
        let preview = merge_preview(&backend, &path, "feature", None, generation, 1)
            .await
            .unwrap();
        assert!(preview.dirty);
        assert!(!preview.can_start);
        assert_eq!(preview.blocker.as_deref(), Some("dirty"));
        assert_eq!(preview.local_paths, vec!["other.txt".to_string()]);
        assert!(preview.note.contains("临时保存"));
        let refused = start_merge(
            &backend,
            &path,
            "feature",
            None,
            None,
            preview.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(refused.code, "merge_dirty");
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "dirty\n"
        );
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        git(&repo, &["checkout", "--", "other.txt"]);
        let untracked_only = merge_preview(
            &backend,
            &path,
            "feature",
            None,
            refused.generation.unwrap(),
            6,
        )
        .await
        .unwrap();
        assert!(untracked_only.can_start, "{}", untracked_only.note);
        assert!(!untracked_only.dirty);
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        let session = start_merge(
            &backend,
            &path,
            "feature",
            None,
            None,
            untracked_only.generation,
            3,
        )
        .await
        .unwrap();
        fs::write(repo.join("my file.txt"), "edited during merge\n").unwrap();
        let impact = abort_merge(&backend, &path, false, session.generation, 4)
            .await
            .unwrap();
        assert!(!impact.wrote);
        assert!(impact.paths.iter().any(|item| item == "my file.txt"));
        assert!(impact.note.contains("取消不会写入"));
        assert!(impact.stash_oids.iter().any(|oid| oid == &stashed));
        assert_eq!(
            fs::read_to_string(repo.join("my file.txt")).unwrap(),
            "edited during merge\n"
        );
        assert!(repo.join(".git/MERGE_HEAD").exists());
        let aborted = abort_merge(&backend, &path, true, impact.generation, 5)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(
            fs::read_to_string(repo.join("my file.txt")).unwrap(),
            "ours\n"
        );
        assert_eq!(git_text(&repo, &["rev-parse", "stash@{0}"]), stashed);
        assert!(aborted.stash_oids.iter().any(|oid| oid == &stashed));
    }

    #[tokio::test]
    async fn external_sequencer_and_stash_conflicts_are_not_merge_actions() {
        let fixture = crate::test_support::git_fixture("merge-external");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("file.txt"), "feature\n").unwrap();
        git(&repo, &["commit", "-am", "feature"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("file.txt"), "main\n").unwrap();
        git(&repo, &["commit", "-am", "main"]);
        let path = repo_key(&repo);
        let status = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["cherry-pick", "feature"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(!status.success());
        assert!(repo.join(".git/CHERRY_PICK_HEAD").exists());
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        let session = merge_session(&backend, &path, generation(&backend, &repo), 1)
            .await
            .unwrap();
        assert_eq!(session.operation, "cherry-pick");
        assert!(session.can_abort);
        assert!(!session.can_continue);
        assert!(session.note.contains("cherry-pick"));
        assert!(session.note.contains("不能跳过"));
        let blocked = complete_merge(&backend, &path, "nope", session.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(blocked.code, "conflicts_open");
        assert!(repo.join(".git/CHERRY_PICK_HEAD").exists());
        let preview = abort_merge(&backend, &path, false, blocked.generation.unwrap(), 3)
            .await
            .unwrap();
        assert!(!preview.wrote);
        assert!(preview.note.contains("取消不会写入"));
        let main_tip = git_text(&repo, &["rev-parse", "refs/heads/main"]);
        let aborted = abort_merge(&backend, &path, true, preview.generation, 4)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert!(!repo.join(".git/CHERRY_PICK_HEAD").exists());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), main_tip);
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        let again = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["cherry-pick", "feature"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(!again.success());
        let paused = merge_session(&backend, &path, generation(&backend, &repo), 5)
            .await
            .unwrap();
        let resolved = resolve_conflict(
            &backend,
            &path,
            "file.txt",
            "text",
            Some("picked\n".to_string()),
            paused.generation,
            6,
        )
        .await
        .unwrap();
        assert_eq!(resolved.unresolved, 0);
        assert!(resolved.can_continue);
        let done = complete_merge(
            &backend,
            &path,
            "should-not-replace-the-subject",
            resolved.generation,
            7,
        )
        .await
        .unwrap();
        assert!(done.summary.contains("没有推送"));
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "feature");
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%P"]),
            main_tip
        );
        assert!(!repo.join(".git/CHERRY_PICK_HEAD").exists());
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "picked\n");
        fs::write(repo.join("file.txt"), "local\n").unwrap();
        git(&repo, &["stash", "push", "-m", "wip"]);
        fs::write(repo.join("file.txt"), "other\n").unwrap();
        git(&repo, &["commit", "-am", "other"]);
        let apply = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["stash", "apply"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .status()
            .unwrap();
        assert!(!apply.success());
        let stash = merge_session(&backend, &path, generation(&backend, &repo), 8)
            .await
            .unwrap();
        assert_eq!(stash.operation, "unmerged");
        assert!(!stash.can_abort);
        assert!(stash.note.contains("不是合并"));
        let refused = abort_merge(&backend, &path, false, stash.generation, 9)
            .await
            .unwrap_err();
        assert_eq!(refused.code, "unsupported_operation");
        assert!(!repo.join(".git/MERGE_HEAD").exists());
    }

    #[test]
    fn sequencer_todo_with_a_later_pick_is_not_finished() {
        let todo = "pick abcdef1 one\npick abcdef2 two\nhint: already committed\n# comment\n";
        assert!(sequencer_todo_has_instruction(todo));
        assert!(!sequencer_todo_has_instruction("hint: nothing\n# done\n\n"));
        assert!(!sequencer_todo_has_instruction(""));
    }

    #[test]
    fn sequencer_todo_operation_only_reports_unfinished_known_instructions() {
        assert_eq!(
            sequencer_todo_operation("revert abcdef1 one\nrevert abcdef2 two\n").as_deref(),
            Some("revert")
        );
        assert_eq!(
            sequencer_todo_operation("pick abcdef1 one\npick abcdef2 two\n").as_deref(),
            Some("cherry-pick")
        );
        assert_eq!(sequencer_todo_operation("hint: done\n# comment\n\n"), None);
        assert_eq!(sequencer_todo_operation(""), None);
        assert_eq!(
            sequencer_todo_operation("revert abcdef1 one\npick abcdef2 two\n"),
            None
        );
        assert_eq!(sequencer_todo_operation("noop\n"), None);
    }

    #[tokio::test]
    async fn multi_commit_cherry_pick_continue_keeps_later_commits() {
        let fixture = crate::test_support::git_fixture("cherry-pick-two");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "b.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("a.txt"), "feature-a\n").unwrap();
        git(&repo, &["commit", "-am", "one"]);
        fs::write(repo.join("b.txt"), "feature-b\n").unwrap();
        git(&repo, &["commit", "-am", "two"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("a.txt"), "main-a\n").unwrap();
        git(&repo, &["commit", "-am", "main-a"]);
        fs::write(repo.join("b.txt"), "main-b\n").unwrap();
        git(&repo, &["commit", "-am", "main-b"]);
        let one = git_text(&repo, &["rev-parse", "feature~1"]);
        let two = git_text(&repo, &["rev-parse", "feature"]);
        let main_tip = git_text(&repo, &["rev-parse", "HEAD"]);
        let started = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["cherry-pick", &one, &two])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(!started.success());
        assert!(repo.join(".git/CHERRY_PICK_HEAD").exists());
        assert!(repo.join(".git/sequencer/todo").exists());
        let path = repo_key(&repo);
        let session = merge_session(&backend, &path, generation(&backend, &repo), 1)
            .await
            .unwrap();
        assert_eq!(session.operation, "cherry-pick");
        assert!(session.can_abort);
        assert!(!session.can_continue);
        assert!(session.note.contains("不能跳过"));
        let resolved = resolve_conflict(
            &backend,
            &path,
            "a.txt",
            "text",
            Some("a-ok\n".to_string()),
            session.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(resolved.unresolved, 0);
        assert!(resolved.can_continue);
        let paused = complete_merge(
            &backend,
            &path,
            "should-not-finish-the-sequence",
            resolved.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(paused.code, "sequencer_paused");
        assert!(paused.message.contains("不能算完成"));
        assert!(repo.join(".git/CHERRY_PICK_HEAD").exists());
        assert!(repo.join(".git/sequencer/todo").exists());
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "one");
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%P"]),
            main_tip
        );
        let mid = merge_session(&backend, &path, paused.generation.unwrap(), 4)
            .await
            .unwrap();
        assert_eq!(mid.operation, "cherry-pick");
        assert!(mid.can_abort);
        assert!(mid.unresolved > 0);
        assert!(!mid.can_continue);
        let resolved_next = resolve_conflict(
            &backend,
            &path,
            "b.txt",
            "text",
            Some("b-ok\n".to_string()),
            mid.generation,
            5,
        )
        .await
        .unwrap();
        assert_eq!(resolved_next.unresolved, 0);
        assert!(resolved_next.can_continue);
        let done = complete_merge(
            &backend,
            &path,
            "should-not-replace-the-subject",
            resolved_next.generation,
            6,
        )
        .await
        .unwrap();
        assert!(done.summary.contains("没有推送"));
        assert_eq!(git_text(&repo, &["log", "-2", "--format=%s"]), "two\none");
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%P", "HEAD~1"]),
            main_tip
        );
        assert!(!repo.join(".git/CHERRY_PICK_HEAD").exists());
        assert!(!repo.join(".git/sequencer").exists());
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "a-ok\n");
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "b-ok\n");
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/main");
    }

    fn commit_dated(repo: &Path, message: &str, date: &str) {
        let name = format!("{message}.txt");
        fs::write(repo.join(&name), format!("{message}\n")).unwrap();
        git(repo, &["add", "--", &name]);
        let status = Command::new(crate::test_support::system_git())
            .current_dir(repo)
            .args(["commit", "-m", message])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .env("GIT_AUTHOR_DATE", date)
            .env("GIT_COMMITTER_DATE", date)
            .status()
            .unwrap();
        assert!(status.success(), "{message}");
    }

    fn commit_at(repo: &Path, message: &str, date: &str) {
        let status = Command::new(crate::test_support::system_git())
            .current_dir(repo)
            .args(["commit", "-m", message])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .env("GIT_AUTHOR_DATE", date)
            .env("GIT_COMMITTER_DATE", date)
            .status()
            .unwrap();
        assert!(status.success(), "{message}");
    }

    #[tokio::test]
    async fn cherry_pick_applies_oldest_first_skips_ancestors_and_abort_restores() {
        let fixture = crate::test_support::git_fixture("history-cherry-pick");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        commit_dated(&repo, "already", "1000000100 +0000");
        let already = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-b", "feature", &base]);
        commit_dated(&repo, "newer", "1000000300 +0000");
        let newer = git_text(&repo, &["rev-parse", "HEAD"]);
        commit_dated(&repo, "older", "1000000200 +0000");
        let older = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "main"]);
        let path = repo_key(&repo);
        let started = cherry_pick_commits(
            &backend,
            &path,
            &[newer.clone(), already.clone(), older.clone()],
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!started.conflicted);
        assert_eq!(started.skipped, vec![already.clone()]);
        assert!(started.note.contains("已跳过"));
        assert_eq!(git_text(&repo, &["log", "-3", "--format=%s"]), "newer\nolder\nalready");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD~1~1"]), already);
        let main_tip = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-b", "side", &base]);
        fs::write(repo.join("a.txt"), "side-a\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        commit_at(&repo, "side-a", "2000000100 +0000");
        fs::write(repo.join("b.txt"), "side-b\n").unwrap();
        git(&repo, &["add", "--", "b.txt"]);
        commit_at(&repo, "side-b", "2000000200 +0000");
        let side_old = git_text(&repo, &["rev-parse", "HEAD~1"]);
        let side_new = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("a.txt"), "main-a\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "main-a"]);
        let tip_before = git_text(&repo, &["rev-parse", "HEAD"]);
        let conflicted = cherry_pick_commits(
            &backend,
            &path,
            &[side_new, side_old],
            generation(&backend, &repo),
            2,
        )
        .await
        .unwrap();
        assert!(conflicted.conflicted);
        assert!(conflicted.note.contains("更晚的提交还没有应用"));
        assert!(conflicted.note.contains("不能跳过"));
        assert_ne!(fs::read_to_string(repo.join("b.txt")).unwrap_or_default(), "side-b\n");
        let session = merge_session(&backend, &path, conflicted.generation, 3)
            .await
            .unwrap();
        assert_eq!(session.operation, "cherry-pick");
        assert!(session.can_abort);
        let aborted = abort_merge(&backend, &path, true, session.generation, 4)
            .await
            .unwrap();
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), tip_before);
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert!(!repo.join(".git/CHERRY_PICK_HEAD").exists());
        assert_eq!(aborted.snapshot.branch.name.as_deref(), Some("main"));
        let _ = main_tip;
    }

    #[tokio::test]
    async fn checkout_commit_detaches_and_refuses_to_overwrite() {
        let fixture = crate::test_support::git_fixture("history-checkout");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("file.txt"), "next\n").unwrap();
        git(&repo, &["commit", "-am", "next"]);
        let path = repo_key(&repo);
        fs::write(repo.join("file.txt"), "dirty\n").unwrap();
        let blocked = checkout_commit(&backend, &path, &base, generation(&backend, &repo), 1)
            .await
            .unwrap_err();
        assert_eq!(blocked.code, "local_changes");
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "dirty\n");
        fs::write(repo.join("file.txt"), "next\n").unwrap();
        let detached = checkout_commit(&backend, &path, &base, blocked.generation.unwrap(), 2)
            .await
            .unwrap();
        assert!(detached.branch.detached);
        assert_eq!(detached.branch.head_oid.as_deref(), Some(base.as_str()));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), base);
    }

    #[tokio::test]
    async fn rebase_in_progress_is_reported_without_actions() {
        let fixture = crate::test_support::git_fixture("merge-rebase");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("file.txt"), "feature\n").unwrap();
        git(&repo, &["commit", "-am", "feature"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("file.txt"), "main\n").unwrap();
        git(&repo, &["commit", "-am", "main"]);
        git(&repo, &["checkout", "feature"]);
        let status = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["rebase", "main"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(!status.success());
        let session = merge_session(&backend, &repo_key(&repo), generation(&backend, &repo), 1)
            .await
            .unwrap();
        assert_eq!(session.operation, "rebase");
        assert!(session.can_abort);
        assert!(!session.can_continue);
        assert!(session.note.contains("rebase"));
        assert!(session.note.contains("不能跳过"));
        let tip = git_text(&repo, &["rev-parse", "refs/heads/feature"]);
        let refused = complete_merge(&backend, &repo_key(&repo), "no", session.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(refused.code, "conflicts_open");
        assert_eq!(git_text(&repo, &["rev-parse", "refs/heads/feature"]), tip);
        let preview = abort_merge(&backend, &repo_key(&repo), false, refused.generation.unwrap(), 3)
            .await
            .unwrap();
        assert!(preview.note.contains("取消不会写入"));
        let aborted = abort_merge(&backend, &repo_key(&repo), true, preview.generation, 4)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert!(!repo.join(".git/rebase-merge").exists());
        assert!(!repo.join(".git/rebase-apply").exists());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), tip);
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/feature");
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "feature\n");
    }

    #[tokio::test]
    async fn clean_rebase_replays_unique_commits_without_pushing() {
        let fixture = crate::test_support::git_fixture("rebase-clean");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("origin.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("base.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "base.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["push", "-u", "origin", "main"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("feature.txt"), "feature\n").unwrap();
        git(&repo, &["add", "--", "feature.txt"]);
        git(&repo, &["commit", "-m", "feature only"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("main.txt"), "main\n").unwrap();
        git(&repo, &["add", "--", "main.txt"]);
        git(&repo, &["commit", "-m", "main only"]);
        let origin = git_text(&bare, &["rev-parse", "main"]);
        git(&repo, &["checkout", "feature"]);
        let path = repo_key(&repo);
        let session = start_merge(
            &backend,
            &path,
            "main",
            None,
            Some("rebase"),
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(session.rebased, "{}", session.note);
        assert_eq!(session.operation, "none");
        assert_eq!(session.snapshot.branch.name.as_deref(), Some("feature"));
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "feature only");
        let parents = git_text(&repo, &["log", "-1", "--format=%P"]);
        assert_eq!(parents.split_whitespace().count(), 1);
        assert_eq!(parents, git_text(&repo, &["rev-parse", "main"]));
        assert_eq!(fs::read_to_string(repo.join("feature.txt")).unwrap(), "feature\n");
        assert_eq!(fs::read_to_string(repo.join("main.txt")).unwrap(), "main\n");
        assert_eq!(git_text(&bare, &["rev-parse", "main"]), origin);
        assert!(!repo.join(".git/rebase-merge").exists());
    }

    #[tokio::test]
    async fn rebase_conflict_continue_keeps_the_original_message() {
        let fixture = crate::test_support::git_fixture("rebase-conflict");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("origin.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["push", "-u", "origin", "main"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("file.txt"), "feature\n").unwrap();
        git(&repo, &["commit", "-am", "feature"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("file.txt"), "main\n").unwrap();
        git(&repo, &["commit", "-am", "main"]);
        let origin = git_text(&bare, &["rev-parse", "main"]);
        git(&repo, &["checkout", "feature"]);
        let path = repo_key(&repo);
        let session = start_merge(
            &backend,
            &path,
            "main",
            None,
            Some("rebase"),
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!session.rebased);
        assert_eq!(session.operation, "rebase");
        assert!(session.unresolved > 0);
        assert!(!session.can_continue);
        let blocked = complete_merge(&backend, &path, "rewritten subject", session.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(blocked.code, "conflicts_open");
        assert!(repo.join(".git/rebase-merge").exists() || repo.join(".git/rebase-apply").exists());
        let resolved = resolve_conflict(
            &backend,
            &path,
            "file.txt",
            "text",
            Some("resolved\n".to_string()),
            blocked.generation.unwrap(),
            3,
        )
        .await
        .unwrap();
        assert_eq!(resolved.unresolved, 0);
        assert!(resolved.can_continue);
        let done = complete_merge(
            &backend,
            &path,
            "rewritten subject",
            resolved.generation,
            4,
        )
        .await
        .unwrap();
        assert!(done.summary.contains("没有推送"));
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "feature");
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%P"]),
            git_text(&repo, &["rev-parse", "main"])
        );
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/feature");
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "resolved\n");
        assert_eq!(git_text(&bare, &["rev-parse", "main"]), origin);
        assert!(!repo.join(".git/rebase-merge").exists());
    }

    #[tokio::test]
    async fn rebase_second_conflict_is_not_complete_and_abort_restores_the_tip() {
        let fixture = crate::test_support::git_fixture("rebase-two");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "b.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("a.txt"), "feature-a\n").unwrap();
        git(&repo, &["commit", "-am", "one"]);
        fs::write(repo.join("b.txt"), "feature-b\n").unwrap();
        git(&repo, &["commit", "-am", "two"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("a.txt"), "main-a\n").unwrap();
        git(&repo, &["commit", "-am", "main-a"]);
        fs::write(repo.join("b.txt"), "main-b\n").unwrap();
        git(&repo, &["commit", "-am", "main-b"]);
        git(&repo, &["checkout", "feature"]);
        let tip = git_text(&repo, &["rev-parse", "HEAD"]);
        let path = repo_key(&repo);
        let session = start_merge(
            &backend,
            &path,
            "main",
            None,
            Some("rebase"),
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert_eq!(session.operation, "rebase");
        assert!(session.unresolved > 0);
        let resolved = resolve_conflict(
            &backend,
            &path,
            "a.txt",
            "text",
            Some("a-ok\n".to_string()),
            session.generation,
            2,
        )
        .await
        .unwrap();
        let paused = complete_merge(&backend, &path, "ignored", resolved.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(paused.code, "sequencer_paused");
        let mid = merge_session(&backend, &path, paused.generation.unwrap(), 4)
            .await
            .unwrap();
        assert_eq!(mid.operation, "rebase");
        assert!(mid.unresolved > 0);
        assert!(!mid.can_continue);
        let aborted = abort_merge(&backend, &path, true, mid.generation, 5)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert!(aborted.note.contains("操作前"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), tip);
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/feature");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "feature-a\n");
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "feature-b\n");
        assert!(!repo.join(".git/rebase-merge").exists());
        let after = merge_session(&backend, &path, aborted.generation, 6)
            .await
            .unwrap();
        assert_eq!(after.operation, "none");
    }

    #[tokio::test]
    async fn dirty_worktree_does_not_start_rebase() {
        let fixture = crate::test_support::git_fixture("rebase-dirty");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("file.txt"), "feature\n").unwrap();
        git(&repo, &["commit", "-am", "feature"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("other.txt"), "main\n").unwrap();
        git(&repo, &["add", "--", "other.txt"]);
        git(&repo, &["commit", "-m", "main"]);
        git(&repo, &["checkout", "feature"]);
        let tip = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("file.txt"), "dirty\n").unwrap();
        let path = repo_key(&repo);
        let dirty = start_merge(
            &backend,
            &path,
            "main",
            None,
            Some("rebase"),
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(dirty.code, "merge_dirty");
        assert!(!repo.join(".git/rebase-merge").exists());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), tip);
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "dirty\n");
        git(&repo, &["checkout", "--", "file.txt"]);
        fs::write(repo.join("other.txt"), "untracked\n").unwrap();
        let blocked = start_merge(
            &backend,
            &path,
            "main",
            None,
            Some("rebase"),
            generation(&backend, &repo),
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "local_changes");
        assert!(!repo.join(".git/rebase-merge").exists());
        assert!(!repo.join(".git/rebase-apply").exists());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), tip);
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/feature");
        assert_eq!(fs::read_to_string(repo.join("other.txt")).unwrap(), "untracked\n");
    }

    #[tokio::test]
    async fn rebase_does_not_switch_when_the_target_is_another_branch() {
        let fixture = crate::test_support::git_fixture("rebase-target");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("feature.txt"), "feature\n").unwrap();
        git(&repo, &["add", "--", "feature.txt"]);
        git(&repo, &["commit", "-m", "feature"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("main.txt"), "main\n").unwrap();
        git(&repo, &["add", "--", "main.txt"]);
        git(&repo, &["commit", "-m", "main"]);
        git(&repo, &["checkout", "-b", "side"]);
        git(&repo, &["checkout", "feature"]);
        let tip = git_text(&repo, &["rev-parse", "HEAD"]);
        let path = repo_key(&repo);
        let refused = start_merge(
            &backend,
            &path,
            "main",
            Some("side"),
            Some("rebase"),
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(refused.code, "rebase_target");
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/feature");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), tip);
        assert!(!repo.join(".git/rebase-merge").exists());
    }

    #[tokio::test]
    async fn undo_keeps_unpushed_changes_and_refuses_unsafe_history() {
        let fixture = crate::test_support::git_fixture("undo-commit");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("remote.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "root\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "root"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["push", "-u", "origin", "main"]);
        let root_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("a.txt"), "local\n").unwrap();
        git(&repo, &["commit", "-am", "local"]);
        let local_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        let path = repo_key(&repo);
        let generation = generation(&backend, &repo);
        let preview = undo_commit(&backend, &path, &local_oid, false, generation, 1)
            .await
            .unwrap();
        assert!(preview.eligible);
        assert!(!preview.wrote);
        assert_eq!(preview.code, "ok");
        assert!(preview.reason.contains("tag"));
        assert!(preview.reason.contains("推送记录"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), local_oid);
        let undone = undo_commit(&backend, &path, &local_oid, true, preview.generation, 2)
            .await
            .unwrap();
        assert!(undone.wrote);
        assert_eq!(
            undone.snapshot.branch.head_oid.as_deref(),
            Some(root_oid.as_str())
        );
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "local\n");
        assert_eq!(
            git_text(&repo, &["diff", "--cached", "--name-only"]),
            "a.txt"
        );
        git(&repo, &["commit", "-m", "local again"]);
        let again = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["push", "origin", "main"]);
        let pushed = undo_commit(&backend, &path, &again, true, undone.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(pushed.code, "undo_pushed");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), again);
        let mismatch = undo_commit(
            &backend,
            &path,
            &root_oid,
            true,
            pushed.generation.unwrap(),
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(mismatch.code, "undo_head_changed");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), again);
        fs::write(repo.join("a.txt"), "staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        let dirty = undo_commit(
            &backend,
            &path,
            &again,
            true,
            mismatch.generation.unwrap(),
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(dirty.code, "undo_dirty_index");
        assert_eq!(
            git_text(&repo, &["diff", "--cached", "--name-only"]),
            "a.txt"
        );
        git(&repo, &["reset", "--hard", "HEAD"]);
        git(&repo, &["remote", "add", "other", bare.to_str().unwrap()]);
        let unclear = undo_commit(&backend, &path, &again, true, dirty.generation.unwrap(), 6)
            .await
            .unwrap_err();
        assert_eq!(unclear.code, "undo_unclear");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), again);
        git(&repo, &["remote", "remove", "other"]);
        git(&repo, &["remote", "remove", "origin"]);
        let none = undo_commit(
            &backend,
            &path,
            &again,
            false,
            unclear.generation.unwrap(),
            7,
        )
        .await
        .unwrap();
        assert!(!none.eligible);
        assert_eq!(none.code, "undo_unclear");
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        let offline_remote = fixture.path().join("missing.git");
        git(
            &repo,
            &[
                "remote",
                "set-url",
                "origin",
                offline_remote.to_str().unwrap(),
            ],
        );
        let offline = undo_commit(&backend, &path, &again, true, none.generation, 8)
            .await
            .unwrap_err();
        assert_eq!(offline.code, "undo_offline");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), again);
    }

    #[tokio::test]
    async fn undo_refuses_root_merge_and_in_progress_before_writing() {
        let fixture = crate::test_support::git_fixture("undo-shape");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("remote.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "root\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "root"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        let root_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        let path = repo_key(&repo);
        let root = undo_commit(
            &backend,
            &path,
            &root_oid,
            true,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(root.code, "undo_root");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), root_oid);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("feature.txt"), "feature\n").unwrap();
        git(&repo, &["add", "--", "feature.txt"]);
        git(&repo, &["commit", "-m", "feature"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("main.txt"), "main\n").unwrap();
        git(&repo, &["add", "--", "main.txt"]);
        git(&repo, &["commit", "-m", "main"]);
        git(&repo, &["merge", "--no-ff", "--no-edit", "feature"]);
        let merge_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        let merged = undo_commit(
            &backend,
            &path,
            &merge_oid,
            true,
            root.generation.unwrap(),
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(merged.code, "undo_merge");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), merge_oid);
        git(&repo, &["checkout", "-b", "side"]);
        fs::write(repo.join("a.txt"), "side\n").unwrap();
        git(&repo, &["commit", "-am", "side"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("a.txt"), "again\n").unwrap();
        git(&repo, &["commit", "-am", "again"]);
        let status = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["merge", "--no-commit", "--no-ff", "side"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(!status.success());
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        let busy = undo_commit(&backend, &path, &head, true, merged.generation.unwrap(), 3)
            .await
            .unwrap_err();
        assert_eq!(busy.code, "undo_in_progress");
        assert!(repo.join(".git/MERGE_HEAD").exists());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
    }

    #[tokio::test]
    async fn discard_cancel_writes_nothing_and_confirm_keeps_the_other_file() {
        let fixture = crate::test_support::git_fixture("discard-files");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("my file.txt"), "one\n").unwrap();
        fs::write(repo.join("other.txt"), "two\n").unwrap();
        git(&repo, &["add", "--", "my file.txt", "other.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::write(repo.join("my file.txt"), "one changed\n").unwrap();
        git(&repo, &["add", "--", "my file.txt"]);
        fs::write(repo.join("my file.txt"), "one changed again\n").unwrap();
        fs::write(repo.join("other.txt"), "two changed\n").unwrap();
        fs::write(repo.join("extra.txt"), "new\n").unwrap();
        let path = repo_key(&repo);
        let paths = vec![
            "my file.txt".to_string(),
            "other.txt".to_string(),
            "extra.txt".to_string(),
        ];
        let preview = discard_changes(
            &backend,
            &path,
            &paths,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!preview.wrote);
        assert!(preview.boundary.contains("取消不写入"));
        let staged = preview
            .files
            .iter()
            .find(|file| file.path == "my file.txt")
            .unwrap();
        assert!(staged.impact.contains("暂存区"));
        assert!(staged.impact.contains("未暂存"));
        assert!(staged.recovery.contains("最近放弃"));
        let extra = preview
            .files
            .iter()
            .find(|file| file.path == "extra.txt")
            .unwrap();
        assert!(extra.untracked);
        assert!(extra.recovery.contains("不能通过 Git 恢复"));
        assert_eq!(
            fs::read_to_string(repo.join("my file.txt")).unwrap(),
            "one changed again\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "two changed\n"
        );
        assert_eq!(fs::read_to_string(repo.join("extra.txt")).unwrap(), "new\n");
        let selected = vec!["my file.txt".to_string()];
        let discarded = discard_changes(&backend, &path, &selected, true, preview.generation, 2)
            .await
            .unwrap();
        assert!(discarded.wrote);
        assert_eq!(discarded.files.len(), 1);
        assert_eq!(
            fs::read_to_string(repo.join("my file.txt")).unwrap(),
            "one\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "two changed\n"
        );
        assert_eq!(fs::read_to_string(repo.join("extra.txt")).unwrap(), "new\n");
        let unknown = discard_changes(
            &backend,
            &path,
            &["missing.txt".to_string()],
            true,
            discarded.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(unknown.code, "discard_unknown");
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "two changed\n"
        );
        let removed = discard_changes(
            &backend,
            &path,
            &["extra.txt".to_string()],
            true,
            unknown.generation.unwrap(),
            4,
        )
        .await
        .unwrap();
        assert!(!repo.join("extra.txt").exists());
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "two changed\n"
        );
        assert!(removed.wrote);
    }

    #[test]
    fn publication_parsers_keep_unreadable_records_closed() {
        let oid = "a".repeat(40);
        let pushed = format!("{oid}\u{1f}update by push\n");
        assert!(parse_push_reflog(pushed.as_bytes(), &oid).unwrap());
        let fetched = format!("{oid}\u{1f}fetch\n");
        assert!(!parse_push_reflog(fetched.as_bytes(), &oid).unwrap());
        assert!(parse_push_reflog(b"not a record\n", &oid).is_err());
        assert!(parse_push_reflog(b"\xff", &oid).is_err());
        let tags = format!("{oid}\trefs/tags/v1\n");
        assert!(remote_tag_contains(tags.as_bytes(), &oid).unwrap());
        let other = format!("{}\trefs/tags/v1\n", "b".repeat(40));
        assert!(!remote_tag_contains(other.as_bytes(), &oid).unwrap());
        assert!(remote_tag_contains(b"nope\n", &oid).is_err());
        let peeled = format!(
            "{}\trefs/tags/v1\n{oid}\trefs/tags/v1^{{}}\n",
            "c".repeat(40)
        );
        assert!(remote_tag_contains(peeled.as_bytes(), &oid).unwrap());
    }

    #[test]
    fn abort_note_names_the_full_total_when_the_list_is_cut() {
        use crate::model::{BranchInfo, ChangeKind, FileChange, StatusSnapshot};
        let mut files = Vec::new();
        for index in 0..205 {
            files.push(FileChange {
                path: format!("dir/file {index}.txt"),
                original_path: None,
                staged: ChangeKind::Modified,
                unstaged: ChangeKind::None,
                untracked: false,
                unmerged: false,
                staged_lines: None,
                unstaged_lines: None,
                submodule: None,
            });
        }
        let snapshot = StatusSnapshot {
            generation: 1,
            branch: BranchInfo::default(),
            files,
            credential_note: None,
        };
        let (paths, note) = abort_listing(&snapshot, "merge");
        assert_eq!(paths.len(), 200);
        assert!(note.contains("全部 205"));
        assert!(note.contains("还有 5 条未展示"));
        assert!(!note.contains("这 200"));
        let full = abort_note("merge", 3, 3);
        assert!(full.contains("全部 3"));
        assert!(!full.contains("未展示"));
        let clean = StatusSnapshot {
            generation: 1,
            branch: BranchInfo {
                name: Some("main".to_string()),
                ..BranchInfo::default()
            },
            files: Vec::new(),
            credential_note: None,
        };
        let preview = preview_from(&clean, "feature", None, "none");
        assert!(preview.can_start);
        assert!(preview.local_paths.is_empty());
        assert!(preview.note.contains("没有未提交改动"));
        let mut dirty_files = Vec::new();
        for index in 0..201 {
            dirty_files.push(FileChange {
                path: format!("wip {index}.txt"),
                original_path: None,
                staged: ChangeKind::None,
                unstaged: ChangeKind::Modified,
                untracked: false,
                unmerged: false,
                staged_lines: None,
                unstaged_lines: None,
                submodule: None,
            });
        }
        let dirty = StatusSnapshot {
            generation: 2,
            branch: clean.branch.clone(),
            files: dirty_files,
            credential_note: None,
        };
        let blocked = preview_from(&dirty, "feature", None, "none");
        assert!(!blocked.can_start);
        assert_eq!(blocked.local_paths.len(), 200);
        assert!(blocked.note.contains("201"));
        assert!(blocked.note.contains("还有 1 条未展示"));
    }

    #[tokio::test]
    async fn discard_rename_restores_the_original_path_and_leaves_the_other_file() {
        let fixture = crate::test_support::git_fixture("discard-rename");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "original\n").unwrap();
        fs::write(repo.join("keep.txt"), "keep\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "keep.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["mv", "a.txt", "b.txt"]);
        fs::write(repo.join("keep.txt"), "keep changed\n").unwrap();
        let path = repo_key(&repo);
        let selected = vec!["b.txt".to_string()];
        let preview = discard_changes(
            &backend,
            &path,
            &selected,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!preview.wrote);
        let plan = preview
            .files
            .iter()
            .find(|file| file.path == "b.txt")
            .unwrap();
        assert_eq!(plan.original_path.as_deref(), Some("a.txt"));
        assert!(plan.impact.contains("a.txt"));
        assert!(plan.impact.contains("b.txt"));
        assert!(plan.impact.contains("原路径和新路径"));
        assert_eq!(
            fs::read_to_string(repo.join("b.txt")).unwrap(),
            "original\n"
        );
        assert!(!repo.join("a.txt").exists());
        let discarded = discard_changes(&backend, &path, &selected, true, preview.generation, 2)
            .await
            .unwrap();
        assert!(discarded.wrote);
        assert_eq!(
            fs::read_to_string(repo.join("a.txt")).unwrap(),
            "original\n"
        );
        assert!(!repo.join("b.txt").exists());
        assert_eq!(
            fs::read_to_string(repo.join("keep.txt")).unwrap(),
            "keep changed\n"
        );
        let status = git_text(&repo, &["status", "--porcelain"]);
        assert!(!status.contains("a.txt"));
        assert!(!status.contains("b.txt"));
        assert!(status.contains("keep.txt"));
    }

    #[tokio::test]
    async fn undo_refuses_a_commit_published_only_as_a_tag() {
        let fixture = crate::test_support::git_fixture("undo-tag");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("remote.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "root\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "root"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["push", "-u", "origin", "main"]);
        fs::write(repo.join("a.txt"), "tagged\n").unwrap();
        git(&repo, &["commit", "-am", "tagged"]);
        let oid = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["tag", "v1"]);
        git(&repo, &["push", "origin", "v1"]);
        assert!(git_text(&repo, &["ls-remote", "--tags", "origin"]).contains(&oid));
        assert!(git_text(&repo, &["branch", "-r", "--contains", &oid]).is_empty());
        let path = repo_key(&repo);
        let preview = undo_commit(&backend, &path, &oid, false, generation(&backend, &repo), 1)
            .await
            .unwrap();
        assert!(!preview.eligible);
        assert!(!preview.wrote);
        assert_eq!(preview.code, "undo_pushed");
        assert!(preview.reason.contains("tag"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), oid);
        let refused = undo_commit(&backend, &path, &oid, true, preview.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(refused.code, "undo_pushed");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), oid);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "tagged\n");
    }

    #[tokio::test]
    async fn undo_refuses_a_commit_still_recorded_by_an_earlier_push() {
        let fixture = crate::test_support::git_fixture("undo-reflog");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("remote.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "root\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "root"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["push", "-u", "origin", "main"]);
        let root_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("a.txt"), "pushed\n").unwrap();
        git(&repo, &["commit", "-am", "pushed"]);
        let oid = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["push", "origin", "main"]);
        let spec = format!("{root_oid}:refs/heads/main");
        git(&repo, &["push", "origin", &spec, "--force"]);
        let reflog = git_text(
            &repo,
            &[
                "reflog",
                "show",
                "--format=%H %gs",
                "refs/remotes/origin/main",
            ],
        );
        assert!(reflog.contains(&oid));
        assert!(reflog.contains("update by push"));
        assert!(git_text(&repo, &["branch", "-r", "--contains", &oid]).is_empty());
        let path = repo_key(&repo);
        let preview = undo_commit(&backend, &path, &oid, false, generation(&backend, &repo), 1)
            .await
            .unwrap();
        assert!(!preview.eligible);
        assert_eq!(preview.code, "undo_pushed");
        assert!(preview.reason.contains("推送"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), oid);
        let refused = undo_commit(&backend, &path, &oid, true, preview.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(refused.code, "undo_pushed");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), oid);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "pushed\n");
    }

    #[tokio::test]
    async fn stash_unmerged_files_resolve_without_merge_abort() {
        let fixture = crate::test_support::git_fixture("stash-unmerged");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        fs::write(repo.join("bin.dat"), b"bin\0base").unwrap();
        fs::write(repo.join("mod.txt"), "mod\n").unwrap();
        fs::write(repo.join("gone.txt"), "gone\n").unwrap();
        git(
            &repo,
            &["add", "--", "file.txt", "bin.dat", "mod.txt", "gone.txt"],
        );
        git(&repo, &["commit", "-m", "base"]);
        fs::write(repo.join("file.txt"), "stashed\n").unwrap();
        git(&repo, &["stash", "push", "-m", "keep-me"]);
        let stashed = git_text(&repo, &["rev-parse", "stash@{0}"]);
        fs::write(repo.join("file.txt"), "other\n").unwrap();
        git(&repo, &["commit", "-am", "other"]);
        let apply = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["stash", "apply"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .status()
            .unwrap();
        assert!(!apply.success());
        let path = repo_key(&repo);
        let session = merge_session(&backend, &path, generation(&backend, &repo), 1)
            .await
            .unwrap();
        assert_eq!(session.operation, "unmerged");
        assert!(!session.can_abort);
        assert!(session
            .conflicts
            .iter()
            .any(|entry| entry.path == "file.txt"));
        let aborted = abort_merge(&backend, &path, false, session.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(aborted.code, "unsupported_operation");
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        let view = conflict_view(&backend, &path, "file.txt", session.generation, 3)
            .await
            .unwrap();
        assert_eq!(view.kind, "text");
        assert!(view.editable);
        let resolved = resolve_conflict(
            &backend,
            &path,
            "file.txt",
            "text",
            Some("kept\n".to_string()),
            view.generation,
            4,
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "kept\n");
        assert!(!resolved.can_abort);
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        assert!(resolved
            .conflicts
            .iter()
            .all(|entry| entry.path != "file.txt"));
        assert_eq!(git_text(&repo, &["rev-parse", "stash@{0}"]), stashed);
        let committed = crate::git::changes::commit_index(
            &backend,
            &path,
            "保留冲突结果",
            resolved.generation,
            5,
        )
        .await
        .unwrap();
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%s"]),
            "保留冲突结果"
        );
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "kept\n");
        assert_eq!(git_text(&repo, &["rev-parse", "stash@{0}"]), stashed);
        fs::write(repo.join("bin.dat"), b"bin\0ours").unwrap();
        let bin_ours = git_text(&repo, &["hash-object", "-w", "--", "bin.dat"]);
        let bin_theirs_path = repo.join("bin-theirs.dat");
        fs::write(&bin_theirs_path, b"bin\0theirs").unwrap();
        let bin_theirs = git_text(&repo, &["hash-object", "-w", "--", "bin-theirs.dat"]);
        let text_oid = git_text(&repo, &["hash-object", "-w", "--", "mod.txt"]);
        let index_info = format!(
            "100644 {bin_ours} 2\tbin.dat\n100644 {bin_theirs} 3\tbin.dat\n100644 {text_oid} 2\tmod.txt\n100644 {text_oid} 3\tgone.txt\n"
        );
        let mut update = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["update-index", "--index-info"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        {
            use std::io::Write;
            let mut stdin = update.stdin.take().unwrap();
            stdin.write_all(index_info.as_bytes()).unwrap();
        }
        let updated = update.wait().unwrap();
        assert!(updated.success());
        fs::remove_file(&bin_theirs_path).unwrap();
        let conflicted = merge_session(&backend, &path, committed.generation, 6)
            .await
            .unwrap();
        assert_eq!(conflicted.operation, "unmerged");
        assert!(!conflicted.can_abort);
        let binary = conflict_view(&backend, &path, "bin.dat", conflicted.generation, 7)
            .await
            .unwrap();
        assert_eq!(binary.kind, "binary");
        assert!(!binary.editable);
        let text_choice = resolve_conflict(
            &backend,
            &path,
            "bin.dat",
            "text",
            Some("nope".to_string()),
            binary.generation,
            8,
        )
        .await
        .unwrap_err();
        assert_eq!(text_choice.code, "resolve_binary");
        let after_bin = resolve_conflict(
            &backend,
            &path,
            "bin.dat",
            "theirs",
            None,
            conflicted.generation,
            9,
        )
        .await
        .unwrap();
        assert_eq!(fs::read(repo.join("bin.dat")).unwrap(), b"bin\0theirs");
        let modify = conflict_view(&backend, &path, "mod.txt", after_bin.generation, 10)
            .await
            .unwrap();
        assert_eq!(modify.kind, "modify_delete");
        let delete = conflict_view(&backend, &path, "gone.txt", after_bin.generation, 11)
            .await
            .unwrap();
        assert_eq!(delete.kind, "delete_modify");
        let kept = resolve_conflict(
            &backend,
            &path,
            "mod.txt",
            "ours",
            None,
            after_bin.generation,
            12,
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(repo.join("mod.txt")).unwrap(), "mod\n");
        let cleared = resolve_conflict(
            &backend,
            &path,
            "gone.txt",
            "delete",
            None,
            kept.generation,
            13,
        )
        .await
        .unwrap();
        assert!(!repo.join("gone.txt").exists());
        assert_eq!(cleared.operation, "none");
        assert!(!cleared.can_abort);
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        let still = abort_merge(&backend, &path, true, cleared.generation, 14)
            .await
            .unwrap_err();
        assert_eq!(still.code, "unsupported_operation");
        assert_eq!(git_text(&repo, &["rev-parse", "stash@{0}"]), stashed);
    }

    #[tokio::test]
    async fn revert_preview_keeps_newest_first_and_confirm_creates_reverse_commits() {
        let fixture = crate::test_support::git_fixture("history-revert");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        fs::write(repo.join("c.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "b.txt", "c.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["commit", "-am", "one"]);
        let one = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("b.txt"), "two\n").unwrap();
        git(&repo, &["commit", "-am", "two"]);
        fs::write(repo.join("c.txt"), "three\n").unwrap();
        git(&repo, &["commit", "-am", "three"]);
        let three = git_text(&repo, &["rev-parse", "HEAD"]);
        let path = repo_key(&repo);
        let preview = revert_commits(
            &backend,
            &path,
            &[three.clone(), three.clone(), one.clone()],
            &three,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible);
        assert_eq!(preview.code, "ok");
        assert!(!preview.wrote);
        assert_eq!(preview.head_oid.as_deref(), Some(three.as_str()));
        assert_eq!(preview.created, 0);
        assert!(!preview.conflicted);
        assert_eq!(
            preview
                .targets
                .iter()
                .map(|target| target.oid.as_str())
                .collect::<Vec<_>>(),
            vec![three.as_str(), one.as_str()]
        );
        assert_eq!(preview.targets[0].summary, "three");
        assert_eq!(preview.targets[1].summary, "one");
        assert!(preview.note.contains("由新到旧"));
        assert!(preview.note.contains("取消不会写入"));
        // 取消预览不写 HEAD、索引或工作区。
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), three);
        assert_eq!(git_text(&repo, &["status", "--porcelain=v1"]), "");
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "");
        assert_eq!(fs::read_to_string(repo.join("c.txt")).unwrap(), "three\n");

        let done = revert_commits(
            &backend,
            &path,
            &[three.clone(), one.clone()],
            &three,
            true,
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert!(done.eligible);
        assert!(done.wrote);
        assert!(!done.conflicted);
        assert_eq!(done.code, "ok");
        assert_eq!(done.created, 2);
        assert_eq!(done.head_oid.as_deref(), done.snapshot.branch.head_oid.as_deref());
        assert!(done.note.contains("没有推送"));
        assert_eq!(
            git_text(&repo, &["log", "-2", "--format=%s"]),
            "Revert \"one\"\nRevert \"three\""
        );
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "base\n");
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "two\n");
        assert_eq!(fs::read_to_string(repo.join("c.txt")).unwrap(), "base\n");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD~2"]), three);
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert!(!repo.join(".git/sequencer").exists());
        let quiet = merge_session(&backend, &path, done.generation, 3)
            .await
            .unwrap();
        assert_eq!(quiet.operation, "none");
        assert!(!quiet.can_abort);
    }

    #[tokio::test]
    async fn revert_allows_root_and_pushed_commits_without_pushing() {
        let fixture = crate::test_support::git_fixture("revert-pushed");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("remote.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "root\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "root"]);
        let root = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["push", "-u", "origin", "main"]);
        fs::write(repo.join("b.txt"), "next\n").unwrap();
        git(&repo, &["add", "--", "b.txt"]);
        git(&repo, &["commit", "-m", "next"]);
        let next = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["push", "origin", "main"]);
        let remote_tip = git_text(&bare, &["rev-parse", "refs/heads/main"]);
        assert_eq!(remote_tip, next);
        let path = repo_key(&repo);

        // 已推送的普通提交允许还原，并且不触碰远程。
        let preview = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&next),
            &next,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);
        let done = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&next),
            &next,
            true,
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(done.created, 1);
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "Revert \"next\"");
        assert!(!repo.join("b.txt").exists());
        assert_eq!(git_text(&bare, &["rev-parse", "refs/heads/main"]), next);
        assert_eq!(git_text(&repo, &["rev-parse", "origin/main"]), next);
        assert!(git_text(&repo, &["log", "--format=%s"]).contains("next"));

        // 首个提交也允许还原：逆向提交删除它引入的文件，原提交仍在历史中。
        let current = git_text(&repo, &["rev-parse", "HEAD"]);
        let root_preview = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&root),
            &current,
            false,
            done.generation,
            3,
        )
        .await
        .unwrap();
        assert!(root_preview.eligible, "{}", root_preview.note);
        let undone = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&root),
            &current,
            true,
            root_preview.generation,
            4,
        )
        .await
        .unwrap();
        assert_eq!(undone.created, 1);
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "Revert \"root\"");
        assert!(!repo.join("a.txt").exists());
        assert!(git_text(&repo, &["log", "--format=%s"]).contains("root"));
        assert_eq!(git_text(&bare, &["rev-parse", "refs/heads/main"]), next);
        assert_eq!(git_text(&repo, &["rev-parse", "origin/main"]), next);
    }

    #[tokio::test]
    async fn revert_refuses_merge_detached_in_progress_stale_and_unrelated_targets() {
        let fixture = crate::test_support::git_fixture("revert-shape");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-b", "feature"]);
        fs::write(repo.join("a.txt"), "feature\n").unwrap();
        git(&repo, &["commit", "-am", "feature"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("a.txt"), "ours\n").unwrap();
        git(&repo, &["commit", "-am", "ours"]);
        let conflicted = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["merge", "--no-ff", "feature"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(!conflicted.success());
        fs::write(repo.join("a.txt"), "merged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "merge"]);
        let merge_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-b", "side", &base]);
        fs::write(repo.join("side.txt"), "side\n").unwrap();
        git(&repo, &["add", "--", "side.txt"]);
        git(&repo, &["commit", "-m", "side"]);
        let side_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "main"]);
        let path = repo_key(&repo);

        let preview = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&merge_oid),
            &merge_oid,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!preview.eligible);
        assert_eq!(preview.code, "revert_merge");
        assert_eq!(preview.targets.len(), 1);
        assert!(preview.note.contains("合并提交"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), merge_oid);
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        let refused = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&merge_oid),
            &merge_oid,
            true,
            preview.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(refused.code, "revert_merge");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), merge_oid);
        assert!(!repo.join(".git/sequencer").exists());

        // 过期确认：expectedHead 仍是较早的提交。
        let stale = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&base),
            &base,
            true,
            refused.generation.unwrap(),
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(stale.code, "revert_head_changed");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), merge_oid);

        // 目标不在当前分支的历史中。
        let unrelated = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&side_oid),
            &merge_oid,
            true,
            stale.generation.unwrap(),
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(unrelated.code, "revert_unrelated");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), merge_oid);

        // 游离 HEAD。
        git(&repo, &["checkout", "--detach", &merge_oid]);
        let detached_preview = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&base),
            &merge_oid,
            false,
            generation(&backend, &repo),
            5,
        )
        .await
        .unwrap();
        assert!(!detached_preview.eligible);
        assert_eq!(detached_preview.code, "revert_detached");
        let detached = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&base),
            &merge_oid,
            true,
            detached_preview.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(detached.code, "revert_detached");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), merge_oid);
        git(&repo, &["checkout", "main"]);

        // 已有进行中的合并。
        git(&repo, &["checkout", "-b", "topic"]);
        fs::write(repo.join("a.txt"), "topic\n").unwrap();
        git(&repo, &["commit", "-am", "topic"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("a.txt"), "main-again\n").unwrap();
        git(&repo, &["commit", "-am", "main-again"]);
        let busy_head = git_text(&repo, &["rev-parse", "HEAD"]);
        let busy_merge = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["merge", "--no-commit", "--no-ff", "topic"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(!busy_merge.success());
        assert!(repo.join(".git/MERGE_HEAD").exists());
        let busy = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&base),
            &busy_head,
            true,
            generation(&backend, &repo),
            7,
        )
        .await
        .unwrap_err();
        assert_eq!(busy.code, "revert_in_progress");
        assert!(repo.join(".git/MERGE_HEAD").exists());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), busy_head);
        git(&repo, &["merge", "--abort"]);
    }

    #[tokio::test]
    async fn revert_partial_failure_stays_visible_and_blocks_new_revert_until_abort() {
        let fixture = crate::test_support::git_fixture("revert-dirty");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "b.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::write(repo.join("b.txt"), "one\n").unwrap();
        git(&repo, &["commit", "-am", "one"]);
        let one = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("a.txt"), "two\n").unwrap();
        git(&repo, &["commit", "-am", "two"]);
        let two = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("b.txt"), "dirty-b\n").unwrap();
        let path = repo_key(&repo);
        let error = revert_commits(
            &backend,
            &path,
            &[two.clone(), one.clone()],
            &two,
            true,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "local_changes");
        assert!(
            error.message.contains("已创建 1 个提交"),
            "{}",
            error.message
        );
        assert!(
            error.message.contains("仍处于还原进行中"),
            "{}",
            error.message
        );
        assert!(
            !error.message.contains("当前分支和工作区应保持原样"),
            "已创建部分提交时不能声称分支和工作区未变：{}",
            error.message
        );
        assert!(error.message.contains("可以中止"), "{}", error.message);
        assert!(
            !error.message.contains("已回滚"),
            "不能自动撤销用户已经创建的提交：{}",
            error.message
        );
        assert_eq!(
            fs::read_to_string(repo.join("b.txt")).unwrap(),
            "dirty-b\n"
        );
        assert_eq!(git_text(&repo, &["status", "--porcelain=v1"]), "M b.txt");
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert!(
            repo.join(".git/sequencer").exists(),
            "部分进度和 Git 的进行中状态必须保留，等待用户明确中止"
        );
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "Revert \"two\"");
        assert_eq!(
            git_text(&repo, &["rev-list", "--count", &format!("{two}..HEAD")]),
            "1"
        );

        // 遗留 sequencer 现在会被识别为进行中的 revert，新还原必须被阻止。
        let session = merge_session(&backend, &path, error.generation.unwrap(), 2)
            .await
            .unwrap();
        assert_eq!(session.operation, "revert");
        assert!(session.can_abort);
        assert!(!session.can_continue);
        assert!(
            session.note.contains("无法继续应用"),
            "{}",
            session.note
        );
        assert!(session.note.contains("中止"));
        let blocked = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&two),
            &head,
            true,
            session.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "revert_in_progress");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert!(repo.join(".git/sequencer").exists());

        // 中止由用户明确触发：回到本次还原开始前，并保留本地脏内容。
        let preview = abort_merge(&backend, &path, false, blocked.generation.unwrap(), 4)
            .await
            .unwrap();
        assert!(!preview.wrote);
        assert!(preview.note.contains("取消不会写入"));
        let aborted = abort_merge(&backend, &path, true, preview.generation, 5)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert!(aborted.note.contains("还原"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), two);
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert!(!repo.join(".git/sequencer").exists());
        assert_eq!(git_text(&repo, &["status", "--porcelain=v1"]), "M b.txt");
        assert_eq!(
            fs::read_to_string(repo.join("b.txt")).unwrap(),
            "dirty-b\n"
        );
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "two\n");
        assert_eq!(
            git_text(&repo, &["rev-list", "--count", &format!("{two}..HEAD")]),
            "0"
        );
    }

    #[tokio::test]
    async fn revert_reports_partial_progress_and_abort_rolls_back_created_commits() {
        let fixture = crate::test_support::git_fixture("revert-partial");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "b.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::write(repo.join("b.txt"), "one\n").unwrap();
        git(&repo, &["commit", "-am", "one"]);
        let one = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("a.txt"), "two\n").unwrap();
        git(&repo, &["commit", "-am", "two"]);
        let two = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("b.txt"), "later-b\n").unwrap();
        git(&repo, &["commit", "-am", "later-b"]);
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        let path = repo_key(&repo);
        let started = revert_commits(
            &backend,
            &path,
            &[two.clone(), one.clone()],
            &head,
            true,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(started.wrote);
        assert!(started.conflicted);
        assert_eq!(started.code, "revert_conflict");
        assert_eq!(started.created, 1);
        assert_eq!(started.targets.len(), 2);
        assert!(
            started.note.contains("已创建 1 个还原提交"),
            "{}",
            started.note
        );
        assert!(started.note.contains("计划共 2 个"));
        assert!(started.note.contains("后面的提交还没有处理"));
        assert!(!started.note.contains("已按由新到旧"));
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%s"]),
            "Revert \"two\""
        );
        assert!(repo.join(".git/REVERT_HEAD").exists());

        let session = merge_session(&backend, &path, started.generation, 2)
            .await
            .unwrap();
        assert_eq!(session.operation, "revert");
        assert!(session.can_abort);
        let aborted = abort_merge(&backend, &path, true, session.generation, 3)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert!(aborted.note.contains("还原"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert!(!repo.join(".git/sequencer").exists());
        assert_eq!(git_text(&repo, &["status", "--porcelain=v1"]), "");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "two\n");
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "later-b\n");
    }

    fn init_revert_conflict(repo: &Path) -> (String, String, String) {
        git(repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        git(repo, &["add", "--", "a.txt", "b.txt"]);
        git(repo, &["commit", "-m", "base"]);
        fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(repo, &["commit", "-am", "one"]);
        fs::write(repo.join("b.txt"), "two\n").unwrap();
        git(repo, &["commit", "-am", "two"]);
        let two = git_text(repo, &["rev-parse", "HEAD"]);
        let one = git_text(repo, &["rev-parse", "HEAD~1"]);
        fs::write(repo.join("a.txt"), "main-a\n").unwrap();
        git(repo, &["commit", "-am", "main-a"]);
        fs::write(repo.join("b.txt"), "main-b\n").unwrap();
        git(repo, &["commit", "-am", "main-b"]);
        let head = git_text(repo, &["rev-parse", "HEAD"]);
        (two, one, head)
    }

    #[tokio::test]
    async fn multi_commit_revert_continue_handles_consecutive_conflicts_and_later_todo() {
        let fixture = crate::test_support::git_fixture("revert-sequence");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let (two, one, head) = init_revert_conflict(&repo);
        let path = repo_key(&repo);
        let started = revert_commits(
            &backend,
            &path,
            &[two.clone(), one.clone()],
            &head,
            true,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(started.wrote);
        assert!(started.conflicted);
        assert_eq!(started.code, "revert_conflict");
        assert_eq!(started.created, 0);
        assert_eq!(started.targets.len(), 2);
        assert!(started.note.contains("后面的提交还没有处理"));
        assert!(started.note.contains("不能跳过"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert!(repo.join(".git/REVERT_HEAD").exists());
        assert!(repo.join(".git/sequencer/todo").exists());

        let session = merge_session(&backend, &path, started.generation, 2)
            .await
            .unwrap();
        assert_eq!(session.operation, "revert");
        assert!(session.can_abort);
        assert!(!session.can_continue);
        assert!(session.note.contains("还原"));
        assert!(session.note.contains("不能跳过"));
        let blocked = complete_merge(&backend, &path, "should-not-finish", session.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(blocked.code, "conflicts_open");
        assert!(repo.join(".git/REVERT_HEAD").exists());

        let resolved = resolve_conflict(
            &backend,
            &path,
            "b.txt",
            "text",
            Some("b-ok\n".to_string()),
            blocked.generation.unwrap(),
            4,
        )
        .await
        .unwrap();
        assert_eq!(resolved.unresolved, 0);
        assert!(resolved.can_continue);
        let paused = complete_merge(
            &backend,
            &path,
            "should-not-replace-the-subject",
            resolved.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(paused.code, "sequencer_paused");
        assert!(paused.message.contains("又遇到冲突"), "{}", paused.message);
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "Revert \"two\"");
        assert!(repo.join(".git/REVERT_HEAD").exists());
        assert!(repo.join(".git/sequencer/todo").exists());

        let next = resolve_conflict(
            &backend,
            &path,
            "a.txt",
            "text",
            Some("a-ok\n".to_string()),
            paused.generation.unwrap(),
            6,
        )
        .await
        .unwrap();
        assert_eq!(next.unresolved, 0);
        let done = complete_merge(
            &backend,
            &path,
            "should-not-replace-the-subject",
            next.generation,
            7,
        )
        .await
        .unwrap();
        assert!(done.summary.contains("没有推送"));
        assert_eq!(
            git_text(&repo, &["log", "-2", "--format=%s"]),
            "Revert \"one\"\nRevert \"two\""
        );
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%P", "HEAD~1"]),
            head
        );
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert!(!repo.join(".git/sequencer").exists());
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "a-ok\n");
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "b-ok\n");
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/main");
    }

    #[tokio::test]
    async fn revert_continue_hard_failure_reports_progress_and_abort_restores_start() {
        let fixture = crate::test_support::git_fixture("revert-continue-empty");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "b.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::write(repo.join("b.txt"), "one\n").unwrap();
        git(&repo, &["commit", "-am", "one"]);
        let one = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("a.txt"), "two\n").unwrap();
        git(&repo, &["commit", "-am", "two"]);
        let two = git_text(&repo, &["rev-parse", "HEAD"]);
        // 先把 one 的效果撤销掉：稍后继续还原 one 时会产生空目标。
        fs::write(repo.join("b.txt"), "base\n").unwrap();
        git(&repo, &["commit", "-am", "undo-one"]);
        fs::write(repo.join("a.txt"), "later-a\n").unwrap();
        git(&repo, &["commit", "-am", "later-a"]);
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        let path = repo_key(&repo);
        let started = revert_commits(
            &backend,
            &path,
            &[two.clone(), one.clone()],
            &head,
            true,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(started.conflicted);
        assert!(repo.join(".git/REVERT_HEAD").exists());
        let resolved = resolve_conflict(
            &backend,
            &path,
            "a.txt",
            "text",
            Some("resolved-a\n".to_string()),
            started.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(resolved.unresolved, 0);
        let paused = complete_merge(&backend, &path, "ignored", resolved.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(paused.code, "sequencer_paused");
        assert!(
            paused.message.contains("已创建 1 个提交"),
            "{}",
            paused.message
        );
        assert!(
            paused.message.contains("无法继续应用"),
            "{}",
            paused.message
        );
        assert!(paused.message.contains("可以中止"), "{}", paused.message);
        assert!(paused.message.contains("不能跳过"), "{}", paused.message);
        assert!(!paused.message.contains("已继续还原"));
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%s"]), "Revert \"two\"");
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert!(repo.join(".git/sequencer/todo").exists());

        let session = merge_session(&backend, &path, paused.generation.unwrap(), 4)
            .await
            .unwrap();
        assert_eq!(session.operation, "revert");
        assert!(session.can_abort);
        assert!(!session.can_continue);
        assert!(
            session.note.contains("无法继续应用"),
            "{}",
            session.note
        );
        assert!(session.note.contains("中止"));
        let current = git_text(&repo, &["rev-parse", "HEAD"]);
        let blocked = revert_commits(
            &backend,
            &path,
            std::slice::from_ref(&two),
            &current,
            true,
            session.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "revert_in_progress");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), current);
        assert!(repo.join(".git/sequencer").exists());

        let preview = abort_merge(&backend, &path, false, blocked.generation.unwrap(), 6)
            .await
            .unwrap();
        assert!(!preview.wrote);
        assert!(preview.note.contains("取消不会写入"));
        let aborted = abort_merge(&backend, &path, true, preview.generation, 7)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert!(aborted.note.contains("还原"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert!(!repo.join(".git/sequencer").exists());
        assert_eq!(git_text(&repo, &["status", "--porcelain=v1"]), "");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "later-a\n");
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "base\n");
        assert_eq!(
            git_text(&repo, &["rev-list", "--count", &format!("{head}..HEAD")]),
            "0"
        );
    }

    #[tokio::test]
    async fn revert_abort_restores_head_index_worktree_and_keeps_stash() {
        let fixture = crate::test_support::git_fixture("revert-abort");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let (two, one, head) = init_revert_conflict(&repo);
        fs::write(repo.join("notes.txt"), "stashed\n").unwrap();
        git(&repo, &["add", "--", "notes.txt"]);
        git(&repo, &["stash", "push", "-m", "keep-me"]);
        let stashed = git_text(&repo, &["rev-parse", "stash@{0}"]);
        let path = repo_key(&repo);
        let started = revert_commits(
            &backend,
            &path,
            &[two.clone(), one.clone()],
            &head,
            true,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(started.conflicted);
        assert!(repo.join(".git/REVERT_HEAD").exists());
        // 模拟用户已开始编辑并暂存冲突结果。
        fs::write(repo.join("b.txt"), "partial\n").unwrap();
        git(&repo, &["add", "--", "b.txt"]);
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "b.txt");

        let preview = abort_merge(&backend, &path, false, started.generation, 2)
            .await
            .unwrap();
        assert!(!preview.wrote);
        assert!(preview.note.contains("取消不会写入"));
        assert!(preview.paths.iter().any(|item| item == "b.txt"));
        assert!(preview.stash_oids.iter().any(|oid| oid == &stashed));
        assert!(repo.join(".git/REVERT_HEAD").exists());

        let aborted = abort_merge(&backend, &path, true, preview.generation, 3)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert!(aborted.note.contains("还原"));
        assert!(!repo.join(".git/REVERT_HEAD").exists());
        assert!(!repo.join(".git/sequencer").exists());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(git_text(&repo, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "");
        assert_eq!(git_text(&repo, &["status", "--porcelain=v1"]), "");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "main-a\n");
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "main-b\n");
        assert_eq!(git_text(&repo, &["rev-parse", "stash@{0}"]), stashed);
        assert!(aborted.stash_oids.iter().any(|oid| oid == &stashed));
    }

    #[tokio::test]
    async fn amend_preview_returns_full_message_files_paths_and_token() {
        let fixture = crate::test_support::git_fixture("amend-preview");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let (_bare, head, _tree) = init_amend_repo(&repo);
        fs::write(repo.join("a.txt"), "staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        fs::write(repo.join("b.txt"), "unstaged\n").unwrap();
        fs::write(repo.join("c.txt"), "untracked\n").unwrap();
        let parent = git_text(&repo, &["rev-parse", "HEAD~1"]);
        let path = repo_key(&repo);
        let token = amend_token(&repo);

        let preview = amend_commit(
            &backend,
            &path,
            &head,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);
        assert_eq!(preview.code, "ok");
        assert!(!preview.wrote);
        assert_eq!(preview.head_oid.as_deref(), Some(head.as_str()));
        assert_eq!(preview.parent_oid.as_deref(), Some(parent.as_str()));
        assert_eq!(preview.summary, "subject line");
        assert_eq!(
            preview.message,
            "subject line\n\nbody line one\nbody line two"
        );
        assert!(!preview.message.contains('…'));
        assert_eq!(
            preview
                .files
                .iter()
                .map(|file| file.path.as_str())
                .collect::<Vec<_>>(),
            vec!["a.txt", "b.txt"]
        );
        assert_eq!(preview.staged_paths, vec!["a.txt".to_string()]);
        assert_eq!(preview.staged_token.as_deref(), Some(token.as_str()));
        assert!(preview.note.contains("没有发现这个提交"));
        assert!(preview.note.contains("不会推送"));
        // 预览不写 HEAD、索引或工作区。
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "a.txt");
        assert_eq!(
            git_text(&repo, &["status", "--porcelain=v1"])
                .lines()
                .count(),
            3
        );
    }

    #[tokio::test]
    async fn amend_message_only_keeps_tree_and_staged_index() {
        let fixture = crate::test_support::git_fixture("amend-message-only");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let (_bare, head, tree) = init_amend_repo(&repo);
        fs::write(repo.join("a.txt"), "staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        fs::write(repo.join("b.txt"), "unstaged\n").unwrap();
        fs::write(repo.join("c.txt"), "untracked\n").unwrap();
        let staged_before = git_bytes(&repo, &["diff", "--cached"]);
        let parent_before = git_text(&repo, &["rev-parse", "HEAD~1"]);
        let path = repo_key(&repo);
        let preview = amend_commit(
            &backend,
            &path,
            &head,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);

        let done = amend_commit(
            &backend,
            &path,
            &head,
            Some("rewritten subject\n\nrewritten body"),
            false,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert!(done.eligible);
        assert!(done.wrote);
        assert_eq!(done.code, "ok");
        let new_head = git_text(&repo, &["rev-parse", "HEAD"]);
        assert_ne!(new_head, head);
        assert_eq!(done.head_oid.as_deref(), Some(new_head.as_str()));
        assert_eq!(done.summary, "rewritten subject");
        assert_eq!(done.message, "rewritten subject\n\nrewritten body");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD^{tree}"]), tree);
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD~1"]), parent_before);
        assert_eq!(git_text(&repo, &["log", "-1", "--format=%B"]), "rewritten subject\n\nrewritten body");
        assert_eq!(git_bytes(&repo, &["diff", "--cached"]), staged_before);
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "a.txt");
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "unstaged\n");
        assert_eq!(fs::read_to_string(repo.join("c.txt")).unwrap(), "untracked\n");
        assert_eq!(done.staged_paths, vec!["a.txt".to_string()]);
        assert!(done.note.contains("保持不变"));
        assert!(done.note.contains("没有推送"));
        // 远程没有变化（本地新提交还没有推送）。
        let remote_tip = git_text(
            repo.parent().unwrap().join("remote.git").as_path(),
            &["rev-parse", "refs/heads/main"],
        );
        assert_eq!(remote_tip, git_text(&repo, &["rev-parse", "HEAD~1"]));
    }

    #[tokio::test]
    async fn amend_including_staged_forms_new_tree_without_adding_unstaged_or_untracked() {
        let fixture = crate::test_support::git_fixture("amend-staged");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let (_bare, head, tree) = init_amend_repo(&repo);
        fs::write(repo.join("a.txt"), "staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        fs::write(repo.join("b.txt"), "unstaged\n").unwrap();
        fs::write(repo.join("c.txt"), "untracked\n").unwrap();
        let path = repo_key(&repo);
        let preview = amend_commit(
            &backend,
            &path,
            &head,
            None,
            true,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);
        assert_eq!(preview.staged_paths, vec!["a.txt".to_string()]);

        // 说明不变，但明确纳入非空暂存改动：允许形成新树。
        let done = amend_commit(
            &backend,
            &path,
            &head,
            Some(&preview.message),
            true,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert!(done.wrote);
        let new_tree = git_text(&repo, &["rev-parse", "HEAD^{tree}"]);
        assert_ne!(new_tree, tree);
        assert_eq!(git_text(&repo, &["show", "HEAD:a.txt"]), "staged");
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "");
        assert!(done.staged_paths.is_empty());
        assert_eq!(done.staged_token.as_deref(), Some(amend_token(&repo).as_str()));
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "unstaged\n");
        assert_eq!(fs::read_to_string(repo.join("c.txt")).unwrap(), "untracked\n");
        assert_eq!(
            git_text(&repo, &["status", "--porcelain=v1"]),
            "M b.txt\n?? c.txt"
        );
        assert!(done.note.contains("纳入"));
    }

    #[tokio::test]
    async fn amend_root_keeps_tree_for_message_only_and_includes_staged_when_asked() {
        let fixture = crate::test_support::git_fixture("amend-root");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("remote.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "root\n").unwrap();
        fs::write(repo.join("b.txt"), "root\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "b.txt"]);
        git(&repo, &["commit", "-m", "root subject"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        fs::write(repo.join("a.txt"), "staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        let tree = git_text(&repo, &["rev-parse", "HEAD^{tree}"]);
        let path = repo_key(&repo);

        let preview = amend_commit(
            &backend,
            &path,
            &head,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);
        assert_eq!(preview.parent_oid, None);
        let only = amend_commit(
            &backend,
            &path,
            &head,
            Some("root rewritten"),
            false,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD^{tree}"]), tree);
        assert_eq!(git_text(&repo, &["rev-list", "--count", "HEAD"]), "1");
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "a.txt");
        assert_eq!(only.summary, "root rewritten");

        let second = amend_commit(
            &backend,
            &path,
            &only.head_oid.clone().unwrap(),
            Some("root with staged"),
            true,
            only.staged_token.as_deref(),
            true,
            only.generation,
            3,
        )
        .await
        .unwrap();
        assert_ne!(git_text(&repo, &["rev-parse", "HEAD^{tree}"]), tree);
        assert_eq!(git_text(&repo, &["show", "HEAD:a.txt"]), "staged");
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "");
        assert!(second.note.contains("纳入"));
    }

    #[tokio::test]
    async fn amend_lengths_multiline_and_invalid_message_boundaries() {
        let fixture = crate::test_support::git_fixture("amend-length");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let (_bare, _head, _tree) = init_amend_repo(&repo);
        let path = repo_key(&repo);
        // 超过 16 KiB 且远小于 64 KiB 的多行说明不被展示截断。
        let mut large = String::from("large subject\n\n");
        let mut index = 0;
        while large.chars().count() < 17 * 1024 {
            large.push_str(&format!("line {index} 0123456789abcdef\n"));
            index += 1;
        }
        assert!(large.chars().count() > 16 * 1024);
        assert!(large.chars().count() < crate::model::MAX_DRAFT_CHARS);
        fs::write(repo.join("message.txt"), &large).unwrap();
        fs::write(repo.join("a.txt"), "large\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-F", "message.txt"]);
        let large_head = git_text(&repo, &["rev-parse", "HEAD"]);
        let preview = amend_commit(
            &backend,
            &path,
            &large_head,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);
        assert_eq!(preview.message.trim(), large.trim());
        assert!(!preview.message.contains('…'));

        // 接受接近边界内的多行说明。
        let replacement = format!("{large}\nappended line");
        let done = amend_commit(
            &backend,
            &path,
            &large_head,
            Some(&replacement),
            false,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert!(done.wrote);
        assert_eq!(done.message, replacement.trim());

        // 接近 64 KiB 的说明经 stdin（-F -）写入，不再受 Windows 单个 -m 实参上限影响。
        let mut near_limit = String::from("near limit\n\n");
        while near_limit.chars().count() < 60 * 1024 {
            near_limit.push_str("0123456789abcdef\n");
        }
        assert!(near_limit.chars().count() < crate::model::MAX_DRAFT_CHARS);
        let current_head = done.head_oid.clone().unwrap();
        let near_preview = amend_commit(
            &backend,
            &path,
            &current_head,
            None,
            false,
            None,
            false,
            done.generation,
            4,
        )
        .await
        .unwrap();
        let done = amend_commit(
            &backend,
            &path,
            &current_head,
            Some(&near_limit),
            false,
            near_preview.staged_token.as_deref(),
            true,
            near_preview.generation,
            5,
        )
        .await
        .unwrap();
        assert!(done.wrote);
        assert_eq!(done.message, near_limit.trim());
        assert_eq!(
            git_text(&repo, &["log", "-1", "--format=%B"]).trim(),
            near_limit.trim()
        );

        // 超过 64 KiB 的说明在写入前拒绝，HEAD 不变。
        let too_large = "x".repeat(crate::model::MAX_DRAFT_CHARS + 1);
        let before = git_text(&repo, &["rev-parse", "HEAD"]);
        let rejected = amend_commit(
            &backend,
            &path,
            &before,
            Some(&too_large),
            false,
            done.staged_token.as_deref(),
            true,
            done.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(rejected.code, "message_too_large");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), before);

        // 恰好达到上限的字节长度可解码；多一个字符或非法 UTF-8 不可修订。
        let exact = vec![b'a'; crate::model::MAX_DRAFT_CHARS];
        assert_eq!(
            decode_amend_message(&exact).unwrap().chars().count(),
            crate::model::MAX_DRAFT_CHARS
        );
        let overflow = vec![b'a'; crate::model::MAX_DRAFT_CHARS + 1];
        assert_eq!(
            decode_amend_message(&overflow).unwrap_err().code,
            "amend_message_too_large"
        );
        assert_eq!(
            decode_amend_message(b"ok\n\xff").unwrap_err().code,
            "amend_message_unreadable"
        );
    }

    #[tokio::test]
    async fn amend_rejects_no_change_stale_head_stale_token_and_new_operation() {
        let fixture = crate::test_support::git_fixture("amend-stale");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let (_bare, head, _tree) = init_amend_repo(&repo);
        let path = repo_key(&repo);
        let preview = amend_commit(
            &backend,
            &path,
            &head,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);
        assert!(preview.staged_paths.is_empty());

        let unchanged = amend_commit(
            &backend,
            &path,
            &head,
            Some(&preview.message),
            false,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(unchanged.code, "amend_no_change");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        let unchanged_staged = amend_commit(
            &backend,
            &path,
            &head,
            Some(&preview.message),
            true,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(unchanged_staged.code, "amend_no_change");

        // 直接创建新提交后，过期 HEAD 被拒绝。
        fs::write(repo.join("a.txt"), "moved\n").unwrap();
        git(&repo, &["commit", "-am", "moved on"]);
        let moved = git_text(&repo, &["rev-parse", "HEAD"]);
        let stale_head = amend_commit(
            &backend,
            &path,
            &head,
            Some("new message"),
            false,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(stale_head.code, "amend_head_changed");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), moved);

        // 预览后暂存区变化，旧令牌不能确认（仅说明模式也必须一致）。
        let fresh = amend_commit(
            &backend,
            &path,
            &moved,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            5,
        )
        .await
        .unwrap();
        assert!(fresh.eligible, "{}", fresh.note);
        fs::write(repo.join("a.txt"), "late staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        let stale_token = amend_commit(
            &backend,
            &path,
            &moved,
            Some("rewritten after stage"),
            false,
            fresh.staged_token.as_deref(),
            true,
            fresh.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(stale_token.code, "amend_stale_index");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), moved);
        assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "a.txt");

        // 预览后出现进行中的操作，确认时被拒绝。
        let current = git_text(&repo, &["rev-parse", "HEAD"]);
        let quiet = amend_commit(
            &backend,
            &path,
            &current,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            7,
        )
        .await
        .unwrap();
        assert!(quiet.eligible, "{}", quiet.note);
        fs::write(repo.join(".git/MERGE_HEAD"), &current).unwrap();
        let in_progress = amend_commit(
            &backend,
            &path,
            &current,
            Some("blocked by operation"),
            false,
            quiet.staged_token.as_deref(),
            true,
            quiet.generation,
            8,
        )
        .await
        .unwrap_err();
        assert_eq!(in_progress.code, "amend_in_progress");
        fs::remove_file(repo.join(".git/MERGE_HEAD")).unwrap();
    }

    #[tokio::test]
    async fn amend_refuses_pushed_offline_unclear_and_rechecks_push_before_write() {
        let fixture = crate::test_support::git_fixture("amend-remote");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let bare = fixture.path().join("remote.git");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare"]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["push", "-u", "origin", "main"]);
        fs::write(repo.join("a.txt"), "next\n").unwrap();
        git(&repo, &["commit", "-am", "next"]);
        let next = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["push", "origin", "main"]);
        let path = repo_key(&repo);

        let pushed = amend_commit(
            &backend,
            &path,
            &next,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!pushed.eligible);
        assert_eq!(pushed.code, "amend_pushed");
        assert!(pushed.note.contains("未改写共享历史"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), next);

        // 预览通过后提交被推送到远程，确认必须再次核对并拒绝。
        fs::write(repo.join("a.txt"), "local only\n").unwrap();
        git(&repo, &["commit", "-am", "local only"]);
        let local = git_text(&repo, &["rev-parse", "HEAD"]);
        let preview = amend_commit(
            &backend,
            &path,
            &local,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            2,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);
        git(&repo, &["push", "origin", "main"]);
        let refused = amend_commit(
            &backend,
            &path,
            &local,
            Some("rewrite after push"),
            false,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(refused.code, "amend_pushed");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), local);

        // 多个远程时传播范围不明。
        let backup = fixture.path().join("backup.git");
        fs::create_dir_all(&backup).unwrap();
        git(&backup, &["init", "--bare"]);
        git(&repo, &["remote", "add", "backup", backup.to_str().unwrap()]);
        let unclear = amend_commit(
            &backend,
            &path,
            &local,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            4,
        )
        .await
        .unwrap();
        assert!(!unclear.eligible);
        assert_eq!(unclear.code, "amend_unclear");

        // 唯一远程不可访问时无法核对传播范围。
        git(&repo, &["remote", "remove", "backup"]);
        let missing = fixture.path().join("missing.git");
        git(
            &repo,
            &[
                "remote",
                "set-url",
                "origin",
                missing.to_str().unwrap(),
            ],
        );
        let offline = amend_commit(
            &backend,
            &path,
            &local,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            5,
        )
        .await
        .unwrap();
        assert!(!offline.eligible);
        assert_eq!(offline.code, "amend_offline");
    }

    #[tokio::test]
    async fn amend_refuses_detached_and_merge_head() {
        let fixture = crate::test_support::git_fixture("amend-shape");
        let backend = fixture.backend();
        let repo = fixture.repo("detached");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "--detach", &head]);
        let path = repo_key(&repo);
        let detached = amend_commit(
            &backend,
            &path,
            &head,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!detached.eligible);
        assert_eq!(detached.code, "amend_detached");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        git(&repo, &["checkout", "main"]);

        let merge_repo = fixture.repo("merge");
        git(&merge_repo, &["init", "-b", "main"]);
        fs::write(merge_repo.join("a.txt"), "base\n").unwrap();
        git(&merge_repo, &["add", "--", "a.txt"]);
        git(&merge_repo, &["commit", "-m", "base"]);
        git(&merge_repo, &["checkout", "-b", "feature"]);
        fs::write(merge_repo.join("b.txt"), "feature\n").unwrap();
        git(&merge_repo, &["add", "--", "b.txt"]);
        git(&merge_repo, &["commit", "-m", "feature"]);
        git(&merge_repo, &["checkout", "main"]);
        fs::write(merge_repo.join("c.txt"), "main\n").unwrap();
        git(&merge_repo, &["add", "--", "c.txt"]);
        git(&merge_repo, &["commit", "-m", "main"]);
        git(&merge_repo, &["merge", "--no-ff", "feature", "-m", "merge feature"]);
        let merge_head = git_text(&merge_repo, &["rev-parse", "HEAD"]);
        let merge_path = repo_key(&merge_repo);
        let merge = amend_commit(
            &backend,
            &merge_path,
            &merge_head,
            None,
            false,
            None,
            false,
            generation(&backend, &merge_repo),
            2,
        )
        .await
        .unwrap();
        assert!(!merge.eligible);
        assert_eq!(merge.code, "amend_merge");
        assert_eq!(merge.message, "merge feature");
        assert!(merge.files.iter().any(|file| file.path == "b.txt"));
        assert!(merge.staged_token.is_some());
        assert_eq!(git_text(&merge_repo, &["rev-parse", "HEAD"]), merge_head);
    }

    #[tokio::test]
    async fn amend_empty_branch_reports_no_commit() {
        let fixture = crate::test_support::git_fixture("amend-unborn");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let path = repo_key(&repo);
        let expected = "a".repeat(40);
        let preview = amend_commit(
            &backend,
            &path,
            &expected,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!preview.eligible);
        assert_eq!(preview.code, "amend_no_commit");
        assert!(preview.note.contains("还没有提交"), "{}", preview.note);

        let token = "b".repeat(64);
        let error = amend_commit(
            &backend,
            &path,
            &expected,
            Some("message"),
            false,
            Some(&token),
            true,
            generation(&backend, &repo),
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "amend_no_commit");
    }

    #[tokio::test]
    async fn amend_hook_identity_index_lock_and_invalid_message_keep_recoverable_state() {
        let fixture = crate::test_support::git_fixture("amend-failures");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        let (_bare, head, tree) = init_amend_repo(&repo);
        fs::write(repo.join("a.txt"), "staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        let staged_before = git_bytes(&repo, &["diff", "--cached"]);
        let path = repo_key(&repo);
        let preview = amend_commit(
            &backend,
            &path,
            &head,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(preview.eligible, "{}", preview.note);

        for (message, code) in [
            ("   ", "empty_message"),
            ("bad\0message", "invalid_message"),
            ("token=abcdef123456", "draft_secret"),
        ] {
            let rejected = amend_commit(
                &backend,
                &path,
                &head,
                Some(message),
                false,
                preview.staged_token.as_deref(),
                true,
                preview.generation,
                2,
            )
            .await
            .unwrap_err();
            assert_eq!(rejected.code, code);
            assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        }

        let hook = repo.join(".git/hooks/pre-commit");
        fs::write(&hook, "#!/bin/sh\necho amend hook refused >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = fs::metadata(&hook).unwrap().permissions();
            permissions.set_mode(0o755);
            fs::set_permissions(&hook, permissions).unwrap();
        }
        let hook_rejected = amend_commit(
            &backend,
            &path,
            &head,
            Some("hook blocked"),
            false,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(hook_rejected.code, "hook_rejected");
        assert!(hook_rejected.message.contains("修订草稿"));
        assert!(hook_rejected.message.contains("amend hook refused"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(git_bytes(&repo, &["diff", "--cached"]), staged_before);
        fs::remove_file(&hook).unwrap();

        let lock = repo.join(".git/index.lock");
        fs::write(&lock, "locked").unwrap();
        let locked = amend_commit(
            &backend,
            &path,
            &head,
            Some("lock blocked"),
            false,
            preview.staged_token.as_deref(),
            true,
            preview.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(locked.code, "index_lock");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        fs::remove_file(&lock).unwrap();

        // 去掉身份后提交无法创建，原 HEAD、树、暂存区与远程都不变。
        let anonymous = fixture.backend_with_extra_env(vec![
            (
                std::ffi::OsString::from("GIT_AUTHOR_NAME"),
                std::ffi::OsString::from(""),
            ),
            (
                std::ffi::OsString::from("GIT_AUTHOR_EMAIL"),
                std::ffi::OsString::from(""),
            ),
            (
                std::ffi::OsString::from("GIT_COMMITTER_NAME"),
                std::ffi::OsString::from(""),
            ),
            (
                std::ffi::OsString::from("GIT_COMMITTER_EMAIL"),
                std::ffi::OsString::from(""),
            ),
        ]);
        let anon_preview = amend_commit(
            &anonymous,
            &path,
            &head,
            None,
            false,
            None,
            false,
            generation(&anonymous, &repo),
            5,
        )
        .await
        .unwrap();
        assert!(anon_preview.eligible, "{}", anon_preview.note);
        let missing_identity = amend_commit(
            &anonymous,
            &path,
            &head,
            Some("no identity"),
            false,
            anon_preview.staged_token.as_deref(),
            true,
            anon_preview.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_identity.code, "identity_missing");
        assert!(missing_identity.message.contains("user.name"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD^{tree}"]), tree);
        assert_eq!(git_bytes(&repo, &["diff", "--cached"]), staged_before);
    }

    #[tokio::test]
    async fn amend_refuses_invalid_utf8_commit_message() {
        let fixture = crate::test_support::git_fixture("amend-invalid-utf8");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        let tree = git_text(&repo, &["rev-parse", "HEAD^{tree}"]);
        let parent = git_text(&repo, &["rev-parse", "HEAD"]);
        let mut raw = format!(
            "tree {tree}\nparent {parent}\nauthor Twiglane Test <twiglane-test@example.com> 1700000000 +0000\ncommitter Twiglane Test <twiglane-test@example.com> 1700000000 +0000\n\nsubject "
        )
        .into_bytes();
        raw.push(0xff);
        raw.push(b'\n');
        let oid = git_stdin(
            &repo,
            &["hash-object", "-t", "commit", "-w", "--stdin"],
            &raw,
        );
        git(&repo, &["update-ref", "refs/heads/main", &oid]);
        let path = repo_key(&repo);
        let preview = amend_commit(
            &backend,
            &path,
            &oid,
            None,
            false,
            None,
            false,
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(!preview.eligible);
        assert_eq!(preview.code, "amend_message_unreadable");
        assert!(preview.message.is_empty());
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), oid);
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD^{tree}"]), tree);
    }

    #[tokio::test]
    async fn reset_preview_and_branch_enforce_soft_mixed_hard_and_guards() {
        let fixture = crate::test_support::git_fixture("reset-protected");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "v1\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "first"]);
        let c1 = git_text(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("a.txt"), "v2\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "second"]);
        let c2 = git_text(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("a.txt"), "v3\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "third"]);
        let c3 = git_text(&repo, &["rev-parse", "HEAD"]);
        let path = repo_key(&repo);

        // Preview c1 from c3: 2 dropped commits, clean worktree.
        let preview = reset_preview(&backend, &path, &c1, generation(&backend, &repo), 1)
            .await
            .unwrap();
        assert!(preview.can_reset);
        assert_eq!(preview.branch.as_deref(), Some("main"));
        assert_eq!(preview.target, c1);
        assert_eq!(preview.dropped.len(), 2);
        assert!(!preview.has_dirty_tracked);

        // Soft reset to c2 keeps c3 changes staged.
        let soft = reset_branch(
            &backend,
            &path,
            &c2,
            ResetMode::Soft,
            "main",
            &c3,
            false,
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(soft.head_oid, c2);
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), c2);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "v3\n");
        assert!(soft
            .snapshot
            .files
            .iter()
            .any(|f| f.path == "a.txt" && f.staged == ChangeKind::Modified));

        // Mixed reset to c1 unstages changes while keeping worktree content.
        let mixed = reset_branch(
            &backend,
            &path,
            &c1,
            ResetMode::Mixed,
            "main",
            &c2,
            false,
            soft.generation,
            3,
        )
        .await
        .unwrap();
        assert_eq!(mixed.head_oid, c1);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "v3\n");
        assert!(mixed
            .snapshot
            .files
            .iter()
            .any(|f| f.path == "a.txt" && f.staged == ChangeKind::None && f.unstaged == ChangeKind::Modified));

        // Dirty --hard without confirm_dirty_hard is rejected in the write guard!
        let rejected = reset_branch(
            &backend,
            &path,
            &c1,
            ResetMode::Hard,
            "main",
            &c1,
            false,
            mixed.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(rejected.code, "dirty_hard_confirmation_required");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "v3\n");

        // Dirty --hard with confirm_dirty_hard=true discards tracked changes.
        let hard = reset_branch(
            &backend,
            &path,
            &c1,
            ResetMode::Hard,
            "main",
            &c1,
            true,
            rejected.generation.unwrap_or(mixed.generation),
            5,
        )
        .await
        .unwrap();
        assert_eq!(hard.head_oid, c1);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "v1\n");
        assert!(hard.snapshot.files.is_empty());

        // Mismatched expected_head is rejected without writing.
        let head_changed = reset_branch(
            &backend,
            &path,
            &c3,
            ResetMode::Mixed,
            "main",
            &c2,
            false,
            hard.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(head_changed.code, "reset_head_changed");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), c1);

        // Detached HEAD blocks both preview and write.
        git(&repo, &["checkout", "--detach", &c1]);
        let detached_gen = generation(&backend, &repo);
        let detached_preview = reset_preview(&backend, &path, &c1, detached_gen, 7)
            .await
            .unwrap();
        assert!(!detached_preview.can_reset);
        assert_eq!(detached_preview.blocker.as_deref(), Some("reset_detached"));
        let detached_err = reset_branch(
            &backend,
            &path,
            &c1,
            ResetMode::Mixed,
            "main",
            &c1,
            false,
            detached_preview.generation,
            8,
        )
        .await
        .unwrap_err();
        assert_eq!(detached_err.code, "reset_detached");
    }

    #[tokio::test]
    async fn squash_merge_supports_clean_flow_conflict_abort_with_stash_and_resolution() {
        let fixture = crate::test_support::git_fixture("merge-squash-flow");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        let base_oid = git_text(&repo, &["rev-parse", "HEAD"]);

        // Clean squash from feature branch: changes staged, HEAD unchanged, squash_message populated.
        git(&repo, &["checkout", "-b", "clean-feat"]);
        fs::write(repo.join("feat.txt"), "hello\n").unwrap();
        git(&repo, &["add", "--", "feat.txt"]);
        git(&repo, &["commit", "-m", "add feat"]);
        git(&repo, &["checkout", "main"]);

        let path = repo_key(&repo);
        let clean = start_merge(
            &backend,
            &path,
            "clean-feat",
            Some("main"),
            Some("squash"),
            generation(&backend, &repo),
            1,
        )
        .await
        .unwrap();
        assert!(clean.squashed);
        assert_eq!(clean.operation, "none");
        assert!(clean.squash_message.as_deref().unwrap_or("").contains("add feat"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), base_oid);
        assert!(clean
            .snapshot
            .files
            .iter()
            .any(|f| f.path == "feat.txt" && f.staged == ChangeKind::Added));

        // Reset clean squash back to base before testing conflicted squash.
        git(&repo, &["reset", "--hard", "HEAD"]);
        let _ = fs::remove_file(repo.join(".git/SQUASH_MSG"));

        // Create a pre-existing stash that must survive squash abort untouched.
        fs::write(repo.join("a.txt"), "stashed\n").unwrap();
        git(&repo, &["stash", "push", "-m", "keep-me"]);
        let stash_before = git_text(&repo, &["stash", "list", "--format=%H"]);

        // Create conflicting branch.
        git(&repo, &["checkout", "-b", "conflict-feat"]);
        fs::write(repo.join("a.txt"), "theirs\n").unwrap();
        git(&repo, &["commit", "-am", "theirs change"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("a.txt"), "ours\n").unwrap();
        git(&repo, &["commit", "-am", "ours change"]);
        let main_head = git_text(&repo, &["rev-parse", "HEAD"]);

        let conflicted = start_merge(
            &backend,
            &path,
            "conflict-feat",
            Some("main"),
            Some("squash"),
            generation(&backend, &repo),
            2,
        )
        .await
        .unwrap();
        assert!(!conflicted.squashed);
        assert_eq!(conflicted.operation, "squash");
        assert!(conflicted.can_abort);
        assert_eq!(conflicted.unresolved, 1);

        // Abort conflicted squash: restores worktree, removes SQUASH_MSG, preserves stash!
        let aborted = abort_merge(&backend, &path, true, conflicted.generation, 3)
            .await
            .unwrap();
        assert!(aborted.wrote);
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), main_head);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "ours\n");
        assert!(!repo.join(".git/SQUASH_MSG").exists());
        assert_eq!(git_text(&repo, &["stash", "list", "--format=%H"]), stash_before);

        // Start conflicted squash again and resolve the conflict using ours/text.
        let conflicted2 = start_merge(
            &backend,
            &path,
            "conflict-feat",
            Some("main"),
            Some("squash"),
            aborted.generation,
            4,
        )
        .await
        .unwrap();
        assert_eq!(conflicted2.operation, "squash");
        let resolved = resolve_conflict(
            &backend,
            &path,
            "a.txt",
            "text",
            Some("merged-content\n".to_string()),
            conflicted2.generation,
            5,
        )
        .await
        .unwrap();
        assert!(resolved.squashed);
        assert_eq!(resolved.operation, "none");
        assert_eq!(resolved.unresolved, 0);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "merged-content\n");
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), main_head);
    }

    #[test]
    fn resolve_helpers_normalize_paths_quote_index_info_and_handle_special_worktree_entries() {
        assert_eq!(git_index_path(Path::new("./dir/sub/file.go")), "dir/sub/file.go");
        let quoted = String::from_utf8(
            index_resolution_bytes("\"quoted\".txt", None, "100644", 64).unwrap(),
        )
        .unwrap();
        let zero64 = "0".repeat(64);
        assert!(quoted.contains(&format!("0 {zero64} 2\t\"\\\"quoted\\\".txt\"\n")));

        let fixture = crate::test_support::git_fixture("worktree-side-special");
        let dir = fixture.path().join("submod_dir");
        fs::create_dir_all(&dir).unwrap();
        let side = read_worktree_side(fixture.path(), Path::new("submod_dir"), 1024).unwrap();
        assert!(side.present);
        assert!(side_blocks_text(&side));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("missing-target", fixture.path().join("broken_link")).unwrap();
            let link_side =
                read_worktree_side(fixture.path(), Path::new("broken_link"), 1024).unwrap();
            assert!(link_side.present);
            assert!(side_blocks_text(&link_side));
        }
    }
}
