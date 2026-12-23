use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::atomic::atomic_write;
use crate::error::AppError;
use crate::model::{PanelWidths, RecentRepo, Theme, MAX_DRAFT_CHARS, MAX_RECENT};
use crate::redact::reject_secret_draft;

const STATE_VERSION: u32 = 2;

/// 主机簿上限：设置界面不适合无限增长，也限制一次同步的作用范围。
pub const MAX_SSH_TARGETS: usize = 64;

/// 分叉拉取预选的方式。旧设置文件没有这一项时读成合并。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum PullIntegration {
    #[default]
    Merge,
    Rebase,
}

/// 标签列表的排序方式。旧设置文件没有这一项时按时间倒序。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum TagSortOrder {
    #[default]
    Time,
    Version,
}

/// 提交历史单提交右键菜单模式。旧设置文件没有这一项时按折叠子菜单处理。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum HistoryMenuMode {
    #[default]
    Nested,
    Flat,
}

fn default_branch_groups() -> bool {
    true
}

/// 「创建 MR / PR」开关的缺省值。新安装、旧设置文件缺字段都读成关闭。
fn default_change_requests() -> bool {
    false
}

fn default_ssh_port() -> u16 {
    22
}

fn default_auth_method() -> String {
    "key".to_string()
}

/// 终端字号的允许范围与缺省值；前端缩放与设置都夹在这个范围里。
pub const TERMINAL_FONT_MIN: u8 = 9;
pub const TERMINAL_FONT_MAX: u8 = 24;
pub const TERMINAL_FONT_DEFAULT: u8 = 13;

fn default_terminal_font() -> u8 {
    TERMINAL_FONT_DEFAULT
}

/// 终端偏好。`profile` 只存终端类型 id，启动时由后端在本机探测结果里重新解析；
/// 旧设置文件没有这一项时读成平台默认与缺省字号。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalPrefs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(default = "default_terminal_font")]
    pub font_size: u8,
}

impl Default for TerminalPrefs {
    fn default() -> Self {
        Self {
            profile: None,
            font_size: TERMINAL_FONT_DEFAULT,
        }
    }
}

impl TerminalPrefs {
    pub fn clamped(self) -> Self {
        Self {
            profile: self
                .profile
                .map(|id| id.trim().to_string())
                .filter(|id| !id.is_empty() && id.len() <= 64),
            font_size: self.font_size.clamp(TERMINAL_FONT_MIN, TERMINAL_FONT_MAX),
        }
    }
}

/// Twiglane 自己的 SSH 主机记录（R3）。只保存非秘密配置：
/// 密码在 `twiglane.remote-ssh` 系统钥匙串，`state.json` 里不出现秘密字段。
/// `revision` 是单调配置修订，只有连接身份字段变化才推进；仅改显示名不推进。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshTarget {
    pub id: String,
    pub display_name: String,
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub user: String,
    #[serde(default = "default_auth_method")]
    pub auth_method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_config: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_path: Option<String>,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_host_id: Option<String>,
    #[serde(default)]
    pub revision: u64,
}

impl SshTarget {
    /// 连接身份：这些字段决定连到哪台主机、用哪种认证。显示名与默认目录不在这里。
    fn identity(&self) -> (&str, u16, &str, &str, &Option<String>, &Option<String>, bool) {
        (
            &self.host,
            self.port,
            &self.user,
            &self.auth_method,
            &self.identity_file,
            &self.ssh_config,
            self.enabled,
        )
    }
}

/// 远程 SSH 总开关与主机簿。缺省关闭：没有字段的旧设置文件读成关闭，
/// 关闭时任何连接路径都不得新建 SSH 连接。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSsh {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub targets: Vec<SshTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRecentRepo {
    pub target_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_host_id: Option<String>,
    pub host: String,
    pub path: String,
    pub name: String,
    pub opened_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProjectHost {
    pub workspace_host_id: String,
    pub target_id: String,
    pub host: String,
}

pub type StoredReviewProgress = BTreeMap<String, BTreeMap<String, String>>;

/// 用户确认过的自建 GitLab 实例：按 Git 远程主机名记住实例 Web 地址。
/// 只存非秘密配置；令牌仍在系统钥匙串里。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitLabInstanceEntry {
    /// Git 远程地址里的主机名（小写），例如 git.example.com。
    pub host: String,
    /// 实例 Web 根地址，可带端口与部署子路径。
    pub url: String,
    #[serde(default)]
    pub saved_at_ms: u64,
}

/// 主机名只做最基本的形状校验：非空、无空白和路径分隔符。
pub(crate) fn normalize_instance_host(host: &str) -> Option<String> {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty()
        || host.len() > 255
        || host.starts_with('-')
        || host.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '@' | '\\' | '?' | '#'))
    {
        return None;
    }
    Some(host)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteCheckoutPreferences {
    pub draft: String,
    pub review_progress: StoredReviewProgress,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Persisted {
    pub version: u32,
    pub theme: Theme,
    #[serde(default)]
    pub pull_integration: PullIntegration,
    /// 后台自动获取间隔（分钟）；0 为关闭。旧设置文件缺省关闭。
    #[serde(default)]
    pub auto_fetch_minutes: u32,
    #[serde(default = "default_branch_groups")]
    pub branch_groups: bool,
    /// 左栏是否显示「文件」视图；旧设置文件缺省为显示。
    #[serde(default = "default_branch_groups")]
    pub files_view: bool,
    /// 左栏是否显示「标签」视图；新用户默认开启，旧设置文件缺字段仍按关闭处理（不改变老用户的布局）。
    #[serde(default)]
    pub tags_view: bool,
    /// 标题栏是否显示后退 / 前进箭头导航按钮；默认关闭。
    #[serde(default)]
    pub titlebar_navigation: bool,
    /// 标签列表排序方式；默认按时间倒序，旧设置文件缺字段也按时间倒序。
    #[serde(default)]
    pub tag_sort: TagSortOrder,
    /// 提交历史单提交右键菜单模式；默认折叠，旧设置文件缺字段也按折叠处理。
    #[serde(default)]
    pub history_menu_mode: HistoryMenuMode,
    /// 「创建 MR / PR」功能开关；默认关闭，旧设置文件缺字段也是关闭。
    #[serde(default = "default_change_requests")]
    pub change_requests_enabled: bool,
    #[serde(default)]
    pub terminal: TerminalPrefs,
    pub panel_widths: PanelWidths,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_executable: Option<String>,
    pub recent: Vec<RecentRepo>,
    pub drafts: BTreeMap<String, String>,
    #[serde(default)]
    pub remote_recent: Vec<RemoteRecentRepo>,
    #[serde(default)]
    pub remote_project_hosts: Vec<RemoteProjectHost>,
    #[serde(default)]
    pub remote_checkouts: BTreeMap<String, RemoteCheckoutPreferences>,
    #[serde(default)]
    pub workspaces: Vec<crate::workspaces::Project>,
    /// 远程 SSH 设置：只存非秘密配置，缺省关闭。
    #[serde(default)]
    pub remote_ssh: RemoteSsh,
    /// 记住的自建 GitLab 实例（按远程主机）；旧设置文件缺省为空。
    #[serde(default)]
    pub gitlab_instances: Vec<GitLabInstanceEntry>,
    /// 外部工具配置（仅本地仓库使用）；旧设置文件缺省为空。
    #[serde(default)]
    pub external_tools: crate::model::ExternalToolsConfig,
    /// 自定义全局快捷键覆盖（命令 ID -> 规范化键位或 `None` 表示清除默认绑定）；旧设置文件缺省为空。
    #[serde(default)]
    pub keybindings: BTreeMap<String, Option<String>>,
    /// R9：应用内身份档案（不含私钥内容）；旧设置文件缺省为空。
    #[serde(default)]
    pub identity_profiles: Vec<crate::model::IdentityProfile>,
    /// R9：已选择「不再提示应用身份」的仓库键（上限 `MAX_IDENTITY_PROMPT_DISMISSED`，最近的在后）；
    /// 旧设置文件缺省为空。
    #[serde(default)]
    pub identity_prompt_dismissed: Vec<String>,
    /// R2：全局 Diff 算法偏好；旧设置文件缺字段时回落为 myers。
    #[serde(default)]
    pub diff_algorithm: crate::model::DiffAlgorithm,
    /// R5：按仓库键保存的提交说明自动链接规则；旧设置文件缺省为空。
    #[serde(default)]
    pub autolinks: BTreeMap<String, Vec<crate::model::AutolinkRule>>,
    /// R2：实验性新工作台架构开关（多仓标签栏 + 统一侧栏 + 宽画布历史）；默认关闭，旧设置文件缺字段时保持关闭。
    #[serde(default)]
    pub experimental_workbench: bool,
}

impl Default for Persisted {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            theme: Theme::Dark,
            pull_integration: PullIntegration::Merge,
            auto_fetch_minutes: 0,
            branch_groups: true,
            files_view: true,
            // 新用户（还没有设置文件）默认显示标签视图；旧设置文件缺字段时由 serde(default) 取 false，
            // 已有的显式设置原样保留。
            tags_view: true,
            titlebar_navigation: false,
            tag_sort: TagSortOrder::Time,
            history_menu_mode: HistoryMenuMode::Nested,
            change_requests_enabled: false,
            terminal: TerminalPrefs::default(),
            panel_widths: PanelWidths::default(),
            git_executable: None,
            recent: Vec::new(),
            drafts: BTreeMap::new(),
            remote_recent: Vec::new(),
            remote_project_hosts: Vec::new(),
            remote_checkouts: BTreeMap::new(),
            workspaces: Vec::new(),
            remote_ssh: RemoteSsh::default(),
            gitlab_instances: Vec::new(),
            external_tools: crate::model::ExternalToolsConfig::default(),
            keybindings: BTreeMap::new(),
            identity_profiles: Vec::new(),
            identity_prompt_dismissed: Vec::new(),
            diff_algorithm: crate::model::DiffAlgorithm::default(),
            autolinks: BTreeMap::new(),
            experimental_workbench: false,
        }
    }
}

/// R5：每仓自动链接规则上限与字段安全边界，避免异常输入污染 `state.json`。
pub const MAX_AUTOLINK_RULES_PER_REPO: usize = 50;
pub const MAX_AUTOLINK_REPOS: usize = 256;
const MAX_AUTOLINK_ID_CHARS: usize = 64;
const MAX_AUTOLINK_PATTERN_CHARS: usize = 200;
const MAX_AUTOLINK_TEMPLATE_BYTES: usize = 4096;
const MAX_AUTOLINK_REPO_KEY_BYTES: usize = 4096;

fn substitute_autolink_placeholders(template: &str) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 1..];
        if let Some(close) = after_open.find('}') {
            let token = &after_open[..close];
            if !token.is_empty()
                && token
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            {
                out.push_str("123");
                rest = &after_open[close + 1..];
                continue;
            }
        }
        out.push('{');
        rest = after_open;
    }
    out.push_str(rest);
    out
}

/// R5：校验并规范化单仓自动链接规则（仅存 `state.json`，绝不触碰 `.git/config`）。
pub fn validate_autolink_rules(
    repo_key: &str,
    rules: Vec<crate::model::AutolinkRule>,
) -> Result<(String, Vec<crate::model::AutolinkRule>), AppError> {
    let key = repo_key.trim();
    if key.is_empty()
        || key.len() > MAX_AUTOLINK_REPO_KEY_BYTES
        || key.chars().any(char::is_control)
    {
        return Err(AppError::new(
            "invalid_autolinks",
            "仓库标识无效，未保存自动链接规则。",
        ));
    }
    if rules.len() > MAX_AUTOLINK_RULES_PER_REPO {
        return Err(AppError::new(
            "invalid_autolinks",
            format!("单个仓库最多配置 {MAX_AUTOLINK_RULES_PER_REPO} 条自动链接规则，未保存。"),
        ));
    }
    let mut seen_ids = std::collections::HashSet::with_capacity(rules.len());
    let mut normalized = Vec::with_capacity(rules.len());
    for rule in rules {
        let id = rule.id.trim();
        if id.is_empty()
            || id.chars().count() > MAX_AUTOLINK_ID_CHARS
            || id.chars().any(|ch| ch.is_control() || ch.is_whitespace())
        {
            return Err(AppError::new(
                "invalid_autolinks",
                "自动链接规则标识无效，未保存。",
            ));
        }
        if !seen_ids.insert(id.to_string()) {
            return Err(AppError::new(
                "invalid_autolinks",
                format!("自动链接规则标识重复（{id}），未保存。"),
            ));
        }
        let pattern = rule.pattern.trim();
        if pattern.is_empty()
            || pattern.chars().count() > MAX_AUTOLINK_PATTERN_CHARS
            || pattern.chars().any(char::is_control)
        {
            return Err(AppError::new(
                "invalid_autolinks",
                format!("自动链接匹配模式无效（上限 {MAX_AUTOLINK_PATTERN_CHARS} 字符且不能包含控制字符），未保存。"),
            ));
        }
        let url_template = rule.url_template.trim();
        if url_template.is_empty()
            || url_template.len() > MAX_AUTOLINK_TEMPLATE_BYTES
            || url_template
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace())
        {
            return Err(AppError::new(
                "invalid_autolinks",
                "自动链接目标 URL 模板无效，未保存。",
            ));
        }
        let probe_url = substitute_autolink_placeholders(url_template);
        crate::git::document::validate_web_url(&probe_url).map_err(|_| {
            AppError::new(
                "invalid_autolinks",
                "自动链接目标 URL 模板仅允许不含凭据的 http:// 或 https:// 地址，未保存。",
            )
        })?;
        normalized.push(crate::model::AutolinkRule {
            id: id.to_string(),
            pattern: pattern.to_string(),
            url_template: url_template.to_string(),
            enabled: rule.enabled,
        });
    }
    Ok((key.to_string(), normalized))
}

/// R9：「不再提示」仓库列表上限：超过时丢弃最早的记录（LRU）。
pub const MAX_IDENTITY_PROMPT_DISMISSED: usize = 500;

/// 快捷键覆盖映射上限与单条长度上限：防止异常或恶意输入污染 `state.json`。
pub const MAX_KEYBINDINGS: usize = 256;
const MAX_KEYBINDING_ID_CHARS: usize = 128;
const MAX_KEYBINDING_VALUE_CHARS: usize = 64;

/// 校验并规范化自定义全局快捷键覆盖映射。
pub fn validate_keybindings(
    raw: BTreeMap<String, Option<String>>,
) -> Result<BTreeMap<String, Option<String>>, AppError> {
    if raw.len() > MAX_KEYBINDINGS {
        return Err(AppError::new(
            "invalid_keybindings",
            format!("快捷键配置条目超过上限（{MAX_KEYBINDINGS}），未保存。"),
        ));
    }
    let mut normalized = BTreeMap::new();
    for (id, binding) in raw {
        let trimmed_id = id.trim();
        if trimmed_id.is_empty()
            || trimmed_id != id
            || trimmed_id.chars().count() > MAX_KEYBINDING_ID_CHARS
            || trimmed_id
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace())
        {
            return Err(AppError::new(
                "invalid_keybindings",
                "快捷键命令标识无效，未保存。",
            ));
        }
        let next_binding = match binding {
            None => None,
            Some(value) => {
                let trimmed = value.trim();
                if trimmed.is_empty()
                    || trimmed.chars().count() > MAX_KEYBINDING_VALUE_CHARS
                    || trimmed.chars().any(char::is_control)
                {
                    return Err(AppError::new(
                        "invalid_keybindings",
                        format!("快捷键绑定格式无效（{trimmed_id}），未保存。"),
                    ));
                }
                Some(trimmed.to_string())
            }
        };
        normalized.insert(id, next_binding);
    }
    Ok(normalized)
}

/// 自动获取的可选间隔（分钟），0 表示关闭。
pub const AUTO_FETCH_MINUTES: [u32; 6] = [0, 5, 10, 15, 30, 60];

/// 主机记录的文本字段：去掉首尾空白后必须非空、无控制字符、长度有限，
/// 且不能以 `-` 开头（避免被 OpenSSH 当成选项）。
fn ssh_text(value: &str, max: usize) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > max
        || trimmed.chars().any(char::is_control)
        || trimmed.starts_with('-')
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn ssh_host(value: &str) -> Option<String> {
    let host = ssh_text(value, 255)?;
    if host
        .chars()
        .any(|part| part.is_whitespace() || matches!(part, '@' | '/'))
    {
        return None;
    }
    Some(host)
}

fn ssh_path(value: Option<String>, is_absolute: impl Fn(&str) -> bool) -> Option<Option<String>> {
    match value.map(|path| path.trim().to_string()) {
        None => Some(None),
        Some(path) if path.is_empty() => Some(None),
        Some(path)
            if path.len() <= 4096
                && is_absolute(&path)
                && !path.contains('\0')
                && !path.chars().any(char::is_control) =>
        {
            Some(Some(path))
        }
        Some(_) => None,
    }
}

fn invalid_target() -> AppError {
    AppError::new(
        "ssh_target_invalid",
        "主机记录无效：请填写主机、用户名与 1-65535 之间的端口，认证方式只能是密钥、密码或 ssh-agent，路径必须是绝对路径。未保存任何内容。",
    )
}

/// 规范化并校验用户输入的主机记录。秘密字段不在这里，也不接受。
pub fn validate_ssh_target(mut target: SshTarget) -> Result<SshTarget, AppError> {
    if target.id.trim().is_empty() || target.id.len() > 64 || target.id.chars().any(char::is_control)
    {
        return Err(invalid_target());
    }
    target.id = target.id.trim().to_string();
    target.display_name = ssh_text(&target.display_name, 64).ok_or_else(invalid_target)?;
    target.host = ssh_host(&target.host).ok_or_else(invalid_target)?;
    target.user = ssh_host(&target.user).ok_or_else(invalid_target)?;
    if target.port == 0 {
        return Err(invalid_target());
    }
    target.auth_method = target.auth_method.trim().to_ascii_lowercase();
    if !matches!(target.auth_method.as_str(), "key" | "password" | "agent") {
        return Err(invalid_target());
    }
    let local_absolute = |path: &str| Path::new(path).is_absolute();
    target.identity_file = ssh_path(target.identity_file, local_absolute).ok_or_else(invalid_target)?;
    target.ssh_config = ssh_path(target.ssh_config, local_absolute).ok_or_else(invalid_target)?;
    // The path is interpreted on the SSH host, independently of the desktop OS.
    target.default_path = ssh_path(target.default_path, |path| {
        path.starts_with('/')
            || path.as_bytes().get(..3).is_some_and(|prefix| {
                prefix[0].is_ascii_alphabetic()
                    && prefix[1] == b':'
                    && matches!(prefix[2], b'/' | b'\\')
            })
    })
    .ok_or_else(invalid_target)?;
    // 密钥认证可以不指定文件（由 ssh-agent 或默认身份文件提供）；给了就必须是绝对路径。
    if let Some(id) = &target.shared_host_id {
        target.shared_host_id = Some(ssh_text(id, 128).ok_or_else(invalid_target)?);
    }
    Ok(target)
}

#[derive(Debug)]
struct StoreInner {
    data: Persisted,
    corrupt: bool,
}

pub struct AppStore {
    path: PathBuf,
    inner: Mutex<StoreInner>,
}

impl AppStore {
    pub fn open(path: PathBuf) -> Self {
        let (data, corrupt) = load_from_disk(&path);
        Self {
            path,
            inner: Mutex::new(StoreInner { data, corrupt }),
        }
    }

    // cdylib 不会把仅测试调用算作可达，避免 dead_code 挡住 clippy。
    #[allow(dead_code)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn settings_warning(&self) -> Option<String> {
        let guard = self.lock();
        guard
            .corrupt
            .then(|| "设置文件无法读取，本次使用默认设置，未覆盖原文件。".to_string())
    }

    pub fn snapshot(&self) -> Persisted {
        self.lock().data.clone()
    }

    /// Copy only this host's registered paths and IDs before discovery performs disk I/O.
    pub(crate) fn workspace_locations(&self, host: &str) -> Vec<(String, String)> {
        let state = self.lock();
        let mut locations = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for project in &state.data.workspaces {
            for repo in &project.manifest.repositories {
                for location in &repo.locations {
                    if location.host_id == host && seen.insert(&location.path) {
                        locations.push((location.path.clone(), repo.id.clone()));
                    }
                }
            }
        }
        locations
    }

    pub fn set_theme(&self, theme: Theme) -> Result<(), AppError> {
        self.update(|data| {
            data.theme = theme;
            Ok(())
        })
    }

    pub fn set_pull_integration(&self, pull_integration: PullIntegration) -> Result<(), AppError> {
        self.update(|data| {
            data.pull_integration = pull_integration;
            Ok(())
        })
    }

    /// 只接受设置页提供的几档：关闭/5/10/15/30/60 分钟，其他值不写入。
    pub fn set_auto_fetch(&self, minutes: u32) -> Result<(), AppError> {
        if !AUTO_FETCH_MINUTES.contains(&minutes) {
            return Err(AppError::new(
                "invalid_setting",
                "自动获取间隔只能是关闭、5、10、15、30 或 60 分钟，设置未修改。",
            ));
        }
        self.update(|data| {
            data.auto_fetch_minutes = minutes;
            Ok(())
        })
    }

    pub fn set_branch_groups(&self, branch_groups: bool) -> Result<(), AppError> {
        self.update(|data| {
            data.branch_groups = branch_groups;
            Ok(())
        })
    }

    pub fn set_files_view(&self, files_view: bool) -> Result<(), AppError> {
        self.update(|data| {
            data.files_view = files_view;
            Ok(())
        })
    }

    pub fn set_tags_view(&self, tags_view: bool) -> Result<(), AppError> {
        self.update(|data| {
            data.tags_view = tags_view;
            Ok(())
        })
    }

    pub fn set_titlebar_navigation(&self, titlebar_navigation: bool) -> Result<(), AppError> {
        self.update(|data| {
            data.titlebar_navigation = titlebar_navigation;
            Ok(())
        })
    }

    pub fn set_tag_sort(&self, tag_sort: TagSortOrder) -> Result<(), AppError> {
        self.update(|data| {
            data.tag_sort = tag_sort;
            Ok(())
        })
    }

    pub fn set_history_menu_mode(&self, history_menu_mode: HistoryMenuMode) -> Result<(), AppError> {
        self.update(|data| {
            data.history_menu_mode = history_menu_mode;
            Ok(())
        })
    }

    /// 平台创建命令的原生门禁读这个值，不只依赖前端隐藏入口。
    // T2 接上平台命令前只有本 Task 的测试调用；cdylib 不把仅测试调用算作可达。
    #[allow(dead_code)]
    pub fn change_requests_enabled(&self) -> bool {
        self.lock().data.change_requests_enabled
    }

    /// 只切换开关；关闭不删除任何钥匙串条目（令牌删除由用户显式触发）。
    pub fn set_change_requests_enabled(&self, enabled: bool) -> Result<(), AppError> {
        self.update(|data| {
            data.change_requests_enabled = enabled;
            Ok(())
        })
    }

    pub fn gitlab_instances(&self) -> Vec<GitLabInstanceEntry> {
        self.lock().data.gitlab_instances.clone()
    }

    /// 按主机名查找记住的实例地址（不区分大小写）。
    pub fn gitlab_instance_for(&self, host: &str) -> Option<String> {
        let host = normalize_instance_host(host)?;
        self.lock()
            .data
            .gitlab_instances
            .iter()
            .find(|entry| entry.host == host)
            .map(|entry| entry.url.clone())
    }

    /// 记住（或覆盖）某个远程主机对应的实例地址。地址由调用方先校验。
    pub fn save_gitlab_instance(&self, host: &str, url: &str) -> Result<Vec<GitLabInstanceEntry>, AppError> {
        let host = normalize_instance_host(host).ok_or_else(|| {
            AppError::new("change_request_gitlab_instance", "远程主机名无效，未保存。")
        })?;
        let url = url.trim().trim_end_matches('/').to_string();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or(0);
        self.update(|data| {
            if let Some(entry) = data.gitlab_instances.iter_mut().find(|entry| entry.host == host) {
                if entry.url != url {
                    entry.url = url.clone();
                    entry.saved_at_ms = now;
                }
            } else {
                data.gitlab_instances.push(GitLabInstanceEntry { host: host.clone(), url: url.clone(), saved_at_ms: now });
            }
            data.gitlab_instances.sort_by(|a, b| a.host.cmp(&b.host));
            Ok(())
        })?;
        Ok(self.gitlab_instances())
    }

    pub fn delete_gitlab_instance(&self, host: &str) -> Result<Vec<GitLabInstanceEntry>, AppError> {
        let host = host.trim().to_ascii_lowercase();
        self.update(|data| {
            data.gitlab_instances.retain(|entry| entry.host != host);
            Ok(())
        })?;
        Ok(self.gitlab_instances())
    }

    /// 远程 SSH 总开关。关闭只阻止新建连接，不删除主机、密码或活动会话。
    pub fn remote_ssh_enabled(&self) -> bool {
        self.lock().data.remote_ssh.enabled
    }

    pub fn set_remote_ssh_enabled(&self, enabled: bool) -> Result<(), AppError> {
        self.update(|data| {
            data.remote_ssh.enabled = enabled;
            Ok(())
        })
    }

    pub fn remote_ssh_targets(&self) -> Vec<SshTarget> {
        self.lock().data.remote_ssh.targets.clone()
    }

    pub fn remote_ssh_target(&self, id: &str) -> Option<SshTarget> {
        self.lock()
            .data
            .remote_ssh
            .targets
            .iter()
            .find(|target| target.id == id)
            .cloned()
    }

    /// 新建或更新一条主机记录。只有连接身份字段变化才推进 `revision`；
    /// 仅改显示名或默认目录时保持原修订，因此不算连接身份变化。
    pub fn save_remote_ssh_target(&self, target: SshTarget) -> Result<SshTarget, AppError> {
        let target = validate_ssh_target(target)?;
        let mut saved = target.clone();
        self.update(|data| {
            let existing = data
                .remote_ssh
                .targets
                .iter()
                .position(|item| item.id == target.id);
            match existing {
                Some(index) => {
                    let previous = &data.remote_ssh.targets[index];
                    let revision = if previous.identity() == target.identity() {
                        previous.revision.max(1)
                    } else {
                        previous.revision.max(1) + 1
                    };
                    let shared = target
                        .shared_host_id
                        .clone()
                        .or_else(|| previous.shared_host_id.clone());
                    saved.revision = revision;
                    saved.shared_host_id = shared;
                    data.remote_ssh.targets[index] = saved.clone();
                }
                None => {
                    if data.remote_ssh.targets.len() >= MAX_SSH_TARGETS {
                        return Err(AppError::new(
                            "ssh_target_limit",
                            "主机簿已满，请先删除不再使用的主机。",
                        ));
                    }
                    saved.revision = 1;
                    data.remote_ssh.targets.push(saved.clone());
                }
            }
            Ok(())
        })?;
        Ok(saved)
    }

    /// 删除一条主机记录；返回是否真的删掉了。密码条目由调用方按同一 id 显式清理。
    pub fn delete_remote_ssh_target(&self, id: &str) -> Result<bool, AppError> {
        let mut removed = false;
        self.update(|data| {
            let before = data.remote_ssh.targets.len();
            data.remote_ssh.targets.retain(|target| target.id != id);
            removed = data.remote_ssh.targets.len() != before;
            Ok(())
        })?;
        Ok(removed)
    }

    pub fn set_terminal_prefs(&self, prefs: TerminalPrefs) -> Result<TerminalPrefs, AppError> {
        let prefs = prefs.clamped();
        let saved = prefs.clone();
        self.update(|data| {
            data.terminal = prefs;
            Ok(())
        })?;
        Ok(saved)
    }

    pub fn set_external_tools(
        &self,
        config: crate::model::ExternalToolsConfig,
    ) -> Result<crate::model::ExternalToolsConfig, AppError> {
        let saved = config.clone();
        self.update(|data| {
            data.external_tools = config;
            Ok(())
        })?;
        Ok(saved)
    }

    /// R9：身份档案与「不再提示」仓库列表。
    pub fn identity_profiles(&self) -> crate::model::IdentityProfilesState {
        let data = &self.lock().data;
        crate::model::IdentityProfilesState {
            profiles: data.identity_profiles.clone(),
            prompt_dismissed: data.identity_prompt_dismissed.clone(),
        }
    }

    /// R9：保存身份档案（调用方已校验）。「不再提示」列表去重后只保留最近的
    /// `MAX_IDENTITY_PROMPT_DISMISSED` 条。
    pub fn set_identity_profiles(
        &self,
        state: crate::model::IdentityProfilesState,
    ) -> Result<crate::model::IdentityProfilesState, AppError> {
        let mut dismissed: Vec<String> = Vec::with_capacity(state.prompt_dismissed.len());
        for key in state.prompt_dismissed {
            dismissed.retain(|existing| existing != &key);
            dismissed.push(key);
        }
        if dismissed.len() > MAX_IDENTITY_PROMPT_DISMISSED {
            dismissed.drain(..dismissed.len() - MAX_IDENTITY_PROMPT_DISMISSED);
        }
        let saved = crate::model::IdentityProfilesState {
            profiles: state.profiles,
            prompt_dismissed: dismissed,
        };
        let stored = saved.clone();
        self.update(|data| {
            data.identity_profiles = stored.profiles;
            data.identity_prompt_dismissed = stored.prompt_dismissed;
            Ok(())
        })?;
        Ok(saved)
    }

    pub fn keybindings(&self) -> BTreeMap<String, Option<String>> {
        self.lock().data.keybindings.clone()
    }

    pub fn set_keybindings(
        &self,
        keybindings: BTreeMap<String, Option<String>>,
    ) -> Result<BTreeMap<String, Option<String>>, AppError> {
        let validated = validate_keybindings(keybindings)?;
        let saved = validated.clone();
        self.update(|data| {
            data.keybindings = validated;
            Ok(())
        })?;
        Ok(saved)
    }

    pub fn diff_algorithm(&self) -> crate::model::DiffAlgorithm {
        self.lock().data.diff_algorithm
    }

    pub fn set_diff_algorithm(
        &self,
        algorithm: crate::model::DiffAlgorithm,
    ) -> Result<(), AppError> {
        self.update(|data| {
            data.diff_algorithm = algorithm;
            Ok(())
        })
    }

    pub fn experimental_workbench(&self) -> bool {
        self.lock().data.experimental_workbench
    }

    pub fn set_experimental_workbench(&self, enabled: bool) -> Result<(), AppError> {
        self.update(|data| {
            data.experimental_workbench = enabled;
            Ok(())
        })
    }

    pub fn autolinks(&self) -> BTreeMap<String, Vec<crate::model::AutolinkRule>> {
        self.lock().data.autolinks.clone()
    }

    pub fn set_repo_autolinks(
        &self,
        repo_key: String,
        rules: Vec<crate::model::AutolinkRule>,
    ) -> Result<Vec<crate::model::AutolinkRule>, AppError> {
        let (key, validated) = validate_autolink_rules(&repo_key, rules)?;
        let saved = validated.clone();
        self.update(|data| {
            if validated.is_empty() {
                data.autolinks.remove(&key);
            } else {
                if !data.autolinks.contains_key(&key) && data.autolinks.len() >= MAX_AUTOLINK_REPOS
                {
                    return Err(AppError::new(
                        "invalid_autolinks",
                        format!("自动链接仓库配置已达上限（{MAX_AUTOLINK_REPOS}），未保存。"),
                    ));
                }
                data.autolinks.insert(key, validated);
            }
            Ok(())
        })?;
        Ok(saved)
    }

    pub fn set_panel_widths(&self, widths: PanelWidths) -> Result<(), AppError> {
        let widths = widths.clamped();
        self.update(|data| {
            data.panel_widths = widths;
            Ok(())
        })
    }

    pub fn set_git_executable(&self, path: Option<String>) -> Result<(), AppError> {
        self.update(|data| {
            data.git_executable = path;
            Ok(())
        })
    }

    pub fn touch_recent(&self, name: String, path: String) -> Result<(), AppError> {
        let now = now_ms();
        self.update(|data| {
            data.recent.retain(|repo| repo.path != path);
            data.recent.insert(
                0,
                RecentRepo {
                    name,
                    path: path.clone(),
                    opened_at_ms: now,
                },
            );
            if data.recent.len() > MAX_RECENT {
                data.recent.truncate(MAX_RECENT);
            }
            Ok(())
        })
    }

    pub fn forget_recent(&self, path: &str) -> Result<Vec<RecentRepo>, AppError> {
        self.update(|data| {
            data.recent.retain(|repo| repo.path != path);
            Ok(())
        })?;
        Ok(self.snapshot().recent)
    }

    #[allow(dead_code)]
    pub(crate) fn touch_remote_recent(&self, recent: RemoteRecentRepo, host: RemoteProjectHost) -> Result<(), AppError> {
        self.update(move |data| {
            data.remote_recent.retain(|entry| entry.target_id != recent.target_id || entry.path != recent.path);
            data.remote_recent.insert(0, recent);
            data.remote_recent.truncate(MAX_RECENT);
            data.remote_project_hosts.retain(|entry| entry.target_id != host.target_id);
            data.remote_project_hosts.insert(0, host);
            Ok(())
        })
    }

    #[allow(dead_code)]
    pub(crate) fn forget_remote_recent(&self, target_id: &str, path: &str) -> Result<(), AppError> {
        self.update(|data| {
            data.remote_recent.retain(|entry| entry.target_id != target_id || entry.path != path);
            Ok(())
        })
    }

    #[allow(dead_code)]
    pub(crate) fn remote_checkout(&self, identity: &str) -> RemoteCheckoutPreferences {
        self.lock().data.remote_checkouts.get(identity).cloned().unwrap_or_default()
    }

    #[allow(dead_code)]
    pub(crate) fn save_remote_checkout_draft(&self, identity: String, message: String) -> Result<(), AppError> {
        if message.chars().count() > MAX_DRAFT_CHARS {
            return Err(AppError::new("draft_too_large", "提交说明过长，未保存。"));
        }
        reject_secret_draft(&message)?;
        self.update(move |data| {
            data.remote_checkouts.entry(identity).or_default().draft = message;
            Ok(())
        })
    }

    #[allow(dead_code)]
    pub(crate) fn clear_remote_checkout_draft(&self, identity: &str, expected: &str) -> Result<bool, AppError> {
        use sha2::{Digest, Sha256};

        let matches = |draft: &str| !draft.is_empty() && format!("{:x}", Sha256::digest(draft.as_bytes())) == expected;
        if !matches(&self.remote_checkout(identity).draft) {
            return Ok(false);
        }
        let mut cleared = false;
        self.update(|data| {
            if let Some(preferences) = data.remote_checkouts.get_mut(identity).filter(|entry| matches(&entry.draft)) {
                preferences.draft.clear();
                cleared = true;
            }
            Ok(())
        })?;
        Ok(cleared)
    }

    #[allow(dead_code)]
    pub(crate) fn save_remote_review_progress(
        &self,
        identity: String,
        progress: StoredReviewProgress,
    ) -> Result<(), AppError> {
        self.update(move |data| {
            data.remote_checkouts.entry(identity).or_default().review_progress = progress;
            Ok(())
        })
    }

    pub fn draft(&self, path: &str) -> String {
        self.lock()
            .data
            .drafts
            .get(path)
            .cloned()
            .unwrap_or_default()
    }

    pub fn save_draft(&self, path: &str, message: &str) -> Result<(), AppError> {
        if message.chars().count() > MAX_DRAFT_CHARS {
            return Err(AppError::new("draft_too_large", "提交说明过长，未保存。"));
        }
        reject_secret_draft(message)?;
        let path = path.to_string();
        let message = message.to_string();
        self.update(|data| {
            if message.is_empty() {
                data.drafts.remove(&path);
            } else {
                data.drafts.insert(path, message);
            }
            Ok(())
        })
    }

    pub(crate) fn update(
        &self,
        change: impl FnOnce(&mut Persisted) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let mut guard = self.lock();
        if guard.corrupt {
            return Err(AppError::new(
                "settings_corrupt",
                "设置文件已损坏，未覆盖原文件。本次修改不会写入磁盘。",
            ));
        }
        let mut next = guard.data.clone();
        change(&mut next)?;
        let bytes = serde_json::to_vec_pretty(&next)
            .map_err(|error| AppError::new("settings_encode", format!("无法编码设置：{error}")))?;
        atomic_write(&self.path, &bytes)
            .map_err(|error| AppError::new("settings_write", format!("无法保存设置：{error}")))?;
        guard.data = next;
        Ok(())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, StoreInner> {
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }
}

fn load_from_disk(path: &Path) -> (Persisted, bool) {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return (Persisted::default(), false);
        }
        Err(_) => return (Persisted::default(), true),
    };
    match serde_json::from_slice::<Persisted>(&bytes) {
        Ok(data) if data.version == STATE_VERSION => (data, false),
        Ok(mut data) if data.version == 1 => {
            // Backup the exact old bytes before the first v2 write. Failure keeps v1 untouched.
            let backup = path.with_file_name("state.v1.backup.json");
            if !backup.exists() && atomic_write(&backup, &bytes).is_err() {
                return (data, true);
            }
            data.version = STATE_VERSION;
            match serde_json::to_vec_pretty(&data)
                .ok()
                .and_then(|next| atomic_write(path, &next).ok())
            {
                Some(()) => (data, false),
                None => (data, true),
            }
        }
        _ => (Persisted::default(), true),
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn store_in(dir: &Path) -> AppStore {
        AppStore::open(dir.join("state.json"))
    }

    #[test]
    fn recent_keeps_same_name_different_paths_and_survives_reload() {
        let dir = crate::test_support::TempDir::new("state-recent");
        let store = store_in(dir.path());
        store
            .touch_recent("demo".into(), "/work/a/demo".into())
            .unwrap();
        store
            .touch_recent("demo".into(), "/work/b/demo".into())
            .unwrap();
        let again = store_in(dir.path());
        let recent = again.snapshot().recent;
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].path, "/work/b/demo");
        assert_eq!(recent[1].path, "/work/a/demo");
        assert!(recent.iter().all(|repo| repo.name == "demo"));
    }

    #[test]
    fn remote_checkout_preferences_and_routes_survive_restart_independently() {
        use sha2::Digest;

        let dir = crate::test_support::TempDir::new("remote-checkout-state");
        let path = dir.path().join("state.json");
        let store = AppStore::open(path.clone());
        for (index, target, identity) in [(1, "host-a", "first"), (2, "host-b", "second")] {
            let remote = RemoteRecentRepo {
                target_id: target.into(), project_host_id: Some(identity.into()),
                host: target.into(), path: "/same/repo".into(),
                name: "repo".into(), opened_at_ms: index,
            };
            let project_host = RemoteProjectHost {
                workspace_host_id: identity.into(), target_id: target.into(), host: target.into(),
            };
            store.touch_remote_recent(remote, project_host).unwrap();
            store.save_remote_checkout_draft(identity.into(), format!("draft {identity}")).unwrap();
            let progress = BTreeMap::from([("changes".to_owned(), BTreeMap::from([
                ("readme.txt".to_owned(), format!("token for {identity}")),
            ]))]);
            store.save_remote_review_progress(identity.into(), progress).unwrap();
        }
        drop(store);

        let store = AppStore::open(path);
        assert_eq!(store.snapshot().remote_recent.len(), 2);
        assert_eq!(store.snapshot().remote_recent[0].project_host_id.as_deref(), Some("second"));
        assert_eq!(store.snapshot().remote_project_hosts.len(), 2);
        assert_eq!(store.remote_checkout("first").draft, "draft first");
        assert_eq!(store.remote_checkout("second").review_progress["changes"]["readme.txt"], "token for second");
        assert!(store.remote_checkout("different-worktree").draft.is_empty());
        store.forget_remote_recent("host-a", "/same/repo").unwrap();
        assert_eq!(store.snapshot().remote_recent[0].target_id, "host-b");
        assert_eq!(store.snapshot().remote_project_hosts.len(), 2);
        assert_eq!(store.remote_checkout("first").draft, "draft first");
        let committed = format!("{:x}", sha2::Sha256::digest(b"draft second"));
        assert!(!store.clear_remote_checkout_draft("first", &committed).unwrap());
        assert_eq!(store.remote_checkout("first").draft, "draft first");
        assert!(store.clear_remote_checkout_draft("second", &committed).unwrap());
        assert!(store.remote_checkout("second").draft.is_empty());
    }

    #[test]
    fn drafts_are_per_repo_and_do_not_store_secrets() {
        let dir = crate::test_support::TempDir::new("state-draft");
        let store = store_in(dir.path());
        store.save_draft("/work/a", "修正空状态文案").unwrap();
        store.save_draft("/work/b", "另一份说明").unwrap();
        let secret = "token=ghp_abcdefghijklmnopqrstuvwxyz1234";
        let error = store.save_draft("/work/a", secret).unwrap_err();
        assert_eq!(error.code, "draft_secret");
        let raw = fs::read_to_string(store.path()).unwrap();
        assert!(!raw.contains("ghp_"));
        assert_eq!(store.draft("/work/a"), "修正空状态文案");
        assert_eq!(store.draft("/work/b"), "另一份说明");
        store.forget_recent("/work/a").unwrap();
        assert_eq!(store.draft("/work/a"), "修正空状态文案");
    }

    #[test]
    fn persisted_schema_has_no_secret_fields() {
        let dir = crate::test_support::TempDir::new("state-schema");
        let store = store_in(dir.path());
        store.set_theme(Theme::Dark).unwrap();
        store
            .set_panel_widths(PanelWidths {
                sidebar: 10,
                files: 9_999,
            })
            .unwrap();
        let snapshot = store.snapshot();
        assert_eq!(snapshot.panel_widths.sidebar, 160);
        assert_eq!(snapshot.panel_widths.files, 560);
        let value: Value =
            serde_json::from_str(&fs::read_to_string(store.path()).unwrap()).unwrap();
        let keys = object_keys(&value);
        for key in keys {
            let lower = key.to_ascii_lowercase();
            assert!(
                !lower.contains("password")
                    && !lower.contains("token")
                    && !lower.contains("secret")
                    && !lower.contains("credential")
                    && !lower.contains("private"),
                "{key}"
            );
        }
    }

    #[test]
    fn tags_view_defaults_on_for_new_users_and_keeps_old_and_explicit_settings() {
        // 新用户：没有设置文件时按默认值开启标签视图。
        let dir = crate::test_support::TempDir::new("state-tags-default");
        let fresh = AppStore::open(dir.path().join("state.json"));
        assert!(fresh.snapshot().tags_view, "新用户默认显示标签视图");

        // 旧 state.json 缺 tagsView 字段：正常加载、不报损坏，仍按关闭处理。
        let old_path = dir.path().join("old-state.json");
        fs::write(
            &old_path,
            r#"{"version":2,"theme":"dark","panelWidths":{"sidebar":280,"files":340},"recent":[],"drafts":{}}"#,
        )
        .unwrap();
        let old = AppStore::open(old_path.clone());
        assert!(old.settings_warning().is_none(), "缺字段的旧文件不应被视为损坏");
        assert!(!old.snapshot().tags_view, "旧设置文件缺字段时不显示标签视图");

        // 显式关闭后重新打开仍为关闭。
        fresh.set_tags_view(false).unwrap();
        let reopened = AppStore::open(dir.path().join("state.json"));
        assert!(!reopened.snapshot().tags_view, "显式关闭的设置保持不变");
    }

    #[test]
    fn titlebar_navigation_defaults_off_and_persists_explicit_toggle() {
        let dir = crate::test_support::TempDir::new("state-titlebar-nav");
        let fresh = AppStore::open(dir.path().join("state.json"));
        assert!(!fresh.snapshot().titlebar_navigation, "新用户默认不显示标题栏导航箭头");

        let old_path = dir.path().join("old-state.json");
        fs::write(
            &old_path,
            r#"{"version":2,"theme":"dark","panelWidths":{"sidebar":280,"files":340},"recent":[],"drafts":{}}"#,
        )
        .unwrap();
        let old = AppStore::open(old_path);
        assert!(old.settings_warning().is_none());
        assert!(!old.snapshot().titlebar_navigation, "旧设置文件缺字段时不显示标题栏导航箭头");

        fresh.set_titlebar_navigation(true).unwrap();
        let enabled = AppStore::open(dir.path().join("state.json"));
        assert!(enabled.snapshot().titlebar_navigation, "显式开启后持久化保留");

        enabled.set_titlebar_navigation(false).unwrap();
        let disabled = AppStore::open(dir.path().join("state.json"));
        assert!(!disabled.snapshot().titlebar_navigation, "显式关闭后持久化保留");
    }

    #[test]
    fn old_file_defaults_pull_to_merge_and_branch_groups_on() {
        let dir = crate::test_support::TempDir::new("state-pull-groups");
        let path = dir.path().join("state.json");
        fs::write(
            &path,
            r#"{"version":1,"theme":"light","panelWidths":{"sidebar":280,"files":340},"recent":[],"drafts":{}}"#,
        )
        .unwrap();
        let store = AppStore::open(path.clone());
        assert!(store.settings_warning().is_none());
        assert_eq!(
            Persisted::default().pull_integration,
            PullIntegration::Merge
        );
        assert!(Persisted::default().branch_groups);
        let snapshot = store.snapshot();
        assert_eq!(snapshot.theme, Theme::Light);
        assert_eq!(snapshot.pull_integration, PullIntegration::Merge);
        assert!(snapshot.branch_groups);
        assert!(snapshot.files_view, "旧设置文件默认显示文件视图");
        assert!(!snapshot.tags_view, "旧设置文件默认不显示标签视图");
        let original = fs::read(&path).unwrap();

        store.set_theme(Theme::Dark).unwrap();
        let written: Value =
            serde_json::from_str(&fs::read_to_string(store.path()).unwrap()).unwrap();
        assert_eq!(written["pullIntegration"], "merge");
        assert_eq!(written["branchGroups"], true);
        assert_ne!(fs::read(&path).unwrap(), original);

        store.set_pull_integration(PullIntegration::Rebase).unwrap();
        store.set_branch_groups(false).unwrap();
        store.set_files_view(false).unwrap();
        store.set_tags_view(true).unwrap();
        let again = AppStore::open(path);
        assert!(!again.snapshot().files_view);
        assert!(again.snapshot().tags_view);
        assert_eq!(again.snapshot().theme, Theme::Dark);
        assert_eq!(again.snapshot().pull_integration, PullIntegration::Rebase);
        assert!(!again.snapshot().branch_groups);
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(again.path()).unwrap()).unwrap();
        assert_eq!(saved["pullIntegration"], "rebase");
        assert_eq!(saved["branchGroups"], false);
    }

    #[test]
    fn auto_fetch_defaults_off_and_only_accepts_offered_intervals() {
        let dir = crate::test_support::TempDir::new("state-auto-fetch");
        let path = dir.path().join("state.json");
        fs::write(
            &path,
            r#"{"version":1,"theme":"light","panelWidths":{"sidebar":280,"files":340},"recent":[],"drafts":{}}"#,
        )
        .unwrap();
        let store = AppStore::open(path.clone());
        assert_eq!(Persisted::default().auto_fetch_minutes, 0);
        assert_eq!(store.snapshot().auto_fetch_minutes, 0, "旧设置文件默认关闭");
        let rejected = store.set_auto_fetch(7).unwrap_err();
        assert_eq!(rejected.code, "invalid_setting");
        assert_eq!(store.snapshot().auto_fetch_minutes, 0);
        store.set_auto_fetch(15).unwrap();
        let again = AppStore::open(path);
        assert_eq!(again.snapshot().auto_fetch_minutes, 15);
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(again.path()).unwrap()).unwrap();
        assert_eq!(saved["autoFetchMinutes"], 15);
        again.set_auto_fetch(0).unwrap();
        assert_eq!(again.snapshot().auto_fetch_minutes, 0);
    }

    #[test]
    fn change_requests_default_off_for_new_and_old_state() {
        let dir = crate::test_support::TempDir::new("state-change-requests-default");
        let path = dir.path().join("state.json");
        // 新安装：本地还没有设置文件。
        let fresh = AppStore::open(path.clone());
        assert!(!fresh.snapshot().change_requests_enabled);
        assert!(!fresh.change_requests_enabled());

        // v1 旧文件（字段缺失，需迁移）与 v2 旧文件都读成关闭。
        let mut v1 = serde_json::to_value(Persisted::default()).unwrap();
        v1["version"] = 1.into();
        v1.as_object_mut().unwrap().remove("changeRequestsEnabled");
        fs::write(&path, serde_json::to_vec(&v1).unwrap()).unwrap();
        let old_v1 = AppStore::open(path.clone());
        assert!(old_v1.settings_warning().is_none());
        assert!(!old_v1.snapshot().change_requests_enabled);
        assert!(!old_v1.change_requests_enabled());

        let mut v2 = serde_json::to_value(Persisted::default()).unwrap();
        v2.as_object_mut().unwrap().remove("changeRequestsEnabled");
        fs::write(&path, serde_json::to_vec(&v2).unwrap()).unwrap();
        let old_v2 = AppStore::open(path.clone());
        assert!(!old_v2.snapshot().change_requests_enabled);

        // 写入成功后磁盘上出现显式的 false，不必靠字段缺失推断关闭。
        old_v2.set_theme(Theme::Light).unwrap();
        let written: Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(written["changeRequestsEnabled"], false);
    }

    #[test]
    fn change_requests_toggle_survives_restart_and_leaves_other_settings() {
        let dir = crate::test_support::TempDir::new("state-change-requests-restart");
        let path = dir.path().join("state.json");
        let store = AppStore::open(path.clone());
        store.set_branch_groups(false).unwrap();
        store.set_change_requests_enabled(true).unwrap();
        assert!(store.change_requests_enabled());

        // 重启：重新打开同一个文件后保持用户已保存的选择。
        let restarted = AppStore::open(path.clone());
        assert!(restarted.snapshot().change_requests_enabled);
        assert!(!restarted.snapshot().branch_groups);

        // 关闭只是写回 false，不重置其它设置。
        restarted.set_change_requests_enabled(false).unwrap();
        let again = AppStore::open(path.clone());
        assert!(!again.change_requests_enabled());
        assert!(!again.snapshot().branch_groups);
        let saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["changeRequestsEnabled"], false);
    }

    #[test]
    fn change_requests_write_failure_keeps_previous_value() {
        let dir = crate::test_support::TempDir::new("state-change-requests-corrupt");
        let path = dir.path().join("state.json");
        fs::write(&path, b"{not-json").unwrap();
        let original = fs::read(&path).unwrap();
        let store = AppStore::open(path.clone());
        assert!(store.settings_warning().is_some());
        let error = store.set_change_requests_enabled(true).unwrap_err();
        assert_eq!(error.code, "settings_corrupt");
        assert!(!store.change_requests_enabled());
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn change_requests_disk_error_keeps_previous_value() {
        use std::os::unix::fs::PermissionsExt;

        let dir = crate::test_support::TempDir::new("state-change-requests-disk");
        let path = dir.path().join("state.json");
        let store = AppStore::open(path.clone());
        assert!(!store.change_requests_enabled());
        // 目录不可写时 atomic_write 建不了临时文件，这就是真实的磁盘写入失败。
        let mut locked = fs::metadata(dir.path()).unwrap().permissions();
        locked.set_mode(0o500);
        fs::set_permissions(dir.path(), locked).unwrap();
        let result = store.set_change_requests_enabled(true);
        let mut restore = fs::metadata(dir.path()).unwrap().permissions();
        restore.set_mode(0o700);
        fs::set_permissions(dir.path(), restore).unwrap();
        let error = result.unwrap_err();
        assert_eq!(error.code, "settings_write", "{}", error.message);
        assert!(!store.change_requests_enabled(), "写入失败不得改内存快照");
        assert!(!path.exists(), "失败不得留下新设置文件");
    }

    #[test]
    fn theme_defaults_to_dark_and_keeps_three_states_on_disk() {
        let dir = crate::test_support::TempDir::new("state-theme");
        let store = store_in(dir.path());
        assert_eq!(Persisted::default().theme, Theme::Dark);
        assert_eq!(store.snapshot().theme, Theme::Dark);
        for (theme, wire) in [
            (Theme::Light, "light"),
            (Theme::Dark, "dark"),
            (Theme::System, "system"),
        ] {
            store.set_theme(theme).unwrap();
            let written: Value =
                serde_json::from_str(&fs::read_to_string(store.path()).unwrap()).unwrap();
            assert_eq!(written["theme"], Value::String(wire.into()), "{wire}");
            assert_eq!(store_in(dir.path()).snapshot().theme, theme, "{wire}");
        }
    }

    #[test]
    fn corrupt_file_is_not_overwritten_and_temp_is_ignored() {
        let dir = crate::test_support::TempDir::new("state-corrupt");
        let path = dir.path().join("state.json");
        fs::write(&path, b"{not-json").unwrap();
        let original = fs::read(&path).unwrap();
        fs::write(dir.path().join(".state.json.9.1.tmp"), b"{\"version\":1}").unwrap();
        let store = AppStore::open(path.clone());
        assert!(store.settings_warning().is_some());
        let error = store.set_theme(Theme::Dark).unwrap_err();
        assert_eq!(error.code, "settings_corrupt");
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(store.snapshot().theme, Theme::Dark);
    }

    #[test]
    fn recent_cap_and_forget_preserve_checkout_drafts() {
        let dir = crate::test_support::TempDir::new("state-cap");
        let store = store_in(dir.path());
        for index in 0..=MAX_RECENT {
            let path = format!("/repo/{index}");
            store
                .touch_recent(format!("repo-{index}"), path.clone())
                .unwrap();
            store.save_draft(&path, "说明").unwrap();
        }
        let snapshot = store.snapshot();
        assert_eq!(snapshot.recent.len(), MAX_RECENT);
        assert!(snapshot.drafts.contains_key("/repo/0"));
        store.forget_recent("/repo/1").unwrap();
        assert_eq!(store_in(dir.path()).draft("/repo/1"), "说明");
        assert_eq!(
            snapshot.drafts.get("/repo/1").map(String::as_str),
            Some("说明")
        );
    }

    #[test]
    fn migrates_v1_with_exact_backup_without_losing_recent_or_drafts() {
        let dir = crate::test_support::TempDir::new("state-v1");
        let path = dir.path().join("state.json");
        let mut old = serde_json::to_value(Persisted::default()).unwrap();
        old["version"] = 1.into();
        old.as_object_mut().unwrap().remove("workspaces");
        old["drafts"] = serde_json::json!({"/missing/old-checkout": "保留旧说明"});
        old["recent"] =
            serde_json::json!([{"name":"demo", "path":"/missing/old-checkout", "openedAtMs":42}]);
        let bytes = serde_json::to_vec(&old).unwrap();
        fs::write(&path, &bytes).unwrap();
        let store = AppStore::open(path.clone());
        assert!(store.settings_warning().is_none());
        assert_eq!(store.snapshot().version, 2);
        assert_eq!(store.snapshot().recent[0].opened_at_ms, 42);
        assert_eq!(store.draft("/missing/old-checkout"), "保留旧说明");
        assert_eq!(
            fs::read(dir.path().join("state.v1.backup.json")).unwrap(),
            bytes
        );
        assert_eq!(
            AppStore::open(path).draft("/missing/old-checkout"),
            "保留旧说明"
        );
    }

    #[test]
    fn unknown_state_version_is_preserved_and_cannot_be_overwritten() {
        let dir = crate::test_support::TempDir::new("state-future");
        let path = dir.path().join("state.json");
        let mut value = serde_json::to_value(Persisted::default()).unwrap();
        value["version"] = 999.into();
        let bytes = serde_json::to_vec(&value).unwrap();
        fs::write(&path, &bytes).unwrap();
        let store = AppStore::open(path.clone());
        assert!(store.set_theme(Theme::Light).is_err());
        assert_eq!(fs::read(path).unwrap(), bytes);
    }

    fn ssh_target(id: &str) -> SshTarget {
        let identity_file = if cfg!(windows) {
            "C:/Users/deploy/.ssh/id_ed25519"
        } else {
            "/home/deploy/.ssh/id_ed25519"
        };
        SshTarget {
            id: id.into(),
            display_name: "构建机".into(),
            host: "build.example.com".into(),
            port: 22,
            user: "deploy".into(),
            auth_method: "key".into(),
            identity_file: Some(identity_file.into()),
            ssh_config: None,
            default_path: Some("/srv/app".into()),
            enabled: true,
            shared_host_id: None,
            revision: 0,
        }
    }

    #[test]
    fn remote_ssh_defaults_off_for_new_and_old_state() {
        let dir = crate::test_support::TempDir::new("state-ssh-default");
        let path = dir.path().join("state.json");
        let fresh = store_in(dir.path());
        assert!(!fresh.remote_ssh_enabled(), "缺省必须关闭");
        assert!(fresh.remote_ssh_targets().is_empty());
        assert!(fresh.settings_warning().is_none());

        // 旧 v2 文件缺少整个字段：仍然关闭，且不是损坏文件。
        let mut old = serde_json::to_value(Persisted::default()).unwrap();
        old.as_object_mut().unwrap().remove("remoteSsh");
        fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        let loaded = AppStore::open(path.clone());
        assert!(loaded.settings_warning().is_none());
        assert!(!loaded.remote_ssh_enabled());

        // 写入一次别的设置后，磁盘上出现显式的关闭值。
        loaded.set_theme(Theme::Light).unwrap();
        let written: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(written["remoteSsh"]["enabled"], false);
        assert_eq!(written["remoteSsh"]["targets"], serde_json::json!([]));
    }

    #[test]
    fn remote_ssh_targets_persist_without_any_secret_field() {
        let dir = crate::test_support::TempDir::new("state-ssh-persist");
        let store = store_in(dir.path());
        store.set_remote_ssh_enabled(true).unwrap();
        let saved = store.save_remote_ssh_target(ssh_target("host-a")).unwrap();
        assert_eq!(saved.revision, 1);

        let restarted = store_in(dir.path());
        assert!(restarted.remote_ssh_enabled());
        let targets = restarted.remote_ssh_targets();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].host, "build.example.com");
        assert_eq!(targets[0].auth_method, "key");

        // state.json 只含非秘密配置：没有密码、令牌或口令字段。
        let raw = fs::read_to_string(store.path()).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        for key in object_keys(&value) {
            let lower = key.to_ascii_lowercase();
            assert!(
                !lower.contains("password")
                    && !lower.contains("passphrase")
                    && !lower.contains("secret")
                    && !lower.contains("token"),
                "{key}"
            );
        }
    }

    #[test]
    fn renaming_keeps_revision_but_connection_changes_advance_it() {
        let dir = crate::test_support::TempDir::new("state-ssh-revision");
        let store = store_in(dir.path());
        let first = store.save_remote_ssh_target(ssh_target("host-a")).unwrap();
        assert_eq!(first.revision, 1);

        // 仅显示名与默认目录变化：连接身份不变，修订不动。
        let mut renamed = first.clone();
        renamed.display_name = "构建机（改名）".into();
        renamed.default_path = Some("C:/项目 with spaces/repo".into());
        let renamed = store.save_remote_ssh_target(renamed).unwrap();
        assert_eq!(renamed.revision, 1);
        assert_eq!(renamed.display_name, "构建机（改名）");
        assert_eq!(renamed.default_path.as_deref(), Some("C:/项目 with spaces/repo"));

        // 主机变化：必须推进修订，要求重新确认。
        let mut moved = renamed.clone();
        moved.host = "other.example.com".into();
        let moved = store.save_remote_ssh_target(moved).unwrap();
        assert_eq!(moved.revision, 2);

        // 认证方式变化同样推进。
        let mut password = moved.clone();
        password.auth_method = "password".into();
        password.identity_file = None;
        let password = store.save_remote_ssh_target(password).unwrap();
        assert_eq!(password.revision, 3);
        assert_eq!(store.remote_ssh_targets().len(), 1, "更新不是新增");
    }

    #[test]
    fn invalid_ssh_targets_are_rejected_without_writing() {
        let dir = crate::test_support::TempDir::new("state-ssh-invalid");
        let store = store_in(dir.path());
        let cases: [fn(&mut SshTarget); 6] = [
            |target| target.host = "  ".into(),
            |target| target.user = "-oProxyCommand=evil".into(),
            |target| target.port = 0,
            |target| target.auth_method = "telnet".into(),
            |target| target.identity_file = Some("relative/key".into()),
            |target| target.default_path = Some("relative/repository".into()),
        ];
        for mutate in cases {
            let mut target = ssh_target("host-a");
            mutate(&mut target);
            let error = store.save_remote_ssh_target(target).unwrap_err();
            assert_eq!(error.code, "ssh_target_invalid");
            assert!(store.remote_ssh_targets().is_empty());
        }
        assert!(!store.path().exists(), "失败不得留下设置文件");
    }

    #[test]
    fn deleting_a_target_keeps_other_hosts_and_the_switch() {
        let dir = crate::test_support::TempDir::new("state-ssh-delete");
        let store = store_in(dir.path());
        store.set_remote_ssh_enabled(true).unwrap();
        store.save_remote_ssh_target(ssh_target("host-a")).unwrap();
        store.save_remote_ssh_target(ssh_target("host-b")).unwrap();
        assert!(store.delete_remote_ssh_target("host-a").unwrap());
        assert!(!store.delete_remote_ssh_target("host-a").unwrap());
        let targets = store.remote_ssh_targets();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].id, "host-b");
        assert!(store.remote_ssh_enabled(), "删除主机不改总开关");
        // 关闭总开关也不删除主机记录。
        store.set_remote_ssh_enabled(false).unwrap();
        assert_eq!(store.remote_ssh_targets().len(), 1);
    }

    #[test]
    fn keybindings_persist_atomically_and_default_when_missing() {
        let dir = crate::test_support::TempDir::new("state-keybindings");
        let store = store_in(dir.path());
        assert!(store.keybindings().is_empty());

        let mut bindings = BTreeMap::new();
        bindings.insert("git.pull".to_string(), Some("Mod+Shift+P".to_string()));
        bindings.insert("view.history".to_string(), None);

        let saved = store.set_keybindings(bindings.clone()).unwrap();
        assert_eq!(saved, bindings);

        // 重新打开后保留自定义绑定与显式清除项（None -> null）。
        let reopened = store_in(dir.path());
        assert_eq!(reopened.keybindings(), bindings);
        assert!(reopened.settings_warning().is_none());

        // 旧设置文件缺少 keybindings 字段时安全回退为空映射。
        let legacy_path = dir.path().join("legacy-state.json");
        let mut raw: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        raw.as_object_mut().unwrap().remove("keybindings");
        fs::write(&legacy_path, serde_json::to_vec_pretty(&raw).unwrap()).unwrap();
        let legacy = AppStore::open(legacy_path);
        assert!(legacy.keybindings().is_empty());
        assert!(legacy.settings_warning().is_none());
    }

    #[test]
    fn identity_profiles_persist_and_old_state_without_fields_loads() {
        let dir = crate::test_support::TempDir::new("state-identity-profiles");
        let store = store_in(dir.path());
        assert_eq!(store.identity_profiles(), crate::model::IdentityProfilesState::default());

        let profile = crate::model::IdentityProfile {
            id: "work".into(),
            label: "工作".into(),
            user_name: "Dev".into(),
            user_email: "dev@example.com".into(),
            signing_format: Some("ssh".into()),
            signing_key: Some("~/.ssh/id_ed25519.pub".into()),
            sign_commits: Some(true),
            rules: vec![crate::model::IdentityRule {
                kind: crate::model::IdentityRuleKind::RemoteHost,
                pattern: "git.example.com".into(),
            }],
        };
        let mut dismissed: Vec<String> = (0..MAX_IDENTITY_PROMPT_DISMISSED + 3)
            .map(|index| format!("/repo/{index}"))
            .collect();
        // 重复的键只保留最近一次。
        dismissed.push("/repo/5".into());
        let saved = store
            .set_identity_profiles(crate::model::IdentityProfilesState {
                profiles: vec![profile.clone()],
                prompt_dismissed: dismissed,
            })
            .unwrap();
        assert_eq!(saved.prompt_dismissed.len(), MAX_IDENTITY_PROMPT_DISMISSED);
        assert_eq!(saved.prompt_dismissed.last().map(String::as_str), Some("/repo/5"));
        assert!(!saved.prompt_dismissed.contains(&"/repo/0".to_string()), "最早的记录被淘汰");

        let reopened = store_in(dir.path());
        assert_eq!(reopened.identity_profiles(), saved);
        assert_eq!(reopened.identity_profiles().profiles, vec![profile]);

        // 旧设置文件缺少两个字段时按空加载，不报设置损坏，也不升版本。
        let legacy_path = dir.path().join("legacy-identity.json");
        let mut raw: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        let object = raw.as_object_mut().unwrap();
        object.remove("identityProfiles");
        object.remove("identityPromptDismissed");
        fs::write(&legacy_path, serde_json::to_vec_pretty(&raw).unwrap()).unwrap();
        let legacy = AppStore::open(legacy_path);
        assert_eq!(legacy.identity_profiles(), crate::model::IdentityProfilesState::default());
        assert!(legacy.settings_warning().is_none());
    }

    #[test]
    fn external_tools_new_fields_default_when_old_state_has_only_slots() {
        let dir = crate::test_support::TempDir::new("state-external-tools-legacy");
        let store = store_in(dir.path());
        // 先落一次盘，得到一份当前格式的设置文件，再删成旧格式。
        store.set_keybindings(BTreeMap::new()).unwrap();
        let legacy_path = dir.path().join("legacy-tools.json");
        let mut raw: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        raw["externalTools"] = serde_json::json!({
            "editor": {"presetId": "vscode", "executable": "/usr/bin/code", "args": ["{repo}"]},
        });
        fs::write(&legacy_path, serde_json::to_vec_pretty(&raw).unwrap()).unwrap();
        let legacy = AppStore::open(legacy_path);
        assert!(legacy.settings_warning().is_none());
        let tools = legacy.snapshot().external_tools;
        assert_eq!(tools.editor.executable, "/usr/bin/code");
        assert!(tools.tools.is_empty());
        assert_eq!(tools.defaults, crate::model::ExternalToolDefaults::default());
        assert!(tools.repo_defaults.is_empty());
    }

    #[test]
    fn keybindings_validation_and_corrupt_file_protection() {
        let dir = crate::test_support::TempDir::new("state-keybindings-invalid");
        let store = store_in(dir.path());

        let invalid_cases = vec![
            BTreeMap::from([("".to_string(), Some("Mod+K".to_string()))]),
            BTreeMap::from([(" bad id".to_string(), Some("Mod+K".to_string()))]),
            BTreeMap::from([("bad\nid".to_string(), Some("Mod+K".to_string()))]),
            BTreeMap::from([("git.pull".to_string(), Some("   ".to_string()))]),
            BTreeMap::from([("git.pull".to_string(), Some("Mod+K\0".to_string()))]),
            BTreeMap::from([("git.pull".to_string(), Some("Mod+\nK".to_string()))]),
            BTreeMap::from([("a".repeat(MAX_KEYBINDING_ID_CHARS + 1), Some("Mod+K".to_string()))]),
            BTreeMap::from([("git.pull".to_string(), Some("x".repeat(MAX_KEYBINDING_VALUE_CHARS + 1)))]),
        ];
        for case in invalid_cases {
            let err = store.set_keybindings(case).unwrap_err();
            assert_eq!(err.code, "invalid_keybindings");
        }
        assert!(!store.path().exists(), "非法快捷键不得写入磁盘");

        // 损坏的 state.json 回退默认空绑定，且拒绝覆盖原文件。
        let corrupt_path = dir.path().join("corrupt.json");
        let corrupt_bytes = b"{not valid json!!!";
        fs::write(&corrupt_path, corrupt_bytes).unwrap();
        let corrupt_store = AppStore::open(corrupt_path.clone());
        assert!(corrupt_store.keybindings().is_empty());
        assert!(corrupt_store.settings_warning().is_some());
        let err = corrupt_store
            .set_keybindings(BTreeMap::from([("git.pull".to_string(), Some("Mod+P".to_string()))]))
            .unwrap_err();
        assert_eq!(err.code, "settings_corrupt");
        assert_eq!(fs::read(&corrupt_path).unwrap(), corrupt_bytes);
    }

    #[test]
    fn tag_sort_and_history_menu_mode_default_and_persist_with_legacy_compat() {
        let dir = crate::test_support::TempDir::new("state-tag-sort-history-menu");
        let path = dir.path().join("state.json");

        // 新安装默认值：tagSort = time，historyMenuMode = nested。
        let fresh = AppStore::open(path.clone());
        assert_eq!(Persisted::default().tag_sort, TagSortOrder::Time);
        assert_eq!(Persisted::default().history_menu_mode, HistoryMenuMode::Nested);
        assert_eq!(fresh.snapshot().tag_sort, TagSortOrder::Time);
        assert_eq!(fresh.snapshot().history_menu_mode, HistoryMenuMode::Nested);
        assert!(fresh.settings_warning().is_none());

        // v1 旧文件缺字段时自动回退默认值且不报错。
        fs::write(
            &path,
            r#"{"version":1,"theme":"light","panelWidths":{"sidebar":280,"files":340},"recent":[],"drafts":{}}"#,
        )
        .unwrap();
        let legacy_v1 = AppStore::open(path.clone());
        assert!(legacy_v1.settings_warning().is_none());
        assert_eq!(legacy_v1.snapshot().tag_sort, TagSortOrder::Time);
        assert_eq!(legacy_v1.snapshot().history_menu_mode, HistoryMenuMode::Nested);

        // v2 旧文件缺字段时同样安全回退默认值。
        let mut v2 = serde_json::to_value(Persisted::default()).unwrap();
        v2.as_object_mut().unwrap().remove("tagSort");
        v2.as_object_mut().unwrap().remove("historyMenuMode");
        fs::write(&path, serde_json::to_vec(&v2).unwrap()).unwrap();
        let legacy_v2 = AppStore::open(path.clone());
        assert!(legacy_v2.settings_warning().is_none());
        assert_eq!(legacy_v2.snapshot().tag_sort, TagSortOrder::Time);
        assert_eq!(legacy_v2.snapshot().history_menu_mode, HistoryMenuMode::Nested);

        // 写入新值后落盘字段名与枚举值准确，重开后保留，且不影响其他设置。
        legacy_v2.set_branch_groups(false).unwrap();
        legacy_v2.set_tag_sort(TagSortOrder::Version).unwrap();
        legacy_v2.set_history_menu_mode(HistoryMenuMode::Flat).unwrap();
        let saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["tagSort"], "version");
        assert_eq!(saved["historyMenuMode"], "flat");

        let reopened = AppStore::open(path.clone());
        assert_eq!(reopened.snapshot().tag_sort, TagSortOrder::Version);
        assert_eq!(reopened.snapshot().history_menu_mode, HistoryMenuMode::Flat);
        assert!(!reopened.snapshot().branch_groups);

        // 切回默认值后磁盘同样显式记录。
        reopened.set_tag_sort(TagSortOrder::Time).unwrap();
        reopened.set_history_menu_mode(HistoryMenuMode::Nested).unwrap();
        let reverted: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(reverted["tagSort"], "time");
        assert_eq!(reverted["historyMenuMode"], "nested");
        let again = AppStore::open(path);
        assert_eq!(again.snapshot().tag_sort, TagSortOrder::Time);
        assert_eq!(again.snapshot().history_menu_mode, HistoryMenuMode::Nested);
        assert!(!again.snapshot().branch_groups);
    }

    #[test]
    fn tag_sort_and_history_menu_mode_reject_writes_on_corrupt_state() {
        let dir = crate::test_support::TempDir::new("state-tag-sort-history-menu-corrupt");
        let path = dir.path().join("state.json");
        let corrupt_bytes = b"{corrupt";
        fs::write(&path, corrupt_bytes).unwrap();
        let store = AppStore::open(path.clone());
        assert!(store.settings_warning().is_some());
        assert_eq!(
            store.set_tag_sort(TagSortOrder::Version).unwrap_err().code,
            "settings_corrupt"
        );
        assert_eq!(
            store
                .set_history_menu_mode(HistoryMenuMode::Flat)
                .unwrap_err()
                .code,
            "settings_corrupt"
        );
        assert_eq!(store.snapshot().tag_sort, TagSortOrder::Time);
        assert_eq!(store.snapshot().history_menu_mode, HistoryMenuMode::Nested);
        assert_eq!(fs::read(&path).unwrap(), corrupt_bytes);
    }

    #[test]
    fn diff_algorithm_defaults_to_myers_and_persists_across_reopen() {
        let dir = crate::test_support::TempDir::new("state-diff-algorithm");
        let path = dir.path().join("state.json");
        let store = AppStore::open(path.clone());
        assert_eq!(store.diff_algorithm(), crate::model::DiffAlgorithm::Myers);

        store
            .set_diff_algorithm(crate::model::DiffAlgorithm::Histogram)
            .unwrap();
        assert_eq!(
            store.diff_algorithm(),
            crate::model::DiffAlgorithm::Histogram
        );

        let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(raw["diffAlgorithm"], "histogram");

        let reopened = AppStore::open(path.clone());
        assert_eq!(
            reopened.diff_algorithm(),
            crate::model::DiffAlgorithm::Histogram
        );

        reopened
            .set_diff_algorithm(crate::model::DiffAlgorithm::Patience)
            .unwrap();
        assert_eq!(
            AppStore::open(path).diff_algorithm(),
            crate::model::DiffAlgorithm::Patience
        );
    }

    #[test]
    fn autolinks_persist_per_repo_and_reject_unsafe_rules() {
        let dir = crate::test_support::TempDir::new("state-autolinks");
        let path = dir.path().join("state.json");
        let store = AppStore::open(path.clone());
        assert!(store.autolinks().is_empty());

        let rules = vec![
            crate::model::AutolinkRule {
                id: "jira".to_string(),
                pattern: "PROJ-(\\d+)".to_string(),
                url_template: "https://tracker.example.com/browse/PROJ-{1}".to_string(),
                enabled: true,
            },
            crate::model::AutolinkRule {
                id: "gh".to_string(),
                pattern: "#".to_string(),
                url_template: "https://github.com/org/repo/issues/{num}".to_string(),
                enabled: false,
            },
        ];
        let saved = store
            .set_repo_autolinks("C:/repo/demo".to_string(), rules.clone())
            .unwrap();
        assert_eq!(saved, rules);

        let reopened = AppStore::open(path.clone());
        assert_eq!(reopened.autolinks().get("C:/repo/demo"), Some(&rules));

        // 危险协议、内嵌凭据、控制字符、空模式、超长模式、重复 ID 与超数量上限全部拒绝
        let bad_cases = vec![
            vec![crate::model::AutolinkRule {
                id: "r1".into(),
                pattern: "#".into(),
                url_template: "javascript:alert({num})".into(),
                enabled: true,
            }],
            vec![crate::model::AutolinkRule {
                id: "r1".into(),
                pattern: "#".into(),
                url_template: "file:///etc/passwd/{num}".into(),
                enabled: true,
            }],
            vec![crate::model::AutolinkRule {
                id: "r1".into(),
                pattern: "#".into(),
                url_template: "data:text/html,{1}".into(),
                enabled: true,
            }],
            vec![crate::model::AutolinkRule {
                id: "r1".into(),
                pattern: "#".into(),
                url_template: "https://user:secret@example.com/{1}".into(),
                enabled: true,
            }],
            vec![crate::model::AutolinkRule {
                id: "r1".into(),
                pattern: "#".into(),
                url_template: "{scheme}://example.com/{1}".into(),
                enabled: true,
            }],
            vec![crate::model::AutolinkRule {
                id: "r1".into(),
                pattern: "   ".into(),
                url_template: "https://example.com/{1}".into(),
                enabled: true,
            }],
            vec![crate::model::AutolinkRule {
                id: "r1".into(),
                pattern: "a".repeat(201),
                url_template: "https://example.com/{1}".into(),
                enabled: true,
            }],
            vec![crate::model::AutolinkRule {
                id: "r1".into(),
                pattern: "bad\nline".into(),
                url_template: "https://example.com/{1}".into(),
                enabled: true,
            }],
            vec![
                crate::model::AutolinkRule {
                    id: "dup".into(),
                    pattern: "#".into(),
                    url_template: "https://example.com/a/{1}".into(),
                    enabled: true,
                },
                crate::model::AutolinkRule {
                    id: "dup".into(),
                    pattern: "BUG-".into(),
                    url_template: "https://example.com/b/{1}".into(),
                    enabled: true,
                },
            ],
            (0..=MAX_AUTOLINK_RULES_PER_REPO)
                .map(|i| crate::model::AutolinkRule {
                    id: format!("r{i}"),
                    pattern: format!("T{i}-"),
                    url_template: "https://example.com/{num}".into(),
                    enabled: true,
                })
                .collect(),
        ];
        for bad in bad_cases {
            let err = reopened
                .set_repo_autolinks("C:/repo/demo".to_string(), bad)
                .unwrap_err();
            assert_eq!(err.code, "invalid_autolinks");
        }
        // 非法写入后原规则保持不变
        assert_eq!(reopened.autolinks().get("C:/repo/demo"), Some(&rules));

        // 清空规则会移除该仓库键
        reopened
            .set_repo_autolinks("C:/repo/demo".to_string(), Vec::new())
            .unwrap();
        assert!(!AppStore::open(path).autolinks().contains_key("C:/repo/demo"));
    }

    #[test]
    fn experimental_workbench_defaults_off_and_persists_with_legacy_compat() {
        let dir = crate::test_support::TempDir::new("state-experimental-workbench");
        let path = dir.path().join("state.json");

        // 新用户默认关闭
        assert!(!Persisted::default().experimental_workbench);
        let fresh = AppStore::open(path.clone());
        assert!(!fresh.experimental_workbench());
        assert!(!fresh.snapshot().experimental_workbench);

        // 旧设置文件（缺少 experimentalWorkbench 字段）向后兼容读为关闭
        let legacy = serde_json::json!({
            "version": STATE_VERSION,
            "theme": "dark",
            "panelWidths": PanelWidths::default(),
            "recent": [],
            "drafts": {}
        });
        fs::write(&path, serde_json::to_vec_pretty(&legacy).unwrap()).unwrap();
        let reopened_legacy = AppStore::open(path.clone());
        assert!(!reopened_legacy.experimental_workbench());
        assert!(!reopened_legacy.snapshot().experimental_workbench);

        // 显式开启并重读持久化
        reopened_legacy.set_experimental_workbench(true).unwrap();
        assert!(reopened_legacy.experimental_workbench());
        let raw: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw["experimentalWorkbench"], Value::Bool(true));
        let enabled = AppStore::open(path.clone());
        assert!(enabled.experimental_workbench());
        assert!(enabled.snapshot().experimental_workbench);

        // 显式关闭并重读持久化
        enabled.set_experimental_workbench(false).unwrap();
        assert!(!enabled.experimental_workbench());
        let disabled = AppStore::open(path.clone());
        assert!(!disabled.experimental_workbench());
        assert!(!disabled.snapshot().experimental_workbench);
    }

    #[test]
    fn experimental_workbench_corrupt_state_rejects_writes_and_keeps_default() {
        let dir = crate::test_support::TempDir::new("state-experimental-workbench-corrupt");
        let path = dir.path().join("state.json");
        fs::write(&path, b"{not-json").unwrap();
        let original = fs::read(&path).unwrap();
        let store = AppStore::open(path.clone());
        assert!(store.settings_warning().is_some());
        let error = store.set_experimental_workbench(true).unwrap_err();
        assert_eq!(error.code, "settings_corrupt");
        assert!(!store.experimental_workbench());
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    fn object_keys(value: &Value) -> Vec<String> {
        let mut keys = Vec::new();
        match value {
            Value::Object(map) => {
                for (key, child) in map {
                    keys.push(key.clone());
                    keys.extend(object_keys(child));
                }
            }
            Value::Array(items) => {
                for item in items {
                    keys.extend(object_keys(item));
                }
            }
            _ => {}
        }
        keys
    }
}
