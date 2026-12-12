//! R6：超大区间变更日志导出。
//!
//! 1. 端点先 `rev-parse` 固定为 oid，`rev-list --count` 得总数并先回报规模；
//! 2. 经 `stream.rs` 流式读取 `git log --format=%H%x1f%an%x1f%aI%x1f%s%x1e [--no-merges] <base>..<head>`；
//! 3. 时间序直接写入流式原子文件；Conventional Commits 分组按类型写入分段临时文件后拼接
//!    （内存只与类型数有关，与提交数无关）；
//! 4. 每 1000 条或 200 ms 回报进度；
//! 5. 剪贴板目标仅在 `total ≤ CLIPBOARD_MAX_COMMITS` 且输出 ≤ `CLIPBOARD_MAX_BYTES` 时在内存生成，
//!    否则返回 `clipboard_too_large`。
//!
//! 远端仓库：agent 提供只读 `changelogChunk`（每块 ≤ `CHUNK_LIMIT` 条元数据），桌面端经
//! [`ChunkSource`] 循环拉取并在本机流式写出（[`export_from_chunks`]）。agent 首块把区间 oid
//! 序列流式读入进程内受限的 [`ChunkSpool`]，后续块按游标从 spool 取 oid、只为本块取元数据，
//! 每块成本与游标位置无关；spool 缺失或超限时回退到 `rev-list --count` + `log --skip`。

use std::collections::HashMap;
use std::ffi::OsString;
use std::future::Future;
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::atomic::StreamingAtomicFile;
use crate::error::AppError;
use crate::git::ops::{git_failure, repo_key, require_git, run_git, validate_input_path, Backend};
use crate::git::schedule::{internal_request_id, GitJob, JobKind, LongReadGuard};
use crate::git::stream::{
    read_prefix, repo_root, resolve_commit, run_git_streaming, validate_revision, JobHandle,
    ProgressThrottle, StreamOptions,
};
use crate::model::{
    ChangelogChunk, ChangelogCommit, ChangelogExportResult, ChangelogFormat, ChangelogGrouping,
    ChangelogOptions, ChangelogPhase, ChangelogProgress, ChangelogTarget,
};
use crate::redact::redact_error_text;

/// 剪贴板目标的提交数上限（初定值，实测后调参）。
pub const CLIPBOARD_MAX_COMMITS: u64 = 5_000;
/// 剪贴板目标的输出字节上限。
pub const CLIPBOARD_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// 远端 `changelogChunk` 每块最多返回的提交数（远低于 4 MiB 响应上限）。
pub const CHUNK_LIMIT: u32 = 2_000;
/// 远端一块的元数据字节预算：超过即提前结束这一块（下一块从实际条数继续），保证响应 < 4 MiB。
pub const CHUNK_MAX_BYTES: usize = 3 * 1024 * 1024;
/// 分块里单条说明 / 作者名的字符上限（只影响远端传输，正常提交远小于此）。
const CHUNK_FIELD_MAX_CHARS: usize = 4_096;

/// 进度回调：本机命令把它接到 Tauri Channel 上。
pub type ProgressSink = Arc<dyn Fn(ChangelogProgress) + Send + Sync>;

/// 一块变更日志元数据的来源：桌面端对远端仓库循环拉取 `changelogChunk`。
pub trait ChunkSource: Send + Sync {
    fn fetch<'a>(
        &'a self,
        base: Option<&'a str>,
        head: &'a str,
        cursor: u64,
        limit: u32,
        include_merges: bool,
    ) -> Pin<Box<dyn Future<Output = Result<ChangelogChunk, AppError>> + Send + 'a>>;
}

// ----- 分组与格式 -----

/// 分组顺序与标签与前端 `groupCommitsByType` 一致。
const GROUPS: [(&str, &str); 7] = [
    ("breaking", "破坏性变更"),
    ("feat", "新功能"),
    ("fix", "问题修复"),
    ("perf", "性能与重构"),
    ("docs", "文档"),
    ("chore", "工程与维护"),
    ("other", "其他提交"),
];
const OTHER_GROUP: usize = 6;

/// 按 Conventional Commits 归类：`type(scope)!: subject`，规则同前端。
fn classify(subject: &str) -> usize {
    let text = subject.trim();
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() && bytes[index].is_ascii_alphabetic() {
        index += 1;
    }
    if index == 0 {
        return OTHER_GROUP;
    }
    let kind = text[..index].to_ascii_lowercase();
    if bytes.get(index) == Some(&b'(') {
        let Some(close) = text[index + 1..].find(')') else {
            return OTHER_GROUP;
        };
        if close == 0 {
            return OTHER_GROUP;
        }
        index += close + 2;
    }
    let breaking = bytes.get(index) == Some(&b'!');
    if breaking {
        index += 1;
    }
    if bytes.get(index) != Some(&b':') || text[index + 1..].is_empty() {
        return OTHER_GROUP;
    }
    if breaking {
        return 0;
    }
    match kind.as_str() {
        "feat" => 1,
        "fix" | "revert" => 2,
        "perf" | "refactor" => 3,
        "docs" => 4,
        "chore" | "build" | "ci" | "test" | "style" => 5,
        _ => OTHER_GROUP,
    }
}

fn short_oid(oid: &str) -> &str {
    &oid[..oid.len().min(7)]
}

/// 生成时间（UTC，ISO 8601），不依赖额外的时间库。
fn utc_now_iso() -> String {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);
    format_utc(seconds)
}

fn format_utc(seconds: u64) -> String {
    let days = (seconds / 86_400) as i64;
    let rem = seconds % 86_400;
    // Howard Hinnant 的 civil_from_days。
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3_600,
        (rem / 60) % 60,
        rem % 60
    )
}

/// 结果头部：标题、区间端点 oid、总数与生成时间。
struct Header {
    base_label: Option<String>,
    head_label: String,
    base_oid: Option<String>,
    head_oid: String,
    total: u64,
}

impl Header {
    fn render(&self, format: ChangelogFormat) -> String {
        let range_label = match &self.base_label {
            Some(base) => format!("{base}..{}", self.head_label),
            None => format!("{} 及其全部祖先", self.head_label),
        };
        let range_oid = match &self.base_oid {
            Some(base) => format!("{base}..{}", self.head_oid),
            None => self.head_oid.clone(),
        };
        let generated = utc_now_iso();
        match format {
            ChangelogFormat::Markdown => format!(
                "## {}\n\n> 区间：{range_label}（{range_oid}）\n> 共 {} 个提交，生成于 {generated}\n\n",
                self.head_label, self.total
            ),
            ChangelogFormat::Text => format!(
                "{}\n区间：{range_label}（{range_oid}）\n共 {} 个提交，生成于 {generated}\n\n",
                self.head_label, self.total
            ),
        }
    }
}

fn render_line(format: ChangelogFormat, oid: &str, subject: &str) -> String {
    let subject = subject.trim();
    match format {
        ChangelogFormat::Markdown => format!("- {subject} (`{}`)\n", short_oid(oid)),
        ChangelogFormat::Text => format!("- {subject} ({})\n", short_oid(oid)),
    }
}

fn render_group_heading(format: ChangelogFormat, group: usize, count: u64) -> String {
    let label = GROUPS[group].1;
    match format {
        ChangelogFormat::Markdown => format!("### {label} ({count})\n"),
        ChangelogFormat::Text => format!("{label} ({count})\n"),
    }
}

fn write_error(error: io::Error) -> AppError {
    AppError::new(
        "changelog_write",
        format!(
            "无法写入变更日志文件，没有留下不完整的文件。{}",
            redact_error_text(&error.to_string())
        ),
    )
}

fn clipboard_too_large() -> AppError {
    AppError::new(
        "clipboard_too_large",
        "变更日志超过剪贴板上限，请改为保存为文件。",
    )
}

/// 分段临时文件：与目标同目录的隐藏文件，释放即删除。
type Segment = BufWriter<tempfile::NamedTempFile>;

enum Sink {
    File {
        file: StreamingAtomicFile,
        dir: PathBuf,
        stem: String,
        segments: Vec<Option<Segment>>,
    },
    Memory {
        text: String,
        segments: Vec<String>,
    },
}

/// 逐条接收提交并写出变更日志。内存占用与提交数无关（剪贴板目标受字节上限约束）。
pub(crate) struct ChangelogWriter {
    format: ChangelogFormat,
    grouped: bool,
    sink: Sink,
    counts: [u64; 7],
    written: u64,
    bytes: u64,
    max_bytes: Option<u64>,
}

impl ChangelogWriter {
    fn new(target: &ChangelogTarget, options: &ChangelogOptions, header: &Header) -> Result<Self, AppError> {
        let header_text = header.render(options.format);
        let grouped = options.grouping == ChangelogGrouping::Conventional;
        let (sink, max_bytes) = match target {
            ChangelogTarget::File { path } => {
                let path = file_target(path)?;
                let dir = path.parent().map(Path::to_path_buf).unwrap_or_default();
                let stem = path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "changelog".into());
                let mut file = StreamingAtomicFile::create(&path).map_err(write_error)?;
                file.write_all(header_text.as_bytes()).map_err(write_error)?;
                (
                    Sink::File {
                        file,
                        dir,
                        stem,
                        segments: (0..GROUPS.len()).map(|_| None).collect(),
                    },
                    None,
                )
            }
            ChangelogTarget::Clipboard => (
                Sink::Memory {
                    text: header_text.clone(),
                    segments: vec![String::new(); GROUPS.len()],
                },
                Some(CLIPBOARD_MAX_BYTES),
            ),
        };
        let writer = Self {
            format: options.format,
            grouped,
            sink,
            counts: [0; 7],
            written: 0,
            bytes: header_text.len() as u64,
            max_bytes,
        };
        writer.check_size()?;
        Ok(writer)
    }

    fn check_size(&self) -> Result<(), AppError> {
        match self.max_bytes {
            Some(limit) if self.bytes > limit => Err(clipboard_too_large()),
            _ => Ok(()),
        }
    }

    fn push(&mut self, oid: &str, subject: &str) -> Result<(), AppError> {
        let line = render_line(self.format, oid, subject);
        let group = classify(subject);
        if self.grouped {
            // 分组标题在结束时才写：这里先为它预留长度，让剪贴板上限在途中就能生效。
            if self.counts[group] == 0 {
                self.bytes += render_group_heading(self.format, group, 0).len() as u64 + 8;
            }
            match &mut self.sink {
                Sink::File {
                    dir,
                    stem,
                    segments,
                    ..
                } => {
                    if segments[group].is_none() {
                        let file = tempfile::Builder::new()
                            .prefix(&format!(".{stem}.{}.", GROUPS[group].0))
                            .suffix(".part.tmp")
                            .tempfile_in(&*dir)
                            .map_err(write_error)?;
                        segments[group] = Some(BufWriter::with_capacity(64 * 1024, file));
                    }
                    segments[group]
                        .as_mut()
                        .expect("segment created")
                        .write_all(line.as_bytes())
                        .map_err(write_error)?;
                }
                Sink::Memory { segments, .. } => segments[group].push_str(&line),
            }
        } else {
            match &mut self.sink {
                Sink::File { file, .. } => file.write_all(line.as_bytes()).map_err(write_error)?,
                Sink::Memory { text, .. } => text.push_str(&line),
            }
        }
        self.counts[group] += 1;
        self.written += 1;
        self.bytes += line.len() as u64;
        self.check_size()
    }

    /// 拼接分组并落盘。返回（字节数、剪贴板正文）。
    fn finish(self) -> Result<(u64, Option<String>), AppError> {
        let Self {
            format,
            grouped,
            sink,
            counts,
            max_bytes,
            ..
        } = self;
        match sink {
            Sink::File {
                mut file,
                segments,
                ..
            } => {
                if grouped {
                    for (group, segment) in segments.into_iter().enumerate() {
                        let Some(segment) = segment else { continue };
                        let mut part = segment.into_inner().map_err(|error| write_error(error.into_error()))?;
                        file.write_all(render_group_heading(format, group, counts[group]).as_bytes())
                            .map_err(write_error)?;
                        part.as_file_mut().seek(SeekFrom::Start(0)).map_err(write_error)?;
                        io::copy(part.as_file_mut(), &mut file).map_err(write_error)?;
                        file.write_all(b"\n").map_err(write_error)?;
                        // `part` 在这里释放：分段临时文件随即删除。
                    }
                }
                let bytes = file.bytes_written();
                file.commit().map_err(write_error)?;
                Ok((bytes, None))
            }
            Sink::Memory { mut text, segments } => {
                if grouped {
                    for (group, segment) in segments.into_iter().enumerate() {
                        if counts[group] == 0 {
                            continue;
                        }
                        text.push_str(&render_group_heading(format, group, counts[group]));
                        text.push_str(&segment);
                        text.push('\n');
                    }
                }
                if max_bytes.is_some_and(|limit| text.len() as u64 > limit) {
                    return Err(clipboard_too_large());
                }
                Ok((text.len() as u64, Some(text)))
            }
        }
    }
}

/// 文件目标：绝对路径、父目录已存在、自身不是目录。
fn file_target(path: &str) -> Result<PathBuf, AppError> {
    let path = validate_input_path(path)?;
    if path.is_dir() {
        return Err(AppError::new(
            "invalid_path",
            "保存位置是一个文件夹，请选择文件名后重试。",
        ));
    }
    if !path.parent().is_some_and(Path::is_dir) {
        return Err(AppError::new(
            "path_missing",
            "保存位置所在的文件夹不存在，没有写入文件。",
        ));
    }
    Ok(path)
}

/// 解析一条 `%H%x1f%an%x1f%aI%x1f%s` 记录（记录之间的换行已在两端去掉）。
fn parse_log_record(record: &[u8]) -> Option<ChangelogCommit> {
    let text = String::from_utf8_lossy(record);
    let text = text.trim_matches(|ch| ch == '\n' || ch == '\r' || ch == '\0');
    if text.is_empty() {
        return None;
    }
    let mut parts = text.splitn(4, '\u{1f}');
    let oid = parts.next()?.trim().to_ascii_lowercase();
    if oid.is_empty() || !oid.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some(ChangelogCommit {
        oid,
        author: parts.next().unwrap_or("").to_string(),
        date: parts.next().unwrap_or("").to_string(),
        subject: parts.next().unwrap_or("").to_string(),
    })
}

fn range_arg(base: Option<&str>, head: &str) -> OsString {
    match base {
        Some(base) => OsString::from(format!("{base}..{head}")),
        None => OsString::from(head),
    }
}

fn log_args(root: &Path, include_merges: bool) -> Vec<OsString> {
    let mut args = read_prefix(root);
    args.extend([
        OsString::from("log"),
        OsString::from("--no-color"),
        OsString::from("--no-show-signature"),
        OsString::from("--encoding=UTF-8"),
        OsString::from("--format=%H%x1f%an%x1f%aI%x1f%s%x1e"),
    ]);
    if !include_merges {
        args.push(OsString::from("--no-merges"));
    }
    args
}

/// `rev-list --count`：先报规模。
async fn count_commits(
    backend: &Backend,
    root: &Path,
    git: &Path,
    base: Option<&str>,
    head: &str,
    include_merges: bool,
) -> Result<u64, AppError> {
    let mut args = read_prefix(root);
    args.extend([OsString::from("rev-list"), OsString::from("--count")]);
    if !include_merges {
        args.push(OsString::from("--no-merges"));
    }
    args.push(range_arg(base, head));
    let output = run_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        internal_request_id(),
        git.to_path_buf(),
        args,
        None,
    )
    .await?
    .output;
    if output.exit_code != 0 {
        return Err(git_failure(
            "history_failed",
            &output,
            "无法统计区间内的提交数，未修改仓库。",
        ));
    }
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse()
        .map_err(|_| AppError::new("history_failed", "无法统计区间内的提交数，未修改仓库。"))
}

fn report(progress: &ProgressSink, job_id: &str, phase: ChangelogPhase, done: u64, total: Option<u64>) {
    progress(ChangelogProgress {
        job_id: job_id.to_string(),
        phase,
        done,
        total,
    });
}

/// 本机仓库：流式生成完整变更日志并写到文件或剪贴板正文。
#[allow(clippy::too_many_arguments)]
pub async fn tag_changelog_export(
    backend: &Backend,
    path: &str,
    base: Option<&str>,
    head: &str,
    options: &ChangelogOptions,
    target: &ChangelogTarget,
    job_id: &str,
    progress: ProgressSink,
    generation: u64,
    request_id: u64,
) -> Result<ChangelogExportResult, AppError> {
    // 端点会先固定为 oid，生成期间仓库变化（generation 前进）不影响结果。
    let _ = generation;
    let job = JobHandle::register(job_id)?;
    let root = repo_root(path)?;
    let head_label = validate_revision(head)?;
    let base_label = base
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(validate_revision)
        .transpose()?;
    if let ChangelogTarget::File { path } = target {
        file_target(path)?;
    }
    let git = require_git(backend).await?;
    report(&progress, job_id, ChangelogPhase::Counting, 0, None);
    let lane = backend.scheduler.long_read(request_id, job.token()).await?;
    let head_oid = resolve_commit(backend, &root, &git.path, &head_label).await?;
    let base_oid = match &base_label {
        Some(base) => Some(resolve_commit(backend, &root, &git.path, base).await?),
        None => None,
    };
    job.check()?;
    let total = count_commits(
        backend,
        &root,
        &git.path,
        base_oid.as_deref(),
        &head_oid,
        options.include_merges,
    )
    .await?;
    report(&progress, job_id, ChangelogPhase::Writing, 0, Some(total));
    if matches!(target, ChangelogTarget::Clipboard) && total > CLIPBOARD_MAX_COMMITS {
        return Err(clipboard_too_large());
    }
    job.check()?;
    let header = Header {
        base_label,
        head_label,
        base_oid: base_oid.clone(),
        head_oid: head_oid.clone(),
        total,
    };
    let mut writer = ChangelogWriter::new(target, options, &header)?;
    let mut args = log_args(&root, options.include_merges);
    args.push(range_arg(base_oid.as_deref(), &head_oid));
    let mut failure: Option<AppError> = None;
    let mut throttle = ProgressThrottle::new();
    let output = run_git_streaming(
        backend,
        &lane,
        &job,
        &root,
        &git.path,
        args,
        &StreamOptions::delimited(0x1e),
        |record| {
            let Some(commit) = parse_log_record(record) else {
                return ControlFlow::Continue(());
            };
            if let Err(error) = writer.push(&commit.oid, &commit.subject) {
                failure = Some(error);
                return ControlFlow::Break(());
            }
            if throttle.due(writer.written) {
                report(&progress, job_id, ChangelogPhase::Writing, writer.written, Some(total));
            }
            ControlFlow::Continue(())
        },
    )
    .await?;
    if let Some(error) = failure {
        return Err(error);
    }
    if output.exit_code != 0 {
        return Err(git_failure(
            "history_failed",
            &crate::git::runner::ProcessOutput {
                exit_code: output.exit_code,
                stdout: Vec::new(),
                stderr: output.stderr,
                stdout_truncated: false,
            },
            "无法读取区间内的提交，没有留下不完整的文件。",
        ));
    }
    job.check()?;
    let written = writer.written;
    report(&progress, job_id, ChangelogPhase::Finishing, written, Some(total));
    let (bytes, content) = writer.finish()?;
    drop(lane);
    report(&progress, job_id, ChangelogPhase::Done, written, Some(total));
    Ok(ChangelogExportResult {
        job_id: job_id.to_string(),
        base_oid,
        head_oid,
        total,
        written,
        bytes,
        path: match target {
            ChangelogTarget::File { path } => Some(path.clone()),
            ChangelogTarget::Clipboard => None,
        },
        content,
    })
}

fn clip_chars(value: &str) -> String {
    match value.char_indices().nth(CHUNK_FIELD_MAX_CHARS) {
        Some((index, _)) => value[..index].to_string(),
        None => value.to_string(),
    }
}

// ----- 远端分块：受限的区间 oid spool -----

/// spool 的上限：条目数、oid 总字节、空闲时效与最长存活时间。
#[derive(Debug, Clone, Copy)]
struct SpoolLimits {
    max_entries: usize,
    max_bytes: usize,
    idle: Duration,
    max_age: Duration,
}

/// 默认上限：最多 8 个区间、合计 64 MiB 二进制 oid（SHA-1 约 335 万个提交，含构建中的那一份），
/// 空闲 2 分钟或存活 30 分钟即清理。桌面端连续拉块，块间隔远小于空闲时效；
/// 中途取消时 agent 不会收到通知，残留的 spool 最迟在空闲时效后释放。
const SPOOL_LIMITS: SpoolLimits = SpoolLimits {
    max_entries: 8,
    max_bytes: 64 * 1024 * 1024,
    idle: Duration::from_secs(2 * 60),
    max_age: Duration::from_secs(30 * 60),
};

/// 元数据输出的截断上限：略高于每块字节预算；超过即截断，只取完整的记录。
const CHUNK_OUTPUT_LIMIT: usize = CHUNK_MAX_BYTES + 512 * 1024;

/// spool 键：仓库根 + 固定后的端点 oid + 是否含合并提交。
/// 端点是 oid 时区间内的提交序列不会变，命中即有效。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SpoolKey {
    root: PathBuf,
    base: Option<String>,
    head: String,
    include_merges: bool,
}

/// 一个区间的 oid 序列（二进制、定宽，按 `rev-list` 顺序）。读取时只克隆 `Arc`，不在锁内做事。
#[derive(Clone)]
struct SpoolView {
    oids: Arc<Vec<u8>>,
    width: usize,
}

impl SpoolView {
    fn total(&self) -> u64 {
        (self.oids.len() / self.width) as u64
    }

    fn bytes(&self) -> usize {
        self.oids.len()
    }

    fn oid(&self, index: u64) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let start = index as usize * self.width;
        let mut text = String::with_capacity(self.width * 2);
        for byte in &self.oids[start..start + self.width] {
            text.push(HEX[usize::from(byte >> 4)] as char);
            text.push(HEX[usize::from(byte & 0x0f)] as char);
        }
        text
    }
}

struct SpoolEntry {
    view: SpoolView,
    created: Instant,
    used: Instant,
}

/// 进程内的区间 oid spool（只在内存里，进程退出不留残留）。
///
/// 数量、字节与时效均有上限：最后一块发出即删除；空闲或存活超时、被更新的区间挤出时释放；
/// 中途失败或取消的构建不会存入。构建在长读通道内完成，不占写锁。
struct ChunkSpool {
    limits: SpoolLimits,
    entries: Mutex<HashMap<SpoolKey, SpoolEntry>>,
    /// 完整列出区间（`rev-list`）的次数。
    listed: std::sync::atomic::AtomicU64,
    /// 命中 spool 的块数。
    hits: std::sync::atomic::AtomicU64,
    /// 回退到 `log --skip` 的块数。
    skipped: std::sync::atomic::AtomicU64,
}

impl ChunkSpool {
    fn new(limits: SpoolLimits) -> Self {
        Self {
            limits,
            entries: Mutex::new(HashMap::new()),
            listed: Default::default(),
            hits: Default::default(),
            skipped: Default::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<SpoolKey, SpoolEntry>> {
        self.entries.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn sweep(&self, entries: &mut HashMap<SpoolKey, SpoolEntry>, now: Instant) {
        let limits = self.limits;
        entries.retain(|_, entry| {
            now.duration_since(entry.used) < limits.idle && now.duration_since(entry.created) < limits.max_age
        });
    }

    fn get(&self, key: &SpoolKey) -> Option<SpoolView> {
        let now = Instant::now();
        let mut entries = self.lock();
        self.sweep(&mut entries, now);
        let entry = entries.get_mut(key)?;
        entry.used = now;
        Some(entry.view.clone())
    }

    /// 存入一个区间：先清过期，再按最久未用挤出，直到数量与字节都在上限内；单个区间超过字节上限时不存。
    fn insert(&self, key: SpoolKey, view: SpoolView) {
        if self.limits.max_entries == 0 || view.bytes() > self.limits.max_bytes {
            return;
        }
        let now = Instant::now();
        let mut entries = self.lock();
        entries.remove(&key);
        self.sweep(&mut entries, now);
        loop {
            let bytes: usize = entries.values().map(|entry| entry.view.bytes()).sum();
            if entries.len() < self.limits.max_entries && bytes + view.bytes() <= self.limits.max_bytes {
                break;
            }
            let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.used)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            entries.remove(&oldest);
        }
        entries.insert(key, SpoolEntry { view, created: now, used: now });
    }

    fn remove(&self, key: &SpoolKey) {
        self.lock().remove(key);
    }

    /// 构建新区间时可用的字节预算：总上限减去其他区间已占用的字节（先清过期），
    /// 让「已存 + 构建中」的峰值也不超过总上限；预算不足时该区间只计数、走 `--skip` 回退。
    fn build_budget(&self, key: &SpoolKey) -> usize {
        let now = Instant::now();
        let mut entries = self.lock();
        self.sweep(&mut entries, now);
        let used: usize = entries
            .iter()
            .filter(|(other, _)| *other != key)
            .map(|(_, entry)| entry.view.bytes())
            .sum();
        self.limits.max_bytes.saturating_sub(used)
    }

    fn count(counter: &std::sync::atomic::AtomicU64) {
        counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
}

fn chunk_spool() -> &'static ChunkSpool {
    static SPOOL: OnceLock<ChunkSpool> = OnceLock::new();
    SPOOL.get_or_init(|| ChunkSpool::new(SPOOL_LIMITS))
}

/// 完整的十六进制 oid（SHA-1 / SHA-256）才可能直接命中 spool，其余输入一律先 `rev-parse`。
fn full_oid(value: &str) -> Option<String> {
    let value = value.trim();
    ((value.len() == 40 || value.len() == 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| value.to_ascii_lowercase())
}

fn push_hex_oid(buffer: &mut Vec<u8>, hex: &[u8], width: usize) -> bool {
    if hex.len() != width * 2 {
        return false;
    }
    let digit = |byte: u8| (byte as char).to_digit(16).map(|value| value as u8);
    for [high, low] in hex.as_chunks::<2>().0 {
        let (Some(high), Some(low)) = (digit(*high), digit(*low)) else {
            return false;
        };
        buffer.push((high << 4) | low);
    }
    true
}

/// 区间列出的结果：oid 序列（可存入 spool），或超过字节上限时只有总数。
enum Listed {
    Spooled(SpoolView),
    Counted(u64),
}

/// 流式 `rev-list` 列出区间：一次遍历同时得到总数（替代 `rev-list --count`）与 spool 内容。
#[allow(clippy::too_many_arguments)]
async fn list_range(
    backend: &Backend,
    lane: &LongReadGuard<'_>,
    job: &JobHandle,
    root: &Path,
    git: &Path,
    key: &SpoolKey,
    max_bytes: usize,
) -> Result<Listed, AppError> {
    let width = key.head.len() / 2;
    let mut args = read_prefix(root);
    args.push(OsString::from("rev-list"));
    if !key.include_merges {
        args.push(OsString::from("--no-merges"));
    }
    args.push(range_arg(key.base.as_deref(), &key.head));
    let mut oids = Some(Vec::new());
    let mut total = 0_u64;
    let output = run_git_streaming(
        backend,
        lane,
        job,
        root,
        git,
        args,
        &StreamOptions::delimited(b'\n'),
        |record| {
            let line = record.trim_ascii();
            if line.is_empty() {
                return ControlFlow::Continue(());
            }
            total += 1;
            let keep = match oids.as_mut() {
                Some(buffer) => buffer.len() + width <= max_bytes && push_hex_oid(buffer, line, width),
                None => true,
            };
            if !keep {
                // 超过字节上限（或输出异常）：放弃 spool，只继续计数。
                oids = None;
            }
            ControlFlow::Continue(())
        },
    )
    .await?;
    if !output.succeeded() {
        return Err(git_failure(
            "history_failed",
            &crate::git::runner::ProcessOutput {
                exit_code: output.exit_code,
                stdout: Vec::new(),
                stderr: output.stderr,
                stdout_truncated: false,
            },
            "无法统计区间内的提交数，未修改仓库。",
        ));
    }
    Ok(match oids {
        Some(oids) => Listed::Spooled(SpoolView {
            oids: Arc::new(oids),
            width,
        }),
        None => Listed::Counted(total),
    })
}

/// 把一条提交放进块里并计入字节预算；返回 true 表示预算已满、这一块到此为止。
fn push_chunk_commit(commits: &mut Vec<ChangelogCommit>, budget: &mut usize, mut commit: ChangelogCommit) -> bool {
    commit.author = clip_chars(&commit.author);
    commit.subject = clip_chars(&commit.subject);
    *budget += commit.oid.len() + commit.author.len() + commit.date.len() + commit.subject.len() + 64;
    commits.push(commit);
    *budget >= CHUNK_MAX_BYTES
}

/// 只为本块取元数据：`log --no-walk=unsorted --stdin` 按 spool 顺序逐个输出游标之后的这些提交，
/// 成本只与块大小有关。返回 None 表示这一块要回退（输出与 spool 不一致、首条记录超过截断上限、
/// Git 读取失败），由调用方改走 `log --skip`。
async fn spooled_commits(
    backend: &Backend,
    root: &Path,
    git: &Path,
    view: &SpoolView,
    cursor: u64,
    limit: u32,
) -> Result<Option<Vec<ChangelogCommit>>, AppError> {
    let end = cursor.saturating_add(u64::from(limit)).min(view.total());
    let expected: Vec<String> = (cursor..end).map(|index| view.oid(index)).collect();
    let mut stdin = Vec::with_capacity(expected.len() * (view.width * 2 + 1));
    for oid in &expected {
        stdin.extend_from_slice(oid.as_bytes());
        stdin.push(b'\n');
    }
    let mut args = log_args(root, true);
    args.extend([OsString::from("--no-walk=unsorted"), OsString::from("--stdin")]);
    let key = repo_key(root);
    let mut attempt = 0;
    let output = loop {
        let result = backend
            .scheduler
            .execute(GitJob {
                repo_key: key.clone(),
                kind: JobKind::Read,
                request_id: internal_request_id(),
                generation: backend.scheduler.current_generation(&key),
                program: git.to_path_buf(),
                args: args.clone(),
                stdin: Some(stdin.clone()),
                truncate_stdout: true,
                output_limit: Some(CHUNK_OUTPUT_LIMIT),
                env: Vec::new(),
            })
            .await;
        match result {
            Ok(output) => break output.output,
            // 只读命令：仓库刚好被写入时按新代次重试。
            Err(error) if error.code == "stale" && attempt < 2 => attempt += 1,
            Err(error) if error.code == "cancelled" => return Err(error),
            Err(_) => return Ok(None),
        }
    };
    if !output.stdout_truncated && output.exit_code != 0 {
        return Ok(None);
    }
    let mut records: Vec<&[u8]> = output.stdout.split(|byte| *byte == 0x1e).collect();
    if output.stdout_truncated {
        // 截断点之后的记录不完整。
        records.pop();
    }
    let mut commits = Vec::with_capacity(expected.len());
    let mut budget = 0_usize;
    let mut full = false;
    for record in records {
        let Some(commit) = parse_log_record(record) else {
            continue;
        };
        if expected.get(commits.len()) != Some(&commit.oid) {
            return Ok(None);
        }
        if push_chunk_commit(&mut commits, &mut budget, commit) {
            full = true;
            break;
        }
    }
    let complete = full || output.stdout_truncated || commits.len() == expected.len();
    Ok((!commits.is_empty() && complete).then_some(commits))
}

/// 回退：`log --skip=<cursor>` 从区间开头走到游标（成本随游标增长，只在 spool 不可用时使用）。
#[allow(clippy::too_many_arguments)]
async fn skipped_commits(
    backend: &Backend,
    lane: &LongReadGuard<'_>,
    job: &JobHandle,
    root: &Path,
    git: &Path,
    key: &SpoolKey,
    cursor: u64,
    limit: u32,
) -> Result<Vec<ChangelogCommit>, AppError> {
    let mut args = log_args(root, key.include_merges);
    args.push(OsString::from(format!("--skip={cursor}")));
    args.push(OsString::from(format!("--max-count={limit}")));
    args.push(range_arg(key.base.as_deref(), &key.head));
    let mut commits = Vec::new();
    let mut budget = 0_usize;
    let output = run_git_streaming(
        backend,
        lane,
        job,
        root,
        git,
        args,
        &StreamOptions::delimited(0x1e),
        |record| {
            let Some(commit) = parse_log_record(record) else {
                return ControlFlow::Continue(());
            };
            if push_chunk_commit(&mut commits, &mut budget, commit) {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        },
    )
    .await?;
    if !output.succeeded() {
        return Err(git_failure(
            "history_failed",
            &crate::git::runner::ProcessOutput {
                exit_code: output.exit_code,
                stdout: Vec::new(),
                stderr: output.stderr,
                stdout_truncated: false,
            },
            "无法读取区间内的提交，未修改仓库。",
        ));
    }
    Ok(commits)
}

/// 远端 agent 的只读入口：从 `cursor`（已发提交数）开始的一块提交元数据。
///
/// 每块最多 `limit`（≤ `CHUNK_LIMIT`）条、约 `CHUNK_MAX_BYTES` 字节。端点先固定为 oid；首块（或
/// spool 缺失时）流式 `rev-list` 一次得到总数并存入 spool，之后的块按游标从 spool 取 oid、只为本块
/// 取元数据，桌面端从第二块起直接传 oid，命中时连 `rev-parse` 也省掉。spool 超过上限时回退到
/// `log --skip`，协议字段与语义不变。
#[allow(dead_code)] // 只由远端 agent 调用。
#[allow(clippy::too_many_arguments)]
pub async fn changelog_chunk(
    backend: &Backend,
    path: &str,
    base: Option<&str>,
    head: &str,
    cursor: u64,
    limit: u32,
    include_merges: bool,
    generation: u64,
    request_id: u64,
) -> Result<ChangelogChunk, AppError> {
    let _ = generation;
    changelog_chunk_in(
        chunk_spool(),
        backend,
        path,
        base,
        head,
        cursor,
        limit,
        include_merges,
        request_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn changelog_chunk_in(
    spool: &ChunkSpool,
    backend: &Backend,
    path: &str,
    base: Option<&str>,
    head: &str,
    cursor: u64,
    limit: u32,
    include_merges: bool,
    request_id: u64,
) -> Result<ChangelogChunk, AppError> {
    let root = repo_root(path)?;
    let limit = limit.clamp(1, CHUNK_LIMIT);
    let base = base.map(str::trim).filter(|value| !value.is_empty());
    let git = require_git(backend).await?;
    let job = JobHandle::anonymous();
    let lane = backend.scheduler.long_read(request_id, job.token()).await?;
    // 第二块起桌面端传的就是 oid：命中 spool 时不再 rev-parse 端点。
    let pinned = full_oid(head).and_then(|head| {
        let base = match base {
            Some(base) => Some(full_oid(base)?),
            None => None,
        };
        Some(SpoolKey {
            root: root.clone(),
            base,
            head,
            include_merges,
        })
    });
    let hit = pinned.and_then(|key| spool.get(&key).map(|view| (key, view)));
    let (key, view) = match hit {
        Some((key, view)) => (key, Some(view)),
        None => {
            let head = resolve_commit(backend, &root, &git.path, head).await?;
            let base = match base {
                Some(base) => Some(resolve_commit(backend, &root, &git.path, base).await?),
                None => None,
            };
            let key = SpoolKey {
                root: root.clone(),
                base,
                head,
                include_merges,
            };
            let view = spool.get(&key);
            (key, view)
        }
    };
    let (total, view) = match view {
        Some(view) => {
            ChunkSpool::count(&spool.hits);
            (view.total(), Some(view))
        }
        None => {
            ChunkSpool::count(&spool.listed);
            let budget = spool.build_budget(&key);
            match list_range(backend, &lane, &job, &root, &git.path, &key, budget).await? {
                Listed::Spooled(view) => {
                    spool.insert(key.clone(), view.clone());
                    (view.total(), Some(view))
                }
                Listed::Counted(total) => (total, None),
            }
        }
    };
    let mut commits = Vec::new();
    if cursor < total {
        let spooled = match &view {
            Some(view) => spooled_commits(backend, &root, &git.path, view, cursor, limit).await?,
            None => None,
        };
        commits = match spooled {
            Some(commits) => commits,
            None => {
                ChunkSpool::count(&spool.skipped);
                skipped_commits(backend, &lane, &job, &root, &git.path, &key, cursor, limit).await?
            }
        };
    }
    drop(lane);
    let next = cursor + commits.len() as u64;
    let next_cursor = (!commits.is_empty() && next < total).then_some(next);
    if next_cursor.is_none() {
        // 最后一块已发出：立即释放这个区间。
        spool.remove(&key);
    }
    Ok(ChangelogChunk {
        base_oid: key.base,
        head_oid: key.head,
        total,
        cursor,
        next_cursor,
        commits,
    })
}

fn chunk_protocol_error() -> AppError {
    AppError::new(
        "remote_protocol",
        "远端返回的变更日志分块不连续，没有留下不完整的文件。",
    )
}

/// 桌面端对远端仓库：循环拉取块并在本机流式写出。
pub async fn export_from_chunks(
    source: &dyn ChunkSource,
    base: Option<&str>,
    head: &str,
    options: &ChangelogOptions,
    target: &ChangelogTarget,
    job_id: &str,
    progress: ProgressSink,
) -> Result<ChangelogExportResult, AppError> {
    let job = JobHandle::register(job_id)?;
    let head_label = validate_revision(head)?;
    let base_label = base
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(validate_revision)
        .transpose()?;
    if let ChangelogTarget::File { path } = target {
        file_target(path)?;
    }
    report(&progress, job_id, ChangelogPhase::Counting, 0, None);
    let fetch = |base: Option<String>, head: String, cursor: u64| {
        let job = &job;
        async move {
            tokio::select! {
                biased;
                _ = job.token().cancelled() => Err(crate::git::stream::cancelled_error()),
                chunk = source.fetch(base.as_deref(), &head, cursor, CHUNK_LIMIT, options.include_merges) => chunk,
            }
        }
    };
    let mut chunk = fetch(base_label.clone(), head_label.clone(), 0).await?;
    job.check()?;
    let total = chunk.total;
    let base_oid = chunk.base_oid.clone();
    let head_oid = chunk.head_oid.clone();
    if base_oid.is_some() != base_label.is_some() {
        return Err(chunk_protocol_error());
    }
    report(&progress, job_id, ChangelogPhase::Writing, 0, Some(total));
    if matches!(target, ChangelogTarget::Clipboard) && total > CLIPBOARD_MAX_COMMITS {
        return Err(clipboard_too_large());
    }
    let header = Header {
        base_label,
        head_label,
        base_oid: base_oid.clone(),
        head_oid: head_oid.clone(),
        total,
    };
    let mut writer = ChangelogWriter::new(target, options, &header)?;
    let mut throttle = ProgressThrottle::new();
    let mut cursor = 0_u64;
    loop {
        // 每块都核对端点与游标：远端仓库在生成期间被改写时不拼出错位的结果。
        if chunk.cursor != cursor
            || chunk.total != total
            || chunk.head_oid != head_oid
            || chunk.base_oid != base_oid
        {
            return Err(chunk_protocol_error());
        }
        for commit in &chunk.commits {
            writer.push(&commit.oid, &commit.subject)?;
            if throttle.due(writer.written) {
                report(&progress, job_id, ChangelogPhase::Writing, writer.written, Some(total));
            }
        }
        cursor += chunk.commits.len() as u64;
        job.check()?;
        match chunk.next_cursor {
            None => break,
            Some(next) if next == cursor && !chunk.commits.is_empty() && next < total => {
                chunk = fetch(base_oid.clone(), head_oid.clone(), cursor).await?;
            }
            Some(_) => return Err(chunk_protocol_error()),
        }
    }
    let written = writer.written;
    report(&progress, job_id, ChangelogPhase::Finishing, written, Some(total));
    let (bytes, content) = writer.finish()?;
    report(&progress, job_id, ChangelogPhase::Done, written, Some(total));
    Ok(ChangelogExportResult {
        job_id: job_id.to_string(),
        base_oid,
        head_oid,
        total,
        written,
        bytes,
        path: match target {
            ChangelogTarget::File { path } => Some(path.clone()),
            ChangelogTarget::Clipboard => None,
        },
        content,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    use crate::git::ops::repo_key;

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
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    }

    fn temp_leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect()
    }

    type Events = Arc<Mutex<Vec<ChangelogProgress>>>;

    fn recorder() -> (ProgressSink, Events) {
        let events: Events = Arc::new(Mutex::new(Vec::new()));
        let sink_events = events.clone();
        let sink: ProgressSink = Arc::new(move |value| sink_events.lock().unwrap().push(value));
        (sink, events)
    }

    /// 规模先报、进度单调递增、最后一条是 Done。
    fn assert_progress(events: &[ChangelogProgress], total: u64) {
        assert_eq!(events.first().unwrap().phase, ChangelogPhase::Counting);
        let first_writing = events
            .iter()
            .position(|event| event.phase == ChangelogPhase::Writing)
            .unwrap();
        assert_eq!(events[first_writing].done, 0);
        assert_eq!(events[first_writing].total, Some(total));
        let mut last = 0;
        for event in &events[first_writing..] {
            assert!(event.done >= last, "进度倒退：{events:?}");
            assert_eq!(event.total, Some(total));
            last = event.done;
        }
        let done = events.last().unwrap();
        assert_eq!(done.phase, ChangelogPhase::Done);
        assert_eq!(done.done, total);
    }

    fn options(grouping: ChangelogGrouping, include_merges: bool) -> ChangelogOptions {
        ChangelogOptions {
            grouping,
            include_merges,
            format: ChangelogFormat::Markdown,
        }
    }

    fn file_target_in(dir: &Path, name: &str) -> (PathBuf, ChangelogTarget) {
        let path = dir.join(name);
        let target = ChangelogTarget::File {
            path: path.to_string_lossy().into_owned(),
        };
        (path, target)
    }

    fn entry_lines(text: &str) -> Vec<&str> {
        text.lines().filter(|line| line.starts_with("- ")).collect()
    }

    #[test]
    fn classifies_like_the_frontend() {
        for (subject, group) in [
            ("feat: add", 1),
            ("feat(ui): add", 1),
            ("FEAT: add", 1),
            ("fix: x", 2),
            ("revert: x", 2),
            ("perf: x", 3),
            ("refactor(core): x", 3),
            ("docs: x", 4),
            ("ci: x", 5),
            ("style: x", 5),
            ("feat!: drop", 0),
            ("fix(api)!: drop", 0),
            ("feat:", OTHER_GROUP),
            ("feat() : x", OTHER_GROUP),
            ("feat(): x", OTHER_GROUP),
            ("wip: x", OTHER_GROUP),
            ("Merge branch 'x'", OTHER_GROUP),
            ("", OTHER_GROUP),
            ("修复：问题", OTHER_GROUP),
        ] {
            assert_eq!(classify(subject), group, "{subject}");
        }
    }

    #[test]
    fn formats_utc_timestamps() {
        assert_eq!(format_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_utc(1_797_119_999), "2026-12-12T23:59:59Z");
    }

    #[test]
    fn parses_log_records_with_separators_trimmed() {
        let commit = parse_log_record(b"\nABCDEF0123\x1fAda\x1f2026-01-01T00:00:00+00:00\x1ffeat: x\x1fy").unwrap();
        assert_eq!(commit.oid, "abcdef0123");
        assert_eq!(commit.author, "Ada");
        assert_eq!(commit.subject, "feat: x\u{1f}y");
        assert!(parse_log_record(b"\n").is_none());
        assert!(parse_log_record(b"not-hex\x1fa").is_none());
    }

    fn small_repo(fixture: &crate::test_support::GitFixture) -> PathBuf {
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "chore: start"]);
        git(&repo, &["tag", "v1"]);
        for subject in ["feat: one", "fix(core): two", "random three", "feat!: four", "docs: five"] {
            git(&repo, &["commit", "--allow-empty", "-m", subject]);
        }
        git(&repo, &["switch", "-c", "side"]);
        git(&repo, &["commit", "--allow-empty", "-m", "perf: side work"]);
        git(&repo, &["switch", "main"]);
        git(&repo, &["merge", "--no-ff", "-m", "Merge branch 'side'", "side"]);
        git(&repo, &["tag", "v2"]);
        repo
    }

    #[tokio::test]
    async fn exports_time_ordered_and_grouped_files_with_progress() {
        let fixture = crate::test_support::git_fixture("changelog-small");
        let repo = small_repo(&fixture);
        let backend = fixture.backend();
        let path = repo.to_string_lossy().into_owned();
        let out = crate::test_support::TempDir::new("changelog-small-out");
        let head_oid = git(&repo, &["rev-parse", "v2"]);
        let base_oid = git(&repo, &["rev-parse", "v1"]);

        // 时间序、不含合并提交。
        let (file, target) = file_target_in(out.path(), "CHANGELOG.md");
        let (sink, events) = recorder();
        let result = tag_changelog_export(
            &backend,
            &path,
            Some("v1"),
            "v2",
            &options(ChangelogGrouping::Time, false),
            &target,
            "cl-small-time",
            sink,
            1,
            801,
        )
        .await
        .unwrap();
        assert_eq!(result.total, 6);
        assert_eq!(result.written, 6);
        assert_eq!(result.head_oid, head_oid);
        assert_eq!(result.base_oid.as_deref(), Some(base_oid.as_str()));
        assert!(result.content.is_none());
        let text = fs::read_to_string(&file).unwrap();
        assert_eq!(result.bytes, text.len() as u64);
        assert!(text.starts_with("## v2\n"));
        assert!(text.contains(&format!("（{base_oid}..{head_oid}）")), "{text}");
        assert!(text.contains("共 6 个提交"));
        let lines = entry_lines(&text);
        assert_eq!(lines.len(), 6);
        // 与 `git log` 的时间序一致（新的在前）。
        let expected = git(&repo, &["log", "--no-merges", "--format=%s", "v1..v2"]);
        let subjects: Vec<_> = lines
            .iter()
            .map(|line| line[2..line.rfind(" (`").unwrap()].to_string())
            .collect();
        assert_eq!(subjects, expected.lines().collect::<Vec<_>>());
        assert!(!text.contains("Merge branch"));
        assert_progress(&events.lock().unwrap(), 6);
        assert!(temp_leftovers(out.path()).is_empty());

        // 分组、含合并提交，覆盖已有文件。
        let (sink, events) = recorder();
        let result = tag_changelog_export(
            &backend,
            &path,
            Some("v1"),
            "v2",
            &options(ChangelogGrouping::Conventional, true),
            &target,
            "cl-small-group",
            sink,
            1,
            802,
        )
        .await
        .unwrap();
        assert_eq!(result.total, 7);
        let text = fs::read_to_string(&file).unwrap();
        let headings: Vec<_> = text.lines().filter(|line| line.starts_with("### ")).collect();
        assert_eq!(
            headings,
            [
                "### 破坏性变更 (1)",
                "### 新功能 (1)",
                "### 问题修复 (1)",
                "### 性能与重构 (1)",
                "### 文档 (1)",
                "### 其他提交 (2)",
            ]
        );
        assert_eq!(entry_lines(&text).len(), 7);
        assert!(text.contains("- Merge branch 'side'"));
        assert_progress(&events.lock().unwrap(), 7);
        assert!(temp_leftovers(out.path()).is_empty());

        // 剪贴板：正文带回，不写文件；纯文本格式。
        let (sink, _) = recorder();
        let result = tag_changelog_export(
            &backend,
            &path,
            None,
            "v1",
            &ChangelogOptions {
                grouping: ChangelogGrouping::Time,
                include_merges: false,
                format: ChangelogFormat::Text,
            },
            &ChangelogTarget::Clipboard,
            "cl-small-clip",
            sink,
            1,
            803,
        )
        .await
        .unwrap();
        let content = result.content.unwrap();
        assert!(result.path.is_none());
        assert!(content.starts_with("v1\n区间：v1 及其全部祖先"), "{content}");
        assert!(content.contains("- chore: start ("));
        assert_eq!(result.total, 1);

        // 无效目标与端点。
        for (target, code) in [
            (ChangelogTarget::File { path: "relative.md".into() }, "invalid_path"),
            (
                ChangelogTarget::File {
                    path: out.path().join("missing").join("x.md").to_string_lossy().into_owned(),
                },
                "path_missing",
            ),
            (
                ChangelogTarget::File {
                    path: out.path().to_string_lossy().into_owned(),
                },
                "invalid_path",
            ),
        ] {
            let (sink, _) = recorder();
            let error = tag_changelog_export(
                &backend,
                &path,
                None,
                "v2",
                &ChangelogOptions::default(),
                &target,
                "cl-small-bad",
                sink,
                1,
                804,
            )
            .await
            .unwrap_err();
            assert_eq!(error.code, code);
        }
        let (sink, _) = recorder();
        let error = tag_changelog_export(
            &backend,
            &path,
            Some("nope"),
            "v2",
            &ChangelogOptions::default(),
            &ChangelogTarget::Clipboard,
            "cl-small-bad",
            sink,
            1,
            805,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "commit_missing");
    }

    /// 以本机 `changelog_chunk` 充当远端 agent，可注入错误的块验证连续性检查。
    struct LocalChunks<'a> {
        backend: &'a Backend,
        path: String,
        calls: Mutex<Vec<(Option<String>, String, u64)>>,
        limit: u32,
        corrupt_cursor: bool,
    }

    impl ChunkSource for LocalChunks<'_> {
        fn fetch<'a>(
            &'a self,
            base: Option<&'a str>,
            head: &'a str,
            cursor: u64,
            _limit: u32,
            include_merges: bool,
        ) -> Pin<Box<dyn Future<Output = Result<ChangelogChunk, AppError>> + Send + 'a>> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push((base.map(str::to_string), head.to_string(), cursor));
                let mut chunk = changelog_chunk(
                    self.backend,
                    &self.path,
                    base,
                    head,
                    cursor,
                    self.limit,
                    include_merges,
                    1,
                    internal_request_id(),
                )
                .await?;
                if self.corrupt_cursor && cursor > 0 {
                    chunk.cursor += 1;
                }
                Ok(chunk)
            })
        }
    }

    #[tokio::test]
    async fn chunked_remote_export_matches_local_export() {
        let fixture = crate::test_support::git_fixture("changelog-chunks");
        let repo = small_repo(&fixture);
        let backend = fixture.backend();
        let path = repo.to_string_lossy().into_owned();
        let out = crate::test_support::TempDir::new("changelog-chunks-out");
        let head_oid = git(&repo, &["rev-parse", "v2"]);
        let base_oid = git(&repo, &["rev-parse", "v1"]);

        // 分块本身：游标连续，最后一块没有下一游标。
        let first = changelog_chunk(&backend, &path, Some("v1"), "v2", 0, 4, true, 1, 810).await.unwrap();
        assert_eq!((first.total, first.cursor, first.commits.len(), first.next_cursor), (7, 0, 4, Some(4)));
        assert_eq!(first.head_oid, head_oid);
        let last = changelog_chunk(&backend, &path, Some(&base_oid), &head_oid, 4, 4, true, 1, 811).await.unwrap();
        assert_eq!((last.cursor, last.commits.len(), last.next_cursor), (4, 3, None));
        let past = changelog_chunk(&backend, &path, Some(&base_oid), &head_oid, 9, 4, true, 1, 812).await.unwrap();
        assert!(past.commits.is_empty() && past.next_cursor.is_none());
        let mut oids: Vec<_> = first.commits.iter().chain(&last.commits).map(|c| c.oid.clone()).collect();
        oids.dedup();
        assert_eq!(oids.len(), 7);
        assert!(first.commits.iter().all(|commit| !commit.author.is_empty() && commit.date.contains('T')));

        let source = LocalChunks {
            backend: &backend,
            path: path.clone(),
            calls: Mutex::new(Vec::new()),
            limit: 3,
            corrupt_cursor: false,
        };
        let (remote_file, remote_target) = file_target_in(out.path(), "remote.md");
        let (sink, events) = recorder();
        let remote = export_from_chunks(
            &source,
            Some("v1"),
            "v2",
            &options(ChangelogGrouping::Conventional, true),
            &remote_target,
            "cl-chunks-remote",
            sink,
        )
        .await
        .unwrap();
        assert_eq!((remote.total, remote.written), (7, 7));
        assert_progress(&events.lock().unwrap(), 7);
        let calls = source.calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0], (Some("v1".into()), "v2".into(), 0));
        // 第二块起端点固定为 oid。
        assert_eq!(calls[1], (Some(base_oid.clone()), head_oid.clone(), 3));
        assert_eq!(calls[2].2, 6);

        let (local_file, local_target) = file_target_in(out.path(), "local.md");
        let (sink, _) = recorder();
        tag_changelog_export(
            &backend,
            &path,
            Some("v1"),
            "v2",
            &options(ChangelogGrouping::Conventional, true),
            &local_target,
            "cl-chunks-local",
            sink,
            1,
            813,
        )
        .await
        .unwrap();
        let strip = |text: String| -> Vec<String> {
            text.lines()
                .filter(|line| !line.contains("生成于"))
                .map(str::to_string)
                .collect()
        };
        assert_eq!(
            strip(fs::read_to_string(&remote_file).unwrap()),
            strip(fs::read_to_string(&local_file).unwrap())
        );

        // 不连续的块：失败且不留下文件。
        let broken = LocalChunks {
            backend: &backend,
            path: path.clone(),
            calls: Mutex::new(Vec::new()),
            limit: 3,
            corrupt_cursor: true,
        };
        let (broken_file, broken_target) = file_target_in(out.path(), "broken.md");
        let (sink, _) = recorder();
        let error = export_from_chunks(
            &broken,
            Some("v1"),
            "v2",
            &ChangelogOptions::default(),
            &broken_target,
            "cl-chunks-broken",
            sink,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "remote_protocol");
        assert!(!broken_file.exists());
        assert!(temp_leftovers(out.path()).is_empty());
    }

    fn spool_view(oids: &[&str]) -> SpoolView {
        let width = oids.first().map_or(20, |oid| oid.len() / 2);
        let mut bytes = Vec::new();
        for oid in oids {
            assert!(push_hex_oid(&mut bytes, oid.as_bytes(), width));
        }
        SpoolView { oids: Arc::new(bytes), width }
    }

    fn spool_key(name: &str) -> SpoolKey {
        SpoolKey {
            root: PathBuf::from(name),
            base: None,
            head: "a".repeat(40),
            include_merges: false,
        }
    }

    fn spool_counts(spool: &ChunkSpool) -> (u64, u64, u64) {
        let load = |counter: &std::sync::atomic::AtomicU64| counter.load(std::sync::atomic::Ordering::Relaxed);
        (load(&spool.listed), load(&spool.hits), load(&spool.skipped))
    }

    #[test]
    fn spool_is_bounded_by_entries_bytes_and_age() {
        let oid = "0123456789abcdef0123456789ABCDEF01234567";
        let view = spool_view(&[oid, &"f".repeat(40)]);
        assert_eq!((view.total(), view.bytes()), (2, 40));
        assert_eq!(view.oid(0), oid.to_ascii_lowercase());
        assert_eq!(view.oid(1), "f".repeat(40));
        let sha256 = spool_view(&[&"ab".repeat(32)]);
        assert_eq!((sha256.width, sha256.oid(0)), (32, "ab".repeat(32)));
        assert!(!push_hex_oid(&mut Vec::new(), b"xyz", 20));
        assert!(!push_hex_oid(&mut Vec::new(), "g".repeat(40).as_bytes(), 20));
        assert_eq!(full_oid(&format!(" {} ", "A".repeat(40))), Some("a".repeat(40)));
        assert_eq!(full_oid("v1"), None);
        assert_eq!(full_oid(&"a".repeat(41)), None);

        // 数量上限：挤出最久未用的区间。
        let spool = ChunkSpool::new(SpoolLimits { max_entries: 2, ..SPOOL_LIMITS });
        spool.insert(spool_key("a"), view.clone());
        std::thread::sleep(Duration::from_millis(5));
        spool.insert(spool_key("b"), view.clone());
        std::thread::sleep(Duration::from_millis(5));
        assert!(spool.get(&spool_key("a")).is_some());
        spool.insert(spool_key("c"), view.clone());
        assert!(spool.get(&spool_key("b")).is_none());
        assert!(spool.get(&spool_key("a")).is_some() && spool.get(&spool_key("c")).is_some());
        spool.remove(&spool_key("a"));
        assert!(spool.get(&spool_key("a")).is_none());

        // 字节上限：合计超过就挤出，单个超过就不存。
        let spool = ChunkSpool::new(SpoolLimits { max_bytes: 100, ..SPOOL_LIMITS });
        spool.insert(spool_key("a"), view.clone());
        spool.insert(spool_key("b"), view.clone());
        spool.insert(spool_key("c"), view.clone());
        assert!(spool.get(&spool_key("a")).is_none());
        assert_eq!(spool.lock().values().map(|entry| entry.view.bytes()).sum::<usize>(), 80);
        spool.insert(spool_key("big"), spool_view(&[oid; 6]));
        assert!(spool.get(&spool_key("big")).is_none());
        // 构建预算扣除其他区间已占用的字节（同键的旧值不计），峰值不超过总上限。
        assert_eq!(spool.build_budget(&spool_key("d")), 20);
        assert_eq!(spool.build_budget(&spool_key("b")), 60);

        // 时效：空闲或存活超时即清理。
        for limits in [
            SpoolLimits { idle: Duration::from_millis(20), ..SPOOL_LIMITS },
            SpoolLimits { max_age: Duration::from_millis(20), ..SPOOL_LIMITS },
        ] {
            let spool = ChunkSpool::new(limits);
            spool.insert(spool_key("a"), view.clone());
            assert!(spool.get(&spool_key("a")).is_some());
            std::thread::sleep(Duration::from_millis(40));
            assert!(spool.get(&spool_key("a")).is_none());
            assert!(spool.lock().is_empty());
        }
    }

    /// 用指定 spool 逐块拉完一个区间，核对游标连续，返回全部提交。
    async fn pull_all(
        spool: &ChunkSpool,
        backend: &Backend,
        path: &str,
        base: Option<&str>,
        head: &str,
        limit: u32,
        include_merges: bool,
    ) -> (u64, Vec<ChangelogCommit>) {
        let mut first = changelog_chunk_in(spool, backend, path, base, head, 0, limit, include_merges, internal_request_id())
            .await
            .unwrap();
        let (base_oid, head_oid, total) = (first.base_oid.clone(), first.head_oid.clone(), first.total);
        let mut commits = std::mem::take(&mut first.commits);
        let mut next = first.next_cursor;
        while let Some(cursor) = next {
            assert_eq!(cursor, commits.len() as u64);
            let chunk = changelog_chunk_in(
                spool,
                backend,
                path,
                base_oid.as_deref(),
                &head_oid,
                cursor,
                limit,
                include_merges,
                internal_request_id(),
            )
            .await
            .unwrap();
            assert_eq!((chunk.cursor, chunk.total), (cursor, total));
            assert_eq!((&chunk.base_oid, &chunk.head_oid), (&base_oid, &head_oid));
            assert!(!chunk.commits.is_empty());
            commits.extend(chunk.commits);
            next = chunk.next_cursor;
        }
        assert_eq!(commits.len() as u64, total);
        (total, commits)
    }

    #[tokio::test]
    async fn chunk_spool_hits_falls_back_and_cleans_up() {
        let fixture = crate::test_support::git_fixture("changelog-spool");
        let repo = small_repo(&fixture);
        let backend = fixture.backend();
        let path = repo.to_string_lossy().into_owned();
        let root = repo_root(&path).unwrap();
        let head_oid = git(&repo, &["rev-parse", "v2"]);
        let base_oid = git(&repo, &["rev-parse", "v1"]);
        let expected = |merges: bool| -> Vec<String> {
            let mut args = vec!["rev-list"];
            if !merges {
                args.push("--no-merges");
            }
            args.push("v1..v2");
            git(&repo, &args).lines().map(str::to_string).collect()
        };
        let oids = |commits: &[ChangelogCommit]| commits.iter().map(|commit| commit.oid.clone()).collect::<Vec<_>>();

        // 参照：禁用 spool（字节上限 0）时每块都回退到 `log --skip`。
        let disabled = ChunkSpool::new(SpoolLimits { max_bytes: 0, ..SPOOL_LIMITS });
        let (total, reference) = pull_all(&disabled, &backend, &path, Some("v1"), "v2", 3, true).await;
        assert_eq!(total, 7);
        assert_eq!(oids(&reference), expected(true));
        assert_eq!(spool_counts(&disabled), (3, 0, 3));
        assert!(disabled.lock().is_empty());

        // 命中：首块列出一次，之后的块都从 spool 取；最后一块发出后立即清理。
        let spool = ChunkSpool::new(SPOOL_LIMITS);
        let first = changelog_chunk_in(&spool, &backend, &path, Some("v1"), "v2", 0, 3, true, internal_request_id())
            .await
            .unwrap();
        assert_eq!((first.total, first.next_cursor), (7, Some(3)));
        assert_eq!(spool_counts(&spool), (1, 0, 0));
        let key = SpoolKey {
            root: root.clone(),
            base: Some(base_oid.clone()),
            head: head_oid.clone(),
            include_merges: true,
        };
        assert_eq!(spool.get(&key).unwrap().total(), 7);
        let upper = head_oid.to_ascii_uppercase();
        let second = changelog_chunk_in(&spool, &backend, &path, Some(&base_oid), &upper, 3, 3, true, internal_request_id())
            .await
            .unwrap();
        assert_eq!(second.head_oid, head_oid);
        assert_eq!(spool_counts(&spool), (1, 1, 0));
        let past = changelog_chunk_in(&spool, &backend, &path, Some(&base_oid), &head_oid, 99, 3, true, internal_request_id())
            .await
            .unwrap();
        assert!(past.commits.is_empty() && past.next_cursor.is_none() && past.total == 7);
        assert!(spool.lock().is_empty(), "最后一块之后释放");
        let (_, hit) = pull_all(&spool, &backend, &path, Some("v1"), "v2", 3, true).await;
        assert_eq!(hit, reference);
        assert_eq!(spool_counts(&spool), (2, 4, 0));
        assert!(spool.lock().is_empty());

        // 不含合并提交是另一个键；元数据与 `log --skip` 的结果完全一致。
        let (_, no_merges) = pull_all(&spool, &backend, &path, Some("v1"), "v2", 2, false).await;
        let (_, no_merges_reference) = pull_all(&disabled, &backend, &path, Some("v1"), "v2", 2, false).await;
        assert_eq!(oids(&no_merges), expected(false));
        assert_eq!(no_merges, no_merges_reference);

        // 失效：过期后中途的块重新列出，结果不变。
        let expired = ChunkSpool::new(SpoolLimits { idle: Duration::ZERO, ..SPOOL_LIMITS });
        let (_, relisted) = pull_all(&expired, &backend, &path, Some("v1"), "v2", 3, true).await;
        assert_eq!(relisted, reference);
        assert_eq!(spool_counts(&expired), (3, 0, 0));
        assert!(expired.lock().is_empty());

        // spool 内容失效（提交不存在）：这一块回退到 `log --skip`，结果仍正确。
        let stale = ChunkSpool::new(SPOOL_LIMITS);
        let mut broken: Vec<String> = expected(true);
        broken[3] = "0".repeat(40);
        let broken: Vec<&str> = broken.iter().map(String::as_str).collect();
        stale.insert(key.clone(), spool_view(&broken));
        let chunk = changelog_chunk_in(&stale, &backend, &path, Some(&base_oid), &head_oid, 3, 3, true, internal_request_id())
            .await
            .unwrap();
        assert_eq!(chunk.commits, reference[3..6]);
        assert_eq!(chunk.next_cursor, Some(6));
        assert_eq!(spool_counts(&stale), (0, 1, 1));

        // 错误端点不进 spool。
        let error = changelog_chunk_in(&spool, &backend, &path, None, &"e".repeat(40), 0, 3, true, internal_request_id())
            .await
            .unwrap_err();
        assert_eq!(error.code, "commit_missing");
        assert!(spool.lock().is_empty());
    }

    fn fixture_script() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("scripts")
            .join("fixtures")
            .join("large-range.mjs")
    }

    /// 用 `scripts/fixtures/large-range.mjs`（git fast-import）构造区间仓库，返回仓库路径。
    fn large_range_repo(parent: &Path, commits: u64, files: u64) -> PathBuf {
        let repo = parent.join(format!("range-{commits}-{files}"));
        let output = Command::new("node")
            .arg(fixture_script())
            .args(["--out", &repo.to_string_lossy()])
            .args(["--commits", &commits.to_string(), "--files", &files.to_string()])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .output()
            .expect("需要 Node 来构造超大区间夹具");
        assert!(
            output.status.success(),
            "large-range.mjs 失败：{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let summary: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(summary["commits"], commits);
        assert_eq!(summary["files"], files);
        dunce::canonicalize(&repo).unwrap()
    }

    /// 在进度回报到 `cancel_at` 条时发出 `cancel_job`，验证取消无残留。
    async fn export_and_cancel(backend: &Backend, path: &str, out: &Path, job_id: &str, cancel_at: u64, request_id: u64) {
        let (file, target) = file_target_in(out, "cancelled.md");
        let id = job_id.to_string();
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = cancelled.clone();
        let sink: ProgressSink = Arc::new(move |event: ChangelogProgress| {
            if event.done >= cancel_at && !flag.swap(true, std::sync::atomic::Ordering::SeqCst) {
                assert!(crate::git::stream::cancel_job(&id).unwrap());
            }
        });
        let error = tag_changelog_export(
            backend,
            path,
            Some("range-base"),
            "range-head",
            &options(ChangelogGrouping::Conventional, false),
            &target,
            job_id,
            sink,
            1,
            request_id,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "cancelled");
        assert!(cancelled.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!file.exists());
        assert!(temp_leftovers(out).is_empty(), "{:?}", temp_leftovers(out));
        // 取消后同一 jobId 已注销。
        assert!(!crate::git::stream::cancel_job(job_id).unwrap());
    }

    /// 完成文件含全部提交：逐条核对短哈希与 `git rev-list` 一致。
    fn assert_contains_all_commits(repo: &Path, text: &str, expected: u64) {
        let lines = entry_lines(text);
        assert_eq!(lines.len() as u64, expected);
        let mut written: Vec<String> = lines
            .iter()
            .map(|line| {
                let start = line.rfind("(`").unwrap() + 2;
                line[start..start + 7].to_string()
            })
            .collect();
        let listed = git(repo, &["rev-list", "--no-merges", "range-base..range-head"]);
        let mut listed: Vec<String> = listed.lines().map(|oid| oid[..7].to_string()).collect();
        written.sort();
        listed.sort();
        assert_eq!(written, listed);
    }

    /// 非 ignore 的流式回归：5000 提交 / 50000 文件，测试后端的缓冲输出上限只有 1 MiB，
    /// 区间文件清单与日志都远超这个上限，只有流式路径才能完成。
    #[tokio::test]
    async fn streaming_range_exceeds_buffered_limits() {
        let fixture = crate::test_support::git_fixture("changelog-stream");
        let repo = large_range_repo(fixture.path(), 5_000, 50_000);
        let backend = fixture.backend();
        let path = repo.to_string_lossy().into_owned();
        let out = crate::test_support::TempDir::new("changelog-stream-out");

        // 分组导出：规模先报、进度递增、文件含全部提交。
        let (file, target) = file_target_in(out.path(), "CHANGELOG.md");
        let (sink, events) = recorder();
        let result = tag_changelog_export(
            &backend,
            &path,
            Some("range-base"),
            "range-head",
            &options(ChangelogGrouping::Conventional, false),
            &target,
            "cl-stream-grouped",
            sink,
            1,
            820,
        )
        .await
        .unwrap();
        assert_eq!((result.total, result.written), (5_000, 5_000));
        let events = events.lock().unwrap().clone();
        assert_progress(&events, 5_000);
        assert!(events.iter().filter(|event| event.phase == ChangelogPhase::Writing).count() >= 5);
        let text = fs::read_to_string(&file).unwrap();
        assert_contains_all_commits(&repo, &text, 5_000);
        assert!(text.contains("### 破坏性变更 (625)"), "{}", &text[..400]);
        assert!(temp_leftovers(out.path()).is_empty());

        // 剪贴板：≤ 上限时正文带回；含起点提交（5001 个）时超过上限。
        let (sink, _) = recorder();
        let clip = tag_changelog_export(
            &backend,
            &path,
            Some("range-base"),
            "range-head",
            &options(ChangelogGrouping::Time, false),
            &ChangelogTarget::Clipboard,
            "cl-stream-clip",
            sink,
            1,
            821,
        )
        .await
        .unwrap();
        assert_eq!(entry_lines(clip.content.as_deref().unwrap()).len(), 5_000);
        let (sink, _) = recorder();
        let error = tag_changelog_export(
            &backend,
            &path,
            None,
            "range-head",
            &options(ChangelogGrouping::Time, false),
            &ChangelogTarget::Clipboard,
            "cl-stream-clip",
            sink,
            1,
            822,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "clipboard_too_large");

        // 取消：无残留。
        export_and_cancel(&backend, &path, out.path(), "cl-stream-cancel", 1_000, 823).await;

        // 区间文件分页：超过重命名探测阈值自动降级；深页与末页正确。
        let generation = backend.scheduler.current_generation(&repo_key(&repo));
        let first = crate::git::range_files::compare_files_page(
            &backend, &path, Some("range-base"), "range-head", 0, 2_000, Some("cl-stream-page"), generation, 824,
        )
        .await
        .unwrap();
        assert_eq!(first.total, 50_000);
        assert!(!first.rename_detection);
        assert_eq!(first.files.len(), 2_000);
        assert!(first.has_more);
        assert_eq!(first.files[0].path, "files/000/00/0000000.txt");
        assert!(first.files.iter().all(|file| file.status == "added" && file.additions.is_some_and(|lines| lines >= 1)));
        let last = crate::git::range_files::compare_files_page(
            &backend, &path, Some("range-base"), "range-head", 49_000, 2_000, None, generation, 825,
        )
        .await
        .unwrap();
        assert_eq!(last.files.len(), 1_000);
        assert!(!last.has_more);
        assert_eq!(last.files.last().unwrap().path, "files/004/99/0049999.txt");
    }

    // ----- large_range：≥10 万提交、≥100 万文件（#[ignore]，发布前手动运行） -----

    /// 进程当前常驻内存（字节）。不支持的平台返回 None。
    fn current_rss() -> Option<u64> {
        #[cfg(target_os = "linux")]
        {
            let status = fs::read_to_string("/proc/self/status").ok()?;
            let line = status.lines().find(|line| line.starts_with("VmRSS:"))?;
            let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
            Some(kb * 1024)
        }
        #[cfg(windows)]
        {
            #[repr(C)]
            #[derive(Default)]
            struct ProcessMemoryCounters {
                cb: u32,
                page_fault_count: u32,
                peak_working_set_size: usize,
                working_set_size: usize,
                quota_peak_paged_pool_usage: usize,
                quota_paged_pool_usage: usize,
                quota_peak_non_paged_pool_usage: usize,
                quota_non_paged_pool_usage: usize,
                pagefile_usage: usize,
                peak_pagefile_usage: usize,
            }
            #[link(name = "kernel32")]
            extern "system" {
                fn GetCurrentProcess() -> isize;
                fn K32GetProcessMemoryInfo(process: isize, counters: *mut ProcessMemoryCounters, cb: u32) -> i32;
            }
            let mut counters = ProcessMemoryCounters {
                cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
                ..Default::default()
            };
            let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
            (ok != 0).then_some(counters.working_set_size as u64)
        }
        #[cfg(not(any(target_os = "linux", windows)))]
        {
            None
        }
    }

    /// 后台每 10 ms 采样常驻内存，返回运行期间的峰值增量。
    struct RssSampler {
        baseline: u64,
        peak: Arc<std::sync::atomic::AtomicU64>,
        stop: Arc<std::sync::atomic::AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl RssSampler {
        fn start() -> Option<Self> {
            let baseline = current_rss()?;
            let peak = Arc::new(std::sync::atomic::AtomicU64::new(baseline));
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let thread = {
                let peak = peak.clone();
                let stop = stop.clone();
                std::thread::spawn(move || {
                    while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                        if let Some(rss) = current_rss() {
                            peak.fetch_max(rss, std::sync::atomic::Ordering::Relaxed);
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                })
            };
            Some(Self { baseline, peak, stop, thread: Some(thread) })
        }

        fn finish(mut self) -> u64 {
            self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
            if let Some(thread) = self.thread.take() {
                thread.join().unwrap();
            }
            self.peak.load(std::sync::atomic::Ordering::Relaxed).saturating_sub(self.baseline)
        }
    }

    struct ScaleReport {
        commits: u64,
        files: u64,
        peak_delta: Option<u64>,
        export_secs: f64,
        pages_secs: f64,
    }

    async fn run_scale(parent: &Path, commits: u64, files: u64, request_base: u64) -> ScaleReport {
        let started = Instant::now();
        let repo = large_range_repo(parent, commits, files);
        eprintln!("[large_range] 夹具 {commits} 提交 / {files} 文件：{:.1}s", started.elapsed().as_secs_f64());
        let fixture = crate::test_support::git_fixture("large-range-backend");
        let backend = fixture.backend();
        let path = repo.to_string_lossy().into_owned();
        let out = crate::test_support::TempDir::new("large-range-out");
        let (file, target) = file_target_in(out.path(), "CHANGELOG.md");

        let sampler = RssSampler::start();
        let started = Instant::now();
        let events: Events = Arc::new(Mutex::new(Vec::new()));
        let sink_events = events.clone();
        // 进度只保留计数与少量样本，避免测试自身的记录随规模增长影响内存测量。
        let sink: ProgressSink = Arc::new(move |event| {
            let mut events = sink_events.lock().unwrap();
            if events.len() < 4_096 {
                events.push(event);
            }
        });
        let result = tag_changelog_export(
            &backend,
            &path,
            Some("range-base"),
            "range-head",
            &options(ChangelogGrouping::Conventional, false),
            &target,
            &format!("large-range-{commits}"),
            sink,
            1,
            request_base,
        )
        .await
        .unwrap();
        let export_secs = started.elapsed().as_secs_f64();
        let started = Instant::now();
        let generation = backend.scheduler.current_generation(&repo_key(&repo));
        let first = crate::git::range_files::compare_files_page(
            &backend, &path, Some("range-base"), "range-head", 0, 2_000, None, generation, request_base + 1,
        )
        .await
        .unwrap();
        let deep_offset = (files - 1_000) as u32;
        let deep = crate::git::range_files::compare_files_page(
            &backend, &path, Some("range-base"), "range-head", deep_offset, 2_000, None, generation, request_base + 2,
        )
        .await
        .unwrap();
        let pages_secs = started.elapsed().as_secs_f64();
        let peak_delta = sampler.map(RssSampler::finish);

        assert_eq!((result.total, result.written), (commits, commits));
        assert_progress(&events.lock().unwrap(), commits);
        assert_eq!(first.total, files);
        assert!(!first.rename_detection);
        assert_eq!(first.files.len(), 2_000);
        assert_eq!(deep.files.len(), 1_000);
        assert!(!deep.has_more);
        let text = fs::read_to_string(&file).unwrap();
        assert_contains_all_commits(&repo, &text, commits);
        drop(text);
        assert!(temp_leftovers(out.path()).is_empty());
        export_and_cancel(&backend, &path, out.path(), &format!("large-range-cancel-{commits}"), 10_000, request_base + 3).await;
        ScaleReport { commits, files, peak_delta, export_secs, pages_secs }
    }

    fn env_scale(name: &str, default: u64) -> u64 {
        std::env::var(name).ok().and_then(|value| value.parse().ok()).unwrap_or(default)
    }

    /// 超大区间：规模先报、进度递增、取消无残留、完成文件含全部提交，
    /// 且进程常驻内存峰值不随规模线性增长（小规模与大规模相差 10 倍，峰值增量远小于 10 倍）。
    ///
    /// 运行：`cargo test --release --manifest-path src-tauri/Cargo.toml large_range -- --ignored --nocapture`；
    /// 规模可用 `TWIGLANE_LARGE_RANGE_COMMITS` / `TWIGLANE_LARGE_RANGE_FILES` 调整（默认 10 万 / 100 万）。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "长耗时：构造 ≥10 万提交、≥100 万文件的仓库，发布前手动运行"]
    async fn large_range_streams_with_bounded_memory() {
        let commits = env_scale("TWIGLANE_LARGE_RANGE_COMMITS", 100_000);
        let files = env_scale("TWIGLANE_LARGE_RANGE_FILES", 1_000_000);
        assert!(commits >= 10 && files.is_multiple_of(commits) && files.is_multiple_of(10) && commits.is_multiple_of(10));
        let parent = crate::test_support::TempDir::new("large-range");
        let small = run_scale(parent.path(), commits / 10, files / 10, 900_000).await;
        let large = run_scale(parent.path(), commits, files, 900_100).await;
        for report in [&small, &large] {
            eprintln!(
                "[large_range] {} 提交 / {} 文件：导出 {:.1}s，分页 {:.1}s，常驻内存峰值增量 {}",
                report.commits,
                report.files,
                report.export_secs,
                report.pages_secs,
                report
                    .peak_delta
                    .map(|bytes| format!("{:.1} MiB", bytes as f64 / 1_048_576.0))
                    .unwrap_or_else(|| "（本平台未测量）".into())
            );
        }
        if let (Some(small_peak), Some(large_peak)) = (small.peak_delta, large.peak_delta) {
            // 规模 ×10：线性增长会到约 10 倍；允许 3 倍加 64 MiB 的抖动余量。
            assert!(
                large_peak <= small_peak * 3 + 64 * 1024 * 1024,
                "常驻内存峰值随规模增长：小规模 {small_peak} B，大规模 {large_peak} B"
            );
        }
    }
}
