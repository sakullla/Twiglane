//! 应用内更新：启动后的静默自动检查，以及更新可用事件的负载构造。
//!
//! 自动检查由 lib.rs 的 setup 延迟 20 秒触发；此处只负责静默边界与
//! `twiglane:update-available` 事件的 payload（camelCase，对齐 ipc 惯例）。

use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_updater::UpdaterExt;

/// 自动检查发现新版本时发给前端的事件名。
const UPDATE_AVAILABLE_EVENT: &str = "twiglane:update-available";

/// 安装支持判定：仅 Linux 非 AppImage（例如 deb 安装）为 false。
fn install_supported_on(linux: bool, has_appimage: bool) -> bool {
    !linux || has_appimage
}

/// 当前进程的安装支持判定。AppImage 运行时才有 APPIMAGE 环境变量。
/// 同时暴露给 `update_install_supported` 命令：启动自动检查的事件只在发现新版本时
/// 发出（离线/端点不可用的会话收不到），手动检查路径靠命令补同一判定。
pub(crate) fn install_supported() -> bool {
    install_supported_on(
        cfg!(target_os = "linux"),
        std::env::var_os("APPIMAGE").is_some(),
    )
}

/// 查询当前安装方式是否支持应用内安装（前端手动检查路径使用）。
#[tauri::command]
pub(crate) fn update_install_supported() -> bool {
    install_supported()
}

#[derive(Clone, Debug, Serialize)]
struct UpdateAvailable {
    version: String,
    notes: String,
    #[serde(rename = "installSupported")]
    install_supported: bool,
}

/// 静默自动检查：updater 不可用（密钥/端点未配置）或检查失败一律直接
/// 返回，不 emit 也不打断启动。
pub(crate) async fn auto_check_update<R: Runtime>(app: &AppHandle<R>) {
    let updater = match app.updater() {
        Ok(updater) => updater,
        Err(_) => return,
    };
    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) | Err(_) => return,
    };
    let notes = update.body.unwrap_or_default();
    emit_update_available(app, &update.version, notes);
}

fn emit_update_available<R: Runtime>(app: &AppHandle<R>, version: &str, notes: String) {
    let _ = app.emit(
        UPDATE_AVAILABLE_EVENT,
        UpdateAvailable {
            version: version.to_string(),
            notes,
            install_supported: install_supported(),
        },
    );
}
