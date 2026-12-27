use serde::{Deserialize, Serialize};

/// 认证失败的 HTTP(S) 目标：只有协议与主机（含端口），不含路径、用户名或任何凭据。
/// 界面据此弹出就地登录，重试时凭据只对这一个协议 + 主机生效。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthTarget {
    pub scheme: String,
    pub host: String,
}

impl AuthTarget {
    /// 只认 HTTP(S)；SSH、本机路径、带用户信息的地址都没有可登录的目标。
    pub fn from_url(url: &str) -> Option<Self> {
        http_origin(url).map(|(scheme, host)| Self { scheme: scheme.to_string(), host })
    }

    /// `scheme://host/`：只用于限定认证头作用范围与凭据助手保存，不会被访问。
    pub fn origin_url(&self) -> String {
        format!("{}://{}/", self.scheme, self.host)
    }
}

/// `https://host[:port]/…` 的协议与主机；带用户信息或不是 HTTP(S) 时为空。
pub fn http_origin(url: &str) -> Option<(&'static str, String)> {
    let (protocol, rest) = if let Some(rest) = url.strip_prefix("https://") {
        ("https", rest)
    } else {
        ("http", url.strip_prefix("http://")?)
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.contains('@') || host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    Some((protocol, host.to_ascii_lowercase()))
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
    pub write_unconfirmed: bool,
    #[serde(skip)]
    pub sync_effect: Option<SyncEffect>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncEffect {
    NoFetchUpdate,
    Completed,
    Fetched,
    PushRefsUpdated,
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

    pub fn after_unconfirmed_write(mut self) -> Self {
        self.write_unconfirmed = true;
        self
    }

    pub fn after_sync_effect(mut self, effect: SyncEffect) -> Self {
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
