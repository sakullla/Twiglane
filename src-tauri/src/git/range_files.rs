//! R6/R7：区间文件列表分页与部分统计（契约层占位）。
//!
//! 领域实现（T2）基于 `stream.rs`：流式 `git diff-tree -z -r --name-status --find-renames -l1000`
//! 跳过 `offset` 条、收集 `limit` 条、其余只计数得到 `total`；统计只保留当前页路径；超大区间自动
//! 关闭重命名探测并以 `rename_detection = false` 标注。旧 `compare_files` 保持不变。

// 契约层：领域实现接入前，部分常量与入口只由远端 agent 或测试引用。
#![allow(dead_code)]

use crate::error::AppError;
use crate::git::ops::Backend;
use crate::model::CompareFilesPage;

/// 每页默认条数。
pub const DEFAULT_PAGE_LIMIT: u32 = 2_000;
/// 每页条数上限（远端单页响应须控制在 4 MiB 内）。
pub const MAX_PAGE_LIMIT: u32 = 5_000;

/// 读取 `base..head` 的一页文件清单；`base` 为空表示与空树比较。`job_id` 给出时可经 `cancel_job` 取消。
#[allow(clippy::too_many_arguments)]
pub async fn compare_files_page(
    backend: &Backend,
    path: &str,
    base: Option<&str>,
    head: &str,
    offset: u32,
    limit: u32,
    job_id: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<CompareFilesPage, AppError> {
    if let Some(job_id) = job_id {
        crate::git::stream::validate_job_id(job_id)?;
    }
    let _ = (backend, path, base, head, offset, limit, generation, request_id);
    Err(super::not_implemented("分页读取区间文件"))
}
