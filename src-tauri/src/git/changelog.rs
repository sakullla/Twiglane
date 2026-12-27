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
