use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::error::AppError;
use crate::terminal::{TerminalActivity, TerminalCloseRequested, CLOSE_REQUESTED_EVENT};

#[derive(Default)]
pub(crate) struct ExitGuard(Mutex<Phase>);

#[derive(Default)]
enum Phase {
    #[default]
    Starting,
    Ready,
    Awaiting(String),
    Exiting,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Answer {
    Ready,
    Cancel,
    Finish,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloseRequest {
    request_id: String,
    #[serde(flatten)]
    terminals: TerminalCloseRequested,
}

impl Phase {
    /// 界面接管后，即使没有终端也要让编辑器检查全部工作树。
    /// 重复 CloseRequested / ExitRequested 沿用当前请求号。
    fn request(&mut self, active: bool) -> Option<String> {
        // 最终退出事件排队期间若新建了终端，重新开始确认，取消后恢复保护。
        if active && matches!(self, Self::Exiting) {
            *self = Self::Ready;
        }
        match self {
            Self::Starting | Self::Exiting => None,
            Self::Ready => {
                let id = uuid::Uuid::new_v4().to_string();
                *self = Self::Awaiting(id.clone());
                Some(id)
            }
            Self::Awaiting(id) => Some(id.clone()),
        }
    }

    fn answer(&mut self, answer: Answer, id: Option<&str>, active: bool) -> Result<bool, AppError> {
        if matches!(answer, Answer::Ready) {
            if !matches!(self, Self::Exiting) {
                *self = Self::Ready;
            }
            return Ok(false);
        }
        if !matches!(self, Self::Awaiting(current) if Some(current.as_str()) == id) {
            return Err(AppError::new(
                "exit_stale",
                "关窗请求已失效，请重新关闭窗口。",
            ));
        }
        if matches!(answer, Answer::Cancel) {
            *self = Self::Ready;
            return Ok(false);
        }
        if active {
            // 在处理草稿时又开了终端。保持原请求，交给界面询问。
            return Ok(false);
        }
        *self = Self::Exiting;
        Ok(true)
    }
}

impl ExitGuard {
    pub(crate) fn reset(&self) {
        *self.0.lock().unwrap() = Phase::Starting;
    }
}

/// 前端监听就绪前保留原生启动阶段的行为。之后避免在草稿处理完之前停止 Git 或 SSH。
pub(crate) fn prevent(app: &AppHandle) -> bool {
    let terminals = TerminalCloseRequested {
        sessions: super::active_terminals(app),
    };
    let request_id = app
        .state::<ExitGuard>()
        .0
        .lock()
        .unwrap()
        .request(!terminals.sessions.is_empty());
    if let Some(request_id) = request_id {
        let _ = app.emit(
            CLOSE_REQUESTED_EVENT,
            CloseRequest {
                request_id,
                terminals,
            },
        );
        true
    } else if !terminals.sessions.is_empty() {
        let _ = app.emit(CLOSE_REQUESTED_EVENT, terminals);
        true
    } else {
        false
    }
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) fn window_exit_guard<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, ExitGuard>,
    action: Answer,
    request_id: Option<String>,
) -> Result<Vec<TerminalActivity>, AppError> {
    let sessions = if matches!(action, Answer::Finish) {
        super::active_terminals(&app)
    } else {
        Vec::new()
    };
    let exit =
        state
            .0
            .lock()
            .unwrap()
            .answer(action, request_id.as_deref(), !sessions.is_empty())?;
    if exit {
        // request_exit 仍会发送 ExitRequested，此时 Exiting 只放行最终退出。
        app.exit(0);
    }
    Ok(sessions)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{Answer, Phase};

    pub(crate) fn repeated_close_and_quit_share_request_but_late_answers_are_invalid() {
        let mut phase = Phase::default();
        assert_eq!(phase.request(false), None);
        phase.answer(Answer::Ready, None, false).unwrap();
        let first = phase.request(false).unwrap();
        assert_eq!(phase.request(true).as_deref(), Some(first.as_str()));
        assert!(!phase.answer(Answer::Cancel, Some(&first), false).unwrap());
        let next = phase.request(false).unwrap();
        assert_ne!(first, next);
        assert!(phase.answer(Answer::Finish, Some(&first), false).is_err());
        assert!(!phase.answer(Answer::Finish, Some(&next), true).unwrap());
        assert_eq!(phase.request(true).as_deref(), Some(next.as_str()));
        assert!(phase.answer(Answer::Finish, Some(&next), false).unwrap());
        assert_eq!(phase.request(false), None);
        assert!(phase.answer(Answer::Finish, Some(&next), false).is_err());
        let late = phase.request(true).unwrap();
        assert_ne!(next, late);
        assert!(!phase.answer(Answer::Cancel, Some(&late), true).unwrap());
        assert!(phase.request(false).is_some());
    }
}
