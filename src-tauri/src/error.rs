use serde::{Deserialize, Serialize};

/// 认证失败的 HTTP(S) 目标：只有协议与主机（含端口），不含路径、用户名或任何凭据。
/// 界面据此弹出就地登录，重试时凭据只对这一个协议 + 主机生效。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthTarget {
    pub scheme: String,
    pub host: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_target: Option<Box<AuthTarget>>,
    #[serde(skip)]
    pub(crate) write_unconfirmed: bool,
    #[serde(skip)]
    pub(crate) sync_effect: Option<SyncEffect>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SyncEffect {
    NoFetchUpdate,
    Completed,
    Fetched,
    PushRefsUpdated,
    #[allow(dead_code)]
    Pushed,
}

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            generation: None,
            auth_target: None,
            write_unconfirmed: false,
            sync_effect: None,
        }
    }

    pub fn with_generation(mut self, generation: u64) -> Self {
        self.generation = Some(generation);
        self
    }

    pub fn with_auth_target(mut self, target: Option<AuthTarget>) -> Self {
        self.auth_target = target.map(Box::new);
        self
    }

    pub(crate) fn after_unconfirmed_write(mut self) -> Self {
        self.write_unconfirmed = true;
        self
    }

    pub(crate) fn after_sync_effect(mut self, effect: SyncEffect) -> Self {
        self.sync_effect = Some(effect);
        self
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for AppError {}
