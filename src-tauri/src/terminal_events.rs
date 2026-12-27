use crate::terminal::{
    TerminalEvents, TerminalExitEvent, TerminalOutputEvent, EXIT_EVENT, OUTPUT_EVENT,
};

/// 生产事件出口：通过 Tauri 广播给界面。终端会话本身不依赖 Webview 生命周期。
///
/// 只在桌面进程里存在：远端 agent 用自己的事件出口（协议帧）实现同一个 `TerminalEvents`。
pub struct AppEvents {
    app: tauri::AppHandle,
}

impl AppEvents {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

impl TerminalEvents for AppEvents {
    fn output(&self, event: TerminalOutputEvent) {
        use tauri::Emitter;
        let _ = self.app.emit(OUTPUT_EVENT, event);
    }

    fn exit(&self, event: TerminalExitEvent) {
        use tauri::Emitter;
        let _ = self.app.emit(EXIT_EVENT, event);
    }
}
