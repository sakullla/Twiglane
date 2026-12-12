//! R6：流式 Git 读取、单任务取消与进度通道基础设施（契约层占位）。
//!
//! 现有 runner 全量缓冲输出（8 MiB / 120 s 上限），无法支撑超大区间。领域实现（T2）在这里提供：
//! - `run_git_streaming`：逐块读取 stdout、按分隔符切记录回调，不累积全部输出；stderr 有上限；
//!   空闲超时（默认 60 s 无输出即失败）+ 可选总时长上限；运行于独立的「长读」通道（并发 1），
//!   不占普通读槽、不持写锁。
//! - 任务登记表：`jobId → 取消令牌`；`cancel_job` 取消即终止子进程。
//!
//! 契约层只固定 `jobId` 的格式与 `cancel_job` 的入口，供 IPC 与前端先行接入。

// 契约层：领域实现接入前，部分常量与入口只由远端 agent 或测试引用。
#![allow(dead_code)]

use crate::error::AppError;

/// `jobId` 的长度上限：前端生成的短标识（如 UUID 或 `changelog-<n>`）。
pub const MAX_JOB_ID_LEN: usize = 64;

/// 校验前端给出的任务标识：1–64 个 ASCII 字母、数字、下划线或连字符。
pub fn validate_job_id(job_id: &str) -> Result<(), AppError> {
    let valid = !job_id.is_empty()
        && job_id.len() <= MAX_JOB_ID_LEN
        && job_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    if valid {
        Ok(())
    } else {
        Err(AppError::new("invalid_job", "任务标识无效，没有执行。"))
    }
}

/// 取消一个在途的长任务（变更日志导出、区间文件分页）。
///
/// 返回 `true` 表示找到该任务并已发出取消；任务已结束或不存在时返回 `false`（不是错误）。
pub fn cancel_job(job_id: &str) -> Result<bool, AppError> {
    validate_job_id(job_id)?;
    Err(super::not_implemented("取消长任务"))
}

#[cfg(test)]
mod tests {
    use super::validate_job_id;

    #[test]
    fn job_ids_are_short_tokens() {
        assert!(validate_job_id("changelog-1").is_ok());
        assert!(validate_job_id("a_B-9").is_ok());
        for bad in ["", "has space", "slash/1", "x".repeat(65).as_str(), "中文"] {
            assert_eq!(validate_job_id(bad).unwrap_err().code, "invalid_job", "{bad}");
        }
    }
}
