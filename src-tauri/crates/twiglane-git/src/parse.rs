use crate::error::AppError;
use crate::model::{BranchInfo, ChangeKind, FileChange, StatusSnapshot, SubmoduleChange};

pub fn parse_status(bytes: &[u8]) -> Result<StatusSnapshot, AppError> {
    let mut files = Vec::new();
    let branch = visit_status(bytes, |file| {
        files.push(FileChange {
            path: file.path.to_string(),
            original_path: file.original_path.map(str::to_string),
            staged: file.staged,
            unstaged: file.unstaged,
            untracked: file.untracked,
            unmerged: file.unmerged,
            staged_lines: None,
            unstaged_lines: None,
            submodule: file.submodule,
        });
    })?;
    Ok(StatusSnapshot {
        generation: 0,
        branch,
        files,
        credential_note: None,
    })
}

/// The switcher needs counts, not an owned path and FileChange for every file.
#[derive(Debug, Default)]
pub(crate) struct StatusSummary {
    pub branch: BranchInfo,
    pub changed: u32,
    pub staged: u32,
    pub unstaged: u32,
    pub untracked: u32,
    pub conflicted: u32,
}

pub(crate) fn parse_status_summary(bytes: &[u8]) -> Result<StatusSummary, AppError> {
    let mut summary = StatusSummary::default();
    summary.branch = visit_status(bytes, |file| {
        summary.changed += 1;
        summary.staged += u32::from(file.unmerged || file.staged != ChangeKind::None);
        summary.unstaged += u32::from(
            !file.untracked && (file.unmerged || file.unstaged != ChangeKind::None),
        );
        summary.untracked += u32::from(file.untracked);
        summary.conflicted += u32::from(file.unmerged);
    })?;
    Ok(summary)
}

struct StatusFile<'a> {
    path: &'a str,
    original_path: Option<&'a str>,
    staged: ChangeKind,
    unstaged: ChangeKind,
    untracked: bool,
    unmerged: bool,
    submodule: Option<SubmoduleChange>,
}

/// Borrow the process output and visit records without copying or indexing it.
/// Both consumers share validation, including the extra NUL record for renames.
fn visit_status(bytes: &[u8], mut visit: impl FnMut(StatusFile<'_>)) -> Result<BranchInfo, AppError> {
    let text = std::str::from_utf8(bytes).map_err(|_| {
        AppError::new(
            "status_encoding",
            "Git 状态包含无法安全显示的路径，已停止解析且未修改仓库。",
        )
    })?;
    let mut parts = text.split_terminator('\0');
    let mut branch = BranchInfo::default();
    while let Some(record) = parts.next() {
        if record.is_empty() {
            continue;
        }
        if let Some(header) = record.strip_prefix("# ") {
            apply_header(&mut branch, header);
            continue;
        }
        if record.starts_with("2 ") {
            let original = parts.next().ok_or_else(|| {
                AppError::new(
                    "status_parse",
                    "Git 重命名记录不完整，未据此修改仓库。",
                )
            })?;
            visit(parse_rename(record, original)?);
            continue;
        }
        if record.starts_with("1 ") {
            visit(parse_ordinary(record)?);
            continue;
        }
        if let Some(path) = record.strip_prefix("? ") {
            // `--untracked-files=all` 下列出的是文件。目录行不能成为可暂存的变更。
            if path.ends_with('/') {
                continue;
            }
            visit(StatusFile {
                path,
                original_path: None,
                staged: ChangeKind::None,
                unstaged: ChangeKind::None,
                untracked: true,
                unmerged: false,
                submodule: None,
            });
            continue;
        }
        if record.starts_with("! ") {
            continue;
        }
        if record.starts_with("u ") {
            visit(parse_unmerged(record)?);
            continue;
        }
        return Err(AppError::new(
            "status_parse",
            "无法识别 Git 状态记录，未据此修改仓库。",
        ));
    }
    Ok(branch)
}

fn apply_header(branch: &mut BranchInfo, header: &str) {
    if let Some(value) = header.strip_prefix("branch.oid ") {
        if value == "(initial)" {
            branch.unborn = true;
            branch.head_oid = None;
        } else {
            branch.head_oid = Some(value.to_string());
        }
    } else if let Some(value) = header.strip_prefix("branch.head ") {
        if value == "(detached)" {
            branch.detached = true;
            branch.name = None;
        } else {
            branch.name = Some(value.to_string());
        }
    } else if let Some(value) = header.strip_prefix("branch.upstream ") {
        if !value.is_empty() {
            branch.upstream = Some(value.to_string());
        }
    } else if let Some(value) = header.strip_prefix("branch.ab ") {
        let mut pieces = value.split_whitespace();
        branch.ahead = pieces.next().and_then(parse_divergence);
        branch.behind = pieces.next().and_then(parse_divergence);
    }
    branch.live_remote_checked = false;
}

fn parse_ordinary(record: &str) -> Result<StatusFile<'_>, AppError> {
    let (fields, path) = split_fields::<8>(record)?;
    let (staged, unstaged) = xy(fields[1])?;
    Ok(StatusFile {
        path,
        original_path: None,
        staged,
        unstaged,
        untracked: false,
        unmerged: staged == ChangeKind::Unmerged || unstaged == ChangeKind::Unmerged,
        submodule: submodule_field(fields[2], &fields[3..6]),
    })
}

fn parse_rename<'a>(record: &'a str, original: &'a str) -> Result<StatusFile<'a>, AppError> {
    let (fields, path) = split_fields::<9>(record)?;
    let (staged, unstaged) = xy(fields[1])?;
    Ok(StatusFile {
        path,
        original_path: Some(original),
        staged,
        unstaged,
        untracked: false,
        unmerged: false,
        submodule: submodule_field(fields[2], &fields[3..6]),
    })
}

fn parse_unmerged(record: &str) -> Result<StatusFile<'_>, AppError> {
    let (fields, path) = split_fields::<10>(record)?;
    let (staged, unstaged) = xy(fields[1])?;
    Ok(StatusFile {
        path,
        original_path: None,
        staged,
        unstaged,
        untracked: false,
        unmerged: true,
        submodule: submodule_field(fields[2], &fields[3..7]),
    })
}

/// gitlink 的文件模式。
const GITLINK_MODE: &str = "160000";

/// porcelain v2 的 `<sub>` 字段：`N...` 是普通文件；`S<c><m><u>` 是子模块，
/// 三位分别表示指针变化（C）、内部已跟踪文件有修改（M）、内部有未跟踪文件（U）。
/// 子模块目录不存在（例如已删除或尚未检出）时 Git 仍可能给 `N...`，这时靠任一侧模式是
/// 160000 认出它是 gitlink。
fn submodule_field(sub: &str, modes: &[&str]) -> Option<SubmoduleChange> {
    let bytes = sub.as_bytes();
    if bytes.len() == 4 && bytes[0] == b'S' {
        return Some(SubmoduleChange {
            commit_changed: bytes[1] == b'C',
            modified: bytes[2] == b'M',
            untracked: bytes[3] == b'U',
        });
    }
    modes.contains(&GITLINK_MODE).then(SubmoduleChange::default)
}

fn parse_divergence(token: &str) -> Option<u64> {
    let digits = token
        .strip_prefix('+')
        .or_else(|| token.strip_prefix('-'))?;
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn xy(value: &str) -> Result<(ChangeKind, ChangeKind), AppError> {
    let mut chars = value.chars();
    let staged = chars.next();
    let unstaged = chars.next();
    match (staged, unstaged, chars.next()) {
        (Some(staged), Some(unstaged), None) => Ok((
            ChangeKind::from_status_char(staged),
            ChangeKind::from_status_char(unstaged),
        )),
        _ => Err(AppError::new(
            "status_parse",
            "Git 状态标记无法识别，未据此修改仓库。",
        )),
    }
}

fn split_fields<const N: usize>(record: &str) -> Result<([&str; N], &str), AppError> {
    let mut rest = record;
    let mut fields = [""; N];
    for field in &mut fields {
        rest = rest.trim_start();
        let Some((token, tail)) = rest.split_once(' ') else {
            return Err(AppError::new(
                "status_parse",
                "Git 状态记录缺少字段，未据此修改仓库。",
            ));
        };
        *field = token;
        rest = tail;
    }
    let path = rest.trim_start();
    if path.is_empty() {
        return Err(AppError::new(
            "status_parse",
            "Git 状态记录缺少路径，未据此修改仓库。",
        ));
    }
    Ok((fields, path))
}
