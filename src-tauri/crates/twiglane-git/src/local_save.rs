//! 把导出内容保存到用户选择的本机文件。

use std::path::PathBuf;

use crate::error::AppError;
use crate::ops;

pub fn validate_local_save_path(path: &str) -> Result<PathBuf, AppError> {
    let target = ops::validate_input_path(path)?;
    if target.is_dir() {
        return Err(AppError::new(
            "not_file",
            "目标路径是目录，未写入文件。",
        ));
    }
    let Some(parent) = target.parent() else {
        return Err(AppError::new(
            "invalid_path",
            "目标文件路径缺少父目录，未写入文件。",
        ));
    };
    if !parent.exists() || !parent.is_dir() {
        return Err(AppError::new(
            "path_missing",
            "目标目录不存在，未写入文件。",
        ));
    }
    Ok(target)
}

pub fn write_bounded_local_file(
    path: &str,
    bytes: &[u8],
    max_bytes: usize,
    label: &str,
) -> Result<(PathBuf, u64), AppError> {
    if bytes.len() > max_bytes {
        return Err(AppError::new(
            "file_too_large",
            format!("{label}超过 4 MiB 上限，未写入文件。"),
        ));
    }
    let target = validate_local_save_path(path)?;
    crate::atomic::atomic_write(&target, bytes).map_err(|error| {
        AppError::new(
            "file_write_failed",
            format!(
                "无法保存{label}：{}",
                crate::redact::redact_error_text(&error.to_string())
            ),
        )
    })?;
    Ok((target, bytes.len() as u64))
}
