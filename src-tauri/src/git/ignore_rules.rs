//! R10：忽略规则编辑与取消跟踪（契约层占位）。
//!
//! 领域实现（T4）：`.gitignore`（仓库根）与 `.git/info/exclude` 的读取返回内容 + SHA-256；保存携带
//! `expected_hash`，不一致返回 `file_changed`。保存后可列出「被忽略但仍跟踪」的文件
//! （`ls-files -z -ci --exclude-standard`，最多 5000 条 + 总数），用户勾选后
//! `git rm --cached --pathspec-from-file=- --pathspec-file-nul` 取消跟踪（写锁 + generation）。

// 契约层：领域实现接入前，部分常量与入口只由远端 agent 或测试引用。
#![allow(dead_code)]

use crate::error::AppError;
use crate::git::ops::Backend;
use crate::model::{
    IgnoreFileContent, IgnoreFileKind, IgnoreFileWriteResult, IgnoredTrackedFiles, UntrackResult,
};

/// 忽略规则文件大小上限。
pub const MAX_IGNORE_FILE_BYTES: usize = 1024 * 1024;
/// 「被忽略但仍跟踪」最多返回的条数。
pub const MAX_IGNORED_TRACKED: usize = 5_000;

pub async fn ignore_file_read(
    backend: &Backend,
    path: &str,
    kind: IgnoreFileKind,
    generation: u64,
    request_id: u64,
) -> Result<IgnoreFileContent, AppError> {
    let _ = (backend, path, kind, generation, request_id);
    Err(super::not_implemented("读取忽略规则"))
}

/// 保存忽略规则；`expected_hash` 为读取时的哈希（文件原本不存在时为空串或 `None`）。
#[allow(clippy::too_many_arguments)]
pub async fn ignore_file_write(
    backend: &Backend,
    path: &str,
    kind: IgnoreFileKind,
    content: &str,
    expected_hash: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<IgnoreFileWriteResult, AppError> {
    let _ = (backend, path, kind, content, expected_hash, generation, request_id);
    Err(super::not_implemented("保存忽略规则"))
}

pub async fn ignored_tracked_files(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<IgnoredTrackedFiles, AppError> {
    let _ = (backend, path, generation, request_id);
    Err(super::not_implemented("列出被忽略但仍跟踪的文件"))
}

pub async fn untrack_paths(
    backend: &Backend,
    path: &str,
    paths: &[String],
    generation: u64,
    request_id: u64,
) -> Result<UntrackResult, AppError> {
    let _ = (backend, path, paths, generation, request_id);
    Err(super::not_implemented("取消跟踪"))
}
