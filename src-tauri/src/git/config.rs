use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};

use crate::error::AppError;
use crate::git::command::{
    commit_template_command, git_config_list_all_command, git_config_list_command,
    git_config_set_command, git_config_unset_command,
};
use crate::git::gate::action_key;
use crate::git::ops::{
    canonical_existing, git_failure, repo_key, require_git, run_git, safe_relative,
    validate_input_path, Backend,
};
use crate::git::runner::{run_process, ProcessOutput, RunnerError};
use crate::git::schedule::{internal_request_id, CommandSpec, JobKind};
use crate::model::{
    CommitTemplateResult, GitConfigEntry, GitConfigKeySpec, GitConfigListAll, GitConfigListEntry,
    GitConfigOrigins, GitConfigScope, GitConfigSnapshot, GitConfigSource, GitConfigValueKind,
    IdentityApplyFailure,
};
use crate::redact::{contains_secret, redact, redact_config_text, redact_error_text};

/// 白名单配置键的取值类型（后端校验用；导出给界面时折叠为 `GitConfigValueKind`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigKind {
    /// Git 布尔：`true/false/yes/no/on/off/1/0`，空值等同 false。
    Bool,
    /// 限定取值；`accepts_bool` 为 true 时同时接受布尔写法与空值（Git 按 maybe-bool 解析）。
    Enum {
        options: &'static [&'static str],
        accepts_bool: bool,
    },
    Text,
    /// 文本，但值看起来像文件路径时检查存在性（`user.signingkey` 可为密钥 ID 或公钥路径）。
    MaybePath,
    /// 文件或目录路径，非空时检查存在性。
    Path,
    Email,
}

/// R8：白名单配置键的元数据。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConfigKeySpec {
    /// 规范写法（驼峰，与 git-config 文档一致）。
    pub key: &'static str,
    /// 分组：`identity`、`commit`、`signing`、`sync`、`merge`、`core`。
    pub group: &'static str,
    pub kind: ConfigKind,
    /// 是否允许显式写入空值。空值会让 Git 解析失败的键（如 `gpg.format`）不允许。
    pub allow_empty: bool,
}

impl ConfigKeySpec {
    const fn new(key: &'static str, group: &'static str, kind: ConfigKind) -> Self {
        Self {
            key,
            group,
            kind,
            allow_empty: true,
        }
    }

    const fn no_empty(mut self) -> Self {
        self.allow_empty = false;
        self
    }

    /// 导出给界面的元数据。
    pub fn to_model(self) -> GitConfigKeySpec {
        let (kind, options) = match self.kind {
            ConfigKind::Bool => (GitConfigValueKind::Bool, Vec::new()),
            ConfigKind::Enum { options, .. } => (
                GitConfigValueKind::Enum,
                options.iter().map(|option| option.to_string()).collect(),
            ),
            ConfigKind::Text | ConfigKind::MaybePath => (GitConfigValueKind::Text, Vec::new()),
            ConfigKind::Path => (GitConfigValueKind::Path, Vec::new()),
            ConfigKind::Email => (GitConfigValueKind::Email, Vec::new()),
        };
        GitConfigKeySpec {
            key: self.key.to_string(),
            group: self.group.to_string(),
            kind,
            options,
        }
    }
}

/// R8 严格允许读写管理的 Git 配置元数据表。任何表外的键（含 `credential.*`）一律拒绝。
/// 键名与取值语义依据 git-config 文档。
pub const CONFIG_KEYS: &[ConfigKeySpec] = &[
    ConfigKeySpec::new("user.name", "identity", ConfigKind::Text),
    ConfigKeySpec::new("user.email", "identity", ConfigKind::Email),
    ConfigKeySpec::new("commit.gpgsign", "signing", ConfigKind::Bool),
    ConfigKeySpec::new(
        "gpg.format",
        "signing",
        ConfigKind::Enum {
            options: &["openpgp", "ssh", "x509"],
            accepts_bool: false,
        },
    )
    .no_empty(),
    ConfigKeySpec::new("user.signingkey", "signing", ConfigKind::MaybePath),
    ConfigKeySpec::new("commit.template", "commit", ConfigKind::Path),
    ConfigKeySpec::new(
        "core.autocrlf",
        "core",
        ConfigKind::Enum {
            options: &["true", "false", "input"],
            accepts_bool: true,
        },
    ),
    ConfigKeySpec::new(
        "pull.rebase",
        "sync",
        ConfigKind::Enum {
            options: &["true", "false", "merges", "interactive"],
            accepts_bool: true,
        },
    ),
    ConfigKeySpec::new("push.autoSetupRemote", "sync", ConfigKind::Bool),
    ConfigKeySpec::new("push.followTags", "sync", ConfigKind::Bool),
    ConfigKeySpec::new("fetch.prune", "sync", ConfigKind::Bool),
    ConfigKeySpec::new("fetch.pruneTags", "sync", ConfigKind::Bool),
    ConfigKeySpec::new("rebase.autoStash", "merge", ConfigKind::Bool),
    ConfigKeySpec::new(
        "merge.ff",
        "merge",
        ConfigKind::Enum {
            options: &["true", "false", "only"],
            accepts_bool: true,
        },
    ),
    ConfigKeySpec::new("tag.gpgSign", "signing", ConfigKind::Bool),
    ConfigKeySpec::new("gpg.program", "signing", ConfigKind::Text).no_empty(),
    ConfigKeySpec::new("gpg.ssh.allowedSignersFile", "signing", ConfigKind::Path),
    // 空值会让 `git init` 报 invalid branch name，拒绝显式空值。
    ConfigKeySpec::new("init.defaultBranch", "core", ConfigKind::Text).no_empty(),
    ConfigKeySpec::new("core.editor", "core", ConfigKind::Text),
    ConfigKeySpec::new("core.hooksPath", "core", ConfigKind::Path),
];

/// R4：`commit.template` 模板文件大小上限（64 KiB）。
pub const COMMIT_TEMPLATE_MAX_BYTES: usize = 64 * 1024;
const MAX_CONFIG_VALUE_CHARS: usize = 4096;
/// 全部配置视图中敏感键的值整体替换为这个占位。
pub const REDACTED_CONFIG_VALUE: &str = "••••";

/// 按键名（大小写不敏感）查找白名单元数据。
pub fn config_key_spec(key: &str) -> Option<&'static ConfigKeySpec> {
    let trimmed = key.trim();
    CONFIG_KEYS
        .iter()
        .find(|spec| spec.key.eq_ignore_ascii_case(trimmed))
}

pub fn validate_config_key(key: &str) -> Result<&'static str, AppError> {
    config_key_spec(key).map(|spec| spec.key).ok_or_else(|| {
        AppError::new(
            "config_key_forbidden",
            "该 Git 配置项不在允许管理的白名单内，未读取或修改。",
        )
    })
}

/// `git config --get-regexp` 用的白名单正则。Git 把键的段名与变量名规范为小写后再匹配，
/// 因此这里用小写键并转义点号，严格锚定整键，从源头避免输出 `credential.*` 或远程 URL。
pub fn config_whitelist_regex() -> String {
    let alternatives: Vec<String> = CONFIG_KEYS
        .iter()
        .map(|spec| regex::escape(&spec.key.to_ascii_lowercase()))
        .collect();
    format!("^({})$", alternatives.join("|"))
}

fn validate_config_value(value: &str) -> Result<(), AppError> {
    if value.contains('\0') || value.contains('\n') || value.contains('\r') {
        return Err(AppError::new(
            "config_value_invalid",
            "配置值不能包含换行或控制字符，未写入 Git 配置。",
        ));
    }
    if value.chars().count() > MAX_CONFIG_VALUE_CHARS {
        return Err(AppError::new(
            "config_value_invalid",
            "配置值过长，未写入 Git 配置。",
        ));
    }
    if contains_secret(value) {
        return Err(AppError::new(
            "config_secret",
            "配置值包含疑似凭据或私钥，未写入 Git 配置。",
        ));
    }
    Ok(())
}

fn is_git_bool(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "true" | "false" | "yes" | "no" | "on" | "off" | "1" | "0"
    )
}

/// 基本邮箱格式：恰好一个 `@`，两侧非空，不含空白与尖括号。
pub(crate) fn is_basic_email(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !value
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control() || matches!(ch, '<' | '>' | ','))
}

/// 按元数据校验并规范化取值。返回实际写入的值（布尔与枚举统一为小写）。
/// 空串表示「显式设为空值」，在 `allow_empty` 的键上直接放行。
pub(crate) fn validate_typed_value(
    spec: &ConfigKeySpec,
    value: &str,
) -> Result<String, AppError> {
    validate_config_value(value)?;
    if value.is_empty() {
        let empty_ok = spec.allow_empty
            && !matches!(
                spec.kind,
                ConfigKind::Enum {
                    accepts_bool: false,
                    ..
                }
            );
        return if empty_ok {
            Ok(String::new())
        } else {
            Err(AppError::new(
                "config_value_invalid",
                format!("{} 不能设为空值，请改用「清除」。", spec.key),
            ))
        };
    }
    match spec.kind {
        ConfigKind::Bool => {
            let normalized = value.trim().to_ascii_lowercase();
            if !is_git_bool(&normalized) {
                return Err(AppError::new(
                    "config_value_invalid",
                    format!("{} 只能是 true 或 false。", spec.key),
                ));
            }
            Ok(normalized)
        }
        ConfigKind::Enum {
            options,
            accepts_bool,
        } => {
            let normalized = value.trim().to_ascii_lowercase();
            if options.contains(&normalized.as_str()) || (accepts_bool && is_git_bool(&normalized))
            {
                Ok(normalized)
            } else {
                Err(AppError::new(
                    "config_value_invalid",
                    format!("{} 只能是：{}。", spec.key, options.join(" / ")),
                ))
            }
        }
        ConfigKind::Email => {
            if value.trim() != value || !is_basic_email(value) {
                return Err(AppError::new(
                    "config_value_invalid",
                    "邮箱格式不正确，应形如 name@example.com。",
                ));
            }
            Ok(value.to_string())
        }
        ConfigKind::Text | ConfigKind::MaybePath | ConfigKind::Path => Ok(value.to_string()),
    }
}

/// `user.signingkey` 的值是否应按文件路径理解（而非 GPG 密钥 ID / 指纹 / 邮箱或 `key::` 字面公钥）。
pub(crate) fn signing_key_looks_like_path(value: &str) -> bool {
    let value = value.trim();
    if value.is_empty() || value.starts_with("key::") {
        return false;
    }
    if value.starts_with('~') || looks_absolute(value) {
        return true;
    }
    if ["./", "../", ".\\", "..\\"]
        .iter()
        .any(|prefix| value.starts_with(prefix))
    {
        return true;
    }
    // 字面 SSH 公钥（`ssh-ed25519 AAAA…`）含空白且 base64 里可能有 `/`，不当成路径。
    !value.chars().any(char::is_whitespace) && (value.contains('/') || value.contains('\\'))
}

fn looks_absolute(value: &str) -> bool {
    if Path::new(value).is_absolute() || value.starts_with('/') || value.starts_with('\\') {
        return true;
    }
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

fn home_dir() -> Option<PathBuf> {
    // Git for Windows 展开 `~` 时优先使用 HOME（MSYS/Cygwin 常自定义），其次才是 USERPROFILE。
    let candidates: &[&str] = if cfg!(windows) {
        &["HOME", "USERPROFILE"]
    } else {
        &["HOME"]
    };
    candidates
        .iter()
        .filter_map(std::env::var_os)
        .find(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// 把配置里的路径解析为可检查的本机路径：展开 `~` / `~/`；相对路径按仓库根解析，
/// 无仓库时无法确定基准返回 `None`（不检查）。`%(prefix)/` 等 Git 专有写法也不检查。
fn resolve_config_path(value: &str, repo_root: Option<&Path>) -> Option<PathBuf> {
    let value = value.trim();
    if value.is_empty() || value.starts_with("%(") {
        return None;
    }
    if value == "~" {
        return home_dir();
    }
    if let Some(rest) = value.strip_prefix("~/").or_else(|| value.strip_prefix("~\\")) {
        return home_dir().map(|home| home.join(rest));
    }
    if value.starts_with('~') {
        // `~user/…`：不解析其他用户的主目录。
        return None;
    }
    let path = PathBuf::from(value);
    if looks_absolute(value) {
        return Some(path);
    }
    repo_root.map(|root| root.join(path))
}

/// Path 类键（及看起来是路径的 `user.signingkey`）检查目标是否存在；不存在返回
/// `config_path_missing`，界面可让用户选择「仍然保存」（`allow_missing_path`）。
pub(crate) fn check_config_path(
    spec: &ConfigKeySpec,
    value: &str,
    repo_root: Option<&Path>,
) -> Result<(), AppError> {
    let check = match spec.kind {
        ConfigKind::Path => !value.trim().is_empty(),
        ConfigKind::MaybePath => signing_key_looks_like_path(value),
        _ => false,
    };
    if !check {
        return Ok(());
    }
    let Some(resolved) = resolve_config_path(value, repo_root) else {
        return Ok(());
    };
    if fs::metadata(&resolved).is_ok() {
        return Ok(());
    }
    Err(AppError::new(
        "config_path_missing",
        format!(
            "{} 指向的路径不存在：{}。可以确认后仍然保存。",
            spec.key,
            redact_error_text(value)
        ),
    ))
}

/// 读取白名单 Git 配置项。`path` 为 `None`（或空字符串）时读取本机 system 与 global 配置（不含任何仓库）。
pub async fn git_config_list(
    backend: &Backend,
    path: Option<&str>,
    generation: Option<u64>,
    request_id: u64,
) -> Result<GitConfigSnapshot, AppError> {
    match normalize_repo_path(path)? {
        Some(root) => read_repo_config(backend, &root, generation, request_id).await,
        None => read_global_config(backend).await,
    }
}

/// R8：只读「全部配置」视图（`config --list --show-scope --show-origin --null`），逐项脱敏。
/// `path` 为空时只读本机 system / global 配置（不含仓库 local）。
pub async fn git_config_list_all(
    backend: &Backend,
    path: Option<&str>,
    generation: Option<u64>,
    request_id: u64,
) -> Result<GitConfigListAll, AppError> {
    let git = require_git(backend).await?;
    match normalize_repo_path(path)? {
        Some(root) => {
            let (program, args) = git_config_list_all_command(&git.path, Some(&root));
            let scheduled = run_git(
                backend,
                &repo_key(&root),
                JobKind::Read,
                request_id,
                program,
                args,
                generation,
            )
            .await?;
            if scheduled.output.exit_code != 0 {
                return Err(git_failure(
                    "config_read_failed",
                    &scheduled.output,
                    "无法读取仓库的全部 Git 配置。",
                ));
            }
            Ok(GitConfigListAll {
                has_repo: true,
                generation: Some(scheduled.generation),
                entries: parse_config_list_all(&scheduled.output.stdout),
            })
        }
        None => {
            let (program, args) = git_config_list_all_command(&git.path, None);
            let output = run_global_git(backend, program, args).await?;
            if output.exit_code != 0 {
                return Err(git_failure(
                    "config_read_failed",
                    &output,
                    "无法读取本机的全部 Git 配置。",
                ));
            }
            // 无仓库时用一个不存在的 --git-dir 读取；若该路径被他人预先放了 Git 目录，其中的
            // local / worktree 条目不应混进「本机配置」视图。
            let entries = without_repository_scopes(parse_config_list_all(&output.stdout));
            Ok(GitConfigListAll {
                has_repo: false,
                generation: None,
                entries,
            })
        }
    }
}

/// 写入白名单 Git 配置项（参数数组调用 `git config`）。无仓库时禁止写入 `--local`。
/// Path 类值指向不存在的路径时返回 `config_path_missing`。
// IPC 与远端都走 `git_config_set_with_options`；此默认检查入口供 Rust 测试与内部调用。
#[allow(dead_code)]
pub async fn git_config_set(
    backend: &Backend,
    path: Option<&str>,
    scope: GitConfigScope,
    key: &str,
    value: &str,
    generation: Option<u64>,
    request_id: u64,
) -> Result<GitConfigSnapshot, AppError> {
    git_config_set_with_options(
        backend, path, scope, key, value, false, generation, request_id,
    )
    .await
}

/// 同 [`git_config_set`]；`allow_missing_path` 为 true 时跳过 Path 类存在性检查（「仍然保存」）。
#[allow(clippy::too_many_arguments)]
pub async fn git_config_set_with_options(
    backend: &Backend,
    path: Option<&str>,
    scope: GitConfigScope,
    key: &str,
    value: &str,
    allow_missing_path: bool,
    generation: Option<u64>,
    request_id: u64,
) -> Result<GitConfigSnapshot, AppError> {
    let spec = config_key_spec(key).ok_or_else(|| {
        AppError::new(
            "config_key_forbidden",
            "该 Git 配置项不在允许管理的白名单内，未读取或修改。",
        )
    })?;
    let allowed_key = spec.key;
    let normalized = validate_typed_value(spec, value)?;
    let value = normalized.as_str();
    let root = normalize_repo_path(path)?;
    if !allow_missing_path {
        // 全局配置里的相对路径由各仓库自行解析，无法在这里确定基准，只检查绝对路径与 `~`。
        let base = match scope {
            GitConfigScope::Local => root.as_deref(),
            GitConfigScope::Global => None,
        };
        check_config_path(spec, value, base)?;
    }
    match root {
        None => {
            if scope == GitConfigScope::Local {
                return Err(AppError::new(
                    "config_no_repository",
                    "未打开仓库，不能修改仓库级（--local）Git 配置。",
                ));
            }
            let _guard = backend.actions.enter(action_key("config", "__global__"))?;
            let git = require_git(backend).await?;
            let (program, args) =
                git_config_set_command(&git.path, None, true, allowed_key, value);
            let output = run_global_git(backend, program, args).await?;
            if output.exit_code != 0 {
                return Err(git_failure(
                    "config_write_failed",
                    &output,
                    "无法保存全局 Git 配置。",
                ));
            }
            read_global_config(backend).await
        }
        Some(root) => {
            let repo = repo_key(&root);
            let _guard = backend.actions.enter(action_key("config", &repo))?;
            let git = require_git(backend).await?;
            let next_generation = match scope {
                GitConfigScope::Local => {
                    let current =
                        generation.unwrap_or_else(|| backend.scheduler.current_generation(&repo));
                    let mut lock = backend
                        .scheduler
                        .lock_write(&repo, request_id, current)
                        .await?;
                    let (program, args) =
                        git_config_set_command(&git.path, Some(&root), false, allowed_key, value);
                    let output = lock
                        .run(CommandSpec {
                            program,
                            args,
                            stdin: None,
                            truncate_stdout: false,
                            output_limit: None,
                            writes: true,
                        })
                        .await?;
                    if output.exit_code != 0 {
                        return Err(git_failure(
                            "config_write_failed",
                            &output,
                            "无法保存当前仓库的 Git 配置。",
                        ));
                    }
                    lock.finish()
                }
                GitConfigScope::Global => {
                    let (program, args) =
                        git_config_set_command(&git.path, Some(&root), true, allowed_key, value);
                    let scheduled = run_git(
                        backend,
                        &repo,
                        JobKind::Write,
                        request_id,
                        program,
                        args,
                        generation,
                    )
                    .await?;
                    if scheduled.output.exit_code != 0 {
                        return Err(git_failure(
                            "config_write_failed",
                            &scheduled.output,
                            "无法保存全局 Git 配置。",
                        ));
                    }
                    scheduled.generation
                }
            };
            settle_read!(backend, &root, next_generation, |current| {
                read_repo_config(backend, &root, Some(current), internal_request_id()).await
            })
        }
    }
}

/// 在同一个配置动作守卫与写锁内依次写入多项 local 配置（身份档案应用）。
/// 每项单独校验与写入：失败项记入 `failed` 后继续，不回滚已写项；返回写后重读的快照。
pub(crate) async fn set_local_config_values(
    backend: &Backend,
    path: &str,
    values: &[(&str, String)],
    generation: u64,
    request_id: u64,
) -> Result<(Vec<String>, Vec<IdentityApplyFailure>, GitConfigSnapshot), AppError> {
    let root = repo_root(path)?;
    let repo = repo_key(&root);
    let _guard = backend.actions.enter(action_key("config", &repo))?;
    let git = require_git(backend).await?;
    let mut lock = backend
        .scheduler
        .lock_write(&repo, request_id, generation)
        .await?;
    // 先校验全部值（白名单、类型、路径），任何一项不通过就整体不写，避免只写入一部分后
    // 出现「新身份 + 旧签名密钥 + gpgsign=true」这类混合状态；只有 git 写入本身失败才允许部分成功。
    let mut prepared_values = Vec::with_capacity(values.len());
    let mut failed = Vec::new();
    for (key, value) in values {
        let prepared = config_key_spec(key)
            .ok_or_else(|| {
                AppError::new(
                    "config_key_forbidden",
                    "该 Git 配置项不在允许管理的白名单内，未修改。",
                )
            })
            .and_then(|spec| {
                let normalized = validate_typed_value(spec, value)?;
                check_config_path(spec, &normalized, Some(&root))?;
                Ok((spec.key, normalized))
            });
        match prepared {
            Ok(prepared) => prepared_values.push(prepared),
            Err(error) => failed.push(IdentityApplyFailure {
                key: key.to_string(),
                code: error.code,
                message: error.message,
            }),
        }
    }
    let mut written = Vec::new();
    if !failed.is_empty() {
        prepared_values.clear();
    }
    for (allowed_key, normalized) in prepared_values {
        let (program, args) =
            git_config_set_command(&git.path, Some(&root), false, allowed_key, &normalized);
        let result = lock
            .run(CommandSpec {
                program,
                args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            })
            .await
            .and_then(|output| {
                if output.exit_code == 0 {
                    Ok(())
                } else {
                    Err(git_failure(
                        "config_write_failed",
                        &output,
                        "无法保存当前仓库的 Git 配置。",
                    ))
                }
            });
        match result {
            Ok(()) => written.push(allowed_key.to_string()),
            Err(error) => failed.push(IdentityApplyFailure {
                key: allowed_key.to_string(),
                code: error.code,
                message: error.message,
            }),
        }
    }
    let next_generation = lock.finish();
    let snapshot = settle_read!(backend, &root, next_generation, |current| {
        read_repo_config(backend, &root, Some(current), internal_request_id()).await
    })?;
    Ok((written, failed, snapshot))
}

/// 清除指定作用域下的白名单 Git 配置项（`--unset-all`，已不存在时幂等成功）。
pub async fn git_config_unset(
    backend: &Backend,
    path: Option<&str>,
    scope: GitConfigScope,
    key: &str,
    generation: Option<u64>,
    request_id: u64,
) -> Result<GitConfigSnapshot, AppError> {
    let allowed_key = validate_config_key(key)?;
    let root = normalize_repo_path(path)?;
    match root {
        None => {
            if scope == GitConfigScope::Local {
                return Err(AppError::new(
                    "config_no_repository",
                    "未打开仓库，不能清除仓库级（--local）Git 配置。",
                ));
            }
            let _guard = backend.actions.enter(action_key("config", "__global__"))?;
            let git = require_git(backend).await?;
            let (program, args) = git_config_unset_command(&git.path, None, true, allowed_key);
            let output = run_global_git(backend, program, args).await?;
            // Git `--unset-all` 在键本就不存在时返回退出码 5，按幂等成功处理。
            if output.exit_code != 0 && output.exit_code != 5 {
                return Err(git_failure(
                    "config_write_failed",
                    &output,
                    "无法清除全局 Git 配置。",
                ));
            }
            read_global_config(backend).await
        }
        Some(root) => {
            let repo = repo_key(&root);
            let _guard = backend.actions.enter(action_key("config", &repo))?;
            let git = require_git(backend).await?;
            let next_generation = match scope {
                GitConfigScope::Local => {
                    let current =
                        generation.unwrap_or_else(|| backend.scheduler.current_generation(&repo));
                    let mut lock = backend
                        .scheduler
                        .lock_write(&repo, request_id, current)
                        .await?;
                    let (program, args) =
                        git_config_unset_command(&git.path, Some(&root), false, allowed_key);
                    let output = lock
                        .run(CommandSpec {
                            program,
                            args,
                            stdin: None,
                            truncate_stdout: false,
                            output_limit: None,
                            writes: true,
                        })
                        .await?;
                    if output.exit_code != 0 && output.exit_code != 5 {
                        return Err(git_failure(
                            "config_write_failed",
                            &output,
                            "无法清除当前仓库的 Git 配置。",
                        ));
                    }
                    lock.finish()
                }
                GitConfigScope::Global => {
                    let (program, args) =
                        git_config_unset_command(&git.path, Some(&root), true, allowed_key);
                    let scheduled = run_git(
                        backend,
                        &repo,
                        JobKind::Write,
                        request_id,
                        program,
                        args,
                        generation,
                    )
                    .await?;
                    if scheduled.output.exit_code != 0 && scheduled.output.exit_code != 5 {
                        return Err(git_failure(
                            "config_write_failed",
                            &scheduled.output,
                            "无法清除全局 Git 配置。",
                        ));
                    }
                    scheduled.generation
                }
            };
            settle_read!(backend, &root, next_generation, |current| {
                read_repo_config(backend, &root, Some(current), internal_request_id()).await
            })
        }
    }
}

/// R4：读取当前仓库生效的 `commit.template` 文件（上限 64 KiB）。
/// 未配置返回 `configured = false`；路径缺失、非普通文件、不可读或超限时返回 `warning` 且不阻塞提交。
pub async fn commit_template(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<CommitTemplateResult, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let (program, args) = commit_template_command(&git.path, &root);
    let scheduled = run_git(
        backend,
        &repo_key(&root),
        JobKind::Read,
        request_id,
        program,
        args,
        Some(generation),
    )
    .await?;
    if scheduled.output.exit_code == 1 && scheduled.output.stderr.is_empty() {
        return Ok(CommitTemplateResult {
            configured: false,
            path: None,
            content: None,
            warning: None,
        });
    }
    if scheduled.output.exit_code != 0 {
        let detail = redact_error_text(String::from_utf8_lossy(&scheduled.output.stderr).trim());
        let warning = if detail.is_empty() {
            "无法解析 commit.template 配置，仍可正常填写提交说明。".to_string()
        } else {
            format!("无法解析 commit.template 配置：{detail}")
        };
        return Ok(CommitTemplateResult {
            configured: true,
            path: None,
            content: None,
            warning: Some(warning),
        });
    }
    let raw_path = String::from_utf8_lossy(&scheduled.output.stdout)
        .trim()
        .to_string();
    if raw_path.is_empty() {
        return Ok(CommitTemplateResult {
            configured: false,
            path: None,
            content: None,
            warning: None,
        });
    }
    if let Some(warning) = check_template_path_syntax(&raw_path) {
        return Ok(CommitTemplateResult {
            configured: true,
            path: Some(raw_path),
            content: None,
            warning: Some(warning),
        });
    }
    let candidate = PathBuf::from(&raw_path);
    let is_relative = !candidate.is_absolute();
    let resolved = if is_relative {
        let Ok(relative) = safe_relative(&raw_path) else {
            return Ok(CommitTemplateResult {
                configured: true,
                path: Some(raw_path),
                content: None,
                warning: Some(
                    "commit.template 相对路径存在越界或非法字符，已跳过自动加载。".to_string(),
                ),
            });
        };
        root.join(relative)
    } else {
        candidate
    };
    let display_path = raw_path;
    let repo_root_owned = root;
    tokio::task::spawn_blocking(move || {
        read_template_file(&repo_root_owned, &resolved, is_relative, display_path)
    })
    .await
    .map_err(|_| AppError::new("template_read", "读取提交模板被中断。"))
}

fn check_template_path_syntax(raw_path: &str) -> Option<String> {
    if raw_path.contains('\0') || raw_path.contains('\n') || raw_path.contains('\r') {
        return Some("commit.template 路径包含非法控制字符，已跳过自动加载。".to_string());
    }
    if Path::new(raw_path)
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Some("commit.template 路径包含上级目录穿越（..），已跳过自动加载。".to_string());
    }
    None
}

fn read_template_file(
    repo_root: &Path,
    resolved: &Path,
    require_inside_repo: bool,
    display_path: String,
) -> CommitTemplateResult {
    // 先探测路径是否存在，区分缺失与越界。
    if let Err(error) = fs::symlink_metadata(resolved) {
        return match error.kind() {
            ErrorKind::NotFound => CommitTemplateResult {
                configured: true,
                path: Some(display_path),
                content: None,
                warning: Some(
                    "找不到 commit.template 指向的模板文件，仍可正常填写提交说明。".to_string(),
                ),
            },
            _ => CommitTemplateResult {
                configured: true,
                path: Some(display_path),
                content: None,
                warning: Some(format!(
                    "无法读取 commit.template 模板文件：{}",
                    redact_error_text(&error.to_string())
                )),
            },
        };
    }
    let target_path = if require_inside_repo {
        let canonical_target = match dunce::canonicalize(resolved) {
            Ok(path) => path,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return CommitTemplateResult {
                    configured: true,
                    path: Some(display_path),
                    content: None,
                    warning: Some(
                        "找不到 commit.template 指向的模板文件，仍可正常填写提交说明。".to_string(),
                    ),
                };
            }
            Err(error) => {
                return CommitTemplateResult {
                    configured: true,
                    path: Some(display_path),
                    content: None,
                    warning: Some(format!(
                        "无法解析 commit.template 模板路径：{}",
                        redact_error_text(&error.to_string())
                    )),
                };
            }
        };
        if !canonical_target.starts_with(repo_root) {
            return CommitTemplateResult {
                configured: true,
                path: Some(display_path),
                content: None,
                warning: Some(
                    "commit.template 指向仓库目录之外（越界），已跳过自动加载。".to_string(),
                ),
            };
        }
        canonical_target
    } else {
        resolved.to_path_buf()
    };
    let meta = match fs::metadata(&target_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return CommitTemplateResult {
                configured: true,
                path: Some(display_path),
                content: None,
                warning: Some(
                    "找不到 commit.template 指向的模板文件，仍可正常填写提交说明。".to_string(),
                ),
            };
        }
        Err(error) => {
            return CommitTemplateResult {
                configured: true,
                path: Some(display_path),
                content: None,
                warning: Some(format!(
                    "无法读取 commit.template 模板文件：{}",
                    redact_error_text(&error.to_string())
                )),
            };
        }
    };
    if !meta.is_file() {
        return CommitTemplateResult {
            configured: true,
            path: Some(display_path),
            content: None,
            warning: Some("commit.template 指向的路径不是普通文件，已跳过自动加载。".to_string()),
        };
    }
    if meta.len() > COMMIT_TEMPLATE_MAX_BYTES as u64 {
        return CommitTemplateResult {
            configured: true,
            path: Some(display_path),
            content: None,
            warning: Some("commit.template 超过 64 KiB 上限，已跳过自动加载。".to_string()),
        };
    }
    let mut file = match fs::File::open(&target_path) {
        Ok(file) => file,
        Err(error) => {
            return CommitTemplateResult {
                configured: true,
                path: Some(display_path),
                content: None,
                warning: Some(format!(
                    "无法打开 commit.template 模板文件：{}",
                    redact_error_text(&error.to_string())
                )),
            };
        }
    };
    let mut buf = Vec::new();
    if let Err(error) = file
        .by_ref()
        .take((COMMIT_TEMPLATE_MAX_BYTES as u64) + 1)
        .read_to_end(&mut buf)
    {
        return CommitTemplateResult {
            configured: true,
            path: Some(display_path),
            content: None,
            warning: Some(format!(
                "读取 commit.template 失败：{}",
                redact_error_text(&error.to_string())
            )),
        };
    }
    if buf.len() > COMMIT_TEMPLATE_MAX_BYTES {
        return CommitTemplateResult {
            configured: true,
            path: Some(display_path),
            content: None,
            warning: Some("commit.template 超过 64 KiB 上限，已跳过自动加载。".to_string()),
        };
    }
    if buf.contains(&0) {
        return CommitTemplateResult {
            configured: true,
            path: Some(display_path),
            content: None,
            warning: Some("commit.template 不是纯文本文件，已跳过自动加载。".to_string()),
        };
    }
    let Ok(text) = String::from_utf8(buf) else {
        return CommitTemplateResult {
            configured: true,
            path: Some(display_path),
            content: None,
            warning: Some("commit.template 不是有效的 UTF-8 文本文件，已跳过自动加载。".to_string()),
        };
    };
    let cleaned = text
        .strip_prefix('\u{feff}')
        .unwrap_or(&text)
        .replace("\r\n", "\n");
    CommitTemplateResult {
        configured: true,
        path: Some(display_path),
        content: Some(cleaned),
        warning: None,
    }
}

async fn read_repo_config(
    backend: &Backend,
    root: &Path,
    generation: Option<u64>,
    request_id: u64,
) -> Result<GitConfigSnapshot, AppError> {
    let git = require_git(backend).await?;
    let (program, args) = git_config_list_command(&git.path, Some(root), &config_whitelist_regex());
    let scheduled = run_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        request_id,
        program,
        args,
        generation,
    )
    .await?;
    if scheduled.output.exit_code != 0 && scheduled.output.exit_code != 1 {
        return Err(git_failure(
            "config_read_failed",
            &scheduled.output,
            "无法读取仓库 Git 配置。",
        ));
    }
    let entries = parse_scoped_config_entries(&scheduled.output.stdout, true);
    Ok(GitConfigSnapshot {
        has_repo: true,
        generation: Some(scheduled.generation),
        entries,
    })
}

async fn read_global_config(backend: &Backend) -> Result<GitConfigSnapshot, AppError> {
    let git = require_git(backend).await?;
    let (program, args) = git_config_list_command(&git.path, None, &config_whitelist_regex());
    let output = run_global_git(backend, program, args).await?;
    if output.exit_code != 0 && output.exit_code != 1 {
        return Err(git_failure(
            "config_read_failed",
            &output,
            "无法读取全局 Git 配置。",
        ));
    }
    let entries = parse_scoped_config_entries(&output.stdout, false);
    Ok(GitConfigSnapshot {
        has_repo: false,
        generation: None,
        entries,
    })
}

async fn run_global_git(
    backend: &Backend,
    program: PathBuf,
    args: Vec<std::ffi::OsString>,
) -> Result<ProcessOutput, AppError> {
    let request = backend
        .runner
        .base_request(program, args, backend.shutdown.clone());
    run_process(request).await.map_err(|error| match error {
        RunnerError::Timeout => AppError::new("timeout", "操作超时并已停止。"),
        RunnerError::OutputLimit => {
            AppError::new("output_limit", "命令输出超过上限，已停止读取。")
        }
        RunnerError::Cancelled => AppError::new("cancelled", "操作已取消。"),
        RunnerError::Spawn(message) => AppError::new(
            "git_spawn",
            format!("无法启动 Git：{}", redact_error_text(&message)),
        ),
        RunnerError::Io(message) => AppError::new(
            "git_io",
            format!("读取 Git 输出失败：{}", redact_error_text(&message)),
        ),
    })
}

/// 把 `--show-origin` 的来源字段转成显示用路径：`file:<path>` 去掉前缀，其余（`command line:` 等）原样。
fn origin_path(origin: &str) -> String {
    origin.strip_prefix("file:").unwrap_or(origin).to_string()
}

/// 按 `--show-scope --show-origin --null` 的三段记录（`<scope>\0<origin>\0<key>\n<value>\0`）切分。
/// 无 `\n` 时为隐式布尔 true。
fn split_config_records(bytes: &[u8]) -> Vec<(String, String, String, String)> {
    let mut records = Vec::new();
    let mut fields = bytes.split(|byte| *byte == 0);
    while let (Some(scope_bytes), Some(origin_bytes), Some(entry_bytes)) =
        (fields.next(), fields.next(), fields.next())
    {
        if scope_bytes.is_empty() && origin_bytes.is_empty() && entry_bytes.is_empty() {
            continue;
        }
        let scope = String::from_utf8_lossy(scope_bytes)
            .trim()
            .to_ascii_lowercase();
        let origin = String::from_utf8_lossy(origin_bytes).to_string();
        let entry_text = String::from_utf8_lossy(entry_bytes);
        let (key, value) = match entry_text.split_once('\n') {
            Some((k, v)) => (k.trim().to_string(), v.to_string()),
            None => (entry_text.trim().to_string(), "true".to_string()),
        };
        records.push((scope, origin, key, value));
    }
    records
}

/// 解析白名单读取（`git config --show-scope --show-origin --null --get-regexp <whitelist>`）的输出。
/// 后出现的值覆盖先出现的（Git 按 system → global → local → worktree 顺序输出），据此得到生效值。
pub(crate) fn parse_scoped_config_entries(
    bytes: &[u8],
    include_local: bool,
) -> Vec<GitConfigEntry> {
    let mut map: HashMap<&'static str, GitConfigEntry> = CONFIG_KEYS
        .iter()
        .map(|spec| {
            (
                spec.key,
                GitConfigEntry {
                    key: spec.key.to_string(),
                    local_value: None,
                    global_value: None,
                    effective_value: None,
                    source: GitConfigSource::Unset,
                    system_value: None,
                    origins: GitConfigOrigins::default(),
                    spec: Some(spec.to_model()),
                },
            )
        })
        .collect();

    for (scope, origin, raw_key, raw_value) in split_config_records(bytes) {
        let Some(spec) = config_key_spec(&raw_key) else {
            continue;
        };
        let Some(slot) = map.get_mut(spec.key) else {
            continue;
        };
        let origin = Some(origin_path(&origin)).filter(|origin| !origin.is_empty());
        match scope.as_str() {
            "system" => {
                slot.system_value = Some(raw_value.clone());
                slot.origins.system = origin;
                slot.effective_value = Some(raw_value);
                slot.source = GitConfigSource::System;
            }
            "global" => {
                slot.global_value = Some(raw_value.clone());
                slot.origins.global = origin;
                slot.effective_value = Some(raw_value);
                slot.source = GitConfigSource::Global;
            }
            "local" | "worktree" if include_local => {
                slot.local_value = Some(raw_value.clone());
                slot.origins.local = origin;
                slot.effective_value = Some(raw_value);
                slot.source = GitConfigSource::Local;
            }
            _ => {}
        }
    }

    CONFIG_KEYS
        .iter()
        .map(|spec| map.remove(spec.key).expect("all whitelisted keys inserted"))
        .collect()
}

/// 敏感键：值整体替换为 `••••`。键名大小写不敏感（Git 输出的段名与变量名已是小写，子段保留原样）。
pub(crate) fn is_sensitive_config_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    let last = lower.rsplit('.').next().unwrap_or(&lower);
    lower.starts_with("credential.")
        || last == "extraheader"
        || (lower.starts_with("http.") && last == "cookiefile")
        || last == "pat"
        || last.ends_with("pass")
        || ["token", "password", "passwd", "secret"]
            .iter()
            .any(|needle| lower.contains(needle))
}

/// 解析全量读取（`git config --list --show-scope --show-origin --null`）并逐项脱敏。
/// 应用自身注入的 `command` 作用域（如 `-c core.quotePath=false`）不是用户配置，不列出。
/// 无仓库读取时只保留 system / global 等本机作用域，丢弃 local / worktree。
fn without_repository_scopes(entries: Vec<GitConfigListEntry>) -> Vec<GitConfigListEntry> {
    entries
        .into_iter()
        .filter(|entry| entry.scope != "local" && entry.scope != "worktree")
        .collect()
}

pub(crate) fn parse_config_list_all(bytes: &[u8]) -> Vec<GitConfigListEntry> {
    split_config_records(bytes)
        .into_iter()
        .filter(|(scope, _, key, _)| scope != "command" && !key.is_empty())
        .map(|(scope, origin, key, value)| {
            let editable = config_key_spec(&key).is_some();
            let (value, value_redacted) = if is_sensitive_config_key(&key) {
                (REDACTED_CONFIG_VALUE.to_string(), true)
            } else {
                let cleaned = redact_config_text(&value);
                let changed = cleaned != value;
                (cleaned, changed)
            };
            // 键名子段（如 `url.https://<token>@host/.insteadof`）同样可能携带凭据。
            let cleaned_key = redact_config_text(&key);
            let redacted = value_redacted || cleaned_key != key;
            GitConfigListEntry {
                key: cleaned_key,
                value,
                scope,
                origin: redact(&origin_path(&origin)),
                redacted,
                editable,
            }
        })
        .collect()
}

fn normalize_repo_path(path: Option<&str>) -> Result<Option<PathBuf>, AppError> {
    match path.map(str::trim).filter(|value| !value.is_empty()) {
        Some(raw) => Ok(Some(repo_root(raw)?)),
        None => Ok(None),
    }
}

fn repo_root(path: &str) -> Result<PathBuf, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    if !root.join(".git").exists() {
        return Err(AppError::new(
            "not_repository",
            "该目录不是 Git 仓库，未执行此操作。",
        ));
    }
    Ok(root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::Arc;

    use crate::git::ops::open_repository;
    use crate::git::runner::RealRunner;
    use crate::shutdown::Shutdown;
    use crate::state::AppStore;

    fn isolated_backend(home: &Path, global_config: &Path) -> Backend {
        let store = AppStore::open(home.join("state.json"));
        let runner = RealRunner {
            extra_env: vec![
                (OsString::from("GIT_CONFIG_GLOBAL"), global_config.as_os_str().to_os_string()),
                (OsString::from("GIT_CONFIG_NOSYSTEM"), OsString::from("1")),
            ],
            ..RealRunner::default()
        };
        Backend::new(store, runner, Arc::new(Shutdown::new()))
    }

    fn init_test_repo(fixture: &crate::test_support::GitFixture, name: &str) -> PathBuf {
        let repo = fixture.repo(name);
        let status = std::process::Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["init", "-b", "main"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .status()
            .unwrap();
        assert!(status.success(), "git init failed");
        repo
    }

    #[test]
    fn whitelist_rejects_credential_and_arbitrary_keys() {
        for spec in CONFIG_KEYS {
            assert_eq!(validate_config_key(spec.key).unwrap(), spec.key);
        }
        assert_eq!(CONFIG_KEYS.len(), 20, "8 个原有键 + 12 个新增键");
        assert_eq!(validate_config_key("push.autosetupremote").unwrap(), "push.autoSetupRemote");
        assert_eq!(validate_config_key("USER.EMAIL").unwrap(), "user.email");
        for forbidden in [
            "credential.helper",
            "credential.https://example.com.username",
            "core.sshCommand",
            "http.extraHeader",
            "remote.origin.url",
            "alias.co",
            "--global",
            "",
        ] {
            let err = validate_config_key(forbidden).unwrap_err();
            assert_eq!(err.code, "config_key_forbidden", "key={forbidden}");
        }
    }

    #[tokio::test]
    async fn manages_global_and_local_whitelisted_config_with_effective_sources() {
        let fixture = crate::test_support::git_fixture("git-config-manage");
        let repo = init_test_repo(&fixture, "app");
        let global_cfg = fixture.path().join("global.gitconfig");
        let backend = isolated_backend(fixture.path(), &global_cfg);

        // 1. 无仓库模式下拒绝 --local 写入，仅允许 --global 读写
        let local_denied = git_config_set(
            &backend,
            None,
            GitConfigScope::Local,
            "user.name",
            "Ada",
            None,
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(local_denied.code, "config_no_repository");

        let forbidden = git_config_set(
            &backend,
            None,
            GitConfigScope::Global,
            "credential.helper",
            "store",
            None,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(forbidden.code, "config_key_forbidden");

        let global_after = git_config_set(
            &backend,
            None,
            GitConfigScope::Global,
            "user.email",
            "global@example.com",
            None,
            3,
        )
        .await
        .unwrap();
        assert!(!global_after.has_repo);
        assert_eq!(global_after.generation, None);
        let email = global_after
            .entries
            .iter()
            .find(|e| e.key == "user.email")
            .unwrap();
        assert_eq!(email.global_value.as_deref(), Some("global@example.com"));
        assert_eq!(email.effective_value.as_deref(), Some("global@example.com"));
        assert_eq!(email.source, GitConfigSource::Global);
        assert_eq!(email.local_value, None);

        // 2. 打开仓库后：init_repo 已在本地写了 user.email，先清除再验证继承全局、覆盖本地、清除回退
        let opened = open_repository(&backend, &repo_key(&repo), 10).await.unwrap();
        let cleared = git_config_unset(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "user.email",
            Some(opened.generation),
            11,
        )
        .await
        .unwrap();
        assert!(cleared.has_repo);
        let email = cleared
            .entries
            .iter()
            .find(|e| e.key == "user.email")
            .unwrap();
        assert_eq!(email.local_value, None);
        assert_eq!(email.global_value.as_deref(), Some("global@example.com"));
        assert_eq!(email.effective_value.as_deref(), Some("global@example.com"));
        assert_eq!(email.source, GitConfigSource::Global);

        // 本地覆盖全局
        let overridden = git_config_set(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "user.email",
            "local@example.com",
            cleared.generation,
            12,
        )
        .await
        .unwrap();
        let email = overridden
            .entries
            .iter()
            .find(|e| e.key == "user.email")
            .unwrap();
        assert_eq!(email.local_value.as_deref(), Some("local@example.com"));
        assert_eq!(email.global_value.as_deref(), Some("global@example.com"));
        assert_eq!(email.effective_value.as_deref(), Some("local@example.com"));
        assert_eq!(email.source, GitConfigSource::Local);

        // 清除本地覆盖回退全局（再次清除仍幂等）
        let reverted = git_config_unset(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "user.email",
            overridden.generation,
            13,
        )
        .await
        .unwrap();
        let email = reverted
            .entries
            .iter()
            .find(|e| e.key == "user.email")
            .unwrap();
        assert_eq!(email.local_value, None);
        assert_eq!(email.effective_value.as_deref(), Some("global@example.com"));
        assert_eq!(email.source, GitConfigSource::Global);

        let idempotent = git_config_unset(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "user.email",
            reverted.generation,
            14,
        )
        .await
        .unwrap();
        assert_eq!(idempotent.entries.len(), CONFIG_KEYS.len());

        // 已有重复配置行时，--replace-all 仍可顺利覆写为单值
        for dup in ["dup1@example.com", "dup2@example.com"] {
            let status = std::process::Command::new(crate::test_support::system_git())
                .current_dir(&repo)
                .args(["config", "--local", "--add", "user.email", dup])
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", &global_cfg)
                .status()
                .unwrap();
            assert!(status.success());
        }
        let replaced = git_config_set(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "user.email",
            "single@example.com",
            idempotent.generation,
            15,
        )
        .await
        .unwrap();
        let email = replaced
            .entries
            .iter()
            .find(|e| e.key == "user.email")
            .unwrap();
        assert_eq!(email.local_value.as_deref(), Some("single@example.com"));
        assert_eq!(email.effective_value.as_deref(), Some("single@example.com"));
        assert_eq!(email.source, GitConfigSource::Local);
    }

    #[tokio::test]
    async fn reads_commit_template_with_missing_and_size_limit_guards() {
        let fixture = crate::test_support::git_fixture("commit-template");
        let repo = init_test_repo(&fixture, "app");
        let global_cfg = fixture.path().join("global.gitconfig");
        let backend = isolated_backend(fixture.path(), &global_cfg);
        let opened = open_repository(&backend, &repo_key(&repo), 1).await.unwrap();

        // 未配置
        let unset = commit_template(&backend, &repo_key(&repo), opened.generation, 2)
            .await
            .unwrap();
        assert!(!unset.configured);
        assert_eq!(unset.content, None);
        assert_eq!(unset.warning, None);

        // 相对路径有效模板（带 BOM 与 CRLF）
        fs::write(
            repo.join(".gitmessage"),
            "\u{feff}feat: \r\n\r\n# 说明行\r\n",
        )
        .unwrap();
        let cfg = git_config_set(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "commit.template",
            ".gitmessage",
            Some(opened.generation),
            3,
        )
        .await
        .unwrap();
        let loaded = commit_template(&backend, &repo_key(&repo), cfg.generation.unwrap(), 4)
            .await
            .unwrap();
        assert!(loaded.configured);
        assert_eq!(loaded.content.as_deref(), Some("feat: \n\n# 说明行\n"));
        assert_eq!(loaded.warning, None);

        // 超过 64 KiB 上限 -> 返回 warning 而不阻塞
        fs::write(
            repo.join(".gitmessage"),
            "a".repeat(COMMIT_TEMPLATE_MAX_BYTES + 1),
        )
        .unwrap();
        let oversized = commit_template(&backend, &repo_key(&repo), cfg.generation.unwrap(), 5)
            .await
            .unwrap();
        assert!(oversized.configured);
        assert_eq!(oversized.content, None);
        assert!(oversized.warning.as_deref().unwrap_or("").contains("64 KiB"));

        // 缺失文件 -> 返回 warning 而不报错阻塞
        fs::remove_file(repo.join(".gitmessage")).unwrap();
        let missing = commit_template(&backend, &repo_key(&repo), cfg.generation.unwrap(), 6)
            .await
            .unwrap();
        assert!(missing.configured);
        assert_eq!(missing.content, None);
        assert!(missing.warning.is_some());

        // 相对路径含 `..` 越界 -> 拦截并返回 warning，不泄露仓外文件内容
        let outside = repo.parent().unwrap().join("outside-secret-template.txt");
        fs::write(&outside, "OUTSIDE_CONTENT_SHOULD_NOT_LOAD\n").unwrap();
        let cfg_rel_escape = git_config_set(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "commit.template",
            "../outside-secret-template.txt",
            cfg.generation,
            7,
        )
        .await
        .unwrap();
        let rel_escaped = commit_template(
            &backend,
            &repo_key(&repo),
            cfg_rel_escape.generation.unwrap(),
            8,
        )
        .await
        .unwrap();
        assert!(rel_escaped.configured);
        assert_eq!(rel_escaped.content, None);
        assert!(rel_escaped.warning.as_deref().unwrap_or("").contains(".."));

        // 绝对路径含未规范 `..` 穿越 -> 同样拦截
        let unnormalized_abs = format!(
            "{}/sub/../outside-secret-template.txt",
            repo.parent().unwrap().to_string_lossy().replace('\\', "/")
        );
        // `sub/` 并不存在：在 Unix 上路径检查会拒绝，这里显式「仍然保存」。
        let cfg_abs_escape = git_config_set_with_options(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "commit.template",
            &unnormalized_abs,
            true,
            cfg_rel_escape.generation,
            9,
        )
        .await
        .unwrap();
        let abs_escaped = commit_template(
            &backend,
            &repo_key(&repo),
            cfg_abs_escape.generation.unwrap(),
            10,
        )
        .await
        .unwrap();
        assert!(abs_escaped.configured);
        assert_eq!(abs_escaped.content, None);
        assert!(abs_escaped.warning.as_deref().unwrap_or("").contains(".."));

        // 仓内符号链接指向仓外 -> canonicalize 归属校验拦截越界
        let link_path = repo.join(".gitmessage-link");
        #[cfg(unix)]
        let symlink_res = std::os::unix::fs::symlink(&outside, &link_path);
        #[cfg(windows)]
        let symlink_res = std::os::windows::fs::symlink_file(&outside, &link_path);
        if symlink_res.is_ok() {
            let cfg_sym = git_config_set(
                &backend,
                Some(&repo_key(&repo)),
                GitConfigScope::Local,
                "commit.template",
                ".gitmessage-link",
                cfg_abs_escape.generation,
                11,
            )
            .await
            .unwrap();
            let sym_escaped = commit_template(
                &backend,
                &repo_key(&repo),
                cfg_sym.generation.unwrap(),
                12,
            )
            .await
            .unwrap();
            assert!(sym_escaped.configured);
            assert_eq!(sym_escaped.content, None);
            assert!(sym_escaped.warning.as_deref().unwrap_or("").contains("越界"));
        } else {
            // 非管理员 Windows 未启用符号链接权限时，直接验证 read_template_file 的仓外归属拦截
            let canonical_repo = canonical_existing(&repo).unwrap();
            let direct = read_template_file(
                &canonical_repo,
                &outside,
                true,
                ".gitmessage-link".to_string(),
            );
            assert!(direct.configured);
            assert_eq!(direct.content, None);
            assert!(direct.warning.as_deref().unwrap_or("").contains("越界"));
        }
    }

    fn spec(key: &str) -> &'static ConfigKeySpec {
        config_key_spec(key).unwrap()
    }

    #[test]
    fn config_metadata_validates_kinds_and_explicit_empty_values() {
        // Bool：接受 Git 布尔写法并规范为小写；拒绝其他值
        assert_eq!(validate_typed_value(spec("push.followTags"), "Yes").unwrap(), "yes");
        assert_eq!(validate_typed_value(spec("fetch.prune"), "TRUE").unwrap(), "true");
        assert_eq!(
            validate_typed_value(spec("fetch.prune"), "maybe").unwrap_err().code,
            "config_value_invalid"
        );
        // Enum：限定取值；maybe-bool 枚举也接受布尔写法
        assert_eq!(validate_typed_value(spec("merge.ff"), "only").unwrap(), "only");
        assert_eq!(validate_typed_value(spec("pull.rebase"), "Merges").unwrap(), "merges");
        assert_eq!(validate_typed_value(spec("pull.rebase"), "no").unwrap(), "no");
        assert_eq!(
            validate_typed_value(spec("merge.ff"), "fast").unwrap_err().code,
            "config_value_invalid"
        );
        assert_eq!(
            validate_typed_value(spec("gpg.format"), "true").unwrap_err().code,
            "config_value_invalid"
        );
        // Email
        assert_eq!(
            validate_typed_value(spec("user.email"), "ada@example.com").unwrap(),
            "ada@example.com"
        );
        for bad in ["ada", "ada@", "@example.com", "a b@example.com", "ada@@x", " ada@x.com", "<a@x.com>"] {
            assert_eq!(
                validate_typed_value(spec("user.email"), bad).unwrap_err().code,
                "config_value_invalid",
                "{bad}"
            );
        }
        // 显式空值：大多数键允许；gpg.format / gpg.program / init.defaultBranch 空值会让 Git 失败，拒绝
        for key in ["user.email", "user.signingkey", "commit.template", "commit.gpgsign", "pull.rebase", "core.editor"] {
            assert_eq!(validate_typed_value(spec(key), "").unwrap(), "", "{key}");
        }
        for key in ["gpg.format", "gpg.program", "init.defaultBranch"] {
            assert_eq!(
                validate_typed_value(spec(key), "").unwrap_err().code,
                "config_value_invalid",
                "{key}"
            );
        }
        // 凭据与控制字符仍然拒绝
        assert_eq!(
            validate_typed_value(spec("core.editor"), "code --token=supersecretvalue").unwrap_err().code,
            "config_secret"
        );
        assert_eq!(
            validate_typed_value(spec("user.name"), "a\nb").unwrap_err().code,
            "config_value_invalid"
        );
        // 元数据导出
        let exported = spec("merge.ff").to_model();
        assert_eq!(exported.kind, GitConfigValueKind::Enum);
        assert_eq!(exported.options, ["true", "false", "only"]);
        assert_eq!(spec("core.hooksPath").to_model().kind, GitConfigValueKind::Path);
        assert_eq!(spec("user.signingkey").to_model().kind, GitConfigValueKind::Text);
        let regex = regex::Regex::new(&config_whitelist_regex()).unwrap();
        assert!(regex.is_match("push.autosetupremote"));
        assert!(regex.is_match("gpg.ssh.allowedsignersfile"));
        assert!(!regex.is_match("credential.helper"));
        assert!(!regex.is_match("user.namex"));
        assert!(!regex.is_match("gpgXformat"));
    }

    #[test]
    fn signing_key_path_detection_and_path_existence_check() {
        for path_like in ["~/.ssh/id_ed25519.pub", "/home/a/key.pub", "C:\\keys\\a.pub", "C:/keys/a.pub", "./key.pub", "keys/a.pub"] {
            assert!(signing_key_looks_like_path(path_like), "{path_like}");
        }
        for key_like in ["ABCDEF0123456789", "ada@example.com", "key::ssh-ed25519 AAAA/x+y", "ssh-ed25519 AAAAC3Nz/abc+def"] {
            assert!(!signing_key_looks_like_path(key_like), "{key_like}");
        }

        let fixture = crate::test_support::git_fixture("config-path-check");
        let root = fixture.path();
        fs::write(root.join("signers"), "").unwrap();
        let missing_abs = root.join("nope").join("signers");
        let missing_abs = missing_abs.to_string_lossy();
        assert!(check_config_path(spec("gpg.ssh.allowedSignersFile"), "signers", Some(root)).is_ok());
        assert_eq!(
            check_config_path(spec("gpg.ssh.allowedSignersFile"), &missing_abs, None)
                .unwrap_err()
                .code,
            "config_path_missing"
        );
        assert_eq!(
            check_config_path(spec("core.hooksPath"), "missing-hooks", Some(root))
                .unwrap_err()
                .code,
            "config_path_missing"
        );
        // 无仓库基准的相对路径无法确定，不检查；空值与非路径键不检查
        assert!(check_config_path(spec("core.hooksPath"), "missing-hooks", None).is_ok());
        assert!(check_config_path(spec("commit.template"), "", Some(root)).is_ok());
        assert!(check_config_path(spec("user.signingkey"), "ABCDEF0123456789", Some(root)).is_ok());
        assert!(check_config_path(spec("core.editor"), &missing_abs, None).is_ok());
        assert_eq!(
            check_config_path(spec("user.signingkey"), &missing_abs, None)
                .unwrap_err()
                .code,
            "config_path_missing"
        );
    }

    #[test]
    fn parses_scoped_entries_with_system_values_and_origins() {
        let raw = b"system\0file:/etc/gitconfig\0core.autocrlf\ninput\0\
global\0file:/home/a/.gitconfig\0user.email\nglobal@example.com\0\
global\0file:/home/a/.gitconfig\0push.autosetupremote\0\
local\0file:.git/config\0user.email\nlocal@example.com\0\
local\0file:.git/config\0credential.helper\nstore\0";
        let entries = parse_scoped_config_entries(raw, true);
        assert_eq!(entries.len(), CONFIG_KEYS.len());
        let find = |key: &str| entries.iter().find(|entry| entry.key == key).unwrap();
        let autocrlf = find("core.autocrlf");
        assert_eq!(autocrlf.system_value.as_deref(), Some("input"));
        assert_eq!(autocrlf.effective_value.as_deref(), Some("input"));
        assert_eq!(autocrlf.source, GitConfigSource::System);
        assert_eq!(autocrlf.origins.system.as_deref(), Some("/etc/gitconfig"));
        let email = find("user.email");
        assert_eq!(email.source, GitConfigSource::Local);
        assert_eq!(email.global_value.as_deref(), Some("global@example.com"));
        assert_eq!(email.origins.global.as_deref(), Some("/home/a/.gitconfig"));
        assert_eq!(email.origins.local.as_deref(), Some(".git/config"));
        assert_eq!(email.spec.as_ref().unwrap().group, "identity");
        // 隐式布尔 true，按规范键名归并
        let auto = find("push.autoSetupRemote");
        assert_eq!(auto.global_value.as_deref(), Some("true"));
        assert!(!entries.iter().any(|entry| entry.key.starts_with("credential")));

        // 无仓库时忽略 local
        let global_only = parse_scoped_config_entries(raw, false);
        let email = global_only.iter().find(|entry| entry.key == "user.email").unwrap();
        assert_eq!(email.source, GitConfigSource::Global);
        assert_eq!(email.local_value, None);
    }

    #[test]
    fn list_all_redacts_sensitive_keys_and_secret_values() {
        let raw = "system\0file:/etc/gitconfig\0credential.helper\nmanager\0\
global\0file:/home/a/.gitconfig\0credential.https://example.com.username\nada\0\
global\0file:/home/a/.gitconfig\0http.https://example.com/.extraheader\nAuthorization: Basic YWxpY2U6czNjcmV0\0\
global\0file:/home/a/.gitconfig\0http.cookiefile\n/home/a/cookies\0\
global\0file:/home/a/.gitconfig\0github.token\nabc123\0\
global\0file:/home/a/.gitconfig\0sendemail.smtppass\0\
global\0file:/home/a/.gitconfig\0custom.mysecretvalue\nhidden\0\
global\0file:/home/a/.gitconfig\0azure.pat\nhidden\0\
global\0file:/home/a/.gitconfig\0smtp.password\nhidden\0\
local\0file:.git/config\0remote.origin.url\nhttps://ada:ghp_abcdefghijklmnopqrstuvwxyz1234@github.com/a/b.git\0\
local\0file:.git/config\0remote.mirror.url\nhttps://0123456789abcdef0123456789abcdef01234567@github.com/a/b.git\0\
local\0file:.git/config\0remote.ssh.url\nssh://git@github.com/a/b.git\0\
global\0file:/home/a/.gitconfig\0url.https://0123456789abcdef0123456789abcdef01234567@host/.insteadof\nhttps://host/\0\
local\0file:.git/config\0user.email\nada@example.com\0\
local\0file:.git/config\0core.editor\ncode --wait\0\
command\0command line:\0core.quotepath\nfalse\0";
        let entries = parse_config_list_all(raw.as_bytes());
        assert!(!entries.iter().any(|entry| entry.scope == "command"));
        // 无仓库读取时丢弃 local / worktree 条目，只留本机作用域。
        let machine = without_repository_scopes(entries.clone());
        assert!(machine.iter().all(|entry| entry.scope != "local" && entry.scope != "worktree"));
        assert!(machine.iter().any(|entry| entry.scope == "global"));
        let find = |key: &str| entries.iter().find(|entry| entry.key == key).unwrap();
        for key in [
            "credential.helper",
            "credential.https://example.com.username",
            "http.https://example.com/.extraheader",
            "http.cookiefile",
            "github.token",
            "custom.mysecretvalue",
            "azure.pat",
            "smtp.password",
            "sendemail.smtppass",
        ] {
            let entry = find(key);
            assert_eq!(entry.value, REDACTED_CONFIG_VALUE, "{key}");
            assert!(entry.redacted, "{key}");
            assert!(!entry.editable, "{key}");
        }
        let url = find("remote.origin.url");
        assert!(url.redacted);
        assert!(!url.value.contains("ghp_"), "{}", url.value);
        assert!(url.value.contains("github.com/a/b.git"));
        // 仅用户名位置的裸 token（40-hex 经典 PAT、Azure PAT 等）同样遮蔽
        let mirror = find("remote.mirror.url");
        assert!(mirror.redacted);
        assert_eq!(mirror.value, "https://[redacted]@github.com/a/b.git");
        let ssh = find("remote.ssh.url");
        assert!(!ssh.redacted);
        assert_eq!(ssh.value, "ssh://git@github.com/a/b.git");
        // 键名子段中的 token 也被遮蔽
        assert!(!entries.iter().any(|entry| entry.key.contains("0123456789abcdef")));
        let insteadof = find("url.https://[redacted]@host/.insteadof");
        assert!(insteadof.redacted);
        assert_eq!(insteadof.value, "https://host/");
        let email = find("user.email");
        assert_eq!(email.value, "ada@example.com");
        assert!(!email.redacted);
        assert!(email.editable);
        assert_eq!(email.scope, "local");
        assert_eq!(email.origin, ".git/config");
        assert_eq!(find("credential.helper").origin, "/etc/gitconfig");
        let serialized = serde_json::to_string(&entries).unwrap();
        for leaked in ["YWxpY2U6czNjcmV0", "abc123", "hidden", "manager", "ghp_abcdefghijklmnopqrstuvwxyz1234", "/home/a/cookies"] {
            assert!(!serialized.contains(leaked), "leaked {leaked}");
        }
    }

    fn git_with_env(repo: &Path, global: &Path, system: Option<&Path>, args: &[&str]) {
        let mut command = std::process::Command::new(crate::test_support::system_git());
        command.current_dir(repo).args(args).env("GIT_CONFIG_GLOBAL", global);
        match system {
            Some(system) => command.env("GIT_CONFIG_SYSTEM", system).env_remove("GIT_CONFIG_NOSYSTEM"),
            None => command.env("GIT_CONFIG_NOSYSTEM", "1"),
        };
        assert!(command.status().unwrap().success(), "git {args:?}");
    }

    #[tokio::test]
    async fn reads_system_values_without_repository_and_lists_all_config() {
        let fixture = crate::test_support::git_fixture("git-config-system");
        let repo = init_test_repo(&fixture, "app");
        let global_cfg = fixture.path().join("global.gitconfig");
        let system_cfg = fixture.path().join("system.gitconfig");
        fs::write(&global_cfg, "").unwrap();
        fs::write(&system_cfg, "").unwrap();
        git_with_env(&repo, &global_cfg, Some(&system_cfg), &["config", "--system", "core.autocrlf", "input"]);
        git_with_env(&repo, &global_cfg, Some(&system_cfg), &["config", "--system", "credential.helper", "manager"]);
        git_with_env(&repo, &global_cfg, None, &["config", "--global", "user.email", "global@example.com"]);
        git_with_env(&repo, &global_cfg, None, &["config", "--global", "github.token", "ghp_abcdefghijklmnopqrstuvwxyz1234"]);
        git_with_env(&repo, &global_cfg, None, &["config", "--local", "remote.origin.url", "https://ada:s3cretpass@example.com/a.git"]);

        let store = AppStore::open(fixture.path().join("state.json"));
        let runner = RealRunner {
            extra_env: vec![
                (OsString::from("GIT_CONFIG_GLOBAL"), global_cfg.as_os_str().to_os_string()),
                (OsString::from("GIT_CONFIG_SYSTEM"), system_cfg.as_os_str().to_os_string()),
            ],
            ..RealRunner::default()
        };
        let backend = Backend::new(store, runner, Arc::new(Shutdown::new()));

        // 无仓库：包含 system 值与来源，不含任何仓库 local
        let snapshot = git_config_list(&backend, None, None, 1).await.unwrap();
        assert!(!snapshot.has_repo);
        let autocrlf = snapshot.entries.iter().find(|e| e.key == "core.autocrlf").unwrap();
        assert_eq!(autocrlf.system_value.as_deref(), Some("input"));
        assert_eq!(autocrlf.source, GitConfigSource::System);
        let origin = autocrlf.origins.system.as_deref().unwrap();
        assert!(origin.ends_with("system.gitconfig"), "{origin}");
        let email = snapshot.entries.iter().find(|e| e.key == "user.email").unwrap();
        assert_eq!(email.source, GitConfigSource::Global);
        assert!(email.origins.global.as_deref().unwrap().ends_with("global.gitconfig"));

        let all_global = git_config_list_all(&backend, None, None, 2).await.unwrap();
        assert!(!all_global.has_repo);
        assert!(!all_global.entries.iter().any(|e| e.scope == "local"));
        let helper = all_global.entries.iter().find(|e| e.key == "credential.helper").unwrap();
        assert_eq!(helper.value, REDACTED_CONFIG_VALUE);
        assert_eq!(helper.scope, "system");

        // 有仓库：全部作用域，敏感值脱敏
        let opened = open_repository(&backend, &repo_key(&repo), 3).await.unwrap();
        let all = git_config_list_all(&backend, Some(&repo_key(&repo)), Some(opened.generation), 4)
            .await
            .unwrap();
        assert!(all.has_repo);
        assert_eq!(all.generation, Some(opened.generation));
        let serialized = serde_json::to_string(&all).unwrap();
        assert!(!serialized.contains("s3cretpass"), "{serialized}");
        assert!(!serialized.contains("ghp_abcdefghijklmnopqrstuvwxyz1234"));
        assert!(!serialized.contains("manager"));
        assert!(!serialized.contains("core.quotepath"), "应用注入的 -c 不列出");
        let url = all.entries.iter().find(|e| e.key == "remote.origin.url").unwrap();
        assert_eq!(url.scope, "local");
        assert!(url.redacted);
        let user_email = all.entries.iter().find(|e| e.key == "user.email" && e.scope == "global").unwrap();
        assert!(user_email.editable);
        assert_eq!(user_email.value, "global@example.com");
    }

    #[tokio::test]
    async fn writes_new_keys_with_typed_validation_empty_values_and_missing_paths() {
        let fixture = crate::test_support::git_fixture("git-config-typed");
        let repo = init_test_repo(&fixture, "app");
        let global_cfg = fixture.path().join("global.gitconfig");
        let backend = isolated_backend(fixture.path(), &global_cfg);
        let key = repo_key(&repo);
        let opened = open_repository(&backend, &key, 1).await.unwrap();

        let saved = git_config_set(&backend, Some(&key), GitConfigScope::Local, "PUSH.AUTOSETUPREMOTE", "Yes", Some(opened.generation), 2)
            .await
            .unwrap();
        let entry = saved.entries.iter().find(|e| e.key == "push.autoSetupRemote").unwrap();
        assert_eq!(entry.local_value.as_deref(), Some("yes"));
        assert_eq!(entry.source, GitConfigSource::Local);
        assert!(entry.origins.local.as_deref().unwrap_or("").contains("config"));

        let invalid = git_config_set(&backend, Some(&key), GitConfigScope::Local, "merge.ff", "sometimes", saved.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(invalid.code, "config_value_invalid");
        let bad_email = git_config_set(&backend, Some(&key), GitConfigScope::Local, "user.email", "not-an-email", saved.generation, 4)
            .await
            .unwrap_err();
        assert_eq!(bad_email.code, "config_value_invalid");

        // 显式空值：本地覆盖全局为空串，与「清除」区分
        let empty = git_config_set(&backend, Some(&key), GitConfigScope::Local, "user.signingkey", "", saved.generation, 5)
            .await
            .unwrap();
        let signing = empty.entries.iter().find(|e| e.key == "user.signingkey").unwrap();
        assert_eq!(signing.local_value.as_deref(), Some(""));
        assert_eq!(signing.effective_value.as_deref(), Some(""));
        assert_eq!(signing.source, GitConfigSource::Local);

        // Path 类：缺失返回 config_path_missing，确认后可仍然保存
        let missing = git_config_set(&backend, Some(&key), GitConfigScope::Local, "core.hooksPath", "missing-hooks", empty.generation, 6)
            .await
            .unwrap_err();
        assert_eq!(missing.code, "config_path_missing");
        let forced = git_config_set_with_options(&backend, Some(&key), GitConfigScope::Local, "core.hooksPath", "missing-hooks", true, empty.generation, 7)
            .await
            .unwrap();
        let hooks = forced.entries.iter().find(|e| e.key == "core.hooksPath").unwrap();
        assert_eq!(hooks.local_value.as_deref(), Some("missing-hooks"));
        fs::create_dir_all(repo.join("hooks-dir")).unwrap();
        let existing = git_config_set(&backend, Some(&key), GitConfigScope::Local, "core.hooksPath", "hooks-dir", forced.generation, 8)
            .await
            .unwrap();
        let hooks = existing.entries.iter().find(|e| e.key == "core.hooksPath").unwrap();
        assert_eq!(hooks.local_value.as_deref(), Some("hooks-dir"));
    }
}
