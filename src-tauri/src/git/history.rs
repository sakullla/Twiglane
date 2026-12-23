use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::error::AppError;
use crate::git::advice::{classify_problem, problem_error};
use crate::git::changes::response_from_diff;
use crate::git::command::{
    any_commit_command, cat_blob_command, cat_file_size_command, check_branch_command,
    commit_detail_command, commit_diff_command, commit_header_command, commit_numstat_command,
    commit_object_command, commit_signature_command, delete_branch_command, detach_at_command,
    diff_tree_command, history_details_command, history_log_command, ignored_files_command,
    line_history_command, local_branch_names_command, ls_files_command, ls_tree_entry_command,
    no_index_files_diff_command, ref_labels_command, reset_branch_command, rev_parse_command,
    show_current_branch_command, stash_apply_command,
    stash_branch_command, stash_drop_command, stash_list_command, stash_push_options_command,
    status_command, switch_command, task_diff_command, unpushed_tips_command,
    verify_branch_ref_command, verify_local_branch_command, HistoryLog, EMPTY_TREE_OID,
    HISTORY_PAGE_SIZE, LINE_HISTORY_MARKER,
};
use crate::git::gate::action_key;
use crate::git::ops::{
    canonical_existing, git_failure, repo_key, require_git, run_git, safe_relative,
    status_from_output, validate_input_path, Backend,
};
use crate::git::parse::parse_status;
use crate::git::patch::{
    apply_commit_numstat, first_file_diff, numstat_map, parse_diff, parse_numstat,
    parse_numstat_list, DIFF_PREVIEW_BYTES,
};
use crate::git::runner::{ProcessOutput, RealRunner};
use crate::git::schedule::{internal_request_id, CommandSpec, JobKind, WriteGuard};
use crate::model::{
    ChangeKind, CommitDetail, CommitFileChange, CommitSignature, DiffAlgorithm, DiffLine,
    FileHistoryPage, HistoryCommit, HistoryLabel, HistoryPage, LineHistory, LineHistoryEntry,
    ResetMode, ResolvedRevision, RestoreCommitFilePreview, RestoreCommitFileResult,
    StashApplyResult, StashBranchResult, StashCountResult, StashDetail, StashFileChange,
    StashOptions, StashPreview, StashRecord, StashRestoreFilePreview, StashRestoreFileResult,
    StashSaveResult, StashState, StatusSnapshot,
};
use crate::redact::contains_secret;

const MAX_QUERY_CHARS: usize = 200;
const MAX_STASH_MESSAGE_CHARS: usize = 8 * 1024;
const MAX_BODY_CHARS: usize = 16 * 1024;
const MAX_PREVIEW_PATHS: usize = 200;
const MAX_IGNORED_NAMES: usize = 20;
const MAX_LABELS: usize = 32;
const MAX_CONTAINING_BRANCHES: usize = 300;
#[allow(dead_code)]
const DEFAULT_LINE_HISTORY_LIMIT: u32 = 50;
#[allow(dead_code)]
const MAX_LINE_HISTORY_LIMIT: u32 = 200;

// 多提交浏览复用文件目录；按条目数和估算字节数淘汰，generation 变化后失效。
const COMMIT_FILES_CACHE_BYTES: usize = 8 * 1024 * 1024;
#[derive(Default)]
pub(crate) struct CommitFilesCache(Mutex<VecDeque<CachedCommitFiles>>);

struct CachedCommitFiles {
    root: PathBuf,
    oid: String,
    parent: Option<String>,
    generation: u64,
    files: Arc<Vec<CommitFileChange>>,
    bytes: usize,
}

#[derive(Debug, Clone)]
pub struct HistoryRequest {
    pub query: String,
    pub offset: u32,
    pub scope: String,
    pub author: String,
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub path: String,
}

impl Default for HistoryRequest {
    fn default() -> Self {
        Self {
            query: String::new(),
            offset: 0,
            scope: "current".to_string(),
            author: String::new(),
            since: None,
            until: None,
            path: String::new(),
        }
    }
}

/// R6：历史多分支叠加筛选的单次分支上限，避免命令行参数过长。
pub const MAX_HISTORY_SCOPE_BRANCHES: usize = 32;

/// R5 / R6 历史深度检索、拓扑筛选与多分支叠加扩展参数。
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryOptions {
    pub pickaxe: Option<String>,
    pub pickaxe_regex: bool,
    pub grep_regex: bool,
    pub case_sensitive: bool,
    pub first_parent: bool,
    pub no_merges: bool,
    /// R6：多分支叠加范围（本地或远程分支名 / 完整 `refs/heads/*` 或 `refs/remotes/*`，上限 32）。
    pub branches: Vec<String>,
}

pub async fn history_page(
    backend: &Backend,
    path: &str,
    request: &HistoryRequest,
    generation: u64,
    request_id: u64,
) -> Result<HistoryPage, AppError> {
    history_page_with_options(
        backend,
        path,
        request,
        &HistoryOptions::default(),
        generation,
        request_id,
    )
    .await
}

pub async fn history_page_with_options(
    backend: &Backend,
    path: &str,
    request: &HistoryRequest,
    options: &HistoryOptions,
    generation: u64,
    request_id: u64,
) -> Result<HistoryPage, AppError> {
    let root = repo_root(path)?;
    let mut resolved = resolve_history(request, options, None)?;
    let git = require_git(backend).await?;
    let generation = ensure_scope(backend, &root, &git.path, &mut resolved, generation, request_id).await?;
    let (mut commits, has_more, generation) = load_history_page(
        backend,
        &root,
        &git.path,
        &resolved,
        request.offset,
        false,
        generation,
    )
    .await?;
    let generation = if commits.is_empty() {
        generation
    } else {
        let (generation, labels) = load_labels(backend, &root, &git.path, generation, request_id).await?;
        attach_labels(&mut commits, &labels);
        generation
    };
    let meta = load_branch_meta(backend, &root, &git.path, generation).await?;
    let state = classify_history(
        backend,
        &root,
        &git.path,
        &resolved,
        request.offset,
        commits.is_empty(),
        false,
        meta.2,
    )
    .await?;
    Ok(HistoryPage {
        generation: state.0,
        query: resolved.query,
        offset: request.offset,
        page_size: HISTORY_PAGE_SIZE,
        has_more,
        state: state.1,
        commits,
        scope: resolved.scope_label,
        branches: meta.0,
        head: meta.1,
    })
}

pub async fn commit_detail(
    backend: &Backend,
    path: &str,
    oid: &str,
    parent: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<CommitDetail, AppError> {
    let root = repo_root(path)?;
    let oid = validate_oid(oid)?;
    let git = require_git(backend).await?;
    let (record, generation) = read_log(
        backend,
        &root,
        &git.path,
        generation,
        request_id,
        commit_detail_command(&git.path, &root, &oid),
    )
    .await?;
    let separator = record
        .iter()
        .position(|byte| *byte == 0)
        .ok_or_else(|| AppError::new("history_failed", "提交详情不完整，未修改仓库。"))?;
    let mut commits = parse_history_records(&record[..separator])?;
    let body = bounded_body(&record[separator + 1..])?;
    let Some(mut commit) = commits.pop() else {
        return Err(AppError::new(
            "commit_missing",
            "找不到这个提交，未改变当前分支、暂存区或工作区。",
        ));
    };
    if commit.oid != oid {
        return Err(AppError::new(
            "commit_missing",
            "找不到这个提交，未改变当前分支、暂存区或工作区。",
        ));
    }
    let (generation, labels) =
        load_labels(backend, &root, &git.path, generation, internal_request_id()).await?;
    attach_labels(std::slice::from_mut(&mut commit), &labels);
    let selected = choose_parent(&commit, parent)?;
    let (signature, generation) =
        load_signature(backend, &root, &git.path, &oid, generation).await?;
    let (files, generation) = load_commit_files(
        backend,
        &root,
        &git.path,
        &oid,
        selected.as_deref(),
        generation,
    )
    .await?;
    Ok(CommitDetail {
        generation,
        root: commit.parents.is_empty(),
        merge: commit.parents.len() > 1,
        selected_parent: selected,
        body,
        commit,
        files: files.as_ref().clone(),
        signature: Some(signature),
    })
}

/// 读取提交签名状态。先看提交对象头部有没有签名，只有带签名时才让 Git 调用校验程序。
/// 校验程序缺失或运行失败不影响详情本身，统一记为“无法验证”。
async fn load_signature(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: &str,
    generation: u64,
) -> Result<(CommitSignature, u64), AppError> {
    let (object, generation) = read_output(
        backend,
        root,
        generation,
        internal_request_id(),
        commit_object_command(git, root, oid),
    )
    .await?;
    if object.exit_code != 0 {
        return Ok((
            signature_result("unverifiable", None, None, "无法读取提交对象，未能检查签名。"),
            generation,
        ));
    }
    if !commit_has_signature(&object.stdout) {
        return Ok((
            signature_result("unsigned", None, None, "这个提交没有签名。"),
            generation,
        ));
    }
    let (output, generation) = read_output(
        backend,
        root,
        generation,
        internal_request_id(),
        commit_signature_command(git, root, oid),
    )
    .await?;
    if output.exit_code != 0 {
        return Ok((
            signature_result(
                "unverifiable",
                None,
                None,
                "提交带有签名，但 Git 无法运行签名校验。",
            ),
            generation,
        ));
    }
    Ok((parse_signature(&output.stdout), generation))
}

/// 提交对象头部（第一个空行之前）是否带 `gpgsig`/`gpgsig-sha256` 签名。
pub(crate) fn commit_has_signature(object: &[u8]) -> bool {
    let header_end = object
        .windows(2)
        .position(|pair| pair == b"\n\n")
        .unwrap_or(object.len());
    object[..header_end]
        .split(|byte| *byte == b'\n')
        .any(|line| line.starts_with(b"gpgsig ") || line.starts_with(b"gpgsig-sha256 "))
}

/// 把 `%G?%x1f%GS%x1f%GK%x1f%GF` 解析成签名状态。调用前已确认提交带签名。
pub(crate) fn parse_signature(bytes: &[u8]) -> CommitSignature {
    let text = String::from_utf8_lossy(bytes);
    let mut fields = text.trim_matches(['\n', '\r']).split('\u{1f}');
    let code = fields.next().unwrap_or("").trim().to_string();
    let signer = signature_field(fields.next());
    let key_id = signature_field(fields.next());
    let fingerprint = signature_field(fields.next());
    let key = fingerprint.or(key_id);
    let (status, note) = match code.as_str() {
        "G" => ("valid", "签名有效，签名者已受信任。"),
        "B" => (
            "invalid",
            "签名与提交内容不符：提交可能被篡改，或签名校验程序没有正常运行。",
        ),
        "R" => ("invalid", "签名所用密钥已被吊销。"),
        "U" => (
            "unverifiable",
            "签名完整，但签名者不在受信任列表中（gpg.ssh.allowedSignersFile 或 GPG 信任库）。",
        ),
        "X" => ("unverifiable", "签名已过期，无法确认当前有效。"),
        "Y" => ("unverifiable", "签名所用密钥已过期，无法确认当前有效。"),
        "E" => ("unverifiable", "无法校验签名：缺少对应公钥或签名校验程序。"),
        _ => (
            "unverifiable",
            "提交带有签名，但无法校验：未配置 gpg.ssh.allowedSignersFile，或签名格式不受支持。",
        ),
    };
    signature_result(status, signer, key, note)
}

fn signature_field(value: Option<&str>) -> Option<String> {
    let cleaned: String = value?
        .chars()
        .filter(|character| !character.is_control())
        .take(256)
        .collect();
    let cleaned = cleaned.trim().to_string();
    (!cleaned.is_empty()).then_some(cleaned)
}

fn signature_result(
    status: &str,
    signer: Option<String>,
    key: Option<String>,
    note: &str,
) -> CommitSignature {
    CommitSignature {
        status: status.to_string(),
        signer,
        key,
        note: note.to_string(),
    }
}

#[allow(dead_code, clippy::too_many_arguments)]
pub async fn commit_file_diff(
    backend: &Backend,
    path: &str,
    oid: &str,
    parent: Option<&str>,
    relative: &str,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
) -> Result<crate::model::DiffResponse, AppError> {
    commit_file_diff_with_options(
        backend,
        path,
        oid,
        parent,
        relative,
        generation,
        request_id,
        offset,
        limit,
        context,
        as_text,
        DiffAlgorithm::Myers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn commit_file_diff_with_options(
    backend: &Backend,
    path: &str,
    oid: &str,
    parent: Option<&str>,
    relative: &str,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
    algorithm: DiffAlgorithm,
) -> Result<crate::model::DiffResponse, AppError> {
    let root = repo_root(path)?;
    let oid = validate_oid(oid)?;
    let requested = safe_relative(relative)?;
    let git = require_git(backend).await?;
    let (header, generation) = read_log(
        backend,
        &root,
        &git.path,
        generation,
        request_id,
        commit_header_command(&git.path, &root, &oid),
    )
    .await?;
    let mut commits = parse_history_records(&header)?;
    let Some(commit) = commits.pop() else {
        return Err(AppError::new(
            "commit_missing",
            "找不到这个提交，未改变当前分支、暂存区或工作区。",
        ));
    };
    let selected = choose_parent(&commit, parent)?;
    diff_file_between(
        backend, &root, &git.path, oid, selected, relative, &requested, generation, offset, limit,
        context, as_text, algorithm,
    )
    .await
}

const RESTORE_BLOB_MAX_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
struct TreeEntryInfo {
    mode: String,
    kind: String,
    oid: String,
}

#[derive(Debug, Clone)]
struct RestorePlan {
    commit_oid: String,
    source_oid: String,
    mode: String,
    display_path: String,
    action: String,
    blob_oid: Option<String>,
    #[cfg_attr(not(unix), allow(dead_code))]
    executable: bool,
    worktree_exists: bool,
    worktree_dirty: bool,
    staged_dirty: bool,
    will_overwrite_worktree: bool,
    note: String,
}

fn validate_restore_relative(relative: &str) -> Result<(PathBuf, String), AppError> {
    let requested = safe_relative(relative)?;
    let mut parts = Vec::new();
    for component in requested.components() {
        match component {
            Component::Normal(name) => {
                let text = name.to_string_lossy();
                if text.eq_ignore_ascii_case(".git") {
                    return Err(AppError::new(
                        "invalid_path",
                        "不能访问或恢复 .git 目录下的路径。",
                    ));
                }
                parts.push(text.into_owned());
            }
            Component::CurDir => {}
            _ => {
                return Err(AppError::new(
                    "invalid_path",
                    "恢复路径必须留在仓库内部。",
                ));
            }
        }
    }
    if parts.is_empty() {
        return Err(AppError::new("invalid_path", "路径不能为空。"));
    }
    let normalized = parts.join("/");
    Ok((PathBuf::from(&normalized), normalized))
}

fn parse_ls_tree_entry(stdout: &[u8], expected_path: &str) -> Result<Option<TreeEntryInfo>, AppError> {
    let mut dir_prefix = String::with_capacity(expected_path.len() + 1);
    dir_prefix.push_str(expected_path);
    dir_prefix.push('/');
    for record in stdout.split(|byte| *byte == 0) {
        if record.is_empty() {
            continue;
        }
        let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let meta = std::str::from_utf8(&record[..tab]).map_err(|_| {
            AppError::new("history_parse", "无法解析历史树条目，未修改仓库。")
        })?;
        let entry_path = std::str::from_utf8(&record[tab + 1..]).map_err(|_| {
            AppError::new("history_encoding", "历史文件路径无法安全解析，未修改仓库。")
        })?;
        let mut fields = meta.split_whitespace();
        let mode = fields.next().unwrap_or("").to_string();
        let kind = fields.next().unwrap_or("").to_string();
        let oid = fields.next().unwrap_or("").to_ascii_lowercase();
        if entry_path == expected_path {
            return Ok(Some(TreeEntryInfo { mode, kind, oid }));
        }
        if entry_path.starts_with(&dir_prefix) {
            return Ok(Some(TreeEntryInfo {
                mode: "040000".to_string(),
                kind: "tree".to_string(),
                oid,
            }));
        }
    }
    Ok(None)
}

fn inspect_worktree_target(root: &Path, relative: &Path) -> Result<bool, AppError> {
    let mut current = root.to_path_buf();
    let components: Vec<_> = relative.components().collect();
    if components.is_empty() {
        return Err(AppError::new("invalid_path", "目标路径不能为空。"));
    }
    for component in &components[..components.len() - 1] {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(AppError::new(
                        "restore_unsupported_entry",
                        "目标路径经过符号链接，拒绝写入工作区。",
                    ));
                }
                if !meta.is_dir() {
                    return Err(AppError::new(
                        "restore_unsupported_entry",
                        "目标路径的父级不是目录，无法恢复该文件。",
                    ));
                }
                if current.join(".git").symlink_metadata().is_ok() {
                    return Err(AppError::new(
                        "restore_unsupported_entry",
                        "目标路径位于嵌套 Git 仓库内，拒绝恢复。",
                    ));
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => break,
            Err(error) => {
                return Err(AppError::new(
                    "path_unreadable",
                    format!("无法检查目标路径目录：{error}"),
                ));
            }
        }
    }
    let target = root.join(relative);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(AppError::new(
                    "restore_unsupported_entry",
                    "工作区当前目标为符号链接，不支持覆盖或删除。",
                ));
            }
            if meta.is_dir() {
                if target.join(".git").symlink_metadata().is_ok() {
                    return Err(AppError::new(
                        "restore_unsupported_entry",
                        "工作区当前目标为嵌套 Git 仓库，不支持恢复。",
                    ));
                }
                return Err(AppError::new(
                    "restore_unsupported_entry",
                    "工作区当前目标为目录，不支持作为普通文件恢复。",
                ));
            }
            if !meta.is_file() {
                return Err(AppError::new(
                    "restore_unsupported_entry",
                    "工作区当前目标为特殊文件，不支持恢复。",
                ));
            }
            Ok(true)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(AppError::new(
            "path_unreadable",
            format!("无法读取工作区目标文件状态：{error}"),
        )),
    }
}

fn validate_tree_entry_kind(entry: &TreeEntryInfo) -> Result<bool, AppError> {
    match (entry.mode.as_str(), entry.kind.as_str()) {
        ("100644", "blob") => Ok(false),
        ("100755", "blob") => Ok(true),
        ("160000", _) => Err(AppError::new(
            "restore_unsupported_entry",
            "不支持恢复子模块（gitlink）条目。",
        )),
        ("120000", _) => Err(AppError::new(
            "restore_unsupported_entry",
            "不支持恢复符号链接条目。",
        )),
        ("040000", _) | (_, "tree") => Err(AppError::new(
            "restore_unsupported_entry",
            "仅支持恢复普通文件，不支持目录条目。",
        )),
        _ => Err(AppError::new(
            "restore_unsupported_entry",
            "仅支持恢复普通文件，不支持该类型条目。",
        )),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_restore_plan(
    root: &Path,
    commit: &HistoryCommit,
    parent_oid: Option<&str>,
    mode: &str,
    requested: &Path,
    display: &str,
    snapshot: &StatusSnapshot,
    source_entry: Option<TreeEntryInfo>,
    commit_entry: Option<TreeEntryInfo>,
) -> Result<RestorePlan, AppError> {
    if snapshot.files.iter().any(|file| file.unmerged) {
        return Err(AppError::new(
            "restore_conflicted",
            "工作区存在未解决的冲突，不能恢复历史文件。请先解决冲突。",
        ));
    }
    let status_file = snapshot.files.iter().find(|file| file.path == display);
    if status_file.is_some_and(|file| file.submodule.is_some()) {
        return Err(AppError::new(
            "restore_unsupported_entry",
            "不支持恢复子模块（gitlink）条目。",
        ));
    }
    let source_oid = resolve_restore_source_oid(commit, parent_oid, mode)?;
    let (action, blob_oid, executable) = match source_entry {
        Some(entry) => {
            let executable = validate_tree_entry_kind(&entry)?;
            ("write".to_string(), Some(entry.oid), executable)
        }
        None => {
            if let Some(entry) = commit_entry {
                validate_tree_entry_kind(&entry)?;
            }
            ("delete".to_string(), None, false)
        }
    };
    let worktree_exists = inspect_worktree_target(root, requested)?;
    let worktree_dirty = status_file
        .is_some_and(|file| file.unstaged != ChangeKind::None || file.untracked);
    let staged_dirty = status_file.is_some_and(|file| file.staged != ChangeKind::None);
    let will_overwrite_worktree = worktree_exists;
    let short_source = &source_oid[..source_oid.len().min(7)];
    let note = if action == "write" {
        let mut text = format!(
            "将把 {display} 的工作区内容恢复为提交 {short_source} 中的版本（仅写工作区，不修改暂存区与 HEAD）。"
        );
        if worktree_dirty {
            text.push_str("注意：当前工作区对该文件有未提交修改，确认后将被覆盖。");
        }
        if staged_dirty {
            text.push_str("暂存区中的已有改动不会被覆盖或清空。");
        }
        text
    } else if worktree_exists {
        let mut text = format!(
            "提交 {short_source} 中不存在 {display}，确认后将从工作区删除该文件（不修改暂存区与 HEAD）。"
        );
        if worktree_dirty {
            text.push_str("注意：当前工作区对该文件有未提交修改，删除后无法从 Git 历史恢复未提交内容。");
        }
        text
    } else {
        format!(
            "提交 {short_source} 与当前工作区中均不存在 {display}；确认后工作区、暂存区与 HEAD 均保持不变。"
        )
    };
    Ok(RestorePlan {
        commit_oid: commit.oid.clone(),
        source_oid,
        mode: mode.to_string(),
        display_path: display.to_string(),
        action,
        blob_oid,
        executable,
        worktree_exists,
        worktree_dirty,
        staged_dirty,
        will_overwrite_worktree,
        note,
    })
}

fn resolve_restore_source_oid(
    commit: &HistoryCommit,
    parent_oid: Option<&str>,
    mode: &str,
) -> Result<String, AppError> {
    match mode {
        "at" => Ok(commit.oid.clone()),
        "before" => {
            if commit.parents.is_empty() {
                return Err(AppError::new(
                    "restore_no_parent",
                    "首个提交没有父提交，无法恢复到此提交之前。",
                ));
            }
            match parent_oid {
                Some(requested) => {
                    if !commit.parents.iter().any(|parent| parent == requested) {
                        return Err(AppError::new(
                            "invalid_revision",
                            "指定的父提交不属于该提交，未修改仓库。",
                        ));
                    }
                    Ok(requested.to_string())
                }
                None => Ok(commit.parents[0].clone()),
            }
        }
        _ => Err(AppError::new(
            "invalid_mode",
            "无效的历史文件恢复模式，仅支持 at 或 before。",
        )),
    }
}

/// R2：历史单文件恢复到工作区的只读预览（不写入磁盘、索引或 HEAD）。
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub async fn restore_commit_file_preview(
    backend: &Backend,
    path: &str,
    commit_oid: &str,
    parent_oid: Option<&str>,
    mode: &str,
    relative: &str,
    generation: u64,
    request_id: u64,
) -> Result<RestoreCommitFilePreview, AppError> {
    let root = repo_root(path)?;
    let commit_oid = validate_oid(commit_oid)?;
    let parent_oid = parent_oid
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(validate_oid)
        .transpose()?;
    let mode = match mode.trim() {
        "at" => "at",
        "before" => "before",
        _ => {
            return Err(AppError::new(
                "invalid_mode",
                "无效的历史文件恢复模式，仅支持 at 或 before。",
            ));
        }
    };
    let (requested, display) = validate_restore_relative(relative)?;
    let git = require_git(backend).await?;

    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let generation = snapshot.generation;
    let (header, generation) = read_log(
        backend,
        &root,
        &git.path,
        generation,
        internal_request_id(),
        commit_header_command(&git.path, &root, &commit_oid),
    )
    .await?;
    let mut commits = parse_history_records(&header)?;
    let Some(commit) = commits.pop() else {
        return Err(AppError::new(
            "commit_missing",
            "找不到这个提交，未修改仓库。",
        ));
    };
    let source_oid = resolve_restore_source_oid(&commit, parent_oid.as_deref(), mode)?;
    let (tree_out, generation) = read_output(
        backend,
        &root,
        generation,
        internal_request_id(),
        ls_tree_entry_command(&git.path, &root, &source_oid, &requested),
    )
    .await?;
    if tree_out.exit_code != 0 {
        return Err(git_failure(
            "history_failed",
            &tree_out,
            "无法读取目标历史提交中的文件条目。",
        ));
    }
    let source_entry = parse_ls_tree_entry(&tree_out.stdout, &display)?;
    let (commit_entry, generation) = if source_entry.is_none() && mode == "before" {
        let (commit_tree_out, generation) = read_output(
            backend,
            &root,
            generation,
            internal_request_id(),
            ls_tree_entry_command(&git.path, &root, &commit_oid, &requested),
        )
        .await?;
        if commit_tree_out.exit_code != 0 {
            return Err(git_failure(
                "history_failed",
                &commit_tree_out,
                "无法读取历史提交中的文件条目。",
            ));
        }
        (
            parse_ls_tree_entry(&commit_tree_out.stdout, &display)?,
            generation,
        )
    } else {
        (None, generation)
    };
    let plan = build_restore_plan(
        &root,
        &commit,
        parent_oid.as_deref(),
        mode,
        &requested,
        &display,
        &snapshot,
        source_entry,
        commit_entry,
    )?;
    Ok(RestoreCommitFilePreview {
        generation,
        commit_oid: plan.commit_oid,
        source_oid: plan.source_oid,
        mode: plan.mode,
        path: plan.display_path,
        action: plan.action,
        worktree_exists: plan.worktree_exists,
        worktree_dirty: plan.worktree_dirty,
        staged_dirty: plan.staged_dirty,
        will_overwrite_worktree: plan.will_overwrite_worktree,
        note: plan.note,
    })
}

/// R2：历史单文件恢复到工作区（仅写工作区，绝不改写暂存区索引或 HEAD）。
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub async fn restore_commit_file(
    backend: &Backend,
    path: &str,
    commit_oid: &str,
    parent_oid: Option<&str>,
    mode: &str,
    relative: &str,
    generation: u64,
    request_id: u64,
) -> Result<RestoreCommitFileResult, AppError> {
    let root = repo_root(path)?;
    let commit_oid = validate_oid(commit_oid)?;
    let parent_oid = parent_oid
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(validate_oid)
        .transpose()?;
    let mode = match mode.trim() {
        "at" => "at",
        "before" => "before",
        _ => {
            return Err(AppError::new(
                "invalid_mode",
                "无效的历史文件恢复模式，仅支持 at 或 before。",
            ));
        }
    };
    let (requested, display) = validate_restore_relative(relative)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("files", &repo_key(&root)))?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    let outcome = restore_commit_file_in_guard(
        &mut guard,
        backend,
        &git.path,
        &root,
        &commit_oid,
        parent_oid.as_deref(),
        mode,
        &requested,
        &display,
    )
    .await;
    let generation = guard.finish();
    let plan = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| {
        read_status(backend, &root, current, internal_request_id()).await
    })?;
    let short_source = &plan.source_oid[..plan.source_oid.len().min(7)];
    let note = if plan.action == "write" {
        format!("已将 {} 恢复为提交 {short_source} 中的版本（仅写工作区，暂存区与 HEAD 未变）。", plan.display_path)
    } else {
        format!("已按提交 {short_source} 状态从工作区移除 {}（暂存区与 HEAD 未变）。", plan.display_path)
    };
    Ok(RestoreCommitFileResult {
        generation: snapshot.generation,
        commit_oid: plan.commit_oid,
        source_oid: plan.source_oid,
        mode: plan.mode,
        path: plan.display_path,
        action: plan.action,
        note,
        snapshot,
    })
}

#[allow(clippy::too_many_arguments)]
async fn restore_commit_file_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    commit_oid: &str,
    parent_oid: Option<&str>,
    mode: &str,
    requested: &Path,
    display: &str,
) -> Result<RestorePlan, AppError> {
    ensure_no_index_lock(root)?;
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let (header_prog, header_args) = commit_header_command(git, root, commit_oid);
    let header_out = guard
        .run(CommandSpec {
            program: header_prog,
            args: header_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if header_out.exit_code != 0 {
        return Err(AppError::new("commit_missing", "找不到这个提交，未修改仓库。"));
    }
    let mut commits = parse_history_records(&header_out.stdout)?;
    let Some(commit) = commits.pop() else {
        return Err(AppError::new("commit_missing", "找不到这个提交，未修改仓库。"));
    };
    let source_oid = resolve_restore_source_oid(&commit, parent_oid, mode)?;
    let (tree_prog, tree_args) = ls_tree_entry_command(git, root, &source_oid, requested);
    let tree_out = guard
        .run(CommandSpec {
            program: tree_prog,
            args: tree_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if tree_out.exit_code != 0 {
        return Err(git_failure(
            "history_failed",
            &tree_out,
            "无法读取目标历史提交中的文件条目，未修改工作区。",
        ));
    }
    let source_entry = parse_ls_tree_entry(&tree_out.stdout, display)?;
    let commit_entry = if source_entry.is_none() && mode == "before" {
        let (c_prog, c_args) = ls_tree_entry_command(git, root, commit_oid, requested);
        let c_out = guard
            .run(CommandSpec {
                program: c_prog,
                args: c_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: false,
            })
            .await?;
        if c_out.exit_code != 0 {
            return Err(git_failure(
                "history_failed",
                &c_out,
                "无法读取历史提交中的文件条目，未修改工作区。",
            ));
        }
        parse_ls_tree_entry(&c_out.stdout, display)?
    } else {
        None
    };

    let plan = build_restore_plan(
        root,
        &commit,
        parent_oid,
        mode,
        requested,
        display,
        &snapshot,
        source_entry,
        commit_entry,
    )?;

    let target = root.join(requested);
    if plan.action == "write" {
        let Some(blob_oid) = plan.blob_oid.as_deref() else {
            return Err(AppError::new(
                "history_failed",
                "缺少历史文件内容标识，未写入工作区。",
            ));
        };
        let (blob_prog, blob_args) = cat_blob_command(git, root, blob_oid);
        let blob_out = guard
            .run(CommandSpec {
                program: blob_prog,
                args: blob_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: Some(RESTORE_BLOB_MAX_BYTES),
                writes: false,
            })
            .await?;
        if blob_out.exit_code != 0 {
            return Err(git_failure(
                "restore_failed",
                &blob_out,
                "读取历史文件内容失败，未修改工作区。",
            ));
        }
        // 写入前再次确认父级没有符号链接或嵌套仓库。
        inspect_worktree_target(root, requested)?;
        crate::atomic::atomic_write(&target, &blob_out.stdout).map_err(|error| {
            AppError::new(
                "restore_failed",
                format!("写入工作区文件失败：{error}"),
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perm = fs::Permissions::from_mode(if plan.executable { 0o755 } else { 0o644 });
            let _ = fs::set_permissions(&target, perm);
        }
        guard.mark_written();
    } else if plan.worktree_exists {
        inspect_worktree_target(root, requested)?;
        fs::remove_file(&target).map_err(|error| {
            AppError::new(
                "restore_failed",
                format!("从工作区删除文件失败：{error}"),
            )
        })?;
        guard.mark_written();
    }
    Ok(plan)
}

/// R2：只读对比「历史提交中的文件版本」与「当前工作区文件」（支持单侧缺失与二进制统计）。
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub async fn commit_worktree_file_diff(
    backend: &Backend,
    path: &str,
    commit_oid: &str,
    relative: &str,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
) -> Result<crate::model::DiffResponse, AppError> {
    commit_worktree_file_diff_with_options(
        backend,
        path,
        commit_oid,
        relative,
        generation,
        request_id,
        offset,
        limit,
        context,
        as_text,
        DiffAlgorithm::Myers,
    )
    .await
}

#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub async fn commit_worktree_file_diff_with_options(
    backend: &Backend,
    path: &str,
    commit_oid: &str,
    relative: &str,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
    algorithm: DiffAlgorithm,
) -> Result<crate::model::DiffResponse, AppError> {
    let root = repo_root(path)?;
    let commit_oid = validate_oid(commit_oid)?;
    let (requested, display) = validate_restore_relative(relative)?;
    let git = require_git(backend).await?;
    let context = context.min(crate::git::changes::FULL_FILE_CONTEXT);

    let generation =
        verify_commit_exists(backend, &root, &git.path, &commit_oid, generation, request_id)
            .await?;

    let (tree_out, generation) = read_output(
        backend,
        &root,
        generation,
        internal_request_id(),
        ls_tree_entry_command(&git.path, &root, &commit_oid, &requested),
    )
    .await?;
    if tree_out.exit_code != 0 {
        return Err(git_failure(
            "diff_failed",
            &tree_out,
            "无法读取历史提交中的文件信息。",
        ));
    }
    let commit_entry = parse_ls_tree_entry(&tree_out.stdout, &display)?;
    if commit_entry
        .as_ref()
        .is_some_and(|entry| entry.mode == "040000" || entry.kind == "tree")
    {
        return Err(AppError::new(
            "diff_failed",
            "无法对目录条目生成单文件工作区对比。",
        ));
    }
    let commit_exists = commit_entry.is_some();

    let worktree = inspect_worktree_diff_side(&root, &requested)?;

    if !commit_exists && worktree.is_nested_repo {
        return Err(AppError::new(
            "diff_failed",
            "目标为嵌套 Git 仓库目录，不支持与历史提交进行单文件工作区对比。",
        ));
    }

    if !commit_exists && !worktree.exists {
        let parsed = parse_diff(&[], false)?;
        let mut response = response_from_diff(
            generation,
            &display,
            false,
            &parsed,
            &[],
            None,
            (None, None),
            offset,
            limit,
        )?;
        response.summary = "该文件在所选历史提交与当前工作区中均不存在。".to_string();
        return Ok(response);
    }

    // 若历史提交存在普通文件、当前工作区也存在普通文件，但索引里未跟踪该路径
    //（例如后续提交删除了该文件，经工作区恢复或重建为未跟踪文件，或 `git rm --cached`），
    // `git diff <commit> -- <path>` 会忽略未入索引的工作区文件并误报整文件删除；
    // 此时改为提取历史 blob 到临时文件并用 `--no-index` 与工作区文件直接对比。
    let mut use_blob_no_index = false;
    let mut generation = generation;
    if commit_exists
        && worktree.is_regular_file
        && commit_entry.as_ref().is_some_and(|entry| {
            entry.kind == "blob" && matches!(entry.mode.as_str(), "100644" | "100755")
        })
    {
        let (ls_out, next_gen) = read_output(
            backend,
            &root,
            generation,
            internal_request_id(),
            ls_files_command(&git.path, &root, &requested),
        )
        .await?;
        generation = next_gen;
        if ls_out.exit_code == 0 && ls_out.stdout.is_empty() {
            use_blob_no_index = true;
        }
    }

    let output_limit = capture_limit(backend);
    let (raw_bytes, stdout_truncated, generation) = if use_blob_no_index {
        let entry = commit_entry.as_ref().expect("commit entry verified above");
        let (blob_prog, blob_args) = cat_blob_command(&git.path, &root, &entry.oid);
        let blob_sched = backend
            .scheduler
            .execute(crate::git::schedule::GitJob {
                repo_key: repo_key(&root),
                kind: JobKind::Read,
                request_id: internal_request_id(),
                generation,
                program: blob_prog,
                args: blob_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: Some(RESTORE_BLOB_MAX_BYTES),
                env: Vec::new(),
            })
            .await
            .map_err(history_limit)?;
        if blob_sched.output.exit_code != 0 {
            return Err(git_failure(
                "diff_failed",
                &blob_sched.output,
                "无法读取历史提交中的文件内容，未修改仓库。",
            ));
        }
        let mut tmp = tempfile::NamedTempFile::new().map_err(|error| {
            AppError::new(
                "diff_failed",
                format!("无法创建对比临时文件：{error}"),
            )
        })?;
        std::io::Write::write_all(&mut tmp, &blob_sched.output.stdout).map_err(|error| {
            AppError::new(
                "diff_failed",
                format!("无法写入对比临时文件：{error}"),
            )
        })?;
        let worktree_abs = root.join(&requested);
        let (program, args) = no_index_files_diff_command(
            &git.path,
            &root,
            tmp.path(),
            &worktree_abs,
            context,
            as_text,
            algorithm,
        );
        let scheduled = backend
            .scheduler
            .execute(crate::git::schedule::GitJob {
                repo_key: repo_key(&root),
                kind: JobKind::Read,
                request_id: internal_request_id(),
                generation: blob_sched.generation,
                program,
                args,
                stdin: None,
                truncate_stdout: true,
                output_limit: Some(output_limit),
                env: Vec::new(),
            })
            .await
            .map_err(history_limit)?;
        drop(tmp);
        if diff_failed(&scheduled.output) {
            return Err(git_failure(
                "diff_failed",
                &scheduled.output,
                "无法读取历史提交与当前工作区的差异，未修改仓库。",
            ));
        }
        let normalized = normalize_no_index_diff_headers(&scheduled.output.stdout, &display);
        (
            normalized,
            scheduled.output.stdout_truncated,
            scheduled.generation,
        )
    } else {
        let use_no_index = !commit_exists && worktree.exists;
        let paths = vec![requested.clone()];
        let (program, args) = task_diff_command(
            &git.path,
            &root,
            &commit_oid,
            &paths,
            use_no_index,
            context,
            as_text,
            algorithm,
        );
        let scheduled = backend
            .scheduler
            .execute(crate::git::schedule::GitJob {
                repo_key: repo_key(&root),
                kind: JobKind::Read,
                request_id: internal_request_id(),
                generation,
                program,
                args,
                stdin: None,
                truncate_stdout: true,
                output_limit: Some(output_limit),
                env: Vec::new(),
            })
            .await
            .map_err(history_limit)?;
        if diff_failed(&scheduled.output) {
            return Err(git_failure(
                "diff_failed",
                &scheduled.output,
                "无法读取历史提交与当前工作区的差异，未修改仓库。",
            ));
        }
        (
            scheduled.output.stdout,
            scheduled.output.stdout_truncated,
            scheduled.generation,
        )
    };
    let raw = first_file_diff(&raw_bytes);
    let truncated = stdout_truncated || raw.len() != raw_bytes.len();
    let parsed = if as_text {
        crate::git::patch::parse_diff_as_text(raw, truncated)?
    } else {
        parse_diff(raw, truncated)?
    };
    let sizes = if crate::git::changes::diff_is_binary(&parsed, None) {
        let old_size = match commit_entry.as_ref().filter(|entry| entry.kind == "blob") {
            Some(entry) => {
                let (size_out, _) = read_output(
                    backend,
                    &root,
                    generation,
                    internal_request_id(),
                    cat_file_size_command(&git.path, &root, &entry.oid),
                )
                .await?;
                if size_out.exit_code == 0 {
                    String::from_utf8_lossy(&size_out.stdout)
                        .trim()
                        .parse::<u64>()
                        .ok()
                } else {
                    None
                }
            }
            None => None,
        };
        (old_size, worktree.size)
    } else {
        (None, None)
    };
    let mut response = response_from_diff(
        generation,
        &display,
        false,
        &parsed,
        raw,
        None,
        sizes,
        offset,
        limit,
    )?;
    if raw.is_empty() {
        response.summary = if commit_exists && worktree.exists {
            "所选历史提交与当前工作区内容一致。".to_string()
        } else if !commit_exists && worktree.exists {
            "所选历史提交中不存在该文件，当前工作区为空文件。".to_string()
        } else {
            "所选历史提交存在该文件，但当前工作区中已不存在。".to_string()
        };
    }
    if !as_text && crate::git::preview::wants_preview(&display, raw) {
        response.preview = Some(crate::git::preview::PreviewSources {
            repository: root.to_string_lossy().into_owned(),
            old: commit_exists.then(|| crate::git::preview::PreviewSource {
                revision: commit_oid.clone(),
                path: display.clone(),
            }),
            new: worktree.exists.then(|| crate::git::preview::PreviewSource {
                revision: "worktree".into(),
                path: display.clone(),
            }),
        });
    }
    if crate::git::document::is_markdown(&display) {
        response.document = Some(crate::git::preview::PreviewSources {
            repository: root.to_string_lossy().into_owned(),
            old: commit_exists.then(|| crate::git::preview::PreviewSource {
                revision: commit_oid,
                path: display.clone(),
            }),
            new: worktree.exists.then(|| crate::git::preview::PreviewSource {
                revision: "worktree".into(),
                path: display,
            }),
        });
    }
    Ok(response)
}

#[derive(Debug, Clone, Copy, Default)]
struct WorktreeDiffSide {
    exists: bool,
    is_regular_file: bool,
    is_nested_repo: bool,
    size: Option<u64>,
}

fn normalize_no_index_diff_headers(raw: &[u8], display: &str) -> Vec<u8> {
    if raw.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(raw.len() + display.len() * 4);
    let mut offset = 0usize;
    while offset < raw.len() {
        let next_nl = raw[offset..].iter().position(|&byte| byte == b'\n');
        let line_end = match next_nl {
            Some(rel) => offset + rel + 1,
            None => raw.len(),
        };
        let line = &raw[offset..line_end];
        let trimmed = line.strip_suffix(b"\n").unwrap_or(line);
        let has_nl = line.ends_with(b"\n");
        if trimmed.starts_with(b"@@") {
            out.extend_from_slice(&raw[offset..]);
            break;
        } else if trimmed.starts_with(b"diff --git ") {
            out.extend_from_slice(format!("diff --git a/{display} b/{display}").as_bytes());
            if has_nl {
                out.push(b'\n');
            }
        } else if trimmed.starts_with(b"--- ") {
            out.extend_from_slice(format!("--- a/{display}").as_bytes());
            if has_nl {
                out.push(b'\n');
            }
        } else if trimmed.starts_with(b"+++ ") {
            out.extend_from_slice(format!("+++ b/{display}").as_bytes());
            if has_nl {
                out.push(b'\n');
            }
        } else if trimmed.starts_with(b"Binary files ") && trimmed.ends_with(b" differ") {
            out.extend_from_slice(
                format!("Binary files a/{display} and b/{display} differ").as_bytes(),
            );
            if has_nl {
                out.push(b'\n');
            }
        } else {
            out.extend_from_slice(line);
        }
        offset = line_end;
    }
    out
}

fn inspect_worktree_diff_side(root: &Path, relative: &Path) -> Result<WorktreeDiffSide, AppError> {
    let mut current = root.to_path_buf();
    let components: Vec<_> = relative.components().collect();
    for component in &components[..components.len().saturating_sub(1)] {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(AppError::new(
                    "invalid_path",
                    "路径经过符号链接，无法读取工作区文件。",
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Ok(WorktreeDiffSide::default());
            }
            Err(error) => {
                return Err(AppError::new(
                    "path_unreadable",
                    format!("无法检查工作区路径：{error}"),
                ));
            }
        }
    }
    let target = root.join(relative);
    match fs::symlink_metadata(&target) {
        Ok(meta) if meta.is_file() => Ok(WorktreeDiffSide {
            exists: true,
            is_regular_file: true,
            is_nested_repo: false,
            size: Some(meta.len()),
        }),
        Ok(meta) if meta.file_type().is_symlink() => Ok(WorktreeDiffSide {
            exists: true,
            is_regular_file: false,
            is_nested_repo: false,
            size: None,
        }),
        Ok(meta) if meta.is_dir() => {
            if target.join(".git").symlink_metadata().is_ok() {
                Ok(WorktreeDiffSide {
                    exists: true,
                    is_regular_file: false,
                    is_nested_repo: true,
                    size: None,
                })
            } else {
                Ok(WorktreeDiffSide::default())
            }
        }
        Ok(_) => Ok(WorktreeDiffSide::default()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(WorktreeDiffSide::default()),
        Err(error) => Err(AppError::new(
            "path_unreadable",
            format!("无法读取工作区文件状态：{error}"),
        )),
    }
}

/// 任意两个提交之间某个文件的差异（默认 `as_text = false`，供既有调用方保持签名兼容）。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn compare_file_diff(
    backend: &Backend,
    path: &str,
    base: &str,
    head: &str,
    relative: &str,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
) -> Result<crate::model::DiffResponse, AppError> {
    compare_file_diff_with_text(
        backend,
        path,
        base,
        head,
        relative,
        generation,
        request_id,
        offset,
        limit,
        context,
        false,
    )
    .await
}

/// R5：任意两个提交之间某个文件的差异，同时校验 `base` 与 `head` 并透传 `as_text`。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn compare_file_diff_with_text(
    backend: &Backend,
    path: &str,
    base: &str,
    head: &str,
    relative: &str,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
) -> Result<crate::model::DiffResponse, AppError> {
    compare_file_diff_with_options(
        backend,
        path,
        base,
        head,
        relative,
        generation,
        request_id,
        offset,
        limit,
        context,
        as_text,
        DiffAlgorithm::Myers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn compare_file_diff_with_options(
    backend: &Backend,
    path: &str,
    base: &str,
    head: &str,
    relative: &str,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
    algorithm: DiffAlgorithm,
) -> Result<crate::model::DiffResponse, AppError> {
    let root = repo_root(path)?;
    // 空起点按空树比较：历史多选的最早一个是首个提交时没有父提交。
    let base = if base.trim().is_empty() {
        EMPTY_TREE_OID.to_string()
    } else {
        validate_oid(base)?
    };
    let head = validate_oid(head)?;
    let requested = safe_relative(relative)?;
    let git = require_git(backend).await?;
    // 先确认两个提交都存在：同时作为本次读取的 generation 校验。
    let generation =
        verify_commit_exists(backend, &root, &git.path, &head, generation, request_id).await?;
    let generation = if base == EMPTY_TREE_OID {
        generation
    } else {
        verify_commit_exists(
            backend,
            &root,
            &git.path,
            &base,
            generation,
            internal_request_id(),
        )
        .await?
    };
    diff_file_between(
        backend,
        &root,
        &git.path,
        head,
        Some(base),
        relative,
        &requested,
        generation,
        offset,
        limit,
        context,
        as_text,
        algorithm,
    )
    .await
}

/// 任意两点之间的净文件清单：历史多选或任意两提交对比时只看净变更结果。
/// `base` 为 `None` 时按空树比较（最早所选是首个提交）。只读，不碰工作区与暂存区。
pub async fn compare_files(
    backend: &Backend,
    path: &str,
    base: Option<&str>,
    head: &str,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::CompareFiles, AppError> {
    let root = repo_root(path)?;
    let head = validate_oid(head)?;
    let base = match base.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(validate_oid(value)?),
        None => None,
    };
    // 没有起点时显式和空树比：`diff-tree --root` 对非根提交比的是它自己的父提交。
    let compare_base = base.clone().unwrap_or_else(|| EMPTY_TREE_OID.to_string());
    let git = require_git(backend).await?;
    let generation =
        verify_commit_exists(backend, &root, &git.path, &head, generation, request_id).await?;
    let generation = if compare_base == EMPTY_TREE_OID {
        generation
    } else {
        verify_commit_exists(
            backend,
            &root,
            &git.path,
            &compare_base,
            generation,
            internal_request_id(),
        )
        .await?
    };
    let (files, generation) =
        load_commit_files(backend, &root, &git.path, &head, Some(&compare_base), generation).await?;
    Ok(crate::model::CompareFiles {
        generation,
        base,
        head,
        files: files.as_ref().clone(),
    })
}

async fn verify_commit_exists(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: &str,
    generation: u64,
    request_id: u64,
) -> Result<u64, AppError> {
    let (header, generation) = read_log(
        backend,
        root,
        git,
        generation,
        request_id,
        commit_header_command(git, root, oid),
    )
    .await?;
    if parse_history_records(&header)?.is_empty() {
        return Err(AppError::new(
            "commit_missing",
            "找不到指定的提交，可能已被移动或清理，请重新选择。",
        ));
    }
    Ok(generation)
}

/// R5：将任意短/长提交 OID、分支名或标签解析为完整提交标识及摘要。
// T3 接入 Tauri IPC 与 remote-agent/v2 前仅由本模块测试调用。
#[allow(dead_code)]
pub async fn resolve_revision(
    backend: &Backend,
    path: &str,
    rev: &str,
    generation: u64,
    request_id: u64,
) -> Result<ResolvedRevision, AppError> {
    let root = repo_root(path)?;
    let input = validate_revision_input(rev)?;
    let git = require_git(backend).await?;
    let spec = format!("{input}^{{commit}}");
    let (output, generation) = read_output(
        backend,
        &root,
        generation,
        request_id,
        rev_parse_command(&git.path, &root, &spec),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(AppError::new(
            "commit_missing",
            "找不到对应的提交，请检查提交哈希或引用名称。",
        )
        .with_generation(generation));
    }
    let oid = validate_oid(&normalized_oid(&output.stdout)).map_err(|_| {
        AppError::new(
            "commit_missing",
            "找不到对应的提交，请检查提交哈希或引用名称。",
        )
        .with_generation(generation)
    })?;
    let (header, generation) = read_log(
        backend,
        &root,
        &git.path,
        generation,
        internal_request_id(),
        commit_header_command(&git.path, &root, &oid),
    )
    .await?;
    let mut commits = parse_history_records(&header)?;
    let Some(commit) = commits.pop() else {
        return Err(AppError::new(
            "commit_missing",
            "找不到对应的提交，请检查提交哈希或引用名称。",
        )
        .with_generation(generation));
    };
    Ok(ResolvedRevision {
        generation,
        input,
        oid: commit.oid,
        summary: commit.summary,
        author_name: commit.author_name,
        authored_at: commit.authored_at,
    })
}

/// R5：按选区行范围执行 `git log -L <start>,<end>:<file>`，返回影响该代码区间的历史提交及片段差异。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn line_history(
    backend: &Backend,
    path: &str,
    file_path: &str,
    start_line: u32,
    end_line: u32,
    rev: Option<&str>,
    limit: Option<u32>,
    generation: u64,
    request_id: u64,
) -> Result<LineHistory, AppError> {
    let root = repo_root(path)?;
    let relative = safe_relative(file_path)?;
    if start_line == 0 || end_line < start_line {
        return Err(AppError::new(
            "invalid_range",
            "选区行号范围无效（起始行须大于等于 1 且不大于结束行）。",
        ));
    }
    let limit = limit
        .unwrap_or(DEFAULT_LINE_HISTORY_LIMIT)
        .clamp(1, MAX_LINE_HISTORY_LIMIT);
    let git = require_git(backend).await?;
    let (resolved_rev, generation) = match rev.map(str::trim).filter(|value| !value.is_empty()) {
        Some(raw) => {
            let input = validate_revision_input(raw)?;
            let spec = format!("{input}^{{commit}}");
            let (output, next_gen) = read_output(
                backend,
                &root,
                generation,
                request_id,
                rev_parse_command(&git.path, &root, &spec),
            )
            .await?;
            if output.exit_code != 0 {
                return Err(AppError::new(
                    "commit_missing",
                    "找不到指定的提交，无法读取行历史。",
                )
                .with_generation(next_gen));
            }
            let oid = validate_oid(&normalized_oid(&output.stdout)).map_err(|_| {
                AppError::new("commit_missing", "找不到指定的提交，无法读取行历史。")
                    .with_generation(next_gen)
            })?;
            (Some(oid), next_gen)
        }
        None => (None, generation),
    };
    let fetch_id = if resolved_rev.is_some() {
        internal_request_id()
    } else {
        request_id
    };
    let (output, generation) = read_output(
        backend,
        &root,
        generation,
        fetch_id,
        line_history_command(
            &git.path,
            &root,
            &relative,
            start_line,
            end_line,
            resolved_rev.as_deref(),
            limit.saturating_add(1),
        ),
    )
    .await?;
    if output.exit_code != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        if stderr.contains("does not have any commits") && resolved_rev.is_none() {
            return Ok(LineHistory {
                generation,
                path: file_path.to_string(),
                start_line,
                end_line,
                rev: None,
                entries: Vec::new(),
                has_more: false,
            });
        }
        if (stderr.contains("has only") && stderr.contains("lines"))
            || stderr.contains("invalid line range")
            || stderr.contains("empty range")
        {
            return Err(AppError::new(
                "invalid_range",
                "选区行号超出文件范围，请重新选择有效行号。",
            )
            .with_generation(generation));
        }
        if stderr.contains("there is no path") && stderr.contains("in the commit") {
            return Err(AppError::new(
                "path_missing",
                "目标提交中不存在该文件，无法读取行历史。",
            )
            .with_generation(generation));
        }
        if stderr.contains("bad object")
            || stderr.contains("unknown revision")
            || stderr.contains("ambiguous argument")
            || stderr.contains("not a valid object name")
        {
            return Err(AppError::new(
                "commit_missing",
                "找不到指定的提交，无法读取行历史。",
            )
            .with_generation(generation));
        }
        return Err(git_failure(
            "line_history_failed",
            &output,
            "无法读取选中行的提交历史，未修改仓库。",
        )
        .with_generation(generation));
    }
    let mut entries = parse_line_history(&output.stdout, file_path)?;
    let has_more = entries.len() > limit as usize;
    entries.truncate(limit as usize);
    Ok(LineHistory {
        generation,
        path: file_path.to_string(),
        start_line,
        end_line,
        rev: resolved_rev,
        entries,
        has_more,
    })
}

/// 包含这个提交的本地与远程分支；当前检出的分支排在最前。
pub async fn commit_branches(
    backend: &Backend,
    path: &str,
    oid: &str,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::CommitBranches, AppError> {
    let root = repo_root(path)?;
    let oid = validate_oid(oid)?;
    let git = require_git(backend).await?;
    let (output, generation) = read_output(
        backend,
        &root,
        generation,
        request_id,
        crate::git::command::branches_containing_command(&git.path, &root, &oid),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "history_failed",
            &output,
            "无法读取包含这个提交的分支，未修改仓库。",
        ));
    }
    let (head, generation) = read_output(
        backend,
        &root,
        generation,
        internal_request_id(),
        show_current_branch_command(&git.path, &root),
    )
    .await?;
    let current = String::from_utf8_lossy(&head.stdout).trim().to_string();
    let current = (head.exit_code == 0 && !current.is_empty()).then_some(current);
    let mut branches = parse_containing_refs(&output.stdout, current.as_deref());
    let total = u32::try_from(branches.len()).unwrap_or(u32::MAX);
    branches.truncate(MAX_CONTAINING_BRANCHES);
    Ok(crate::model::CommitBranches {
        generation,
        oid,
        branches,
        total,
        current,
    })
}

fn parse_containing_refs(bytes: &[u8], current: Option<&str>) -> Vec<crate::model::ContainingBranch> {
    let text = String::from_utf8_lossy(bytes);
    let mut branches: Vec<crate::model::ContainingBranch> = text
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            if let Some(name) = line.strip_prefix("refs/heads/") {
                return Some(crate::model::ContainingBranch {
                    name: name.to_string(),
                    remote: false,
                    current: Some(name) == current,
                });
            }
            let name = line.strip_prefix("refs/remotes/")?;
            // origin/HEAD 只是指向默认分支的别名，列出来是重复的。
            if name.ends_with("/HEAD") {
                return None;
            }
            Some(crate::model::ContainingBranch { name: name.to_string(), remote: true, current: false })
        })
        .collect();
    branches.sort_by(|a, b| b.current.cmp(&a.current).then(a.remote.cmp(&b.remote)).then(a.name.cmp(&b.name)));
    branches
}

#[allow(clippy::too_many_arguments)]
async fn diff_file_between(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: String,
    selected: Option<String>,
    relative: &str,
    requested: &Path,
    generation: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
    algorithm: DiffAlgorithm,
) -> Result<crate::model::DiffResponse, AppError> {
    let context = context.min(crate::git::changes::FULL_FILE_CONTEXT);
    let (files, generation) = load_commit_files(
        backend,
        root,
        git,
        &oid,
        selected.as_deref(),
        generation,
    )
    .await?;
    let Some(file) = files.iter().find(|file| file.path == relative) else {
        return Err(AppError::new(
            "file_missing",
            "这个提交没有该文件的变化，未修改仓库。",
        ));
    };
    let parent_oid = selected.as_deref().unwrap_or(EMPTY_TREE_OID);
    let paths = diff_paths(file, requested)?;
    let (program, args) =
        commit_diff_command(git, root, parent_oid, &oid, &paths, context, as_text, algorithm);
    let key = super::diff_cache::DiffCacheKey {
        root: root.to_path_buf(),
        program: program.clone(),
        args: args.clone(),
        generation,
        output_limit: capture_limit(backend),
        as_text,
    };
    let cached = backend
        .scheduler
        .read_session(
            &repo_key(root),
            internal_request_id(),
            generation,
            |_| async {
                if let Some(cached) = backend.history_diffs.get(&key) {
                    return Ok(cached);
                }
                let scheduled = backend
                    .scheduler
                    .execute(crate::git::schedule::GitJob {
                        repo_key: repo_key(root),
                        kind: JobKind::Read,
                        request_id: internal_request_id(),
                        generation,
                        program,
                        args,
                        stdin: None,
                        truncate_stdout: true,
                        output_limit: Some(key.output_limit),
                        env: Vec::new(),
                    })
                    .await
                    .map_err(history_limit)?;
                if diff_failed(&scheduled.output) {
                    return Err(git_failure(
                        "diff_failed",
                        &scheduled.output,
                        "无法读取这次提交的差异，未修改仓库。",
                    ));
                }
                let mut raw = scheduled.output.stdout;
                let length = first_file_diff(&raw).len();
                let truncated = scheduled.output.stdout_truncated || length != raw.len();
                raw.truncate(length);
                let parsed = if as_text {
                    crate::git::patch::parse_diff_as_text(&raw, truncated)?
                } else {
                    parse_diff(&raw, truncated)?
                };
                let cached = Arc::new(super::diff_cache::CachedDiff { raw, parsed });
                backend.history_diffs.insert(key, Arc::clone(&cached));
                Ok(cached)
            },
        )
        .await?;
    let raw = cached.raw.as_slice();
    let parsed = &cached.parsed;
    // 文件目录已按仓库、提交、父提交和 generation 缓存完整统计。
    // 切换文件或继续读取差异时直接复用；目录统计失败时仍可单独补读。
    // 按文本查看时目录把它记成二进制，只用这份文本差异里数到的行数。
    let counts = if as_text {
        None
    } else if file.binary {
        Some((None, None))
    } else if let (Some(additions), Some(deletions)) = (file.additions, file.deletions) {
        Some((Some(additions), Some(deletions)))
    } else {
        commit_numstat(backend, git, root, parent_oid, &oid, &paths, generation).await?
    };
    let sizes = if crate::git::changes::diff_is_binary(parsed, counts) {
        (file.old_size, file.new_size)
    } else {
        (None, None)
    };
    let mut response = response_from_diff(
        generation, relative, false, parsed, raw, counts, sizes, offset, limit,
    )?;
    let preview_wanted = !as_text
        && (crate::git::preview::wants_preview(relative, raw)
            || file
                .original_path
                .as_deref()
                .is_some_and(|origin| crate::git::preview::wants_preview(origin, raw)));
    if preview_wanted {
        // 提交文件状态是 "added"/"deleted"/"renamed" 这样的名称（见 parse_name_status）；
        // 新增与空树对比没有旧版本侧，删除没有新版本侧，绝不伪造不存在的一侧来源。
        let old = if file.status == "added" || selected.as_deref() == Some(EMPTY_TREE_OID) {
            None
        } else {
            selected.as_ref().map(|revision| crate::git::preview::PreviewSource {
                revision: revision.clone(),
                path: file.original_path.as_deref().unwrap_or(relative).into(),
            })
        };
        let new = (file.status != "deleted").then(|| crate::git::preview::PreviewSource {
            revision: oid.clone(),
            path: relative.into(),
        });
        response.preview = Some(crate::git::preview::PreviewSources {
            repository: root.to_string_lossy().into_owned(),
            old,
            new,
        });
    }
    if crate::git::document::is_markdown(relative) || file.original_path.as_deref().is_some_and(crate::git::document::is_markdown) {
        // 提交文件状态是 "added"/"deleted"/"renamed" 这样的名称（见 parse_name_status），
        // 不是 diff 首字母；新增没有父提交侧，删除没有提交侧，都不提供正文来源。
        let old = if file.status == "added" || selected.as_deref() == Some(EMPTY_TREE_OID) {
            None
        } else {
            selected.map(|revision| crate::git::preview::PreviewSource {
                revision,
                path: file.original_path.as_deref().unwrap_or(relative).into(),
            })
        };
        let new = (file.status != "deleted").then(|| crate::git::preview::PreviewSource { revision: oid, path: relative.into() });
        response.document = Some(crate::git::preview::PreviewSources {
            repository: root.to_string_lossy().into_owned(),
            old,
            new,
        });
    }
    Ok(response)
}

pub async fn file_history(
    backend: &Backend,
    path: &str,
    relative: &str,
    request: &HistoryRequest,
    generation: u64,
    request_id: u64,
) -> Result<FileHistoryPage, AppError> {
    file_history_with_options(
        backend,
        path,
        relative,
        request,
        &HistoryOptions::default(),
        generation,
        request_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn file_history_with_options(
    backend: &Backend,
    path: &str,
    relative: &str,
    request: &HistoryRequest,
    options: &HistoryOptions,
    generation: u64,
    request_id: u64,
) -> Result<FileHistoryPage, AppError> {
    let root = repo_root(path)?;
    let relative_path = safe_relative(relative)?;
    let mut resolved = resolve_history(request, options, Some(relative_path))?;
    let git = require_git(backend).await?;
    let generation = ensure_scope(backend, &root, &git.path, &mut resolved, generation, request_id).await?;
    let (mut commits, has_more, generation) = load_history_page(
        backend,
        &root,
        &git.path,
        &resolved,
        request.offset,
        true,
        generation,
    )
    .await?;
    // 上一页已经报告还有更早提交时，调用方才会带 offset。空页是读取中断，不是历史结束。
    if request.offset > 0 && commits.is_empty() {
        return Err(AppError::new(
            "history_incomplete",
            "还有更早的提交，但这一页没有读到。未修改仓库。",
        )
        .with_generation(generation));
    }
    let generation = if commits.is_empty() {
        generation
    } else {
        let (generation, labels) =
            load_labels(backend, &root, &git.path, generation, internal_request_id()).await?;
        attach_labels(&mut commits, &labels);
        generation
    };
    let meta = load_branch_meta(backend, &root, &git.path, generation).await?;
    let state = classify_history(
        backend,
        &root,
        &git.path,
        &resolved,
        request.offset,
        commits.is_empty(),
        true,
        meta.2,
    )
    .await?;
    Ok(FileHistoryPage {
        generation: state.0,
        path: relative.to_string(),
        offset: request.offset,
        page_size: HISTORY_PAGE_SIZE,
        has_more,
        state: state.1,
        commits,
        scope: resolved.scope_label,
        branches: meta.0,
        head: meta.1,
    })
}

pub async fn stash_state(
    backend: &Backend,
    path: &str,
    include_untracked: bool,
    generation: u64,
    request_id: u64,
) -> Result<StashState, AppError> {
    stash_state_with_options(
        backend,
        path,
        &StashOptions {
            include_untracked,
            ..Default::default()
        },
        generation,
        request_id,
    )
    .await
}

/// R3：支持局部路径、`--staged` 与 `--keep-index` 的临时保存状态与范围预览。
#[allow(dead_code)]
pub async fn stash_state_with_options(
    backend: &Backend,
    path: &str,
    options: &StashOptions,
    generation: u64,
    request_id: u64,
) -> Result<StashState, AppError> {
    let options = validate_stash_options(options)?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    load_stash_state(backend, &root, &git.path, &options, generation, request_id).await
}

pub async fn save_stash(
    backend: &Backend,
    path: &str,
    include_untracked: bool,
    message: &str,
    generation: u64,
    request_id: u64,
) -> Result<StashSaveResult, AppError> {
    save_stash_with_options(
        backend,
        path,
        &StashOptions {
            include_untracked,
            ..Default::default()
        },
        message,
        generation,
        request_id,
    )
    .await
}

/// R3：支持局部路径（`:(literal)`）、`--staged` 与 `--keep-index` 的临时保存写入。
#[allow(dead_code)]
pub async fn save_stash_with_options(
    backend: &Backend,
    path: &str,
    options: &StashOptions,
    message: &str,
    generation: u64,
    request_id: u64,
) -> Result<StashSaveResult, AppError> {
    let options = validate_stash_options(options)?;
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let message = normalize_stash_message(message)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("stash", &repo_key(&root)))?;
    let mut guard = stash_lock(backend, &root, generation, request_id).await?;
    let outcome = save_in_guard(
        &mut guard,
        backend,
        &git.path,
        &root,
        &options,
        message.as_deref(),
    )
    .await;
    let generation = guard.finish();
    let (before, pushed) = outcome.map_err(|error| attach_generation(error, generation))?;
    if pushed.exit_code != 0 {
        let text = command_text(&pushed).to_ascii_lowercase();
        if options.staged_only
            && (text.contains("unknown option") || text.contains("usage: git stash"))
        {
            return Err(AppError::new(
                "git_unsupported",
                "当前系统 Git 版本不支持 --staged（需要 Git 2.35 或更高版本），未保存改动。",
            )
            .with_generation(generation));
        }
        if text.contains("no local changes") {
            return Err(AppError::new("stash_empty", before.summary).with_generation(generation));
        }
        return Err(
            git_failure("stash_failed", &pushed, "没有保存改动，工作区保持原样。")
                .with_generation(generation),
        );
    }
    let refresh_options = StashOptions {
        include_untracked: options.include_untracked,
        ..Default::default()
    };
    let state = settle_read!(backend, &root, generation, |current| load_stash_state(
        backend,
        &root,
        &git.path,
        &refresh_options,
        current,
        internal_request_id(),
    )
    .await)?;
    let oid = state
        .records
        .first()
        .map(|record| record.oid.clone())
        .ok_or_else(|| {
            AppError::new("stash_failed", "保存命令已结束，但没有找到新的记录。")
                .with_generation(generation)
        })?;
    let note = format!("已按保存前的范围完成临时保存。{}", before.summary);
    Ok(StashSaveResult { oid, note, state })
}

/// R3：从指定 Stash 记录新建分支并切换应用（`git stash branch <branch> stash@{index}`）。
#[allow(dead_code)]
pub async fn stash_branch(
    backend: &Backend,
    path: &str,
    oid: &str,
    branch_name: &str,
    generation: u64,
    request_id: u64,
) -> Result<StashBranchResult, AppError> {
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let oid = validate_oid(oid)?;
    let branch_name = validate_stash_branch_name(branch_name)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("stash", &repo_key(&root)))?;
    let mut guard = stash_lock(backend, &root, generation, request_id).await?;
    let outcome =
        stash_branch_in_guard(&mut guard, backend, &git.path, &root, &oid, &branch_name).await;
    let generation = guard.finish();
    let result = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id(),
    )
    .await)?;
    let note = if result.conflicted {
        format!(
            "已创建并切换到分支 {branch_name}，但应用临时保存时发生冲突，原临时保存记录已保留。请在改动视图处理冲突。"
        )
    } else if result.kept {
        format!("已创建并切换到分支 {branch_name}，临时保存记录仍保留。")
    } else {
        format!("已从临时保存创建并切换到分支 {branch_name}，原临时保存记录已按 Git 语义移除。")
    };
    Ok(StashBranchResult {
        generation: snapshot.generation,
        oid,
        branch: branch_name,
        kept: result.kept,
        conflicted: result.conflicted,
        conflict_paths: result.conflict_paths,
        note,
        snapshot,
    })
}

pub async fn apply_stash(
    backend: &Backend,
    path: &str,
    oid: &str,
    generation: u64,
    request_id: u64,
) -> Result<StashApplyResult, AppError> {
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let oid = validate_oid(oid)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("stash", &repo_key(&root)))?;
    let mut guard = stash_lock(backend, &root, generation, request_id).await?;
    let outcome = apply_in_guard(&mut guard, backend, &git.path, &root, &oid).await;
    let generation = guard.finish();
    let applied = outcome.map_err(|error| attach_generation(error, generation))?;
    let (snapshot, records) = settle_read!(backend, &root, generation, |current| {
        match read_status(backend, &root, current, internal_request_id()).await {
            Ok(snapshot) => list_stashes(
                backend,
                &root,
                &git.path,
                snapshot.generation,
                internal_request_id(),
            )
            .await
            .map(|records| (snapshot, records)),
            Err(error) => Err(error),
        }
    })?;
    if !records.iter().any(|record| record.oid == oid) {
        return Err(AppError::new(
            "stash_lost",
            "恢复过程后没有再找到原来的保存记录。请刷新后确认工作区，不要假设记录已删除。",
        )
        .with_generation(snapshot.generation));
    }
    // Paths already unmerged belong to an earlier merge. A failed apply that
    // adds none is not a restored stash conflict.
    let conflict_paths = new_unmerged_paths(&snapshot, &applied.before_unmerged);
    if applied.output.exit_code != 0 && conflict_paths.is_empty() {
        let fallback = if applied.merge_in_progress {
            "没有恢复成功。仓库正在进行分支合并，临时保存没有写入工作区，记录仍保留，已有内容没有被丢弃。"
        } else {
            "没有恢复成功。临时保存记录仍保留，已有内容没有被丢弃。"
        };
        return Err(git_failure("stash_apply_failed", &applied.output, fallback)
            .with_generation(snapshot.generation));
    }
    let conflicted = !conflict_paths.is_empty();
    Ok(StashApplyResult {
        generation: snapshot.generation,
        oid,
        kept: true,
        operation: "stash".to_string(),
        conflicted,
        conflict_paths,
        can_abort_merge: false,
        note: stash_apply_note(conflicted, applied.merge_in_progress),
        snapshot,
    })
}

pub async fn delete_stash(
    backend: &Backend,
    path: &str,
    oid: &str,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<StashState, AppError> {
    if !confirm {
        return Err(AppError::new(
            "stash_confirm",
            "删除临时保存需要明确确认。记录仍在，没有改动工作区。",
        ));
    }
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let oid = validate_oid(oid)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("stash", &repo_key(&root)))?;
    let mut guard = stash_lock(backend, &root, generation, request_id).await?;
    let outcome = delete_in_guard(&mut guard, &git.path, &root, &oid).await;
    let generation = guard.finish();
    outcome.map_err(|error| attach_generation(error, generation))?;
    let refresh_options = StashOptions::default();
    settle_read!(backend, &root, generation, |current| load_stash_state(
        backend,
        &root,
        &git.path,
        &refresh_options,
        current,
        internal_request_id(),
    )
    .await)
}

/// 读取指定临时保存的文件清单：合并 `<oid>^1..<oid>` 的已跟踪改动与可选 `<oid>^3` 的未跟踪文件。
/// 仅在 `oid` 真实存在于 `refs/stash` 时返回，只读，不修改仓库。
pub async fn stash_detail(
    backend: &Backend,
    path: &str,
    oid: &str,
    generation: u64,
    request_id: u64,
) -> Result<StashDetail, AppError> {
    let root = repo_root(path)?;
    let oid = validate_oid(oid)?;
    let git = require_git(backend).await?;
    let records = list_stashes(backend, &root, &git.path, generation, request_id).await?;
    let Some(record) = records.into_iter().find(|entry| entry.oid == oid) else {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改仓库。",
        ));
    };
    let (header, generation) = read_log(
        backend,
        &root,
        &git.path,
        generation,
        internal_request_id(),
        commit_header_command(&git.path, &root, &oid),
    )
    .await?;
    let mut commits = parse_history_records(&header)?;
    let Some(commit) = commits.pop() else {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改仓库。",
        ));
    };
    let parent1 = commit
        .parents
        .first()
        .map(String::as_str)
        .unwrap_or(EMPTY_TREE_OID);
    let (tracked_files, mut generation) = load_commit_files(
        backend,
        &root,
        &git.path,
        &oid,
        Some(parent1),
        generation,
    )
    .await?;
    let mut files: Vec<StashFileChange> = tracked_files
        .iter()
        .map(|file| stash_file_from_commit(file, false))
        .collect();
    if let Some(untracked_oid) = commit.parents.get(2) {
        let (untracked_files, next_generation) = load_commit_files(
            backend,
            &root,
            &git.path,
            untracked_oid,
            Some(EMPTY_TREE_OID),
            generation,
        )
        .await?;
        generation = next_generation;
        let seen: HashSet<String> = files.iter().map(|file| file.path.clone()).collect();
        for file in untracked_files.iter() {
            if !seen.contains(&file.path) {
                files.push(stash_file_from_commit(file, true));
            }
        }
    }
    Ok(StashDetail {
        generation,
        oid: record.oid,
        message: record.message,
        committed_at: record.committed_at,
        files,
    })
}

/// R4：工作台轻量储藏计数（只执行 `git stash list`，不扫描工作区）。
#[allow(dead_code)]
pub async fn stash_count(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<StashCountResult, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let (bytes, generation) = read_log(
        backend,
        &root,
        &git.path,
        generation,
        request_id,
        stash_list_command(&git.path, &root),
    )
    .await?;
    let records = parse_stash_list(&bytes)?;
    let count = u32::try_from(records.len()).unwrap_or(u32::MAX);
    Ok(StashCountResult {
        generation,
        count,
        records,
    })
}

/// R4：验证指定 OID 属于当前仓库 `refs/stash` 并解析其基线父提交（`parent1`）与可选未跟踪父提交（`parent3`）。
pub(crate) async fn resolve_stash_parents(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: &str,
    generation: u64,
) -> Result<(String, String, Option<String>, u64), AppError> {
    let oid = validate_oid(oid)?;
    let records = list_stashes(backend, root, git, generation, internal_request_id()).await?;
    if !records.iter().any(|entry| entry.oid == oid) {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改仓库。",
        ));
    }
    let (header, generation) = read_log(
        backend,
        root,
        git,
        generation,
        internal_request_id(),
        commit_header_command(git, root, &oid),
    )
    .await?;
    let mut commits = parse_history_records(&header)?;
    let Some(commit) = commits.pop() else {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改仓库。",
        ));
    };
    let parent1 = commit
        .parents
        .first()
        .cloned()
        .unwrap_or_else(|| EMPTY_TREE_OID.to_string());
    let parent3 = commit.parents.get(2).cloned();
    Ok((oid, parent1, parent3, generation))
}

#[derive(Debug, Clone)]
struct StashRestorePlan {
    stash_oid: String,
    display_path: String,
    untracked: bool,
    action: String,
    blob_oid: Option<String>,
    #[cfg_attr(not(unix), allow(dead_code))]
    executable: bool,
    worktree_exists: bool,
    worktree_dirty: bool,
    staged_dirty: bool,
    will_overwrite_worktree: bool,
    note: String,
}

#[allow(clippy::too_many_arguments)]
fn build_stash_restore_plan(
    root: &Path,
    stash_oid: &str,
    untracked: bool,
    requested: &Path,
    display: &str,
    snapshot: &StatusSnapshot,
    source_entry: Option<TreeEntryInfo>,
    parent_entry: Option<TreeEntryInfo>,
) -> Result<StashRestorePlan, AppError> {
    if snapshot.files.iter().any(|file| file.unmerged) {
        return Err(AppError::new(
            "restore_conflicted",
            "工作区存在未解决的冲突，不能从临时保存恢复文件。请先解决冲突。",
        ));
    }
    let status_file = snapshot.files.iter().find(|file| file.path == display);
    if status_file.is_some_and(|file| file.submodule.is_some()) {
        return Err(AppError::new(
            "restore_unsupported_entry",
            "不支持恢复子模块（gitlink）条目。",
        ));
    }
    let (action, blob_oid, executable) = if untracked {
        let Some(entry) = source_entry else {
            return Err(AppError::new(
                "file_missing",
                "这条临时保存中没有找到该未跟踪文件，未修改仓库。",
            ));
        };
        let executable = validate_tree_entry_kind(&entry)?;
        ("write".to_string(), Some(entry.oid), executable)
    } else {
        match source_entry {
            Some(entry) => {
                let executable = validate_tree_entry_kind(&entry)?;
                ("write".to_string(), Some(entry.oid), executable)
            }
            None => {
                let Some(entry) = parent_entry else {
                    return Err(AppError::new(
                        "file_missing",
                        "这条临时保存中没有该文件的改动，未修改仓库。",
                    ));
                };
                validate_tree_entry_kind(&entry)?;
                ("delete".to_string(), None, false)
            }
        }
    };
    let worktree_exists = inspect_worktree_target(root, requested)?;
    let worktree_dirty = status_file
        .is_some_and(|file| file.unstaged != ChangeKind::None || file.untracked);
    let staged_dirty = status_file.is_some_and(|file| file.staged != ChangeKind::None);
    let will_overwrite_worktree = worktree_exists;
    let short_oid = &stash_oid[..stash_oid.len().min(7)];
    let note = if action == "write" {
        let mut text = format!(
            "将从临时保存 {short_oid} 仅把 {display} 恢复到工作区（保留原临时保存记录，不修改暂存区与 HEAD）。"
        );
        if worktree_dirty {
            text.push_str("注意：当前工作区对该文件有未提交修改或同名未跟踪文件，确认后将被覆盖。");
        } else if worktree_exists {
            text.push_str("当前工作区已存在该文件，确认后将被临时保存中的内容覆盖。");
        }
        if staged_dirty {
            text.push_str("暂存区中的已有改动不会被覆盖或清空。");
        }
        text
    } else if worktree_exists {
        let mut text = format!(
            "临时保存 {short_oid} 中移除了 {display}，确认后将从工作区删除该文件（保留原临时保存记录，不修改暂存区与 HEAD）。"
        );
        if worktree_dirty {
            text.push_str("注意：当前工作区对该文件有未提交修改，删除后无法从 Git 历史恢复未提交内容。");
        }
        text
    } else {
        format!(
            "临时保存 {short_oid} 与当前工作区中均不存在 {display}；确认后工作区、暂存区、HEAD 与原临时保存记录均保持不变。"
        )
    };
    Ok(StashRestorePlan {
        stash_oid: stash_oid.to_string(),
        display_path: display.to_string(),
        untracked,
        action,
        blob_oid,
        executable,
        worktree_exists,
        worktree_dirty,
        staged_dirty,
        will_overwrite_worktree,
        note,
    })
}

/// R4：储藏单文件恢复到工作区的只读预览（不写磁盘、索引或 HEAD，不删除原储藏）。
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub async fn stash_restore_file_preview(
    backend: &Backend,
    path: &str,
    oid: &str,
    relative: &str,
    untracked: bool,
    generation: u64,
    request_id: u64,
) -> Result<StashRestoreFilePreview, AppError> {
    let root = repo_root(path)?;
    let oid = validate_oid(oid)?;
    let (requested, display) = validate_restore_relative(relative)?;
    let git = require_git(backend).await?;

    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let generation = snapshot.generation;
    let operation = crate::git::resolve::operation_from_snapshot(
        backend,
        &root,
        &git.path,
        &snapshot,
        internal_request_id(),
    )
    .await?;
    if operation != "none" {
        return Err(AppError::new(
            "git_operation_active",
            "仓库存在进行中的合并、变基、拣选、还原或未解决冲突，无法从临时保存恢复文件。",
        ));
    }
    let (oid, parent1, parent3, generation) =
        resolve_stash_parents(backend, &root, &git.path, &oid, generation).await?;
    let (source_entry, parent_entry, generation) = if untracked {
        let Some(untracked_oid) = parent3 else {
            return Err(AppError::new(
                "file_missing",
                "这条临时保存没有包含未跟踪文件，未修改仓库。",
            ));
        };
        let (tree_out, generation) = read_output(
            backend,
            &root,
            generation,
            internal_request_id(),
            ls_tree_entry_command(&git.path, &root, &untracked_oid, &requested),
        )
        .await?;
        if tree_out.exit_code != 0 {
            return Err(git_failure(
                "stash_failed",
                &tree_out,
                "无法读取临时保存中的未跟踪文件条目。",
            ));
        }
        (parse_ls_tree_entry(&tree_out.stdout, &display)?, None, generation)
    } else {
        let (tree_out, generation) = read_output(
            backend,
            &root,
            generation,
            internal_request_id(),
            ls_tree_entry_command(&git.path, &root, &oid, &requested),
        )
        .await?;
        if tree_out.exit_code != 0 {
            return Err(git_failure(
                "stash_failed",
                &tree_out,
                "无法读取临时保存中的文件条目。",
            ));
        }
        let source_entry = parse_ls_tree_entry(&tree_out.stdout, &display)?;
        let (parent_entry, generation) = if source_entry.is_none() {
            let (parent_out, generation) = read_output(
                backend,
                &root,
                generation,
                internal_request_id(),
                ls_tree_entry_command(&git.path, &root, &parent1, &requested),
            )
            .await?;
            if parent_out.exit_code != 0 {
                return Err(git_failure(
                    "stash_failed",
                    &parent_out,
                    "无法读取临时保存基线中的文件条目。",
                ));
            }
            (parse_ls_tree_entry(&parent_out.stdout, &display)?, generation)
        } else {
            (None, generation)
        };
        (source_entry, parent_entry, generation)
    };
    let plan = build_stash_restore_plan(
        &root,
        &oid,
        untracked,
        &requested,
        &display,
        &snapshot,
        source_entry,
        parent_entry,
    )?;
    Ok(StashRestoreFilePreview {
        generation,
        stash_oid: plan.stash_oid,
        path: plan.display_path,
        untracked: plan.untracked,
        action: plan.action,
        worktree_exists: plan.worktree_exists,
        worktree_dirty: plan.worktree_dirty,
        staged_dirty: plan.staged_dirty,
        will_overwrite_worktree: plan.will_overwrite_worktree,
        note: plan.note,
    })
}

/// R4：从临时保存中恢复单个文件到工作区（写锁内校验进行中操作与冲突，绝不删除原储藏，不修改索引与 HEAD）。
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub async fn stash_restore_file(
    backend: &Backend,
    path: &str,
    oid: &str,
    relative: &str,
    untracked: bool,
    generation: u64,
    request_id: u64,
) -> Result<StashRestoreFileResult, AppError> {
    let root = repo_root(path)?;
    let oid = validate_oid(oid)?;
    let (requested, display) = validate_restore_relative(relative)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("files", &repo_key(&root)))?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    let outcome = stash_restore_file_in_guard(
        &mut guard,
        backend,
        &git.path,
        &root,
        &oid,
        untracked,
        &requested,
        &display,
    )
    .await;
    let generation = guard.finish();
    let plan = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| {
        read_status(backend, &root, current, internal_request_id()).await
    })?;
    let short_oid = &plan.stash_oid[..plan.stash_oid.len().min(7)];
    let note = if plan.action == "write" {
        format!(
            "已从临时保存 {short_oid} 将 {} 恢复到工作区（原临时保存记录已保留，暂存区与 HEAD 未变）。",
            plan.display_path
        )
    } else {
        format!(
            "已按临时保存 {short_oid} 状态从工作区移除 {}（原临时保存记录已保留，暂存区与 HEAD 未变）。",
            plan.display_path
        )
    };
    Ok(StashRestoreFileResult {
        generation: snapshot.generation,
        stash_oid: plan.stash_oid,
        path: plan.display_path,
        untracked: plan.untracked,
        action: plan.action,
        note,
        snapshot,
    })
}

#[allow(clippy::too_many_arguments)]
async fn stash_restore_file_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    oid: &str,
    untracked: bool,
    requested: &Path,
    display: &str,
) -> Result<StashRestorePlan, AppError> {
    ensure_no_index_lock(root)?;
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = crate::git::resolve::operation_in_guard(guard, git, root, &snapshot).await?;
    if operation != "none" {
        return Err(AppError::new(
            "git_operation_active",
            "仓库存在进行中的合并、变基、拣选、还原或未解决冲突，无法从临时保存恢复文件。工作区与原储藏记录保持不变。",
        ));
    }
    let records = stash_records_in_guard(guard, git, root).await?;
    if !records.iter().any(|entry| entry.oid == oid) {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改工作区。",
        ));
    }
    let (header_prog, header_args) = commit_header_command(git, root, oid);
    let header_out = guard
        .run(CommandSpec {
            program: header_prog,
            args: header_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if header_out.exit_code != 0 {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改工作区。",
        ));
    }
    let mut commits = parse_history_records(&header_out.stdout)?;
    let Some(commit) = commits.pop() else {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改工作区。",
        ));
    };
    let parent1 = commit
        .parents
        .first()
        .cloned()
        .unwrap_or_else(|| EMPTY_TREE_OID.to_string());
    let parent3 = commit.parents.get(2).cloned();
    let (source_entry, parent_entry) = if untracked {
        let Some(untracked_oid) = parent3 else {
            return Err(AppError::new(
                "file_missing",
                "这条临时保存没有包含未跟踪文件，未修改工作区。",
            ));
        };
        let (tree_prog, tree_args) = ls_tree_entry_command(git, root, &untracked_oid, requested);
        let tree_out = guard
            .run(CommandSpec {
                program: tree_prog,
                args: tree_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: false,
            })
            .await?;
        if tree_out.exit_code != 0 {
            return Err(git_failure(
                "stash_failed",
                &tree_out,
                "无法读取临时保存中的未跟踪文件条目，未修改工作区。",
            ));
        }
        (parse_ls_tree_entry(&tree_out.stdout, display)?, None)
    } else {
        let (tree_prog, tree_args) = ls_tree_entry_command(git, root, oid, requested);
        let tree_out = guard
            .run(CommandSpec {
                program: tree_prog,
                args: tree_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: false,
            })
            .await?;
        if tree_out.exit_code != 0 {
            return Err(git_failure(
                "stash_failed",
                &tree_out,
                "无法读取临时保存中的文件条目，未修改工作区。",
            ));
        }
        let source_entry = parse_ls_tree_entry(&tree_out.stdout, display)?;
        let parent_entry = if source_entry.is_none() {
            let (p_prog, p_args) = ls_tree_entry_command(git, root, &parent1, requested);
            let p_out = guard
                .run(CommandSpec {
                    program: p_prog,
                    args: p_args,
                    stdin: None,
                    truncate_stdout: false,
                    output_limit: None,
                    writes: false,
                })
                .await?;
            if p_out.exit_code != 0 {
                return Err(git_failure(
                    "stash_failed",
                    &p_out,
                    "无法读取临时保存基线中的文件条目，未修改工作区。",
                ));
            }
            parse_ls_tree_entry(&p_out.stdout, display)?
        } else {
            None
        };
        (source_entry, parent_entry)
    };

    let plan = build_stash_restore_plan(
        root,
        oid,
        untracked,
        requested,
        display,
        &snapshot,
        source_entry,
        parent_entry,
    )?;

    let target = root.join(requested);
    if plan.action == "write" {
        let Some(blob_oid) = plan.blob_oid.as_deref() else {
            return Err(AppError::new(
                "stash_failed",
                "缺少临时保存文件内容标识，未写入工作区。",
            ));
        };
        let (blob_prog, blob_args) = cat_blob_command(git, root, blob_oid);
        let blob_out = guard
            .run(CommandSpec {
                program: blob_prog,
                args: blob_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: Some(RESTORE_BLOB_MAX_BYTES),
                writes: false,
            })
            .await?;
        if blob_out.exit_code != 0 {
            return Err(git_failure(
                "restore_failed",
                &blob_out,
                "读取临时保存文件内容失败，未修改工作区。",
            ));
        }
        inspect_worktree_target(root, requested)?;
        crate::atomic::atomic_write(&target, &blob_out.stdout).map_err(|error| {
            AppError::new("restore_failed", format!("写入工作区文件失败：{error}"))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perm = fs::Permissions::from_mode(if plan.executable { 0o755 } else { 0o644 });
            let _ = fs::set_permissions(&target, perm);
        }
        guard.mark_written();
    } else if plan.worktree_exists {
        inspect_worktree_target(root, requested)?;
        fs::remove_file(&target).map_err(|error| {
            AppError::new("restore_failed", format!("从工作区删除文件失败：{error}"))
        })?;
        guard.mark_written();
    }
    Ok(plan)
}

/// 读取临时保存中单个文件的只读差异（已跟踪看 `<oid>^1..<oid>`，未跟踪看空树到 `<oid>^3`）。
/// 沿用二进制与截断预览预算，不修改工作区或暂存区。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn stash_file_diff(
    backend: &Backend,
    path: &str,
    oid: &str,
    relative: &str,
    original: Option<&str>,
    untracked: bool,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
) -> Result<crate::model::DiffResponse, AppError> {
    stash_file_diff_with_options(
        backend,
        path,
        oid,
        relative,
        original,
        untracked,
        generation,
        request_id,
        offset,
        limit,
        3,
        false,
        DiffAlgorithm::Myers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn stash_file_diff_with_options(
    backend: &Backend,
    path: &str,
    oid: &str,
    relative: &str,
    original: Option<&str>,
    untracked: bool,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
    algorithm: DiffAlgorithm,
) -> Result<crate::model::DiffResponse, AppError> {
    let root = repo_root(path)?;
    let oid = validate_oid(oid)?;
    let requested = safe_relative(relative)?;
    if let Some(value) = original.filter(|value| !value.is_empty()) {
        safe_relative(value)?;
    }
    let git = require_git(backend).await?;
    let records = list_stashes(backend, &root, &git.path, generation, request_id).await?;
    if !records.iter().any(|entry| entry.oid == oid) {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改仓库。",
        ));
    }
    let (header, generation) = read_log(
        backend,
        &root,
        &git.path,
        generation,
        internal_request_id(),
        commit_header_command(&git.path, &root, &oid),
    )
    .await?;
    let mut commits = parse_history_records(&header)?;
    let Some(commit) = commits.pop() else {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未修改仓库。",
        ));
    };
    if untracked {
        let Some(untracked_oid) = commit.parents.get(2).cloned() else {
            return Err(AppError::new(
                "file_missing",
                "这条临时保存没有包含未跟踪文件，未修改仓库。",
            ));
        };
        diff_file_between(
            backend,
            &root,
            &git.path,
            untracked_oid,
            Some(EMPTY_TREE_OID.to_string()),
            relative,
            &requested,
            generation,
            offset,
            limit,
            context,
            as_text,
            algorithm,
        )
        .await
    } else {
        let parent1 = commit
            .parents
            .first()
            .cloned()
            .unwrap_or_else(|| EMPTY_TREE_OID.to_string());
        diff_file_between(
            backend,
            &root,
            &git.path,
            oid,
            Some(parent1),
            relative,
            &requested,
            generation,
            offset,
            limit,
            context,
            as_text,
            algorithm,
        )
        .await
    }
}

/// 原子 Pop：在同一写锁内先恢复临时保存，仅在 exit_code == 0 且无新增冲突时删除该记录；
/// 若产生冲突则保留原记录并返回 conflict_paths。
pub async fn pop_stash(
    backend: &Backend,
    path: &str,
    oid: &str,
    generation: u64,
    request_id: u64,
) -> Result<StashApplyResult, AppError> {
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let oid = validate_oid(oid)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("stash", &repo_key(&root)))?;
    let mut guard = stash_lock(backend, &root, generation, request_id).await?;
    let outcome = pop_in_guard(&mut guard, backend, &git.path, &root, &oid).await;
    let generation = guard.finish();
    let popped = outcome.map_err(|error| attach_generation(error, generation))?;
    if popped.applied.output.exit_code != 0 && popped.conflict_paths.is_empty() {
        let snapshot = settle_read!(backend, &root, generation, |current| read_status(
            backend,
            &root,
            current,
            internal_request_id(),
        )
        .await)?;
        let fallback = if popped.applied.merge_in_progress {
            "没有恢复成功。仓库正在进行分支合并，临时保存没有写入工作区，记录仍保留，已有内容没有被丢弃。"
        } else {
            "没有恢复成功。临时保存记录仍保留，已有内容没有被丢弃。"
        };
        return Err(git_failure("stash_apply_failed", &popped.applied.output, fallback)
            .with_generation(snapshot.generation));
    }
    let (snapshot, records) = settle_read!(backend, &root, generation, |current| {
        match read_status(backend, &root, current, internal_request_id()).await {
            Ok(snapshot) => list_stashes(
                backend,
                &root,
                &git.path,
                snapshot.generation,
                internal_request_id(),
            )
            .await
            .map(|records| (snapshot, records)),
            Err(error) => Err(error),
        }
    })?;
    if popped.kept && !records.iter().any(|record| record.oid == oid) {
        return Err(AppError::new(
            "stash_lost",
            "恢复过程后没有再找到原来的保存记录。请刷新后确认工作区，不要假设记录已删除。",
        )
        .with_generation(snapshot.generation));
    }
    let conflicted = !popped.conflict_paths.is_empty();
    let note = if !popped.kept {
        "已把改动恢复到工作区，并删除该条临时保存记录。".to_string()
    } else if popped.applied.merge_in_progress {
        "恢复发生冲突，原保存记录仍保留（未删除）。仓库仍有正在进行的分支合并。请在改动里处理冲突文件。"
            .to_string()
    } else {
        "恢复发生冲突，原保存记录仍保留（未删除）。这不是分支合并，没有可中止的合并。请在改动里处理冲突文件。"
            .to_string()
    };
    Ok(StashApplyResult {
        generation: snapshot.generation,
        oid,
        kept: popped.kept,
        operation: "stash".to_string(),
        conflicted,
        conflict_paths: popped.conflict_paths,
        can_abort_merge: false,
        note,
        snapshot,
    })
}

fn stash_file_from_commit(file: &CommitFileChange, untracked: bool) -> StashFileChange {
    StashFileChange {
        path: file.path.clone(),
        original_path: file.original_path.clone(),
        status: file.status.clone(),
        untracked,
        additions: file.additions,
        deletions: file.deletions,
        binary: file.binary,
        old_size: file.old_size,
        new_size: file.new_size,
    }
}

struct ResolvedHistory {
    scope_all: bool,
    revision: Option<String>,
    /// R6：多选分支原始清单（在 `ensure_scope` 中逐项通过 `rev-parse --verify` 解析为完整引用）。
    branches: Vec<String>,
    /// R6：已校验的完整 `refs/heads/*` 或 `refs/remotes/*` 参数列表。
    revisions: Vec<String>,
    scope_label: String,
    head_scope: bool,
    /// 「未推送」：当前分支上还没到远程的提交。有上游时是 `@{upstream}..HEAD`，
    /// 没有上游时是 `HEAD --not --remotes`；由 ensure_scope 在读取前确定。
    unpushed: bool,
    /// 「将带入」：上游上有、当前分支还没有的提交，即 `HEAD..@{upstream}`；没有上游时为空。
    incoming: bool,
    unpushed_tips_equal: bool,
    /// 任务范围：`<起点>..HEAD`。起点是已校验的完整提交标识，不是分支名，不走分支存在性校验。
    task_commits: Option<HashSet<String>>,
    exclude_remotes: bool,
    author: Option<String>,
    path: Option<PathBuf>,
    since: Option<i64>,
    until: Option<i64>,
    query: String,
    pickaxe: Option<String>,
    pickaxe_regex: bool,
    grep_regex: bool,
    case_sensitive: bool,
    first_parent: bool,
    no_merges: bool,
}

fn resolve_history(
    request: &HistoryRequest,
    options: &HistoryOptions,
    file_path: Option<PathBuf>,
) -> Result<ResolvedHistory, AppError> {
    let query = normalize_query(&request.query)?;
    let author = normalize_query(&request.author)?;
    let pickaxe = match options.pickaxe.as_deref() {
        Some(raw) => {
            let normalized = normalize_query(raw)?;
            if normalized.is_empty() {
                None
            } else {
                Some(normalized)
            }
        }
        None => None,
    };
    let raw = request.scope.trim();
    let mut multi_branches = Vec::new();
    if !options.branches.is_empty() {
        if options.branches.len() > MAX_HISTORY_SCOPE_BRANCHES {
            return Err(AppError::new(
                "invalid_branch_scope",
                format!("多选分支最多支持 {MAX_HISTORY_SCOPE_BRANCHES} 个，未读取历史。"),
            ));
        }
        let mut seen = HashSet::with_capacity(options.branches.len());
        for raw_branch in &options.branches {
            let valid = validate_multi_branch_ref(raw_branch)?;
            if seen.insert(valid.clone()) {
                multi_branches.push(valid);
            }
        }
    }
    let (scope_all, revision, scope_label, head_scope, unpushed, incoming) =
        if !multi_branches.is_empty() {
            let label = format!("branches:{}", multi_branches.join(","));
            (false, None, label, false, false, false)
        } else {
            let unpushed = raw == "unpushed";
            let incoming = raw == "incoming";
            let range_base = raw.strip_prefix("range:");
            let (scope_all, revision, scope_label, head_scope) =
                if raw.is_empty() || raw == "current" {
                    (false, None, "current".to_string(), true)
                } else if let Some(base) = range_base {
                    let base = validate_oid(base)?;
                    (
                        false,
                        Some(format!("{base}..HEAD")),
                        format!("range:{base}"),
                        false,
                    )
                } else if unpushed {
                    (false, None, "unpushed".to_string(), false)
                } else if incoming {
                    (false, None, "incoming".to_string(), false)
                } else if raw == "all" {
                    (true, None, "all".to_string(), false)
                } else {
                    let name = raw.strip_prefix("branch:").unwrap_or(raw);
                    validate_scope_branch(name)?;
                    (false, Some(name.to_string()), name.to_string(), false)
                };
            (
                scope_all,
                revision,
                scope_label,
                head_scope,
                unpushed,
                incoming,
            )
        };
    let path = if let Some(path) = file_path {
        Some(path)
    } else if request.path.trim().is_empty() {
        None
    } else {
        Some(safe_relative(request.path.trim())?)
    };
    Ok(ResolvedHistory {
        scope_all,
        revision,
        branches: multi_branches,
        revisions: Vec::new(),
        scope_label,
        head_scope,
        unpushed,
        incoming,
        unpushed_tips_equal: false,
        task_commits: None,
        exclude_remotes: false,
        author: if author.is_empty() { None } else { Some(author) },
        path,
        since: request.since,
        until: request.until,
        query,
        pickaxe,
        pickaxe_regex: options.pickaxe_regex,
        grep_regex: options.grep_regex,
        case_sensitive: options.case_sensitive,
        first_parent: options.first_parent,
        no_merges: options.no_merges,
    })
}

fn validate_multi_branch_ref(raw: &str) -> Result<String, AppError> {
    if raw.is_empty()
        || raw.len() > 256
        || raw.starts_with('-')
        || raw.starts_with('/')
        || raw.starts_with('.')
        || raw.ends_with('.')
        || raw.ends_with('/')
        || raw.ends_with(".lock")
        || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
        || raw.contains(['~', '^', ':', '?', '*', '[', '\\', '\0'])
        || raw.contains("..")
        || raw.contains("@{")
        || raw.contains("//")
        || raw
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == ".." || seg.starts_with('.'))
    {
        return Err(AppError::new(
            "invalid_branch_scope",
            format!("无效的分支筛选范围：{raw}，未读取历史。"),
        ));
    }
    if raw.starts_with("refs/") {
        let allowed = raw
            .strip_prefix("refs/heads/")
            .or_else(|| raw.strip_prefix("refs/remotes/"));
        if allowed.is_none_or(str::is_empty) {
            return Err(AppError::new(
                "invalid_branch_scope",
                format!("仅允许本地或远程分支引用：{raw}，未读取历史。"),
            ));
        }
    }
    Ok(raw.to_string())
}

fn validate_scope_branch(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name.starts_with('-')
        || name.starts_with('.')
        || name.ends_with('.')
        || name.ends_with('/')
        || name.ends_with(".lock")
        || name.contains([' ', '\t', '~', '^', ':', '?', '*', '[', '\\', '\0'])
        || name.contains("..")
        || name.contains("@{")
        || name.contains("//")
    {
        return Err(AppError::new(
            "branch_invalid",
            "分支名称无效，未读取历史，仓库没有改动。",
        ));
    }
    Ok(())
}

fn history_log(resolved: &ResolvedHistory, follow: bool, skip: Option<u32>, max_count: Option<u32>, hits_only: bool, grep: Option<String>) -> HistoryLog {
    HistoryLog {
        scope_all: resolved.scope_all,
        revision: resolved.revision.clone(),
        revisions: resolved.revisions.clone(),
        author: resolved.author.clone(),
        grep,
        pickaxe: resolved.pickaxe.clone(),
        pickaxe_regex: resolved.pickaxe_regex,
        grep_regex: resolved.grep_regex,
        case_sensitive: resolved.case_sensitive,
        first_parent: resolved.first_parent,
        no_merges: resolved.no_merges,
        path: resolved.path.clone(),
        follow,
        skip,
        max_count,
        hits_only,
        name_status: false,
        exclude_remotes: resolved.exclude_remotes,
    }
}

/// 一次 git log 最多取这么多条。日期和文件历史都按这个上限往更早的提交凑，
/// 不把整段历史读进输出上限后再过滤。
const HISTORY_SCAN_BATCH: u32 = HISTORY_PAGE_SIZE + 1;

fn in_date(at: i64, since: Option<i64>, until: Option<i64>) -> bool {
    if since.is_some_and(|since| at < since) {
        return false;
    }
    if until.is_some_and(|until| at > until) {
        return false;
    }
    true
}

fn matches_history(hit: &Hit, resolved: &ResolvedHistory) -> bool {
    in_date(hit.at, resolved.since, resolved.until)
        && resolved.task_commits.as_ref().is_none_or(|ids| ids.contains(&hit.oid))
}

fn filter_hits(hits: Vec<Hit>, resolved: &ResolvedHistory) -> Vec<Hit> {
    hits.into_iter()
        .filter(|hit| matches_history(hit, resolved))
        .collect()
}

async fn ensure_scope(
    backend: &Backend,
    root: &Path,
    git: &Path,
    resolved: &mut ResolvedHistory,
    generation: u64,
    request_id: u64,
) -> Result<u64, AppError> {
    if !resolved.branches.is_empty() {
        let mut generation = generation;
        let mut verified = Vec::with_capacity(resolved.branches.len());
        let mut seen = HashSet::with_capacity(resolved.branches.len());
        for branch in &resolved.branches {
            let candidates: Vec<String> =
                if branch.starts_with("refs/heads/") || branch.starts_with("refs/remotes/") {
                    vec![branch.clone()]
                } else {
                    vec![
                        format!("refs/heads/{branch}"),
                        format!("refs/remotes/{branch}"),
                    ]
                };
            let mut matched = None;
            for candidate in candidates {
                let (output, next_gen) = read_output(
                    backend,
                    root,
                    generation,
                    request_id,
                    verify_branch_ref_command(git, root, &candidate),
                )
                .await?;
                generation = next_gen;
                if output.exit_code == 0 {
                    matched = Some(candidate);
                    break;
                }
            }
            let Some(full_ref) = matched else {
                return Err(AppError::new(
                    "invalid_branch_scope",
                    format!("找不到分支引用：{branch}，未读取历史，仓库没有改动。"),
                )
                .with_generation(generation));
            };
            if seen.insert(full_ref.clone()) {
                verified.push(full_ref);
            }
        }
        resolved.revisions = verified;
        return Ok(generation);
    }
    if resolved.unpushed || resolved.incoming {
        let (output, generation) = read_output(
            backend,
            root,
            generation,
            request_id,
            unpushed_tips_command(git, root),
        )
        .await?;
        let mut tips = output.stdout.split(|byte| *byte == b'\n');
        let head = String::from_utf8_lossy(tips.next().unwrap_or_default());
        let Ok(head) = validate_oid(&head) else {
            // 未出生分支没有可带入的提交；「未推送」交给 git log 区分无提交与实际读取错误。
            resolved.unpushed_tips_equal = resolved.incoming;
            return Ok(generation);
        };
        let upstream = String::from_utf8_lossy(tips.next().unwrap_or_default());
        if resolved.incoming {
            match (output.exit_code, validate_oid(&upstream)) {
                (0, Ok(upstream)) => {
                    resolved.unpushed_tips_equal = upstream == head;
                    resolved.revision = Some(format!("{head}..{upstream}"));
                }
                // 没有上游就没有可带入的提交：按空结果返回，不回退到其他范围。
                _ => resolved.unpushed_tips_equal = true,
            }
            return Ok(generation);
        }
        if let (0, Ok(upstream)) = (output.exit_code, validate_oid(&upstream)) {
            resolved.unpushed_tips_equal = upstream == head;
            resolved.revision = Some(format!("{upstream}..{head}"));
        } else {
            resolved.revision = Some(head);
            resolved.exclude_remotes = true;
        }
        return Ok(generation);
    }
    if let Some(base) = resolved.scope_label.strip_prefix("range:") {
        let (head, commits, generation) = super::task::history_scope(backend, root, git, base, generation, request_id).await?;
        resolved.revision = Some(format!("{base}..{head}"));
        resolved.task_commits = Some(commits);
        return Ok(generation);
    }
    let Some(revision) = &resolved.revision else {
        return Ok(generation);
    };
    let (output, generation) = read_output(
        backend,
        root,
        generation,
        request_id,
        verify_local_branch_command(git, root, revision),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(AppError::new(
            "branch_missing",
            "没有这个分支，未读取历史，仓库没有改动。",
        )
        .with_generation(generation));
    }
    Ok(generation)
}

async fn load_history_page(
    backend: &Backend,
    root: &Path,
    git: &Path,
    resolved: &ResolvedHistory,
    offset: u32,
    follow: bool,
    generation: u64,
) -> Result<(Vec<HistoryCommit>, bool, u64), AppError> {
    if resolved.unpushed_tips_equal || resolved.task_commits.as_ref().is_some_and(HashSet::is_empty) {
        return Ok((Vec::new(), false, generation));
    }
    // 启用正则、Pickaxe 或 --first-parent 时绕过 OID 前缀无界扫描重排，保持精确拓扑顺序与正则语义。
    let prefix = !resolved.grep_regex
        && resolved.pickaxe.is_none()
        && !resolved.first_parent
        && is_oid_prefix(&resolved.query);
    let dated = resolved.since.is_some() || resolved.until.is_some();
    // 无日期、非文件历史仍是一条带 --skip 和 --max-count 的日志。文件历史不能走这条，
    // 因为 --follow 和 --skip 不能同时使用。
    if !prefix && !dated && !follow && resolved.task_commits.is_none() {
        let limit = HISTORY_PAGE_SIZE.saturating_add(1);
        let grep = if resolved.query.is_empty() {
            None
        } else {
            Some(resolved.query.clone())
        };
        let (bytes, generation) = read_log(
            backend,
            root,
            git,
            generation,
            internal_request_id(),
            history_log_command(
                git,
                root,
                &history_log(resolved, false, Some(offset), Some(limit), false, grep),
            ),
        )
        .await?;
        let mut commits = parse_history_records(&bytes)?;
        let has_more = commits.len() > HISTORY_PAGE_SIZE as usize;
        commits.truncate(HISTORY_PAGE_SIZE as usize);
        return Ok((commits, has_more, generation));
    }
    if prefix {
        let mut groups = Vec::new();
        let mut generation = generation;
        if !resolved.query.is_empty() {
            let (bytes, next) = read_log(
                backend,
                root,
                git,
                generation,
                internal_request_id(),
                history_log_command(
                    git,
                    root,
                    &history_log(resolved, follow, None, None, true, Some(resolved.query.clone())),
                ),
            )
            .await?;
            generation = next;
            groups.push(filter_hits(parse_hits(&bytes)?, resolved));
        }
        if prefix || resolved.query.is_empty() {
            let (bytes, next) = read_log(
                backend,
                root,
                git,
                generation,
                internal_request_id(),
                history_log_command(
                    git,
                    root,
                    &history_log(resolved, follow, None, None, true, None),
                ),
            )
            .await?;
            generation = next;
            let mut hits = parse_hits(&bytes)?;
            if prefix {
                let needle = resolved.query.to_ascii_lowercase();
                hits.retain(|hit| hit.oid.starts_with(&needle));
            }
            groups.push(filter_hits(hits, resolved));
        }
        return page_from_hits(backend, root, git, merge_hits(&groups), offset, generation).await;
    }
    let (hits, generation) =
        collect_bounded_hits(backend, root, git, resolved, offset, follow, generation).await?;
    page_from_hits(backend, root, git, hits, offset, generation).await
}

async fn page_from_hits(
    backend: &Backend,
    root: &Path,
    git: &Path,
    hits: Vec<Hit>,
    offset: u32,
    generation: u64,
) -> Result<(Vec<HistoryCommit>, bool, u64), AppError> {
    let offset_usize = offset as usize;
    let page_size = HISTORY_PAGE_SIZE as usize;
    let has_more = hits.len() > offset_usize.saturating_add(page_size);
    let page: Vec<String> = hits
        .into_iter()
        .skip(offset_usize)
        .take(page_size)
        .map(|hit| hit.oid)
        .collect();
    if page.is_empty() {
        return Ok((Vec::new(), false, generation));
    }
    let (bytes, generation) = read_log(
        backend,
        root,
        git,
        generation,
        internal_request_id(),
        history_details_command(git, root, &page),
    )
    .await?;
    let commits = parse_history_records(&bytes)?;
    Ok((order_commits(&page, commits)?, has_more, generation))
}

/// 按有上限的 git log 向前扫描。命中在每一批里用作者时间 `%at` 过滤。
/// 文件历史每次都从本次查询的同一个起点（HEAD、选定分支或 `--all`）重新 `--follow`，
/// 只用更大的 `--max-count` 覆盖到本页。不能改成批末提交的祖先游标，否则合并另一侧的更早修改会丢。
async fn collect_bounded_hits(
    backend: &Backend,
    root: &Path,
    git: &Path,
    resolved: &ResolvedHistory,
    offset: u32,
    follow: bool,
    generation: u64,
) -> Result<(Vec<Hit>, u64), AppError> {
    let want = offset as usize + HISTORY_PAGE_SIZE as usize + 1;
    let grep = if resolved.query.is_empty() {
        None
    } else {
        Some(resolved.query.clone())
    };
    let mut matched = Vec::new();
    let mut generation = generation;
    if follow {
        if resolved.path.is_none() {
            return Err(AppError::new("invalid_path", "文件历史缺少路径，未读取仓库。"));
        }
        // offset 加一页；日期没命中时再按批加大，但每一跳都从同一起点重走。
        let mut limit = offset.saturating_add(HISTORY_PAGE_SIZE).saturating_add(1);
        loop {
            let log = history_log(resolved, true, None, Some(limit), true, grep.clone());
            let (bytes, next) = read_log(
                backend,
                root,
                git,
                generation,
                internal_request_id(),
                history_log_command(git, root, &log),
            )
            .await?;
            generation = next;
            let hits = parse_hits(&bytes)?;
            let produced = hits.len();
            matched = hits
                .into_iter()
                .filter(|hit| matches_history(hit, resolved))
                .collect();
            if matched.len() >= want || produced < limit as usize {
                break;
            }
            let next_limit = limit.saturating_add(HISTORY_SCAN_BATCH);
            if next_limit == limit {
                break;
            }
            limit = next_limit;
        }
    } else {
        let mut skip = 0_u32;
        loop {
            let log = history_log(
                resolved,
                false,
                Some(skip),
                Some(HISTORY_SCAN_BATCH),
                true,
                grep.clone(),
            );
            let (bytes, next) = read_log(
                backend,
                root,
                git,
                generation,
                internal_request_id(),
                history_log_command(git, root, &log),
            )
            .await?;
            generation = next;
            let hits = parse_hits(&bytes)?;
            let produced = hits.len();
            for hit in hits {
                if matches_history(&hit, resolved) {
                    matched.push(hit);
                }
            }
            if matched.len() >= want || produced < HISTORY_SCAN_BATCH as usize {
                break;
            }
            let next_skip = skip.saturating_add(produced as u32);
            if next_skip == skip {
                break;
            }
            skip = next_skip;
        }
    }
    matched.truncate(want);
    Ok((matched, generation))
}

#[allow(clippy::too_many_arguments)]
async fn classify_history(
    backend: &Backend,
    root: &Path,
    git: &Path,
    resolved: &ResolvedHistory,
    offset: u32,
    empty_page: bool,
    file_history: bool,
    generation: u64,
) -> Result<(u64, String), AppError> {
    if !empty_page || offset > 0 {
        return Ok((generation, "ok".to_string()));
    }
    if (resolved.unpushed && resolved.revision.is_some()) || resolved.incoming {
        return Ok((generation, "no_match".to_string()));
    }
    let (bytes, generation) = read_bytes(
        backend,
        root,
        generation,
        internal_request_id(),
        any_commit_command(git, root),
    )
    .await?;
    if !bytes.iter().any(|byte| !byte.is_ascii_whitespace()) {
        return Ok((generation, "empty_repository".to_string()));
    }
    let narrowing = !resolved.query.is_empty()
        || resolved.author.is_some()
        || resolved.pickaxe.is_some()
        || resolved.first_parent
        || resolved.no_merges
        || resolved.since.is_some()
        || resolved.until.is_some()
        || (!file_history && resolved.path.is_some())
        || !resolved.head_scope;
    let state = if file_history {
        if narrowing { "no_match" } else { "no_file_history" }
    } else if resolved.head_scope && !narrowing {
        "empty_branch"
    } else {
        "no_match"
    };
    Ok((generation, state.to_string()))
}

async fn load_branch_meta(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
) -> Result<(Vec<String>, Option<String>, u64), AppError> {
    let (bytes, generation) = read_bytes(
        backend,
        root,
        generation,
        internal_request_id(),
        local_branch_names_command(git, root),
    )
    .await?;
    let mut branches = parse_branch_names(&bytes)?;
    branches.sort();
    let (current, generation) = read_bytes(
        backend,
        root,
        generation,
        internal_request_id(),
        show_current_branch_command(git, root),
    )
    .await?;
    let head = String::from_utf8(current).map_err(|_| {
        AppError::new(
            "history_encoding",
            "分支名称包含无法安全显示的内容，已停止读取且未修改仓库。",
        )
    })?;
    let head = head.trim();
    Ok((
        branches,
        if head.is_empty() { None } else { Some(head.to_string()) },
        generation,
    ))
}

fn parse_branch_names(bytes: &[u8]) -> Result<Vec<String>, AppError> {
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "history_encoding",
            "分支名称包含无法安全显示的内容，已停止读取且未修改仓库。",
        )
    })?;
    Ok(text
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(ToString::to_string)
        .collect())
}

async fn load_labels(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(u64, HashMap<String, Vec<HistoryLabel>>), AppError> {
    let (bytes, generation) = read_bytes(
        backend,
        root,
        generation,
        request_id,
        ref_labels_command(git, root),
    )
    .await?;
    Ok((generation, parse_ref_labels(&bytes)?))
}

async fn load_commit_files(
    backend: &Backend,
    root: &Path,
    git: &Path,
    oid: &str,
    parent: Option<&str>,
    generation: u64,
) -> Result<(Arc<Vec<CommitFileChange>>, u64), AppError> {
    let current = backend.scheduler.current_generation(&repo_key(root));
    if current != generation {
        return Err(
            AppError::new("stale", "仓库状态已变化，请查看刷新后的结果。").with_generation(current),
        );
    }
    {
        let mut cache = backend
            .history_files
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(index) = cache.iter().position(|entry| {
            entry.root == root
                && entry.oid == oid
                && entry.parent.as_deref() == parent
                && entry.generation == generation
        }) {
            let entry = cache.remove(index).expect("cache index exists");
            let files = entry.files.clone();
            cache.push_back(entry);
            return Ok((files, generation));
        }
    }
    let (output, mut generation) = read_output(
        backend,
        root,
        generation,
        internal_request_id(),
        diff_tree_command(git, root, parent, oid),
    )
    .await?;
    if diff_failed(&output) {
        return Err(git_failure(
            "history_failed",
            &output,
            "无法读取提交中的文件，未修改仓库。",
        ));
    }
    let mut parsed = parse_name_status(&output.stdout)?;
    let parent_oid = parent.unwrap_or(EMPTY_TREE_OID);
    if let Ok((stats, stats_generation)) = read_output(
        backend,
        root,
        generation,
        internal_request_id(),
        commit_numstat_command(git, root, parent_oid, oid, &[]),
    )
    .await
    {
        if !diff_failed(&stats) {
            apply_commit_numstat(&mut parsed, &numstat_map(parse_numstat_list(&stats.stdout)));
            generation = stats_generation;
        }
    }
    apply_commit_sizes(backend, git, root, parent_oid, oid, generation, &mut parsed).await;
    let files = Arc::new(parsed);
    let bytes = files
        .iter()
        .map(|file| {
            std::mem::size_of::<CommitFileChange>()
                + file.path.len()
                + file.original_path.as_ref().map_or(0, String::len)
        })
        .sum::<usize>()
        + root.as_os_str().len() * 2
        + oid.len()
        + parent.map_or(0, str::len);
    let mut cache = backend
        .history_files
        .0
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    cache.retain(|entry| {
        entry.root == root
            && entry.generation == generation
            && !(entry.oid == oid && entry.parent.as_deref() == parent)
    });
    if bytes <= COMMIT_FILES_CACHE_BYTES {
        while cache.len() >= 32
            || cache.iter().map(|entry| entry.bytes).sum::<usize>() + bytes
                > COMMIT_FILES_CACHE_BYTES
        {
            cache.pop_front();
        }
        cache.push_back(CachedCommitFiles {
            root: root.to_path_buf(),
            oid: oid.to_string(),
            parent: parent.map(str::to_string),
            generation,
            files: files.clone(),
            bytes,
        });
    }
    Ok((files, generation))
}

/// 提交里的二进制文件补上前后大小：父提交（重命名看原路径）与这次提交里的版本。
async fn apply_commit_sizes(
    backend: &Backend,
    git: &Path,
    root: &Path,
    parent: &str,
    commit: &str,
    generation: u64,
    files: &mut [CommitFileChange],
) {
    use crate::git::sizes::{object_sizes, tree_name};
    let mut names = Vec::new();
    for file in files.iter().filter(|file| file.binary) {
        names.push(tree_name(parent, file.original_path.as_deref().unwrap_or(&file.path)));
        names.push(tree_name(commit, &file.path));
    }
    if names.is_empty() {
        return;
    }
    let found = object_sizes(backend, git, root, generation, &names).await;
    for file in files.iter_mut().filter(|file| file.binary) {
        file.old_size = found
            .get(&tree_name(parent, file.original_path.as_deref().unwrap_or(&file.path)))
            .copied();
        file.new_size = found.get(&tree_name(commit, &file.path)).copied();
    }
}

async fn commit_numstat(
    backend: &Backend,
    git: &Path,
    root: &Path,
    parent: &str,
    commit: &str,
    paths: &[PathBuf],
    generation: u64,
) -> Result<Option<(Option<u64>, Option<u64>)>, AppError> {
    let (output, _) = read_output(
        backend,
        root,
        generation,
        internal_request_id(),
        commit_numstat_command(git, root, parent, commit, paths),
    )
    .await?;
    if diff_failed(&output) {
        return Ok(None);
    }
    Ok(parse_numstat(&output.stdout))
}

async fn load_stash_state(
    backend: &Backend,
    root: &Path,
    git: &Path,
    options: &StashOptions,
    generation: u64,
    request_id: u64,
) -> Result<StashState, AppError> {
    let snapshot = read_status(backend, root, generation, request_id).await?;
    let records = list_stashes(
        backend,
        root,
        git,
        snapshot.generation,
        internal_request_id(),
    )
    .await?;
    let (ignored, generation) = ignored_paths(backend, root, git, snapshot.generation).await?;
    let preview = build_preview_from_snapshot(&snapshot, &ignored, options);
    Ok(StashState {
        generation,
        preview,
        records,
        snapshot,
    })
}

async fn list_stashes(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<Vec<StashRecord>, AppError> {
    let (bytes, _) = read_log(
        backend,
        root,
        git,
        generation,
        request_id,
        stash_list_command(git, root),
    )
    .await?;
    parse_stash_list(&bytes)
}

async fn ignored_paths(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
) -> Result<(Vec<String>, u64), AppError> {
    let (output, generation) = read_output(
        backend,
        root,
        generation,
        internal_request_id(),
        ignored_files_command(git, root),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "stash_failed",
            &output,
            "无法确认忽略文件，因此没有保存或声明范围。",
        ));
    }
    let mut paths = Vec::new();
    for part in output.stdout.split(|byte| *byte == 0) {
        if part.is_empty() {
            continue;
        }
        let path = String::from_utf8(part.to_vec()).map_err(|_| {
            AppError::new("stash_failed", "忽略文件的路径无法安全显示，因此没有保存。")
        })?;
        paths.push(path);
    }
    Ok((paths, generation))
}

async fn save_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    options: &StashOptions,
    message: Option<&str>,
) -> Result<(StashPreview, ProcessOutput), AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    if snapshot.files.iter().any(|file| file.unmerged) {
        return Err(AppError::new(
            "stash_blocked",
            "工作区有未解决冲突，不能临时保存。忽略文件也不会被保存。",
        ));
    }
    let ignored = ignored_in_guard(guard, git, root).await?;
    let preview = build_preview_from_snapshot(&snapshot, &ignored, options);
    if !preview.can_save {
        return Err(AppError::new("stash_empty", preview.summary));
    }
    let effective_paths = expand_stash_paths(&snapshot, &options.paths);
    let (program, args) = stash_push_options_command(
        git,
        root,
        options.include_untracked,
        options.staged_only,
        options.keep_index,
        message,
        &effective_paths,
    );
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await?;
    Ok((preview, output))
}

struct StashBranchOutcome {
    kept: bool,
    conflicted: bool,
    conflict_paths: Vec<String>,
}

async fn stash_branch_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    oid: &str,
    branch_name: &str,
) -> Result<StashBranchOutcome, AppError> {
    let (program, args) = check_branch_command(git, root, branch_name);
    let checked = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if checked.exit_code != 0 {
        return Err(AppError::new(
            "branch_invalid",
            "分支名称无效，未创建分支，临时保存记录保持不变。",
        ));
    }
    let (program, args) = verify_local_branch_command(git, root, branch_name);
    let exists = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if exists.exit_code == 0 {
        return Err(AppError::new(
            "branch_duplicate",
            "已有同名本地分支，未创建分支，临时保存记录保持不变。",
        ));
    }
    let records = stash_records_in_guard(guard, git, root).await?;
    let Some(index) = records.iter().position(|record| record.oid == oid) else {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存（可能已过期或被删除），未创建分支。",
        ));
    };
    let stash_ref = format!("stash@{{{index}}}");
    let (program, args) = rev_parse_command(git, root, &stash_ref);
    let resolved = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if resolved.exit_code != 0 || normalized_oid(&resolved.stdout) != oid {
        return Err(AppError::new(
            "stash_identity",
            "这条记录的身份已经变化，未创建分支，临时保存记录保持不变。",
        ));
    }
    let before = status_in_guard(guard, backend, git, root).await?;
    let operation = crate::git::resolve::operation_in_guard(guard, git, root, &before).await?;
    if operation != "none" {
        return Err(AppError::new(
            "stash_branch_blocked",
            "仓库存在进行中的合并、变基、拣选、还原或未解决冲突，无法从临时保存新建分支。原分支与临时保存记录保持不变。",
        ));
    }
    if before.files.iter().any(|file| !file.untracked) {
        return Err(AppError::new(
            "local_changes",
            "工作区或暂存区存在未提交改动，无法安全切换并从临时保存新建分支。请先提交或临时保存后再试，原分支与临时保存记录保持不变。",
        ));
    }
    let original_branch = (!before.branch.detached && !before.branch.unborn)
        .then(|| before.branch.name.clone())
        .flatten();
    let original_head = before.branch.head_oid.clone();
    let before_unmerged = unmerged_path_set(&before);
    let (program, args) = stash_branch_command(git, root, branch_name, &stash_ref);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await?;
    let after = status_in_guard(guard, backend, git, root).await?;
    let after_records = stash_records_in_guard(guard, git, root).await?;
    let switched = after.branch.name.as_deref() == Some(branch_name);
    let conflict_paths = new_unmerged_paths(&after, &before_unmerged);
    let kept = after_records.iter().any(|record| record.oid == oid);
    if output.exit_code != 0 && (!switched || conflict_paths.is_empty()) {
        // 若 Git 已创建并切至新分支后在应用阶段失败（如与工作区未跟踪文件冲突），
        // 因前置已核验已跟踪工作区与暂存区完全干净，先用 `reset --hard HEAD` 清理本次半应用的
        // 已跟踪/暂存改动（不触碰未跟踪文件），再切回原分支并删除本次新建分支。
        let rolled_back = if switched {
            rollback_stash_branch_in_guard(
                guard,
                git,
                root,
                original_branch.as_deref(),
                original_head.as_deref(),
                branch_name,
            )
            .await
        } else {
            true
        };
        if !rolled_back {
            return Err(git_failure(
                "stash_branch_failed",
                &output,
                "从临时保存创建分支失败，且自动回滚到原分支未完全完成，请刷新后核对当前分支与工作区。",
            )
            .after_unconfirmed_write());
        }
        let text = command_text(&output);
        if let Some(problem) = classify_problem(&text) {
            return Err(problem_error(problem, &text));
        }
        return Err(git_failure(
            "stash_branch_failed",
            &output,
            "无法从临时保存创建分支，原分支与临时保存记录应保持不变。",
        ));
    }
    Ok(StashBranchOutcome {
        kept,
        conflicted: !conflict_paths.is_empty(),
        conflict_paths,
    })
}

async fn rollback_stash_branch_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    original_branch: Option<&str>,
    original_head: Option<&str>,
    created_branch: &str,
) -> bool {
    let (program, args) = reset_branch_command(git, root, ResetMode::Hard, "HEAD");
    let reset_ok = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await
        .is_ok_and(|out| out.exit_code == 0);
    if !reset_ok {
        return false;
    }
    let returned = if let Some(branch) = original_branch {
        let (program, args) = switch_command(git, root, branch);
        guard
            .run(CommandSpec {
                program,
                args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            })
            .await
            .is_ok_and(|out| out.exit_code == 0)
    } else if let Some(head) = original_head {
        let (program, args) = detach_at_command(git, root, head);
        guard
            .run(CommandSpec {
                program,
                args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            })
            .await
            .is_ok_and(|out| out.exit_code == 0)
    } else {
        false
    };
    if !returned {
        return false;
    }
    let (program, args) = delete_branch_command(git, root, created_branch, true);
    guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await
        .is_ok_and(|out| out.exit_code == 0)
}

struct StashApplyAttempt {
    output: ProcessOutput,
    before_unmerged: HashSet<String>,
    merge_in_progress: bool,
}

async fn apply_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    oid: &str,
) -> Result<StashApplyAttempt, AppError> {
    let records = stash_records_in_guard(guard, git, root).await?;
    if !records.iter().any(|record| record.oid == oid) {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未恢复，也没有删除其他记录。",
        ));
    }
    let before = status_in_guard(guard, backend, git, root).await?;
    let before_unmerged = unmerged_path_set(&before);
    let (program, args) = stash_apply_command(git, root, oid);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await?;
    let merge_in_progress = merge_head_present(guard, git, root).await?;
    Ok(StashApplyAttempt {
        output,
        before_unmerged,
        merge_in_progress,
    })
}

struct StashPopOutcome {
    applied: StashApplyAttempt,
    conflict_paths: Vec<String>,
    kept: bool,
}

async fn pop_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    oid: &str,
) -> Result<StashPopOutcome, AppError> {
    let applied = apply_in_guard(guard, backend, git, root, oid).await?;
    let after = status_in_guard(guard, backend, git, root).await?;
    let conflict_paths = new_unmerged_paths(&after, &applied.before_unmerged);
    if applied.output.exit_code == 0 && conflict_paths.is_empty() {
        delete_in_guard(guard, git, root, oid).await?;
        Ok(StashPopOutcome {
            applied,
            conflict_paths,
            kept: false,
        })
    } else {
        Ok(StashPopOutcome {
            applied,
            conflict_paths,
            kept: true,
        })
    }
}

fn unmerged_path_set(snapshot: &StatusSnapshot) -> HashSet<String> {
    snapshot
        .files
        .iter()
        .filter(|file| file.unmerged)
        .map(|file| file.path.clone())
        .collect()
}

fn new_unmerged_paths(snapshot: &StatusSnapshot, before: &HashSet<String>) -> Vec<String> {
    snapshot
        .files
        .iter()
        .filter(|file| file.unmerged && !before.contains(&file.path))
        .map(|file| file.path.clone())
        .collect()
}

fn stash_apply_note(conflicted: bool, merge_in_progress: bool) -> String {
    if !conflicted {
        return "已把改动恢复到工作区，临时保存记录仍保留。需要移除时请单独确认删除。".to_string();
    }
    if merge_in_progress {
        return "恢复发生冲突，原保存记录仍保留。仓库仍有正在进行的分支合并。请在改动里处理冲突文件。"
            .to_string();
    }
    "恢复发生冲突，原保存记录仍保留。这不是分支合并，没有可中止的合并。请在改动里处理冲突文件。"
        .to_string()
}

async fn merge_head_present(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<bool, AppError> {
    let (program, args) = rev_parse_command(git, root, "MERGE_HEAD");
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    Ok(output.exit_code == 0 && !normalized_oid(&output.stdout).is_empty())
}

async fn delete_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    oid: &str,
) -> Result<(), AppError> {
    let records = stash_records_in_guard(guard, git, root).await?;
    let Some(index) = records.iter().position(|record| record.oid == oid) else {
        return Err(AppError::new(
            "stash_missing",
            "没有找到这条临时保存，未删除其他记录。",
        ));
    };
    let stash_ref = format!("stash@{{{index}}}");
    let (program, args) = rev_parse_command(git, root, &stash_ref);
    let resolved = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if resolved.exit_code != 0 || normalized_oid(&resolved.stdout) != oid {
        return Err(AppError::new(
            "stash_identity",
            "这条记录的身份已经变化，未删除任何临时保存。",
        ));
    }
    let expected: HashSet<String> = records
        .iter()
        .filter(|record| record.oid != oid)
        .map(|record| record.oid.clone())
        .collect();
    let (program, args) = stash_drop_command(git, root, &stash_ref);
    let dropped = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await?;
    if dropped.exit_code != 0 {
        return Err(git_failure(
            "stash_failed",
            &dropped,
            "没有删除这条临时保存。",
        ));
    }
    let after = stash_records_in_guard(guard, git, root).await?;
    let actual: HashSet<String> = after.into_iter().map(|record| record.oid).collect();
    if actual.contains(oid) || actual != expected {
        return Err(AppError::new(
            "stash_identity",
            "删除后的记录与删除前核对的身份不一致。请刷新后确认，不要继续删除其他记录。",
        ));
    }
    Ok(())
}

async fn status_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
) -> Result<StatusSnapshot, AppError> {
    let (program, args) = status_command(git, root);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if output.exit_code != 0 {
        return Err(git_failure("status_failed", &output, "无法读取仓库状态。"));
    }
    let mut snapshot = parse_status(&output.stdout)?;
    snapshot.generation = backend.scheduler.current_generation(&repo_key(root));
    crate::git::ops::decorate_guard_status(guard, git, root, &mut snapshot).await;
    Ok(snapshot)
}

async fn ignored_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Vec<String>, AppError> {
    let (program, args) = ignored_files_command(git, root);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "stash_failed",
            &output,
            "无法确认忽略文件，因此没有保存。",
        ));
    }
    let mut paths = Vec::new();
    for part in output.stdout.split(|byte| *byte == 0) {
        if part.is_empty() {
            continue;
        }
        paths.push(String::from_utf8(part.to_vec()).map_err(|_| {
            AppError::new("stash_failed", "忽略文件的路径无法安全显示，因此没有保存。")
        })?);
    }
    Ok(paths)
}

async fn stash_records_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Vec<StashRecord>, AppError> {
    let (program, args) = stash_list_command(git, root);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "stash_failed",
            &output,
            "无法读取临时保存记录，未继续写入。",
        ));
    }
    parse_stash_list(&output.stdout)
}

async fn read_status(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let git = require_git(backend).await?;
    let (program, args) = status_command(&git.path, root);
    let scheduled = run_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        request_id,
        program,
        args,
        Some(generation),
    )
    .await
    .map_err(history_limit)?;
    status_from_output(backend, root, &scheduled).await
}

async fn read_log(
    backend: &Backend,
    root: &Path,
    _git: &Path,
    generation: u64,
    request_id: u64,
    command: (PathBuf, Vec<std::ffi::OsString>),
) -> Result<(Vec<u8>, u64), AppError> {
    let (output, generation) = read_output(backend, root, generation, request_id, command).await?;
    Ok((log_bytes(&output)?, generation))
}

async fn read_bytes(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    command: (PathBuf, Vec<std::ffi::OsString>),
) -> Result<(Vec<u8>, u64), AppError> {
    let (output, generation) = read_output(backend, root, generation, request_id, command).await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "history_failed",
            &output,
            "无法读取提交历史，未修改仓库。",
        ));
    }
    Ok((output.stdout, generation))
}

async fn read_output(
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
    .await
    .map_err(history_limit)?;
    Ok((scheduled.output, scheduled.generation))
}

fn log_bytes(output: &ProcessOutput) -> Result<Vec<u8>, AppError> {
    if output.exit_code == 0 {
        return Ok(output.stdout.clone());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
    if stderr.contains("does not have any commits") {
        return Ok(Vec::new());
    }
    if is_invalid_regex_stderr(&stderr) {
        return Err(AppError::new(
            "invalid_regex",
            "正则表达式语法无效，请检查筛选条件后重试。",
        ));
    }
    if stderr.contains("bad object")
        || stderr.contains("unknown revision")
        || stderr.contains("ambiguous argument")
        || stderr.contains("not a valid object name")
    {
        return Err(AppError::new(
            "commit_missing",
            "找不到这个提交，未改变当前分支、暂存区或工作区。",
        ));
    }
    Err(git_failure(
        "history_failed",
        output,
        "无法读取提交历史，未修改仓库。",
    ))
}

fn is_invalid_regex_stderr(stderr: &str) -> bool {
    stderr.contains("invalid regex")
        || stderr.contains("invalid regular expression")
        || stderr.contains("command line, '")
        || stderr.contains("unmatched [")
        || stderr.contains("unmatched (")
        || stderr.contains("unmatched )")
        || stderr.contains("unmatched {")
        || stderr.contains("unmatched }")
        || stderr.contains("invalid range end")
        || stderr.contains("invalid content of")
        || stderr.contains("invalid preceding regular expression")
        || stderr.contains("invalid back reference")
        || stderr.contains("invalid character class")
        || stderr.contains("invalid collation")
        || stderr.contains("trailing backslash")
        || stderr.contains("repetition-operator")
        || stderr.contains("nothing to repeat")
        || stderr.contains("parentheses not balanced")
        || stderr.contains("brackets not balanced")
}

#[allow(dead_code)]
fn validate_revision_input(rev: &str) -> Result<String, AppError> {
    let trimmed = rev.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_QUERY_CHARS
        || trimmed.starts_with('-')
        || trimmed
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(AppError::new(
            "invalid_revision",
            "提交标识无效，未读取或修改仓库。",
        ));
    }
    Ok(trimmed.to_string())
}

#[allow(dead_code)]
pub(crate) fn parse_line_history(
    bytes: &[u8],
    default_path: &str,
) -> Result<Vec<LineHistoryEntry>, AppError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(bytes);
    let prefix = format!("\u{1e}{LINE_HISTORY_MARKER}\u{1f}");
    let mut entries = Vec::new();
    let mut current_commit: Option<HistoryCommit> = None;
    let mut current_patch = String::new();

    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if let Some(body) = trimmed
            .strip_prefix(&prefix)
            .and_then(|rest| rest.strip_suffix('\u{1e}'))
        {
            if let Some(commit) = current_commit.take() {
                entries.push(build_line_history_entry(commit, &current_patch, default_path));
                current_patch.clear();
            }
            let fields: Vec<&str> = body.split('\u{1f}').collect();
            if fields.len() < 6 {
                return Err(AppError::new(
                    "history_parse",
                    "无法解析行历史提交信息，未修改仓库。",
                ));
            }
            let oid = validate_oid(fields[0])?;
            let parents = if fields[1].is_empty() {
                Vec::new()
            } else {
                fields[1]
                    .split_whitespace()
                    .map(|parent| parent.to_ascii_lowercase())
                    .collect()
            };
            let authored_at = fields[4].trim().parse::<i64>().map_err(|_| {
                AppError::new("history_parse", "无法解析行历史提交时间，未修改仓库。")
            })?;
            current_commit = Some(HistoryCommit {
                oid,
                parents,
                author_name: fields[2].to_string(),
                author_email: fields[3].to_string(),
                authored_at,
                summary: fields[5].to_string(),
                labels: Vec::new(),
            });
        } else if current_commit.is_some() {
            current_patch.push_str(line);
        }
    }

    if let Some(commit) = current_commit {
        entries.push(build_line_history_entry(commit, &current_patch, default_path));
    }
    Ok(entries)
}

#[allow(dead_code)]
fn build_line_history_entry(
    commit: HistoryCommit,
    raw_patch: &str,
    default_path: &str,
) -> LineHistoryEntry {
    let patch = raw_patch.trim_end_matches(['\r', '\n']).to_string();
    let file_path = extract_patch_path(&patch).unwrap_or_else(|| default_path.to_string());
    let lines = match parse_diff(patch.as_bytes(), false) {
        Ok(parsed) if !parsed.hunks.is_empty() => parsed
            .hunks
            .into_iter()
            .flat_map(|hunk| hunk.lines)
            .collect(),
        _ => fallback_diff_lines(&patch),
    };
    LineHistoryEntry {
        commit,
        file_path,
        patch,
        lines,
    }
}

#[allow(dead_code)]
fn extract_patch_path(patch: &str) -> Option<String> {
    let mut fallback = None;
    for line in patch.lines() {
        if let Some(rest) = line.strip_prefix("+++ ") {
            let trimmed = rest.trim();
            if trimmed != "/dev/null" {
                let path = trimmed.strip_prefix("b/").unwrap_or(trimmed);
                if !path.is_empty() {
                    return Some(path.to_string());
                }
            }
        } else if let Some(rest) = line.strip_prefix("--- ") {
            let trimmed = rest.trim();
            if trimmed != "/dev/null" {
                let path = trimmed.strip_prefix("a/").unwrap_or(trimmed);
                if !path.is_empty() {
                    fallback = Some(path.to_string());
                }
            }
        }
    }
    fallback
}

#[allow(dead_code)]
fn fallback_diff_lines(patch: &str) -> Vec<DiffLine> {
    let mut out = Vec::new();
    let mut in_hunk = false;
    let mut hunk_index: u32 = 0;
    for raw in patch.lines() {
        if raw.starts_with("@@") {
            let current = hunk_index;
            hunk_index = hunk_index.saturating_add(1);
            in_hunk = true;
            out.push(DiffLine {
                kind: "hunk".to_string(),
                text: raw.to_string(),
                old_no: None,
                new_no: None,
                hunk_index: Some(current),
                eol: None,
            });
            continue;
        }
        if !in_hunk {
            continue;
        }
        let kind = if raw.starts_with('+') {
            "add"
        } else if raw.starts_with('-') {
            "del"
        } else if raw.starts_with('\\') {
            "nonewline"
        } else {
            "context"
        };
        out.push(DiffLine {
            kind: kind.to_string(),
            text: raw.to_string(),
            old_no: None,
            new_no: None,
            hunk_index: Some(hunk_index.saturating_sub(1)),
            eol: None,
        });
    }
    out
}

pub(crate) fn parse_history_records(bytes: &[u8]) -> Result<Vec<HistoryCommit>, AppError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "history_encoding",
            "提交历史包含无法安全显示的内容，已停止读取且未修改仓库。",
        )
    })?;
    let mut commits = Vec::new();
    for record in text.split('\u{1e}') {
        let record = record.trim();
        if record.is_empty() {
            continue;
        }
        let fields: Vec<&str> = record.split('\u{1f}').collect();
        if fields.len() < 6 {
            return Err(AppError::new(
                "history_parse",
                "无法解析提交历史，未修改仓库。",
            ));
        }
        let parents = if fields[1].is_empty() {
            Vec::new()
        } else {
            fields[1]
                .split_whitespace()
                .map(|oid| oid.to_ascii_lowercase())
                .collect()
        };
        commits.push(HistoryCommit {
            oid: fields[0].trim().to_ascii_lowercase(),
            parents,
            author_name: fields[2].to_string(),
            author_email: fields[3].to_string(),
            authored_at: fields[4].trim().parse().unwrap_or(0),
            summary: fields[5..].join("\u{1f}"),
            labels: Vec::new(),
        });
    }
    Ok(commits)
}

struct Hit {
    oid: String,
    at: i64,
}

#[cfg(test)]
struct FollowRecord {
    oid: String,
    at: i64,
    /// 这个提交里文件的名字。下一页从这里继续 `--follow`。
    path_in_commit: String,
}

#[cfg(test)]
fn parse_follow_records(bytes: &[u8]) -> Result<Vec<FollowRecord>, AppError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "history_encoding",
            "提交历史包含无法安全显示的内容，已停止读取且未修改仓库。",
        )
    })?;
    let mut records = Vec::new();
    for chunk in text.split('\u{1e}') {
        let chunk = chunk.trim_start_matches(['\n', '\r', '\0']);
        if chunk.is_empty() {
            continue;
        }
        let header_end = chunk.find(['\n', '\0']).unwrap_or(chunk.len());
        let header = chunk[..header_end].trim_end_matches('\r');
        let body = if header_end < chunk.len() {
            &chunk[header_end + 1..]
        } else {
            ""
        };
        let mut parts = header.split('\u{1f}');
        let oid = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let at = parts.next().unwrap_or("").trim().parse().unwrap_or(0);
        if oid.len() < 4 || !oid.chars().all(|character| character.is_ascii_hexdigit()) {
            return Err(AppError::new(
                "history_parse",
                "无法解析提交标识，未修改仓库。",
            ));
        }
        records.push(FollowRecord {
            oid,
            at,
            path_in_commit: path_in_commit(body)?,
        });
    }
    Ok(records)
}

#[cfg(test)]
fn path_in_commit(body: &str) -> Result<String, AppError> {
    let fields: Vec<&str> = body
        .split('\0')
        .map(|field| field.trim_matches(['\n', '\r']))
        .filter(|field| !field.is_empty())
        .collect();
    if fields.is_empty() {
        return Err(follow_path_error());
    }
    let mut index = 0;
    let mut path: Option<&str> = None;
    while index < fields.len() {
        let status = fields[index];
        let renamed = status.starts_with('R') || status.starts_with('C');
        if renamed {
            if index + 2 >= fields.len() {
                return Err(follow_path_error());
            }
            path = Some(fields[index + 2]);
            index += 3;
        } else if index + 1 >= fields.len() {
            return Err(follow_path_error());
        } else {
            path = Some(fields[index + 1]);
            index += 2;
        }
    }
    path.map(ToString::to_string).ok_or_else(follow_path_error)
}

#[cfg(test)]
fn follow_path_error() -> AppError {
    AppError::new(
        "history_parse",
        "无法确定文件在该提交中的路径，未修改仓库。",
    )
}

fn parse_hits(bytes: &[u8]) -> Result<Vec<Hit>, AppError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "history_encoding",
            "提交历史包含无法安全显示的内容，已停止读取且未修改仓库。",
        )
    })?;
    let mut hits = Vec::new();
    for line in text.split(['\n', '\u{1e}']) {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('\u{1f}');
        let oid = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let at = parts.next().unwrap_or("0").trim().parse().unwrap_or(0);
        if oid.len() < 4 || !oid.chars().all(|character| character.is_ascii_hexdigit()) {
            return Err(AppError::new(
                "history_parse",
                "无法解析提交标识，未修改仓库。",
            ));
        }
        hits.push(Hit { oid, at });
    }
    Ok(hits)
}

fn merge_hits(groups: &[Vec<Hit>]) -> Vec<Hit> {
    let mut found: HashMap<String, i64> = HashMap::new();
    for hit in groups.iter().flatten() {
        found.entry(hit.oid.clone()).or_insert(hit.at);
    }
    let mut hits: Vec<Hit> = found.into_iter().map(|(oid, at)| Hit { oid, at }).collect();
    hits.sort_by(|left, right| {
        right
            .at
            .cmp(&left.at)
            .then_with(|| right.oid.cmp(&left.oid))
    });
    hits
}

pub(super) fn order_commits(
    oids: &[String],
    commits: Vec<HistoryCommit>,
) -> Result<Vec<HistoryCommit>, AppError> {
    let by_oid: HashMap<String, HistoryCommit> = commits
        .into_iter()
        .map(|commit| (commit.oid.clone(), commit))
        .collect();
    let mut ordered = Vec::with_capacity(oids.len());
    for oid in oids {
        let Some(commit) = by_oid.get(oid) else {
            return Err(AppError::new(
                "history_failed",
                "有提交在读取期间对不上，请重新搜索。未修改仓库。",
            ));
        };
        ordered.push(commit.clone());
    }
    Ok(ordered)
}

fn parse_ref_labels(bytes: &[u8]) -> Result<HashMap<String, Vec<HistoryLabel>>, AppError> {
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "history_encoding",
            "分支标签包含无法安全显示的内容，已停止读取且未修改仓库。",
        )
    })?;
    let mut labels: HashMap<String, Vec<HistoryLabel>> = HashMap::new();
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('\t');
        let oid = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let refname = parts.next().unwrap_or("").trim();
        let head = parts.next().unwrap_or("").trim();
        if oid.is_empty() || refname.is_empty() {
            continue;
        }
        let Some(label) = label_from_ref(refname, head == "*") else {
            continue;
        };
        labels.entry(oid).or_default().push(label);
    }
    for values in labels.values_mut() {
        values.sort_by(|left, right| {
            left.kind
                .cmp(&right.kind)
                .then_with(|| left.name.cmp(&right.name))
        });
        values.dedup_by(|left, right| left.kind == right.kind && left.name == right.name);
        values.truncate(MAX_LABELS);
    }
    Ok(labels)
}

fn label_from_ref(refname: &str, current: bool) -> Option<HistoryLabel> {
    if refname == "HEAD" {
        return Some(HistoryLabel {
            name: "HEAD".to_string(),
            kind: "head".to_string(),
            current: true,
        });
    }
    if let Some(name) = refname.strip_prefix("refs/heads/") {
        if name.is_empty() {
            return None;
        }
        return Some(HistoryLabel {
            name: name.to_string(),
            kind: "branch".to_string(),
            current,
        });
    }
    if let Some(name) = refname.strip_prefix("refs/remotes/") {
        if name.is_empty() || name.ends_with("/HEAD") {
            return None;
        }
        return Some(HistoryLabel {
            name: name.to_string(),
            kind: "remote".to_string(),
            current: false,
        });
    }
    if let Some(name) = refname.strip_prefix("refs/tags/") {
        if name.is_empty() {
            return None;
        }
        return Some(HistoryLabel {
            name: name.to_string(),
            kind: "tag".to_string(),
            current: false,
        });
    }
    None
}

fn attach_labels(commits: &mut [HistoryCommit], labels: &HashMap<String, Vec<HistoryLabel>>) {
    for commit in commits {
        if let Some(found) = labels.get(&commit.oid) {
            commit.labels.clone_from(found);
        }
    }
}

pub(crate) fn parse_name_status(bytes: &[u8]) -> Result<Vec<CommitFileChange>, AppError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let mut parts = Vec::new();
    let mut start = 0;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == 0 {
            parts.push(&bytes[start..index]);
            start = index + 1;
        }
    }
    if start < bytes.len() {
        parts.push(&bytes[start..]);
    }
    let mut files = Vec::new();
    let mut index = 0;
    while index < parts.len() {
        let code = utf8_piece(parts[index])?;
        if code.is_empty() {
            index += 1;
            continue;
        }
        let kind = code.chars().next().unwrap_or('?');
        if kind == 'R' || kind == 'C' {
            if index + 2 >= parts.len() {
                return Err(name_status_error());
            }
            files.push(CommitFileChange {
                original_path: Some(utf8_piece(parts[index + 1])?),
                path: utf8_piece(parts[index + 2])?,
                status: status_name(kind),
                additions: None,
                deletions: None,
                binary: false,
                old_size: None,
                new_size: None,
            });
            index += 3;
        } else {
            if index + 1 >= parts.len() {
                return Err(name_status_error());
            }
            files.push(CommitFileChange {
                path: utf8_piece(parts[index + 1])?,
                original_path: None,
                status: status_name(kind),
                additions: None,
                deletions: None,
                binary: false,
                old_size: None,
                new_size: None,
            });
            index += 2;
        }
    }
    Ok(files)
}

fn status_name(kind: char) -> String {
    match kind {
        'A' => "added",
        'M' => "modified",
        'D' => "deleted",
        'R' => "renamed",
        'C' => "copied",
        'T' => "typeChanged",
        _ => "unknown",
    }
    .to_string()
}

pub(crate) fn parse_stash_list(bytes: &[u8]) -> Result<Vec<StashRecord>, AppError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "stash_failed",
            "临时保存记录包含无法安全显示的内容，未继续写入。",
        )
    })?;
    let mut records = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.splitn(4, '\u{1f}');
        let oid = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let at = parts.next().unwrap_or("0").trim().parse().unwrap_or(0);
        let third = parts.next().unwrap_or("");
        let (parent_oid, message) = match parts.next() {
            Some(msg) => {
                let first_parent = third
                    .split_whitespace()
                    .next()
                    .map(|parent| parent.trim().to_ascii_lowercase())
                    .filter(|parent| validate_oid(parent).is_ok());
                (first_parent, msg.trim().to_string())
            }
            None => (None, third.trim().to_string()),
        };
        if validate_oid(&oid).is_err() {
            return Err(AppError::new(
                "stash_failed",
                "临时保存记录的标识无法核对，未继续写入。",
            ));
        }
        records.push(StashRecord {
            oid,
            message,
            committed_at: at,
            parent_oid,
        });
    }
    Ok(records)
}

fn choose_parent(
    commit: &HistoryCommit,
    requested: Option<&str>,
) -> Result<Option<String>, AppError> {
    if commit.parents.is_empty() {
        if requested
            .map(str::trim)
            .is_some_and(|parent| !parent.is_empty())
        {
            return Err(AppError::new(
                "invalid_revision",
                "首个提交没有父提交。差异按空树比较，未修改仓库。",
            ));
        }
        return Ok(None);
    }
    match requested.map(str::trim).filter(|parent| !parent.is_empty()) {
        Some(parent) => {
            let parent = validate_oid(parent)?;
            if !commit.parents.iter().any(|item| item == &parent) {
                return Err(AppError::new(
                    "invalid_revision",
                    "所选父提交不属于这个提交，未修改仓库。",
                ));
            }
            Ok(Some(parent))
        }
        None => Ok(Some(commit.parents[0].clone())),
    }
}

fn diff_paths(file: &CommitFileChange, requested: &Path) -> Result<Vec<PathBuf>, AppError> {
    let mut paths = Vec::new();
    if let Some(original) = &file.original_path {
        paths.push(safe_relative(original)?);
    }
    if paths.iter().all(|path| path != requested) {
        paths.push(requested.to_path_buf());
    }
    Ok(paths)
}

fn validate_stash_options(options: &StashOptions) -> Result<StashOptions, AppError> {
    if options.staged_only && options.include_untracked {
        return Err(AppError::new(
            "stash_options_conflict",
            "「仅保存已暂存改动（--staged）」不能与「包含未跟踪文件」同时使用。",
        ));
    }
    if options.staged_only && options.keep_index {
        return Err(AppError::new(
            "stash_options_conflict",
            "「仅保存已暂存改动（--staged）」不能与「保留已暂存改动（--keep-index）」同时使用。",
        ));
    }
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    for raw in &options.paths {
        let relative = safe_relative(raw)?;
        let normalized = relative.to_string_lossy().replace('\\', "/");
        if seen.insert(normalized.clone()) {
            paths.push(normalized);
        }
    }
    Ok(StashOptions {
        include_untracked: options.include_untracked,
        staged_only: options.staged_only,
        keep_index: options.keep_index,
        paths,
    })
}

fn validate_stash_branch_name(name: &str) -> Result<String, AppError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.ends_with('.')
        || trimmed.ends_with(".lock")
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control() || matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\'))
    {
        return Err(AppError::new(
            "branch_invalid",
            "分支名称无效，未创建分支，临时保存记录保持不变。",
        ));
    }
    Ok(trimmed.to_string())
}

fn matches_selected_stash_path(file: &crate::model::FileChange, selected: &[String]) -> bool {
    if selected.is_empty() {
        return true;
    }
    let path = file.path.replace('\\', "/");
    let original = file
        .original_path
        .as_deref()
        .map(|orig| orig.replace('\\', "/"));
    selected
        .iter()
        .any(|item| item == &path || original.as_deref() == Some(item.as_str()))
}

fn expand_stash_paths(snapshot: &StatusSnapshot, selected: &[String]) -> Vec<String> {
    if selected.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for path in selected {
        if seen.insert(path.clone()) {
            out.push(path.clone());
        }
    }
    for file in &snapshot.files {
        if matches_selected_stash_path(file, selected) {
            if let Some(orig) = file.original_path.as_deref() {
                let normalized = orig.replace('\\', "/");
                if seen.insert(normalized.clone()) {
                    out.push(normalized);
                }
            }
        }
    }
    out
}

fn build_preview_from_snapshot(
    snapshot: &StatusSnapshot,
    ignored: &[String],
    options: &StashOptions,
) -> StashPreview {
    let mut tracked = Vec::new();
    let mut staged = Vec::new();
    let mut untracked = Vec::new();
    let blocked = snapshot.files.iter().any(|file| file.unmerged);
    for file in &snapshot.files {
        if !matches_selected_stash_path(file, &options.paths) {
            continue;
        }
        if file.untracked {
            untracked.push(file.path.clone());
        } else {
            if file.staged != ChangeKind::None {
                staged.push(file.path.clone());
            }
            if file.staged != ChangeKind::None || file.unstaged != ChangeKind::None {
                tracked.push(file.path.clone());
            }
        }
    }
    let will_save: Vec<String> = if options.staged_only {
        staged.clone()
    } else {
        let mut combined = tracked.clone();
        if options.include_untracked {
            combined.extend(untracked.iter().cloned());
        }
        combined
    };
    let (can_save, summary) = if blocked {
        (
            false,
            "工作区有未解决冲突，不能临时保存。忽略文件也不会被保存。".to_string(),
        )
    } else if options.staged_only {
        let can_save = !staged.is_empty();
        let summary = if can_save {
            if options.paths.is_empty() {
                format!(
                    "将仅保存已暂存改动 {} 个（--staged），未暂存改动与未跟踪文件留在工作区。忽略文件 {} 个不会保存。",
                    staged.len(),
                    ignored.len()
                )
            } else {
                format!(
                    "将仅保存所选路径内的已暂存改动 {} 个（--staged），其余改动留在工作区。忽略文件 {} 个不会保存。",
                    staged.len(),
                    ignored.len()
                )
            }
        } else if options.paths.is_empty() {
            format!(
                "暂存区为空，没有可按 --staged 保存的改动。忽略文件 {} 个不会保存。",
                ignored.len()
            )
        } else {
            format!(
                "所选路径内没有已暂存改动，无法按 --staged 保存。忽略文件 {} 个不会保存。",
                ignored.len()
            )
        };
        (can_save, summary)
    } else {
        let (can_save, mut summary) = scope_summary(
            tracked.len(),
            untracked.len(),
            ignored.len(),
            options.include_untracked,
        );
        if !options.paths.is_empty() {
            summary = if can_save {
                format!(
                    "仅限定在所选 {} 个路径内：将保存 {} 个文件。{}",
                    options.paths.len(),
                    will_save.len(),
                    summary
                )
            } else {
                format!(
                    "所选 {} 个路径内没有可保存的改动。{}",
                    options.paths.len(),
                    summary
                )
            };
        }
        if options.keep_index && can_save {
            summary.push_str("已暂存改动将保留在暂存区（--keep-index）。");
        }
        (can_save, summary)
    };
    StashPreview {
        tracked_count: tracked.len() as u32,
        untracked_count: untracked.len() as u32,
        ignored_count: ignored.len() as u32,
        tracked_paths: take_paths(&tracked, MAX_PREVIEW_PATHS),
        untracked_paths: take_paths(&untracked, MAX_PREVIEW_PATHS),
        ignored_paths: take_paths(ignored, MAX_IGNORED_NAMES),
        include_untracked: options.include_untracked,
        staged_only: options.staged_only,
        keep_index: options.keep_index,
        staged_count: staged.len() as u32,
        staged_paths: take_paths(&staged, MAX_PREVIEW_PATHS),
        selected_paths: take_paths(&options.paths, MAX_PREVIEW_PATHS),
        will_save_count: will_save.len() as u32,
        will_save_paths: take_paths(&will_save, MAX_PREVIEW_PATHS),
        can_save,
        summary,
    }
}

fn scope_summary(
    tracked: usize,
    untracked: usize,
    ignored: usize,
    include_untracked: bool,
) -> (bool, String) {
    let can_save = tracked > 0 || (include_untracked && untracked > 0);
    let untracked_text = if include_untracked {
        format!("未跟踪文件 {untracked} 个会一并保存。")
    } else if untracked > 0 {
        format!("未跟踪文件 {untracked} 个这次不保存。")
    } else {
        "没有未跟踪文件。".to_string()
    };
    let lead = if can_save {
        format!("将保存已跟踪的暂存和未暂存改动 {tracked} 个。")
    } else {
        "没有可保存的内容。".to_string()
    };
    (
        can_save,
        format!("{lead}{untracked_text}忽略文件 {ignored} 个不会保存。"),
    )
}

fn take_paths(paths: &[String], limit: usize) -> Vec<String> {
    paths.iter().take(limit).cloned().collect()
}

fn bounded_body(bytes: &[u8]) -> Result<String, AppError> {
    let text = String::from_utf8(bytes.to_vec()).map_err(|_| {
        AppError::new(
            "history_encoding",
            "提交说明包含无法安全显示的内容，已停止读取且未修改仓库。",
        )
    })?;
    if text.chars().count() <= MAX_BODY_CHARS {
        return Ok(text);
    }
    let mut body: String = text.chars().take(MAX_BODY_CHARS).collect();
    body.push_str("\n…说明过长，已停止继续读取。");
    Ok(body)
}

fn normalize_query(query: &str) -> Result<String, AppError> {
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(AppError::new("invalid_query", "搜索内容过长，未读取历史。"));
    }
    if query.contains(['\0', '\n', '\r']) {
        return Err(AppError::new(
            "invalid_query",
            "搜索内容包含无法安全传递的字符，未读取历史。",
        ));
    }
    Ok(query.trim().to_string())
}

fn normalize_stash_message(message: &str) -> Result<Option<String>, AppError> {
    if message.contains('\0') {
        return Err(AppError::new(
            "invalid_message",
            "说明包含无法保存的字符，未保存改动。",
        ));
    }
    if message.chars().count() > MAX_STASH_MESSAGE_CHARS {
        return Err(AppError::new("invalid_message", "说明过长，未保存改动。"));
    }
    if contains_secret(message) {
        return Err(AppError::new(
            "stash_secret",
            "说明包含疑似凭据或私钥，未保存改动。",
        ));
    }
    let trimmed = message.trim();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed.to_string()))
    }
}

fn is_oid_prefix(query: &str) -> bool {
    (4..=64).contains(&query.len()) && query.chars().all(|character| character.is_ascii_hexdigit())
}

pub(crate) fn validate_oid(oid: &str) -> Result<String, AppError> {
    let oid = oid.trim().to_ascii_lowercase();
    if (oid.len() == 40 || oid.len() == 64)
        && oid.chars().all(|character| character.is_ascii_hexdigit())
    {
        Ok(oid)
    } else {
        Err(AppError::new(
            "invalid_revision",
            "提交标识无效，未读取或修改仓库。",
        ))
    }
}

fn normalized_oid(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_ascii_lowercase()
}

fn repo_root(path: &str) -> Result<PathBuf, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    if !root.join(".git").exists() {
        return Err(AppError::new(
            "not_repository",
            "该目录不是 Git 仓库，未执行此操作。",
        ));
    }
    Ok(root)
}

fn ensure_no_index_lock(root: &Path) -> Result<(), AppError> {
    let git_dir = root.join(".git");
    if git_dir.is_dir() && git_dir.join("index.lock").exists() {
        return Err(AppError::new(
            "index_lock",
            "索引锁仍在，可能有另一个 Git 进程正在写入。未删除该锁，也没有保存或恢复改动。",
        ));
    }
    Ok(())
}

async fn stash_lock<'a>(
    backend: &'a Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<WriteGuard<'a, RealRunner>, AppError> {
    let key = repo_key(root);
    backend
        .scheduler
        .lock_write(&key, request_id, generation)
        .await
}

fn capture_limit(backend: &Backend) -> usize {
    backend.runner.output_limit.min(DIFF_PREVIEW_BYTES)
}

fn diff_failed(output: &ProcessOutput) -> bool {
    output.exit_code > 1
}

fn history_limit(error: AppError) -> AppError {
    if error.code == "output_limit" {
        let generation = error.generation;
        let mapped = AppError::new(
            "history_truncated",
            "历史输出达到上限，没有把不完整结果当成无匹配。请缩小说明、作者或提交标识。",
        );
        if let Some(generation) = generation {
            mapped.with_generation(generation)
        } else {
            mapped
        }
    } else {
        error
    }
}

fn attach_generation(error: AppError, generation: u64) -> AppError {
    if error.generation.is_some() {
        error
    } else {
        error.with_generation(generation)
    }
}

fn command_text(output: &ProcessOutput) -> String {
    format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    )
}

fn utf8_piece(bytes: &[u8]) -> Result<String, AppError> {
    String::from_utf8(bytes.to_vec()).map_err(|_| name_status_error())
}

fn name_status_error() -> AppError {
    AppError::new("history_parse", "无法解析提交中的文件，未修改仓库。")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    use crate::git::command::{stash_push_command, HISTORY_PAGE_SIZE};

    fn git(dir: &Path, args: &[&str]) {
        git_env(dir, &[], args);
    }

    fn git_exit(dir: &Path, args: &[&str]) -> std::process::ExitStatus {
        Command::new(crate::test_support::system_git())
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
            .unwrap()
    }

    fn git_env(dir: &Path, env: &[(&str, &str)], args: &[&str]) {
        let mut command = Command::new(crate::test_support::system_git());
        command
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
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com");
        for (key, value) in env {
            command.env(key, value);
        }
        let status = command.status().unwrap();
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

    fn stamp(dir: &Path) -> String {
        format!(
            "{}\n{}\n{}",
            git_text(dir, &["rev-parse", "HEAD"]),
            git_text(dir, &["status", "--porcelain=v2", "-z"]),
            git_text(dir, &["write-tree"])
        )
    }

    #[tokio::test]
    async fn commit_details_share_metadata_reads_and_keep_file_directories() {
        let fixture = crate::test_support::git_fixture("history-multi-read");
        let trace = fixture.path().join("git-trace.log");
        let backend = fixture
            .backend_with_extra_env(vec![("GIT_TRACE".into(), trace.as_os_str().to_os_string())]);
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let mut ids = Vec::new();
        for index in 0..3 {
            fs::write(repo.join("file.txt"), format!("line {index}\n")).unwrap();
            git(&repo, &["add", "."]);
            git(
                &repo,
                &[
                    "commit",
                    "-m",
                    &format!("commit-{index}"),
                    "-m",
                    &format!("正文 {index}"),
                ],
            );
            ids.push(git_text(&repo, &["rev-parse", "HEAD"]));
        }
        let gen = generation(&backend, &repo);
        for (index, oid) in ids.iter().enumerate() {
            let detail =
                commit_detail(&backend, &repo_key(&repo), oid, None, gen, index as u64 + 1)
                    .await
                    .unwrap();
            assert_eq!(detail.commit.oid, *oid);
            assert!(detail.body.contains(&format!("正文 {index}")));
            assert_eq!(detail.files[0].path, "file.txt");
        }
        let metadata = fs::read_to_string(&trace).unwrap();
        assert_eq!(
            metadata
                .lines()
                .filter(|line| line.contains("built-in: git log "))
                .count(),
            3,
            "每份详情用一次 log 同时读取头信息和正文"
        );
        for (index, oid) in ids.iter().enumerate() {
            commit_file_diff(
                &backend,
                &repo_key(&repo),
                oid,
                None,
                "file.txt",
                gen,
                100 + index as u64,
                0,
                0,
                3,
                false,
            )
            .await
            .unwrap();
        }
        let trace = fs::read_to_string(&trace).unwrap();
        assert_eq!(
            trace
                .lines()
                .filter(|line| line.contains("built-in: git diff-tree "))
                .count(),
            3,
            "逐提交读取差异时不重复扫描已读取的文件目录"
        );
        assert_eq!(
            trace
                .lines()
                .filter(|line| line.contains("built-in: git diff --numstat "))
                .count(),
            3
        );
    }

    #[tokio::test]
    async fn immutable_diff_pages_reuse_git_and_separate_context_generation_and_text_mode() {
        let fixture = crate::test_support::git_fixture("history-diff-cache");
        let trace = fixture.path().join("trace.log");
        let backend = fixture
            .backend_with_extra_env(vec![("GIT_TRACE".into(), trace.as_os_str().to_os_string())]);
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("file.txt"), "changed\n".repeat(5000)).unwrap();
        git(&repo, &["commit", "-am", "edit"]);
        let oid = git_text(&repo, &["rev-parse", "HEAD"]);
        let gen = generation(&backend, &repo);
        let count = || {
            fs::read_to_string(&trace)
                .unwrap()
                .lines()
                .filter(|line| line.contains("built-in: git diff ") && line.contains("--unified="))
                .count()
        };
        let mut token = String::new();
        for (id, offset) in [(801, 0), (802, 400), (803, 800)] {
            let diff = commit_file_diff(
                &backend,
                &repo_key(&repo),
                &oid,
                Some(&base),
                "file.txt",
                gen,
                id,
                offset,
                400,
                3,
                false,
            )
            .await
            .unwrap();
            assert_eq!((diff.additions, diff.deletions), (5000, 1));
            assert_eq!(diff.offset, offset);
            assert_eq!(diff.lines.len(), 400);
            if token.is_empty() {
                token = diff.snapshot;
            } else {
                assert_eq!(token, diff.snapshot);
            }
        }
        assert_eq!(count(), 1, "翻页复用同一补丁，不重复启动 Git");
        commit_file_diff(
            &backend,
            &repo_key(&repo),
            &oid,
            Some(&base),
            "file.txt",
            gen,
            804,
            0,
            400,
            0,
            false,
        )
        .await
        .unwrap();
        assert_eq!(count(), 2, "上下文选项独立缓存");
        commit_file_diff(
            &backend,
            &repo_key(&repo),
            &oid,
            Some(&base),
            "file.txt",
            gen,
            805,
            0,
            400,
            3,
            true,
        )
        .await
        .unwrap();
        assert_eq!(count(), 3, "按文本查看独立缓存");
        let next = backend.scheduler.bump_generation(&repo_key(&repo));
        assert_eq!(
            commit_file_diff(
                &backend,
                &repo_key(&repo),
                &oid,
                Some(&base),
                "file.txt",
                gen,
                806,
                0,
                400,
                3,
                false
            )
            .await
            .unwrap_err()
            .code,
            "stale"
        );
        commit_file_diff(
            &backend,
            &repo_key(&repo),
            &oid,
            Some(&base),
            "file.txt",
            next,
            807,
            0,
            400,
            3,
            false,
        )
        .await
        .unwrap();
        assert_eq!(count(), 4, "代次变化后重新验证 Git");
    }

    #[tokio::test]
    async fn file_directory_cache_is_scoped_to_commit_parent_repo_and_generation() {
        let fixture = crate::test_support::git_fixture("history-file-cache");
        let trace = fixture.path().join("trace.log");
        let backend = fixture
            .backend_with_extra_env(vec![("GIT_TRACE".into(), trace.as_os_str().to_os_string())]);
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("file.txt"), "changed\n").unwrap();
        git(&repo, &["commit", "-am", "edit"]);
        let oid = git_text(&repo, &["rev-parse", "HEAD"]);
        let git = require_git(&backend).await.unwrap();
        let gen = generation(&backend, &repo);
        let first = load_commit_files(&backend, &repo, &git.path, &oid, Some(&base), gen)
            .await
            .unwrap();
        let second = load_commit_files(&backend, &repo, &git.path, &oid, Some(&base), gen)
            .await
            .unwrap();
        assert_eq!(first.0[0].path, second.0[0].path);
        for request_id in [301, 302] {
            let diff = commit_file_diff(
                &backend,
                &repo_key(&repo),
                &oid,
                Some(&base),
                "file.txt",
                gen,
                request_id,
                0,
                0,
                3,
                false,
            )
            .await
            .unwrap();
            assert_eq!(diff.additions, 1);
            assert_eq!(diff.deletions, 1);
        }
        assert_eq!(
            fs::read_to_string(&trace)
                .unwrap()
                .lines()
                .filter(|line| line.contains("built-in: git diff --numstat "))
                .count(),
            1,
            "file previews reuse the directory's complete line counts"
        );
        assert_eq!(
            fs::read_to_string(&trace)
                .unwrap()
                .lines()
                .filter(|line| line.contains("built-in: git diff-tree "))
                .count(),
            1
        );
        let next = backend.scheduler.bump_generation(&repo_key(&repo));
        assert_eq!(
            load_commit_files(&backend, &repo, &git.path, &oid, Some(&base), gen)
                .await
                .unwrap_err()
                .code,
            "stale"
        );
        load_commit_files(&backend, &repo, &git.path, &oid, Some(&base), next)
            .await
            .unwrap();
        load_commit_files(&backend, &repo, &git.path, &base, None, next)
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(&trace)
                .unwrap()
                .lines()
                .filter(|line| line.contains("built-in: git diff-tree "))
                .count(),
            3
        );
    }

    fn generation(backend: &Backend, root: &Path) -> u64 {
        backend.scheduler.current_generation(&repo_key(root))
    }

    #[tokio::test]
    async fn commit_detail_reports_valid_invalid_unverifiable_and_unsigned_signatures() {
        let fixture = crate::test_support::git_fixture("history-signature");
        let keys = fixture.path().join("keys");
        fs::create_dir_all(&keys).unwrap();
        let key = keys.join("signer");
        let keygen = Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "signer@example.com", "-f"])
            .arg(&key)
            .status()
            .expect("需要 ssh-keygen 生成测试签名密钥");
        assert!(keygen.success());
        let public = keys.join("signer.pub");
        let allowed = keys.join("allowed_signers");
        fs::write(
            &allowed,
            format!("signer@example.com {}", fs::read_to_string(&public).unwrap()),
        )
        .unwrap();

        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "gpg.format", "ssh"]);
        git(&repo, &["config", "user.signingkey", public.to_str().unwrap()]);
        fs::write(repo.join("file.txt"), "signed\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-S", "-m", "signed"]);
        let signed = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("file.txt"), "plain\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "--no-gpg-sign", "-m", "plain"]);
        let unsigned = git_text(&repo, &["rev-parse", "HEAD"]);
        // 篡改：保留原签名，只改提交说明，再写回对象库。
        let object = git_text(&repo, &["cat-file", "commit", &signed]);
        assert!(commit_has_signature(object.as_bytes()));
        let forged = format!("{}\n", object.replacen("\n\nsigned", "\n\nsigned-but-edited", 1));
        let forged_path = fixture.path().join("forged-commit");
        fs::write(&forged_path, forged).unwrap();
        let tampered = git_text(
            &repo,
            &["hash-object", "-t", "commit", "-w", forged_path.to_str().unwrap()],
        );
        assert_ne!(tampered, signed);

        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let before = stamp(&root);
        let detail = |oid: String, request: u64| {
            let backend = &backend;
            let root = &root;
            async move {
                let generation = generation(backend, root);
                commit_detail(backend, &repo_key(root), &oid, None, generation, request)
                    .await
                    .unwrap()
                    .signature
                    .unwrap()
            }
        };

        // 未配置 allowedSignersFile：Git 对带签名的提交也给 N，必须记为无法验证而不是未签名。
        let missing = detail(signed.clone(), 1).await;
        assert_eq!(missing.status, "unverifiable", "{missing:?}");
        assert!(missing.note.contains("allowedSignersFile"));
        let plain = detail(unsigned.clone(), 2).await;
        assert_eq!(plain.status, "unsigned");
        assert!(plain.signer.is_none() && plain.key.is_none());

        git(
            &repo,
            &["config", "gpg.ssh.allowedSignersFile", allowed.to_str().unwrap()],
        );
        let valid = detail(signed.clone(), 3).await;
        assert_eq!(valid.status, "valid", "{valid:?}");
        assert_eq!(valid.signer.as_deref(), Some("signer@example.com"));
        assert!(valid.key.as_deref().unwrap_or("").starts_with("SHA256:"));
        let invalid = detail(tampered, 4).await;
        assert_eq!(invalid.status, "invalid", "{invalid:?}");
        let plain = detail(unsigned, 5).await;
        assert_eq!(plain.status, "unsigned");
        assert_eq!(stamp(&root), before);
    }

    #[test]
    fn signature_codes_map_to_four_states() {
        assert_eq!(parse_signature(b"G\x1fa@b\x1fK\x1fFP").status, "valid");
        assert_eq!(parse_signature(b"G\x1fa@b\x1fK\x1fFP").key.as_deref(), Some("FP"));
        assert_eq!(parse_signature(b"B\x1f\x1f\x1f").status, "invalid");
        assert_eq!(parse_signature(b"R\x1f\x1f\x1f").status, "invalid");
        for code in ["U", "X", "Y", "E", "N", ""] {
            assert_eq!(
                parse_signature(format!("{code}\x1f\x1f\x1f").as_bytes()).status,
                "unverifiable"
            );
        }
        assert!(!commit_has_signature(b"tree x\nauthor a\n\ngpgsig in body\n"));
        assert!(commit_has_signature(b"tree x\ngpgsig-sha256 -----BEGIN\n\nmsg\n"));
    }

    #[tokio::test]
    async fn unpushed_scope_follows_upstream_and_falls_back_to_remotes() {
        let fixture = crate::test_support::git_fixture("history-unpushed");
        let trace = fixture.path().join("trace.log");
        let backend = fixture
            .backend_with_extra_env(vec![("GIT_TRACE".into(), trace.as_os_str().to_os_string())]);
        let trace_contents = || fs::read_to_string(&trace).unwrap();
        let unborn = fixture.repo("unborn");
        git(&unborn, &["init", "-b", "main"]);
        let unborn_root = canonical_existing(&unborn).unwrap();
        let request = HistoryRequest { scope: "unpushed".to_string(), ..HistoryRequest::default() };
        let empty = history_page(&backend, &repo_key(&unborn_root), &request, generation(&backend, &unborn_root), 1)
            .await
            .unwrap();
        assert!(empty.commits.is_empty(), "还没有提交的分支不报错");

        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let commit = |message: &str| {
            fs::write(repo.join("file.txt"), message).unwrap();
            git(&repo, &["add", "."]);
            git(&repo, &["commit", "-m", message]);
            git_text(&repo, &["rev-parse", "HEAD"])
        };
        let a = commit("a");
        let b = commit("b");
        let c = commit("c");
        git(&repo, &["remote", "add", "origin", "../nowhere"]);
        git(&repo, &["update-ref", "refs/remotes/origin/main", &a]);
        let root = canonical_existing(&repo).unwrap();
        let oids = |page: &HistoryPage| page.commits.iter().map(|commit| commit.oid.clone()).collect::<Vec<_>>();

        // 没有上游：任何远程分支上都还没有的提交。
        let before = trace_contents().len();
        let page = history_page(&backend, &repo_key(&root), &request, generation(&backend, &root), 2)
            .await
            .unwrap();
        assert_eq!(page.scope, "unpushed");
        assert_eq!(oids(&page), vec![c.clone(), b.clone()]);
        let after = trace_contents();
        assert_eq!(after[before..].matches("built-in: git rev-parse ").count(), 1);

        // 有上游：按上游计算，与状态栏的领先数一致；别的远程分支上有也不算推送到了上游。
        git(&repo, &["update-ref", "refs/remotes/origin/main", &b]);
        git(&repo, &["branch", "--set-upstream-to=origin/main", "main"]);
        git(&repo, &["update-ref", "refs/remotes/origin/other", &c]);
        let page = history_page(&backend, &repo_key(&root), &request, generation(&backend, &root), 3)
            .await
            .unwrap();
        assert_eq!(oids(&page), vec![c.clone()]);

        git(&repo, &["update-ref", "refs/remotes/origin/main", &c]);
        let before = trace_contents().len();
        let page = history_page(&backend, &repo_key(&root), &request, generation(&backend, &root), 4)
            .await
            .unwrap();
        assert!(page.commits.is_empty());
        assert_eq!(page.state, "no_match");
        assert_eq!(page.head.as_deref(), Some("main"));
        assert_eq!(page.branches, vec!["main"]);
        let after = trace_contents();
        for command in ["git log ", "git rev-list ", "refs/tags"] {
            assert!(!after[before..].contains(command), "{command}: {}", &after[before..]);
        }

        // detached HEAD 不会沿用刚才分支的上游，仍排除已有的远程提交。
        git(&repo, &["update-ref", "refs/remotes/origin/main", &a]);
        git(&repo, &["update-ref", "-d", "refs/remotes/origin/other"]);
        git(&repo, &["checkout", "--detach"]);
        let page = history_page(&backend, &repo_key(&root), &request, generation(&backend, &root), 5)
            .await
            .unwrap();
        assert_eq!(oids(&page), vec![c, b]);
        assert!(page.head.is_none());
    }

    #[tokio::test]
    async fn incoming_scope_lists_upstream_only_commits_and_is_empty_without_upstream() {
        let fixture = crate::test_support::git_fixture("history-incoming");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let commit = |message: &str| {
            fs::write(repo.join("file.txt"), message).unwrap();
            git(&repo, &["add", "."]);
            git(&repo, &["commit", "-m", message]);
            git_text(&repo, &["rev-parse", "HEAD"])
        };
        let base = commit("base");
        let up1 = commit("up1");
        let up2 = commit("up2");
        git(&repo, &["reset", "--hard", &base]);
        let local = commit("local");
        let root = canonical_existing(&repo).unwrap();
        let request = HistoryRequest { scope: "incoming".to_string(), ..HistoryRequest::default() };
        let oids = |page: &HistoryPage| page.commits.iter().map(|commit| commit.oid.clone()).collect::<Vec<_>>();

        // 没有上游：没有可带入的提交，不回退到当前分支历史。
        let page = history_page(&backend, &repo_key(&root), &request, generation(&backend, &root), 1)
            .await
            .unwrap();
        assert!(page.commits.is_empty());
        assert_eq!(page.scope, "incoming");
        assert_eq!(page.state, "no_match");

        git(&repo, &["remote", "add", "origin", "../nowhere"]);
        git(&repo, &["update-ref", "refs/remotes/origin/main", &up2]);
        git(&repo, &["branch", "--set-upstream-to=origin/main", "main"]);
        let page = history_page(&backend, &repo_key(&root), &request, generation(&backend, &root), 2)
            .await
            .unwrap();
        assert_eq!(oids(&page), vec![up2.clone(), up1.clone()], "只列上游有、本地没有的提交");
        assert!(!oids(&page).contains(&local));

        git(&repo, &["update-ref", "refs/remotes/origin/main", &local]);
        let page = history_page(&backend, &repo_key(&root), &request, generation(&backend, &root), 3)
            .await
            .unwrap();
        assert!(page.commits.is_empty());
        assert_eq!(page.state, "no_match");
    }

    #[tokio::test]
    async fn commit_diff_reads_full_file_and_binary_text_on_request() {
        let fixture = crate::test_support::git_fixture("history-full-text");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let body: String = (1..=40).map(|line| format!("line {line}\n")).collect();
        fs::write(repo.join("file.txt"), &body).unwrap();
        fs::write(repo.join("zero.rs"), b"fn a() {}\nlet raw = b\"abc\x00def\";\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("file.txt"), body.replace("line 20\n", "line twenty\n")).unwrap();
        fs::write(repo.join("zero.rs"), b"fn b() {}\nlet raw = b\"abc\x00def\";\n").unwrap();
        git(&repo, &["commit", "-am", "edit"]);
        let oid = git_text(&repo, &["rev-parse", "HEAD"]);
        let root = canonical_existing(&repo).unwrap();
        let key = repo_key(&root);
        let gen = generation(&backend, &root);

        let hunks = commit_file_diff(&backend, &key, &oid, Some(&base), "file.txt", gen, 1, 0, 0, 3, false)
            .await
            .unwrap();
        let full = commit_file_diff(
            &backend, &key, &oid, Some(&base), "file.txt", hunks.generation, 2, 0, 0,
            crate::git::changes::FULL_FILE_CONTEXT, false,
        )
        .await
        .unwrap();
        let has = |diff: &crate::model::DiffResponse, text: &str| diff.lines.iter().any(|line| line.text.trim_end() == text);
        assert!(!has(&hunks, " line 1"));
        assert!(has(&full, " line 1"));
        assert!(has(&full, " line 40"));

        let binary = commit_file_diff(&backend, &key, &oid, Some(&base), "zero.rs", full.generation, 3, 0, 0, 3, false)
            .await
            .unwrap();
        assert!(binary.binary);
        let text = commit_file_diff(&backend, &key, &oid, Some(&base), "zero.rs", binary.generation, 4, 0, 0, 3, true)
            .await
            .unwrap();
        assert!(!text.binary);
        assert_eq!((text.additions, text.deletions), (1, 1));
        assert!(text.lines.iter().any(|line| line.text.contains("abc\u{2400}def")));
        assert!(text.hunks.iter().all(|hunk| !hunk.stageable));
    }

    #[test]
    fn parsers_cover_parents_renames_and_stash_scope() {
        let raw = "abc\u{1f}def 123\u{1f}Ada\u{1f}ada@example.com\u{1f}10\u{1f}subject\u{1e}";
        let commits = parse_history_records(raw.as_bytes()).unwrap();
        assert_eq!(
            commits[0].parents,
            vec!["def".to_string(), "123".to_string()]
        );
        assert_eq!(commits[0].summary, "subject");
        let files =
            parse_name_status(b"M\0file.txt\0R100\0old name.txt\0new.txt\0D\0gone.txt\0").unwrap();
        assert_eq!(files[0].status, "modified");
        assert_eq!(files[1].status, "renamed");
        assert_eq!(files[1].original_path.as_deref(), Some("old name.txt"));
        assert_eq!(files[2].status, "deleted");
        let followed = parse_follow_records(
            b"\x1eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1f1700000300\nM\0new name.txt\0\0\
              \x1ebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1f1700000200\nR100\0old.txt\0new name.txt\0\0\
              \x1ecccccccccccccccccccccccccccccccccccccccc\x1f1700000100\nA\0old.txt\0",
        )
        .unwrap();
        assert_eq!(followed.len(), 3);
        assert_eq!(followed[0].oid, "a".repeat(40));
        assert_eq!(followed[0].path_in_commit, "new name.txt");
        assert_eq!(followed[1].path_in_commit, "new name.txt");
        assert_eq!(followed[1].at, 1_700_000_200);
        assert_eq!(followed[2].path_in_commit, "old.txt");
        let (_can, summary) = scope_summary(1, 2, 3, false);
        assert!(summary.contains("已跟踪"));
        assert!(summary.contains("未跟踪文件 2 个这次不保存"));
        assert!(summary.contains("忽略文件 3 个不会保存"));
        let (program, args) =
            stash_push_command(Path::new("git"), Path::new("/tmp/repo"), true, Some("note"));
        assert!(program.ends_with("git"));
        assert!(args.iter().any(|arg| arg == "--include-untracked"));
        assert!(!args
            .iter()
            .any(|arg| arg == "--all" || arg == "-a" || arg == "--include-ignored"));
    }

    #[tokio::test]
    async fn containing_branches_and_range_diffs_answer_where_a_commit_lives() {
        let fixture = crate::test_support::git_fixture("history-contains");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        git(&repo, &["switch", "-c", "topic"]);
        fs::write(repo.join("file.txt"), "one\n").unwrap();
        git(&repo, &["commit", "-am", "one"]);
        fs::write(repo.join("file.txt"), "two\n").unwrap();
        git(&repo, &["commit", "-am", "two"]);
        let tip = git_text(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        git(&repo, &["switch", "main"]);
        git(&repo, &["update-ref", "refs/remotes/origin/main", &base]);
        git(&repo, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);

        let gen = generation(&backend, &repo);
        let found = commit_branches(&backend, &repo_key(&repo), &base, gen, 401).await.unwrap();
        let names: Vec<_> = found.branches.iter().map(|branch| (branch.name.as_str(), branch.remote, branch.current)).collect();
        assert_eq!(names, vec![("main", false, true), ("topic", false, false), ("origin/main", true, false)]);
        assert_eq!(found.current.as_deref(), Some("main"));
        assert_eq!(found.total, 3);
        let only_topic = commit_branches(&backend, &repo_key(&repo), &tip, found.generation, 402).await.unwrap();
        assert_eq!(only_topic.branches.len(), 1);
        assert!(!only_topic.branches[0].current);

        // 合并预览里的文件差异：共同祖先 → 来源顶端，跨越两个提交。
        let diff = compare_file_diff(&backend, &repo_key(&repo), &base, &tip, "file.txt", only_topic.generation, 403, 0, 0, 3)
            .await
            .unwrap();
        assert_eq!((diff.additions, diff.deletions), (1, 1));
        assert!(diff.lines.iter().any(|line| line.text.contains("two")));
        assert!(!diff.lines.iter().any(|line| line.text == "+one"));
        let invalid = compare_file_diff(&backend, &repo_key(&repo), "HEAD", &tip, "file.txt", diff.generation, 404, 0, 0, 3)
            .await
            .unwrap_err();
        assert_eq!(invalid.code, "invalid_revision");

        // 多选净结果：两点之间只列最终变化的文件，行数是净行数。
        let net = compare_files(&backend, &repo_key(&repo), Some(&base), &tip, diff.generation, 405).await.unwrap();
        assert_eq!(net.files.len(), 1);
        assert_eq!(net.files[0].path, "file.txt");
        assert_eq!((net.files[0].additions, net.files[0].deletions), (Some(1), Some(1)));
        // 没有起点按空树比较：首个提交里的文件都算新增。
        let from_empty = compare_files(&backend, &repo_key(&repo), None, &tip, net.generation, 406).await.unwrap();
        assert_eq!(from_empty.files[0].status, "added");
        let root_diff = compare_file_diff(&backend, &repo_key(&repo), "", &tip, "file.txt", from_empty.generation, 407, 0, 0, 3)
            .await
            .unwrap();
        assert_eq!((root_diff.additions, root_diff.deletions), (1, 0));
        let bad = compare_files(&backend, &repo_key(&repo), Some("HEAD"), &tip, root_diff.generation, 408).await.unwrap_err();
        assert_eq!(bad.code, "invalid_revision");
    }

    #[tokio::test]
    async fn range_scope_lists_only_commits_after_the_baseline() {
        let fixture = crate::test_support::git_fixture("history-range");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        fs::write(repo.join("file.txt"), "one\n").unwrap();
        git(&repo, &["commit", "-am", "one"]);
        fs::write(repo.join("file.txt"), "two\n").unwrap();
        git(&repo, &["commit", "-am", "two"]);

        let gen = generation(&backend, &repo);
        let request = HistoryRequest { scope: format!("range:{base}"), ..HistoryRequest::default() };
        let page = history_page(&backend, &repo_key(&repo), &request, gen, 501).await.unwrap();
        let summaries: Vec<_> = page.commits.iter().map(|commit| commit.summary.as_str()).collect();
        assert_eq!(summaries, vec!["two", "one"]);
        assert_eq!(page.scope, format!("range:{base}"));

        let invalid = HistoryRequest { scope: "range:HEAD~1".to_string(), ..HistoryRequest::default() };
        let error = history_page(&backend, &repo_key(&repo), &invalid, page.generation, 502).await.unwrap_err();
        assert_eq!(error.code, "invalid_revision");
    }

    #[tokio::test]
    async fn search_reads_beyond_the_loaded_page_and_keeps_parents_and_labels() {
        let fixture = crate::test_support::git_fixture("history-page");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::create_dir(repo.join("docs")).unwrap();
        fs::write(repo.join("docs/文件 1.txt"), "root-line\n").unwrap();
        git(&repo, &["add", "--", "docs/文件 1.txt"]);
        git_env(
            &repo,
            &[
                ("GIT_AUTHOR_NAME", "Ada Lovelace"),
                ("GIT_AUTHOR_EMAIL", "ada@example.com"),
                ("GIT_AUTHOR_DATE", "1000000000 +0000"),
                ("GIT_COMMITTER_DATE", "1000000000 +0000"),
            ],
            &["commit", "-m", "unique-needle-message"],
        );
        let needle = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["tag", "v1", &needle]);
        git(&repo, &["branch", "feature", &needle]);
        for index in 0..HISTORY_PAGE_SIZE {
            let stamp = format!("{} +0000", 1_100_000_000u64 + u64::from(index));
            let message = format!("filler {index}");
            git_env(
                &repo,
                &[("GIT_AUTHOR_DATE", &stamp), ("GIT_COMMITTER_DATE", &stamp)],
                &["commit", "--allow-empty", "-m", &message],
            );
        }
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let before = stamp(&root);
        let page = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            generation,
            1,
        )
        .await
        .unwrap();
        assert_eq!(page.state, "ok");
        assert_eq!(page.commits.len(), HISTORY_PAGE_SIZE as usize);
        assert!(page.has_more);
        assert!(page
            .commits
            .iter()
            .all(|commit| commit.summary.starts_with("filler")));
        assert!(page.commits[0]
            .labels
            .iter()
            .any(|label| label.name == "main" && label.current));
        assert!(page.commits.iter().all(|commit| !commit.parents.is_empty()));
        let by_message = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: "UNIQUE-NEEDLE".to_string(),
                ..HistoryRequest::default()
            },
            page.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(by_message.commits.len(), 1);
        assert_eq!(by_message.commits[0].oid, needle);
        assert!(by_message.commits[0]
            .labels
            .iter()
            .any(|label| label.kind == "branch" && label.name == "feature"));
        assert!(by_message.commits[0]
            .labels
            .iter()
            .any(|label| label.kind == "tag" && label.name == "v1"));
        let author_as_text = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: "Lovelace".to_string(),
                ..HistoryRequest::default()
            },
            generation,
            3,
        )
        .await
        .unwrap();
        assert!(author_as_text.commits.is_empty());
        assert_eq!(author_as_text.state, "no_match");
        let by_author = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                author: "Lovelace".to_string(),
                ..HistoryRequest::default()
            },
            generation,
            4,
        )
        .await
        .unwrap();
        assert_eq!(by_author.commits.len(), 1);
        assert_eq!(by_author.commits[0].oid, needle);
        let by_oid = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: needle[..7].to_ascii_uppercase(),
                ..HistoryRequest::default()
            },
            generation,
            5,
        )
        .await
        .unwrap();
        assert_eq!(by_oid.commits.len(), 1);
        assert_eq!(by_oid.commits[0].oid, needle);
        let missing = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: "zzz-no-such-commit".to_string(),
                ..HistoryRequest::default()
            },
            generation,
            6,
        )
        .await
        .unwrap();
        assert_eq!(missing.state, "no_match");
        assert!(missing.commits.is_empty());
        assert_eq!(stamp(&root), before);
    }

    #[tokio::test]
    async fn detail_shows_root_merge_and_deleted_files_without_changing_the_worktree() {
        let fixture = crate::test_support::git_fixture("history-detail");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "root"]);
        let root_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-b", "side"]);
        fs::write(repo.join("side.txt"), "from-side\n").unwrap();
        git(&repo, &["add", "--", "side.txt"]);
        git(&repo, &["commit", "-m", "side"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("main.txt"), "from-main\n").unwrap();
        git(&repo, &["add", "--", "main.txt"]);
        git(&repo, &["commit", "-m", "mainline"]);
        git(&repo, &["merge", "--no-ff", "side", "-m", "merge-topic"]);
        let merge_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("main.txt"), "edited\n").unwrap();
        git(&repo, &["add", "--", "main.txt"]);
        git(&repo, &["commit", "-m", "edit-main"]);
        git(&repo, &["rm", "file.txt"]);
        git(&repo, &["commit", "-m", "remove-file"]);
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let before = stamp(&root);

        let root_detail = commit_detail(&backend, &repo_key(&root), &root_oid, None, generation, 1)
            .await
            .unwrap();
        assert!(root_detail.root);
        assert!(root_detail.selected_parent.is_none());
        assert!(root_detail
            .files
            .iter()
            .any(|file| file.path == "file.txt" && file.status == "added"));
        let root_diff = commit_file_diff(
            &backend,
            &repo_key(&root),
            &root_oid,
            None,
            "file.txt",
            root_detail.generation,
            2,
            0,
            0,
            3,
            false,
        )
        .await
        .unwrap();
        assert!(root_diff.additions > 0);

        let merge = commit_detail(&backend, &repo_key(&root), &merge_oid, None, generation, 3)
            .await
            .unwrap();
        assert!(merge.merge);
        assert_eq!(merge.commit.parents.len(), 2);
        assert_eq!(
            merge.selected_parent.as_deref(),
            Some(merge.commit.parents[0].as_str())
        );
        assert!(merge.files.iter().any(|file| file.path == "side.txt"));
        let other = commit_detail(
            &backend,
            &repo_key(&root),
            &merge_oid,
            Some(&merge.commit.parents[1]),
            merge.generation,
            4,
        )
        .await
        .unwrap();
        assert_eq!(
            other.selected_parent.as_deref(),
            Some(merge.commit.parents[1].as_str())
        );
        assert!(other.files.iter().any(|file| file.path == "main.txt"));
        assert!(other.files.iter().all(|file| file.path != "side.txt"));

        let history = file_history(
            &backend,
            &repo_key(&root),
            "file.txt",
            &HistoryRequest::default(),
            generation,
            5,
        )
            .await
            .unwrap();
        assert_eq!(history.state, "ok");
        let removal = history
            .commits
            .iter()
            .find(|commit| commit.summary == "remove-file")
            .unwrap();
        let removal_detail = commit_detail(
            &backend,
            &repo_key(&root),
            &removal.oid,
            None,
            generation,
            6,
        )
        .await
        .unwrap();
        assert!(removal_detail
            .files
            .iter()
            .any(|file| file.path == "file.txt" && file.status == "deleted"));
        let removal_diff = commit_file_diff(
            &backend,
            &repo_key(&root),
            &removal.oid,
            removal_detail.selected_parent.as_deref(),
            "file.txt",
            removal_detail.generation,
            7,
            0,
            0,
            3,
            false,
        )
        .await
        .unwrap();
        assert!(removal_diff.deletions > 0);
        let edits = file_history(
            &backend,
            &repo_key(&root),
            "main.txt",
            &HistoryRequest::default(),
            generation,
            8,
        )
            .await
            .unwrap();
        let edit = edits
            .commits
            .iter()
            .find(|commit| commit.summary == "edit-main")
            .unwrap();
        let edit_diff = commit_file_diff(
            &backend,
            &repo_key(&root),
            &edit.oid,
            None,
            "main.txt",
            generation,
            9,
            0,
            0,
            3,
            false,
        )
        .await
        .unwrap();
        assert!(edit_diff
            .lines
            .iter()
            .any(|line| line.text.contains("edited")));
        let absent = file_history(
            &backend,
            &repo_key(&root),
            "missing.txt",
            &HistoryRequest::default(),
            generation,
            10,
        )
            .await
            .unwrap();
        assert_eq!(absent.state, "no_file_history");
        assert_eq!(stamp(&root), before);
    }

    #[tokio::test]
    async fn history_filters_intersect_on_the_current_branch_without_writing() {
        let fixture = crate::test_support::git_fixture("history-filters");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::create_dir(repo.join("docs")).unwrap();
        let day1 = "1700000000 +0000";
        let day2 = "1700086400 +0000";
        let commit_as = |message: &str, author: &str, date: &str, file: &str, body: &str| {
            fs::write(repo.join(file), body).unwrap();
            git(&repo, &["add", "--", file]);
            git_env(
                &repo,
                &[
                    ("GIT_AUTHOR_NAME", author),
                    ("GIT_AUTHOR_EMAIL", "person@example.com"),
                    ("GIT_AUTHOR_DATE", date),
                    ("GIT_COMMITTER_DATE", date),
                ],
                &["commit", "-m", message],
            );
        };
        commit_as("needle alpha", "Ada", day1, "docs/a.txt", "alpha\n");
        let alpha = git_text(&repo, &["rev-parse", "HEAD"]);
        commit_as("needle beta", "Ada", day1, "other.txt", "beta\n");
        let beta = git_text(&repo, &["rev-parse", "HEAD"]);
        commit_as("needle gamma", "Grace", day1, "docs/a.txt", "gamma\n");
        commit_as("needle delta", "Ada", day2, "docs/a.txt", "delta\n");
        git(&repo, &["checkout", "-b", "feature", &alpha]);
        commit_as("needle feature", "Ada", day1, "docs/a.txt", "feature\n");
        let feature_oid = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "main"]);
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let before = stamp(&root);
        let narrow = HistoryRequest {
            query: "needle".to_string(),
            author: "Ada".to_string(),
            since: Some(1_700_000_000),
            until: Some(1_700_000_000 + 86_399),
            path: "docs".to_string(),
            ..HistoryRequest::default()
        };
        let page = history_page(&backend, &repo_key(&root), &narrow, generation, 1)
            .await
            .unwrap();
        assert_eq!(page.commits.iter().map(|commit| commit.oid.as_str()).collect::<Vec<_>>(), vec![alpha.as_str()]);
        assert_eq!(page.scope, "current");
        assert_eq!(page.head.as_deref(), Some("main"));
        assert!(page.branches.iter().any(|branch| branch == "feature"));
        let cleared_path = HistoryRequest {
            path: String::new(),
            ..narrow.clone()
        };
        let cleared = history_page(&backend, &repo_key(&root), &cleared_path, page.generation, 2)
            .await
            .unwrap();
        let cleared_oids: Vec<&str> = cleared.commits.iter().map(|commit| commit.oid.as_str()).collect();
        assert!(cleared_oids.contains(&alpha.as_str()));
        assert!(cleared_oids.contains(&beta.as_str()));
        assert!(!cleared_oids.contains(&feature_oid.as_str()));
        assert!(cleared.commits.iter().all(|commit| commit.author_name == "Ada"));
        assert!(cleared.commits.iter().all(|commit| commit.summary != "needle delta" && commit.summary != "needle gamma"));
        let all = HistoryRequest {
            scope: "all".to_string(),
            ..narrow.clone()
        };
        let all_page = history_page(&backend, &repo_key(&root), &all, cleared.generation, 3)
            .await
            .unwrap();
        let all_oids: Vec<&str> = all_page.commits.iter().map(|commit| commit.oid.as_str()).collect();
        assert!(all_oids.contains(&alpha.as_str()));
        assert!(all_oids.contains(&feature_oid.as_str()));
        assert!(!all_oids.contains(&beta.as_str()));
        let exact = HistoryRequest {
            query: "needle alpha".to_string(),
            since: Some(1_700_000_000),
            until: Some(1_700_000_000),
            ..HistoryRequest::default()
        };
        let exact_page = history_page(&backend, &repo_key(&root), &exact, all_page.generation, 4)
            .await
            .unwrap();
        assert_eq!(exact_page.commits.len(), 1);
        let before_second = HistoryRequest {
            query: "needle alpha".to_string(),
            since: Some(1_700_000_000),
            until: Some(1_699_999_999),
            ..HistoryRequest::default()
        };
        let missed = history_page(&backend, &repo_key(&root), &before_second, exact_page.generation, 5)
            .await
            .unwrap();
        assert_eq!(missed.state, "no_match");
        assert!(missed.commits.is_empty());
        let default_page = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            missed.generation,
            6,
        )
        .await
        .unwrap();
        assert!(default_page.commits.iter().all(|commit| commit.oid != feature_oid));
        assert!(default_page.commits.iter().any(|commit| commit.summary == "needle delta"));
        let all_plain = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                scope: "all".to_string(),
                ..HistoryRequest::default()
            },
            default_page.generation,
            7,
        )
        .await
        .unwrap();
        assert!(all_plain.commits.iter().any(|commit| commit.oid == feature_oid));
        assert_eq!(stamp(&root), before);
        git(&repo, &["checkout", "--orphan", "empty"]);
        let empty = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            all_plain.generation,
            8,
        )
        .await
        .unwrap();
        assert!(empty.commits.is_empty());
        assert_eq!(empty.state, "empty_branch");
        assert_eq!(empty.head.as_deref(), Some("empty"));
        assert_eq!(empty.scope, "current");
    }

    #[tokio::test]
    async fn file_history_page_follows_the_rename_instead_of_skipping_it() {
        let fixture = crate::test_support::git_fixture("history-follow-page");
        let trace = fixture.path().join("trace.log");
        let backend = fixture.backend_with_extra_env(vec![(
            "GIT_TRACE".into(),
            trace.as_os_str().to_os_string(),
        )]);
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("old.txt"), "v0\n").unwrap();
        git(&repo, &["add", "--", "old.txt"]);
        git(&repo, &["commit", "-m", "old-base"]);
        let oldest = git_text(&repo, &["rev-parse", "HEAD"]);
        crate::test_support::append_main_history(
            &repo,
            Some("old.txt"),
            (1..30).map(|index| (format!("old-{index}"), 1_700_000_000 + index)),
        );
        git(&repo, &["mv", "--", "old.txt", "new.txt"]);
        git(&repo, &["commit", "-m", "rename-file"]);
        crate::test_support::append_main_history(
            &repo,
            Some("new.txt"),
            (0..80).map(|index| (format!("new-{index}"), 1_700_000_100 + index)),
        );
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let first = file_history(
            &backend,
            &repo_key(&root),
            "new.txt",
            &HistoryRequest::default(),
            generation,
            1,
        )
        .await
        .unwrap();
        assert_eq!(first.commits.len(), HISTORY_PAGE_SIZE as usize);
        assert!(first.has_more);
        assert!(first.commits.iter().any(|commit| commit.summary == "rename-file"));
        assert!(first
            .commits
            .iter()
            .any(|commit| commit.summary.starts_with("old-")));
        let second = file_history(
            &backend,
            &repo_key(&root),
            "new.txt",
            &HistoryRequest {
                offset: HISTORY_PAGE_SIZE,
                ..HistoryRequest::default()
            },
            first.generation,
            2,
        )
        .await
        .unwrap();
        assert!(!second.commits.is_empty());
        assert!(second.commits.iter().any(|commit| commit.oid == oldest));
        assert!(!second.has_more);
        let stalled = file_history(
            &backend,
            &repo_key(&root),
            "new.txt",
            &HistoryRequest {
                offset: 1_000,
                ..HistoryRequest::default()
            },
            second.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(stalled.code, "history_incomplete");
        let trace_text = fs::read_to_string(&trace).unwrap();
        let followed: Vec<_> = trace_text
            .lines()
            .filter(|line| line.contains("--follow"))
            .collect();
        assert!(!followed.is_empty());
        assert!(followed.iter().all(|line| !line.contains("--skip")));
        assert!(followed.iter().any(|line| line.contains("--max-count=")));
    }

    #[tokio::test]
    async fn file_history_page_includes_side_line_commits_beyond_the_first_page() {
        let fixture = crate::test_support::git_fixture("history-follow-side");
        let trace = fixture.path().join("trace.log");
        let backend = fixture.backend_with_extra_env(vec![(
            "GIT_TRACE".into(),
            trace.as_os_str().to_os_string(),
        )]);
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git_env(
            &repo,
            &[
                ("GIT_AUTHOR_DATE", "1000000000 +0000"),
                ("GIT_COMMITTER_DATE", "1000000000 +0000"),
            ],
            &["commit", "-m", "base"],
        );
        git(&repo, &["checkout", "-b", "side"]);
        fs::write(repo.join("file.txt"), "side\n").unwrap();
        git_env(
            &repo,
            &[
                ("GIT_AUTHOR_DATE", "1000000010 +0000"),
                ("GIT_COMMITTER_DATE", "1000000010 +0000"),
            ],
            &["commit", "-am", "side-old"],
        );
        let side_old = git_text(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "main"]);
        crate::test_support::append_main_history(
            &repo,
            Some("file.txt"),
            (0..101).map(|index| (format!("main-{index}"), 1_100_000_000 + index)),
        );
        let conflicted = git_exit(&repo, &["merge", "--no-ff", "side", "-m", "merge-side"]);
        assert!(!conflicted.success());
        fs::write(repo.join("file.txt"), "merged\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git_env(
            &repo,
            &[
                ("GIT_AUTHOR_DATE", "1200000000 +0000"),
                ("GIT_COMMITTER_DATE", "1200000000 +0000"),
            ],
            &["commit", "--no-edit"],
        );
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let first = file_history(
            &backend,
            &repo_key(&root),
            "file.txt",
            &HistoryRequest::default(),
            generation,
            1,
        )
        .await
        .unwrap();
        assert_eq!(first.commits.len(), HISTORY_PAGE_SIZE as usize);
        assert!(first.has_more);
        assert!(first.commits.iter().all(|commit| commit.oid != side_old));
        let second = file_history(
            &backend,
            &repo_key(&root),
            "file.txt",
            &HistoryRequest {
                offset: HISTORY_PAGE_SIZE,
                ..HistoryRequest::default()
            },
            first.generation,
            2,
        )
        .await
        .unwrap();
        assert!(second.commits.iter().any(|commit| commit.oid == side_old));
        let trace_text = fs::read_to_string(&trace).unwrap();
        let followed: Vec<_> = trace_text
            .lines()
            .filter(|line| line.contains("--follow"))
            .collect();
        assert!(!followed.is_empty());
        assert!(followed.iter().all(|line| !line.contains("--skip")));
    }

    #[tokio::test]
    async fn dated_history_filters_author_time_inside_bounded_log_pages() {
        let fixture = crate::test_support::git_fixture("history-date-page");
        let trace = fixture.path().join("trace.log");
        let backend = fixture.backend_with_limit(
            8192,
            vec![("GIT_TRACE".into(), trace.as_os_str().to_os_string())],
        );
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git_env(
            &repo,
            &[
                ("GIT_AUTHOR_DATE", "1600000000 +0000"),
                ("GIT_COMMITTER_DATE", "1600000000 +0000"),
            ],
            &["commit", "--allow-empty", "-m", "filler-0"],
        );
        crate::test_support::append_main_history(
            &repo,
            None,
            (1..180).map(|index| (format!("filler-{index}"), 1_600_000_000)),
        );
        git_env(
            &repo,
            &[
                ("GIT_AUTHOR_DATE", "1700000000 +0000"),
                ("GIT_COMMITTER_DATE", "1900000000 +0000"),
            ],
            &["commit", "--allow-empty", "-m", "inside-day"],
        );
        let marker = git_text(&repo, &["rev-parse", "HEAD"]);
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let page = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                since: Some(1_700_000_000),
                until: Some(1_700_000_000 + 86_399),
                ..HistoryRequest::default()
            },
            generation,
            1,
        )
        .await
        .unwrap();
        assert_eq!(page.state, "ok");
        assert_eq!(page.commits.len(), 1);
        assert_eq!(page.commits[0].oid, marker);
        assert_eq!(page.commits[0].authored_at, 1_700_000_000);
        assert!(!page.has_more);
        let trace_text = fs::read_to_string(&trace).unwrap();
        let logs: Vec<_> = trace_text
            .lines()
            .filter(|line| line.contains(" git log ") || line.contains("git.exe log "))
            .collect();
        assert!(logs.len() >= 2, "{trace_text}");
        assert!(logs.iter().all(|line| !line.contains("--since") && !line.contains("--until")));
        assert!(logs.iter().any(|line| line.contains("--max-count=")));
        assert!(logs
            .iter()
            .filter(|line| !line.contains("--no-walk"))
            .all(|line| line.contains("--max-count=")));
    }

    #[tokio::test]
    async fn empty_repository_is_not_reported_as_a_search_miss() {
        let fixture = crate::test_support::git_fixture("history-empty");
        let repo = fixture.repo("empty");
        git(&repo, &["init", "-b", "main"]);
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let page = history_page(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: "needle".to_string(),
                ..HistoryRequest::default()
            },
            generation,
            1,
        )
        .await
        .unwrap();
        assert_eq!(page.state, "empty_repository");
        let files = file_history(
            &backend,
            &repo_key(&root),
            "file.txt",
            &HistoryRequest::default(),
            generation,
            2,
        )
            .await
            .unwrap();
        assert_eq!(files.state, "empty_repository");
    }

    /// 写后读取遇到 stale（文件监视器在写锁释放后推高 generation）时，后端用最新
    /// generation 重读，不把 stale 交给前端——否则前端会把已成功的写操作再执行一次。
    #[tokio::test]
    async fn post_write_reads_settle_instead_of_reporting_stale() {
        let fixture = crate::test_support::git_fixture("settle-read");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let start = generation(&backend, &root);
        let mut seen = Vec::new();
        let result: Result<u64, AppError> = settle_read!(&backend, &root, start, |current| {
            seen.push(current);
            if seen.len() < 3 {
                backend.scheduler.bump_generation(&repo_key(&root));
                Err(AppError::new("stale", "changed"))
            } else {
                Ok(current)
            }
        });
        assert_eq!(result.unwrap(), start + 2);
        assert_eq!(seen, vec![start, start + 1, start + 2]);
        let other: Result<u64, AppError> = settle_read!(&backend, &root, start, |_current| Err(
            AppError::new("boom", "x")
        ));
        assert_eq!(other.unwrap_err().code, "boom");
    }

    #[tokio::test]
    async fn stash_declares_scope_keeps_records_and_checks_identity() {
        let fixture = crate::test_support::git_fixture("stash-scope");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        fs::write(repo.join(".gitignore"), "ignored.log\n").unwrap();
        git(&repo, &["add", "--", "file.txt", ".gitignore"]);
        git(&repo, &["commit", "-m", "base"]);
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join("file.txt"), "tracked\n").unwrap();
        fs::write(repo.join("new.txt"), "free\n").unwrap();
        fs::write(repo.join("ignored.log"), "secret\n").unwrap();
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let preview = stash_state(&backend, &repo_key(&root), false, generation, 1)
            .await
            .unwrap();
        assert!(preview.preview.summary.contains("已跟踪"));
        assert!(preview
            .preview
            .summary
            .contains("未跟踪文件 1 个这次不保存"));
        assert!(preview.preview.summary.contains("忽略文件 1 个不会保存"));
        assert!(preview.preview.can_save);
        assert_eq!(preview.preview.tracked_paths, vec!["file.txt".to_string()]);
        let saved = save_stash(
            &backend,
            &repo_key(&root),
            false,
            "keep tracked",
            preview.generation,
            2,
        )
        .await
        .unwrap();
        assert!(saved.note.contains("未跟踪文件 1 个这次不保存"));
        assert!(saved.note.contains("忽略文件"));
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "base\n");
        assert_eq!(fs::read_to_string(repo.join("new.txt")).unwrap(), "free\n");
        assert_eq!(
            fs::read_to_string(repo.join("ignored.log")).unwrap(),
            "secret\n"
        );
        let shown = git_text(&repo, &["stash", "show", "--name-only", "stash@{0}"]);
        assert!(shown.contains("file.txt"));
        assert!(!shown.contains("new.txt"));
        assert!(!shown.contains("ignored.log"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);

        fs::write(repo.join("file.txt"), "second\n").unwrap();
        let again = save_stash(
            &backend,
            &repo_key(&root),
            true,
            "",
            saved.state.generation,
            3,
        )
        .await
        .unwrap();
        assert!(!repo.join("new.txt").exists());
        assert_eq!(
            fs::read_to_string(repo.join("ignored.log")).unwrap(),
            "secret\n"
        );
        let shown_untracked = git_text(
            &repo,
            &[
                "stash",
                "show",
                "--include-untracked",
                "--name-only",
                "stash@{0}",
            ],
        );
        assert!(shown_untracked.contains("new.txt"));
        assert!(!shown_untracked.contains("ignored.log"));
        assert!(again
            .state
            .records
            .iter()
            .any(|record| record.oid == saved.oid));

        let refused = delete_stash(
            &backend,
            &repo_key(&root),
            &saved.oid,
            false,
            again.state.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(refused.code, "stash_confirm");
        assert!(git_text(&repo, &["stash", "list", "--format=%H"]).contains(&saved.oid));
        let wrong = delete_stash(
            &backend,
            &repo_key(&root),
            "0123456789abcdef0123456789abcdef01234567",
            true,
            again.state.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(wrong.code, "stash_missing");
        let kept_file = fs::read_to_string(repo.join("file.txt")).unwrap();
        let deleted = delete_stash(
            &backend,
            &repo_key(&root),
            &saved.oid,
            true,
            wrong.generation.unwrap(),
            6,
        )
        .await
        .unwrap();
        assert!(deleted.records.iter().all(|record| record.oid != saved.oid));
        assert!(deleted.records.iter().any(|record| record.oid == again.oid));
        assert_eq!(
            fs::read_to_string(repo.join("file.txt")).unwrap(),
            kept_file
        );
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);

        let empty = save_stash(&backend, &repo_key(&root), false, "", deleted.generation, 7)
            .await
            .unwrap_err();
        assert_eq!(empty.code, "stash_empty");
        assert_eq!(
            deleted.records.len(),
            git_text(&repo, &["stash", "list", "--format=%H"])
                .lines()
                .count()
        );
    }

    #[tokio::test]
    async fn applying_a_stash_keeps_it_and_conflict_does_not_invent_merge_abort() {
        let fixture = crate::test_support::git_fixture("stash-conflict");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        fs::write(repo.join("other.txt"), "keep\n").unwrap();
        git(&repo, &["add", "--", "file.txt", "other.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        fs::write(repo.join("file.txt"), "stashed\n").unwrap();
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        let saved = save_stash(&backend, &repo_key(&root), false, "conflict", generation, 1)
            .await
            .unwrap();
        fs::write(repo.join("file.txt"), "local\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "local"]);
        let applied = apply_stash(
            &backend,
            &repo_key(&root),
            &saved.oid,
            saved.state.generation,
            2,
        )
        .await
        .unwrap();
        assert!(applied.conflicted);
        assert!(applied.kept);
        assert!(!applied.can_abort_merge);
        assert_eq!(applied.operation, "stash");
        assert_eq!(applied.conflict_paths, vec!["file.txt".to_string()]);
        assert!(applied.note.contains("没有可中止的合并"));
        let body = fs::read_to_string(repo.join("file.txt")).unwrap();
        assert!(body.contains("local"));
        assert!(body.contains("stashed"));
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "keep\n"
        );
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        assert!(git_text(&repo, &["stash", "list", "--format=%H"]).contains(&saved.oid));

        git(&repo, &["reset", "--hard", "HEAD"]);
        fs::write(repo.join("file.txt"), "dirty\n").unwrap();
        let blocked = apply_stash(
            &backend,
            &repo_key(&root),
            &saved.oid,
            applied.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "stash_apply_failed");
        assert_eq!(
            fs::read_to_string(repo.join("file.txt")).unwrap(),
            "dirty\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "keep\n"
        );
        assert!(git_text(&repo, &["stash", "list", "--format=%H"]).contains(&saved.oid));
        assert!(!repo.join(".git/MERGE_HEAD").exists());
    }

    #[tokio::test]
    async fn stash_apply_during_an_open_merge_is_not_a_restored_conflict() {
        let fixture = crate::test_support::git_fixture("stash-during-merge");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        fs::write(repo.join("both.txt"), "base\n").unwrap();
        fs::write(repo.join("other.txt"), "keep\n").unwrap();
        git(&repo, &["add", "--", "file.txt", "both.txt", "other.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let generation = generation(&backend, &root);
        fs::write(repo.join("file.txt"), "stashed\n").unwrap();
        let saved_file = save_stash(&backend, &repo_key(&root), false, "file", generation, 1)
            .await
            .unwrap();
        fs::write(repo.join("other.txt"), "restored-other\n").unwrap();
        let saved_other = save_stash(
            &backend,
            &repo_key(&root),
            false,
            "other",
            saved_file.state.generation,
            2,
        )
        .await
        .unwrap();
        fs::write(repo.join("file.txt"), "local\n").unwrap();
        git(&repo, &["commit", "-am", "local"]);
        git(&repo, &["checkout", "-b", "side"]);
        fs::write(repo.join("both.txt"), "side\n").unwrap();
        git(&repo, &["commit", "-am", "side"]);
        git(&repo, &["checkout", "main"]);
        fs::write(repo.join("both.txt"), "main\n").unwrap();
        git(&repo, &["commit", "-am", "main"]);
        let merge = git_exit(&repo, &["merge", "side"]);
        assert_eq!(merge.code(), Some(1));
        assert!(repo.join(".git/MERGE_HEAD").exists());
        let markers = fs::read_to_string(repo.join("both.txt")).unwrap();
        assert!(markers.contains("<<<<<<<"));
        assert_eq!(
            fs::read_to_string(repo.join("file.txt")).unwrap(),
            "local\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "keep\n"
        );

        let blocked = apply_stash(
            &backend,
            &repo_key(&root),
            &saved_file.oid,
            saved_other.state.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "stash_apply_failed");
        assert!(blocked.message.contains("正在进行分支合并"));
        assert!(!blocked.message.contains("没有可中止的合并"));
        assert!(!blocked.message.contains("恢复发生冲突"));
        assert!(!blocked.message.contains("已把改动恢复"));
        assert_eq!(fs::read_to_string(repo.join("both.txt")).unwrap(), markers);
        assert_eq!(
            fs::read_to_string(repo.join("file.txt")).unwrap(),
            "local\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "keep\n"
        );
        assert!(repo.join(".git/MERGE_HEAD").exists());
        let stashes = git_text(&repo, &["stash", "list", "--format=%H"]);
        assert!(stashes.contains(&saved_file.oid));
        assert!(stashes.contains(&saved_other.oid));

        git(&repo, &["checkout", "--ours", "--", "both.txt"]);
        git(&repo, &["add", "--", "both.txt"]);
        assert!(repo.join(".git/MERGE_HEAD").exists());
        assert!(git_text(&repo, &["diff", "--name-only", "--diff-filter=U"]).is_empty());
        let restored = apply_stash(
            &backend,
            &repo_key(&root),
            &saved_other.oid,
            blocked.generation.expect("failed apply generation"),
            4,
        )
        .await
        .unwrap();
        assert!(!restored.conflicted);
        assert!(restored.conflict_paths.is_empty());
        assert!(!restored.can_abort_merge);
        assert!(restored.note.contains("已把改动恢复"));
        assert!(!restored.note.contains("没有可中止的合并"));
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "restored-other\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("file.txt")).unwrap(),
            "local\n"
        );
        assert_eq!(fs::read_to_string(repo.join("both.txt")).unwrap(), "main\n");
        assert!(repo.join(".git/MERGE_HEAD").exists());

        let applied = apply_stash(
            &backend,
            &repo_key(&root),
            &saved_file.oid,
            restored.generation,
            5,
        )
        .await
        .unwrap();
        assert!(applied.conflicted);
        assert!(applied.kept);
        assert!(!applied.can_abort_merge);
        assert_eq!(applied.operation, "stash");
        assert_eq!(applied.conflict_paths, vec!["file.txt".to_string()]);
        assert!(applied.note.contains("正在进行的分支合并"));
        assert!(!applied.note.contains("没有可中止的合并"));
        let body = fs::read_to_string(repo.join("file.txt")).unwrap();
        assert!(body.contains("local"));
        assert!(body.contains("stashed"));
        assert_eq!(fs::read_to_string(repo.join("both.txt")).unwrap(), "main\n");
        assert_eq!(
            fs::read_to_string(repo.join("other.txt")).unwrap(),
            "restored-other\n"
        );
        assert!(repo.join(".git/MERGE_HEAD").exists());
        let stashes = git_text(&repo, &["stash", "list", "--format=%H"]);
        assert!(stashes.contains(&saved_file.oid));
        assert!(stashes.contains(&saved_other.oid));
    }

    #[tokio::test]
    async fn stash_detail_and_file_diff_cover_tracked_and_untracked_files() {
        let fixture = crate::test_support::git_fixture("stash-detail-diff");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("tracked.txt"), "old-1\nold-2\n").unwrap();
        git(&repo, &["add", "tracked.txt"]);
        git(&repo, &["commit", "-m", "base"]);

        fs::write(repo.join("tracked.txt"), "old-1\nnew-2\nadded-3\n").unwrap();
        fs::write(repo.join("notes.txt"), "hello\nworld\n").unwrap();
        fs::write(repo.join("blob.bin"), [0u8, 1, 2, 3, 4, 5]).unwrap();

        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let gen = generation(&backend, &root);
        let saved = save_stash(&backend, &repo_key(&root), true, "with untracked", gen, 1)
            .await
            .unwrap();

        let detail = stash_detail(
            &backend,
            &repo_key(&root),
            &saved.oid,
            saved.state.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(detail.oid, saved.oid);
        let tracked = detail
            .files
            .iter()
            .find(|f| f.path == "tracked.txt")
            .expect("tracked file in stash detail");
        assert!(!tracked.untracked);
        assert_eq!(tracked.additions, Some(2));
        assert_eq!(tracked.deletions, Some(1));

        let untracked_text = detail
            .files
            .iter()
            .find(|f| f.path == "notes.txt")
            .expect("untracked text file in stash detail");
        assert!(untracked_text.untracked);
        assert_eq!(untracked_text.additions, Some(2));
        assert_eq!(untracked_text.deletions, Some(0));

        let untracked_bin = detail
            .files
            .iter()
            .find(|f| f.path == "blob.bin")
            .expect("untracked binary file in stash detail");
        assert!(untracked_bin.untracked);
        assert!(untracked_bin.binary);
        assert_eq!(untracked_bin.new_size, Some(6));

        let tracked_diff = stash_file_diff(
            &backend,
            &repo_key(&root),
            &saved.oid,
            "tracked.txt",
            None,
            false,
            detail.generation,
            3,
            0,
            0,
        )
        .await
        .unwrap();
        assert!(!tracked_diff.binary);
        assert!(tracked_diff
            .lines
            .iter()
            .any(|l| l.kind == "add" && l.text == "+added-3"));
        assert!(tracked_diff
            .lines
            .iter()
            .any(|l| l.kind == "del" && l.text == "-old-2"));

        let untracked_diff = stash_file_diff(
            &backend,
            &repo_key(&root),
            &saved.oid,
            "notes.txt",
            None,
            true,
            detail.generation,
            4,
            0,
            0,
        )
        .await
        .unwrap();
        assert!(!untracked_diff.binary);
        assert!(untracked_diff
            .lines
            .iter()
            .any(|l| l.kind == "add" && l.text == "+hello"));
        assert!(untracked_diff
            .lines
            .iter()
            .any(|l| l.kind == "add" && l.text == "+world"));

        let bin_diff = stash_file_diff(
            &backend,
            &repo_key(&root),
            &saved.oid,
            "blob.bin",
            None,
            true,
            detail.generation,
            5,
            0,
            0,
        )
        .await
        .unwrap();
        assert!(bin_diff.binary);
        assert_eq!(bin_diff.new_size, Some(6));

        // Reject non-stash commit oid
        let head_oid = git_text(&repo, &["rev-parse", "HEAD"]).trim().to_string();
        let err = stash_detail(
            &backend,
            &repo_key(&root),
            &head_oid,
            detail.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "stash_missing");
    }

    #[tokio::test]
    async fn pop_stash_deletes_on_clean_apply_and_keeps_on_conflict() {
        let fixture = crate::test_support::git_fixture("stash-pop");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);

        let backend = fixture.backend();
        let root = canonical_existing(&repo).unwrap();
        let gen = generation(&backend, &root);

        // Clean pop: restores worktree and removes stash record
        fs::write(repo.join("file.txt"), "clean-stashed\n").unwrap();
        let saved_clean = save_stash(&backend, &repo_key(&root), false, "clean", gen, 1)
            .await
            .unwrap();
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "base\n");

        let popped_clean = pop_stash(
            &backend,
            &repo_key(&root),
            &saved_clean.oid,
            saved_clean.state.generation,
            2,
        )
        .await
        .unwrap();
        assert!(!popped_clean.kept);
        assert!(!popped_clean.conflicted);
        assert!(popped_clean.conflict_paths.is_empty());
        assert_eq!(
            fs::read_to_string(repo.join("file.txt")).unwrap(),
            "clean-stashed\n"
        );
        assert!(!git_text(&repo, &["stash", "list", "--format=%H"]).contains(&saved_clean.oid));

        // Conflict pop: preserves stash record and reports conflict_paths
        git(&repo, &["checkout", "--", "file.txt"]);
        fs::write(repo.join("file.txt"), "stashed-conflict\n").unwrap();
        let saved_conflict = save_stash(
            &backend,
            &repo_key(&root),
            false,
            "conflict",
            popped_clean.generation,
            3,
        )
        .await
        .unwrap();
        fs::write(repo.join("file.txt"), "main-conflict\n").unwrap();
        git(&repo, &["add", "file.txt"]);
        git(&repo, &["commit", "-m", "conflicting commit"]);

        let popped_conflict = pop_stash(
            &backend,
            &repo_key(&root),
            &saved_conflict.oid,
            saved_conflict.state.generation,
            4,
        )
        .await
        .unwrap();
        assert!(popped_conflict.kept);
        assert!(popped_conflict.conflicted);
        assert_eq!(popped_conflict.conflict_paths, vec!["file.txt".to_string()]);
        assert!(!popped_conflict.can_abort_merge);
        assert!(git_text(&repo, &["stash", "list", "--format=%H"]).contains(&saved_conflict.oid));
        assert!(!repo.join(".git/MERGE_HEAD").exists());
    }

    #[tokio::test]
    async fn pickaxe_grep_regex_case_sensitive_and_topology_filters() {
        let fixture = crate::test_support::git_fixture("history-r5-filters");
        let repo = fixture.repo("app");
        git(&repo, &["init", "-b", "main"]);
        let root = canonical_existing(&repo).unwrap();
        let backend = fixture.backend();

        fs::write(repo.join("code.rs"), "fn computeAlpha() {}\n").unwrap();
        git(&repo, &["add", "code.rs"]);
        git(&repo, &["commit", "-m", "Init Alpha"]);

        git(&repo, &["checkout", "-b", "topic"]);
        fs::write(repo.join("beta.rs"), "fn computeBeta() {}\n").unwrap();
        git(&repo, &["add", "beta.rs"]);
        git(&repo, &["commit", "-m", "feat(beta): add 1234"]);

        git(&repo, &["checkout", "-"]);
        fs::write(repo.join("code.rs"), "fn computeAlpha() { /* updated */ }\n").unwrap();
        git(&repo, &["add", "code.rs"]);
        git(&repo, &["commit", "-m", "fix: alpha lowercase"]);

        git(&repo, &["merge", "--no-ff", "topic", "-m", "Merge topic"]);

        let opened = crate::git::ops::open_repository(&backend, &repo_key(&root), 1)
            .await
            .unwrap();
        let gen = opened.generation;

        // 1. Pickaxe -S 精确检索
        let pickaxe_s = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            &HistoryOptions {
                pickaxe: Some("computeBeta".to_string()),
                ..Default::default()
            },
            gen,
            2,
        )
        .await
        .unwrap();
        assert_eq!(pickaxe_s.commits.len(), 1);
        assert_eq!(pickaxe_s.commits[0].summary, "feat(beta): add 1234");

        // 2. Pickaxe -G 正则检索
        let pickaxe_g = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            &HistoryOptions {
                pickaxe: Some("compute(Alpha|Beta)".to_string()),
                pickaxe_regex: true,
                ..Default::default()
            },
            gen,
            3,
        )
        .await
        .unwrap();
        assert!(pickaxe_g.commits.len() >= 2);
        assert!(pickaxe_g
            .commits
            .iter()
            .any(|c| c.summary == "feat(beta): add 1234"));
        assert!(pickaxe_g
            .commits
            .iter()
            .any(|c| c.summary == "Init Alpha"));

        // 3. Pickaxe 非法正则明确返回 invalid_regex
        let bad_pickaxe = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            &HistoryOptions {
                pickaxe: Some("[unclosed".to_string()),
                pickaxe_regex: true,
                ..Default::default()
            },
            gen,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_pickaxe.code, "invalid_regex");

        // 4. grep 正则与非法正则
        let grep_re = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: r"^feat\(beta\): add [0-9]{4}$".to_string(),
                ..Default::default()
            },
            &HistoryOptions {
                grep_regex: true,
                ..Default::default()
            },
            gen,
            5,
        )
        .await
        .unwrap();
        assert_eq!(grep_re.commits.len(), 1);
        assert_eq!(grep_re.commits[0].summary, "feat(beta): add 1234");

        let bad_grep = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: "[unclosed".to_string(),
                ..Default::default()
            },
            &HistoryOptions {
                grep_regex: true,
                ..Default::default()
            },
            gen,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_grep.code, "invalid_regex");

        // 5. 区分大小写 vs 忽略大小写
        let case_exact = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: "Alpha".to_string(),
                ..Default::default()
            },
            &HistoryOptions {
                case_sensitive: true,
                ..Default::default()
            },
            gen,
            7,
        )
        .await
        .unwrap();
        assert_eq!(case_exact.commits.len(), 1);
        assert_eq!(case_exact.commits[0].summary, "Init Alpha");

        let case_insensitive = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest {
                query: "Alpha".to_string(),
                ..Default::default()
            },
            &HistoryOptions::default(),
            gen,
            8,
        )
        .await
        .unwrap();
        assert_eq!(case_insensitive.commits.len(), 2);

        // 6. --no-merges 与 --first-parent
        let no_merges = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            &HistoryOptions {
                no_merges: true,
                ..Default::default()
            },
            gen,
            9,
        )
        .await
        .unwrap();
        assert_eq!(no_merges.commits.len(), 3);
        assert!(no_merges.commits.iter().all(|c| c.parents.len() <= 1));

        let first_parent = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            &HistoryOptions {
                first_parent: true,
                ..Default::default()
            },
            gen,
            10,
        )
        .await
        .unwrap();
        assert_eq!(first_parent.commits.len(), 3);
        assert!(!first_parent
            .commits
            .iter()
            .any(|c| c.summary == "feat(beta): add 1234"));

        // 7. 无匹配返回 no_match（不误报 empty_branch）
        let no_match = history_page_with_options(
            &backend,
            &repo_key(&root),
            &HistoryRequest::default(),
            &HistoryOptions {
                pickaxe: Some("never_existed_symbol_xyz".to_string()),
                ..Default::default()
            },
            gen,
            11,
        )
        .await
        .unwrap();
        assert!(no_match.commits.is_empty());
        assert_eq!(no_match.state, "no_match");
    }

    #[tokio::test]
    async fn line_history_tracks_range_and_classifies_errors() {
        let fixture = crate::test_support::git_fixture("history-r5-line");
        let repo = fixture.repo("app");
        git(&repo, &["init", "-b", "main"]);
        let root = canonical_existing(&repo).unwrap();
        let backend = fixture.backend();

        fs::write(repo.join("doc.txt"), "line1\nline2\nline3\nline4\nline5\n").unwrap();
        git(&repo, &["add", "doc.txt"]);
        git(&repo, &["commit", "-m", "initial doc"]);

        fs::write(
            repo.join("doc.txt"),
            "line1\nline2-edited\nline3\nline4\nline5\n",
        )
        .unwrap();
        git(&repo, &["add", "doc.txt"]);
        git(&repo, &["commit", "-m", "edit line 2"]);

        fs::write(
            repo.join("doc.txt"),
            "line1\nline2-edited\nline3\nline4\nline5-edited\n",
        )
        .unwrap();
        git(&repo, &["add", "doc.txt"]);
        git(&repo, &["commit", "-m", "edit line 5"]);

        let opened = crate::git::ops::open_repository(&backend, &repo_key(&root), 1)
            .await
            .unwrap();
        let gen = opened.generation;

        let lh = line_history(
            &backend,
            &repo_key(&root),
            "doc.txt",
            2,
            2,
            None,
            Some(10),
            gen,
            2,
        )
        .await
        .unwrap();
        assert_eq!(lh.entries.len(), 2);
        assert_eq!(lh.entries[0].commit.summary, "edit line 2");
        assert_eq!(lh.entries[1].commit.summary, "initial doc");
        assert!(!lh.entries[0].lines.is_empty());
        assert!(lh.entries[0].patch.contains("line2-edited"));
        assert!(!lh.has_more);

        // 限制条数时正确报告 has_more
        let limited = line_history(
            &backend,
            &repo_key(&root),
            "doc.txt",
            2,
            2,
            None,
            Some(1),
            gen,
            3,
        )
        .await
        .unwrap();
        assert_eq!(limited.entries.len(), 1);
        assert!(limited.has_more);

        // 起始/结束行非法与越界 -> invalid_range
        let inverted = line_history(&backend, &repo_key(&root), "doc.txt", 3, 1, None, None, gen, 4)
            .await
            .unwrap_err();
        assert_eq!(inverted.code, "invalid_range");

        let out_of_bounds =
            line_history(&backend, &repo_key(&root), "doc.txt", 50, 60, None, None, gen, 5)
                .await
                .unwrap_err();
        assert_eq!(out_of_bounds.code, "invalid_range");

        // 提交不存在 -> commit_missing
        let missing_rev = line_history(
            &backend,
            &repo_key(&root),
            "doc.txt",
            1,
            2,
            Some("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"),
            None,
            gen,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_rev.code, "commit_missing");

        // 文件不存在于提交 -> path_missing
        let missing_path =
            line_history(&backend, &repo_key(&root), "missing.txt", 1, 1, None, None, gen, 7)
                .await
                .unwrap_err();
        assert_eq!(missing_path.code, "path_missing");
    }

    #[tokio::test]
    async fn resolve_revision_and_compare_validate_base_and_as_text() {
        let fixture = crate::test_support::git_fixture("history-r5-compare");
        let repo = fixture.repo("app");
        git(&repo, &["init", "-b", "main"]);
        let root = canonical_existing(&repo).unwrap();
        let backend = fixture.backend();

        fs::write(repo.join("shared.txt"), "base\n").unwrap();
        git(&repo, &["add", "shared.txt"]);
        git(&repo, &["commit", "-m", "root commit"]);

        git(&repo, &["checkout", "-b", "branch-a"]);
        fs::write(repo.join("shared.txt"), "from-a\n").unwrap();
        git(&repo, &["add", "shared.txt"]);
        git(&repo, &["commit", "-m", "commit on A"]);
        let oid_a = git_text(&repo, &["rev-parse", "HEAD"]);

        git(&repo, &["checkout", "-"]);
        git(&repo, &["checkout", "-b", "branch-b"]);
        fs::write(repo.join("shared.txt"), "from-b\n").unwrap();
        git(&repo, &["add", "shared.txt"]);
        git(&repo, &["commit", "-m", "commit on B"]);
        let oid_b = git_text(&repo, &["rev-parse", "HEAD"]);

        let opened = crate::git::ops::open_repository(&backend, &repo_key(&root), 1)
            .await
            .unwrap();
        let gen = opened.generation;

        // resolve_revision 支持短 OID 与分支名，拦截非法参数与不存在提交
        let resolved_short =
            resolve_revision(&backend, &repo_key(&root), &oid_a[..7], gen, 2)
                .await
                .unwrap();
        assert_eq!(resolved_short.oid, oid_a);
        assert_eq!(resolved_short.summary, "commit on A");

        let resolved_branch =
            resolve_revision(&backend, &repo_key(&root), "branch-b", gen, 3)
                .await
                .unwrap();
        assert_eq!(resolved_branch.oid, oid_b);

        let missing_rev = resolve_revision(&backend, &repo_key(&root), "no-such-ref", gen, 4)
            .await
            .unwrap_err();
        assert_eq!(missing_rev.code, "commit_missing");

        let flag_rev = resolve_revision(&backend, &repo_key(&root), "--all", gen, 5)
            .await
            .unwrap_err();
        assert_eq!(flag_rev.code, "invalid_revision");

        // 任意两条分叉提交直接对比（非祖先关系）
        let net = compare_files(&backend, &repo_key(&root), Some(&oid_a), &oid_b, gen, 6)
            .await
            .unwrap();
        assert_eq!(net.files.len(), 1);
        assert_eq!(net.files[0].path, "shared.txt");

        let diff = compare_file_diff_with_text(
            &backend,
            &repo_key(&root),
            &oid_a,
            &oid_b,
            "shared.txt",
            gen,
            7,
            0,
            200,
            3,
            true,
        )
        .await
        .unwrap();
        assert!(!diff.binary);
        assert!(diff.lines.iter().any(|line| line.text.contains("from-a")));
        assert!(diff.lines.iter().any(|line| line.text.contains("from-b")));

        // base 不存在时明确返回 commit_missing（不再漏检）
        let ghost = "000000000000000000000000000000000000dead";
        let bad_base_files = compare_files(&backend, &repo_key(&root), Some(ghost), &oid_b, gen, 8)
            .await
            .unwrap_err();
        assert_eq!(bad_base_files.code, "commit_missing");

        let bad_base_diff = compare_file_diff_with_text(
            &backend,
            &repo_key(&root),
            ghost,
            &oid_b,
            "shared.txt",
            gen,
            9,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_base_diff.code, "commit_missing");
    }

    #[tokio::test]
    async fn compare_file_diff_with_options_attaches_image_preview_sources_for_modify_add_delete() {
        use base64::Engine;

        let png_a = base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")
            .unwrap();
        let png_b = base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR42mNk+M9QzwAEjAJA/4R0/QAAAABJRU5ErkJggg==")
            .unwrap();

        let fixture = crate::test_support::git_fixture("compare-image-preview");
        let root = fixture.repo("demo");
        git(&root, &["init", "-b", "main"]);

        // 提交 1：放入待修改的 logo.png、待删除的 gone.png 与 icon.svg
        fs::write(root.join("logo.png"), &png_a).unwrap();
        fs::write(root.join("gone.png"), &png_a).unwrap();
        fs::write(root.join("icon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"8\" height=\"8\"></svg>").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-m", "base images"]);
        let base = git_text(&root, &["rev-parse", "HEAD"]);

        // 提交 2：修改 logo.png 与 icon.svg，新增 added.png，删除 gone.png
        fs::write(root.join("logo.png"), &png_b).unwrap();
        fs::write(root.join("added.png"), &png_b).unwrap();
        fs::remove_file(root.join("gone.png")).unwrap();
        fs::write(root.join("icon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\"></svg>").unwrap();
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-m", "update images"]);
        let head = git_text(&root, &["rev-parse", "HEAD"]);

        let backend = fixture.backend();
        let path = repo_key(&root);
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();
        let gen = opened.generation;

        // 1. 修改图片：同时附带 old 与 new PreviewSource，且两端都能独立解码为不同图片
        let modified = compare_file_diff_with_options(
            &backend,
            &path,
            &base,
            &head,
            "logo.png",
            gen,
            10,
            0,
            200,
            3,
            false,
            DiffAlgorithm::Myers,
        )
        .await
        .unwrap();
        assert!(modified.binary);
        let modified_preview = modified.preview.expect("modified image should include PreviewSources");
        assert_eq!(
            modified_preview.old,
            Some(crate::git::preview::PreviewSource {
                revision: base.clone(),
                path: "logo.png".into(),
            })
        );
        assert_eq!(
            modified_preview.new,
            Some(crate::git::preview::PreviewSource {
                revision: head.clone(),
                path: "logo.png".into(),
            })
        );
        let old_img = crate::git::preview::file_preview(
            &backend,
            &path,
            modified_preview.old.as_ref().unwrap(),
            modified.generation,
            false,
        )
        .await
        .unwrap();
        let new_img = crate::git::preview::file_preview(
            &backend,
            &path,
            modified_preview.new.as_ref().unwrap(),
            modified.generation,
            false,
        )
        .await
        .unwrap();
        assert_eq!(old_img.kind, "image");
        assert_eq!(new_img.kind, "image");
        assert_ne!(old_img.data_url, new_img.data_url);

        // 2. 新增图片：old 必须为 None，仅附带 new
        let added = compare_file_diff_with_options(
            &backend,
            &path,
            &base,
            &head,
            "added.png",
            gen,
            11,
            0,
            200,
            3,
            false,
            DiffAlgorithm::Myers,
        )
        .await
        .unwrap();
        let added_preview = added.preview.expect("added image should include PreviewSources");
        assert_eq!(added_preview.old, None);
        assert_eq!(
            added_preview.new,
            Some(crate::git::preview::PreviewSource {
                revision: head.clone(),
                path: "added.png".into(),
            })
        );

        // 3. 删除图片：new 必须为 None，仅附带 old
        let deleted = compare_file_diff_with_options(
            &backend,
            &path,
            &base,
            &head,
            "gone.png",
            gen,
            12,
            0,
            200,
            3,
            false,
            DiffAlgorithm::Myers,
        )
        .await
        .unwrap();
        let deleted_preview = deleted.preview.expect("deleted image should include PreviewSources");
        assert_eq!(
            deleted_preview.old,
            Some(crate::git::preview::PreviewSource {
                revision: base.clone(),
                path: "gone.png".into(),
            })
        );
        assert_eq!(deleted_preview.new, None);

        // 4. 空起点对比（首提交按空树比较）：old 必须为 None，不泄露 EMPTY_TREE_OID
        let from_empty = compare_file_diff_with_options(
            &backend,
            &path,
            "",
            &base,
            "logo.png",
            gen,
            13,
            0,
            200,
            3,
            false,
            DiffAlgorithm::Myers,
        )
        .await
        .unwrap();
        let empty_preview = from_empty.preview.expect("root-compare image should include PreviewSources");
        assert_eq!(empty_preview.old, None);
        assert_eq!(
            empty_preview.new,
            Some(crate::git::preview::PreviewSource {
                revision: base.clone(),
                path: "logo.png".into(),
            })
        );

        // 5. SVG：默认附带 PreviewSources，按文本查看（as_text = true）时不附带 preview
        let svg_preview = compare_file_diff_with_options(
            &backend,
            &path,
            &base,
            &head,
            "icon.svg",
            gen,
            14,
            0,
            200,
            3,
            false,
            DiffAlgorithm::Myers,
        )
        .await
        .unwrap();
        assert!(svg_preview.preview.is_some());
        let svg_as_text = compare_file_diff_with_options(
            &backend,
            &path,
            &base,
            &head,
            "icon.svg",
            gen,
            15,
            0,
            200,
            3,
            true,
            DiffAlgorithm::Myers,
        )
        .await
        .unwrap();
        assert!(svg_as_text.preview.is_none());
    }

    #[test]
    fn fallback_diff_lines_matches_standard_diff_line_kinds() {
        let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@@ -1,2 -1,2 +1,2 @@@\n  ctx\n-old\n+new\n\\ No newline at end of file\n";
        let lines = fallback_diff_lines(patch);
        let kinds: Vec<&str> = lines.iter().map(|line| line.kind.as_str()).collect();
        assert_eq!(kinds, vec!["hunk", "context", "del", "add", "nonewline"]);
    }

    #[tokio::test]
    async fn stash_options_support_partial_literal_staged_keep_index_and_stash_branch() {
        let fixture = crate::test_support::git_fixture("stash-r3-enhanced");
        let root = fixture.repo("demo");
        git(&root, &["init", "-b", "main"]);
        fs::write(root.join("a[1].txt"), "a0\n").unwrap();
        fs::write(root.join("b.txt"), "b0\n").unwrap();
        git(&root, &["add", "--", "a[1].txt", "b.txt"]);
        git(&root, &["commit", "-m", "base"]);

        let backend = fixture.backend();
        let path = repo_key(&root);
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();

        // Mutually exclusive combinations are rejected.
        let conflict1 = stash_state_with_options(
            &backend,
            &path,
            &StashOptions {
                include_untracked: true,
                staged_only: true,
                keep_index: false,
                paths: Vec::new(),
            },
            opened.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(conflict1.code, "stash_options_conflict");

        let conflict2 = save_stash_with_options(
            &backend,
            &path,
            &StashOptions {
                include_untracked: false,
                staged_only: true,
                keep_index: true,
                paths: Vec::new(),
            },
            "bad",
            opened.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(conflict2.code, "stash_options_conflict");

        // Partial stash on a file with pathspec magic characters (`a[1].txt`), leaving `b.txt` untouched.
        fs::write(root.join("a[1].txt"), "a1\n").unwrap();
        fs::write(root.join("b.txt"), "b1\n").unwrap();
        let partial_opts = StashOptions {
            paths: vec!["a[1].txt".to_string()],
            ..Default::default()
        };
        let preview = stash_state_with_options(&backend, &path, &partial_opts, opened.generation, 4)
            .await
            .unwrap();
        assert!(preview.preview.can_save);
        assert_eq!(preview.preview.will_save_paths, vec!["a[1].txt"]);

        let saved_partial = save_stash_with_options(
            &backend,
            &path,
            &partial_opts,
            "partial-a",
            preview.generation,
            5,
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(root.join("a[1].txt")).unwrap(), "a0\n");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "b1\n");
        let detail = stash_detail(
            &backend,
            &path,
            &saved_partial.oid,
            saved_partial.state.generation,
            6,
        )
        .await
        .unwrap();
        assert_eq!(detail.files.len(), 1);
        assert_eq!(detail.files[0].path, "a[1].txt");

        // --staged on empty index is rejected with stash_empty.
        let empty_staged = save_stash_with_options(
            &backend,
            &path,
            &StashOptions {
                staged_only: true,
                ..Default::default()
            },
            "empty-staged",
            detail.generation,
            7,
        )
        .await
        .unwrap_err();
        assert_eq!(empty_staged.code, "stash_empty");

        // --keep-index keeps staged change in index while stashing unstaged change.
        fs::write(root.join("a[1].txt"), "a-staged\n").unwrap();
        git(&root, &["add", "--", "a[1].txt"]);
        // b.txt is still unstaged ("b1\n").
        let keep_res = save_stash_with_options(
            &backend,
            &path,
            &StashOptions {
                keep_index: true,
                ..Default::default()
            },
            "keep-index-test",
            empty_staged.generation.unwrap_or(detail.generation),
            8,
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(root.join("a[1].txt")).unwrap(), "a-staged\n");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "b0\n");

        // --staged saves only staged a[1].txt and leaves unstaged b.txt in worktree.
        fs::write(root.join("b.txt"), "b-unstaged\n").unwrap();
        let staged_res = save_stash_with_options(
            &backend,
            &path,
            &StashOptions {
                staged_only: true,
                ..Default::default()
            },
            "staged-only-test",
            keep_res.state.generation,
            9,
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(root.join("a[1].txt")).unwrap(), "a0\n");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "b-unstaged\n");
        // Clean worktree before stash branch.
        fs::write(root.join("b.txt"), "b0\n").unwrap();

        // Duplicate branch name is rejected and stash record stays intact.
        let dup_err = stash_branch(
            &backend,
            &path,
            &saved_partial.oid,
            "main",
            staged_res.state.generation,
            10,
        )
        .await
        .unwrap_err();
        assert_eq!(dup_err.code, "branch_duplicate");

        // Missing oid is rejected.
        let missing_err = stash_branch(
            &backend,
            &path,
            "000000000000000000000000000000000000dead",
            "new-from-missing",
            dup_err.generation.unwrap_or(staged_res.state.generation),
            11,
        )
        .await
        .unwrap_err();
        assert_eq!(missing_err.code, "stash_missing");

        // Valid stash_branch creates and checks out the new branch, applies stash, and drops it per Git semantics.
        let branched = stash_branch(
            &backend,
            &path,
            &saved_partial.oid,
            "from-partial-stash",
            missing_err.generation.unwrap_or(staged_res.state.generation),
            12,
        )
        .await
        .unwrap();
        assert_eq!(branched.branch, "from-partial-stash");
        assert!(!branched.conflicted);
        assert!(!branched.kept);
        assert_eq!(branched.snapshot.branch.name.as_deref(), Some("from-partial-stash"));
        assert_eq!(fs::read_to_string(root.join("a[1].txt")).unwrap(), "a1\n");
        let remaining = stash_state(&backend, &path, false, branched.generation, 13)
            .await
            .unwrap();
        assert!(remaining.records.iter().all(|r| r.oid != saved_partial.oid));
    }

    #[tokio::test]
    async fn stash_branch_refuses_dirty_overlapping_worktree_untracked_collision_and_in_progress_op() {
        let fixture = crate::test_support::git_fixture("stash-branch-failure-boundaries");
        let root = fixture.repo("demo");
        git(&root, &["init", "-b", "main"]);
        fs::write(root.join("a.txt"), "base\n").unwrap();
        git(&root, &["add", "--", "a.txt"]);
        git(&root, &["commit", "-m", "base"]);

        let backend = fixture.backend();
        let path = repo_key(&root);
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();

        // Stash a tracked modification, a staged new file, and an untracked file on the same baseline commit.
        fs::write(root.join("a.txt"), "from-stash\n").unwrap();
        fs::write(root.join("added.txt"), "staged-new\n").unwrap();
        git(&root, &["add", "--", "added.txt"]);
        fs::write(root.join("new.txt"), "stashed-new\n").unwrap();
        let saved = save_stash_with_options(
            &backend,
            &path,
            &StashOptions {
                include_untracked: true,
                ..Default::default()
            },
            "with-untracked",
            opened.generation,
            2,
        )
        .await
        .unwrap();

        // 1. Same baseline + dirty tracked modification on `a.txt`: must refuse, stay on `main`,
        //    not create `dirty-branch`, and preserve both worktree edit and stash.
        fs::write(root.join("a.txt"), "local-dirty\n").unwrap();
        let dirty_err = stash_branch(
            &backend,
            &path,
            &saved.oid,
            "dirty-branch",
            saved.state.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(dirty_err.code, "local_changes");
        assert_eq!(
            String::from_utf8_lossy(
                &std::process::Command::new(crate::test_support::system_git())
                    .current_dir(&root)
                    .args(["branch", "--show-current"])
                    .output()
                    .unwrap()
                    .stdout
            )
            .trim(),
            "main"
        );
        assert!(
            String::from_utf8_lossy(
                &std::process::Command::new(crate::test_support::system_git())
                    .current_dir(&root)
                    .args(["branch", "--list", "dirty-branch"])
                    .output()
                    .unwrap()
                    .stdout
            )
            .trim()
            .is_empty(),
            "failed stash_branch must not leave a created branch behind"
        );
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "local-dirty\n");
        let after_dirty = stash_state(
            &backend,
            &path,
            false,
            dirty_err.generation.unwrap_or(saved.state.generation),
            4,
        )
        .await
        .unwrap();
        assert!(after_dirty.records.iter().any(|r| r.oid == saved.oid));

        // 2. Clean tracked worktree, but colliding untracked `new.txt`: even though git stash branch
        //    initially creates & checks out the new branch before apply fails, rollback restores `main`
        //    and removes `untracked-branch`, preserving `new.txt` and stash!
        git(&root, &["checkout", "--", "a.txt"]);
        fs::write(root.join("new.txt"), "local-untracked\n").unwrap();
        let untracked_err = stash_branch(
            &backend,
            &path,
            &saved.oid,
            "untracked-branch",
            after_dirty.generation,
            5,
        )
        .await
        .unwrap_err();
        assert!(
            untracked_err.code == "local_changes" || untracked_err.code == "stash_branch_failed",
            "unexpected code: {}",
            untracked_err.code
        );
        assert_eq!(
            String::from_utf8_lossy(
                &std::process::Command::new(crate::test_support::system_git())
                    .current_dir(&root)
                    .args(["branch", "--show-current"])
                    .output()
                    .unwrap()
                    .stdout
            )
            .trim(),
            "main"
        );
        assert!(
            String::from_utf8_lossy(
                &std::process::Command::new(crate::test_support::system_git())
                    .current_dir(&root)
                    .args(["branch", "--list", "untracked-branch"])
                    .output()
                    .unwrap()
                    .stdout
            )
            .trim()
            .is_empty(),
            "rollback must delete newly created branch when apply fails"
        );
        assert_eq!(fs::read_to_string(root.join("new.txt")).unwrap(), "local-untracked\n");
        assert_eq!(
            fs::read_to_string(root.join("a.txt")).unwrap(),
            "base\n",
            "rollback must clean half-applied tracked edit before switching back to main"
        );
        assert!(
            !root.join("added.txt").exists(),
            "rollback must clean half-applied staged new file"
        );
        assert_eq!(
            String::from_utf8_lossy(
                &std::process::Command::new(crate::test_support::system_git())
                    .current_dir(&root)
                    .args(["status", "--porcelain"])
                    .output()
                    .unwrap()
                    .stdout
            )
            .trim(),
            "?? new.txt"
        );

        // 2b. Diverged main (modified `a.txt`) + colliding untracked `new.txt`:
        //     without pre-switch hard reset, switching back to diverged `main` would fail!
        fs::remove_file(root.join("new.txt")).unwrap();
        fs::write(root.join("a.txt"), "main-diverged\n").unwrap();
        git(&root, &["commit", "-am", "advance main on a.txt"]);
        fs::write(root.join("new.txt"), "local-untracked-diverged\n").unwrap();
        let diverged_gen = backend.scheduler.current_generation(&path);
        let diverged_err = stash_branch(
            &backend,
            &path,
            &saved.oid,
            "diverged-untracked-branch",
            diverged_gen,
            55,
        )
        .await
        .unwrap_err();
        assert!(
            diverged_err.code == "local_changes" || diverged_err.code == "stash_branch_failed",
            "unexpected code: {}",
            diverged_err.code
        );
        assert!(!diverged_err.write_unconfirmed);
        assert_eq!(
            String::from_utf8_lossy(
                &std::process::Command::new(crate::test_support::system_git())
                    .current_dir(&root)
                    .args(["branch", "--show-current"])
                    .output()
                    .unwrap()
                    .stdout
            )
            .trim(),
            "main"
        );
        assert!(
            String::from_utf8_lossy(
                &std::process::Command::new(crate::test_support::system_git())
                    .current_dir(&root)
                    .args(["branch", "--list", "diverged-untracked-branch"])
                    .output()
                    .unwrap()
                    .stdout
            )
            .trim()
            .is_empty(),
            "rollback on diverged main must delete created branch"
        );
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "main-diverged\n");
        assert!(!root.join("added.txt").exists());
        assert_eq!(
            fs::read_to_string(root.join("new.txt")).unwrap(),
            "local-untracked-diverged\n"
        );
        let after_diverged = stash_state(
            &backend,
            &path,
            false,
            diverged_err.generation.unwrap_or(diverged_gen),
            56,
        )
        .await
        .unwrap();
        assert!(after_diverged.records.iter().any(|r| r.oid == saved.oid));

        // 3. Ongoing merge conflict blocks stash_branch upfront without mutating repository.
        fs::remove_file(root.join("new.txt")).unwrap();
        git(&root, &["checkout", "-b", "other"]);
        fs::write(root.join("a.txt"), "other\n").unwrap();
        git(&root, &["commit", "-am", "other"]);
        git(&root, &["checkout", "main"]);
        fs::write(root.join("a.txt"), "main-edit\n").unwrap();
        git(&root, &["commit", "-am", "main-edit"]);
        let merge_out = std::process::Command::new(crate::test_support::system_git())
            .current_dir(&root)
            .args(["merge", "other"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .output()
            .unwrap();
        assert!(
            !merge_out.status.success() && root.join(".git/MERGE_HEAD").exists(),
            "expected merge conflict precondition, got: {}",
            String::from_utf8_lossy(&merge_out.stderr)
        );
        let merge_gen = backend.scheduler.current_generation(&path);
        let merge_err = stash_branch(&backend, &path, &saved.oid, "during-merge", merge_gen, 6)
            .await
            .unwrap_err();
        assert_eq!(merge_err.code, "stash_branch_blocked");
        assert!(
            String::from_utf8_lossy(
                &std::process::Command::new(crate::test_support::system_git())
                    .current_dir(&root)
                    .args(["branch", "--list", "during-merge"])
                    .output()
                    .unwrap()
                    .stdout
            )
            .trim()
            .is_empty()
        );
    }

    fn git_out(repo: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new(crate::test_support::system_git())
            .current_dir(repo)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[tokio::test]
    async fn stash_list_parses_parent_oid_for_history_badges() {
        let fixture = crate::test_support::git_fixture("stash-parent-oid");
        let root = fixture.repo("repo");
        git_out(&root, &["init", "-b", "main"]);
        fs::write(root.join("note.txt"), "v1\n").unwrap();
        git_out(&root, &["add", "note.txt"]);
        git_out(&root, &["commit", "-m", "first"]);
        let base_head = git_out(&root, &["rev-parse", "HEAD"]);

        fs::write(root.join("note.txt"), "v1-dirty\n").unwrap();
        let backend = fixture.backend();
        let path = root.to_str().unwrap().to_string();
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();
        let saved = save_stash(&backend, &path, false, "wip badge", opened.generation, 2)
            .await
            .unwrap();
        let record = saved
            .state
            .records
            .iter()
            .find(|r| r.oid == saved.oid)
            .expect("saved stash record");
        assert_eq!(record.parent_oid.as_deref(), Some(base_head.as_str()));
    }

    #[tokio::test]
    async fn restore_commit_file_writes_worktree_only_and_guards_edge_cases() {
        let fixture = crate::test_support::git_fixture("restore-commit-file");
        let root = fixture.repo("repo");
        git_out(&root, &["init", "-b", "main"]);
        fs::write(root.join("app.txt"), "v1\n").unwrap();
        git_out(&root, &["add", "app.txt"]);
        git_out(&root, &["commit", "-m", "c1"]);
        let c1 = git_out(&root, &["rev-parse", "HEAD"]);

        fs::write(root.join("app.txt"), "v2\n").unwrap();
        fs::write(root.join("added.txt"), "added in c2\n").unwrap();
        git_out(&root, &["add", "app.txt", "added.txt"]);
        git_out(&root, &["commit", "-m", "c2"]);
        let c2 = git_out(&root, &["rev-parse", "HEAD"]);

        fs::write(root.join("app.txt"), "v3\n").unwrap();
        git_out(&root, &["add", "app.txt"]);
        git_out(&root, &["commit", "-m", "c3"]);
        let c3 = git_out(&root, &["rev-parse", "HEAD"]);

        let backend = fixture.backend();
        let path = root.to_str().unwrap().to_string();
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();

        // 1. Root commit with mode="before" rejected with restore_no_parent.
        let no_parent = restore_commit_file_preview(
            &backend,
            &path,
            &c1,
            None,
            "before",
            "app.txt",
            opened.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(no_parent.code, "restore_no_parent");

        // 2. Preview & restore app.txt at c1: writes worktree ONLY; index & HEAD stay untouched.
        let preview = restore_commit_file_preview(
            &backend,
            &path,
            &c1,
            None,
            "at",
            "app.txt",
            opened.generation,
            3,
        )
        .await
        .unwrap();
        assert_eq!(preview.action, "write");
        assert_eq!(preview.source_oid, c1);
        assert!(preview.will_overwrite_worktree);

        // Stale generation leaves worktree unchanged.
        let stale = restore_commit_file(
            &backend,
            &path,
            &c1,
            None,
            "at",
            "app.txt",
            opened.generation + 42,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(stale.code, "stale");
        assert_eq!(fs::read_to_string(root.join("app.txt")).unwrap(), "v3\n");

        let restored = restore_commit_file(
            &backend,
            &path,
            &c1,
            None,
            "at",
            "app.txt",
            opened.generation,
            5,
        )
        .await
        .unwrap();
        assert_eq!(restored.action, "write");
        assert_eq!(fs::read_to_string(root.join("app.txt")).unwrap(), "v1\n");
        assert_eq!(git_out(&root, &["rev-parse", "HEAD"]), c3);
        assert!(
            git_out(&root, &["diff", "--cached"]).is_empty(),
            "restore must not modify index"
        );
        let app_change = restored
            .snapshot
            .files
            .iter()
            .find(|f| f.path == "app.txt")
            .expect("unstaged diff for app.txt");
        assert_eq!(app_change.staged, ChangeKind::None);
        assert_eq!(app_change.unstaged, ChangeKind::Modified);

        // 3. Restore added.txt with mode="before" at c2 (where it was added): deletes worktree file only.
        let before_preview = restore_commit_file_preview(
            &backend,
            &path,
            &c2,
            None,
            "before",
            "added.txt",
            restored.generation,
            6,
        )
        .await
        .unwrap();
        assert_eq!(before_preview.action, "delete");
        assert_eq!(before_preview.source_oid, c1);
        assert!(before_preview.worktree_exists);

        let deleted = restore_commit_file(
            &backend,
            &path,
            &c2,
            None,
            "before",
            "added.txt",
            restored.generation,
            7,
        )
        .await
        .unwrap();
        assert_eq!(deleted.action, "delete");
        assert!(!root.join("added.txt").exists());
        assert!(
            git_out(&root, &["diff", "--cached"]).is_empty(),
            "delete restore must not touch index"
        );

        // 4. Symlink entry rejected with restore_unsupported_entry.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("app.txt", root.join("link.txt")).unwrap();
            git_out(&root, &["add", "link.txt"]);
            git_out(&root, &["commit", "-m", "add symlink"]);
            let c_link = git_out(&root, &["rev-parse", "HEAD"]);
            let link_err = restore_commit_file_preview(
                &backend,
                &path,
                &c_link,
                None,
                "at",
                "link.txt",
                deleted.generation,
                8,
            )
            .await
            .unwrap_err();
            assert_eq!(link_err.code, "restore_unsupported_entry");
        }

        // 5. Submodule gitlink (mode 160000) rejected with restore_unsupported_entry.
        let sub_oid = c1.clone();
        git_out(
            &root,
            &["update-index", "--add", "--cacheinfo", &format!("160000,{sub_oid},submod")],
        );
        git_out(&root, &["commit", "-m", "add gitlink"]);
        let c_sub = git_out(&root, &["rev-parse", "HEAD"]);
        let sub_err = restore_commit_file_preview(
            &backend,
            &path,
            &c_sub,
            None,
            "at",
            "submod",
            deleted.generation,
            9,
        )
        .await
        .unwrap_err();
        assert_eq!(sub_err.code, "restore_unsupported_entry");

        // 6. Conflict state rejected with restore_conflicted.
        git_out(&root, &["reset", "--hard", &c3]);
        git_out(&root, &["checkout", "-b", "side", &c1]);
        fs::write(root.join("app.txt"), "side\n").unwrap();
        git_out(&root, &["commit", "-am", "side"]);
        git_out(&root, &["checkout", "main"]);
        let merge_out = std::process::Command::new(crate::test_support::system_git())
            .current_dir(&root)
            .args(["merge", "side"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .output()
            .unwrap();
        assert!(
            !merge_out.status.success() && root.join(".git/MERGE_HEAD").exists(),
            "expected merge conflict precondition, got: {}",
            String::from_utf8_lossy(&merge_out.stderr)
        );
        let conf_err = restore_commit_file_preview(
            &backend,
            &path,
            &c1,
            None,
            "at",
            "app.txt",
            deleted.generation,
            10,
        )
        .await
        .unwrap_err();
        assert_eq!(conf_err.code, "restore_conflicted");
    }

    #[tokio::test]
    async fn commit_worktree_file_diff_handles_modified_identical_and_missing_sides() {
        let fixture = crate::test_support::git_fixture("commit-worktree-diff");
        let root = fixture.repo("repo");
        git_out(&root, &["init", "-b", "main"]);
        fs::write(root.join("doc.txt"), "line 1\nline 2\n").unwrap();
        git_out(&root, &["add", "doc.txt"]);
        git_out(&root, &["commit", "-m", "c1"]);
        let c1 = git_out(&root, &["rev-parse", "HEAD"]);

        let backend = fixture.backend();
        let path = root.to_str().unwrap().to_string();
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();

        // 1. Both present and modified.
        fs::write(root.join("doc.txt"), "line 1\nline 2 worktree\n").unwrap();
        let modified = commit_worktree_file_diff(
            &backend,
            &path,
            &c1,
            "doc.txt",
            opened.generation,
            2,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap();
        assert_eq!(modified.additions, 1);
        assert_eq!(modified.deletions, 1);
        assert!(modified.lines.iter().any(|l| l.text.contains("line 2 worktree")));

        // 2. Present in commit, missing in worktree (deleted side).
        fs::remove_file(root.join("doc.txt")).unwrap();
        let deleted_side = commit_worktree_file_diff(
            &backend,
            &path,
            &c1,
            "doc.txt",
            opened.generation,
            3,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap();
        assert_eq!(deleted_side.additions, 0);
        assert_eq!(deleted_side.deletions, 2);

        // 3. Missing in commit, present as untracked in worktree (added side).
        fs::write(root.join("brand-new.txt"), "hello\nworld\n").unwrap();
        let added_side = commit_worktree_file_diff(
            &backend,
            &path,
            &c1,
            "brand-new.txt",
            opened.generation,
            4,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap();
        assert_eq!(added_side.additions, 2);
        assert_eq!(added_side.deletions, 0);

        // 4. Missing on both sides -> empty diff with clear summary, no error.
        let both_missing = commit_worktree_file_diff(
            &backend,
            &path,
            &c1,
            "never-existed.txt",
            opened.generation,
            5,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap();
        assert_eq!(both_missing.additions, 0);
        assert_eq!(both_missing.deletions, 0);
        assert!(both_missing.lines.is_empty());
        assert!(both_missing.summary.contains("均不存在"));

        // 5. Leading-dash untracked filename works safely with `--` separator in `--no-index`.
        fs::write(root.join("-dash.txt"), "leading dash\n").unwrap();
        let dash_diff = commit_worktree_file_diff(
            &backend,
            &path,
            &c1,
            "-dash.txt",
            opened.generation,
            6,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap();
        assert_eq!(dash_diff.additions, 1);
        assert_eq!(dash_diff.deletions, 0);

        // 6. Nested git repository directory not in commit is cleanly rejected (not misreported as empty file).
        let nested = root.join("nested-sub");
        fs::create_dir_all(&nested).unwrap();
        git_out(&nested, &["init", "-b", "main"]);
        let nested_err = commit_worktree_file_diff(
            &backend,
            &path,
            &c1,
            "nested-sub",
            opened.generation,
            7,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap_err();
        assert_eq!(nested_err.code, "diff_failed");

        // 7. File present in c1, deleted in c2 (so NOT in index/HEAD), then restored to worktree
        // via R2 worktree-only restore or recreated untracked: must compare real content instead
        // of falsely reporting deleted file.
        git_out(&root, &["rm", "-f", "doc.txt"]);
        git_out(&root, &["commit", "-m", "delete doc.txt"]);
        let restored = restore_commit_file(
            &backend,
            &path,
            &c1,
            None,
            "at",
            "doc.txt",
            opened.generation,
            8,
        )
        .await
        .unwrap();
        assert!(
            git_out(&root, &["ls-files", "--", "doc.txt"]).is_empty(),
            "doc.txt must remain unindexed after worktree-only restore"
        );
        let identical_unindexed = commit_worktree_file_diff(
            &backend,
            &path,
            &c1,
            "doc.txt",
            restored.generation,
            9,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap();
        assert_eq!(identical_unindexed.additions, 0);
        assert_eq!(identical_unindexed.deletions, 0);
        assert!(identical_unindexed.lines.is_empty());
        assert!(identical_unindexed.summary.contains("一致"));

        fs::write(root.join("doc.txt"), "line 1\nline 2 recreated\n").unwrap();
        let modified_unindexed = commit_worktree_file_diff(
            &backend,
            &path,
            &c1,
            "doc.txt",
            restored.generation,
            10,
            0,
            200,
            3,
            false,
        )
        .await
        .unwrap();
        assert_eq!(modified_unindexed.additions, 1);
        assert_eq!(modified_unindexed.deletions, 1);
        assert!(modified_unindexed
            .lines
            .iter()
            .any(|l| l.text.contains("line 2 recreated")));
    }

    #[tokio::test]
    async fn stash_count_single_file_restore_and_guards_work_end_to_end() {
        let fixture = crate::test_support::git_fixture("history-stash-count-restore");
        let backend = fixture.backend();
        let root = fixture.repo("demo");
        git(&root, &["init", "-b", "main"]);
        fs::write(root.join("a.txt"), "base-a\n").unwrap();
        fs::write(root.join("b.txt"), "base-b\n").unwrap();
        fs::write(root.join("removed.txt"), "gone-soon\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-m", "initial"]);

        let opened = crate::git::ops::open_repository(&backend, root.to_str().unwrap(), 1)
            .await
            .unwrap();
        let path = opened.summary.path.clone();

        // 空储藏时计数为 0
        let empty = stash_count(&backend, &path, opened.generation, 2)
            .await
            .unwrap();
        assert_eq!(empty.count, 0);
        assert!(empty.records.is_empty());

        // 构造含已修改、已删除与未跟踪文件的储藏
        fs::write(root.join("a.txt"), "stashed-a\n").unwrap();
        fs::write(root.join("b.txt"), "stashed-b\n").unwrap();
        fs::remove_file(root.join("removed.txt")).unwrap();
        fs::write(root.join("extra.txt"), "untracked-body\n").unwrap();

        let saved = save_stash(&backend, &path, true, "wip 3 files", empty.generation, 3)
            .await
            .unwrap();
        let stash_oid = saved.oid.clone();
        let counted = stash_count(&backend, &path, saved.state.generation, 4)
            .await
            .unwrap();
        assert_eq!(counted.count, 1);
        assert_eq!(counted.records[0].oid, stash_oid);

        // 在工作区改写 a.txt 制造覆盖风险，预览必须标记 will_overwrite_worktree & worktree_dirty
        fs::write(root.join("a.txt"), "dirty-local-a\n").unwrap();
        let preview = stash_restore_file_preview(
            &backend,
            &path,
            &stash_oid,
            "a.txt",
            false,
            counted.generation,
            5,
        )
        .await
        .unwrap();
        assert_eq!(preview.action, "write");
        assert!(preview.worktree_exists);
        assert!(preview.worktree_dirty);
        assert!(preview.will_overwrite_worktree);

        // 仅恢复 a.txt：b.txt 保持基线内容，原储藏仍在，索引与 HEAD 未变
        let head_before = git_out(&root, &["rev-parse", "HEAD"]);
        let restored_a = stash_restore_file(
            &backend,
            &path,
            &stash_oid,
            "a.txt",
            false,
            preview.generation,
            6,
        )
        .await
        .unwrap();
        assert_eq!(restored_a.action, "write");
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "stashed-a\n");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "base-b\n");
        assert_eq!(git_out(&root, &["rev-parse", "HEAD"]), head_before);
        assert!(git_out(&root, &["diff", "--cached", "--name-only"]).is_empty());
        assert_eq!(
            stash_count(&backend, &path, restored_a.generation, 7)
                .await
                .unwrap()
                .count,
            1
        );

        // 恢复储藏中的未跟踪文件 extra.txt（来自 ^3）
        let restored_extra = stash_restore_file(
            &backend,
            &path,
            &stash_oid,
            "extra.txt",
            true,
            restored_a.generation,
            8,
        )
        .await
        .unwrap();
        assert_eq!(restored_extra.action, "write");
        assert!(restored_extra.untracked);
        assert_eq!(
            fs::read_to_string(root.join("extra.txt")).unwrap(),
            "untracked-body\n"
        );

        // 恢复储藏中删除的文件 removed.txt（action == delete）
        let del_preview = stash_restore_file_preview(
            &backend,
            &path,
            &stash_oid,
            "removed.txt",
            false,
            restored_extra.generation,
            9,
        )
        .await
        .unwrap();
        assert_eq!(del_preview.action, "delete");
        assert!(del_preview.worktree_exists);
        let restored_del = stash_restore_file(
            &backend,
            &path,
            &stash_oid,
            "removed.txt",
            false,
            del_preview.generation,
            10,
        )
        .await
        .unwrap();
        assert_eq!(restored_del.action, "delete");
        assert!(!root.join("removed.txt").exists());

        // stash_file_diff_with_options 支持自定义 context 与 DiffAlgorithm
        let sdiff = stash_file_diff_with_options(
            &backend,
            &path,
            &stash_oid,
            "a.txt",
            None,
            false,
            restored_del.generation,
            11,
            0,
            0,
            6,
            false,
            DiffAlgorithm::Histogram,
        )
        .await
        .unwrap();
        assert!(sdiff.lines.iter().any(|l| l.text.contains("stashed-a")));

        // 存在进行中的合并操作时拒绝恢复（保留工作区与储藏）
        fs::write(root.join(".git/MERGE_HEAD"), format!("{head_before}\n")).unwrap();
        let blocked = stash_restore_file(
            &backend,
            &path,
            &stash_oid,
            "b.txt",
            false,
            sdiff.generation,
            12,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "git_operation_active");
        assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "base-b\n");
        fs::remove_file(root.join(".git/MERGE_HEAD")).unwrap();

        // 删除储藏后计数归零
        let after_del = delete_stash(&backend, &path, &stash_oid, true, sdiff.generation, 13)
            .await
            .unwrap();
        let after_count = stash_count(&backend, &path, after_del.generation, 14)
            .await
            .unwrap();
        assert_eq!(after_count.count, 0);
    }

    #[tokio::test]
    async fn multi_branch_history_filters_exact_union_and_rejects_injection_or_overflow() {
        let fixture = crate::test_support::git_fixture("history-multi-branch");
        let backend = fixture.backend();
        let root = fixture.repo("demo");
        git(&root, &["init", "-b", "main"]);
        fs::write(root.join("base.txt"), "base\n").unwrap();
        git(&root, &["add", "base.txt"]);
        git(&root, &["commit", "-m", "base commit"]);
        let default_branch = git_out(&root, &["rev-parse", "--abbrev-ref", "HEAD"]);

        git(&root, &["checkout", "-b", "feat-a"]);
        fs::write(root.join("a.txt"), "a\n").unwrap();
        git(&root, &["add", "a.txt"]);
        git(&root, &["commit", "-m", "commit on feat-a"]);

        git(&root, &["checkout", &default_branch]);
        git(&root, &["checkout", "-b", "feat-b"]);
        fs::write(root.join("b.txt"), "b\n").unwrap();
        git(&root, &["add", "b.txt"]);
        git(&root, &["commit", "-m", "commit on feat-b"]);

        git(&root, &["checkout", &default_branch]);
        git(&root, &["checkout", "-b", "feat-c"]);
        fs::write(root.join("c.txt"), "c\n").unwrap();
        git(&root, &["add", "c.txt"]);
        git(&root, &["commit", "-m", "commit on feat-c"]);

        // 同时建立一个远程追踪引用，验证远程引用可参与叠加查询
        let feat_b_oid = git_out(&root, &["rev-parse", "refs/heads/feat-b"]);
        git(
            &root,
            &["update-ref", "refs/remotes/origin/feat-b-remote", &feat_b_oid],
        );

        let opened = crate::git::ops::open_repository(&backend, root.to_str().unwrap(), 1)
            .await
            .unwrap();
        let path = opened.summary.path.clone();

        let page = history_page_with_options(
            &backend,
            &path,
            &HistoryRequest::default(),
            &HistoryOptions {
                branches: vec!["feat-a".to_string(), "origin/feat-b-remote".to_string()],
                ..HistoryOptions::default()
            },
            opened.generation,
            2,
        )
        .await
        .unwrap();
        let summaries: Vec<&str> = page.commits.iter().map(|c| c.summary.as_str()).collect();
        assert!(summaries.contains(&"base commit"));
        assert!(summaries.contains(&"commit on feat-a"));
        assert!(summaries.contains(&"commit on feat-b"));
        assert!(!summaries.contains(&"commit on feat-c"));

        // 选项注入（- 开头）被明确拦截
        let inj = history_page_with_options(
            &backend,
            &path,
            &HistoryRequest::default(),
            &HistoryOptions {
                branches: vec!["--all".to_string()],
                ..HistoryOptions::default()
            },
            page.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(inj.code, "invalid_branch_scope");

        // 超过 32 个分支被拦截
        let too_many: Vec<String> = (0..=MAX_HISTORY_SCOPE_BRANCHES)
            .map(|i| format!("b-{i}"))
            .collect();
        let overflow = history_page_with_options(
            &backend,
            &path,
            &HistoryRequest::default(),
            &HistoryOptions {
                branches: too_many,
                ..HistoryOptions::default()
            },
            page.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(overflow.code, "invalid_branch_scope");

        // 不存在的分支报错且说明具体无效分支名
        let missing = history_page_with_options(
            &backend,
            &path,
            &HistoryRequest::default(),
            &HistoryOptions {
                branches: vec!["feat-a".to_string(), "no-such-branch".to_string()],
                ..HistoryOptions::default()
            },
            page.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(missing.code, "invalid_branch_scope");
        assert!(missing.message.contains("no-such-branch"));
    }
}
