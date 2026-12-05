//! 子模块：状态列表（只读）、gitlink 差异识别与更新前的核对。
//!
//! 初始化/更新本身访问远程，放在 `sync.rs` 与获取、拉取共用同一条可取消、可带一次性凭据的
//! 远程写入通道；这里只放解析与核对，桌面与远端 agent 共用同一份实现。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use crate::error::AppError;
use crate::git::command::{submodule_status_cached_command, submodule_status_command, unmerged_entries_command};
use crate::git::ops::{git_failure, require_git, safe_relative, Backend};
use crate::git::parse::parse_status;
use crate::git::resolve::{repo_root, run_read};
use crate::git::schedule::internal_request_id;
use crate::model::{SubmoduleDiff, SubmoduleEntry, SubmoduleList, SubmoduleState};

/// 一次最多更新的子模块数。
pub const MAX_SUBMODULE_PATHS: usize = 200;

/// 只读：顶层子模块与状态。没有子模块时返回空列表。
pub async fn submodule_list(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<SubmoduleList, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let (output, generation) = run_read(
        backend,
        &root,
        generation,
        request_id,
        submodule_status_command(&git.path, &root),
    )
    .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "submodule_failed",
            &output,
            "无法读取子模块状态（.gitmodules 可能缺少这个子模块的配置）。未修改仓库。",
        )
        .with_generation(generation));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut entries = parse_submodule_status(&text);
    if entries.iter().any(|entry| entry.state != SubmoduleState::Conflict) {
        // 较旧的 Git 对冲突中的子模块可能仍报告已检出：以索引里未合并的 gitlink 为准。
        let (unmerged, next) = run_read(
            backend,
            &root,
            generation,
            internal_request_id(),
            unmerged_entries_command(&git.path, &root),
        )
        .await?;
        if unmerged.exit_code != 0 {
            return Err(git_failure("submodule_failed", &unmerged, "无法读取未合并的子模块。未修改仓库。")
                .with_generation(next));
        }
        mark_unmerged(&mut entries, &unmerged.stdout);
    }
    if !entries.iter().any(|entry| entry.state == SubmoduleState::PointerChanged) {
        return Ok(SubmoduleList { generation, entries });
    }
    // 指针不同：`submodule status` 给的是子模块当前检出的提交，再读一次索引记录的提交，
    // 让界面分清“当前检出”与“更新会检出”。同一代次读取，代次变化时整体按过期处理。
    let (cached, generation) = run_read(
        backend,
        &root,
        generation,
        internal_request_id(),
        submodule_status_cached_command(&git.path, &root),
    )
    .await?;
    if cached.exit_code != 0 {
        return Err(git_failure(
            "submodule_failed",
            &cached,
            "无法读取子模块记录的提交。未修改仓库。",
        )
        .with_generation(generation));
    }
    apply_recorded(&mut entries, parse_submodule_status(&String::from_utf8_lossy(&cached.stdout)));
    Ok(SubmoduleList { generation, entries })
}

/// 把 `ls-files --unmerged -z` 里出现的 gitlink（模式 160000）标为冲突。
pub fn mark_unmerged(entries: &mut [SubmoduleEntry], raw: &[u8]) {
    let conflicted: HashSet<&[u8]> = raw
        .split(|byte| *byte == 0)
        .filter_map(|record| {
            let tab = record.iter().position(|byte| *byte == b'\t')?;
            record[..tab].starts_with(b"160000 ").then_some(&record[tab + 1..])
        })
        .collect();
    for entry in entries.iter_mut() {
        if conflicted.contains(entry.path.as_bytes()) {
            entry.state = SubmoduleState::Conflict;
            entry.recorded_oid = None;
        }
    }
}

/// 把索引记录的提交填到指针不同的条目上；其他状态的 `oid` 已是记录的提交。
fn apply_recorded(entries: &mut [SubmoduleEntry], cached: Vec<SubmoduleEntry>) {
    let mut recorded_by_path: HashMap<_, _> = cached.into_iter().map(|entry| (entry.path, entry.oid)).collect();
    for entry in entries.iter_mut().filter(|entry| entry.state == SubmoduleState::PointerChanged) {
        entry.recorded_oid = recorded_by_path.remove(&entry.path).filter(|oid| oid != &entry.oid);
    }
}

/// 解析 `git submodule status`：`<状态字符><提交> <路径>[ (<describe>)]`。
pub fn parse_submodule_status(text: &str) -> Vec<SubmoduleEntry> {
    text.lines()
        .filter_map(|line| {
            let mut chars = line.chars();
            let state = match chars.next()? {
                '-' => SubmoduleState::Uninitialized,
                ' ' => SubmoduleState::CheckedOut,
                '+' => SubmoduleState::PointerChanged,
                'U' => SubmoduleState::Conflict,
                _ => return None,
            };
            let rest = chars.as_str();
            let (oid, rest) = rest.split_once(' ')?;
            if !(oid.len() == 40 || oid.len() == 64) || !oid.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return None;
            }
            let suffix = if matches!(state, SubmoduleState::CheckedOut | SubmoduleState::PointerChanged) {
                rest.strip_suffix(')').and_then(|body| body.rsplit_once(" ("))
            } else {
                None
            };
            let (path, describe) = match suffix {
                Some((path, describe)) if !path.is_empty() => (path, Some(describe.to_string())),
                _ => (rest, None),
            };
            if path.is_empty() {
                return None;
            }
            Some(SubmoduleEntry {
                path: path.to_string(),
                oid: oid.to_ascii_lowercase(),
                state,
                recorded_oid: None,
                describe: describe.filter(|value| !value.is_empty()),
            })
        })
        .collect()
}

/// 从单文件补丁里认出 gitlink：头部有 160000 模式，正文是 `Subproject commit <oid>` 行。
pub fn submodule_diff(raw: &[u8]) -> Option<SubmoduleDiff> {
    let text = std::str::from_utf8(raw).ok()?;
    let gitlink = text.lines().take_while(|line| !line.starts_with("@@")).any(|line| {
        line.starts_with("index ") && line.ends_with(" 160000")
            || line == "new file mode 160000"
            || line == "deleted file mode 160000"
            || line == "old mode 160000"
            || line == "new mode 160000"
    });
    if !gitlink {
        return None;
    }
    let mut old_oid = None;
    let mut new_oid = None;
    let mut dirty = false;
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("-Subproject commit ") {
            old_oid = Some(gitlink_oid(value).0);
        } else if let Some(value) = line.strip_prefix("+Subproject commit ") {
            let (oid, is_dirty) = gitlink_oid(value);
            new_oid = Some(oid);
            dirty |= is_dirty;
        }
    }
    if old_oid.is_none() && new_oid.is_none() {
        return None;
    }
    Some(SubmoduleDiff { old_oid, new_oid, dirty })
}

fn gitlink_oid(value: &str) -> (String, bool) {
    let value = value.trim();
    match value.strip_suffix("-dirty") {
        Some(oid) => (oid.to_string(), true),
        None => (value.to_string(), false),
    }
}

/// gitlink 差异的一句话说明，新旧提交只显示短 Hash。
pub fn submodule_summary(change: &SubmoduleDiff) -> String {
    let short = |oid: &str| oid.chars().take(8).collect::<String>();
    let base = match (&change.old_oid, &change.new_oid) {
        (Some(old), Some(new)) if old == new => format!("子模块仍指向 {}。", short(old)),
        (Some(old), Some(new)) => format!("子模块指针从 {} 变为 {}。", short(old), short(new)),
        (None, Some(new)) => format!("新增子模块，指向 {}。", short(new)),
        (Some(old), None) => format!("移除子模块（原指向 {}）。", short(old)),
        (None, None) => "子模块指针变化。".to_string(),
    };
    if change.dirty {
        format!("{base}子模块内有未提交的修改。")
    } else {
        base
    }
}

/// 更新前的核对：路径必须是当前列表里的子模块，不能处于冲突；
/// 子模块内已跟踪文件有未提交修改时整体拒绝，不覆盖。`dirty_status` 是
/// `submodule_dirty_command` 的输出（porcelain v2，`--ignore-submodules=none`）。
pub fn check_update_targets(
    paths: &[String],
    list: &[SubmoduleEntry],
    dirty_status: &[u8],
) -> Result<Vec<PathBuf>, AppError> {
    let targets = validate_paths(paths)?;
    let known: HashSet<&str> = list.iter().map(|entry| entry.path.as_str()).collect();
    if let Some(missing) = paths.iter().find(|path| !known.contains(path.as_str())) {
        return Err(AppError::new(
            "submodule_missing",
            format!("{missing} 不是这个仓库的子模块（或已被移除），未更新。请刷新后重试。"),
        ));
    }
    let conflicted: Vec<&str> = list
        .iter()
        .filter(|entry| entry.state == SubmoduleState::Conflict && paths.contains(&entry.path))
        .map(|entry| entry.path.as_str())
        .collect();
    if !conflicted.is_empty() {
        return Err(AppError::new(
            "submodule_conflict",
            format!("子模块处于合并冲突：{}。请先解决冲突，未更新。", conflicted.join("、")),
        ));
    }
    let status = parse_status(dirty_status)?;
    let dirty: Vec<String> = status
        .files
        .iter()
        .filter(|file| file.submodule.is_some_and(|sub| sub.modified) && paths.contains(&file.path))
        .map(|file| file.path.clone())
        .collect();
    if !dirty.is_empty() {
        return Err(AppError::new(
            "submodule_dirty",
            format!(
                "子模块内有未提交的修改：{}。请先在子模块里提交或临时保存，未更新，也没有覆盖任何文件。",
                dirty.join("、")
            ),
        ));
    }
    Ok(targets)
}

fn validate_paths(paths: &[String]) -> Result<Vec<PathBuf>, AppError> {
    if paths.is_empty() {
        return Err(AppError::new("submodule_missing", "没有选择要更新的子模块。"));
    }
    if paths.len() > MAX_SUBMODULE_PATHS {
        return Err(AppError::new(
            "submodule_missing",
            format!("一次最多更新 {MAX_SUBMODULE_PATHS} 个子模块。"),
        ));
    }
    paths.iter().map(|path| safe_relative(path)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "1111111111111111111111111111111111111111";
    const B: &str = "2222222222222222222222222222222222222222";

    #[test]
    fn parses_every_submodule_state() {
        let text = format!(
            "-{A} libs/uninit\n {A} libs/ok (v1.0)\n+{B} libs/moved (heads/main)\nU0000000000000000000000000000000000000000 libs/clash\n {A} with space (dir) (v2)\n"
        );
        let entries = parse_submodule_status(&text);
        let states: Vec<_> = entries.iter().map(|entry| (entry.path.as_str(), entry.state)).collect();
        assert_eq!(
            states,
            [
                ("libs/uninit", SubmoduleState::Uninitialized),
                ("libs/ok", SubmoduleState::CheckedOut),
                ("libs/moved", SubmoduleState::PointerChanged),
                ("libs/clash", SubmoduleState::Conflict),
                ("with space (dir)", SubmoduleState::CheckedOut),
            ]
        );
        assert_eq!(entries[1].describe.as_deref(), Some("v1.0"));
        assert_eq!(entries[0].describe, None);
        assert_eq!(entries[2].oid, B);
        assert!(parse_submodule_status("garbage\n").is_empty());

        // --cached 给出索引记录的提交：只填到指针不同的条目上。
        let mut entries = entries;
        let cached = parse_submodule_status(&format!("-{A} libs/uninit\n {A} libs/ok\n+{A} libs/moved\n"));
        apply_recorded(&mut entries, cached);
        assert_eq!(entries[2].oid, B);
        assert_eq!(entries[2].recorded_oid.as_deref(), Some(A));
        assert!(entries.iter().enumerate().all(|(index, entry)| index == 2 || entry.recorded_oid.is_none()));
    }

    #[test]
    fn keeps_parentheses_in_submodule_paths_without_a_describe_suffix() {
        let entries = parse_submodule_status(&format!(
            "-{A} libs/shared (demo)\nU{B} libs/merge (demo)\n {A} libs/ready (demo) (heads/main)\n"
        ));
        assert_eq!(entries[0].path, "libs/shared (demo)");
        assert!(entries[0].describe.is_none());
        assert_eq!(entries[1].path, "libs/merge (demo)");
        assert!(entries[1].describe.is_none());
        assert_eq!(entries[2].path, "libs/ready (demo)");
        assert_eq!(entries[2].describe.as_deref(), Some("heads/main"));
    }

    #[test]
    fn unmerged_gitlinks_are_conflicts_even_when_status_says_checked_out() {
        let mut entries = parse_submodule_status(&format!(" {A} libs/lib\n {B} libs/other\n+{A} libs/moved\n"));
        entries[2].recorded_oid = Some(B.to_string());
        let raw = format!(
            "160000 {A} 2\tlibs/lib\x00160000 {B} 3\tlibs/lib\x00100644 {A} 2\tlibs/other\x00160000 {B} 2\tlibs/moved\x00"
        );
        mark_unmerged(&mut entries, raw.as_bytes());
        assert_eq!(entries[0].state, SubmoduleState::Conflict);
        // 同路径的普通文件冲突不算子模块冲突。
        assert_eq!(entries[1].state, SubmoduleState::CheckedOut);
        assert_eq!(entries[2].state, SubmoduleState::Conflict);
        assert_eq!(entries[2].recorded_oid, None);
        mark_unmerged(&mut entries, b"");
    }

    #[test]
    fn recognises_gitlink_diffs_only() {
        let raw = format!(
            "diff --git a/sub b/sub\nindex 1111111..2222222 160000\n--- a/sub\n+++ b/sub\n@@ -1 +1 @@\n-Subproject commit {A}\n+Subproject commit {B}-dirty\n"
        );
        let diff = submodule_diff(raw.as_bytes()).unwrap();
        assert_eq!(diff.old_oid.as_deref(), Some(A));
        assert_eq!(diff.new_oid.as_deref(), Some(B));
        assert!(diff.dirty);
        assert!(submodule_summary(&diff).contains("11111111"));
        let added = format!("diff --git a/s b/s\nnew file mode 160000\nindex 0000000..1111111\n--- /dev/null\n+++ b/s\n@@ -0,0 +1 @@\n+Subproject commit {A}\n");
        let added = submodule_diff(added.as_bytes()).unwrap();
        assert_eq!((added.old_oid, added.new_oid.as_deref()), (None, Some(A)));
        // 普通文件里恰好有这样一行文本，不当作子模块。
        let text = format!("diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-Subproject commit {A}\n+x\n");
        assert!(submodule_diff(text.as_bytes()).is_none());
    }

    #[test]
    fn update_targets_refuse_unknown_conflicted_and_dirty_submodules() {
        let entry =
            |path: &str, state| SubmoduleEntry { path: path.into(), oid: A.into(), state, recorded_oid: None, describe: None };
        let list = vec![
            entry("a", SubmoduleState::Uninitialized),
            entry("b", SubmoduleState::PointerChanged),
            entry("c", SubmoduleState::Conflict),
        ];
        let clean = b"1 .M SC.. 160000 160000 160000 aaa aaa b\0";
        assert_eq!(check_update_targets(&["a".into(), "b".into()], &list, clean).unwrap().len(), 2);
        assert_eq!(check_update_targets(&["x".into()], &list, b"").unwrap_err().code, "submodule_missing");
        assert_eq!(check_update_targets(&["c".into()], &list, b"").unwrap_err().code, "submodule_conflict");
        assert_eq!(check_update_targets(&[], &list, b"").unwrap_err().code, "submodule_missing");
        assert_eq!(check_update_targets(&["../a".into()], &list, b"").unwrap_err().code, "invalid_path");
        let dirty = b"1 .M S.M. 160000 160000 160000 aaa aaa b\0";
        let error = check_update_targets(&["b".into()], &list, dirty).unwrap_err();
        assert_eq!(error.code, "submodule_dirty");
        assert!(error.message.contains('b'));
        // 只有未跟踪文件：不算未提交修改，允许更新。
        let untracked = b"1 .M S..U 160000 160000 160000 aaa aaa b\0";
        assert!(check_update_targets(&["b".into()], &list, untracked).is_ok());
    }
}
