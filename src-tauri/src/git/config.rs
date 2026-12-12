use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};

use crate::error::AppError;
use crate::git::command::{
    commit_template_command, git_config_list_command, git_config_set_command,
    git_config_unset_command,
};
use crate::git::gate::action_key;
use crate::git::ops::{
    canonical_existing, git_failure, repo_key, require_git, run_git, safe_relative,
    validate_input_path, Backend,
};
use crate::git::runner::{run_process, ProcessOutput, RunnerError};
use crate::git::schedule::{internal_request_id, CommandSpec, JobKind};
use crate::model::{
    CommitTemplateResult, GitConfigEntry, GitConfigScope, GitConfigSnapshot, GitConfigSource,
};
use crate::redact::{contains_secret, redact_error_text};

/// R8 严格允许读写管理的 Git 配置白名单。任何白名单之外的键（含 `credential.*`）一律拒绝。
#[allow(dead_code)]
pub const ALLOWED_GIT_CONFIG_KEYS: &[&str] = &[
    "user.name",
    "user.email",
    "commit.gpgsign",
    "gpg.format",
    "user.signingkey",
    "commit.template",
    "core.autocrlf",
    "pull.rebase",
];

/// R4：`commit.template` 模板文件大小上限（64 KiB）。
#[allow(dead_code)]
pub const COMMIT_TEMPLATE_MAX_BYTES: usize = 64 * 1024;
const MAX_CONFIG_VALUE_CHARS: usize = 4096;

#[allow(dead_code)]
pub fn validate_config_key(key: &str) -> Result<&'static str, AppError> {
    let trimmed = key.trim();
    ALLOWED_GIT_CONFIG_KEYS
        .iter()
        .copied()
        .find(|allowed| allowed.eq_ignore_ascii_case(trimmed))
        .ok_or_else(|| {
            AppError::new(
                "config_key_forbidden",
                "该 Git 配置项不在允许管理的白名单内，未读取或修改。",
            )
        })
}

#[allow(dead_code)]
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

/// 读取白名单 Git 配置项。`path` 为 `None`（或空字符串）时仅读取本机 `--global` 配置。
// T3 接入 Tauri IPC 与 remote-agent/v2 前仅由本模块测试调用。
#[allow(dead_code)]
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
/// `path` 为空时只读本机配置（不含仓库 local）。契约层占位，领域实现见 T4。
pub async fn git_config_list_all(
    backend: &Backend,
    path: Option<&str>,
    generation: Option<u64>,
    request_id: u64,
) -> Result<crate::model::GitConfigListAll, AppError> {
    let _ = (backend, path, generation, request_id);
    Err(crate::git::not_implemented("读取全部 Git 配置"))
}

/// 写入白名单 Git 配置项（参数数组调用 `git config`）。无仓库时禁止写入 `--local`。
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
    let allowed_key = validate_config_key(key)?;
    validate_config_value(value)?;
    let root = normalize_repo_path(path)?;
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

/// 清除指定作用域下的白名单 Git 配置项（`--unset-all`，已不存在时幂等成功）。
#[allow(dead_code)]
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
#[allow(dead_code)]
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
    let (program, args) = git_config_list_command(&git.path, Some(root));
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
    let (program, args) = git_config_list_command(&git.path, None);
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

/// 解析 `git config --show-scope --null --get-regexp <whitelist>` 的输出。
/// 每条记录为两个 NUL 分隔段：`<scope>\0<key>\n<value>\0`（无 `\n` 时为隐式布尔 true）。
pub(crate) fn parse_scoped_config_entries(
    bytes: &[u8],
    include_local: bool,
) -> Vec<GitConfigEntry> {
    let mut map: HashMap<&'static str, GitConfigEntry> = ALLOWED_GIT_CONFIG_KEYS
        .iter()
        .copied()
        .map(|key| {
            (
                key,
                GitConfigEntry {
                    key: key.to_string(),
                    local_value: None,
                    global_value: None,
                    effective_value: None,
                    source: GitConfigSource::Unset,
                    system_value: None,
                    origins: Default::default(),
                    spec: None,
                },
            )
        })
        .collect();

    let mut fields = bytes.split(|byte| *byte == 0);
    while let (Some(scope_bytes), Some(entry_bytes)) = (fields.next(), fields.next()) {
        if scope_bytes.is_empty() && entry_bytes.is_empty() {
            continue;
        }
        let scope = String::from_utf8_lossy(scope_bytes).trim().to_ascii_lowercase();
        let entry_text = String::from_utf8_lossy(entry_bytes);
        let (raw_key, raw_value) = match entry_text.split_once('\n') {
            Some((k, v)) => (k, v.to_string()),
            None => (entry_text.as_ref(), "true".to_string()),
        };
        let Some(allowed_key) = ALLOWED_GIT_CONFIG_KEYS
            .iter()
            .copied()
            .find(|allowed| allowed.eq_ignore_ascii_case(raw_key.trim()))
        else {
            continue;
        };
        let Some(slot) = map.get_mut(allowed_key) else {
            continue;
        };
        match scope.as_str() {
            "system" => {
                slot.effective_value = Some(raw_value);
                slot.source = GitConfigSource::System;
            }
            "global" => {
                slot.global_value = Some(raw_value.clone());
                slot.effective_value = Some(raw_value);
                slot.source = GitConfigSource::Global;
            }
            "local" | "worktree" if include_local => {
                slot.local_value = Some(raw_value.clone());
                slot.effective_value = Some(raw_value);
                slot.source = GitConfigSource::Local;
            }
            _ => {}
        }
    }

    ALLOWED_GIT_CONFIG_KEYS
        .iter()
        .map(|key| map.remove(key).expect("all whitelisted keys inserted"))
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
        for allowed in ALLOWED_GIT_CONFIG_KEYS {
            assert_eq!(validate_config_key(allowed).unwrap(), *allowed);
        }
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
        assert_eq!(idempotent.entries.len(), ALLOWED_GIT_CONFIG_KEYS.len());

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
        let cfg_abs_escape = git_config_set(
            &backend,
            Some(&repo_key(&repo)),
            GitConfigScope::Local,
            "commit.template",
            &unnormalized_abs,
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
}
