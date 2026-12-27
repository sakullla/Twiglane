//! 唤起 cliora 的固定 scheme。链接的生成与校验在 twiglane-integrations 的 `cliora`。

use tauri::{AppHandle, Runtime};

use crate::cliora::validate_inbound;
use crate::error::AppError;

/// 打开 cliora 的固定 scheme。只允许已校验过的 `cliora://review`。
pub(crate) fn open_in_cliora<R: Runtime>(
    app: &AppHandle<R>,
    url: &str,
) -> Result<(), AppError> {
    validate_inbound(url)?;
    open_checked_cliora(app, url)
}

/// Only called with a receipt built or validated in Rust.
pub(crate) fn open_checked_cliora<R: Runtime>(app: &AppHandle<R>, url: &str) -> Result<(), AppError> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|error| AppError::new("cliora_unavailable", format!("无法唤起 cliora：{error}")))
}

/// 后台回送：只把回执交给 cliora，不让它抢走 Twiglane 的前台。
/// macOS 用 `open -g`（参数数组，不经过 shell）在后台打开链接；其他平台照常打开，
/// 随后再把 Twiglane 窗口拉回前台，抵消 cliora 收到链接时的自我聚焦。
pub(crate) fn notify_cliora<R: Runtime>(
    app: &AppHandle<R>,
    url: &str,
) -> Result<(), AppError> {
    validate_inbound(url)?;
    notify_checked_cliora(app, url)
}

pub(crate) fn notify_checked_cliora<R: Runtime>(app: &AppHandle<R>, url: &str) -> Result<(), AppError> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        let status = std::process::Command::new("/usr/bin/open")
            .arg("-g")
            .arg(url)
            .status()
            .map_err(|error| AppError::new("cliora_unavailable", format!("无法唤起 cliora：{error}")))?;
        if !status.success() {
            return Err(AppError::new(
                "cliora_unavailable",
                "无法唤起 cliora：系统没有找到处理 cliora 链接的应用。",
            ));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        open_checked_cliora(app, url)?;
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            for delay in [250u64, 750] {
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                crate::bring_to_front(&handle);
            }
        });
        Ok(())
    }
}

pub(crate) fn open_workspace<R: Runtime>(
    app: &AppHandle<R>,
    path: &str,
    repository_id: &str,
) -> Result<(), AppError> {
    let url = crate::workspaces::build_cliora_workspace_url(path, repository_id)?;
    open_checked_cliora(app, &url)
}
