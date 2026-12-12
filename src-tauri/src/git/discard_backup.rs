//! R17：放弃改动前的内容备份与恢复（契约层占位）。
//!
//! 领域实现（T5）：在放弃写入的同一写锁内、执行前对受影响路径 `hash-object -w` 并记录索引条目，
//! 清单写到 `.git/twiglane/discards/<ts>-<seq>.json`；上限最近 50 条、7 天、单次 200 MiB。恢复前
//! 比对当前内容与清单中的「放弃后预期哈希」，不一致的列为冲突，只有在 `overwrite` 中确认的才覆盖。

// 契约层：领域实现接入前，部分常量与入口只由远端 agent 或测试引用。
#![allow(dead_code)]

use crate::error::AppError;
use crate::git::ops::Backend;
use crate::model::{DiscardBackupList, DiscardRestoreResult};

/// 最多保留的备份清单数。
pub const MAX_BACKUPS: usize = 50;
/// 备份有效期（秒）。
pub const BACKUP_TTL_SECS: i64 = 7 * 24 * 60 * 60;
/// 单次放弃的备份总量上限。
pub const MAX_BACKUP_BYTES: u64 = 200 * 1024 * 1024;

/// 列出最近的放弃备份（新的在前）。
pub async fn discard_backups_list(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<DiscardBackupList, AppError> {
    let _ = (backend, path, generation, request_id);
    Err(super::not_implemented("列出放弃备份"))
}

/// 从备份恢复：`paths` 为空表示恢复清单内全部文件；`overwrite` 为已确认覆盖的冲突路径。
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
    let _ = (backend, path, id, paths, overwrite, generation, request_id);
    Err(super::not_implemented("从放弃备份恢复"))
}
