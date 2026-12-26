//! 仓库切换列表的数据源：
//! - 直接读各仓库的 HEAD 文件得到当前检出的分支（不启动 Git，出错就返回空）；
//! - 从最近仓库出发解析主仓库，用 `git worktree list --porcelain` 枚举实际附属工作区，
//!   再逐项读取未提交、冲突与本地 upstream 的 ahead/behind，供 worktree 总览使用（ADR-4）。
//!
//! 全部只读、限量、绝不自动 fetch：单项失败只把该项标为未知，其他项照常返回。

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::git::command::{status_command, worktree_list_command};
use crate::git::gate::remote_check_is_stale;
use crate::git::ops::{
    canonical_existing, repo_key, require_git, run_git, validate_input_path, Backend,
};
use crate::git::parse::{parse_status_summary, StatusSummary};
use crate::git::schedule::{internal_request_id, JobKind};
use crate::redact::redact_error_text;

/// 一次最多读这么多仓库；最近列表再长，用户也只看得见前面一屏。
const MAX_HEADS: usize = 600;
/// 一次总览最多启动这么多次 `git status`：超出上限的工作区标为未知，而不是悄悄省略。
const MAX_OVERVIEW_STATUS: usize = 200;
/// 一次总览最多枚举这么多个主仓库的工作区（同一 common dir 只算一次）：超出同样标未知。
const MAX_OVERVIEW_ENUMERATE: usize = 64;
/// HEAD 与 .git 文件都很小；超过这个大小说明不是我们认识的格式。
const MAX_HEAD_BYTES: u64 = 4096;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoHead {
    pub path: String,
    /// 当前检出的分支短名；游离 HEAD 或读取失败时为空。
    pub branch: Option<String>,
    /// 游离 HEAD 时的短提交标识。
    pub detached: Option<String>,
    /// 目录已不存在或不再是 Git 仓库。
    pub missing: bool,
    /// 是 `git worktree add` 建出来的附属工作区（不是主工作区，也不是子模块）。
    pub worktree: bool,
    /// 附属工作区所属主仓库的工作目录；主仓库是裸仓库时为仓库目录本身。
    pub main_path: Option<String>,
}

pub fn repo_heads(paths: &[String]) -> Vec<RepoHead> {
    paths.iter().take(MAX_HEADS).map(|path| read_head(path)).collect()
}

fn read_head(path: &str) -> RepoHead {
    let mut head = RepoHead {
        path: path.to_string(),
        branch: None,
        detached: None,
        missing: false,
        worktree: false,
        main_path: None,
    };
    let Ok(root) = validate_input_path(path) else {
        head.missing = true;
        return head;
    };
    let Some(git_dir) = git_dir(&root) else {
        head.missing = true;
        return head;
    };
    if let Some(main) = linked_main(&root, &git_dir) {
        head.worktree = true;
        head.main_path = Some(main.to_string_lossy().into_owned());
    }
    let Some(text) = read_small(&git_dir.join("HEAD")) else {
        return head;
    };
    let text = text.trim();
    if let Some(reference) = text.strip_prefix("ref:") {
        let reference = reference.trim();
        head.branch = Some(reference.strip_prefix("refs/heads/").unwrap_or(reference).to_string());
    } else if text.len() >= 7 && text.chars().all(|character| character.is_ascii_hexdigit()) {
        head.detached = Some(text[..7].to_ascii_lowercase());
    }
    head
}

/// `.git` 是目录时就是它；是文件（工作区、子模块）时按 `gitdir:` 指向的位置。
fn git_dir(root: &Path) -> Option<PathBuf> {
    let dot = root.join(".git");
    let meta = fs::metadata(&dot).ok()?;
    if meta.is_dir() {
        return Some(dot);
    }
    let text = read_small(&dot)?;
    let target = text.lines().find_map(|line| line.trim().strip_prefix("gitdir:"))?.trim();
    if target.is_empty() {
        return None;
    }
    let target = PathBuf::from(target);
    let resolved = if target.is_absolute() { target } else { root.join(target) };
    resolved.is_dir().then_some(resolved)
}

/// 附属工作区的管理目录里有 `commondir`，指向主仓库的 `.git`；子模块没有这个文件。
/// 返回主仓库的工作目录（`.git` 的上一级），主仓库是裸仓库时返回仓库目录本身。
pub(crate) fn linked_main(root: &Path, git_dir: &Path) -> Option<PathBuf> {
    if fs::metadata(root.join(".git")).ok()?.is_dir() {
        return None;
    }
    let text = read_small(&git_dir.join("commondir"))?;
    let target = PathBuf::from(text.trim());
    if target.as_os_str().is_empty() {
        return None;
    }
    let common = if target.is_absolute() { target } else { git_dir.join(target) };
    let common = dunce::canonicalize(&common).ok()?;
    if common.file_name().is_some_and(|name| name == ".git") {
        common.parent().map(Path::to_path_buf)
    } else {
        Some(common)
    }
}

/// 仓库根目录对应的 Git 目录；公开给删除工作区时判定目标类型。
pub(crate) fn resolve_git_dir(root: &Path) -> Option<PathBuf> {
    git_dir(root)
}

/// 一项工作区的真实状态。每项自带 `checkedAtMs` 与状态来源，
/// 失败、缺失与未核各用不同字段表达，绝不把旧数字说成新鲜结果。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeItem {
    /// 规范化后的工作区路径；目录缺失时是最近列表里记下的原路径。
    pub path: String,
    /// 所属主仓库的工作区路径；无法归属时为空。
    pub main_path: Option<String>,
    pub branch: Option<String>,
    pub detached: Option<String>,
    /// 目录已不存在或不再是 Git 仓库。
    pub missing: bool,
    /// 是 `git worktree add` 建出来的附属工作区。
    pub linked: bool,
    /// `git worktree lock` 锁定；删除保护不受影响。
    pub locked: bool,
    /// `git worktree lock --reason` 附带的锁定原因。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_reason: Option<String>,
    /// Git 标记为可清理（`prunable`）的失效工作区记录。
    #[serde(default)]
    pub prunable: bool,
    /// Git 给出的可清理原因文本。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prunable_reason: Option<String>,
    /// 这一项来自最近仓库列表（枚举出来的附属工作区可能不在其中）。
    pub recent: bool,
    /// 未提交状态是否读到；读不到时为空，界面显示未知而不是「干净」。
    pub dirty: Option<bool>,
    pub changed: Option<u32>,
    pub staged: Option<u32>,
    pub unstaged: Option<u32>,
    pub untracked: Option<u32>,
    pub conflicted: Option<u32>,
    /// 本地 upstream 与其计数：未 fetch 时只代表本地已记录的远端分支。
    pub upstream: Option<String>,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    /// 只在用户本会话确实核对过远程且仍在新鲜窗口内时为真；总览自身不 fetch。
    pub live_remote_checked: bool,
    pub remote_checked_at_ms: Option<u64>,
    pub remote_check_stale: bool,
    /// ready（读到）/ missing（目录不在）/ unknown（读失败或超限）。
    pub status: String,
    /// 该项的失败或限制说明；空字符串表示没有。
    pub note: String,
    /// 读到状态的时间；失败、超限、缺失这类没有读到的项为空，界面不得拿它冒充当前状态。
    pub checked_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeOverview {
    pub items: Vec<WorktreeItem>,
    pub checked_at_ms: u64,
}

/// `git worktree list --porcelain` 的一条记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeEntry {
    pub path: PathBuf,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub bare: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    pub prunable_reason: Option<String>,
}

/// 解析工作区列表：空行分隔记录，路径原样给出（porcelain 不做引号转义）。
pub fn parse_worktree_list(text: &str) -> Vec<WorktreeEntry> {
    let mut entries: Vec<WorktreeEntry> = Vec::new();
    let mut current: Option<WorktreeEntry> = None;
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            if let Some(entry) = current.take() {
                entries.push(entry);
            }
            continue;
        }
        let (key, value) = match line.split_once(' ') {
            Some((key, value)) => (key, value),
            None => (line, ""),
        };
        match key {
            "worktree" => {
                if !value.is_empty() {
                    if let Some(entry) = current.take() {
                        entries.push(entry);
                    }
                    current = Some(WorktreeEntry {
                        path: PathBuf::from(value),
                        head: None,
                        branch: None,
                        bare: false,
                        locked: false,
                        lock_reason: None,
                        prunable: false,
                        prunable_reason: None,
                    });
                }
            }
            "HEAD" => {
                if let Some(entry) = current.as_mut() {
                    entry.head = Some(value.to_string());
                }
            }
            "branch" => {
                if let Some(entry) = current.as_mut() {
                    entry.branch =
                        Some(value.strip_prefix("refs/heads/").unwrap_or(value).to_string());
                }
            }
            "bare" => {
                if let Some(entry) = current.as_mut() {
                    entry.bare = true;
                }
            }
            "locked" => {
                if let Some(entry) = current.as_mut() {
                    entry.locked = true;
                    let reason = value.trim();
                    if !reason.is_empty() {
                        entry.lock_reason = Some(reason.to_string());
                    }
                }
            }
            "prunable" => {
                if let Some(entry) = current.as_mut() {
                    entry.prunable = true;
                    let reason = value.trim();
                    if !reason.is_empty() {
                        entry.prunable_reason = Some(reason.to_string());
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(entry) = current.take() {
        entries.push(entry);
    }
    entries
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

/// 用于去重与归属比对的路径身份：Windows 上大小写与分隔符都不参与判定。
fn path_key(path: &Path) -> String {
    #[cfg(windows)]
    {
        path.to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase()
    }
    #[cfg(not(windows))]
    {
        let key = repo_key(path);
        if key.len() > 1 {
            key.trim_end_matches('/').to_string()
        } else {
            key
        }
    }
}

fn short_oid(oid: &str) -> Option<String> {
    let oid = oid.trim();
    let short: String = oid.chars().take(7).collect();
    (short.len() == 7).then(|| short.to_ascii_lowercase())
}

/// 一项还没读到状态的条目：字段未知、读取时间为空，绝不用调用时刻伪装成读过。
fn blank_item(path: String, main_path: Option<String>) -> WorktreeItem {
    WorktreeItem {
        path,
        main_path,
        branch: None,
        detached: None,
        missing: false,
        linked: false,
        locked: false,
        lock_reason: None,
        prunable: false,
        prunable_reason: None,
        recent: false,
        dirty: None,
        changed: None,
        staged: None,
        unstaged: None,
        untracked: None,
        conflicted: None,
        upstream: None,
        ahead: None,
        behind: None,
        live_remote_checked: false,
        remote_checked_at_ms: None,
        remote_check_stale: false,
        status: "unknown".to_string(),
        note: String::new(),
        checked_at_ms: None,
    }
}

fn note_from(error: &crate::error::AppError) -> String {
    redact_error_text(error.message.trim())
}

/// 后台标签轻量状态轮询：仅探测传入的精确仓库/工作区路径，跳过 `git worktree list --porcelain` 枚举。
///
/// 只读、限量（并发 2）、绝不自动 fetch；单项失败只把该项标为未知并保留脱敏说明，其他项照常返回。
pub async fn tab_status_poll(
    backend: &Backend,
    paths: &[String],
    request_id: u64,
) -> Result<WorktreeOverview, crate::error::AppError> {
    backend
        .scheduler
        .read_batch(
            request_id,
            tab_status_poll_with(backend, paths, MAX_OVERVIEW_STATUS),
        )
        .await
}

async fn tab_status_poll_with(
    backend: &Backend,
    paths: &[String],
    max_status: usize,
) -> Result<WorktreeOverview, crate::error::AppError> {
    let git = require_git(backend).await?;
    let now = crate::state::now_ms();
    let mut items: Vec<WorktreeItem> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut status_budget = max_status;

    for raw in paths.iter().take(MAX_HEADS) {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let raw_key = path_key(Path::new(raw));
        if !seen_keys.insert(raw_key) {
            continue;
        }
        let input = match validate_input_path(raw) {
            Ok(input) => input,
            Err(_) => {
                let mut item = blank_item(raw.to_string(), None);
                item.missing = true;
                item.recent = true;
                item.status = "missing".to_string();
                item.note = "路径无效，无法读取这个工作区。".to_string();
                items.push(item);
                continue;
            }
        };
        let root = match canonical_existing(&input) {
            Ok(root) => root,
            Err(error) => {
                let best_key = path_key(&canonicalize_best_effort(&input));
                seen_keys.insert(best_key);
                let mut item = blank_item(raw.to_string(), None);
                item.missing = true;
                item.recent = true;
                item.status = "missing".to_string();
                item.note = note_from(&error);
                items.push(item);
                continue;
            }
        };
        let canonical_key = path_key(&root);
        if canonical_key != path_key(Path::new(raw)) && !seen_keys.insert(canonical_key) {
            continue;
        }
        let Some(git_dir) = resolve_git_dir(&root) else {
            let mut item = blank_item(repo_key(&root), None);
            item.missing = true;
            item.recent = true;
            item.status = "missing".to_string();
            item.note = "目录已存在，但不再是 Git 仓库。".to_string();
            items.push(item);
            continue;
        };

        let main_opt = linked_main(&root, &git_dir);
        let linked = main_opt.is_some();
        let main_path = repo_key(main_opt.as_deref().unwrap_or(&root));
        let mut item = blank_item(repo_key(&root), Some(main_path));
        item.linked = linked;
        item.recent = true;
        if linked {
            let locked_file = git_dir.join("locked");
            if locked_file.is_file() {
                item.locked = true;
                item.lock_reason = read_small(&locked_file)
                    .map(|text| text.trim().to_string())
                    .filter(|text| !text.is_empty());
            }
        }
        if let Some(head_text) = read_small(&git_dir.join("HEAD")) {
            let head_text = head_text.trim();
            if let Some(reference) = head_text.strip_prefix("ref:") {
                let reference = reference.trim();
                item.branch = Some(
                    reference
                        .strip_prefix("refs/heads/")
                        .unwrap_or(reference)
                        .to_string(),
                );
            } else if head_text.len() >= 7
                && head_text.chars().all(|character| character.is_ascii_hexdigit())
            {
                item.detached = Some(head_text[..7].to_ascii_lowercase());
            }
        }
        if status_budget == 0 {
            item.note = format!("本次最多读取 {max_status} 个工作区的状态，这一项没有读取。");
        } else {
            status_budget -= 1;
            item.status = "pending".to_string();
        }
        items.push(item);
    }

    // 与 worktree_overview 保持同一并发上界（最多 2 个并行 status 读取），不打乱返回顺序。
    let mut pending = items.iter_mut().filter(|item| item.status == "pending");
    while let Some(first) = pending.next() {
        let first_read = read_overview_status(backend, &git.path, first, now);
        if let Some(second) = pending.next() {
            tokio::join!(first_read, read_overview_status(backend, &git.path, second, now));
        } else {
            first_read.await;
        }
    }

    Ok(WorktreeOverview {
        items,
        checked_at_ms: now,
    })
}

/// 工作区总览：从最近仓库解析主仓库，枚举实际附属工作区，再逐项读取真实状态。
///
/// 只读且不 fetch；每项独立读取，单项失败只把该项标成未知并带上原因。
pub async fn worktree_overview(
    backend: &Backend,
    paths: &[String],
    request_id: u64,
) -> Result<WorktreeOverview, crate::error::AppError> {
    backend
        .scheduler
        .read_batch(
            request_id,
            worktree_overview_with(
                backend,
                paths,
                internal_request_id(),
                MAX_OVERVIEW_STATUS,
                MAX_OVERVIEW_ENUMERATE,
            ),
        )
        .await
}

/// 枚举与状态读取的预算显式传入：测试用很小的预算就能覆盖「超限只影响该项」。
async fn worktree_overview_with(
    backend: &Backend,
    paths: &[String],
    request_id: u64,
    max_status: usize,
    max_enumerate: usize,
) -> Result<WorktreeOverview, crate::error::AppError> {
    let git = require_git(backend).await?;
    let now = crate::state::now_ms();
    let mut items: Vec<WorktreeItem> = Vec::new();
    let mut seen_index: HashMap<String, usize> = HashMap::new();
    // 目录缺失的最近项若排在主仓库前面，先记为待确认占位；后续主仓库权威枚举命中同一路径时覆盖为真实 linked/main_path/locked/prunable。
    let mut provisional_missing: HashSet<String> = HashSet::new();
    let mut recent_keys: HashSet<String> = HashSet::new();
    let mut status_budget = max_status;
    let mut list_budget = max_enumerate;
    // 同一主仓库（common dir）只枚举一次：最近列表里主仓库与它的附属工作区常常同时在场，
    // 各起一次 `git worktree list` 只是把同一份结果重复 spawn。
    let mut listed = HashSet::new();

    let push_if_absent = |items: &mut Vec<WorktreeItem>,
                          seen_index: &mut HashMap<String, usize>,
                          key: String,
                          item: WorktreeItem|
     -> bool {
        if let Entry::Vacant(slot) = seen_index.entry(key) {
            slot.insert(items.len());
            items.push(item);
            true
        } else {
            false
        }
    };

    for raw in paths.iter().take(MAX_HEADS) {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        if !recent_keys.insert(path_key(Path::new(raw))) {
            continue;
        }

        // 最近项本身读不到：保留这一项，标成缺失，而不是从总览里消失。
        let input = match validate_input_path(raw) {
            Ok(input) => input,
            Err(_) => {
                let mut item = blank_item(raw.to_string(), None);
                item.missing = true;
                item.status = "missing".to_string();
                item.note = "路径无效，无法读取这个工作区。".to_string();
                push_if_absent(&mut items, &mut seen_index, path_key(Path::new(raw)), item);
                continue;
            }
        };
        let root = match canonical_existing(&input) {
            Ok(root) => root,
            Err(error) => {
                let best = canonicalize_best_effort(&input);
                let key = path_key(&best);
                recent_keys.insert(key.clone());
                let mut item = blank_item(raw.to_string(), None);
                item.missing = true;
                item.status = "missing".to_string();
                item.note = note_from(&error);
                if push_if_absent(&mut items, &mut seen_index, key.clone(), item) {
                    provisional_missing.insert(key);
                }
                continue;
            }
        };
        if seen_index.contains_key(&path_key(&root)) {
            continue;
        }
        let Some(git_dir) = resolve_git_dir(&root) else {
            let mut item = blank_item(repo_key(&root), None);
            item.missing = true;
            item.status = "missing".to_string();
            item.note = "目录已存在，但不再是 Git 仓库。".to_string();
            push_if_absent(&mut items, &mut seen_index, path_key(&root), item);
            continue;
        };
        let main = linked_main(&root, &git_dir).unwrap_or_else(|| root.clone());
        let main_path = repo_key(&main);
        let main_key = path_key(&main);

        if listed.contains(&main_key) {
            continue;
        }
        if list_budget == 0 {
            let mut item = blank_item(repo_key(&root), Some(main_path.clone()));
            item.note = format!("本次最多枚举 {max_enumerate} 个主仓库的工作区，这一项没有读取。");
            push_if_absent(&mut items, &mut seen_index, path_key(&root), item);
            continue;
        }
        list_budget -= 1;
        let (program, args) = worktree_list_command(&git.path, &root);
        let scheduled = run_git(
            backend,
            &main_path,
            JobKind::Read,
            request_id,
            program,
            args,
            None,
        )
        .await;
        let entries = match scheduled {
            Ok(scheduled) if scheduled.output.exit_code == 0 => {
                parse_worktree_list(&String::from_utf8_lossy(&scheduled.output.stdout))
            }
            Ok(scheduled) => {
                let mut item = blank_item(repo_key(&root), Some(main_path.clone()));
                item.note = if scheduled.output.stderr.is_empty() {
                    "Git 没有列出这个仓库的工作区。".to_string()
                } else {
                    redact_error_text(String::from_utf8_lossy(&scheduled.output.stderr).trim())
                };
                push_if_absent(&mut items, &mut seen_index, path_key(&root), item);
                continue;
            }
            Err(error) => {
                let mut item = blank_item(repo_key(&root), Some(main_path.clone()));
                item.note = note_from(&error);
                push_if_absent(&mut items, &mut seen_index, path_key(&root), item);
                continue;
            }
        };
        if entries.is_empty() {
            let mut item = blank_item(repo_key(&root), Some(main_path.clone()));
            item.note = "Git 没有列出这个仓库的工作区。".to_string();
            push_if_absent(&mut items, &mut seen_index, path_key(&root), item);
            continue;
        }
        listed.insert(main_key.clone());

        for entry in entries {
            let path = if entry.path.is_absolute() {
                entry.path
            } else {
                root.join(entry.path)
            };
            let canonical = canonicalize_best_effort(&path);
            let key = path_key(&canonical);
            let linked = main_key != key;
            let replace_at = match seen_index.get(&key).copied() {
                Some(index) => {
                    if provisional_missing.remove(&key) {
                        Some(index)
                    } else {
                        continue;
                    }
                }
                None => None,
            };
            let mut item = blank_item(repo_key(&canonical), Some(main_path.clone()));
            item.linked = linked;
            item.locked = entry.locked;
            item.lock_reason = entry.lock_reason;
            item.prunable = entry.prunable;
            item.prunable_reason = entry.prunable_reason;
            item.branch = entry.branch;
            if item.branch.is_none() {
                item.detached = entry.head.as_deref().and_then(short_oid);
            }
            if entry.bare {
                item.status = "unknown".to_string();
                item.note = "裸仓库没有工作区，读不到未提交状态。".to_string();
            } else if entry.prunable || !canonical.is_dir() {
                item.missing = true;
                item.status = "missing".to_string();
                item.note = if entry.locked {
                    "目录已不存在，且该工作区已锁定（git worktree lock），清理与删除都会被拒绝。".to_string()
                } else {
                    "目录已不存在（Git 把这个工作区标记为可清理）。".to_string()
                };
            } else if status_budget == 0 {
                item.note = format!("本次最多读取 {max_status} 个工作区的状态，这一项没有读取。");
            } else {
                status_budget -= 1;
                item.status = "pending".to_string();
            }
            if let Some(index) = replace_at {
                items[index] = item;
            } else {
                seen_index.insert(key, items.len());
                items.push(item);
            }
        }
    }

    // The scheduler allows two readers. Borrow the result slots so completion order
    // cannot reorder rows, and dropping the batch also drops both pending reads.
    let mut pending = items.iter_mut().filter(|item| item.status == "pending");
    while let Some(first) = pending.next() {
        let first_read = read_overview_status(backend, &git.path, first, now);
        if let Some(second) = pending.next() {
            tokio::join!(first_read, read_overview_status(backend, &git.path, second, now));
        } else {
            first_read.await;
        }
    }

    for item in &mut items {
        let item_path = Path::new(&item.path);
        if recent_keys.contains(&path_key(item_path))
            || recent_keys.contains(&path_key(&canonicalize_best_effort(item_path)))
        {
            item.recent = true;
        }
    }

    Ok(WorktreeOverview {
        items,
        checked_at_ms: now,
    })
}

async fn read_overview_status(backend: &Backend, git: &Path, item: &mut WorktreeItem, now: u64) {
    let (program, args) = status_command(git, Path::new(&item.path));
    let outcome = match run_git(
        backend,
        &item.path,
        JobKind::Read,
        internal_request_id(),
        program,
        args,
        None,
    )
    .await
    {
        Ok(read) => status_outcome(read.output.exit_code, &read.output.stdout, &read.output.stderr),
        Err(error) => Err(note_from(&error)),
    };
    let snapshot = match outcome {
        Ok(snapshot) => snapshot,
        Err(note) => {
            item.status = "unknown".to_string();
            item.note = note;
            return;
        }
    };
    let branch = snapshot.branch;
    if branch.name.is_some() {
        item.branch = branch.name;
        item.detached = None;
    } else if branch.detached {
        item.detached = branch.head_oid.as_deref().and_then(short_oid);
    }
    item.upstream = branch.upstream;
    item.ahead = branch.ahead;
    item.behind = branch.behind;
    item.changed = Some(snapshot.changed);
    item.dirty = Some(snapshot.changed > 0);
    item.conflicted = Some(snapshot.conflicted);
    item.staged = Some(snapshot.staged);
    item.unstaged = Some(snapshot.unstaged);
    item.untracked = Some(snapshot.untracked);
    item.status = "ready".to_string();
    item.checked_at_ms = Some(now);
    let checked = backend.remote_checks.get(&item.path);
    let stale = checked.is_some_and(|at| remote_check_is_stale(at, now));
    item.remote_checked_at_ms = checked;
    item.remote_check_stale = stale;
    item.live_remote_checked = checked.is_some() && !stale;
}

/// `git status` 的输出归类：非零退出是进程失败，零退出但读不懂是解析失败。
/// 两者都只让这一项变成未知，并带上已脱敏的原因；不会被当成干净。
fn status_outcome(
    exit_code: i32,
    stdout: &[u8],
    stderr: &[u8],
) -> Result<StatusSummary, String> {
    if exit_code != 0 {
        let detail = redact_error_text(String::from_utf8_lossy(stderr).trim());
        return Err(if detail.is_empty() {
            "无法读取这个工作区的状态。".to_string()
        } else {
            detail
        });
    }
    parse_status_summary(stdout).map_err(|error| note_from(&error))
}

fn read_small(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_HEAD_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("twiglane-heads-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reads_branch_detached_worktree_and_missing() {
        let repo = temp("repo");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::write(repo.join(".git/HEAD"), "ref: refs/heads/feature/a\n").unwrap();
        let head = read_head(repo.to_str().unwrap());
        assert_eq!(head.branch.as_deref(), Some("feature/a"));
        assert!(!head.missing);

        fs::write(repo.join(".git/HEAD"), "0123456789abcdef0123456789abcdef01234567\n").unwrap();
        let head = read_head(repo.to_str().unwrap());
        assert_eq!(head.branch, None);
        assert_eq!(head.detached.as_deref(), Some("0123456"));

        let worktree = temp("worktree");
        let admin = repo.join(".git/worktrees/wt");
        fs::create_dir_all(&admin).unwrap();
        fs::write(admin.join("HEAD"), "ref: refs/heads/wt-branch\n").unwrap();
        fs::write(worktree.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
        let linked = read_head(worktree.to_str().unwrap());
        assert_eq!(linked.branch.as_deref(), Some("wt-branch"));
        // 没有 commondir 的 gitdir 文件是子模块那种形态，不算附属工作区。
        assert!(!linked.worktree);
        fs::write(admin.join("commondir"), "../..\n").unwrap();
        let linked = read_head(worktree.to_str().unwrap());
        assert!(linked.worktree);
        let main = dunce::canonicalize(&repo).unwrap();
        assert_eq!(linked.main_path.as_deref(), Some(main.to_str().unwrap()));
        assert!(!read_head(repo.to_str().unwrap()).worktree);

        let gone = repo.join("does-not-exist");
        assert!(read_head(gone.to_str().unwrap()).missing);
        assert!(read_head("relative/path").missing);

        let _ = fs::remove_dir_all(&repo);
        let _ = fs::remove_dir_all(&worktree);
    }
}

#[cfg(test)]
mod overview_tests {
    use super::*;
    use std::process::Command;

    /// 真实 Git 夹具：参数逐个传入，环境隔离，任何非零退出都直接失败。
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
        assert!(
            output.status.success(),
            "{args:?} {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// 允许失败的 Git 调用（冲突合并预期非零退出）。
    fn git_try(dir: &Path, args: &[&str]) -> bool {
        Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap()
            .success()
    }

    fn base_repo(fixture: &crate::test_support::GitFixture) -> PathBuf {
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "one\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);
        main
    }

    fn item_at(overview: &WorktreeOverview, path: &Path) -> WorktreeItem {
        let key = path_key(path);
        overview
            .items
            .iter()
            .find(|item| path_key(Path::new(&item.path)) == key)
            .cloned()
            .unwrap_or_else(|| panic!("总览里没有 {path:?}：{:?}", overview.items))
    }

    #[cfg(unix)]
    #[test]
    fn overview_keys_preserve_case_and_literal_posix_backslashes() {
        assert_ne!(path_key(Path::new("/work/Repo")), path_key(Path::new("/work/repo")));
        assert_ne!(path_key(Path::new(r"/work/a\b")), path_key(Path::new("/work/a/b")));
    }

    #[test]
    fn parses_worktree_list_records() {
        let text = "worktree /repo\nHEAD 0123456789abcdef\nbranch refs/heads/main\n\n\
                    worktree /repo-wt\nHEAD abcdef0123456789\ndetached\nlocked held by me\n\n\
                    worktree /repo-gone\nHEAD fedcba9876543210\nbranch refs/heads/gone\nprunable gitdir file points to non-existent location\n\n\
                    worktree /repo.git\nHEAD 1111111111111111\nbare\n\n";
        let entries = parse_worktree_list(text);
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].branch.as_deref(), Some("main"));
        assert_eq!(entries[0].path, PathBuf::from("/repo"));
        assert!(entries[1].branch.is_none());
        assert!(entries[1].locked);
        assert_eq!(entries[1].lock_reason.as_deref(), Some("held by me"));
        assert_eq!(entries[1].head.as_deref(), Some("abcdef0123456789"));
        assert!(entries[2].prunable);
        assert_eq!(
            entries[2].prunable_reason.as_deref(),
            Some("gitdir file points to non-existent location")
        );
        assert!(entries[3].bare);
        // 空输入不会伪造记录。
        assert!(parse_worktree_list("").is_empty());
    }

    #[tokio::test]
    async fn groups_worktrees_by_main_and_reports_clean_dirty_locked_missing() {
        let fixture = crate::test_support::git_fixture("overview-basic");
        let backend = fixture.backend();
        let main = base_repo(&fixture);
        let clean = fixture.path().join("clean");
        git(&main, &["worktree", "add", "-b", "clean-branch", repo_key(&clean).as_str()]);
        let dirty = fixture.path().join("dirty");
        git(&main, &["worktree", "add", "-b", "dirty-branch", repo_key(&dirty).as_str()]);
        fs::write(dirty.join("scratch.txt"), "keep\n").unwrap();
        let locked = fixture.path().join("locked");
        git(&main, &["worktree", "add", "-b", "locked-branch", repo_key(&locked).as_str()]);
        git(&main, &["worktree", "lock", repo_key(&locked).as_str()]);
        // 最近列表里记着但目录已经不在的一项：必须保留并标成缺失。
        let gone = fixture.path().join("gone");

        let before = git(&main, &["rev-parse", "HEAD"]);
        let overview = worktree_overview(
            &backend,
            &[repo_key(&main), repo_key(&dirty), repo_key(&gone)],
            1,
        )
        .await
        .unwrap();

        // 主仓库 + 三个附属工作区 + 缺失项，同一路径只出现一次。
        assert_eq!(overview.items.len(), 5, "{:?}", overview.items);
        let main_key = path_key(&dunce::canonicalize(&main).unwrap());

        let root = item_at(&overview, &main);
        assert!(!root.linked);
        assert!(root.recent);
        assert_eq!(root.status, "ready");
        assert_eq!(root.dirty, Some(false));
        assert_eq!(root.changed, Some(0));
        assert_eq!(root.branch.as_deref(), Some("main"));
        assert_eq!(root.main_path.as_deref().map(|path| path_key(Path::new(path))), Some(main_key.clone()));
        // 默认总览不 fetch：没有任何远程核对时间，只靠本地 upstream。
        assert!(!root.live_remote_checked);
        assert_eq!(root.remote_checked_at_ms, None);

        let clean_item = item_at(&overview, &clean);
        assert!(clean_item.linked);
        assert!(!clean_item.recent, "枚举出来的工作区不在最近列表里");
        assert_eq!(clean_item.status, "ready");
        assert_eq!(clean_item.dirty, Some(false));
        assert_eq!(clean_item.branch.as_deref(), Some("clean-branch"));
        assert_eq!(clean_item.main_path.as_deref().map(|path| path_key(Path::new(path))), Some(main_key.clone()));

        let dirty_item = item_at(&overview, &dirty);
        assert_eq!(dirty_item.dirty, Some(true));
        assert_eq!(dirty_item.untracked, Some(1));
        assert!(dirty_item.recent);

        let locked_item = item_at(&overview, &locked);
        assert!(locked_item.locked);
        assert_eq!(locked_item.status, "ready", "锁定的工作区状态仍然可读");
        assert_eq!(locked_item.dirty, Some(false));

        let gone_item = item_at(&overview, &gone);
        assert!(gone_item.missing);
        assert_eq!(gone_item.status, "missing");
        assert!(gone_item.recent);
        assert!(!gone_item.note.is_empty());
        assert_eq!(gone_item.main_path, None);

        // 总览只读：HEAD 与未跟踪文件都没有被改动或清理。
        assert_eq!(git(&main, &["rev-parse", "HEAD"]), before);
        assert!(dirty.join("scratch.txt").exists());
        assert!(git(&dirty, &["status", "--porcelain"]).contains("scratch.txt"));
    }

    #[tokio::test]
    async fn reports_conflict_ahead_behind_and_keeps_other_items() {
        let fixture = crate::test_support::git_fixture("overview-sync");
        let backend = fixture.backend();
        let main = base_repo(&fixture);
        let origin = fixture.path().join("origin.git");
        git(fixture.path(), &["init", "--bare", repo_key(&origin).as_str()]);
        git(&main, &["remote", "add", "origin", repo_key(&origin).as_str()]);
        git(&main, &["push", "-u", "origin", "main"]);

        // 冲突：同一条路径两侧各改一次后合并，Git 以非零退出留下冲突。
        let conflict = fixture.path().join("conflict");
        git(&main, &["worktree", "add", "-b", "conflict-branch", repo_key(&conflict).as_str()]);
        fs::write(conflict.join("a.txt"), "theirs\n").unwrap();
        git(&conflict, &["commit", "-am", "theirs"]);
        fs::write(main.join("a.txt"), "ours\n").unwrap();
        git(&main, &["commit", "-am", "ours"]);
        // 先把主工作区的提交推上去，后面 ahead/behind 的计数才有确定的起点。
        git(&main, &["push", "origin", "main"]);
        assert!(!git_try(&conflict, &["merge", "main"]), "预期合并冲突");

        // ahead：本地分支比 upstream 多一个提交。
        let ahead = fixture.path().join("ahead");
        git(&main, &["worktree", "add", "-b", "ahead-branch", repo_key(&ahead).as_str(), "origin/main"]);
        git(&ahead, &["branch", "--set-upstream-to=origin/main"]);
        fs::write(ahead.join("b.txt"), "b\n").unwrap();
        git(&ahead, &["add", "--", "b.txt"]);
        git(&ahead, &["commit", "-m", "ahead"]);

        // behind：远端由主工作区推进，behind 自己 fetch 一次（用户动作，不是总览触发）。
        let behind = fixture.path().join("behind");
        git(&main, &["worktree", "add", "-b", "behind-branch", repo_key(&behind).as_str(), "origin/main"]);
        git(&behind, &["branch", "--set-upstream-to=origin/main"]);
        fs::write(main.join("c.txt"), "c\n").unwrap();
        git(&main, &["add", "--", "c.txt"]);
        git(&main, &["commit", "-m", "remote-ahead"]);
        git(&main, &["push", "origin", "main"]);
        git(&behind, &["fetch", "origin"]);

        // 一个普通目录：无法归属，只让这一项失败。
        let plain = fixture.repo("plain");
        let overview =
            worktree_overview(&backend, &[repo_key(&main), repo_key(&plain)], 2).await.unwrap();

        let conflict_item = item_at(&overview, &conflict);
        assert_eq!(conflict_item.status, "ready");
        assert_eq!(conflict_item.conflicted, Some(1));
        assert_eq!(conflict_item.dirty, Some(true));

        let ahead_item = item_at(&overview, &ahead);
        assert_eq!(ahead_item.upstream.as_deref(), Some("origin/main"));
        assert_eq!(ahead_item.ahead, Some(1));
        // 之后主工作区又推了一个提交，共享的 origin/main 跟着前进：这个分支同时落后 1。
        assert_eq!(ahead_item.behind, Some(1));
        assert_eq!(ahead_item.status, "ready");
        // 没有实时核对过远程：界面必须能说「未核」而不是把本地 upstream 当远端真相。
        assert!(!ahead_item.live_remote_checked);
        assert_eq!(ahead_item.remote_checked_at_ms, None);

        let behind_item = item_at(&overview, &behind);
        assert_eq!(behind_item.behind, Some(1));
        assert_eq!(behind_item.ahead, Some(0));

        let plain_item = item_at(&overview, &plain);
        assert!(plain_item.missing);
        assert_eq!(plain_item.status, "missing");
        // 普通目录失败不影响其他工作区继续可读。
        let ready = overview.items.iter().filter(|item| item.status == "ready").count();
        assert_eq!(ready, 4, "{:?}", overview.items);
    }

    #[tokio::test]
    async fn reports_each_entry_when_the_batch_shares_one_recent_path() {
        let fixture = crate::test_support::git_fixture("overview-dedupe");
        let backend = fixture.backend();
        let main = base_repo(&fixture);
        let linked = fixture.path().join("linked");
        git(&main, &["worktree", "add", "-b", "linked-branch", repo_key(&linked).as_str()]);
        // 同一路径重复传入 + 主仓库与附属工作区都在最近列表里：按路径去重。
        let paths = vec![repo_key(&main), repo_key(&linked), repo_key(&main)];
        let overview = worktree_overview(&backend, &paths, 3).await.unwrap();
        assert_eq!(overview.items.len(), 2, "{:?}", overview.items);
        assert!(overview.items.iter().all(|item| item.recent));
        assert_eq!(
            overview.items.iter().filter(|item| item.status == "ready").count(),
            2
        );
    }

    /// 200 超限：超出的项只标未知，不伪造读取时间，其他项照常是真实状态。
    #[tokio::test]
    async fn marks_over_limit_items_unknown_without_fake_check_time() {
        let fixture = crate::test_support::git_fixture("overview-limit");
        let backend = fixture.backend();
        let main = base_repo(&fixture);
        for name in ["one", "two", "three"] {
            let path = fixture.path().join(name);
            let branch = format!("{name}-branch");
            git(&main, &["worktree", "add", "-b", branch.as_str(), repo_key(&path).as_str()]);
        }
        // 预算只够读主仓库加一个工作区：其余两项必须标未知，并且没有「读过」的时间。
        let overview = worktree_overview_with(&backend, &[repo_key(&main)], 1, 2, 8)
            .await
            .unwrap();
        assert_eq!(overview.items.len(), 4, "{:?}", overview.items);

        let ready: Vec<&WorktreeItem> = overview
            .items
            .iter()
            .filter(|item| item.status == "ready")
            .collect();
        assert_eq!(ready.len(), 2, "{:?}", overview.items);
        for item in ready {
            assert_eq!(item.checked_at_ms, Some(overview.checked_at_ms));
            assert!(item.dirty.is_some() && item.changed.is_some());
        }

        let limited: Vec<&WorktreeItem> = overview
            .items
            .iter()
            .filter(|item| item.status == "unknown")
            .collect();
        assert_eq!(limited.len(), 2, "{:?}", overview.items);
        for item in limited {
            assert_eq!(item.checked_at_ms, None, "没读到的项不能带检查时间");
            assert_eq!(item.dirty, None, "没读到的项不能伪装成干净");
            assert_eq!(item.changed, None);
            assert!(item.note.contains("最多读取 2 个"), "{}", item.note);
            // 分支来自权威枚举，仍然可信；不可信的只是未提交状态。
            assert!(item.branch.is_some(), "{:?}", item);
            assert!(item.linked || item.recent);
        }
    }

    /// status 进程失败与解析失败都只让这一项未知，邻居不受影响。
    #[tokio::test]
    async fn marks_status_process_and_parse_failure_as_single_item_unknown() {
        let fixture = crate::test_support::git_fixture("overview-status-failure");
        let backend = fixture.backend();
        let main = base_repo(&fixture);
        let bad = fixture.path().join("bad");
        git(&main, &["worktree", "add", "-b", "bad-branch", repo_key(&bad).as_str()]);
        // 受控夹具：Git 仍然列出这个工作区，但 .git 指向不存在的 gitdir，status 非零退出。
        fs::write(bad.join(".git"), "gitdir: /twiglane-missing-gitdir
").unwrap();

        let overview = worktree_overview_with(&backend, &[repo_key(&main)], 1, 8, 8)
            .await
            .unwrap();
        let failed = item_at(&overview, &bad);
        assert_eq!(failed.status, "unknown");
        assert_eq!(failed.dirty, None, "读取失败不能伪装成干净");
        assert_eq!(failed.changed, None);
        assert_eq!(failed.checked_at_ms, None, "读取失败不能带伪造的检查时间");
        assert!(!failed.note.is_empty());
        assert_eq!(
            failed.branch.as_deref(),
            Some("bad-branch"),
            "分支来自枚举，仍然给出"
        );
        assert_eq!(item_at(&overview, &main).status, "ready", "邻居照旧是真实状态");

        // 解析失败是另一条分支：零退出但读不懂，同样只是这一项未知。
        assert!(
            status_outcome(0, b"this is not porcelain v2\n", b"").is_err(),
            "零退出但读不懂必须是解析失败"
        );
        let process = status_outcome(128, b"", b"fatal: not a git repository\n").unwrap_err();
        assert!(process.contains("not a git repository"), "{process}");
        assert_eq!(
            status_outcome(1, b"", b"").unwrap_err(),
            "无法读取这个工作区的状态。"
        );
    }

    /// 同一主仓库只枚举一次：主仓库与其附属工作区同在最近列表也只花一份预算。
    #[tokio::test]
    async fn enumerates_each_main_once_and_counts_it_into_the_budget() {
        let fixture = crate::test_support::git_fixture("overview-enumerate-budget");
        let backend = fixture.backend();
        let main = base_repo(&fixture);
        let linked = fixture.path().join("linked");
        git(&main, &["worktree", "add", "-b", "linked-branch", repo_key(&linked).as_str()]);

        // 预算只够枚举一个主仓库：主仓库与附属工作区共用同一次枚举，两项都读到状态。
        let overview =
            worktree_overview_with(&backend, &[repo_key(&main), repo_key(&linked)], 1, 8, 1)
                .await
                .unwrap();
        assert_eq!(overview.items.len(), 2, "{:?}", overview.items);
        assert!(
            overview.items.iter().all(|item| item.status == "ready"),
            "{:?}",
            overview.items
        );

        // 另一个主仓库需要自己的一份预算：用完后只让它未知，既不重复枚举也不悄悄省略。
        let other = fixture.repo("other");
        git(&other, &["init", "-b", "main"]);
        fs::write(other.join("b.txt"), "b\n").unwrap();
        git(&other, &["add", "--", "b.txt"]);
        git(&other, &["commit", "-m", "base"]);
        let overview =
            worktree_overview_with(&backend, &[repo_key(&main), repo_key(&other)], 2, 8, 1)
                .await
                .unwrap();
        assert_eq!(item_at(&overview, &main).status, "ready");
        let blocked = item_at(&overview, &other);
        assert_eq!(blocked.status, "unknown");
        assert_eq!(blocked.checked_at_ms, None);
        assert!(blocked.note.contains("最多枚举 1 个"), "{}", blocked.note);
    }

    /// 缺失附属 worktree 在最近列表中排在主仓库前面时，仍应合并主仓库权威枚举的 linked/main_path/locked/prunable。
    #[tokio::test]
    async fn preserves_authoritative_missing_worktree_metadata_when_listed_before_main() {
        let fixture = crate::test_support::git_fixture("overview-missing-before-main");
        let backend = fixture.backend();
        let main = base_repo(&fixture);
        let missing_wt = fixture.path().join("wt-missing");
        let locked_missing_wt = fixture.path().join("wt-locked-missing");
        git(&main, &["worktree", "add", "-b", "feat-missing", repo_key(&missing_wt).as_str()]);
        git(&main, &["worktree", "add", "-b", "feat-locked", repo_key(&locked_missing_wt).as_str()]);
        git(
            &main,
            &[
                "worktree",
                "lock",
                "--reason",
                "removable disk",
                repo_key(&locked_missing_wt).as_str(),
            ],
        );

        let missing_key = repo_key(&canonical_existing(&missing_wt).unwrap());
        let locked_key = repo_key(&canonical_existing(&locked_missing_wt).unwrap());
        let main_key = repo_key(&canonical_existing(&main).unwrap());

        fs::remove_dir_all(&missing_wt).unwrap();
        fs::remove_dir_all(&locked_missing_wt).unwrap();

        // 刻意把缺失的附属 worktree 放在主仓库前面，模拟用户刚删目录后 recent 顶部仍是该工作区。
        let overview = worktree_overview(
            &backend,
            &[missing_key.clone(), locked_key.clone(), main_key.clone()],
            10,
        )
        .await
        .unwrap();

        assert_eq!(overview.items.len(), 3, "{:?}", overview.items);

        let missing_item = item_at(&overview, &missing_wt);
        assert!(missing_item.missing);
        assert_eq!(missing_item.status, "missing");
        assert!(missing_item.linked);
        assert!(missing_item.recent);
        assert!(missing_item.prunable);
        assert!(!missing_item.locked);
        assert_eq!(missing_item.branch.as_deref(), Some("feat-missing"));
        assert_eq!(
            missing_item
                .main_path
                .as_deref()
                .map(|path| path_key(Path::new(path))),
            Some(path_key(&canonical_existing(&main).unwrap()))
        );

        let locked_item = item_at(&overview, &locked_missing_wt);
        assert!(locked_item.missing);
        assert_eq!(locked_item.status, "missing");
        assert!(locked_item.linked);
        assert!(locked_item.recent);
        assert!(locked_item.locked);
        assert_eq!(locked_item.lock_reason.as_deref(), Some("removable disk"));
        assert_eq!(locked_item.branch.as_deref(), Some("feat-locked"));
        assert_eq!(
            locked_item
                .main_path
                .as_deref()
                .map(|path| path_key(Path::new(path))),
            Some(path_key(&canonical_existing(&main).unwrap()))
        );
    }

    /// 后台标签轻量轮询：仅探测传入的精确路径，跳过 `git worktree list`，不枚举未请求的附属工作区。
    #[tokio::test]
    async fn tab_status_poll_probes_only_given_paths_without_worktree_enumeration() {
        let fixture = crate::test_support::git_fixture("tab-status-poll");
        let backend = fixture.backend();
        let main = base_repo(&fixture);
        let sibling_ignored = fixture.path().join("sibling-ignored");
        git(
            &main,
            &[
                "worktree",
                "add",
                "-b",
                "sibling-branch",
                repo_key(&sibling_ignored).as_str(),
            ],
        );
        let polled_wt = fixture.path().join("polled-wt");
        git(
            &main,
            &[
                "worktree",
                "add",
                "-b",
                "polled-branch",
                repo_key(&polled_wt).as_str(),
            ],
        );
        git(
            &main,
            &[
                "worktree",
                "lock",
                "--reason",
                "tab-lock",
                repo_key(&polled_wt).as_str(),
            ],
        );
        fs::write(polled_wt.join("dirty.txt"), "hello\n").unwrap();
        let missing = fixture.path().join("missing-tab");

        let polled = tab_status_poll(
            &backend,
            &[
                repo_key(&polled_wt),
                repo_key(&missing),
                repo_key(&polled_wt),
            ],
            21,
        )
        .await
        .unwrap();

        // 仅返回去重后的 2 项（polled_wt 与 missing），绝不额外枚举 main 或 sibling_ignored。
        assert_eq!(polled.items.len(), 2, "{:?}", polled.items);

        let wt_item = item_at(&polled, &polled_wt);
        assert_eq!(wt_item.status, "ready");
        assert!(wt_item.linked);
        assert!(wt_item.locked);
        assert_eq!(wt_item.lock_reason.as_deref(), Some("tab-lock"));
        assert_eq!(wt_item.branch.as_deref(), Some("polled-branch"));
        assert_eq!(wt_item.dirty, Some(true));
        assert_eq!(wt_item.untracked, Some(1));
        assert_eq!(wt_item.checked_at_ms, Some(polled.checked_at_ms));
        assert!(!wt_item.live_remote_checked);
        assert_eq!(
            wt_item
                .main_path
                .as_deref()
                .map(|path| path_key(Path::new(path))),
            Some(path_key(&canonical_existing(&main).unwrap()))
        );

        let missing_item = item_at(&polled, &missing);
        assert!(missing_item.missing);
        assert_eq!(missing_item.status, "missing");
        assert_eq!(missing_item.checked_at_ms, None);
        assert!(!missing_item.note.is_empty());

        // 活动日志中只应有 status，绝不出现 `worktree` 枚举或 `fetch`。
        let wt_key = repo_key(&canonical_existing(&polled_wt).unwrap());
        let main_key = repo_key(&canonical_existing(&main).unwrap());
        let wt_logs = backend.scheduler.activity().list(&wt_key);
        assert!(!wt_logs.is_empty(), "应记录 polled_wt 的 status 读取");
        assert!(
            wt_logs
                .iter()
                .all(|entry| !entry.args.iter().any(|arg| arg == "worktree" || arg == "fetch")),
            "tab_status_poll 不得运行 worktree list 或 fetch: {wt_logs:?}"
        );
        assert!(
            backend.scheduler.activity().list(&main_key).is_empty(),
            "未请求的 main 不应触发任何 Git 命令"
        );

        // 预算上限：超出部分标为 unknown 且不伪造 checked_at_ms。
        let capped = tab_status_poll_with(
            &backend,
            &[repo_key(&main), repo_key(&polled_wt)],
            1,
        )
        .await
        .unwrap();
        assert_eq!(capped.items.len(), 2);
        assert_eq!(capped.items[0].status, "ready");
        assert_eq!(capped.items[1].status, "unknown");
        assert_eq!(capped.items[1].checked_at_ms, None);
        assert_eq!(capped.items[1].branch.as_deref(), Some("polled-branch"));
        assert!(capped.items[1].note.contains("最多读取 1 个"));
    }
}
