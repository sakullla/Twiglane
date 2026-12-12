//! R9：应用内身份档案的校验与应用（契约层占位）。
//!
//! 档案持久化在 `state.rs`（`identity_profiles` / `identity_prompt_dismissed`）。领域实现（T4）：
//! - `validate_identity_profiles`：保存前校验（字段长度、邮箱格式、规则数，`reject_secret_draft`
//!   拒绝私钥内容）；
//! - `identity_profile_apply`：在一个配置动作守卫内依次写 local `user.name`、`user.email` 以及档案
//!   中有值的 `gpg.format`、`user.signingkey`、`commit.gpgsign`；部分失败时报告已写项与失败项。
//!
//! 远端仓库不经这里：前端逐项调用 agent 现有的 `gitConfigSet`。

// 契约层：领域实现接入前，部分常量与入口只由远端 agent 或测试引用。
#![allow(dead_code)]

use crate::error::AppError;
use crate::git::ops::Backend;
use crate::model::{IdentityApplyResult, IdentityProfile, IdentityProfilesState};

/// 最多保存的档案数。
pub const MAX_PROFILES: usize = 64;
/// 单个档案最多的匹配规则数。
pub const MAX_RULES: usize = 32;

/// 保存前校验并规范化身份档案。
pub fn validate_identity_profiles(
    state: IdentityProfilesState,
) -> Result<IdentityProfilesState, AppError> {
    let _ = state;
    Err(super::not_implemented("保存身份档案"))
}

/// 把档案写入本地仓库的 local 配置。
pub async fn identity_profile_apply(
    backend: &Backend,
    path: &str,
    profile: &IdentityProfile,
    generation: u64,
    request_id: u64,
) -> Result<IdentityApplyResult, AppError> {
    let _ = (backend, path, profile, generation, request_id);
    Err(super::not_implemented("应用身份档案"))
}
