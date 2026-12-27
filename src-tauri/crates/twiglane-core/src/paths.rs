use std::path::{Path, PathBuf};

use crate::error::AppError;
use crate::redact::redact_error_text;

pub fn canonical_existing(path: &Path) -> Result<PathBuf, AppError> {
    dunce::canonicalize(path).map_err(|error| {
        AppError::new(
            "path_unreadable",
            format!(
                "无法解析路径，未修改文件。{}",
                redact_error_text(&error.to_string())
            ),
        )
    })
}

pub fn repo_key(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
