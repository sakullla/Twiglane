use std::collections::{HashMap, HashSet};

use sha2::{Digest, Sha256};

use crate::error::AppError;
use crate::git::command::{
    ancestor_command, apply_patch_command, apply_patch_numstat_command,
    export_tree_diff_patch_command, export_worktree_patch_command, format_patch_single_command,
    rev_parse_command, EMPTY_TREE_OID,
};
use crate::git::gate::action_key;
use crate::git::ops::{
    git_failure, repo_key, require_git, safe_relative, Backend,
};
use crate::git::resolve::{
    attach_generation, ensure_no_index_lock, read_status, repo_root, status_in_guard, write_lock,
};
use crate::git::schedule::{internal_request_id, CommandSpec, GitJob, JobKind};
use crate::model::{
    ChangeKind, CommitFileChange, DiffHunk, DiffLine, DiffLineEnding, DiffLineSelection,
    FileChange, LineStat, PatchApplyMode, PatchApplyPreview, PatchApplyResult, PatchExportResult,
    PatchExportSource, PatchFileStat,
};
use crate::redact::redact_error_text;

pub const DIFF_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
pub const DIFF_VIEW_LINE_LIMIT: u32 = 2_000;
/// R7：补丁导出、读取与应用的安全体积上限（4 MiB）。
#[allow(dead_code)]
pub const MAX_PATCH_BYTES: usize = 4 * 1024 * 1024;
#[allow(dead_code)]
const MAX_EXPORT_COMMITS: usize = 100;
// 字节上限不能约束大量空行的对象开销，也不能保护单个超长 DOM 文本节点。
const DIFF_PARSE_LINE_LIMIT: usize = 100_000;
const DIFF_DISPLAY_LINE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHunk {
    pub index: u32,
    pub header: String,
    pub raw: String,
    pub complete: bool,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDiff {
    pub binary: bool,
    pub undecodable: bool,
    pub preamble: String,
    pub hunks: Vec<ParsedHunk>,
    pub additions: u64,
    pub deletions: u64,
    pub truncated: bool,
}

pub fn snapshot_token(raw: &[u8], truncated: bool, path: &str, staged: bool) -> String {
    let mut hasher = Sha256::new();
    hasher.update([u8::from(truncated), u8::from(staged)]);
    hasher.update(path.as_bytes());
    hasher.update(raw);
    hex_encode(hasher.finalize().as_slice())
}

pub fn parse_diff(bytes: &[u8], mut truncated_input: bool) -> Result<ParsedDiff, AppError> {
    if bytes.is_empty() {
        return Ok(ParsedDiff {
            binary: false,
            undecodable: false,
            preamble: String::new(),
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            truncated: truncated_input,
        });
    }
    if bytes.contains(&0) {
        return Ok(ParsedDiff {
            binary: true,
            undecodable: true,
            preamble: String::new(),
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            truncated: truncated_input,
        });
    }
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) if truncated_input && error.error_len().is_none() => {
            // 输出预算可能正好切在多字节字符中间，只舍弃最后未完成的字符。
            std::str::from_utf8(&bytes[..error.valid_up_to()]).expect("validated UTF-8 prefix")
        }
        Err(_) => {
            return Err(AppError::new(
                "diff_encoding",
                "差异包含无法安全显示的内容，已停止读取且未修改仓库。",
            ))
        }
    };
    if is_binary_diff(text) {
        return Ok(ParsedDiff {
            binary: true,
            undecodable: false,
            preamble: String::new(),
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            truncated: truncated_input,
        });
    }
    let mut lines: Vec<&str> = text
        .split_inclusive('\n')
        .take(DIFF_PARSE_LINE_LIMIT + 1)
        .collect();
    if lines.len() > DIFF_PARSE_LINE_LIMIT {
        lines.truncate(DIFF_PARSE_LINE_LIMIT);
        truncated_input = true;
    }
    let hunk_at = lines.iter().position(|line| line.starts_with("@@"));
    let (preamble_lines, hunk_lines) = match hunk_at {
        Some(index) => (&lines[..index], &lines[index..]),
        None => (lines.as_slice(), &[][..]),
    };
    let preamble = contiguous_slice(text, preamble_lines).to_owned();
    let mut hunks = Vec::new();
    let mut cursor = 0;
    let mut clipped = preamble_lines
        .iter()
        .any(|line| line.len() > DIFF_DISPLAY_LINE_BYTES);
    while cursor < hunk_lines.len() {
        let end = hunk_lines[cursor + 1..]
            .iter()
            .position(|line| line.starts_with("@@"))
            .map(|offset| cursor + 1 + offset)
            .unwrap_or(hunk_lines.len());
        let raw = contiguous_slice(text, &hunk_lines[cursor..end]).to_owned();
        let full_header = hunk_lines[cursor].trim_end_matches(['\n', '\r']);
        let header = display_text(full_header);
        let last = end == hunk_lines.len();
        let oversized = hunk_lines[cursor..end]
            .iter()
            .any(|line| line.trim_end_matches(['\n', '\r']).len() > DIFF_DISPLAY_LINE_BYTES);
        clipped |= oversized;
        let complete = !oversized
            && hunk_is_complete(&header, &hunk_lines[cursor..end], truncated_input && last);
        let display = hunk_display_lines(hunks.len() as u32, &header, &hunk_lines[cursor..end]);
        hunks.push(ParsedHunk {
            index: hunks.len() as u32,
            header,
            raw,
            complete,
            lines: display,
        });
        cursor = end;
    }
    let (additions, deletions) = count_changes(&hunks);
    Ok(ParsedDiff {
        binary: false,
        undecodable: false,
        preamble,
        hunks,
        additions,
        deletions,
        truncated: truncated_input || clipped,
    })
}

/// 「按文本查看」：把 `git diff --text` 的输出当作只读文本解析。NUL 显示成 ␀，
/// 无法解码的字节按 UTF-8 替换字符显示。显示文本已经不是原始字节，所有代码块都不可暂存。
pub fn parse_diff_as_text(bytes: &[u8], truncated_input: bool) -> Result<ParsedDiff, AppError> {
    let text = String::from_utf8_lossy(bytes).replace('\0', "\u{2400}");
    let mut parsed = parse_diff(text.as_bytes(), truncated_input)?;
    for hunk in &mut parsed.hunks {
        hunk.complete = false;
    }
    Ok(parsed)
}

pub fn build_patch(parsed: &ParsedDiff, indexes: &[u32]) -> Result<Vec<u8>, AppError> {
    if parsed.binary || parsed.undecodable {
        return Err(AppError::new(
            "not_text",
            "二进制或无法解码的文件不能按代码块暂存。可以暂存整个文件。",
        ));
    }
    if indexes.is_empty() {
        return Err(AppError::new(
            "empty_hunks",
            "没有选中的代码块，未修改暂存区。",
        ));
    }
    if indexes.len() > 500 {
        return Err(AppError::new(
            "too_many_hunks",
            "一次选择的代码块过多，未修改暂存区。",
        ));
    }
    let mut ordered = indexes.to_vec();
    ordered.sort_unstable();
    if ordered.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(AppError::new(
            "duplicate_hunk",
            "代码块选择重复，未修改暂存区。",
        ));
    }
    let mut patch = parsed.preamble.clone();
    if !patch.is_empty() && !patch.ends_with('\n') {
        patch.push('\n');
    }
    for index in ordered {
        let hunk = parsed
            .hunks
            .iter()
            .find(|hunk| hunk.index == index)
            .ok_or_else(|| {
                AppError::new("hunk_missing", "所选代码块已不在当前差异中，未修改暂存区。")
            })?;
        if !hunk.complete {
            return Err(AppError::new(
                "truncated_hunk",
                "这个代码块不完整，不能部分暂存。请暂存整个文件，或加载完整差异后再试。",
            ));
        }
        patch.push_str(&hunk.raw);
        if !patch.ends_with('\n') {
            patch.push('\n');
        }
    }
    Ok(patch.into_bytes())
}

/// 一次行级操作最多 500 行，与按块暂存的限制一致。
pub const MAX_LINE_PICKS: usize = 500;

/// 让「逐行写入」不再等于「只写选中的行」的文件头语义：文件的新增/删除、重命名、拷贝、
/// 权限或类型变化。遇到这些必须拒绝行级操作，保留整文件与按块入口。
const HEADER_BLOCKERS: [&str; 9] = [
    "new file mode",
    "deleted file mode",
    "old mode",
    "new mode",
    "rename from",
    "rename to",
    "copy from",
    "copy to",
    "similarity index",
];

fn unsupported_line_patch(reason: &str) -> AppError {
    AppError::new(
        "line_patch_unsupported",
        format!(
            "这个改动里有{reason}，逐行写入会改变文件本身的语义，已拒绝。可以按块或整个文件暂存。"
        ),
    )
}

fn header_blocker(preamble: &str) -> Option<&'static str> {
    for line in preamble.lines() {
        let text = line.trim_end_matches('\r');
        for marker in HEADER_BLOCKERS {
            if text.starts_with(marker) {
                return Some(marker);
            }
        }
    }
    None
}

/// 块内出现两行完全相同的身份时无法确定要写哪一行：宁可拒绝，也不猜。
fn hunk_has_duplicate_identity(hunk: &ParsedHunk) -> bool {
    let mut seen = HashSet::new();
    for line in &hunk.lines {
        if line.kind != "add" && line.kind != "del" {
            continue;
        }
        if !seen.insert((line.kind.as_str(), line.old_no, line.new_no)) {
            return true;
        }
    }
    false
}

/// 找出命中这一行的选择。行身份由 kind + oldNo + newNo 组成，前端统一与并排视图共用同一份。
fn take_pick(
    picks: &[DiffLineSelection],
    matched: &mut [bool],
    hunk_index: u32,
    line: &DiffLine,
) -> Option<usize> {
    let mut found = None;
    for (index, pick) in picks.iter().enumerate() {
        if pick.hunk_index != hunk_index || pick.kind != line.kind {
            continue;
        }
        if pick.old_no == line.old_no && pick.new_no == line.new_no {
            found = Some(index);
            break;
        }
    }
    if let Some(index) = found {
        matched[index] = true;
    }
    found
}

/// 逐行补丁：只写选中的新增/删除行，其余行保持原样。
///
/// 暂存（reverse=false）时未选的删除行转为上下文、未选的新增行省略；取消暂存
/// （reverse=true，输入是 staged 侧差异）时镜像处理：未选的新增行是上下文，未选的删除行省略。
/// 每个块重算 old/new 的起点与行数，行内字节与上下文一律沿用原始差异。
pub fn build_line_patch(
    parsed: &ParsedDiff,
    picks: &[DiffLineSelection],
    reverse: bool,
) -> Result<Vec<u8>, AppError> {
    if parsed.binary || parsed.undecodable {
        return Err(AppError::new(
            "not_text",
            "二进制或无法解码的文件不能按行暂存。可以暂存整个文件。",
        ));
    }
    if picks.is_empty() {
        return Err(AppError::new(
            "empty_lines",
            "没有选中的行，未修改暂存区。",
        ));
    }
    if picks.len() > MAX_LINE_PICKS {
        return Err(AppError::new(
            "too_many_lines",
            "一次选择的行过多，未修改暂存区。",
        ));
    }
    if parsed.preamble.trim().is_empty() || !parsed.preamble.contains("diff --git ") {
        return Err(unsupported_line_patch("缺失的文件头"));
    }
    if let Some(marker) = header_blocker(&parsed.preamble) {
        return Err(unsupported_line_patch(marker));
    }
    let mut seen = HashSet::new();
    for pick in picks {
        if pick.kind != "add" && pick.kind != "del" {
            return Err(AppError::new(
                "line_not_selectable",
                "只有新增行和删除行能单独暂存。上下文行、块标题和「没有换行」标记不可选。",
            ));
        }
        if !seen.insert((pick.hunk_index, pick.kind.clone(), pick.old_no, pick.new_no)) {
            return Err(AppError::new(
                "duplicate_line",
                "同一行被选择了多次，未修改暂存区。",
            ));
        }
    }
    let mut patch = parsed.preamble.clone();
    if !patch.ends_with('\n') {
        patch.push('\n');
    }
    let mut matched = vec![false; picks.len()];
    // 结果文件相对索引的位移：只有真正写进补丁的块才改变后面的行号。
    let mut delta: i64 = 0;
    for hunk in &parsed.hunks {
        if !picks.iter().any(|pick| pick.hunk_index == hunk.index) {
            continue;
        }
        if !hunk.complete {
            return Err(AppError::new(
                "truncated_hunk",
                "这个代码块不完整，不能按行暂存。请暂存整个文件，或加载完整差异后再试。",
            ));
        }
        if hunk_has_duplicate_identity(hunk) {
            return Err(AppError::new(
                "ambiguous_line",
                "这个代码块里有两行身份完全相同，无法确定要写哪一行。请改用按块暂存。",
            ));
        }
        let Some((old_start, _, new_start, _)) = parse_hunk_header(&hunk.header) else {
            return Err(unsupported_line_patch("无法解析的代码块标题"));
        };
        let raw_lines = split_keep(&hunk.raw);
        if raw_lines.len() != hunk.lines.len() {
            return Err(unsupported_line_patch("无法解析的代码块内容"));
        }
        if hunk
            .lines
            .iter()
            .skip(1)
            .any(|line| line.kind == "nonewline")
        {
            return Err(AppError::new(
                "line_patch_no_newline",
                "这个代码块里有「没有换行」标记，逐行写入会改变文件末尾的语义。请按块或整个文件暂存。",
            ));
        }
        // 索引侧的行号：暂存看旧侧（索引 → 工作区），取消暂存看新侧（HEAD → 索引）。
        let mut cursor = if reverse {
            new_start.max(1)
        } else {
            old_start.max(1)
        };
        let mut body: Vec<(char, &str, u32)> = Vec::new();
        for (line, raw) in hunk.lines.iter().skip(1).zip(raw_lines.iter().skip(1)) {
            let raw: &str = raw;
            let first = raw.as_bytes().first().copied().unwrap_or(0);
            if !matches!(first, b' ' | b'+' | b'-') || !raw.ends_with('\n') {
                return Err(unsupported_line_patch("无法逐行表达的行尾"));
            }
            match line.kind.as_str() {
                "context" => {
                    body.push((' ', raw, cursor));
                    cursor = cursor.saturating_add(1);
                }
                "add" => {
                    let picked = take_pick(picks, &mut matched, hunk.index, line).is_some();
                    if reverse {
                        // 取消暂存：新增行本来就在索引里，未选的必须留成上下文。
                        body.push((if picked { '+' } else { ' ' }, raw, cursor));
                        cursor = cursor.saturating_add(1);
                    } else if picked {
                        body.push(('+', raw, cursor));
                    }
                    // 未选的新增行：省略，索引里本来也没有这一行。
                }
                "del" => {
                    let picked = take_pick(picks, &mut matched, hunk.index, line).is_some();
                    if reverse {
                        if picked {
                            body.push(('-', raw, cursor));
                        }
                        // 未选的删除行：省略，不能把 HEAD 的内容塞回索引。
                    } else {
                        // 未选的删除行：索引里还在，转成上下文。
                        body.push((if picked { '-' } else { ' ' }, raw, cursor));
                        cursor = cursor.saturating_add(1);
                    }
                }
                _ => return Err(unsupported_line_patch("无法逐行表达的行类型")),
            }
        }
        if body.is_empty() {
            continue;
        }
        let consumes_index = |marker: char| match marker {
            ' ' => true,
            '-' => !reverse,
            '+' => reverse,
            _ => false,
        };
        let base = body
            .iter()
            .find(|(marker, _, _)| consumes_index(*marker))
            .map(|(_, _, position)| *position)
            .unwrap_or_else(|| body[0].2);
        let old_count = body.iter().filter(|(marker, _, _)| *marker != '+').count() as u32;
        let new_count = body.iter().filter(|(marker, _, _)| *marker != '-').count() as u32;
        // 旧侧没有行时 Git 的写法是「在第 base-1 行之后插入」，例如空文件新增块 @@ -0,0 +1,N @@。
        let old_start_out = if old_count == 0 {
            base.saturating_sub(1)
        } else {
            base
        };
        let new_start_out = (i64::from(base) + delta).max(0) as u32;
        patch.push_str(&format!(
            "@@ -{old_start_out},{old_count} +{new_start_out},{new_count} @@"
        ));
        if let Some((at, _)) = hunk.header.match_indices("@@").nth(1) {
            let suffix = hunk.header[at + 2..].trim();
            if !suffix.is_empty() {
                patch.push(' ');
                patch.push_str(suffix);
            }
        }
        patch.push('\n');
        for (marker, raw, _) in &body {
            patch.push(*marker);
            patch.push_str(&raw[1..]);
        }
        delta += i64::from(new_count) - i64::from(old_count);
    }
    if matched.iter().any(|flag| !flag) {
        return Err(AppError::new(
            "line_missing",
            "所选行已不在当前差异中，未修改暂存区。",
        ));
    }
    Ok(patch.into_bytes())
}

pub fn view_lines(
    parsed: &ParsedDiff,
    offset: u32,
    limit: u32,
) -> (Vec<DiffLine>, Vec<DiffHunk>, u32) {
    let meta = || {
        parsed
            .preamble
            .split_inclusive('\n')
            .map(|line| line.trim_end_matches(['\n', '\r']))
            .filter(|line| !line.is_empty())
    };
    let meta_count = meta().count() as u32;
    let total = meta_count
        + parsed
            .hunks
            .iter()
            .map(|hunk| hunk.lines.len() as u32)
            .sum::<u32>();
    let limit = if limit == 0 {
        DIFF_VIEW_LINE_LIMIT
    } else {
        limit.min(DIFF_VIEW_LINE_LIMIT)
    };
    let offset = offset.min(total);
    let end = offset.saturating_add(limit).min(total);
    // 只克隆当前页：完整文件预览可能有数万行，不能每次续读都复制整份文本。
    let mut window = Vec::with_capacity((end - offset) as usize);
    if offset < meta_count {
        for text in meta().skip(offset as usize).take((end - offset) as usize) {
            window.push(DiffLine {
                kind: "meta".to_string(),
                text: display_text(text),
                old_no: None,
                new_no: None,
                hunk_index: None,
                eol: None,
            });
        }
    }
    let mut visible = Vec::new();
    let mut start = meta_count;
    for hunk in &parsed.hunks {
        if start >= end {
            break;
        }
        let hunk_end = start + hunk.lines.len() as u32;
        if hunk_end > offset {
            let visible_start = start.max(offset);
            let visible_end = hunk_end.min(end);
            window.extend(
                hunk.lines[(visible_start - start) as usize..(visible_end - start) as usize]
                    .iter()
                    .cloned(),
            );
            visible.push(DiffHunk {
                index: hunk.index,
                header: hunk.header.clone(),
                complete: hunk.complete,
                stageable: hunk.complete && !parsed.binary,
                start_line: visible_start - offset,
                line_count: visible_end - visible_start,
            });
        }
        start = hunk_end;
    }
    (window, visible, total)
}

pub fn first_file_diff(bytes: &[u8]) -> &[u8] {
    let marker = b"\ndiff --git ";
    if let Some(index) = bytes
        .windows(marker.len())
        .position(|window| window == marker)
    {
        if index > 0 {
            return &bytes[..index + 1];
        }
    }
    bytes
}

pub fn parse_numstat(bytes: &[u8]) -> Option<(Option<u64>, Option<u64>)> {
    let end = bytes
        .iter()
        .position(|byte| *byte == 0 || *byte == b'\n')
        .unwrap_or(bytes.len());
    let line = String::from_utf8_lossy(&bytes[..end]);
    let mut parts = line.split('\t');
    let added = parts.next()?;
    let deleted = parts.next()?;
    Some((parse_stat(added), parse_stat(deleted)))
}

fn parse_stat(token: &str) -> Option<u64> {
    if token == "-" {
        return None;
    }
    token.parse().ok()
}

fn display_text(text: &str) -> String {
    if text.len() <= DIFF_DISPLAY_LINE_BYTES {
        return text.to_string();
    }
    let mut end = DIFF_DISPLAY_LINE_BYTES - "…".len();
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

fn is_binary_diff(text: &str) -> bool {
    // 二进制标记只在文件头里有效，正文中的同名文字仍是文本；不复制整份补丁做小写转换。
    text.lines()
        .take_while(|line| !line.starts_with("@@"))
        .any(|line| {
            line == "GIT binary patch"
                || line
                    .get(..11)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("binary file"))
        })
}

fn hunk_is_complete(header: &str, lines: &[&str], truncated_tail: bool) -> bool {
    let Some((_, old_count, _, new_count)) = parse_hunk_header(header) else {
        return false;
    };
    if truncated_tail && lines.last().is_some_and(|line| !line.ends_with('\n')) {
        return false;
    }
    let (old_seen, new_seen) = body_counts(&lines[1..]);
    old_seen == old_count && new_seen == new_count
}

fn body_counts(lines: &[&str]) -> (u32, u32) {
    let mut old_seen = 0_u32;
    let mut new_seen = 0_u32;
    for line in lines {
        let body = line.trim_end_matches(['\n', '\r']);
        if body.starts_with('\\') {
            continue;
        }
        // Preamble file headers are not in the hunk body. A leading '+' or '-' is the marker,
        // so "+++ ..." and "--- ..." are added or deleted lines.
        if body.starts_with('+') {
            new_seen = new_seen.saturating_add(1);
        } else if body.starts_with('-') {
            old_seen = old_seen.saturating_add(1);
        } else if body.starts_with(' ') || body.is_empty() {
            old_seen = old_seen.saturating_add(1);
            new_seen = new_seen.saturating_add(1);
        } else {
            return (u32::MAX, u32::MAX);
        }
    }
    (old_seen, new_seen)
}

/// 检测行尾类型：仅 CRLF 与单独 CR 需要标注，普通 LF 省略以节省内存与序列化开销。
fn detect_eol(line: &str) -> Option<DiffLineEnding> {
    if line.ends_with("\r\n") {
        Some(DiffLineEnding::Crlf)
    } else if line.ends_with('\r') {
        Some(DiffLineEnding::Cr)
    } else {
        None
    }
}

/// 从原始 text 直接切片连续行，避免 Vec<&str>::concat 的逐行拷贝与多次扩容。
fn contiguous_slice<'a>(base: &'a str, slice: &[&str]) -> &'a str {
    let (Some(first), Some(last)) = (slice.first(), slice.last()) else {
        return "";
    };
    let start = first.as_ptr() as usize - base.as_ptr() as usize;
    let end = (last.as_ptr() as usize - base.as_ptr() as usize) + last.len();
    &base[start..end]
}

fn hunk_display_lines(index: u32, header: &str, lines: &[&str]) -> Vec<DiffLine> {
    let mut display = Vec::with_capacity(lines.len());
    display.push(DiffLine {
        kind: "hunk".to_string(),
        text: header.to_string(),
        old_no: None,
        new_no: None,
        hunk_index: Some(index),
        eol: None,
    });
    let (mut old_no, mut new_no) = parse_hunk_header(header)
        .map(|(old_start, _, new_start, _)| (old_start, new_start))
        .unwrap_or((0, 0));
    for line in lines.iter().skip(1) {
        let eol = detect_eol(line);
        let body = line.trim_end_matches(['\n', '\r']);
        if body.starts_with('\\') {
            display.push(DiffLine {
                kind: "nonewline".to_string(),
                text: display_text(body),
                old_no: None,
                new_no: None,
                hunk_index: Some(index),
                eol: None,
            });
            continue;
        }
        if body.starts_with('+') {
            let current = new_no;
            new_no = new_no.saturating_add(1);
            display.push(DiffLine {
                kind: "add".to_string(),
                text: display_text(body),
                old_no: None,
                new_no: Some(current),
                hunk_index: Some(index),
                eol,
            });
        } else if body.starts_with('-') {
            let current = old_no;
            old_no = old_no.saturating_add(1);
            display.push(DiffLine {
                kind: "del".to_string(),
                text: display_text(body),
                old_no: Some(current),
                new_no: None,
                hunk_index: Some(index),
                eol,
            });
        } else {
            let current_old = old_no;
            let current_new = new_no;
            old_no = old_no.saturating_add(1);
            new_no = new_no.saturating_add(1);
            display.push(DiffLine {
                kind: "context".to_string(),
                text: display_text(body),
                old_no: Some(current_old),
                new_no: Some(current_new),
                hunk_index: Some(index),
                eol,
            });
        }
    }
    display
}

fn parse_hunk_header(header: &str) -> Option<(u32, u32, u32, u32)> {
    let rest = header.strip_prefix("@@ ")?;
    let (ranges, _) = rest.split_once(" @@")?;
    let mut parts = ranges.split_whitespace();
    let old = parts.next()?;
    let new = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let (old_start, old_count) = parse_range(old.strip_prefix('-')?)?;
    let (new_start, new_count) = parse_range(new.strip_prefix('+')?)?;
    Some((old_start, old_count, new_start, new_count))
}

fn parse_range(token: &str) -> Option<(u32, u32)> {
    if let Some((start, count)) = token.split_once(',') {
        Some((start.parse().ok()?, count.parse().ok()?))
    } else {
        Some((token.parse().ok()?, 1))
    }
}

fn count_changes(hunks: &[ParsedHunk]) -> (u64, u64) {
    let mut additions = 0_u64;
    let mut deletions = 0_u64;
    for hunk in hunks {
        for line in &hunk.lines {
            if line.kind == "add" {
                additions += 1;
            } else if line.kind == "del" {
                deletions += 1;
            }
        }
    }
    (additions, deletions)
}

fn split_keep(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut rest = text;
    while let Some(index) = rest.find('\n') {
        lines.push(&rest[..index + 1]);
        rest = &rest[index + 1..];
    }
    if !rest.is_empty() {
        lines.push(rest);
    }
    lines
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NumstatEntry {
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub path: String,
}

/// 解析 `git diff --numstat -z`。普通记录是 `added\tdeleted\tpath\0`，
/// 重命名是 `added\tdeleted\t\0old\0new\0`，计数记在新路径上。二进制两侧都是 `-`。
pub fn parse_numstat_list(bytes: &[u8]) -> Vec<NumstatEntry> {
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
    let mut entries = Vec::new();
    let mut index = 0;
    while index < parts.len() {
        let record = parts[index];
        if record.is_empty() {
            index += 1;
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let mut fields = text.split('\t');
        let (Some(added), Some(deleted)) = (fields.next(), fields.next()) else {
            index += 1;
            continue;
        };
        let mut path = fields.next().unwrap_or("").to_string();
        for extra in fields {
            path.push('\t');
            path.push_str(extra);
        }
        let additions = parse_stat(added);
        let deletions = parse_stat(deleted);
        if path.is_empty() {
            if index + 2 >= parts.len() {
                break;
            }
            let new_path = String::from_utf8_lossy(parts[index + 2]).into_owned();
            if !new_path.is_empty() {
                entries.push(NumstatEntry {
                    additions,
                    deletions,
                    path: new_path,
                });
            }
            index += 3;
        } else {
            entries.push(NumstatEntry {
                additions,
                deletions,
                path,
            });
            index += 1;
        }
    }
    entries
}

pub fn numstat_map(entries: Vec<NumstatEntry>) -> HashMap<String, LineStat> {
    let mut map = HashMap::new();
    for entry in entries {
        let stat = match (entry.additions, entry.deletions) {
            (Some(additions), Some(deletions)) => LineStat {
                additions: Some(additions),
                deletions: Some(deletions),
                old_size: None,
                new_size: None,
            },
            _ => LineStat {
                additions: None,
                deletions: None,
                old_size: None,
                new_size: None,
            },
        };
        map.insert(entry.path, stat);
    }
    map
}

/// 空文件 0 行；以换行结尾时换行数就是行数，否则还要算上最后一行。
#[cfg(test)]
pub fn count_text_lines(bytes: &[u8]) -> u64 {
    if bytes.is_empty() {
        return 0;
    }
    let newlines = bytes.iter().filter(|byte| **byte == b'\n').count() as u64;
    if bytes.last() == Some(&b'\n') {
        newlines
    } else {
        newlines + 1
    }
}

/// Git 把前 8000 字节里的 NUL 当成二进制。二进制两侧计数都空着，不能写成 0。
#[cfg(test)]
pub fn line_stat_of_bytes(bytes: &[u8]) -> LineStat {
    let window = &bytes[..bytes.len().min(8000)];
    if window.contains(&0) {
        LineStat {
            additions: None,
            deletions: None,
            old_size: None,
            new_size: None,
        }
    } else {
        LineStat {
            additions: Some(count_text_lines(bytes)),
            deletions: Some(0),
            old_size: None,
            new_size: None,
        }
    }
}

pub fn assign_worktree_numstat(
    files: &mut [FileChange],
    staged: &HashMap<String, LineStat>,
    unstaged: &HashMap<String, LineStat>,
) {
    for file in files {
        if file.untracked {
            continue;
        }
        if file.unmerged || file.staged != ChangeKind::None {
            if let Some(stat) = staged.get(&file.path) {
                file.staged_lines = Some(*stat);
            }
        }
        if file.unmerged || file.unstaged != ChangeKind::None {
            if let Some(stat) = unstaged.get(&file.path) {
                file.unstaged_lines = Some(*stat);
            }
        }
    }
}

pub fn apply_commit_numstat(files: &mut [CommitFileChange], stats: &HashMap<String, LineStat>) {
    for file in files.iter_mut() {
        match stats.get(&file.path) {
            Some(stat) if stat.additions.is_none() || stat.deletions.is_none() => {
                file.binary = true;
                file.additions = None;
                file.deletions = None;
            }
            Some(stat) => {
                file.binary = false;
                file.additions = stat.additions;
                file.deletions = stat.deletions;
            }
            None => {
                file.binary = false;
                file.additions = None;
                file.deletions = None;
            }
        }
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// R7：校验补丁文本大小（≤ 4 MiB）、基础格式以及头路径安全（拦截路径穿越 `..`、绝对路径与 `.git` 目标）。
/// 按 Unified Diff 的 `@@ -old +new @@` 块计数跟踪 hunk 状态，仅在 hunk 外校验文件头，
/// 避免把 hunk 内删除 `-- /path`（呈现为 `--- /path`）或新增 `++ /path`（呈现为 `+++ /path`）误判为文件头；
/// 同时完整解码 Git C 引号八进制转义（如 `\056\056`）防止绕过。
#[allow(dead_code)]
pub fn validate_patch_text(patch_text: &str) -> Result<(), AppError> {
    if patch_text.trim().is_empty() {
        return Err(AppError::new("patch_empty", "补丁内容为空，未执行操作。"));
    }
    if patch_text.len() > MAX_PATCH_BYTES {
        return Err(AppError::new(
            "patch_too_large",
            "补丁体积超过 4 MiB 上限，已拒绝读取或应用。",
        ));
    }
    if patch_text.contains('\0') {
        return Err(AppError::new(
            "patch_invalid",
            "补丁包含非法空字节，已拒绝应用。",
        ));
    }
    let mut has_git_diff = false;
    let mut has_minus_header = false;
    let mut has_plus_header = false;
    let mut old_rem: u32 = 0;
    let mut new_rem: u32 = 0;

    for raw_line in patch_text.lines() {
        let line = raw_line.trim_end_matches('\r');
        if old_rem > 0 || new_rem > 0 {
            if line.starts_with('\\') {
                continue;
            }
            if line.starts_with(' ') || line.is_empty() {
                old_rem = old_rem.saturating_sub(1);
                new_rem = new_rem.saturating_sub(1);
                continue;
            }
            if line.starts_with('-') {
                old_rem = old_rem.saturating_sub(1);
                continue;
            }
            if line.starts_with('+') {
                new_rem = new_rem.saturating_sub(1);
                continue;
            }
            // 非 hunk 正文行提前结束当前块，回落到块外头解析。
            old_rem = 0;
            new_rem = 0;
        }

        if line.starts_with("@@ ") {
            if let Some((_, old_count, _, new_count)) = parse_hunk_header(line) {
                old_rem = old_count;
                new_rem = new_count;
                continue;
            }
        }
        if let Some(rest) = line.strip_prefix("diff --git ") {
            has_git_diff = true;
            for token in split_diff_git_paths(rest)? {
                validate_patch_header_path(&token, true)?;
            }
        } else if let Some(rest) = line.strip_prefix("--- ") {
            let candidate = rest.split('\t').next().unwrap_or(rest).trim();
            if candidate != "/dev/null" && candidate != "dev/null" && !candidate.is_empty() {
                has_minus_header = true;
                validate_patch_header_path(candidate, true)?;
            } else {
                has_minus_header = true;
            }
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            let candidate = rest.split('\t').next().unwrap_or(rest).trim();
            if candidate != "/dev/null" && candidate != "dev/null" && !candidate.is_empty() {
                has_plus_header = true;
                validate_patch_header_path(candidate, true)?;
            } else {
                has_plus_header = true;
            }
        } else if let Some(rest) = line
            .strip_prefix("rename from ")
            .or_else(|| line.strip_prefix("rename to "))
            .or_else(|| line.strip_prefix("copy from "))
            .or_else(|| line.strip_prefix("copy to "))
        {
            validate_patch_header_path(rest.trim(), false)?;
        }
    }
    if !has_git_diff && !(has_minus_header && has_plus_header) {
        return Err(AppError::new(
            "patch_invalid",
            "无法识别的补丁格式，请提供标准的 Unified Diff 或 Git 补丁。",
        ));
    }
    Ok(())
}

fn split_diff_git_paths(rest: &str) -> Result<Vec<String>, AppError> {
    let mut tokens = Vec::new();
    let bytes = rest.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b'"' {
            let start = i;
            i += 1;
            let mut closed = false;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 1;
                    if i >= bytes.len() {
                        return Err(AppError::new(
                            "patch_invalid",
                            "补丁头路径引号转义不完整，已拒绝应用。",
                        ));
                    }
                    i += 1;
                } else if bytes[i] == b'"' {
                    i += 1;
                    closed = true;
                    break;
                } else {
                    i += 1;
                }
            }
            if !closed {
                return Err(AppError::new(
                    "patch_invalid",
                    "补丁头路径引号未闭合，已拒绝应用。",
                ));
            }
            tokens.push(rest[start..i].to_string());
        } else {
            let start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            tokens.push(rest[start..i].to_string());
        }
    }
    Ok(tokens)
}

/// 解码 Git C-style 引号路径，完整支持 1–3 位八进制转义（如 `\056\056` -> `..`）与常规转义。
fn decode_git_c_quoted(inner: &str) -> Result<String, AppError> {
    let bytes = inner.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 1;
            if i >= bytes.len() {
                return Err(AppError::new(
                    "patch_invalid",
                    "补丁路径转义不完整，已拒绝应用。",
                ));
            }
            let escaped = bytes[i];
            if (b'0'..=b'7').contains(&escaped) {
                let mut val: u16 = 0;
                let mut digits = 0;
                while i < bytes.len() && digits < 3 && (b'0'..=b'7').contains(&bytes[i]) {
                    val = val * 8 + u16::from(bytes[i] - b'0');
                    i += 1;
                    digits += 1;
                }
                if val == 0 || val > 255 {
                    return Err(AppError::new(
                        "patch_path_traversal",
                        "补丁包含非法八进制路径转义，已安全拦截，未修改仓库。",
                    ));
                }
                out.push(val as u8);
            } else {
                let decoded = match escaped {
                    b'a' => 0x07,
                    b'b' => 0x08,
                    b't' => b'\t',
                    b'n' => b'\n',
                    b'v' => 0x0b,
                    b'f' => 0x0c,
                    b'r' => b'\r',
                    b'"' => b'"',
                    b'\\' => b'\\',
                    other => other,
                };
                out.push(decoded);
                i += 1;
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    if out.iter().any(|&b| b == 0 || b == b'\n' || b == b'\r') {
        return Err(AppError::new(
            "patch_path_traversal",
            "补丁包含非法控制字符路径，已安全拦截，未修改仓库。",
        ));
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

fn unquote_patch_path(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        decode_git_c_quoted(&trimmed[1..trimmed.len() - 1])
    } else {
        Ok(trimmed.to_string())
    }
}

fn has_windows_drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn validate_patch_header_path(raw: &str, strip_ab: bool) -> Result<(), AppError> {
    let unquoted = unquote_patch_path(raw)?;
    if unquoted.is_empty() {
        return Err(AppError::new(
            "patch_path_traversal",
            "补丁包含空路径，已安全拦截，未修改仓库。",
        ));
    }
    if unquoted.starts_with('/')
        || unquoted.starts_with('\\')
        || has_windows_drive_prefix(&unquoted)
    {
        return Err(AppError::new(
            "patch_path_traversal",
            "补丁包含绝对路径，已安全拦截，未修改仓库。",
        ));
    }
    let stripped = if strip_ab {
        unquoted
            .strip_prefix("a/")
            .or_else(|| unquoted.strip_prefix("b/"))
            .or_else(|| unquoted.strip_prefix("a\\"))
            .or_else(|| unquoted.strip_prefix("b\\"))
            .unwrap_or(&unquoted)
    } else {
        unquoted.as_str()
    };
    if stripped.is_empty()
        || stripped.starts_with('/')
        || stripped.starts_with('\\')
        || has_windows_drive_prefix(stripped)
    {
        return Err(AppError::new(
            "patch_path_traversal",
            "补丁包含绝对路径，已安全拦截，未修改仓库。",
        ));
    }
    for segment in stripped.split(['/', '\\']) {
        if segment == ".." || segment.eq_ignore_ascii_case(".git") {
            return Err(AppError::new(
                "patch_path_traversal",
                "补丁包含越界路径（..）或 .git 目标，已安全拦截，未修改仓库。",
            ));
        }
    }
    Ok(())
}

/// R7：从当前工作区改动或指定提交导出标准 `.patch` 文本（上限 4 MiB）。
#[allow(dead_code)]
pub async fn export_patch(
    backend: &Backend,
    path: &str,
    source: &PatchExportSource,
    generation: u64,
    request_id: u64,
) -> Result<PatchExportResult, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let mut current_gen = snapshot.generation;
    let key = repo_key(&root);

    match source {
        PatchExportSource::Worktree { paths, staged_only } => {
            let mut rel_paths = Vec::with_capacity(paths.len());
            for raw in paths {
                rel_paths.push(safe_relative(raw)?);
            }
            let (program, args) = export_worktree_patch_command(
                &git.path,
                &root,
                *staged_only,
                !snapshot.branch.unborn,
                &rel_paths,
            );
            let scheduled = backend
                .scheduler
                .execute(GitJob {
                    repo_key: key,
                    kind: JobKind::Read,
                    request_id: internal_request_id(),
                    generation: current_gen,
                    program,
                    args,
                    stdin: None,
                    truncate_stdout: true,
                    output_limit: Some(MAX_PATCH_BYTES + 1),
                    env: Vec::new(),
                })
                .await?;
            current_gen = scheduled.generation;
            if scheduled.output.stdout_truncated || scheduled.output.stdout.len() > MAX_PATCH_BYTES
            {
                return Err(AppError::new(
                    "patch_too_large",
                    "导出的补丁体积超过 4 MiB 上限，请缩小导出文件范围。",
                )
                .with_generation(current_gen));
            }
            if scheduled.output.exit_code != 0 {
                return Err(git_failure(
                    "patch_export_failed",
                    &scheduled.output,
                    "无法导出工作区改动补丁。",
                )
                .with_generation(current_gen));
            }
            let patch_text = String::from_utf8(scheduled.output.stdout).map_err(|_| {
                AppError::new(
                    "patch_encoding",
                    "补丁包含无法以 UTF-8 表示的内容，导出已停止。",
                )
                .with_generation(current_gen)
            })?;
            if patch_text.trim().is_empty() {
                return Err(AppError::new(
                    "patch_empty",
                    "当前所选范围内没有可导出的已跟踪改动。",
                )
                .with_generation(current_gen));
            }
            let file_count = count_patch_files(&patch_text);
            let byte_len = patch_text.len() as u64;
            let note = format!("已生成工作区补丁（{file_count} 个文件，{byte_len} 字节）。");
            Ok(PatchExportResult {
                generation: current_gen,
                patch_text,
                byte_len,
                file_count,
                untracked_count: None,
                note,
            })
        }
        PatchExportSource::Commits { oids } => {
            if oids.is_empty() {
                return Err(AppError::new("patch_empty", "请至少选择一个提交再导出补丁。")
                    .with_generation(current_gen));
            }
            if oids.len() > MAX_EXPORT_COMMITS {
                return Err(AppError::new(
                    "patch_too_large",
                    format!("一次最多导出 {MAX_EXPORT_COMMITS} 个提交的补丁。"),
                )
                .with_generation(current_gen));
            }
            let mut resolved = Vec::with_capacity(oids.len());
            let mut seen = HashSet::new();
            for raw in oids {
                let candidate = raw.trim();
                if candidate.is_empty()
                    || candidate.starts_with('-')
                    || candidate
                        .chars()
                        .any(|ch| ch.is_whitespace() || ch.is_control())
                {
                    return Err(AppError::new(
                        "commit_missing",
                        "所选提交标识无效，无法导出补丁。",
                    )
                    .with_generation(current_gen));
                }
                let (program, args) =
                    rev_parse_command(&git.path, &root, &format!("{candidate}^{{commit}}"));
                let verified = backend
                    .scheduler
                    .execute(GitJob {
                        repo_key: key.clone(),
                        kind: JobKind::Read,
                        request_id: internal_request_id(),
                        generation: current_gen,
                        program,
                        args,
                        stdin: None,
                        truncate_stdout: false,
                        output_limit: None,
                        env: Vec::new(),
                    })
                    .await?;
                current_gen = verified.generation;
                if verified.output.exit_code != 0 {
                    return Err(AppError::new(
                        "commit_missing",
                        "找不到指定的提交，无法导出补丁。",
                    )
                    .with_generation(current_gen));
                }
                let full = String::from_utf8_lossy(&verified.output.stdout)
                    .trim()
                    .to_ascii_lowercase();
                if seen.insert(full.clone()) {
                    resolved.push(full);
                }
            }
            // 若调用方按历史列表（新到旧）传入多个提交，转为从旧到新输出以便顺序应用。
            if resolved.len() >= 2 {
                let first = &resolved[0];
                let last = &resolved[resolved.len() - 1];
                let (program, args) = ancestor_command(&git.path, &root, last, first);
                let check = backend
                    .scheduler
                    .execute(GitJob {
                        repo_key: key.clone(),
                        kind: JobKind::Read,
                        request_id: internal_request_id(),
                        generation: current_gen,
                        program,
                        args,
                        stdin: None,
                        truncate_stdout: false,
                        output_limit: None,
                        env: Vec::new(),
                    })
                    .await?;
                current_gen = check.generation;
                if check.output.exit_code == 0 {
                    resolved.reverse();
                }
            }
            let mut combined = String::new();
            for oid in &resolved {
                let (program, args) = format_patch_single_command(&git.path, &root, oid);
                let scheduled = backend
                    .scheduler
                    .execute(GitJob {
                        repo_key: key.clone(),
                        kind: JobKind::Read,
                        request_id: internal_request_id(),
                        generation: current_gen,
                        program,
                        args,
                        stdin: None,
                        truncate_stdout: true,
                        output_limit: Some(MAX_PATCH_BYTES + 1),
                        env: Vec::new(),
                    })
                    .await?;
                current_gen = scheduled.generation;
                if scheduled.output.stdout_truncated
                    || combined.len().saturating_add(scheduled.output.stdout.len())
                        > MAX_PATCH_BYTES
                {
                    return Err(AppError::new(
                        "patch_too_large",
                        "导出的补丁体积超过 4 MiB 上限，请减少选择的提交数量。",
                    )
                    .with_generation(current_gen));
                }
                if scheduled.output.exit_code != 0 {
                    return Err(git_failure(
                        "patch_export_failed",
                        &scheduled.output,
                        "无法导出提交补丁。",
                    )
                    .with_generation(current_gen));
                }
                let chunk = String::from_utf8(scheduled.output.stdout).map_err(|_| {
                    AppError::new(
                        "patch_encoding",
                        "提交补丁包含无法以 UTF-8 表示的内容，导出已停止。",
                    )
                    .with_generation(current_gen)
                })?;
                if !combined.is_empty() && !combined.ends_with('\n') {
                    combined.push('\n');
                }
                combined.push_str(&chunk);
            }
            if combined.trim().is_empty() {
                return Err(AppError::new(
                    "patch_empty",
                    "所选提交没有可导出的补丁内容。",
                )
                .with_generation(current_gen));
            }
            let file_count = count_patch_files(&combined);
            let byte_len = combined.len() as u64;
            let note = format!(
                "已生成 {} 个提交的补丁（涉及 {file_count} 处文件改动，{byte_len} 字节）。",
                resolved.len()
            );
            Ok(PatchExportResult {
                generation: current_gen,
                patch_text: combined,
                byte_len,
                file_count,
                untracked_count: None,
                note,
            })
        }
        PatchExportSource::Stash { oid } => {
            let (resolved_oid, parent1, parent3, next_gen) =
                crate::git::history::resolve_stash_parents(
                    backend,
                    &root,
                    &git.path,
                    oid,
                    current_gen,
                )
                .await?;
            current_gen = next_gen;

            let (program, args) =
                export_tree_diff_patch_command(&git.path, &root, &parent1, &resolved_oid);
            let tracked = backend
                .scheduler
                .execute(GitJob {
                    repo_key: key.clone(),
                    kind: JobKind::Read,
                    request_id: internal_request_id(),
                    generation: current_gen,
                    program,
                    args,
                    stdin: None,
                    truncate_stdout: true,
                    output_limit: Some(MAX_PATCH_BYTES + 1),
                    env: Vec::new(),
                })
                .await?;
            current_gen = tracked.generation;
            if tracked.output.stdout_truncated || tracked.output.stdout.len() > MAX_PATCH_BYTES {
                return Err(AppError::new(
                    "patch_too_large",
                    "导出的储藏补丁体积超过 4 MiB 上限，无法导出。",
                )
                .with_generation(current_gen));
            }
            if tracked.output.exit_code != 0 {
                return Err(git_failure(
                    "patch_export_failed",
                    &tracked.output,
                    "无法导出临时保存补丁。",
                )
                .with_generation(current_gen));
            }
            let mut combined = String::from_utf8(tracked.output.stdout).map_err(|_| {
                AppError::new(
                    "patch_encoding",
                    "临时保存补丁包含无法以 UTF-8 表示的内容，导出已停止。",
                )
                .with_generation(current_gen)
            })?;

            let mut untracked_count: u32 = 0;
            if let Some(untracked_oid) = parent3 {
                let (u_prog, u_args) =
                    export_tree_diff_patch_command(&git.path, &root, EMPTY_TREE_OID, &untracked_oid);
                let untracked = backend
                    .scheduler
                    .execute(GitJob {
                        repo_key: key,
                        kind: JobKind::Read,
                        request_id: internal_request_id(),
                        generation: current_gen,
                        program: u_prog,
                        args: u_args,
                        stdin: None,
                        truncate_stdout: true,
                        output_limit: Some(MAX_PATCH_BYTES + 1),
                        env: Vec::new(),
                    })
                    .await?;
                current_gen = untracked.generation;
                if untracked.output.stdout_truncated
                    || combined
                        .len()
                        .saturating_add(untracked.output.stdout.len())
                        > MAX_PATCH_BYTES
                {
                    return Err(AppError::new(
                        "patch_too_large",
                        "导出的储藏补丁（含未跟踪文件）体积超过 4 MiB 上限，无法导出。",
                    )
                    .with_generation(current_gen));
                }
                if untracked.output.exit_code != 0 {
                    return Err(git_failure(
                        "patch_export_failed",
                        &untracked.output,
                        "无法导出临时保存中的未跟踪文件补丁。",
                    )
                    .with_generation(current_gen));
                }
                let chunk = String::from_utf8(untracked.output.stdout).map_err(|_| {
                    AppError::new(
                        "patch_encoding",
                        "临时保存未跟踪文件补丁包含无法以 UTF-8 表示的内容，导出已停止。",
                    )
                    .with_generation(current_gen)
                })?;
                untracked_count = count_patch_files(&chunk);
                if !chunk.is_empty() {
                    if !combined.is_empty() && !combined.ends_with('\n') {
                        combined.push('\n');
                    }
                    combined.push_str(&chunk);
                }
            }

            if combined.trim().is_empty() {
                return Err(AppError::new(
                    "patch_empty",
                    "所选临时保存没有可导出的补丁内容。",
                )
                .with_generation(current_gen));
            }
            let file_count = count_patch_files(&combined);
            let byte_len = combined.len() as u64;
            let note = if untracked_count > 0 {
                format!(
                    "已生成临时保存补丁（共 {file_count} 个文件，含 {untracked_count} 个未跟踪新文件，{byte_len} 字节）。"
                )
            } else {
                format!("已生成临时保存补丁（{file_count} 个文件，{byte_len} 字节）。")
            };
            Ok(PatchExportResult {
                generation: current_gen,
                patch_text: combined,
                byte_len,
                file_count,
                untracked_count: Some(untracked_count),
                note,
            })
        }
    }
}

/// R7：只读预检补丁（含路径穿越与 4 MiB 安全校验、文件统计与 clean / --index / --3way 可行性判断）。
#[allow(dead_code)]
pub async fn apply_patch_preview(
    backend: &Backend,
    path: &str,
    patch_text: &str,
    generation: u64,
    request_id: u64,
) -> Result<PatchApplyPreview, AppError> {
    validate_patch_text(patch_text)?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let key = repo_key(&root);
    let patch_bytes = patch_text.as_bytes().to_vec();

    let (num_program, num_args) = apply_patch_numstat_command(&git.path, &root);
    let numstat = backend
        .scheduler
        .execute(GitJob {
            repo_key: key.clone(),
            kind: JobKind::Read,
            request_id: internal_request_id(),
            generation: snapshot.generation,
            program: num_program,
            args: num_args,
            stdin: Some(patch_bytes.clone()),
            truncate_stdout: false,
            output_limit: None,
            env: Vec::new(),
        })
        .await?;
    if numstat.output.exit_code != 0 {
        return Err(git_failure(
            "patch_invalid",
            &numstat.output,
            "补丁格式损坏或无法解析，未修改仓库。",
        )
        .with_generation(numstat.generation));
    }
    let parsed_stats = parse_numstat_list(&numstat.output.stdout);
    if parsed_stats.is_empty() {
        return Err(AppError::new(
            "patch_empty",
            "补丁不包含任何文件改动，未修改仓库。",
        )
        .with_generation(numstat.generation));
    }
    let mut files = Vec::with_capacity(parsed_stats.len());
    let mut additions = 0_u64;
    let mut deletions = 0_u64;
    for entry in parsed_stats {
        validate_patch_header_path(&entry.path, false)?;
        let binary = entry.additions.is_none() || entry.deletions.is_none();
        additions = additions.saturating_add(entry.additions.unwrap_or(0));
        deletions = deletions.saturating_add(entry.deletions.unwrap_or(0));
        files.push(PatchFileStat {
            path: entry.path,
            additions: entry.additions,
            deletions: entry.deletions,
            binary,
        });
    }

    let (wt_program, wt_args) = apply_patch_command(&git.path, &root, PatchApplyMode::Worktree, true);
    let check_wt = backend
        .scheduler
        .execute(GitJob {
            repo_key: key.clone(),
            kind: JobKind::Read,
            request_id: internal_request_id(),
            generation: numstat.generation,
            program: wt_program,
            args: wt_args,
            stdin: Some(patch_bytes.clone()),
            truncate_stdout: false,
            output_limit: None,
            env: Vec::new(),
        })
        .await?;
    let can_apply_clean = check_wt.output.exit_code == 0;

    let (idx_program, idx_args) = apply_patch_command(&git.path, &root, PatchApplyMode::Index, true);
    let check_idx = backend
        .scheduler
        .execute(GitJob {
            repo_key: key,
            kind: JobKind::Read,
            request_id: internal_request_id(),
            generation: check_wt.generation,
            program: idx_program,
            args: idx_args,
            stdin: Some(patch_bytes),
            truncate_stdout: false,
            output_limit: None,
            env: Vec::new(),
        })
        .await?;
    let can_apply_index = check_idx.output.exit_code == 0;
    let has_index_oids = patch_text
        .lines()
        .any(|line| line.trim_end_matches('\r').starts_with("index "));
    let can_apply_three_way = can_apply_clean || (!snapshot.branch.unborn && has_index_oids);

    let error_detail = if can_apply_clean {
        None
    } else {
        let raw = redact_error_text(String::from_utf8_lossy(&check_wt.output.stderr).trim());
        (!raw.is_empty()).then_some(raw)
    };
    let note = if can_apply_clean {
        format!(
            "预检通过：补丁可干净应用到工作区（共 {} 个文件，+{additions} / -{deletions}）。",
            files.len()
        )
    } else if can_apply_three_way {
        format!(
            "补丁无法直接干净应用到当前工作区（共 {} 个文件）；可尝试「三方合并回退（--3way）」模式并在冲突视图解决。",
            files.len()
        )
    } else {
        format!(
            "补丁无法干净应用到当前工作区（共 {} 个文件），请检查上下文差异后重试。",
            files.len()
        )
    };
    Ok(PatchApplyPreview {
        generation: check_idx.generation,
        files,
        additions,
        deletions,
        can_apply_clean,
        can_apply_index,
        can_apply_three_way,
        note,
        error_detail,
    })
}

/// R7：在写锁内复核并应用补丁（`worktree` / `index` / `three-way`）。
#[allow(dead_code)]
pub async fn apply_patch(
    backend: &Backend,
    path: &str,
    patch_text: &str,
    mode: PatchApplyMode,
    generation: u64,
    request_id: u64,
) -> Result<PatchApplyResult, AppError> {
    validate_patch_text(patch_text)?;
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("patch", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let patch_bytes = patch_text.as_bytes().to_vec();

    let outcome = async {
        let before = status_in_guard(&mut guard, backend, &git.path, &root).await?;
        let before_unmerged: HashSet<String> = before
            .files
            .iter()
            .filter(|file| file.unmerged)
            .map(|file| file.path.clone())
            .collect();

        let (num_program, num_args) = apply_patch_numstat_command(&git.path, &root);
        let numstat = guard
            .run(CommandSpec {
                program: num_program,
                args: num_args,
                stdin: Some(patch_bytes.clone()),
                truncate_stdout: false,
                output_limit: None,
                writes: false,
            })
            .await?;
        if numstat.exit_code != 0 {
            return Err(git_failure(
                "patch_invalid",
                &numstat,
                "补丁格式损坏或无法解析，未修改仓库。",
            ));
        }
        let stats = parse_numstat_list(&numstat.stdout);
        if stats.is_empty() {
            return Err(AppError::new(
                "patch_empty",
                "补丁不包含任何文件改动，未修改仓库。",
            ));
        }
        let mut applied_files = Vec::with_capacity(stats.len());
        for entry in stats {
            validate_patch_header_path(&entry.path, false)?;
            applied_files.push(entry.path);
        }

        if mode != PatchApplyMode::ThreeWay {
            let (chk_program, chk_args) = apply_patch_command(&git.path, &root, mode, true);
            let check = guard
                .run(CommandSpec {
                    program: chk_program,
                    args: chk_args,
                    stdin: Some(patch_bytes.clone()),
                    truncate_stdout: false,
                    output_limit: None,
                    writes: false,
                })
                .await?;
            if check.exit_code != 0 {
                return Err(git_failure(
                    "patch_apply_failed",
                    &check,
                    "补丁预检未通过，工作区与暂存区保持原样。",
                ));
            }
        }

        let (apply_program, apply_args) = apply_patch_command(&git.path, &root, mode, false);
        let applied = guard
            .run(CommandSpec {
                program: apply_program,
                args: apply_args,
                stdin: Some(patch_bytes),
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            })
            .await?;
        let after = status_in_guard(&mut guard, backend, &git.path, &root).await?;
        let conflict_paths: Vec<String> = after
            .files
            .iter()
            .filter(|file| file.unmerged && !before_unmerged.contains(&file.path))
            .map(|file| file.path.clone())
            .collect();
        if applied.exit_code != 0 {
            if mode == PatchApplyMode::ThreeWay && !conflict_paths.is_empty() {
                return Ok((applied_files, true, conflict_paths));
            }
            return Err(git_failure(
                "patch_apply_failed",
                &applied,
                "应用补丁失败，未能完成更改。",
            ));
        }
        let has_conflicts = !conflict_paths.is_empty();
        Ok((applied_files, has_conflicts, conflict_paths))
    }
    .await;

    let generation = guard.finish();
    let (applied_files, has_conflicts, conflict_paths) =
        outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    let note = if has_conflicts {
        format!(
            "已按 --3way 应用补丁，但产生了 {} 个冲突文件。请在冲突解决视图逐个处理。",
            conflict_paths.len()
        )
    } else {
        match mode {
            PatchApplyMode::Worktree => {
                format!("已将补丁应用到工作区（共 {} 个文件）。", applied_files.len())
            }
            PatchApplyMode::Index => {
                format!(
                    "已将补丁同时应用到工作区和暂存区（--index，共 {} 个文件）。",
                    applied_files.len()
                )
            }
            PatchApplyMode::ThreeWay => {
                format!(
                    "已通过三方合并（--3way）干净应用补丁（共 {} 个文件）。",
                    applied_files.len()
                )
            }
        }
    };
    Ok(PatchApplyResult {
        generation: snapshot.generation,
        mode,
        applied_files,
        has_conflicts,
        conflict_paths,
        note,
        snapshot,
    })
}

fn count_patch_files(patch_text: &str) -> u32 {
    let git_diff_count = patch_text
        .lines()
        .filter(|line| line.starts_with("diff --git "))
        .count();
    if git_diff_count > 0 {
        return u32::try_from(git_diff_count).unwrap_or(u32::MAX);
    }
    let plus_count = patch_text
        .lines()
        .filter(|line| line.starts_with("+++ "))
        .count();
    u32::try_from(plus_count).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    #[test]
    fn truncated_utf8_tail_keeps_the_valid_prefix_but_rejects_invalid_bytes() {
        let mut raw = b"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+".to_vec();
        raw.extend_from_slice(&[0xe4, 0xb8]);
        let parsed = parse_diff(&raw, true).expect("截断在中文字符中间仍可预览");
        assert!(parsed.truncated);
        assert!(!parsed.hunks[0].complete);
        assert!(parse_diff(&raw, false).is_err());
        raw.push(0xff);
        assert!(parse_diff(&raw, true).is_err());
    }

    #[test]
    fn huge_line_preview_is_bounded_and_cannot_be_partially_staged() {
        let raw = format!(
            "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+{}\n",
            "界".repeat(50_000)
        );
        let parsed = parse_diff(raw.as_bytes(), false).unwrap();
        assert!(parsed.truncated);
        assert!(parsed.hunks[0].lines[1].text.len() <= 64 * 1024);
        assert!(!parsed.hunks[0].complete);
        assert_eq!(
            build_patch(&parsed, &[0]).unwrap_err().code,
            "truncated_hunk"
        );
    }

    #[test]
    fn many_tiny_lines_have_a_structural_memory_budget() {
        let raw = format!(
            "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1,200000 @@\n{}",
            "+\n".repeat(200_000)
        );
        let parsed = parse_diff(raw.as_bytes(), false).unwrap();
        assert!(parsed.truncated);
        assert!(parsed.hunks[0].lines.len() <= 100_000);
        assert!(!parsed.hunks[0].complete);
    }

    #[test]
    fn binary_marker_inside_text_does_not_hide_a_text_diff() {
        let raw = b"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+GIT binary patch\n";
        assert!(!parse_diff(raw, false).unwrap().binary);
    }

    use super::*;

    fn sample() -> &'static str {
        "\
diff --git a/demo.txt b/demo.txt
index c4352f8..8964c93 100644
--- a/demo.txt
+++ b/demo.txt
@@ -1,7 +1,7 @@
 line 1
 line 2
 line 3
-line 4
+CHANGED A
 line 5
 line 6
 line 7
@@ -12,7 +12,7 @@ line 11
 line 12
 line 13
 line 14
-line 15
+CHANGED B
 line 16
 line 17
 line 18
"
    }

    fn pick_add(hunk_index: u32, new_no: u32) -> DiffLineSelection {
        DiffLineSelection {
            hunk_index,
            kind: "add".to_string(),
            old_no: None,
            new_no: Some(new_no),
        }
    }

    fn pick_del(hunk_index: u32, old_no: u32) -> DiffLineSelection {
        DiffLineSelection {
            hunk_index,
            kind: "del".to_string(),
            old_no: Some(old_no),
            new_no: None,
        }
    }

    /// 与前端同一份身份：从 canonical diff 的某一行取 hunkIndex/kind/oldNo/newNo。
    fn pick_of(parsed: &ParsedDiff, kind: &str, text: &str) -> DiffLineSelection {
        let line = parsed
            .hunks
            .iter()
            .flat_map(|hunk| hunk.lines.iter())
            .find(|line| line.kind == kind && line.text == text)
            .unwrap_or_else(|| panic!("missing {kind} {text}"));
        DiffLineSelection {
            hunk_index: line.hunk_index.unwrap(),
            kind: kind.to_string(),
            old_no: line.old_no,
            new_no: line.new_no,
        }
    }

    fn patch_text(parsed: &ParsedDiff, picks: &[DiffLineSelection], reverse: bool) -> String {
        String::from_utf8(build_line_patch(parsed, picks, reverse).unwrap()).unwrap()
    }

    #[test]
    fn line_patch_stages_one_added_line_and_keeps_the_deletion_unstaged() {
        let parsed = parse_diff(sample().as_bytes(), false).unwrap();
        let patch = patch_text(&parsed, &[pick_add(0, 4)], false);
        assert!(patch.contains("+CHANGED A\n"), "{patch}");
        // 未选的删除行转成上下文：索引里的原行必须还在。
        assert!(patch.contains("\n line 4\n"), "{patch}");
        assert!(!patch.contains("-line 4"), "{patch}");
        // 未选的删除行转成上下文后，新侧多出一行：索引最终同时保留原行与新增行。
        assert!(patch.contains("@@ -1,7 +1,8 @@"), "{patch}");
        assert!(!patch.contains("CHANGED B"), "{patch}");
        assert!(!patch.contains("@@ -12"), "{patch}");
    }

    #[test]
    fn line_patch_deletes_one_line_without_adding_the_paired_one() {
        let parsed = parse_diff(sample().as_bytes(), false).unwrap();
        let patch = patch_text(&parsed, &[pick_del(0, 4)], false);
        assert!(patch.contains("-line 4\n"), "{patch}");
        assert!(!patch.contains("CHANGED A"), "{patch}");
        assert!(patch.contains("@@ -1,7 +1,6 @@"), "{patch}");
    }

    #[test]
    fn line_patch_spans_hunks_and_recounts_each_header() {
        let parsed = parse_diff(sample().as_bytes(), false).unwrap();
        let patch = patch_text(&parsed, &[pick_add(0, 4), pick_del(1, 15)], false);
        assert!(patch.contains("+CHANGED A\n"), "{patch}");
        assert!(patch.contains("-line 15\n"), "{patch}");
        assert!(!patch.contains("CHANGED B"), "{patch}");
        // 第一块多一行，第二块少一行；第二块的起点跟着位移，块头的函数上下文保留。
        assert!(patch.contains("@@ -1,7 +1,8 @@"), "{patch}");
        assert!(patch.contains("@@ -12,7 +13,6 @@ line 11"), "{patch}");
    }

    #[test]
    fn reverse_line_patch_unstages_one_line_and_keeps_the_other_addition() {
        let raw = "\
diff --git a/demo.txt b/demo.txt
index 1111111..2222222 100644
--- a/demo.txt
+++ b/demo.txt
@@ -1,3 +1,4 @@
 keep
-old
+new A
+new B
 tail
";
        let parsed = parse_diff(raw.as_bytes(), false).unwrap();
        let patch = patch_text(&parsed, &[pick_add(0, 2)], true);
        // 只把选中的新增行写成删除方向，未选的新增行留在索引里，必须是上下文。
        assert!(patch.contains("\n+new A\n"), "{patch}");
        assert!(patch.contains("\n new B\n"), "{patch}");
        assert!(!patch.contains("-old"), "{patch}");
        assert!(patch.contains("@@ -1,3 +1,4 @@"), "{patch}");
    }

    #[test]
    fn line_patch_rejects_headers_that_change_the_whole_file() {
        let new_file = "\
diff --git a/n.txt b/n.txt
new file mode 100644
index 0000000..abc
--- /dev/null
+++ b/n.txt
@@ -0,0 +1,2 @@
+a
+b
";
        let parsed = parse_diff(new_file.as_bytes(), false).unwrap();
        let error = build_line_patch(&parsed, &[pick_add(0, 1)], false).unwrap_err();
        assert_eq!(error.code, "line_patch_unsupported");

        let mode = "\
diff --git a/m.sh b/m.sh
old mode 100644
new mode 100755
index 1111111..2222222
--- a/m.sh
+++ b/m.sh
@@ -1,2 +1,2 @@
 keep
-old
+new
";
        let parsed = parse_diff(mode.as_bytes(), false).unwrap();
        let error = build_line_patch(&parsed, &[pick_add(0, 2)], false).unwrap_err();
        assert_eq!(error.code, "line_patch_unsupported");

        let renamed = "\
diff --git a/old.txt b/new.txt
similarity index 90%
rename from old.txt
rename to new.txt
index 1111111..2222222 100644
--- a/old.txt
+++ b/new.txt
@@ -1,2 +1,2 @@
 keep
-old
+new
";
        let parsed = parse_diff(renamed.as_bytes(), false).unwrap();
        let error = build_line_patch(&parsed, &[pick_add(0, 2)], false).unwrap_err();
        assert_eq!(error.code, "line_patch_unsupported");
    }

    #[test]
    fn line_patch_rejects_no_newline_hunks() {
        let raw = "\
diff --git a/n.txt b/n.txt
--- a/n.txt
+++ b/n.txt
@@ -1,2 +1,2 @@
-a
+A
-h
\\ No newline at end of file
+H
\\ No newline at end of file
";
        let parsed = parse_diff(raw.as_bytes(), false).unwrap();
        assert!(parsed.hunks[0].complete);
        let pick = pick_of(&parsed, "add", "+A");
        let error = build_line_patch(&parsed, &[pick], false).unwrap_err();
        assert_eq!(error.code, "line_patch_no_newline");
    }

    #[test]
    fn line_patch_rejects_unselectable_missing_and_duplicate_picks() {
        let parsed = parse_diff(sample().as_bytes(), false).unwrap();
        let context = DiffLineSelection {
            hunk_index: 0,
            kind: "context".to_string(),
            old_no: Some(2),
            new_no: Some(2),
        };
        assert_eq!(
            build_line_patch(&parsed, &[context], false).unwrap_err().code,
            "line_not_selectable"
        );
        let missing = pick_add(0, 99);
        assert_eq!(
            build_line_patch(&parsed, &[missing], false).unwrap_err().code,
            "line_missing"
        );
        let duplicated = [pick_add(0, 4), pick_add(0, 4)];
        assert_eq!(
            build_line_patch(&parsed, &duplicated, false).unwrap_err().code,
            "duplicate_line"
        );
        assert_eq!(
            build_line_patch(&parsed, &[], false).unwrap_err().code,
            "empty_lines"
        );
    }

    #[test]
    fn selected_hunk_patch_keeps_header_and_excludes_the_other_hunk() {
        let parsed = parse_diff(sample().as_bytes(), false).unwrap();
        assert_eq!(parsed.hunks.len(), 2);
        assert!(parsed.hunks.iter().all(|hunk| hunk.complete));
        let patch = String::from_utf8(build_patch(&parsed, &[0]).unwrap()).unwrap();
        assert!(patch.contains("diff --git a/demo.txt b/demo.txt"));
        assert!(patch.contains("+CHANGED A"));
        assert!(!patch.contains("CHANGED B"));
        assert!(patch.contains("\\ No newline").eq(&false));
    }

    #[test]
    fn diff_pages_preserve_lines_and_hunk_boundaries() {
        let parsed = parse_diff(sample().as_bytes(), false).unwrap();
        let (all, hunks, total) = view_lines(&parsed, 0, 0);
        for offset in 0..=total + 1 {
            for limit in [1, 3, 8, 400] {
                let (page, visible, count) = view_lines(&parsed, offset, limit);
                let start = offset.min(total);
                let end = (start + limit).min(total);
                assert_eq!(count, total);
                assert_eq!(page, all[start as usize..end as usize]);
                let expected: Vec<_> = hunks
                    .iter()
                    .filter(|hunk| {
                        hunk.start_line < end && hunk.start_line + hunk.line_count > start
                    })
                    .map(|hunk| {
                        let mut visible = hunk.clone();
                        let from = hunk.start_line.max(start);
                        visible.start_line = from - start;
                        visible.line_count = (hunk.start_line + hunk.line_count).min(end) - from;
                        visible
                    })
                    .collect();
                assert_eq!(visible, expected);
            }
        }
        let empty = parse_diff(b"\n\r\n", false).unwrap();
        assert_eq!(view_lines(&empty, u32::MAX, 1), (vec![], vec![], 0));
        let cut_at = sample().find("+CHANGED B").unwrap() + 4;
        let cut = parse_diff(&sample().as_bytes()[..cut_at], true).unwrap();
        let (_, visible, _) = view_lines(&cut, 0, 400);
        assert!(visible[0].stageable);
        assert!(!visible[1].stageable);
    }

    #[test]
    fn truncated_hunk_cannot_be_patched() {
        let full = sample();
        let cut = &full[..full.find("+CHANGED B").unwrap() + 4];
        let parsed = parse_diff(cut.as_bytes(), true).unwrap();
        assert!(parsed.hunks[0].complete);
        assert!(!parsed.hunks[1].complete);
        let error = build_patch(&parsed, &[1]).unwrap_err();
        assert_eq!(error.code, "truncated_hunk");
        let first = build_patch(&parsed, &[0]).unwrap();
        assert!(!String::from_utf8(first).unwrap().contains("CHANGED B"));
    }

    #[test]
    fn no_newline_marker_stays_in_the_hunk() {
        let raw = "\
diff --git a/n.txt b/n.txt
--- a/n.txt
+++ b/n.txt
@@ -1,2 +1,2 @@
-a
+A
-h
\\ No newline at end of file
+H
\\ No newline at end of file
";
        let parsed = parse_diff(raw.as_bytes(), false).unwrap();
        assert!(parsed.hunks[0].complete);
        assert!(parsed.hunks[0].raw.contains("\\ No newline at end of file"));
        let patch = String::from_utf8(build_patch(&parsed, &[0]).unwrap()).unwrap();
        assert!(patch.contains("\\ No newline at end of file"));
    }

    #[test]
    fn binary_and_nul_have_no_text_hunks() {
        let binary = parse_diff(b"Binary files a/data.bin and b/data.bin differ\n", false).unwrap();
        assert!(binary.binary);
        assert!(binary.hunks.is_empty());
        assert_eq!(build_patch(&binary, &[0]).unwrap_err().code, "not_text");
        let nul = parse_diff(b"hello\0", true).unwrap();
        assert!(nul.undecodable);
        assert!(nul.hunks.is_empty());
    }

    #[test]
    fn snapshot_changes_when_bytes_or_side_change() {
        let left = snapshot_token(b"abc", false, "a.txt", false);
        let right = snapshot_token(b"abd", false, "a.txt", false);
        let staged = snapshot_token(b"abc", false, "a.txt", true);
        assert_ne!(left, right);
        assert_ne!(left, staged);
        assert_eq!(left.len(), 64);
    }

    #[test]
    fn hunk_body_dash_and_plus_markers_are_stageable_changes() {
        let raw = "\
diff --git a/marks.txt b/marks.txt
index 1111111..2222222 100644
--- a/marks.txt
+++ b/marks.txt
@@ -1,5 +1,5 @@
 line 1
--- dash
+++ plus
 line 3
 line 4
 line 5
@@ -12,7 +12,7 @@ line 11
 line 12
 line 13
 line 14
-keep
+other
 line 16
 line 17
 line 18
";
        let parsed = parse_diff(raw.as_bytes(), false).unwrap();
        assert!(parsed.hunks.iter().all(|hunk| hunk.complete));
        assert_eq!(parsed.additions, 2);
        assert_eq!(parsed.deletions, 2);
        let first = &parsed.hunks[0];
        assert_eq!(first.lines[2].kind, "del");
        assert_eq!(first.lines[2].text, "--- dash");
        assert_eq!(first.lines[2].old_no, Some(2));
        assert_eq!(first.lines[2].new_no, None);
        assert_eq!(first.lines[3].kind, "add");
        assert_eq!(first.lines[3].text, "+++ plus");
        assert_eq!(first.lines[3].old_no, None);
        assert_eq!(first.lines[3].new_no, Some(2));
        let patch = String::from_utf8(build_patch(&parsed, &[0]).unwrap()).unwrap();
        assert!(patch.contains("--- a/marks.txt"));
        assert!(patch.contains("+++ b/marks.txt"));
        assert!(patch.contains("--- dash"));
        assert!(patch.contains("+++ plus"));
        assert!(!patch.contains("+other"));
    }

    #[test]
    fn numstat_distinguishes_binary() {
        assert_eq!(parse_numstat(b"3\t1\ta.txt\0"), Some((Some(3), Some(1))));
        assert_eq!(parse_numstat(b"-\t-\tdata.bin\0"), Some((None, None)));
    }

    #[test]
    fn numstat_list_keeps_rename_on_the_new_path_and_binary_blank() {
        let entries =
            parse_numstat_list(b"2\t1\tbase.txt\0-\t-\tdata.bin\x000\t0\t\0a.txt\0b.txt\0");
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].path, "base.txt");
        assert_eq!(entries[0].additions, Some(2));
        assert_eq!(entries[0].deletions, Some(1));
        assert_eq!(entries[1].path, "data.bin");
        assert_eq!(entries[1].additions, None);
        assert_eq!(entries[2].path, "b.txt");
        assert_eq!(entries[2].additions, Some(0));
        assert_eq!(count_text_lines(b""), 0);
        assert_eq!(count_text_lines(b"a\nb\nc"), 3);
        assert_eq!(count_text_lines(b"a\nb\nc\n"), 3);
        let text = line_stat_of_bytes(b"a\nb\n");
        assert_eq!(text.additions, Some(2));
        assert_eq!(text.deletions, Some(0));
        let binary = line_stat_of_bytes(b"a\0b");
        assert_eq!(binary.additions, None);
        assert_eq!(binary.deletions, None);
    }

    #[test]
    fn parse_diff_preserves_crlf_and_lf_line_ending_metadata() {
        let raw = concat!(
            "diff --git a/eol.txt b/eol.txt\n",
            "index 1111111..2222222 100644\n",
            "--- a/eol.txt\n",
            "+++ b/eol.txt\n",
            "@@ -1,2 +1,2 @@\n",
            "-const a = 1;\n",
            "+const a = 1;\r\n",
            " keep();\n",
        );
        let parsed = parse_diff(raw.as_bytes(), false).unwrap();
        assert_eq!(parsed.hunks.len(), 1);
        let lines = &parsed.hunks[0].lines;
        assert_eq!(lines[0].eol, None); // hunk header
        assert_eq!(lines[1].kind, "del");
        assert_eq!(lines[1].text, "-const a = 1;");
        assert_eq!(lines[1].eol, None); // LF omitted
        assert_eq!(lines[2].kind, "add");
        assert_eq!(lines[2].text, "+const a = 1;");
        assert_eq!(lines[2].eol, Some(DiffLineEnding::Crlf));
        assert_eq!(lines[3].kind, "context");
        assert_eq!(lines[3].eol, None);
    }

    #[test]
    fn validate_patch_text_blocks_empty_oversized_and_path_traversal() {
        assert_eq!(validate_patch_text("   \n").unwrap_err().code, "patch_empty");
        let huge = format!(
            "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n+{}\n",
            "x".repeat(MAX_PATCH_BYTES + 1)
        );
        assert_eq!(validate_patch_text(&huge).unwrap_err().code, "patch_too_large");

        for bad in [
            "diff --git a/../escape.txt b/../escape.txt\n--- a/../escape.txt\n+++ b/../escape.txt\n@@ -0,0 +1 @@\n+x\n",
            "diff --git a/sub/../../escape.txt b/sub/../../escape.txt\n--- a/sub/../../escape.txt\n+++ b/sub/../../escape.txt\n@@ -0,0 +1 @@\n+x\n",
            "--- /etc/passwd\n+++ /etc/passwd\n@@ -1 +1 @@\n+x\n",
            "--- C:\\Windows\\win.ini\n+++ C:\\Windows\\win.ini\n@@ -1 +1 @@\n+x\n",
            "diff --git a/.git/config b/.git/config\n--- a/.git/config\n+++ b/.git/config\n@@ -1 +1 @@\n+x\n",
            // Octal C-quoted traversal and rename bypass attempts must be decoded and blocked.
            "diff --git \"a/\\056\\056/secret.txt\" b/out.txt\nrename from \"\\056\\056/secret.txt\"\nrename to out.txt\n",
            "--- \"a/\\056\\056/secret.txt\"\n+++ \"b/\\056\\056/secret.txt\"\n@@ -1 +1 @@\n+x\n",
            "--- \"\\057etc/passwd\"\n+++ b/out.txt\n@@ -1 +1 @@\n+x\n",
            "diff --git \"a/\\056git/config\" \"b/\\056git/config\"\n--- \"a/\\056git/config\"\n+++ \"b/\\056git/config\"\n@@ -1 +1 @@\n+x\n",
            "not a patch at all",
        ] {
            let err = validate_patch_text(bad).unwrap_err();
            assert!(
                err.code == "patch_path_traversal" || err.code == "patch_invalid",
                "unexpected code {} for {bad:?}",
                err.code
            );
        }

        // Legitimate C-quoted UTF-8 filename passes validation.
        let utf8_quoted = "diff --git \"a/\\344\\270\\255\\346\\226\\207.txt\" \"b/\\344\\270\\255\\346\\226\\207.txt\"\n--- \"a/\\344\\270\\255\\346\\226\\207.txt\"\n+++ \"b/\\344\\270\\255\\346\\226\\207.txt\"\n@@ -1 +1 @@\n-old\n+new\n";
        assert!(validate_patch_text(utf8_quoted).is_ok());

        // Deleting `-- /etc/hosts` or `-- ../README.md` inside a hunk produces `--- /etc/hosts`
        // in hunk body and MUST NOT be misclassified as a path-traversal file header.
        let sql_hunk_patch = concat!(
            "diff --git a/query.sql b/query.sql\n",
            "--- a/query.sql\n",
            "+++ b/query.sql\n",
            "@@ -1,4 +1,3 @@\n",
            " SELECT 1;\n",
            "--- /etc/hosts\n",
            "--- ../README.md\n",
            "--- C:\\Windows\\win.ini\n",
            "+++ /etc/hosts\n",
            "+++ ../.git/config\n",
        );
        assert!(validate_patch_text(sql_hunk_patch).is_ok());
    }

    #[tokio::test]
    async fn export_preview_and_apply_roundtrips_sql_patch_deleting_double_dash_paths() {
        use std::fs;
        use std::path::Path;
        use std::process::Command;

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
            assert!(
                output.status.success(),
                "{args:?} {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }

        let fixture = crate::test_support::git_fixture("patch-r7-sql-hunk-roundtrip");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(
            repo.join("notes.sql"),
            "SELECT 1;\n-- /etc/hosts\n-- ../README.md\n",
        )
        .unwrap();
        git(&repo, &["add", "--", "notes.sql"]);
        git(&repo, &["commit", "-m", "base"]);

        let path = repo_key(&repo);
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();

        // Delete the `-- /etc/hosts` and `-- ../README.md` lines and add `++ /etc/hosts`.
        fs::write(repo.join("notes.sql"), "SELECT 1;\n++ /etc/hosts\n").unwrap();
        let exported = export_patch(
            &backend,
            &path,
            &PatchExportSource::Worktree {
                paths: vec!["notes.sql".to_string()],
                staged_only: false,
            },
            opened.generation,
            2,
        )
        .await
        .unwrap();
        assert!(exported.patch_text.contains("--- /etc/hosts"));
        assert!(exported.patch_text.contains("--- ../README.md"));
        assert!(exported.patch_text.contains("+++ /etc/hosts"));

        // Reset and roundtrip preview + apply.
        git(&repo, &["checkout", "--", "notes.sql"]);
        let preview = apply_patch_preview(
            &backend,
            &path,
            &exported.patch_text,
            exported.generation,
            3,
        )
        .await
        .unwrap();
        assert!(preview.can_apply_clean);
        assert_eq!(preview.files.len(), 1);
        assert_eq!(preview.files[0].path, "notes.sql");

        let applied = apply_patch(
            &backend,
            &path,
            &exported.patch_text,
            PatchApplyMode::Worktree,
            preview.generation,
            4,
        )
        .await
        .unwrap();
        assert!(!applied.has_conflicts);
        assert_eq!(
            fs::read_to_string(repo.join("notes.sql")).unwrap(),
            "SELECT 1;\n++ /etc/hosts\n"
        );
    }

    #[tokio::test]
    async fn export_preview_and_apply_patch_work_across_worktree_index_and_three_way() {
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
            assert!(
                output.status.success(),
                "{args:?} {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }

        let fixture = crate::test_support::git_fixture("patch-r7-export-apply");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("a.txt"), "line1\nline2\nline3\n").unwrap();
        fs::write(repo.join("b.txt"), "beta\n").unwrap();
        git(&repo, &["add", "--", "a.txt", "b.txt"]);
        git(&repo, &["commit", "-m", "base"]);

        let path = repo_key(&repo);
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();

        // 1. Export selected worktree file patch (only a.txt, ignoring b.txt).
        fs::write(repo.join("a.txt"), "line1\nline2-edited\nline3\n").unwrap();
        fs::write(repo.join("b.txt"), "beta-edited\n").unwrap();
        let wt_patch = export_patch(
            &backend,
            &path,
            &PatchExportSource::Worktree {
                paths: vec!["a.txt".to_string()],
                staged_only: false,
            },
            opened.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(wt_patch.file_count, 1);
        assert!(wt_patch.patch_text.contains("line2-edited"));
        assert!(!wt_patch.patch_text.contains("beta-edited"));

        // Reset worktree to clean base, preview and apply with --index.
        git(&repo, &["checkout", "--", "a.txt", "b.txt"]);
        let preview = apply_patch_preview(
            &backend,
            &path,
            &wt_patch.patch_text,
            wt_patch.generation,
            3,
        )
        .await
        .unwrap();
        assert!(preview.can_apply_clean);
        assert!(preview.can_apply_index);
        assert_eq!(preview.files.len(), 1);
        assert_eq!(preview.files[0].path, "a.txt");

        let applied_idx = apply_patch(
            &backend,
            &path,
            &wt_patch.patch_text,
            PatchApplyMode::Index,
            preview.generation,
            4,
        )
        .await
        .unwrap();
        assert!(!applied_idx.has_conflicts);
        assert_eq!(
            fs::read_to_string(repo.join("a.txt")).unwrap(),
            "line1\nline2-edited\nline3\n"
        );
        assert!(applied_idx
            .snapshot
            .files
            .iter()
            .any(|f| f.path == "a.txt" && f.staged == ChangeKind::Modified));

        // 2. Commit and export commit patch via format-patch.
        git(&repo, &["commit", "-m", "edit a"]);
        let commit_oid = git(&repo, &["rev-parse", "HEAD"]);
        let commit_patch = export_patch(
            &backend,
            &path,
            &PatchExportSource::Commits {
                oids: vec![commit_oid],
            },
            applied_idx.generation,
            5,
        )
        .await
        .unwrap();
        assert!(commit_patch.patch_text.contains("Subject: [PATCH] edit a"));

        // Go back to base and introduce a conflicting change on a.txt.
        git(&repo, &["checkout", "-b", "alt", "HEAD~1"]);
        fs::write(repo.join("a.txt"), "line1\nline2-conflicting\nline3\n").unwrap();
        git(&repo, &["commit", "-am", "conflicting edit"]);

        let conflict_gen = backend.scheduler.current_generation(&path);
        let conflict_preview = apply_patch_preview(
            &backend,
            &path,
            &commit_patch.patch_text,
            conflict_gen,
            6,
        )
        .await
        .unwrap();
        assert!(!conflict_preview.can_apply_clean);
        assert!(conflict_preview.can_apply_three_way);

        // Worktree mode refuses conflicting patch without leaving dirt.
        let refused = apply_patch(
            &backend,
            &path,
            &commit_patch.patch_text,
            PatchApplyMode::Worktree,
            conflict_preview.generation,
            7,
        )
        .await
        .unwrap_err();
        assert_eq!(refused.code, "patch_apply_failed");
        assert_eq!(
            fs::read_to_string(repo.join("a.txt")).unwrap(),
            "line1\nline2-conflicting\nline3\n"
        );

        // Three-way mode produces a resolvable conflict state.
        let three_way = apply_patch(
            &backend,
            &path,
            &commit_patch.patch_text,
            PatchApplyMode::ThreeWay,
            refused.generation.unwrap_or(conflict_preview.generation),
            8,
        )
        .await
        .unwrap();
        assert!(three_way.has_conflicts);
        assert_eq!(three_way.conflict_paths, vec!["a.txt"]);
    }

    #[tokio::test]
    async fn export_patch_from_stash_includes_tracked_and_untracked_and_applies_cleanly() {
        use std::fs;
        use std::path::Path;
        use std::process::Command;
        use crate::git::history::save_stash;

        fn git(dir: &Path, args: &[&str]) {
            let output = Command::new("git")
                .args(args)
                .current_dir(dir)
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
        }

        let fixture = crate::test_support::git_fixture("patch-export-stash");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("tracked.txt"), "one\ntwo\n").unwrap();
        git(&repo, &["add", "tracked.txt"]);
        git(&repo, &["commit", "-m", "init"]);

        let path = repo_key(&repo);
        let opened = crate::git::ops::open_repository(&backend, &path, 1)
            .await
            .unwrap();

        fs::write(repo.join("tracked.txt"), "one\ntwo-stashed\n").unwrap();
        fs::write(repo.join("new_untracked.txt"), "hello untracked\n").unwrap();
        let saved = save_stash(&backend, &path, true, "stash with untracked", opened.generation, 2)
            .await
            .unwrap();

        let exported = export_patch(
            &backend,
            &path,
            &PatchExportSource::Stash {
                oid: saved.oid.clone(),
            },
            saved.state.generation,
            3,
        )
        .await
        .unwrap();
        assert_eq!(exported.file_count, 2);
        assert_eq!(exported.untracked_count, Some(1));
        assert!(exported.patch_text.contains("two-stashed"));
        assert!(exported.patch_text.contains("hello untracked"));

        let preview = apply_patch_preview(
            &backend,
            &path,
            &exported.patch_text,
            exported.generation,
            4,
        )
        .await
        .unwrap();
        assert!(preview.can_apply_clean);
        assert_eq!(preview.files.len(), 2);

        // 不存在的储藏 OID 返回 stash_missing
        let err = export_patch(
            &backend,
            &path,
            &PatchExportSource::Stash {
                oid: "1111111111111111111111111111111111111111".to_string(),
            },
            preview.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "stash_missing");
    }
}
