//! R2/R3/R5：标签移动、受 lease 保护的强制推送、拉取远程标签与签名验证（契约层占位）。
//!
//! 领域实现（T3）：
//! - `tag_move`：写锁内 `rev-parse refs/tags/<name>` 比对 `expected_oid`（标签对象 oid，见
//!   `TagRecord::object_oid`），不一致返回 `tag_changed`；通过后 `git tag -f`，轻量保持轻量。
//! - `tag_push_force`：`--force-with-lease=refs/tags/<name>:<expected>`（无远程记录时期望不存在），
//!   复用 `push_tag_with_credential` 的认证重试链路。期望值取 `RemoteTag::object_oid`。
//! - `tag_fetch`：单个 / 批量（每批 ≤ 200 refspec，refspec 不带 `+`）或全部；冲突逐条报告。
//! - `tag_verify`：`git verify-tag --raw` 输出分类为 valid / invalid / unverifiable。

// 契约层：领域实现接入前，部分常量与入口只由远端 agent 或测试引用。
#![allow(dead_code)]

use crate::error::AppError;
use crate::git::credential::HttpCredential;
use crate::git::ops::Backend;
use crate::model::{TagFetchResult, TagState, TagVerifyReport};

/// 单次 `tag_fetch` 的 refspec 批大小。
pub const FETCH_BATCH: usize = 200;
/// 单次 `tag_verify` 最多验证的标签数。
pub const MAX_VERIFY: usize = 500;

/// 移动 / 重打标签到 `target`；`message` 为空时保持轻量（原为轻量时），`sign` 时以 `-s` 重打。
#[allow(clippy::too_many_arguments)]
pub async fn tag_move(
    backend: &Backend,
    path: &str,
    name: &str,
    expected_oid: &str,
    target: &str,
    message: Option<&str>,
    sign: bool,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    let _ = (backend, path, name, expected_oid, target, message, sign, generation, request_id);
    Err(super::not_implemented("移动标签"))
}

/// 以 lease 保护强制推送标签；`expected_remote_oid` 为空表示要求远程不存在该标签。
#[allow(clippy::too_many_arguments)]
pub async fn tag_push_force(
    backend: &Backend,
    path: &str,
    remote: &str,
    name: &str,
    expected_remote_oid: Option<&str>,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<TagState, AppError> {
    let _ = (backend, path, remote, name, expected_remote_oid, generation, request_id, credential);
    Err(super::not_implemented("强制推送标签"))
}

/// 从远程拉取标签：`names` 为 `None` 表示全部（`fetch --tags --no-prune`）。不覆盖本地同名不同指向的标签。
#[allow(clippy::too_many_arguments)]
pub async fn tag_fetch(
    backend: &Backend,
    path: &str,
    remote: &str,
    names: Option<&[String]>,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<TagFetchResult, AppError> {
    let _ = (backend, path, remote, names, generation, request_id, credential);
    Err(super::not_implemented("拉取远程标签"))
}

/// 验证标签签名（只读）。
pub async fn tag_verify(
    backend: &Backend,
    path: &str,
    names: &[String],
    generation: u64,
    request_id: u64,
) -> Result<TagVerifyReport, AppError> {
    let _ = (backend, path, names, generation, request_id);
    Err(super::not_implemented("验证标签签名"))
}
