//! R6：超大区间变更日志导出（契约层占位）。
//!
//! 领域实现（T2）：
//! 1. 端点先 `rev-parse` 固定为 oid，`rev-list --count` 得总数并先回报规模；
//! 2. 经 `stream.rs` 流式读取 `git log --format=%H%x1f%an%x1f%aI%x1f%s%x1e [--no-merges] <base>..<head>`；
//! 3. 时间序直接写入流式原子文件；Conventional Commits 分组按类型写入分段临时文件后拼接；
//! 4. 每 1000 条或 200 ms 回报进度；
//! 5. 剪贴板目标仅在 `total ≤ CLIPBOARD_MAX_COMMITS` 且输出 ≤ `CLIPBOARD_MAX_BYTES` 时在内存生成，
//!    否则返回 `clipboard_too_large`。
//!
//! 远端仓库：agent 提供只读 `changelogChunk`（每块 ≤ `CHUNK_LIMIT` 条元数据），桌面端经
//! [`ChunkSource`] 循环拉取并在本机流式写出（[`export_from_chunks`]）。

// 契约层：领域实现接入前，部分常量与入口只由远端 agent 或测试引用。
#![allow(dead_code)]

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use crate::error::AppError;
use crate::git::ops::Backend;
use crate::model::{
    ChangelogChunk, ChangelogExportResult, ChangelogOptions, ChangelogProgress, ChangelogTarget,
};

/// 剪贴板目标的提交数上限（初定值，实测后调参）。
pub const CLIPBOARD_MAX_COMMITS: u64 = 5_000;
/// 剪贴板目标的输出字节上限。
pub const CLIPBOARD_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// 远端 `changelogChunk` 每块最多返回的提交数（远低于 4 MiB 响应上限）。
pub const CHUNK_LIMIT: u32 = 2_000;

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
    crate::git::stream::validate_job_id(job_id)?;
    let _ = (backend, path, base, head, options, target, progress, generation, request_id);
    Err(super::not_implemented("导出完整变更日志"))
}

/// 远端 agent 的只读入口：从 `cursor`（已发提交数）开始的一块提交元数据。
#[allow(dead_code)]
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
    let _ = (backend, path, base, head, cursor, limit, include_merges, generation, request_id);
    Err(super::not_implemented("分块读取变更日志"))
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
    crate::git::stream::validate_job_id(job_id)?;
    let _ = (source, base, head, options, target, progress);
    Err(super::not_implemented("导出远端仓库的完整变更日志"))
}
