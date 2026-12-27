//! R17：放弃改动前的内容备份与恢复。
//!
//! 放弃写入（整文件放弃、按块 / 按行放弃）在同一写锁内、执行任何改写之前，先把受影响路径的
//! 工作区内容原样（`hash-object -w --no-filters`）写进对象库，并记录索引条目（`ls-files -s`），
//! 清单写到 `<git-dir>/twiglane/discards/<ms>-<seq>.json`。放弃完成后（仍在写锁内）再记下每条
//! 路径「放弃后的预期状态」：恢复时只有当前状态与它一致，或调用方在 `overwrite` 中显式确认的
//! 路径才会被覆盖，其余作为冲突返回且整批不写入。
//!
//! 上限：最近 50 条、7 天、单次 200 MiB。超出单次上限的文件、符号链接与非普通文件不备份，
//! 预览时就列入 `backupSkipped`。过期清单在下次放弃时清理；blob 由 Git gc 按默认宽限期回收。

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::atomic::atomic_write;
use crate::error::AppError;
use crate::git::gate::action_key;
use crate::git::ops::{repo_key, require_git, safe_relative, Backend};
use crate::git::resolve::{attach_generation, ensure_no_index_lock, read_status, repo_root, write_lock};
use crate::git::runner::{ProcessOutput, RealRunner};
use crate::git::schedule::{internal_request_id, CommandSpec, WriteGuard};
use crate::model::{
    DiscardBackup, DiscardBackupFile, DiscardBackupList, DiscardRestoreConflict,
    DiscardRestoreResult,
};

/// 最多保留的备份清单数。
pub const MAX_BACKUPS: usize = 50;
/// 备份有效期（秒）。
pub const BACKUP_TTL_SECS: i64 = 7 * 24 * 60 * 60;
/// 单次放弃的备份总量上限。
pub const MAX_BACKUP_BYTES: u64 = 200 * 1024 * 1024;

const MANIFEST_VERSION: u32 = 1;
/// 单条 Git 命令携带的路径数，避免 Windows 命令行长度上限。
const PATH_CHUNK: usize = 100;

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

/// 一条要放弃的路径。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BackupTarget {
    pub path: String,
    pub untracked: bool,
}

impl BackupTarget {
    pub(crate) fn new(path: &str, untracked: bool) -> Self {
        Self {
            path: path.to_string(),
            untracked,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct IndexEntry {
    mode: String,
    oid: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct WorktreeBlob {
    oid: String,
    mode: String,
    size: u64,
}

/// 一条路径在某一时刻的状态：工作区内容哈希（缺失为空）与索引条目（不在索引为空）。
/// 工作区是目录、符号链接等非普通文件时 `worktree` 为 `NON_FILE` 标记。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PathState {
    worktree: Option<String>,
    index: Option<IndexEntry>,
}

const NON_FILE: &str = "non-file";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ManifestFile {
    path: String,
    untracked: bool,
    /// 放弃前的工作区内容；为空表示放弃前该路径在工作区不存在。
    worktree: Option<WorktreeBlob>,
    /// 放弃前的索引条目；为空表示放弃前不在索引里。
    index: Option<IndexEntry>,
    /// 放弃后的预期状态；为空表示没能记下（恢复时一律按冲突处理，需要确认）。
    #[serde(default)]
    after: Option<PathState>,
}

impl ManifestFile {
    fn before(&self) -> PathState {
        PathState {
            worktree: self.worktree.as_ref().map(|blob| blob.oid.clone()),
            index: self.index.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    id: String,
    created_at: i64,
    expires_at: i64,
    files: Vec<ManifestFile>,
    #[serde(default)]
    skipped: Vec<String>,
}

impl Manifest {
    fn summary(&self) -> DiscardBackup {
        DiscardBackup {
            id: self.id.clone(),
            created_at: self.created_at,
            expires_at: self.expires_at,
            files: self
                .files
                .iter()
                .map(|file| DiscardBackupFile {
                    path: file.path.clone(),
                    untracked: file.untracked,
                    has_worktree: file.worktree.is_some(),
                    has_index: file.index.is_some(),
                    size: file.worktree.as_ref().map(|blob| blob.size).unwrap_or(0),
                })
                .collect(),
            skipped: self.skipped.clone(),
        }
    }
}

/// 写锁内开始的一次备份；放弃完成后交给 [`finish_in_guard`] 记下放弃后的状态。
#[derive(Debug)]
pub(crate) struct PendingBackup {
    manifest: Option<(PathBuf, Manifest)>,
    skipped: Vec<String>,
}

impl PendingBackup {
    pub(crate) fn skipped(&self) -> &[String] {
        &self.skipped
    }
}

// ---------------------------------------------------------------------------
// 放弃前：选择、备份、收尾
// ---------------------------------------------------------------------------

/// 按单次上限选出要备份的路径：普通文件按出现顺序累计大小，放不下的跳过；工作区缺失的路径
/// 仍备份索引条目；符号链接、目录等非普通文件不备份。返回（要备份的路径，跳过的路径）。
fn select_targets(
    root: &Path,
    targets: &[BackupTarget],
    budget: u64,
) -> (Vec<(BackupTarget, Option<u64>)>, Vec<String>) {
    let mut seen = HashSet::new();
    let mut selected = Vec::new();
    let mut skipped = Vec::new();
    let mut total: u64 = 0;
    for target in targets {
        if !seen.insert(target.path.clone()) {
            continue;
        }
        let Ok(relative) = safe_relative(&target.path) else {
            skipped.push(target.path.clone());
            continue;
        };
        match fs::symlink_metadata(root.join(&relative)) {
            Err(_) => selected.push((target.clone(), None)),
            Ok(meta) if meta.file_type().is_file() => {
                let size = meta.len();
                match total.checked_add(size) {
                    Some(next) if next <= budget => {
                        total = next;
                        selected.push((target.clone(), Some(size)));
                    }
                    _ => skipped.push(target.path.clone()),
                }
            }
            Ok(_) => skipped.push(target.path.clone()),
        }
    }
    (selected, skipped)
}

/// 预览：列出确认后不会备份的路径（超出单次上限、符号链接或非普通文件）。
pub(crate) fn preview_skipped(root: &Path, targets: &[BackupTarget]) -> Vec<String> {
    select_targets(root, targets, MAX_BACKUP_BYTES).1
}

fn backup_failed(detail: &str) -> AppError {
    AppError::new(
        "discard_backup_failed",
        format!("放弃前未能备份内容，没有放弃任何改动。{detail}"),
    )
}

/// 写锁内、放弃改写之前调用：把要放弃的工作区内容写入对象库，记录索引条目，落盘清单。
/// 任何一步失败都返回错误，调用方据此不再放弃。
pub(crate) async fn begin_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    targets: &[BackupTarget],
) -> Result<PendingBackup, AppError> {
    let (selected, skipped) = select_targets(root, targets, MAX_BACKUP_BYTES);
    if selected.is_empty() {
        return Ok(PendingBackup {
            manifest: None,
            skipped,
        });
    }
    let dir = backups_dir(root).ok_or_else(|| backup_failed("找不到仓库的 Git 目录。"))?;
    let paths: Vec<String> = selected.iter().map(|(target, _)| target.path.clone()).collect();
    let index = read_index_entries(guard, git, root, &paths)
        .await
        .map_err(|error| backup_failed(&error.message))?;
    let files_to_hash: Vec<String> = selected
        .iter()
        .filter(|(_, size)| size.is_some())
        .map(|(target, _)| target.path.clone())
        .collect();
    let oids = hash_paths(guard, git, root, &files_to_hash, true)
        .await
        .map_err(|error| backup_failed(&error.message))?;
    let mut hashed: HashMap<String, String> = files_to_hash.into_iter().zip(oids).collect();
    let mut files = Vec::with_capacity(selected.len());
    for (target, size) in selected {
        let entry = index.get(&target.path).cloned();
        let worktree = match size {
            Some(size) => {
                let oid = hashed
                    .remove(&target.path)
                    .ok_or_else(|| backup_failed("对象库没有返回完整的内容标识。"))?;
                Some(WorktreeBlob {
                    oid,
                    mode: worktree_mode(&root.join(&target.path), entry.as_ref()),
                    size,
                })
            }
            None => None,
        };
        files.push(ManifestFile {
            path: target.path,
            untracked: target.untracked,
            worktree,
            index: entry,
            after: None,
        });
    }
    let now_ms = now_millis();
    let created_at = now_ms / 1000;
    let id = next_id(&dir, now_ms);
    let manifest = Manifest {
        version: MANIFEST_VERSION,
        id: id.clone(),
        created_at,
        expires_at: created_at + BACKUP_TTL_SECS,
        files,
        skipped: skipped.clone(),
    };
    let file = dir.join(format!("{id}.json"));
    write_manifest(&file, &manifest).map_err(|_| backup_failed("无法写入备份清单。"))?;
    prune(&dir, now_ms, Some(&id));
    Ok(PendingBackup {
        manifest: Some((file, manifest)),
        skipped,
    })
}

/// 放弃（无论成功与否）之后、仍在写锁内调用：记下每条路径放弃后的状态。
/// 所有路径都与放弃前一致（什么都没改）时删除清单并返回空；记录失败时保留清单（恢复时需确认）。
pub(crate) async fn finish_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    pending: PendingBackup,
) -> Option<String> {
    let (file, mut manifest) = pending.manifest?;
    let paths: Vec<String> = manifest.files.iter().map(|item| item.path.clone()).collect();
    let Ok(states) = read_states(guard, git, root, &paths).await else {
        return Some(manifest.id);
    };
    let mut changed = false;
    for item in &mut manifest.files {
        let after = states.get(&item.path).cloned().unwrap_or_default();
        if after != item.before() {
            changed = true;
        }
        item.after = Some(after);
    }
    if !changed {
        let _ = fs::remove_file(&file);
        return None;
    }
    let _ = write_manifest(&file, &manifest);
    Some(manifest.id)
}

// ---------------------------------------------------------------------------
// 列表与恢复
// ---------------------------------------------------------------------------

/// 列出最近的放弃备份（新的在前，不含过期清单）。
pub async fn discard_backups_list(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<DiscardBackupList, AppError> {
    let _ = (generation, request_id);
    let root = repo_root(path)?;
    let current = backend.scheduler.current_generation(&repo_key(&root));
    let backups = match backups_dir(&root) {
        Some(dir) => load_all(&dir, now_millis())
            .into_iter()
            .map(|manifest| manifest.summary())
            .collect(),
        None => Vec::new(),
    };
    Ok(DiscardBackupList {
        generation: current,
        backups,
    })
}

/// 从备份恢复：`paths` 为空表示恢复清单内全部文件；`overwrite` 为已确认覆盖的冲突路径。
///
/// 只要有未确认的冲突就整批不写入，`restored` 为空、`conflicts` 列出冲突；
/// 调用方按用户选择把要覆盖的放进 `overwrite`、要跳过的从 `paths` 中去掉后重试。
#[allow(clippy::too_many_arguments)]
pub async fn discard_backup_restore(
    backend: &Backend,
    path: &str,
    id: &str,
    paths: Option<&[String]>,
    overwrite: &[String],
    generation: u64,
    request_id: u64,
) -> Result<DiscardRestoreResult, AppError> {
    let root = repo_root(path)?;
    if !valid_id(id) {
        return Err(AppError::new(
            "discard_backup_missing",
            "找不到这次放弃的备份，未恢复任何内容。",
        ));
    }
    let git = require_git(backend).await?;
    let dir = backups_dir(&root).ok_or_else(|| {
        AppError::new(
            "discard_backup_missing",
            "找不到这次放弃的备份，未恢复任何内容。",
        )
    })?;
    let manifest = load_one(&dir, id)?;
    if manifest.expires_at <= now_millis() / 1000 {
        return Err(AppError::new(
            "discard_backup_expired",
            "这次放弃的备份已超过 7 天，不能再恢复。未写入。",
        ));
    }
    let mut skipped = Vec::new();
    let selected: Vec<ManifestFile> = match paths {
        Some(requested) if !requested.is_empty() => {
            let mut picked = Vec::new();
            for wanted in requested {
                match manifest.files.iter().find(|file| &file.path == wanted) {
                    Some(file) => {
                        if !picked.iter().any(|item: &ManifestFile| item.path == file.path) {
                            picked.push(file.clone());
                        }
                    }
                    None => {
                        if !skipped.contains(wanted) {
                            skipped.push(wanted.clone());
                        }
                    }
                }
            }
            picked
        }
        _ => {
            skipped.extend(manifest.skipped.iter().cloned());
            manifest.files.clone()
        }
    };
    for file in &selected {
        restore_relative(&file.path)?;
    }
    ensure_no_index_lock(&root)?;
    let _gate = backend
        .actions
        .enter(action_key("discard", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let outcome = restore_in_guard(&mut guard, &git.path, &root, &selected, overwrite).await;
    let generation = guard.finish();
    let (restored, conflicts) = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    Ok(DiscardRestoreResult {
        generation: snapshot.generation,
        id: manifest.id,
        restored,
        conflicts,
        skipped,
        snapshot,
    })
}

fn conflict_reason(file: &ManifestFile, current: &PathState) -> &'static str {
    let Some(after) = &file.after else {
        return "unknown";
    };
    if current.worktree != after.worktree {
        return match (&after.worktree, &current.worktree) {
            (None, Some(_)) => "exists",
            (Some(_), None) => "deleted",
            _ => "modified",
        };
    }
    "index_changed"
}

/// 返回（已恢复路径，冲突）。有冲突时什么都不写。
async fn restore_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    files: &[ManifestFile],
    overwrite: &[String],
) -> Result<(Vec<String>, Vec<DiscardRestoreConflict>), AppError> {
    let paths: Vec<String> = files.iter().map(|file| file.path.clone()).collect();
    let states = read_states(guard, git, root, &paths).await?;
    let mut restored = Vec::new();
    let mut pending: Vec<&ManifestFile> = Vec::new();
    let mut conflicts = Vec::new();
    for file in files {
        let current = states.get(&file.path).cloned().unwrap_or_default();
        if current == file.before() {
            restored.push(file.path.clone());
            continue;
        }
        let expected = file.after.as_ref() == Some(&current);
        if expected || overwrite.iter().any(|path| path == &file.path) {
            pending.push(file);
        } else {
            conflicts.push(DiscardRestoreConflict {
                path: file.path.clone(),
                reason: conflict_reason(file, &current).to_string(),
            });
        }
    }
    if !conflicts.is_empty() {
        return Ok((Vec::new(), conflicts));
    }
    if pending.is_empty() {
        return Ok((restored, conflicts));
    }
    // 写入前确认所需对象都还在（gc 宽限期之外可能已被回收），并读出全部内容：任何缺失都不写。
    let mut needed: Vec<String> = Vec::new();
    for file in &pending {
        if let Some(blob) = &file.worktree {
            needed.push(blob.oid.clone());
        }
        if let Some(entry) = &file.index {
            needed.push(entry.oid.clone());
        }
    }
    ensure_objects(guard, git, root, &needed).await?;
    let mut contents: HashMap<String, Vec<u8>> = HashMap::new();
    for file in &pending {
        if let Some(blob) = &file.worktree {
            if !contents.contains_key(&blob.oid) {
                let bytes = read_blob(guard, git, root, &blob.oid, blob.size).await?;
                contents.insert(blob.oid.clone(), bytes);
            }
        }
    }
    let partial = |detail: &str| {
        AppError::new(
            "discard_restore_failed",
            format!("恢复中途失败，部分文件可能已经恢复。请刷新后查看。{detail}"),
        )
    };
    let current_index: HashMap<String, Option<IndexEntry>> = pending
        .iter()
        .map(|file| {
            let entry = states.get(&file.path).and_then(|state| state.index.clone());
            (file.path.clone(), entry)
        })
        .collect();
    for file in &pending {
        let full = root.join(restore_relative(&file.path)?);
        ensure_inside(root, &full)?;
        guard.mark_written();
        match &file.worktree {
            Some(blob) => {
                let bytes = contents.get(&blob.oid).map(Vec::as_slice).unwrap_or_default();
                if fs::symlink_metadata(&full).is_ok_and(|meta| meta.is_dir()) {
                    return Err(partial(&format!("{} 现在是一个目录。", file.path)));
                }
                atomic_write(&full, bytes).map_err(|_| partial(&format!("无法写入 {}。", file.path)))?;
                apply_mode(&full, &blob.mode);
            }
            None => match fs::symlink_metadata(&full) {
                Ok(meta) if !meta.is_dir() => {
                    fs::remove_file(&full)
                        .map_err(|_| partial(&format!("无法删除 {}。", file.path)))?;
                }
                _ => {}
            },
        }
    }
    let mut adds: Vec<&ManifestFile> = Vec::new();
    let mut removes: Vec<String> = Vec::new();
    for file in &pending {
        let current = current_index.get(&file.path).cloned().flatten();
        match &file.index {
            Some(entry) if current.as_ref() != Some(entry) => adds.push(file),
            None if current.is_some() => removes.push(file.path.clone()),
            _ => {}
        }
    }
    for chunk in adds.chunks(PATH_CHUNK) {
        let mut args = git_prefix(root, false);
        args.extend([OsString::from("update-index"), OsString::from("--add")]);
        for file in chunk {
            let entry = file.index.as_ref().expect("filtered to entries");
            args.push(OsString::from("--cacheinfo"));
            args.push(OsString::from(format!("{},{},{}", entry.mode, entry.oid, file.path)));
        }
        let output = run(guard, git, args, None, true, None).await?;
        if output.exit_code != 0 {
            return Err(partial("无法恢复暂存区条目。"));
        }
    }
    for chunk in removes.chunks(PATH_CHUNK) {
        let mut args = git_prefix(root, false);
        args.extend([
            OsString::from("update-index"),
            OsString::from("--force-remove"),
            OsString::from("--"),
        ]);
        args.extend(chunk.iter().map(OsString::from));
        let output = run(guard, git, args, None, true, None).await?;
        if output.exit_code != 0 {
            return Err(partial("无法移除暂存区条目。"));
        }
    }
    restored.extend(pending.iter().map(|file| file.path.clone()));
    Ok((restored, conflicts))
}

// ---------------------------------------------------------------------------
// Git 读取
// ---------------------------------------------------------------------------

fn git_prefix(root: &Path, optional_locks: bool) -> Vec<OsString> {
    let mut args = vec![
        OsString::from("-c"),
        OsString::from("core.quotePath=false"),
        OsString::from("--literal-pathspecs"),
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
    ];
    if optional_locks {
        args.push(OsString::from("--no-optional-locks"));
    }
    args
}

async fn run(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    args: Vec<OsString>,
    stdin: Option<Vec<u8>>,
    writes: bool,
    output_limit: Option<usize>,
) -> Result<ProcessOutput, AppError> {
    guard
        .run(CommandSpec {
            program: git.to_path_buf(),
            args,
            stdin,
            truncate_stdout: false,
            output_limit,
            writes,
        })
        .await
}

fn git_error(output: &ProcessOutput, fallback: &str) -> AppError {
    crate::git::ops::git_failure("discard_backup_git", output, fallback)
}

/// `ls-files -s -z`：只取与所给路径完全一致的条目。冲突阶段条目以 `mode:stage` 记录，
/// 只用于比较（放弃本身拒绝冲突文件）。
async fn read_index_entries(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    paths: &[String],
) -> Result<HashMap<String, IndexEntry>, AppError> {
    let wanted: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let mut entries = HashMap::new();
    for chunk in paths.chunks(PATH_CHUNK) {
        let mut args = git_prefix(root, true);
        args.extend([
            OsString::from("ls-files"),
            OsString::from("-s"),
            OsString::from("-z"),
            OsString::from("--"),
        ]);
        args.extend(chunk.iter().map(OsString::from));
        let output = run(guard, git, args, None, false, None).await?;
        if output.exit_code != 0 {
            return Err(git_error(&output, "无法读取暂存区条目。"));
        }
        for (path, entry) in parse_ls_files(&output.stdout) {
            if wanted.contains(path.as_str()) {
                entries.insert(path, entry);
            }
        }
    }
    Ok(entries)
}

fn parse_ls_files(stdout: &[u8]) -> Vec<(String, IndexEntry)> {
    let mut entries = Vec::new();
    for record in stdout.split(|byte| *byte == 0) {
        if record.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let Some((meta, path)) = text.split_once('\t') else {
            continue;
        };
        let mut parts = meta.split(' ');
        let (Some(mode), Some(oid), Some(stage)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let mode = if stage == "0" {
            mode.to_string()
        } else {
            format!("{mode}:{stage}")
        };
        entries.push((
            path.to_string(),
            IndexEntry {
                mode,
                oid: oid.to_ascii_lowercase(),
            },
        ));
    }
    entries
}

/// Git 的 `--stdin-paths` 对以引号开头的行做 C 风格反引号处理：统一加引号，任何文件名都按原样传递。
fn quote_path(path: &str) -> String {
    let mut quoted = String::with_capacity(path.len() + 2);
    quoted.push('"');
    for character in path.chars() {
        match character {
            '"' => quoted.push_str("\\\""),
            '\\' => quoted.push_str("\\\\"),
            '\t' => quoted.push_str("\\t"),
            other => quoted.push(other),
        }
    }
    quoted.push('"');
    quoted
}

/// `hash-object [-w] --no-filters --stdin-paths`：按工作区原始字节计算（并可写入）对象。
async fn hash_paths(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    paths: &[String],
    write: bool,
) -> Result<Vec<String>, AppError> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let mut args = git_prefix(root, false);
    args.push(OsString::from("hash-object"));
    if write {
        args.push(OsString::from("-w"));
    }
    args.extend([OsString::from("--no-filters"), OsString::from("--stdin-paths")]);
    let mut stdin = String::new();
    for path in paths {
        stdin.push_str(&quote_path(path));
        stdin.push('\n');
    }
    // 对象写入不改变工作区与索引，不推高 generation。
    let output = run(guard, git, args, Some(stdin.into_bytes()), false, None).await?;
    if output.exit_code != 0 {
        return Err(git_error(&output, "无法计算文件内容标识。"));
    }
    let oids: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|line| line.trim().to_ascii_lowercase())
        .filter(|line| !line.is_empty())
        .collect();
    if oids.len() != paths.len() || !oids.iter().all(|oid| is_oid(oid)) {
        return Err(AppError::new(
            "discard_backup_git",
            "文件内容标识数量与路径不一致。",
        ));
    }
    Ok(oids)
}

/// 读取多条路径的当前状态（工作区内容哈希 + 索引条目）。
async fn read_states(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    paths: &[String],
) -> Result<HashMap<String, PathState>, AppError> {
    let mut index = read_index_entries(guard, git, root, paths).await?;
    let mut states: HashMap<String, PathState> = HashMap::new();
    let mut regular = Vec::new();
    for path in paths {
        let worktree = match safe_relative(path).map(|relative| fs::symlink_metadata(root.join(relative))) {
            Ok(Ok(meta)) if meta.file_type().is_file() => {
                regular.push(path.clone());
                None
            }
            Ok(Ok(_)) => Some(NON_FILE.to_string()),
            _ => None,
        };
        states.insert(
            path.clone(),
            PathState {
                worktree,
                index: index.remove(path),
            },
        );
    }
    let oids = hash_paths(guard, git, root, &regular, false).await?;
    for (path, oid) in regular.into_iter().zip(oids) {
        if let Some(state) = states.get_mut(&path) {
            state.worktree = Some(oid);
        }
    }
    Ok(states)
}

async fn ensure_objects(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    oids: &[String],
) -> Result<(), AppError> {
    if oids.is_empty() {
        return Ok(());
    }
    let mut args = git_prefix(root, true);
    args.extend([OsString::from("cat-file"), OsString::from("--batch-check")]);
    let stdin = oids.join("\n") + "\n";
    let output = run(guard, git, args, Some(stdin.into_bytes()), false, None).await?;
    if output.exit_code != 0 {
        return Err(git_error(&output, "无法核对备份内容。未写入。"));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    if text.lines().count() != oids.len() || text.lines().any(|line| line.ends_with(" missing")) {
        return Err(AppError::new(
            "discard_backup_unavailable",
            "备份内容已被 Git 回收或不完整，不能恢复。未写入。",
        ));
    }
    Ok(())
}

async fn read_blob(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    oid: &str,
    size: u64,
) -> Result<Vec<u8>, AppError> {
    let mut args = git_prefix(root, true);
    args.extend([
        OsString::from("cat-file"),
        OsString::from("blob"),
        OsString::from(oid),
    ]);
    let limit = usize::try_from(size.min(MAX_BACKUP_BYTES)).unwrap_or(usize::MAX).saturating_add(1024);
    let output = run(guard, git, args, None, false, Some(limit)).await?;
    if output.exit_code != 0 {
        return Err(AppError::new(
            "discard_backup_unavailable",
            "备份内容已被 Git 回收或不完整，不能恢复。未写入。",
        ));
    }
    Ok(output.stdout)
}

// ---------------------------------------------------------------------------
// 文件系统
// ---------------------------------------------------------------------------

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn backups_dir(root: &Path) -> Option<PathBuf> {
    crate::git::heads::resolve_git_dir(root).map(|dir| dir.join("twiglane").join("discards"))
}

fn is_oid(text: &str) -> bool {
    (text.len() == 40 || text.len() == 64) && text.chars().all(|character| character.is_ascii_hexdigit())
}

/// 清单 ID：`<毫秒时间戳>-<序号>`，只含数字与一个连字符，不会被当成路径。
fn valid_id(id: &str) -> bool {
    parse_id(id).is_some()
}

fn parse_id(id: &str) -> Option<(i64, u64)> {
    let (ms, seq) = id.split_once('-')?;
    if ms.is_empty() || ms.len() > 19 || seq.is_empty() || seq.len() > 19 {
        return None;
    }
    if !ms.bytes().all(|byte| byte.is_ascii_digit()) || !seq.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some((ms.parse().ok()?, seq.parse().ok()?))
}

fn next_id(dir: &Path, now_ms: i64) -> String {
    loop {
        let id = format!("{now_ms}-{}", ID_SEQ.fetch_add(1, Ordering::Relaxed));
        if !dir.join(format!("{id}.json")).exists() {
            return id;
        }
    }
}

fn write_manifest(file: &Path, manifest: &Manifest) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(manifest)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    atomic_write(file, &bytes)
}

fn read_manifest(file: &Path) -> Option<Manifest> {
    let bytes = fs::read(file).ok()?;
    let manifest: Manifest = serde_json::from_slice(&bytes).ok()?;
    (manifest.version == MANIFEST_VERSION && valid_id(&manifest.id)).then_some(manifest)
}

fn manifest_ids(dir: &Path) -> Vec<(i64, u64, String)> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut ids: Vec<(i64, u64, String)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let id = name.strip_suffix(".json")?.to_string();
            let (ms, seq) = parse_id(&id)?;
            Some((ms, seq, id))
        })
        .collect();
    ids.sort_by_key(|(ms, seq, _)| std::cmp::Reverse((*ms, *seq)));
    ids
}

fn expired(created_ms: i64, now_ms: i64) -> bool {
    now_ms.saturating_sub(created_ms) >= BACKUP_TTL_SECS * 1000
}

/// 新的在前、不含过期、最多 50 条。
fn load_all(dir: &Path, now_ms: i64) -> Vec<Manifest> {
    manifest_ids(dir)
        .into_iter()
        .filter(|(ms, _, _)| !expired(*ms, now_ms))
        .take(MAX_BACKUPS)
        .filter_map(|(_, _, id)| {
            read_manifest(&dir.join(format!("{id}.json"))).filter(|manifest| manifest.id == id)
        })
        .filter(|manifest| manifest.expires_at > now_ms / 1000)
        .collect()
}

fn load_one(dir: &Path, id: &str) -> Result<Manifest, AppError> {
    read_manifest(&dir.join(format!("{id}.json")))
        .filter(|manifest| manifest.id == id)
        .ok_or_else(|| {
            AppError::new(
                "discard_backup_missing",
                "找不到这次放弃的备份，可能已过期或被清理。未恢复任何内容。",
            )
        })
}

/// 删除过期清单，并只保留最近 50 条（`keep` 为刚写入的清单，总在保留之列）。
fn prune(dir: &Path, now_ms: i64, keep: Option<&str>) {
    for (position, (ms, _, id)) in manifest_ids(dir).into_iter().enumerate() {
        if keep == Some(id.as_str()) {
            continue;
        }
        if expired(ms, now_ms) || position >= MAX_BACKUPS {
            let _ = fs::remove_file(dir.join(format!("{id}.json")));
        }
    }
}

/// 清单里的路径重新校验：必须是仓库内相对路径，且不能落进 `.git`。
fn restore_relative(path: &str) -> Result<PathBuf, AppError> {
    let relative = safe_relative(path)?;
    let into_git_dir = relative.components().any(|component| match component {
        Component::Normal(part) => part.to_string_lossy().eq_ignore_ascii_case(".git"),
        _ => false,
    });
    if into_git_dir {
        return Err(AppError::new(
            "invalid_path",
            "备份清单里的路径无效，未恢复任何内容。",
        ));
    }
    Ok(relative)
}

/// 写入或删除前确认目标的每一级已存在父目录都是真实目录（不是指向仓库外的链接）。
fn ensure_inside(root: &Path, full: &Path) -> Result<(), AppError> {
    let escape = || {
        AppError::new(
            "invalid_path",
            "恢复路径经过符号链接或超出仓库边界，未继续恢复。",
        )
    };
    let relative = full.strip_prefix(root).map_err(|_| escape())?;
    let mut current = root.to_path_buf();
    let components: Vec<Component<'_>> = relative.components().collect();
    for component in components.iter().take(components.len().saturating_sub(1)) {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => return Err(escape()),
            Ok(_) => {}
            Err(_) => break,
        }
    }
    Ok(())
}

#[cfg(unix)]
fn worktree_mode(full: &Path, _index: Option<&IndexEntry>) -> String {
    use std::os::unix::fs::PermissionsExt;
    match fs::metadata(full) {
        Ok(meta) if meta.permissions().mode() & 0o111 != 0 => "100755".to_string(),
        _ => "100644".to_string(),
    }
}

#[cfg(not(unix))]
fn worktree_mode(_full: &Path, index: Option<&IndexEntry>) -> String {
    match index {
        Some(entry) if entry.mode == "100755" => "100755".to_string(),
        _ => "100644".to_string(),
    }
}

#[cfg(unix)]
fn apply_mode(full: &Path, mode: &str) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = fs::metadata(full) {
        let current = meta.permissions().mode();
        let next = if mode == "100755" {
            current | ((current & 0o444) >> 2)
        } else {
            current & !0o111
        };
        if next != current {
            let _ = fs::set_permissions(full, fs::Permissions::from_mode(next));
        }
    }
}

#[cfg(not(unix))]
fn apply_mode(_full: &Path, _mode: &str) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::resolve::discard_changes;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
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
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .output()
            .unwrap();
        assert!(output.status.success(), "{args:?}");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    async fn open(backend: &Backend, repo: &Path) -> (String, u64) {
        let opened = crate::git::ops::add_repository(
            backend,
            &repo_key(&crate::git::ops::canonical_existing(repo).unwrap()),
            1,
        )
        .await
        .unwrap();
        (opened.summary.path, opened.generation)
    }

    fn generation(backend: &Backend, path: &str) -> u64 {
        backend.scheduler.current_generation(path)
    }

    fn base_repo(fixture: &crate::test_support::GitFixture) -> PathBuf {
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "one\n").unwrap();
        fs::write(repo.join("keep.txt"), "keep\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "keep.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        crate::git::ops::canonical_existing(&repo).unwrap()
    }

    /// 放弃文件、重命名、块与行只动目标，并能从备份恢复；冲突只覆盖确认的路径。
    #[test]
    fn discard_touches_only_its_target_and_can_be_restored() {
        crate::test_support::steps![
            async file_discard_backs_up_worktree_index_and_untracked_then_restores,
            async restore_reports_conflicts_and_overwrites_only_confirmed_paths,
            async renamed_discard_restores_index_removal_of_original,
            async hunk_discard_is_backed_up_and_restorable,
            async crate::git::changes::tests::discard_hunks_removes_only_target_hunk_and_advances_generation,
            async crate::git::changes::tests::discard_lines_removes_only_selected_lines_inside_hunk,
            async crate::git::resolve::tests::discard_cancel_writes_nothing_and_confirm_keeps_the_other_file,
            async crate::git::resolve::tests::discard_rename_restores_the_original_path_and_leaves_the_other_file,
            quote_path_escapes_quotes_and_backslashes,
            ls_files_parsing_keeps_stage_and_paths_with_spaces,
        ];
    }

    async fn file_discard_backs_up_worktree_index_and_untracked_then_restores() {
        let fixture = crate::test_support::git_fixture("discard-backup-files");
        let backend = fixture.backend();
        let repo = base_repo(&fixture);
        fs::write(repo.join("a.txt"), "staged\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        fs::write(repo.join("a.txt"), "worktree\n").unwrap();
        fs::write(repo.join("new file.txt"), "new\n").unwrap();
        let (path, start) = open(&backend, &repo).await;
        let paths = vec!["a.txt".to_string(), "new file.txt".to_string()];

        let preview = discard_changes(&backend, &path, &paths, false, start, 2).await.unwrap();
        assert!(preview.backup_id.is_none());
        assert!(preview.backup_skipped.is_empty());

        let discarded = discard_changes(&backend, &path, &paths, true, preview.generation, 3)
            .await
            .unwrap();
        let id = discarded.backup_id.clone().expect("backup id");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "one\n");
        assert!(!repo.join("new file.txt").exists());

        let list = discard_backups_list(&backend, &path, discarded.generation, 4).await.unwrap();
        assert_eq!(list.backups.len(), 1);
        let backup = &list.backups[0];
        assert_eq!(backup.id, id);
        assert_eq!(backup.expires_at - backup.created_at, BACKUP_TTL_SECS);
        let a = backup.files.iter().find(|file| file.path == "a.txt").unwrap();
        assert!(a.has_worktree && a.has_index && !a.untracked);
        let new = backup.files.iter().find(|file| file.path == "new file.txt").unwrap();
        assert!(new.untracked && new.has_worktree && !new.has_index);
        let manifest = repo.join(".git/twiglane/discards").join(format!("{id}.json"));
        assert!(manifest.is_file());

        let restored = discard_backup_restore(
            &backend,
            &path,
            &id,
            None,
            &[],
            generation(&backend, &path),
            5,
        )
        .await
        .unwrap();
        assert!(restored.conflicts.is_empty());
        assert_eq!(restored.restored.len(), 2);
        assert!(restored.generation > discarded.generation);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "worktree\n");
        assert_eq!(git_text(&repo, &["show", ":a.txt"]), "staged\n");
        assert_eq!(fs::read_to_string(repo.join("new file.txt")).unwrap(), "new\n");
        assert_eq!(git_text(&repo, &["ls-files", "--", "new file.txt"]), "");
        assert_eq!(fs::read_to_string(repo.join("keep.txt")).unwrap(), "keep\n");

        // 再次恢复是幂等的：当前已是放弃前的状态，不报冲突。
        let again = discard_backup_restore(
            &backend,
            &path,
            &id,
            None,
            &[],
            generation(&backend, &path),
            6,
        )
        .await
        .unwrap();
        assert!(again.conflicts.is_empty());
        assert_eq!(again.restored.len(), 2);
    }

    async fn restore_reports_conflicts_and_overwrites_only_confirmed_paths() {
        let fixture = crate::test_support::git_fixture("discard-backup-conflict");
        let backend = fixture.backend();
        let repo = base_repo(&fixture);
        fs::write(repo.join("a.txt"), "mine\n").unwrap();
        fs::write(repo.join("extra.txt"), "extra\n").unwrap();
        let (path, start) = open(&backend, &repo).await;
        let paths = vec!["a.txt".to_string(), "extra.txt".to_string()];
        let discarded = discard_changes(&backend, &path, &paths, true, start, 2).await.unwrap();
        let id = discarded.backup_id.clone().unwrap();

        // 放弃后又改了 a.txt，并在 extra.txt 位置放了新文件。
        fs::write(repo.join("a.txt"), "later\n").unwrap();
        fs::write(repo.join("extra.txt"), "other\n").unwrap();
        let rejected = discard_backup_restore(
            &backend,
            &path,
            &id,
            None,
            &[],
            generation(&backend, &path),
            3,
        )
        .await
        .unwrap();
        assert!(rejected.restored.is_empty());
        let mut reasons: Vec<(String, String)> = rejected
            .conflicts
            .iter()
            .map(|conflict| (conflict.path.clone(), conflict.reason.clone()))
            .collect();
        reasons.sort();
        assert_eq!(
            reasons,
            vec![
                ("a.txt".to_string(), "modified".to_string()),
                ("extra.txt".to_string(), "exists".to_string()),
            ]
        );
        // 有冲突时整批不写入。
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "later\n");
        assert_eq!(fs::read_to_string(repo.join("extra.txt")).unwrap(), "other\n");

        // 只恢复 a.txt（跳过 extra.txt），确认覆盖。
        let only_a = vec!["a.txt".to_string()];
        let restored = discard_backup_restore(
            &backend,
            &path,
            &id,
            Some(&only_a),
            &only_a,
            generation(&backend, &path),
            4,
        )
        .await
        .unwrap();
        assert!(restored.conflicts.is_empty());
        assert_eq!(restored.restored, only_a);
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "mine\n");
        assert_eq!(fs::read_to_string(repo.join("extra.txt")).unwrap(), "other\n");

        // 未知路径列入 skipped，不当成错误。
        let unknown = vec!["nope.txt".to_string()];
        let skipped = discard_backup_restore(
            &backend,
            &path,
            &id,
            Some(&unknown),
            &[],
            generation(&backend, &path),
            5,
        )
        .await
        .unwrap();
        assert_eq!(skipped.skipped, unknown);
        assert!(skipped.restored.is_empty());
    }

    async fn renamed_discard_restores_index_removal_of_original() {
        let fixture = crate::test_support::git_fixture("discard-backup-rename");
        let backend = fixture.backend();
        let repo = base_repo(&fixture);
        git(&repo, &["mv", "a.txt", "b.txt"]);
        let (path, start) = open(&backend, &repo).await;
        let discarded = discard_changes(&backend, &path, &["b.txt".to_string()], true, start, 2)
            .await
            .unwrap();
        assert!(repo.join("a.txt").exists());
        assert!(!repo.join("b.txt").exists());
        let id = discarded.backup_id.unwrap();
        let restored = discard_backup_restore(
            &backend,
            &path,
            &id,
            None,
            &[],
            generation(&backend, &path),
            3,
        )
        .await
        .unwrap();
        assert!(restored.conflicts.is_empty(), "{:?}", restored.conflicts);
        assert!(!repo.join("a.txt").exists());
        assert_eq!(fs::read_to_string(repo.join("b.txt")).unwrap(), "one\n");
        let index = git_text(&repo, &["ls-files"]);
        assert!(index.contains("b.txt"));
        assert!(!index.contains("a.txt"));
    }

    async fn hunk_discard_is_backed_up_and_restorable() {
        let fixture = crate::test_support::git_fixture("discard-backup-hunk");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let mut lines: Vec<String> = (1..=25).map(|i| format!("line-{i}")).collect();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        git(&repo, &["add", "demo.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        lines[1] = "line-2-changed".into();
        lines[21] = "line-22-changed".into();
        let modified = lines.join("\n") + "\n";
        fs::write(repo.join("demo.txt"), &modified).unwrap();
        let (path, start) = open(&backend, &repo).await;
        let diff = crate::git::changes::load_diff(&backend, &path, "demo.txt", None, false, start, 2, 0, 0)
            .await
            .unwrap();
        let receipt = crate::git::changes::discard_hunks(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[0],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap();
        assert_ne!(fs::read_to_string(repo.join("demo.txt")).unwrap(), modified);
        let list = discard_backups_list(&backend, &path, 0, 4).await.unwrap();
        assert_eq!(list.backups.len(), 1);
        let id = receipt.backup_id.expect("the receipt identifies this discard");
        assert_eq!(list.backups[0].id, id);
        assert!(receipt.backup_skipped.is_empty());
        assert_eq!(list.backups[0].files[0].path, "demo.txt");
        let restored = discard_backup_restore(
            &backend,
            &path,
            &id,
            None,
            &[],
            generation(&backend, &path),
            5,
        )
        .await
        .unwrap();
        assert!(restored.conflicts.is_empty());
        assert_eq!(fs::read_to_string(repo.join("demo.txt")).unwrap(), modified);
    }

    /// 备份写不下去就不放弃；过期、越界编号与 .git 路径被拒绝；超预算文件如实列出。
    #[test]
    fn discard_stops_when_a_safe_backup_is_impossible() {
        crate::test_support::steps![
            async discard_stops_before_mutation_if_manifest_cannot_be_saved,
            async failed_discard_leaves_no_backup_and_expired_backups_are_hidden,
            ids_are_numeric_and_reject_traversal,
            restore_paths_cannot_target_the_git_directory,
            prune_drops_expired_and_keeps_the_newest_fifty,
            select_targets_skips_over_budget_and_non_files,
        ];
    }

    async fn discard_stops_before_mutation_if_manifest_cannot_be_saved() {
        let fixture = crate::test_support::git_fixture("discard-backup-blocked");
        let backend = fixture.backend();
        let repo = base_repo(&fixture);
        fs::write(repo.join("a.txt"), "still here\n").unwrap();
        let (path, start) = open(&backend, &repo).await;
        let dir = backups_dir(&repo).unwrap();
        fs::create_dir_all(dir.parent().unwrap()).unwrap();
        fs::write(dir, "cannot be a directory").unwrap();
        let error = discard_changes(&backend, &path, &["a.txt".to_string()], true, start, 2)
            .await
            .unwrap_err();
        assert_eq!(error.code, "discard_backup_failed");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "still here\n");
    }

    async fn failed_discard_leaves_no_backup_and_expired_backups_are_hidden() {
        let fixture = crate::test_support::git_fixture("discard-backup-expire");
        let backend = fixture.backend();
        let repo = base_repo(&fixture);
        fs::write(repo.join("a.txt"), "mine\n").unwrap();
        let (path, start) = open(&backend, &repo).await;
        let discarded = discard_changes(&backend, &path, &["a.txt".to_string()], true, start, 2)
            .await
            .unwrap();
        let id = discarded.backup_id.unwrap();
        let dir = repo.join(".git/twiglane/discards");
        let file = dir.join(format!("{id}.json"));
        let mut manifest = read_manifest(&file).unwrap();
        manifest.created_at -= BACKUP_TTL_SECS + 10;
        manifest.expires_at -= BACKUP_TTL_SECS + 10;
        write_manifest(&file, &manifest).unwrap();
        let list = discard_backups_list(&backend, &path, 0, 3).await.unwrap();
        assert!(list.backups.is_empty());
        let error = discard_backup_restore(
            &backend,
            &path,
            &id,
            None,
            &[],
            generation(&backend, &path),
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "discard_backup_expired");
        let missing = discard_backup_restore(
            &backend,
            &path,
            "../../config",
            None,
            &[],
            generation(&backend, &path),
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(missing.code, "discard_backup_missing");

        // 放弃本身没有改写任何路径时不留下备份清单。
        fs::remove_file(&file).unwrap();
        fs::write(repo.join("a.txt"), "again\n").unwrap();
        let current = generation(&backend, &path);
        let mut guard = write_lock(&backend, &repo, current, 6).await.unwrap();
        let git_path = require_git(&backend).await.unwrap().path;
        let pending = begin_in_guard(&mut guard, &git_path, &repo, &[BackupTarget::new("a.txt", false)])
            .await
            .unwrap();
        assert_eq!(manifest_ids(&dir).len(), 1);
        assert!(finish_in_guard(&mut guard, &git_path, &repo, pending).await.is_none());
        guard.finish();
        assert!(manifest_ids(&dir).is_empty());
    }

    fn ids_are_numeric_and_reject_traversal() {
        assert!(valid_id("1734000000000-3"));
        assert!(!valid_id("../etc"));
        assert!(!valid_id("1734000000000-3/.."));
        assert!(!valid_id("abc-1"));
        assert!(!valid_id("-1"));
        assert!(!valid_id("12"));
    }

    fn restore_paths_cannot_target_the_git_directory() {
        assert!(restore_relative(".git/config").is_err());
        assert!(restore_relative("sub/.GIT/hooks/pre-commit").is_err());
        assert!(restore_relative("../outside").is_err());
        assert!(restore_relative("src/main.rs").is_ok());
    }

    fn prune_drops_expired_and_keeps_the_newest_fifty() {
        let temp = crate::test_support::TempDir::new("discard-prune");
        let dir = temp.path().join("discards");
        fs::create_dir_all(&dir).unwrap();
        let now = 2_000_000_000_000i64;
        let old = now - BACKUP_TTL_SECS * 1000 - 1;
        fs::write(dir.join(format!("{old}-1.json")), b"{}").unwrap();
        for seq in 0..55u64 {
            fs::write(dir.join(format!("{}-{seq}.json", now - 1000 + seq as i64)), b"{}").unwrap();
        }
        fs::write(dir.join("notes.txt"), b"keep").unwrap();
        prune(&dir, now, None);
        let left = manifest_ids(&dir);
        assert_eq!(left.len(), MAX_BACKUPS);
        assert!(!dir.join(format!("{old}-1.json")).exists());
        // 最新的保留，最旧的 5 条被淘汰。
        assert!(dir.join(format!("{}-54.json", now - 1000 + 54)).exists());
        assert!(!dir.join(format!("{}-0.json", now - 1000)).exists());
        assert!(dir.join("notes.txt").exists());
    }

    fn select_targets_skips_over_budget_and_non_files() {
        let temp = crate::test_support::TempDir::new("discard-select");
        let root = temp.path();
        fs::write(root.join("small.txt"), b"abc").unwrap();
        fs::write(root.join("big.bin"), vec![0u8; 8]).unwrap();
        fs::write(root.join("tail.txt"), b"xy").unwrap();
        fs::create_dir_all(root.join("dir")).unwrap();
        let targets = vec![
            BackupTarget::new("small.txt", false),
            BackupTarget::new("missing.txt", false),
            BackupTarget::new("big.bin", false),
            BackupTarget::new("dir", true),
            BackupTarget::new("tail.txt", true),
            BackupTarget::new("small.txt", false),
        ];
        // 预算 6 字节：small(3) 放得下，big(8) 超限跳过，tail(2) 仍可放下。
        let (selected, skipped) = select_targets(root, &targets, 6);
        let names: Vec<&str> = selected.iter().map(|(target, _)| target.path.as_str()).collect();
        assert_eq!(names, vec!["small.txt", "missing.txt", "tail.txt"]);
        assert_eq!(selected[0].1, Some(3));
        assert_eq!(selected[1].1, None);
        assert_eq!(skipped, vec!["big.bin".to_string(), "dir".to_string()]);
        assert_eq!(preview_skipped(root, &targets[..2]), Vec::<String>::new());
    }

    pub(crate) fn quote_path_escapes_quotes_and_backslashes() {
        assert_eq!(quote_path("a b.txt"), "\"a b.txt\"");
        assert_eq!(quote_path("\"q\".txt"), "\"\\\"q\\\".txt\"");
        assert_eq!(quote_path("a\\b"), "\"a\\\\b\"");
    }

    pub(crate) fn ls_files_parsing_keeps_stage_and_paths_with_spaces() {
        let raw = [
            &b"100644 0123456789012345678901234567890123456789 0\tmy file.txt"[..],
            &b"\0"[..],
            &b"100755 abcdefabcdefabcdefabcdefabcdefabcdefabcd 2\tx.sh"[..],
            &b"\0"[..],
        ]
        .concat();
        let entries = parse_ls_files(&raw);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].0, "my file.txt");
        assert_eq!(entries[0].1.mode, "100644");
        assert_eq!(entries[1].1.mode, "100755:2");
    }
}
