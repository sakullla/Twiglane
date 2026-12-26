// The shared Git implementation also compiles in the Agent crate, which defines `agent`.
#![allow(unexpected_cfgs)]

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use crate::error::{AppError, SyncEffect};
use crate::git::advice::{classify_problem, problem_error, remote_timeout, GitProblem};
use crate::git::changes::commit_index_with_options;
use crate::git::command::{
    branch_list_command, branch_remotes_command, change_request_log_command, check_branch_command,
    clone_command_with, commit_brief_log_command, create_branch_at_command, create_branch_command,
    credential_approve_command, credential_helper_command, delete_branch_command,
    delete_remote_branch_command, fetch_command, force_push_with_lease_command,
    merged_branches_command, publish_command, pull_ff_command, pull_rebase_config_command,
    push_command, push_to_remote_command, push_to_upstream_command, remote_add_command,
    remote_names_command, remote_remove_command, remote_rename_command,
    remote_set_push_url_command, remote_set_url_command, remote_unset_push_url_command,
    remote_verbose_command, rename_branch_command, rev_parse_command, set_upstream_to_command,
    status_command, stash_apply_command, stash_list_command, stash_push_options_command,
    submodule_dirty_command, submodule_status_command, submodule_update_command,
    switch_command, switch_track_as_command, switch_track_command, unpushed_tips_command,
    verify_ref_command, worktree_add_command, worktree_add_detach_command,
    worktree_add_existing_command,
};
use crate::git::credential::{approve_input, auth_env, auth_target_in, sync_auth_env, HttpCredential};
use crate::git::gate::action_key;
use crate::git::history::parse_stash_list;
use crate::git::ops::{
    canonical_existing, ensure_directory, git_failure, open_repository, repo_key, require_git,
    run_git, run_remote_git, status_from_output, validate_input_path, Backend,
};
use crate::git::parse::parse_status;
use crate::git::resolve::{
    attach_generation as attach_error_generation, ensure_no_index_lock, operation_in_guard,
};
use crate::git::runner::{PinnedDirectory, ProcessOutput};
use crate::git::schedule::{
    internal_request_id, CommandSpec, GitJob, JobKind, ScheduledOutput, WriteGuard,
};
use crate::model::{
    BranchRecord, BranchState, CloneResult, CommitOptions, CommitPushReport, CreatedWorktree,
    RemoteInfo, RemoteState, StatusSnapshot, SwitchWithStashResult, WorktreeCreateMode,
};
use crate::redact::{contains_secret, redact};
use crate::state::now_ms;

pub(crate) fn sync_readback(error: AppError) -> AppError {
    error.after_sync_effect(SyncEffect::Completed)
}

#[cfg(test)]
pub async fn clone_repository(
    backend: &Backend,
    url: &str,
    parent: &str,
    name: &str,
    credential: Option<&HttpCredential>,
    request_id: u64,
) -> Result<CloneResult, AppError> {
    clone_repository_in(backend, url, parent, name, credential, request_id, None, false, Arc::default()).await
}

/// 克隆并按需同时初始化子模块（`--recurse-submodules`）。子模块访问同一主机时沿用这组一次性凭据。
pub async fn clone_repository_with_submodules(
    backend: &Backend,
    url: &str,
    parent: &str,
    name: &str,
    credential: Option<&HttpCredential>,
    request_id: u64,
    recurse_submodules: bool,
) -> Result<CloneResult, AppError> {
    let task = super::clone_task::Task::register(format!("local:{request_id}"))?;
    clone_repository_in(backend, url, parent, name, credential, request_id, None, recurse_submodules, task).await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn clone_repository_in(
    backend: &Backend,
    url: &str,
    parent: &str,
    name: &str,
    credential: Option<&HttpCredential>,
    request_id: u64,
    pinned: Option<Arc<PinnedDirectory>>,
    recurse_submodules: bool,
    task: Arc<super::clone_task::Task>,
) -> Result<CloneResult, AppError> {
    validate_remote_url(url)?;
    let auth = match credential {
        Some(credential) => auth_env(url, credential)?,
        None => Vec::new(),
    };
    let parent = canonical_existing(&validate_input_path(parent)?)?;
    ensure_directory(&parent)?;
    let directory = clone_destination_name(url, name)?;
    let destination = parent.join(&directory);
    task.set_path(destination.to_string_lossy().into_owned());
    if destination.exists() && (!destination.is_dir() || !dir_empty(&destination)?) {
        return Err(AppError::new(
            "clone_destination",
            format!(
                "目标目录已有文件，未覆盖任何内容。{}",
                destination.display()
            ),
        ));
    }
    let _guard = backend
        .actions
        .enter(action_key("clone", &destination.to_string_lossy()))?;
    let git = require_git(backend).await?;
    let working_path = if pinned.is_some() { Path::new(".") } else { &destination };
    let (program, args) = clone_command_with(&git.path, url, working_path, recurse_submodules);
    let key = destination.to_string_lossy().into_owned();
    let scheduled = match backend
        .scheduler
        .execute_clone(GitJob {
            repo_key: key.clone(),
            kind: JobKind::Write,
            request_id,
            generation: backend.scheduler.current_generation(&key),
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            env: auth,
        }, pinned.clone(), Arc::clone(&task))
        .await
    {
        Err(error) => return Err(clone_failure(&destination, remote_timeout(error))),
        Ok(scheduled) => scheduled,
    };
    if scheduled.output.exit_code != 0 {
        let error = finish_remote("clone_failed", &scheduled, "克隆没有完成。");
        // 带了用户名密码仍被拒绝：说清楚是这组凭据不被接受，而不是让用户去配凭据助手。
        let error = if credential.is_some() && matches!(error.code.as_str(), "auth" | "permission") {
            AppError::new(
                "auth",
                "服务器没有接受这组用户名和密码（或访问令牌）。请核对后重试；启用了双重验证的平台需要使用访问令牌代替密码。",
            )
        } else {
            error
        };
        return Err(clone_failure(&destination, error));
    }
    task.advance(super::clone_task::Phase::Opening, None);
    let opened = open_repository(
        backend,
        &destination.to_string_lossy(),
        request_id.wrapping_add(1),
    )
    .await
    .map_err(|error| {
        AppError::new(
            "clone_open",
            format!(
                "克隆命令已结束，但无法打开仓库。目标路径仍在：{}。{}",
                destination.display(),
                error.message
            ),
        )
    })?;
    let credential_note = match credential {
        Some(credential) if credential.remember => {
            Some(remember_credential(backend, &git.path, &destination, url, credential, pinned).await)
        }
        Some(_) => Some(
            "这次输入的凭据没有保存；之后拉取或推送时如需认证，会再次提示。".to_string(),
        ),
        None => None,
    };
    Ok(CloneResult {
        path: opened.summary.path.clone(),
        opened,
        credential_note,
    })
}

/// 交给用户已配置的凭据助手保存；没有配置时不保存。返回给用户看的一句说明，不含凭据本身。
async fn remember_credential(
    backend: &Backend,
    git: &Path,
    root: &Path,
    url: &str,
    credential: &HttpCredential,
    pinned: Option<Arc<PinnedDirectory>>,
) -> String {
    let key = repo_key(root);
    let working_path = if pinned.is_some() { Path::new(".") } else { root };
    let (program, args) = credential_helper_command(git, working_path);
    let helper = match &pinned {
        Some(directory) => backend.scheduler.execute_in(GitJob {
            generation: backend.scheduler.current_generation(&key),
            repo_key: key.clone(),
            kind: JobKind::Read,
            request_id: internal_request_id(),
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            env: Vec::new(),
        }, Some(Arc::clone(directory))).await,
        None => run_git(backend, &key, JobKind::Read, internal_request_id(), program, args, None).await,
    };
    let configured = matches!(&helper, Ok(found) if found.output.exit_code == 0 && !String::from_utf8_lossy(&found.output.stdout).trim().is_empty());
    if !configured {
        return "没有检测到 Git 凭据助手（credential.helper），凭据未保存；之后拉取或推送时需要再次输入。可在 Git 中配置凭据助手后再克隆或推送。".to_string();
    }
    let Some(stdin) = approve_input(url, credential) else {
        return "凭据格式不支持保存，未保存。".to_string();
    };
    let (program, args) = credential_approve_command(git, working_path);
    let result = backend
        .scheduler
        .execute_in(GitJob {
            repo_key: key.clone(),
            kind: JobKind::Read,
            request_id: internal_request_id(),
            generation: backend.scheduler.current_generation(&key),
            program,
            args,
            stdin: Some(stdin),
            truncate_stdout: false,
            output_limit: None,
            env: Vec::new(),
        }, pinned)
        .await;
    match result {
        Ok(done) if done.output.exit_code == 0 => {
            "凭据已交给系统凭据助手保存，之后拉取和推送会自动使用。".to_string()
        }
        _ => "凭据助手没有保存这组凭据；之后拉取或推送时可能需要再次输入。".to_string(),
    }
}

pub async fn remote_state(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    let root = repo_root(path)?;
    load_remote_state(backend, &root, generation, request_id).await
}

/// change-request 只读上下文：当前分支、远程列表和本地默认分支推导。
/// 读路径与 remote_state/branch_list 相同，不进入写队列，也不改 HEAD、工作区或上游。
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChangeRequestGitState {
    pub generation: u64,
    pub branch: crate::model::BranchInfo,
    pub remotes: Vec<RemoteInfo>,
    pub default_branch: Option<String>,
}

pub(crate) async fn change_request_git_state(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<ChangeRequestGitState, AppError> {
    let root = repo_root(path)?;
    // 前端带来的 generation 只是提示：这两步都是只读重读，遇到仓库状态变化
    // 就按调度器报告的新 generation 再读一次，不把过期编号当成用户错误。
    let mut expected = generation;
    for attempt in 0..2 {
        let remote = match load_remote_state(backend, &root, expected, request_id).await {
            Ok(remote) => remote,
            Err(error) if error.code == "stale" && attempt == 0 => {
                expected = error.generation.unwrap_or(expected);
                continue;
            }
            Err(error) => return Err(error),
        };
        let listed = match load_branch_list(
            backend,
            &root,
            remote.generation,
            internal_request_id(),
        )
        .await
        {
            Ok(listed) => listed,
            Err(error) if error.code == "stale" && attempt == 0 => {
                expected = error.generation.unwrap_or(remote.generation);
                continue;
            }
            Err(error) => return Err(error),
        };
        return Ok(ChangeRequestGitState {
            generation: listed.generation,
            branch: remote.snapshot.branch,
            remotes: remote.remotes,
            default_branch: listed.default_branch,
        });
    }
    Err(AppError::new(
        "change_request_stale",
        "仓库状态在读取过程中持续变化，未创建 MR/PR。请刷新后重试。",
    ))
}

/// 令牌操作只依赖远程地址，不读取工作区状态或分支列表。
pub(crate) async fn change_request_remotes(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<Vec<RemoteInfo>, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let (pairs, _) = settle_read!(backend, &root, generation, |current| {
        remote_pairs(backend, &root, &git.path, current, request_id).await
    })?;
    Ok(pairs.into_iter().map(RemotePair::present).collect())
}

/// Only verify the selected tracking ref, at the generation that read its remote.
pub(crate) async fn remote_tracking_ref_exists(
    backend: &Backend,
    path: &str,
    remote: &str,
    branch: &str,
    generation: u64,
    request_id: u64,
) -> Result<(bool, u64), AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let reference = format!("refs/remotes/{remote}/{branch}");
    let (program, args) = verify_ref_command(&git.path, &root, &reference);
    let read = read_repo(backend, &root, generation, request_id, program, args).await?;
    match read.output.exit_code {
        0 => Ok((true, read.generation)),
        1 => Ok((false, read.generation)),
        _ => Err(git_failure("remote_failed", &read.output, "无法读取远程分支。")
            .with_generation(read.generation)),
    }
}

/// MR 草稿的提交原料：refs/remotes/{remote}/{target}..refs/remotes/{remote}/{source}。
/// 只读、不带 generation 约束；目标或来源跟踪引用缺失时返回空列表。最多读 limit + 1 条，
/// 让调用方知道是否被截断。
pub(crate) async fn change_request_commits(
    backend: &Backend,
    path: &str,
    remote: &str,
    source: &str,
    target: &str,
    limit: usize,
) -> Result<Vec<(String, String)>, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let target_ref = format!("refs/remotes/{remote}/{target}");
    let source_ref = format!("refs/remotes/{remote}/{source}");
    let (program, args) = change_request_log_command(&git.path, &root, &target_ref, &source_ref, limit + 1);
    let read = run_git(backend, &repo_key(&root), JobKind::Read, internal_request_id(), program, args, None).await?;
    if read.output.exit_code != 0 {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(&read.output.stdout);
    Ok(text
        .split('\u{1e}')
        .filter_map(|record| {
            let record = record.trim_start_matches(['\n', '\r']);
            if record.trim().is_empty() {
                return None;
            }
            let (subject, body) = record.split_once('\u{1f}').unwrap_or((record, ""));
            Some((subject.trim().to_string(), body.trim().to_string()))
        })
        .collect())
}

pub async fn add_remote(
    backend: &Backend,
    path: &str,
    name: &str,
    url: &str,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("remote", &repo_key(&root)))?;
    validate_remote_name(name)?;
    validate_remote_url(url)?;
    let git = require_git(backend).await?;
    let (pairs, generation) =
        remote_pairs(backend, &root, &git.path, generation, request_id).await?;
    if pairs.iter().any(|remote| remote.name == name) {
        return Err(AppError::new(
            "remote_exists",
            "已有同名远程，未覆盖它的地址。",
        ));
    }
    let (program, args) = remote_add_command(&git.path, &root, name, url);
    let scheduled = write_repo(
        backend,
        &root,
        generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote("remote_failed", &scheduled, "没有添加远程。"));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        confirm_remote_url(backend, &root, &git.path, name, url, current).await
    })?;
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_remote_state(backend, &root, current, internal_request_id()).await
    })
}

pub async fn set_remote_url(
    backend: &Backend,
    path: &str,
    name: &str,
    url: &str,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("remote", &repo_key(&root)))?;
    validate_remote_name(name)?;
    validate_remote_url(url)?;
    let git = require_git(backend).await?;
    let (pairs, generation) =
        remote_pairs(backend, &root, &git.path, generation, request_id).await?;
    if !pairs.iter().any(|remote| remote.name == name) {
        return Err(AppError::new(
            "remote_missing",
            "没有这个远程，未写入地址。",
        ));
    }
    let (program, args) = remote_set_url_command(&git.path, &root, name, url);
    let scheduled = write_repo(
        backend,
        &root,
        generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote(
            "remote_failed",
            &scheduled,
            "没有修改远程地址。",
        ));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        confirm_remote_url(backend, &root, &git.path, name, url, current).await
    })?;
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_remote_state(backend, &root, current, internal_request_id()).await
    })
}

/// 重命名远程。以它为上游的分支由 Git 一并改到新名字，远程跟踪引用也随之搬迁。
pub async fn rename_remote(
    backend: &Backend,
    path: &str,
    old: &str,
    new: &str,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("remote", &repo_key(&root)))?;
    validate_remote_name(old)?;
    validate_remote_name(new)?;
    let git = require_git(backend).await?;
    let (pairs, generation) =
        remote_pairs(backend, &root, &git.path, generation, request_id).await?;
    if !pairs.iter().any(|remote| remote.name == old) {
        return Err(AppError::new("remote_missing", "没有这个远程，未重命名。").with_generation(generation));
    }
    if pairs.iter().any(|remote| remote.name == new) {
        return Err(AppError::new("remote_exists", "已有同名远程，未重命名。").with_generation(generation));
    }
    let (program, args) = remote_rename_command(&git.path, &root, old, new);
    let scheduled = write_repo(backend, &root, generation, internal_request_id(), program, args).await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote("remote_failed", &scheduled, "没有重命名远程。"));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        confirm_remote_presence(backend, &root, &git.path, new, true, current).await
    })?;
    settle_read!(backend, &root, scheduled.generation, |current| {
        confirm_remote_presence(backend, &root, &git.path, old, false, current).await
    })?;
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_remote_state(backend, &root, current, internal_request_id()).await
    })
}

/// 删除远程前的只读预览：列出 `branch.<b>.remote` 指向它的本地分支（删除后它们失去上游）。
pub async fn remove_remote_preview(
    backend: &Backend,
    path: &str,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::RemoteRemovePreview, AppError> {
    let root = repo_root(path)?;
    validate_remote_name(name)?;
    let git = require_git(backend).await?;
    let (pairs, generation) =
        remote_pairs(backend, &root, &git.path, generation, request_id).await?;
    if !pairs.iter().any(|remote| remote.name == name) {
        return Err(AppError::new("remote_missing", "没有这个远程。").with_generation(generation));
    }
    let (branches, generation) = branches_tracking(backend, &root, &git.path, name, generation).await?;
    Ok(crate::model::RemoteRemovePreview {
        generation,
        name: name.to_string(),
        branches,
    })
}

/// 删除远程。`expected_branches` 是预览里展示给用户的「将失去上游的分支」，
/// 写入前在同一把远程锁内重读核对；不一致就不删，让用户看到最新清单再确认。
pub async fn remove_remote(
    backend: &Backend,
    path: &str,
    name: &str,
    expected_branches: &[String],
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("remote", &repo_key(&root)))?;
    validate_remote_name(name)?;
    let git = require_git(backend).await?;
    let (pairs, generation) =
        remote_pairs(backend, &root, &git.path, generation, request_id).await?;
    if !pairs.iter().any(|remote| remote.name == name) {
        return Err(AppError::new("remote_missing", "没有这个远程，未删除。").with_generation(generation));
    }
    let (branches, generation) = branches_tracking(backend, &root, &git.path, name, generation).await?;
    let mut expected = expected_branches.to_vec();
    expected.sort();
    expected.dedup();
    if branches != expected {
        return Err(AppError::new(
            "remote_branches_changed",
            "以这个远程为上游的分支已变化，未删除。请重新确认。",
        )
        .with_generation(generation));
    }
    let (program, args) = remote_remove_command(&git.path, &root, name);
    let scheduled = write_repo(backend, &root, generation, internal_request_id(), program, args).await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote("remote_failed", &scheduled, "没有删除远程。"));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        confirm_remote_presence(backend, &root, &git.path, name, false, current).await
    })?;
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_remote_state(backend, &root, current, internal_request_id()).await
    })
}

/// 设置（`Some`）或清除（`None`）远程的推送地址；获取地址不变，写后按 `remote -v` 回读确认。
pub async fn set_remote_push_url(
    backend: &Backend,
    path: &str,
    name: &str,
    url: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("remote", &repo_key(&root)))?;
    validate_remote_name(name)?;
    if let Some(url) = url {
        validate_remote_url(url)?;
    }
    let git = require_git(backend).await?;
    let (pairs, generation) =
        remote_pairs(backend, &root, &git.path, generation, request_id).await?;
    if !pairs.iter().any(|remote| remote.name == name) {
        return Err(AppError::new("remote_missing", "没有这个远程，未写入推送地址。").with_generation(generation));
    }
    let (program, args) = match url {
        Some(url) => remote_set_push_url_command(&git.path, &root, name, url),
        None => remote_unset_push_url_command(&git.path, &root, name),
    };
    let scheduled = write_repo(backend, &root, generation, internal_request_id(), program, args).await?;
    // `config --unset-all` 在没有这项配置时以 5 退出：本来就没有推送地址，等同于已清除。
    let cleared_already = url.is_none() && scheduled.output.exit_code == 5;
    if scheduled.output.exit_code != 0 && !cleared_already {
        return Err(finish_remote("remote_failed", &scheduled, "没有修改推送地址。"));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        confirm_push_url(backend, &root, &git.path, name, url, current).await
    })?;
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_remote_state(backend, &root, current, internal_request_id()).await
    })
}

/// 后台自动获取（R1）：与手动获取同一条命令，但不接受凭据；同步类操作在途时不排队，
/// 直接以 `busy_skipped` 跳过本轮，调用方把它当作「这次没做」，不是失败。
///
/// 返回值额外带 `fetched_generation`：只有获取的写入确实执行、且它是从调用方代次到当前代次
/// 之间唯一的一次推进（获取写入正好推进一格，读回状态时代次没再变化）时才有值。前端据此决定
/// 能否把「获取前代次」换成获取后的代次；期间有外部变更（watcher 推进代次）时为 None，
/// 手动写入照常被代次检查拒绝。失败时同样只在这一条件成立时带 generation，否则不带。
pub async fn fetch_remote_background(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<BackgroundFetched, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = match backend.actions.enter(action_key("sync", &key)) {
        Ok(guard) => guard,
        Err(error) if error.code == "duplicate" => return Err(busy_skipped()),
        Err(error) => return Err(error),
    };
    // 在 action gate 之后登记、在它之前撤销（局部变量逆序析构）：登记期间同仓库不会有别的
    // 同步类远程操作，cancel_background_fetch 只会打断这一轮。
    let _active = backend.background_fetches.enter(&key);
    let write_request = internal_request_id();
    let result = async {
        let fetched = fetch_refs(backend, &root, generation, request_id, Vec::new(), write_request).await?;
        settle_read!(backend, &root, fetched, |current| snapshot_at(
            backend, &root, current, internal_request_id()
        ).await).map_err(sync_readback)
    }
    .await;
    let own = backend
        .scheduler
        .written_generation(&key, write_request)
        .filter(|written| *written == generation + 1);
    match result {
        Ok(snapshot) => {
            let fetched_generation = own.filter(|written| *written == snapshot.generation);
            Ok(BackgroundFetched { snapshot, fetched_generation })
        }
        Err(mut error) => {
            let current = backend.scheduler.current_generation(&key);
            error.generation = own.filter(|written| *written == current);
            Err(error)
        }
    }
}

/// 后台获取的结果：状态快照与「获取自身产生的代次」。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundFetched {
    #[serde(flatten)]
    pub snapshot: StatusSnapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fetched_generation: Option<u64>,
}

/// 正在进行后台获取的仓库。登记与取消在同一把锁下，取消不会落到登记撤销后才开始的手动操作上。
///
/// 同时记下每个仓库最近一轮后台获取的起止时刻：获取自己写入的远程跟踪引用要经过文件监听的
/// 去抖才报出来，常常在这一轮结束之后，监听回调据此判断变化是否落在已登记的回合内
/// （见 [`note_watch_batch`]）。
#[derive(Default)]
pub struct BackgroundFetches {
    active: std::sync::Mutex<HashSet<String>>,
    rounds: std::sync::Mutex<HashMap<String, FetchRound>>,
}

#[derive(Debug, Clone, Copy)]
struct FetchRound {
    started: std::time::Instant,
    ended: Option<std::time::Instant>,
}

/// 监听回调收到事件的时刻可能略晚于获取写完引用（平台的事件投递延迟）。只放宽这一段，
/// 不放宽到去抖窗口：去抖只推迟回调，事件时刻在收到时就已记下。
const FETCH_ROUND_EVENT_GRACE: std::time::Duration = std::time::Duration::from_millis(500);

pub struct BackgroundFetchEntry<'a> {
    owner: &'a BackgroundFetches,
    key: String,
}

impl BackgroundFetches {
    fn enter(&self, key: &str) -> BackgroundFetchEntry<'_> {
        self.lock().insert(key.to_string());
        self.rounds_lock().insert(
            key.to_string(),
            FetchRound { started: std::time::Instant::now(), ended: None },
        );
        BackgroundFetchEntry { owner: self, key: key.to_string() }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.active.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn rounds_lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, FetchRound>> {
        self.rounds.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// `[first, last]` 这段时间收到的变化是否完全落在这个仓库最近一轮后台获取之内
    /// （在途，或结束后不超过投递延迟余量）。
    pub fn covers(&self, key: &str, first: std::time::Instant, last: std::time::Instant) -> bool {
        let Some(round) = self.rounds_lock().get(key).copied() else {
            return false;
        };
        first >= round.started
            && round
                .ended
                .is_none_or(|ended| last <= ended + FETCH_ROUND_EVENT_GRACE)
    }
}

impl Drop for BackgroundFetchEntry<'_> {
    fn drop(&mut self) {
        if let Some(round) = self.owner.rounds_lock().get_mut(&self.key) {
            round.ended.get_or_insert_with(std::time::Instant::now);
        }
        self.owner.lock().remove(&self.key);
    }
}

/// 文件监听报出一窗口变化时调用：要推进代次时返回新代次（调用方随后发 repo-changed），
/// 变化归属后台获取自身写入时返回 None，代次不动、也不发事件。
///
/// 归属条件同时成立才算（R1）：这一窗口的全部路径都落在 `.git/refs/remotes/**` 与
/// `.git/logs/refs/remotes/**`（见 `watch::touches_only_remote_refs`），且收到时刻落在这个仓库
/// 已登记的后台获取回合内。获取写这些引用时已由自己的写入任务推进过一格代次，这里再推进
/// 就会让「获取是唯一变化」不成立，获取确有更新时同时发起的手动推送被当成外部变更拒绝。
/// 工作区、索引、HEAD、本地分支、packed-refs 等任何其他路径都照常推进代次。
///
/// 限制：同一回合内另一个进程（如终端里的 `git fetch`）只改远程跟踪引用时无法与本次获取区分，
/// 同样归属获取；`fetch --prune` 删除 packed-refs 里的远程引用会改 packed-refs，仍按外部变更处理。
pub fn note_watch_batch(backend: &Backend, key: &str, batch: &crate::watch::ChangeBatch) -> Option<u64> {
    if batch.remote_refs_only && backend.background_fetches.covers(key, batch.first, batch.last) {
        return None;
    }
    Some(backend.scheduler.bump_generation(key))
}

/// 只取消这个仓库正在进行的后台获取；没有后台获取在途时什么都不做，不会打断用户的远程操作。
pub fn cancel_background_fetch(backend: &Backend, path: &str) -> Result<bool, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let active = backend.background_fetches.lock();
    if !active.contains(&key) {
        return Ok(false);
    }
    backend.scheduler.cancel_remote(&key);
    Ok(true)
}

pub(crate) fn busy_skipped() -> AppError {
    AppError::new(
        "busy_skipped",
        "另一项同步操作正在进行，这一轮自动获取已跳过。",
    )
}

pub async fn fetch_remote(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let result = async {
        let generation = fetch_refs(backend, &root, generation, request_id, auth, internal_request_id()).await?;
        settle_read!(backend, &root, generation, |current| snapshot_at(
            backend, &root, current, internal_request_id()
        ).await).map_err(sync_readback)
    }.await;
    settle_credential(backend, &root, credential, result).await
}

/// 初始化并更新所选子模块：与获取同走可取消的远程写入，HTTP(S) 认证失败时可就地登录重试。
/// 先在同步锁内核对：路径必须是子模块、不处于冲突、子模块内没有未提交修改，任一不满足都
/// 整体拒绝，不运行 `submodule update`，也不覆盖任何文件。
pub async fn submodule_update(
    backend: &Backend,
    path: &str,
    paths: &[String],
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let result = async {
        let git = require_git(backend).await?;
        let (program, args) = submodule_status_command(&git.path, &root);
        let listed = read_repo(backend, &root, generation, request_id, program, args).await?;
        if listed.output.exit_code != 0 {
            return Err(git_failure(
                "submodule_failed",
                &listed.output,
                "无法读取子模块状态，未更新。",
            )
            .with_generation(listed.generation));
        }
        let list = crate::git::submodule::parse_submodule_status(&String::from_utf8_lossy(&listed.output.stdout));
        let candidates: Vec<PathBuf> = paths.iter().filter_map(|path| crate::git::ops::safe_relative(path).ok()).collect();
        let (program, args) = submodule_dirty_command(&git.path, &root, &candidates);
        let dirty = read_repo(backend, &root, listed.generation, internal_request_id(), program, args).await?;
        if dirty.output.exit_code != 0 {
            return Err(git_failure(
                "submodule_failed",
                &dirty.output,
                "无法核对子模块内的修改，未更新。",
            )
            .with_generation(dirty.generation));
        }
        let targets = crate::git::submodule::check_update_targets(paths, &list, &dirty.output.stdout)
            .map_err(|error| error.with_generation(dirty.generation))?;
        let (program, args) = submodule_update_command(&git.path, &root, &targets);
        let scheduled = remote_write_repo_env(
            backend,
            &root,
            dirty.generation,
            internal_request_id(),
            program,
            args,
            auth,
        )
        .await?;
        if scheduled.output.exit_code != 0 {
            return Err(finish_remote(
                "submodule_failed",
                &scheduled,
                "子模块没有完成初始化或更新。已检出的文件以刷新后的状态为准。",
            ));
        }
        settle_read!(backend, &root, scheduled.generation, |current| snapshot_at(
            backend, &root, current, internal_request_id()
        ).await).map_err(sync_readback)
    }.await;
    settle_credential(backend, &root, credential, result).await
}

pub async fn fetch_branches(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<BranchState, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let _guard = backend.actions.enter(action_key("sync", &repo_key(&root)))?;
    let result = async {
        let generation = fetch_refs(backend, &root, generation, request_id, auth, internal_request_id()).await?;
        settle_read!(backend, &root, generation, |current| {
            load_branch_state(backend, &root, current, internal_request_id()).await
        }).map_err(sync_readback)
    }.await;
    settle_credential(backend, &root, credential, result).await
}

async fn fetch_refs(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    auth: Vec<(OsString, OsString)>,
    write_request: u64,
) -> Result<u64, AppError> {
    let git = require_git(backend).await?;
    let (program, args) = remote_names_command(&git.path, root);
    let remotes = read_repo(backend, root, generation, request_id, program, args).await?;
    if remotes.output.exit_code != 0 {
        return Err(git_failure("remote_failed", &remotes.output, "无法读取远程。")
            .with_generation(remotes.generation));
    }
    if remotes.output.stdout.is_empty() {
        return Err(AppError::new(
            "no_remote",
            "还没有远程，无法检查。工作区没有改动。",
        ));
    }
    run_fetch(backend, root, remotes.generation, write_request, fetch_command(&git.path, root), auth).await
}

pub(crate) async fn run_fetch(
    backend: &Backend,
    root: &Path,
    generation: u64,
    write_request: u64,
    (program, args): (PathBuf, Vec<OsString>),
    auth: Vec<(OsString, OsString)>,
) -> Result<u64, AppError> {
    let scheduled = remote_write_repo_env(
        backend,
        root,
        generation,
        write_request,
        program,
        args,
        auth,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote(
            "fetch_failed",
            &scheduled,
            "检查远程失败，工作区没有改动。",
        ));
    }
    backend.remote_checks.note(&repo_key(root), now_ms());
    Ok(scheduled.generation)
}

pub async fn pull_fast_forward(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let result = pull_fast_forward_at(backend, &root, &key, generation, request_id, auth).await;
    settle_credential(backend, &root, credential, result).await
}

async fn pull_fast_forward_at(
    backend: &Backend,
    root: &Path,
    key: &str,
    generation: u64,
    request_id: u64,
    auth: Vec<(OsString, OsString)>,
) -> Result<StatusSnapshot, AppError> {
    let root = root.to_path_buf();
    let key = key.to_string();
    let git = require_git(backend).await?;
    let before = snapshot_at(backend, &root, generation, request_id).await?;
    if before.branch.detached || before.branch.name.is_none() {
        return Err(detached_error());
    }
    if before.branch.upstream.is_none() {
        return Err(AppError::new(
            "no_upstream",
            "当前分支没有上游。请先发布，或只关联上游后再快进拉取。工作区没有改动。",
        )
        .with_generation(before.generation));
    }
    let initial_fetch = fetch_evidence(backend, &root, &git.path, before.generation, false).await;
    let (program, args) = pull_ff_command(&git.path, &root);
    let scheduled = remote_write_repo_env(
        backend,
        &root,
        before.generation,
        internal_request_id(),
        program,
        args,
        auth,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        let error = finish_remote(
            "pull_failed",
            &scheduled,
            "拉取没有完成，工作区保持原样。",
        );
        let current = backend.scheduler.current_generation(&key);
        let final_fetch = fetch_evidence(backend, &root, &git.path, current, true).await;
        let effect = initial_fetch.changed_from(&final_fetch);
        // Divergence also proves that Git reached integration after fetching.
        return Err(match effect {
            _ if error.code == "diverged" => error.after_sync_effect(SyncEffect::Fetched),
            Some(true) => error.after_sync_effect(SyncEffect::Fetched),
            Some(false) => error.after_sync_effect(SyncEffect::NoFetchUpdate),
            None => AppError::new("pull_unverified", "拉取结果待确认，无法核对远程引用或 FETCH_HEAD。")
                .with_generation(current)
                .after_unconfirmed_write(),
        });
    }
    backend.remote_checks.note(&key, now_ms());
    settle_read!(backend, &root, scheduled.generation, |current| snapshot_at(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await).map_err(sync_readback)
}

#[derive(PartialEq, Eq)]
enum FetchHead {
    NoRecords,
    Entries([u8; 32]),
}

struct FetchEvidence {
    refs: Option<Vec<u8>>,
    head: Option<FetchHead>,
}

impl FetchEvidence {
    fn changed_from(&self, later: &Self) -> Option<bool> {
        let refs = self.refs.as_ref().zip(later.refs.as_ref()).map(|(before, after)| before != after);
        let head = match (self.head.as_ref(), later.head.as_ref()) {
            (Some(before), Some(after @ FetchHead::Entries(_))) => Some(before != after),
            // Git may clear an old FETCH_HEAD before failing to reach the remote.
            (Some(_), Some(FetchHead::NoRecords)) => Some(false),
            _ => None,
        };
        match (refs, head) {
            (Some(true), _) | (_, Some(true)) => Some(true),
            (Some(false), Some(false)) => Some(false),
            _ => None,
        }
    }
}

async fn fetch_evidence(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    settle: bool,
) -> FetchEvidence {
    let refs = if settle {
        settle_read!(backend, root, generation, |current| {
            let (program, args) = crate::git::command::fetch_refs_evidence_command(git, root);
            read_repo(backend, root, current, internal_request_id(), program, args).await
        })
    } else {
        let (program, args) = crate::git::command::fetch_refs_evidence_command(git, root);
        read_repo(backend, root, generation, internal_request_id(), program, args).await
    }
    .ok()
    .filter(|read| read.output.exit_code == 0 && !read.output.stdout_truncated)
    .map(|read| read.output.stdout);
    let path = if settle {
        settle_read!(backend, root, generation, |current| {
            let (program, args) = crate::git::command::git_path_command(git, root, "FETCH_HEAD");
            read_repo(backend, root, current, internal_request_id(), program, args).await
        })
    } else {
        let (program, args) = crate::git::command::git_path_command(git, root, "FETCH_HEAD");
        read_repo(backend, root, generation, internal_request_id(), program, args).await
    }
    .ok()
    .filter(|read| read.output.exit_code == 0 && !read.output.stdout_truncated)
    .and_then(|read| String::from_utf8(read.output.stdout).ok())
    .map(|path| path.trim_end_matches(['\r', '\n']).to_owned())
    .filter(|path| !path.is_empty());
    let head = match path {
        Some(path) => fetch_head_evidence(&root.join(path)).await,
        None => None,
    };
    FetchEvidence { refs, head }
}

async fn fetch_head_evidence(path: &Path) -> Option<FetchHead> {
    match tokio::fs::metadata(path).await {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(FetchHead::NoRecords),
        Ok(metadata) if metadata.is_file() => {}
        _ => return None,
    }
    let mut file = tokio::fs::File::open(path).await.ok()?;
    let mut hasher = Sha256::new();
    let mut bytes = [0u8; 8 * 1024];
    let mut prefix = Vec::with_capacity(65);
    loop {
        let length = file.read(&mut bytes).await.ok()?;
        if length == 0 {
            if prefix.is_empty() {
                return Some(FetchHead::NoRecords);
            }
            let oid_len = prefix.iter().position(|byte| *byte == b'\t')?;
            return (matches!(oid_len, 40 | 64) && prefix[..oid_len].iter().all(u8::is_ascii_hexdigit))
                .then(|| FetchHead::Entries(hasher.finalize().into()));
        }
        let prefix_bytes = (65 - prefix.len()).min(length);
        prefix.extend_from_slice(&bytes[..prefix_bytes]);
        hasher.update(&bytes[..length]);
    }
}

pub async fn push_branch(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let result = push_with_upstream(backend, &root, generation, request_id, auth).await;
    settle_credential(backend, &root, credential, result).await
}

pub async fn publish_branch(
    backend: &Backend,
    path: &str,
    remote: &str,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let result = publish_to(backend, &root, remote, generation, request_id, auth).await;
    settle_credential(backend, &root, credential, result).await
}

pub async fn associate_upstream(
    backend: &Backend,
    path: &str,
    remote: &str,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let git = require_git(backend).await?;
    let before = snapshot_at(backend, &root, generation, request_id).await?;
    if before.branch.unborn {
        return Err(AppError::new(
            "no_commit",
            "还没有提交，不能关联上游。没有推送。",
        ));
    }
    if before.branch.detached {
        return Err(detached_error());
    }
    let Some(branch) = before.branch.name.clone() else {
        return Err(detached_error());
    };
    validate_branch_input(&branch)?;
    let remote = resolve_remote(backend, &root, &git.path, remote, before.generation).await?;
    let upstream = format!("{remote}/{branch}");
    let (program, args) = fetch_command(&git.path, &root);
    reject_force(&args)?;
    let fetched = remote_write_repo(
        backend,
        &root,
        before.generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if fetched.output.exit_code != 0 {
        return Err(finish_remote(
            "fetch_failed",
            &fetched,
            "没有关联上游，工作区没有改动。",
        ));
    }
    let (program, args) = set_upstream_to_command(&git.path, &root, &upstream, &branch);
    let after_fetch = |error: AppError| error.after_sync_effect(SyncEffect::Fetched);
    reject_force(&args).map_err(after_fetch)?;
    // fetch 写入的远程引用可能在 300ms 去抖后推进一次 generation；在确认当前分支未变后重试写上游。
    let mut target_gen = fetched.generation;
    let scheduled = loop {
        match write_repo(
            backend,
            &root,
            target_gen,
            internal_request_id(),
            program.clone(),
            args.clone(),
        )
        .await
        {
            Ok(done) => break done,
            Err(error) if error.code == "stale" => {
                let checked = settle_read!(backend, &root, error.generation.unwrap_or(target_gen), |current| {
                    snapshot_at(backend, &root, current, internal_request_id()).await
                })
                .map_err(after_fetch)?;
                if checked.branch.detached
                    || checked.branch.name.as_deref() != Some(branch.as_str())
                    || checked.generation == target_gen
                {
                    return Err(after_fetch(error.with_generation(checked.generation)));
                }
                target_gen = checked.generation;
            }
            Err(error) => return Err(after_fetch(error)),
        }
    };
    if scheduled.output.exit_code != 0 {
        let text = output_text(&scheduled.output);
        if upstream_ref_missing(&text) {
            return Err(AppError::new(
                "upstream_missing",
                format!("远程还没有 {upstream}，未建立上游，也没有推送。请使用发布创建远程分支。"),
            )
            .with_generation(scheduled.generation)
            .after_sync_effect(SyncEffect::Fetched));
        }
        return Err(finish_remote(
            "upstream_failed",
            &scheduled,
            "没有关联上游，也没有推送。",
        ).after_sync_effect(SyncEffect::Fetched));
    }
    backend.remote_checks.note(&key, now_ms());
    let after = settle_read!(backend, &root, scheduled.generation, |current| snapshot_at(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await).map_err(sync_readback)?;
    if after.branch.upstream.as_deref() != Some(upstream.as_str()) {
        return Err(AppError::new(
            "upstream_unconfirmed",
            "上游关联没有被 Git 确认，没有推送。",
        )
        .with_generation(after.generation)
        .after_sync_effect(SyncEffect::Fetched));
    }
    Ok(after)
}

/// 把当前分支的上游改成任意已有的远程跟踪分支（例如 origin/develop）。
/// 只改 `branch.<name>.remote/merge` 配置，不推送、不改工作区。
pub async fn set_upstream(
    backend: &Backend,
    path: &str,
    upstream: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    validate_branch_input(upstream).map_err(|_| {
        AppError::new("upstream_invalid", "上游分支名称无效，上游没有修改。")
    })?;
    let current = load_branch_state(backend, &root, generation, request_id).await?;
    set_upstream_locked(backend, &root, upstream, current).await
}

/// 把当前分支推送为远程上的新分支（名字可以与本地不同，例如 origin/feat/x）并设为上游。
/// 远程已有这个分支时只改上游配置，不推送。不强推。
pub async fn create_upstream(
    backend: &Backend,
    path: &str,
    upstream: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    validate_branch_input(upstream).map_err(|_| {
        AppError::new("upstream_invalid", "上游分支名称无效，上游没有修改。")
    })?;
    let git = require_git(backend).await?;
    let current = load_branch_state(backend, &root, generation, request_id).await?;
    if current
        .branches
        .iter()
        .any(|item| item.remote && item.name == upstream)
    {
        return set_upstream_locked(backend, &root, upstream, current).await;
    }
    let branch = &current.snapshot.branch;
    if branch.unborn {
        return Err(AppError::new("no_commit", "还没有提交，不能新建远程分支。")
            .with_generation(current.generation));
    }
    if branch.detached {
        return Err(detached_error().with_generation(current.generation));
    }
    let Some(local) = branch.name.clone() else {
        return Err(detached_error().with_generation(current.generation));
    };
    let (pairs, _) = remote_pairs(backend, &root, &git.path, current.generation, internal_request_id()).await?;
    // 远程名本身可以含斜杠，取最长的匹配前缀。
    let Some((remote, remote_branch)) = pairs
        .iter()
        .filter_map(|pair| {
            upstream
                .strip_prefix(pair.name.as_str())
                .and_then(|rest| rest.strip_prefix('/'))
                .filter(|rest| !rest.is_empty())
                .map(|rest| (pair.name.clone(), rest.to_string()))
        })
        .max_by_key(|(remote, _)| remote.len())
    else {
        return Err(AppError::new(
            "remote_missing",
            format!("{upstream} 不在任何已配置的远程下，没有推送，上游没有修改。"),
        )
        .with_generation(current.generation));
    };
    validate_remote_name(&remote)?;
    validate_branch_input(&remote_branch).map_err(|_| {
        AppError::new("upstream_invalid", "远程分支名称无效，没有推送，上游没有修改。")
    })?;
    if remote_branch == "HEAD" {
        return Err(AppError::new("upstream_invalid", "不能把 HEAD 作为远程分支名。没有推送。"));
    }
    let (program, args) =
        crate::git::command::publish_as_command(&git.path, &root, &remote, &local, &remote_branch);
    reject_force(&args)?;
    let scheduled = remote_write_repo(
        backend,
        &root,
        current.generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_push(
            "publish_failed",
            &scheduled,
            "没有新建远程分支，上游没有修改，也没有强行推送。",
        ));
    }
    backend.remote_checks.note(&key, now_ms());
    let after = settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })
    .map_err(sync_readback)?;
    if after.snapshot.branch.upstream.as_deref() != Some(upstream) {
        return Err(AppError::new(
            "upstream_unconfirmed",
            format!("已推送到 {upstream}，但上游关联没有被 Git 确认。请刷新后查看。"),
        )
        .with_generation(after.generation)
        .after_sync_effect(SyncEffect::PushRefsUpdated));
    }
    Ok(after)
}

async fn set_upstream_locked(
    backend: &Backend,
    root: &Path,
    upstream: &str,
    current: BranchState,
) -> Result<BranchState, AppError> {
    let root = root.to_path_buf();
    let git = require_git(backend).await?;
    let branch = &current.snapshot.branch;
    if branch.unborn {
        return Err(AppError::new("no_commit", "还没有提交，不能修改上游。")
            .with_generation(current.generation));
    }
    if branch.detached {
        return Err(detached_error().with_generation(current.generation));
    }
    let Some(local) = branch.name.clone() else {
        return Err(detached_error().with_generation(current.generation));
    };
    if upstream.ends_with("/HEAD")
        || !current
            .branches
            .iter()
            .any(|item| item.remote && item.name == upstream)
    {
        return Err(AppError::new(
            "upstream_missing",
            format!("没有远程分支 {upstream}。可以先获取更新再选择。上游没有修改。"),
        )
        .with_generation(current.generation));
    }
    if branch.upstream.as_deref() == Some(upstream) {
        return Ok(current);
    }
    let (program, args) = set_upstream_to_command(&git.path, &root, upstream, &local);
    reject_force(&args)?;
    let scheduled = write_repo(
        backend,
        &root,
        current.generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote(
            "upstream_failed",
            &scheduled,
            "上游没有修改，也没有推送。",
        ));
    }
    let after = settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })?;
    if after.snapshot.branch.upstream.as_deref() != Some(upstream) {
        return Err(AppError::new(
            "upstream_unconfirmed",
            "上游修改没有被 Git 确认。请刷新后查看。",
        )
        .with_generation(after.generation));
    }
    Ok(after)
}

pub async fn commit_and_push(
    backend: &Backend,
    path: &str,
    message: &str,
    generation: u64,
    request_id: u64,
) -> Result<CommitPushReport, AppError> {
    commit_and_push_with_options(
        backend,
        path,
        message,
        &CommitOptions::default(),
        generation,
        request_id,
    )
    .await
}

/// R4：支持透传 `CommitOptions` 的提交并推送。
#[allow(dead_code)]
pub async fn commit_and_push_with_options(
    backend: &Backend,
    path: &str,
    message: &str,
    options: &CommitOptions,
    generation: u64,
    request_id: u64,
) -> Result<CommitPushReport, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let commit =
        commit_index_with_options(backend, path, message, options, generation, request_id).await?;
    match push_after_commit(backend, &root, &commit.oid, &commit.branch, commit.generation).await {
        Ok(snapshot) => Ok(CommitPushReport {
            summary: format!(
                "已在 {} 创建本地提交 {}。推送已完成。",
                commit.branch,
                short_oid(&commit.oid)
            ),
            committed: true,
            pushed: true,
            retry_push: false,
            oid: commit.oid,
            branch: commit.branch,
            push_error: None,
            generation: snapshot.generation,
            snapshot,
        }),
        Err(error) => {
            let generation = error
                .generation
                .unwrap_or_else(|| backend.scheduler.current_generation(&key));
            let snapshot =
                match snapshot_at(backend, &root, generation, internal_request_id()).await {
                    Ok(snapshot) => snapshot,
                    Err(_) => {
                        let mut snapshot = commit.snapshot.clone();
                        snapshot.generation = generation;
                        snapshot
                    }
                };
            Ok(CommitPushReport {
                summary: format!(
                    "已在 {} 创建本地提交 {}。推送没有成功。可以只重试推送，不会再次提交。",
                    commit.branch,
                    short_oid(&commit.oid)
                ),
                committed: true,
                pushed: false,
                retry_push: true,
                oid: commit.oid,
                branch: commit.branch,
                push_error: Some(error.message),
                generation: snapshot.generation,
                snapshot,
            })
        }
    }
}

pub async fn branch_state(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    load_branch_state(backend, &root, generation, request_id).await
}

pub async fn create_branch(
    backend: &Backend,
    path: &str,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    validate_branch_input(name)?;
    let git = require_git(backend).await?;
    ensure_branch_format(backend, &root, &git.path, name, generation, request_id).await?;
    let current = load_branch_state(backend, &root, generation, internal_request_id()).await?;
    if current
        .branches
        .iter()
        .any(|branch| !branch.remote && branch.name == name)
    {
        return Err(duplicate_branch());
    }
    let (program, args) = create_branch_command(&git.path, &root, name);
    let scheduled = write_repo(
        backend,
        &root,
        current.generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        let text = output_text(&scheduled.output);
        if text.to_ascii_lowercase().contains("already exists") || text.contains("已经存在") {
            return Err(duplicate_branch().with_generation(scheduled.generation));
        }
        return Err(finish_remote("branch_failed", &scheduled, "没有创建分支。"));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })
}

/// 从指定起点创建分支，可选创建后立即切换。
///
/// 起点只接受已知分支（本地或远程跟踪）或 7–40 位提交标识，不接受任意表达式；
/// 切换沿用 `switch_branch` 的全部保护（会覆盖未提交修改时停下）。切换失败时分支已经创建，
/// 错误里会说明这一点，不会回滚删除。
#[allow(clippy::too_many_arguments)]
pub async fn create_branch_from(
    backend: &Backend,
    path: &str,
    name: &str,
    start: &str,
    checkout: bool,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    validate_branch_input(name)?;
    let _guard = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    let git = require_git(backend).await?;
    ensure_branch_format(backend, &root, &git.path, name, generation, request_id).await?;
    let current = load_branch_state(backend, &root, generation, internal_request_id()).await?;
    if current
        .branches
        .iter()
        .any(|branch| !branch.remote && branch.name == name)
    {
        return Err(duplicate_branch().with_generation(current.generation));
    }
    let start = validate_start_point(&current, start)?;
    // 在同一把写锁内连续执行「创建分支 → 可选切换」，避免创建分支写入 ref 后被文件监视器
    // 推高 generation，导致紧随其后的 switch_branch 误报 stale 而停在「已创建但未切换」。
    let mut write_guard = backend
        .scheduler
        .lock_write(&repo_key(&root), internal_request_id(), current.generation)
        .await
        .map_err(|error| attach_generation(backend, &root, remote_timeout(error)))?;

    let (program, args) = create_branch_at_command(&git.path, &root, name, &start);
    let create_output = match write_guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await
    {
        Ok(output) => output,
        Err(error) => {
            let next_generation = write_guard.finish();
            return Err(remote_timeout(error).with_generation(next_generation));
        }
    };
    if create_output.exit_code != 0 {
        let next_generation = write_guard.finish();
        let text = output_text(&create_output);
        if text.to_ascii_lowercase().contains("already exists") || text.contains("已经存在") {
            return Err(duplicate_branch().with_generation(next_generation));
        }
        return Err(finish_remote(
            "branch_failed",
            &ScheduledOutput {
                output: create_output,
                generation: next_generation,
            },
            "没有创建分支。",
        ));
    }

    if checkout {
        let (switch_program, switch_args) = switch_command(&git.path, &root, name);
        match write_guard
            .run(CommandSpec {
                program: switch_program,
                args: switch_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            })
            .await
        {
            Ok(output) if output.exit_code == 0 => {}
            Ok(output) => {
                let next_generation = write_guard.finish();
                let error = finish_remote(
                    "switch_failed",
                    &ScheduledOutput {
                        output,
                        generation: next_generation,
                    },
                    "没有切换分支，工作区保持原样。",
                );
                return Err(AppError::new(
                    error.code,
                    format!("分支 {name} 已创建，但没有切换过去：{}", error.message),
                )
                .with_generation(error.generation.unwrap_or(next_generation)));
            }
            Err(error) => {
                let next_generation = write_guard.finish();
                let error = remote_timeout(error);
                return Err(AppError::new(
                    error.code,
                    format!("分支 {name} 已创建，但没有切换过去：{}", error.message),
                )
                .with_generation(next_generation));
            }
        }
    }

    let next_generation = write_guard.finish();
    settle_read!(backend, &root, next_generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })
}

/// 新建分支并放进新的附属工作区（`git worktree add -b`）。
///
/// - 分支名、起点与「新建分支」同一套校验；分支已存在时拒绝；
/// - 目标是 `parent/directory`：父目录必须已存在，目标本身必须不存在，绝不覆盖已有文件；
/// - 当前工作区不切换、不动未提交改动；新工作区由界面按普通「打开仓库」打开。
#[allow(clippy::too_many_arguments)]
pub async fn create_worktree(
    backend: &Backend,
    path: &str,
    name: &str,
    start: &str,
    parent: &str,
    directory: &str,
    generation: u64,
    request_id: u64,
) -> Result<CreatedWorktree, AppError> {
    create_worktree_with_mode(
        backend,
        path,
        WorktreeCreateMode::NewBranch,
        Some(name),
        start,
        parent,
        directory,
        generation,
        request_id,
    )
    .await
}

/// R6：支持新建分支（`new-branch`）、检出已有本地分支（`existing-branch`）与游离提交（`detach`）三种模式创建附属工作区。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn create_worktree_with_mode(
    backend: &Backend,
    path: &str,
    mode: WorktreeCreateMode,
    name: Option<&str>,
    start: &str,
    parent: &str,
    directory: &str,
    generation: u64,
    request_id: u64,
) -> Result<CreatedWorktree, AppError> {
    let root = repo_root(path)?;
    validate_worktree_directory(directory)?;
    let parent = canonical_existing(&validate_input_path(parent)?)?;
    ensure_directory(&parent)?;
    let target = parent.join(directory.trim());
    if target.exists() {
        return Err(AppError::new(
            "worktree_destination",
            format!("目标目录已经存在，未创建工作区，也没有覆盖任何内容。{}", target.display()),
        )
        .with_generation(generation));
    }
    let _guard = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    let git = require_git(backend).await?;

    let (program, args, result_branch, detached, write_generation) = match mode {
        WorktreeCreateMode::NewBranch => {
            let branch_name = name.map(str::trim).unwrap_or("");
            validate_branch_input(branch_name)?;
            ensure_branch_format(backend, &root, &git.path, branch_name, generation, request_id)
                .await?;
            let current =
                load_branch_state(backend, &root, generation, internal_request_id()).await?;
            if current
                .branches
                .iter()
                .any(|branch| !branch.remote && branch.name == branch_name)
            {
                return Err(duplicate_branch().with_generation(current.generation));
            }
            let start = validate_start_point(&current, start)?;
            let (program, args) =
                worktree_add_command(&git.path, &root, branch_name, &target, &start);
            (program, args, branch_name.to_string(), false, current.generation)
        }
        WorktreeCreateMode::ExistingBranch => {
            let branch_name = name
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| start.trim());
            validate_branch_input(branch_name)?;
            let current = load_branch_state(backend, &root, generation, request_id).await?;
            let Some(branch) = current
                .branches
                .iter()
                .find(|branch| !branch.remote && branch.name == branch_name)
            else {
                return Err(AppError::new(
                    "branch_missing",
                    format!("找不到本地分支 {branch_name}，未创建工作区。"),
                )
                .with_generation(current.generation));
            };
            if let Some(occupied) = &branch.worktree {
                return Err(AppError::new(
                    "worktree_branch_in_use",
                    format!("分支 {branch_name} 已在工作区 {occupied} 中检出，不能重复检出，未创建工作区。"),
                )
                .with_generation(current.generation));
            }
            let (program, args) =
                worktree_add_existing_command(&git.path, &root, &target, branch_name);
            (program, args, branch_name.to_string(), false, current.generation)
        }
        WorktreeCreateMode::Detach => {
            let commit_input = start.trim();
            if commit_input.is_empty()
                || commit_input.starts_with('-')
                || commit_input
                    .chars()
                    .any(|ch| ch.is_whitespace() || ch.is_control())
            {
                return Err(AppError::new(
                    "branch_start_invalid",
                    "游离工作区的目标提交标识无效，未创建工作区。",
                )
                .with_generation(generation));
            }
            let (rev_program, rev_args) =
                rev_parse_command(&git.path, &root, &format!("{commit_input}^{{commit}}"));
            let verified = run_git(
                backend,
                &repo_key(&root),
                JobKind::Read,
                request_id,
                rev_program,
                rev_args,
                Some(generation),
            )
            .await?;
            if verified.output.exit_code != 0 {
                return Err(AppError::new(
                    "branch_start_invalid",
                    "目标提交不存在或不是有效提交，未创建工作区。",
                )
                .with_generation(verified.generation));
            }
            let oid = String::from_utf8_lossy(&verified.output.stdout)
                .trim()
                .to_ascii_lowercase();
            let (program, args) =
                worktree_add_detach_command(&git.path, &root, &target, &oid);
            (program, args, String::new(), true, verified.generation)
        }
    };

    let scheduled = write_repo(
        backend,
        &root,
        write_generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        let text = output_text(&scheduled.output);
        let lower = text.to_ascii_lowercase();
        if lower.contains("already checked out") || lower.contains("already used by worktree") {
            return Err(AppError::new(
                "worktree_branch_in_use",
                "目标分支已被其他工作区检出，未创建工作区。",
            )
            .with_generation(scheduled.generation));
        }
        if lower.contains("already exists") || text.contains("已经存在") {
            return Err(AppError::new(
                "worktree_exists",
                "分支或目标目录已经存在，未创建工作区。",
            )
            .with_generation(scheduled.generation));
        }
        return Err(git_failure("worktree_add_failed", &scheduled.output, "没有创建工作区。")
            .with_generation(scheduled.generation));
    }
    let created = canonical_existing(&target).map_err(|_| {
        AppError::new(
            "worktree_add_failed",
            format!("Git 已结束，但没有找到新工作区：{}", target.display()),
        )
        .with_generation(scheduled.generation)
    })?;
    Ok(CreatedWorktree {
        path: repo_key(&created),
        branch: result_branch,
        detached,
        generation: scheduled.generation,
    })
}

/// 新工作区的目录名：只是一段名称，不能带路径分隔符，也不能是 `.`、`..` 或以 `-` 开头。
fn validate_worktree_directory(directory: &str) -> Result<(), AppError> {
    let name = directory.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.starts_with('-')
        || name.len() > 255
        || name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return Err(AppError::new(
            "worktree_directory",
            "工作区目录名无效：只填一段名称，不要包含路径分隔符或特殊字符。未创建工作区。",
        ));
    }
    Ok(())
}

/// 起点：已知分支名原样使用；否则必须是 7–40 位十六进制提交标识。
fn validate_start_point(state: &BranchState, start: &str) -> Result<String, AppError> {
    let start = start.trim();
    if state.branches.iter().any(|branch| branch.name == start) {
        return Ok(start.to_string());
    }
    let hex = start.len() >= 7 && start.len() <= 40 && start.chars().all(|c| c.is_ascii_hexdigit());
    if hex {
        return Ok(start.to_ascii_lowercase());
    }
    Err(AppError::new(
        "branch_start_invalid",
        "新分支的起点必须是已有分支或提交标识，未创建分支。",
    )
    .with_generation(state.generation))
}

/// 重命名本地分支。目标名称按创建分支的同一套规则校验；目标已存在、分支正被其他工作区使用时拒绝。
pub async fn rename_branch(
    backend: &Backend,
    path: &str,
    old: &str,
    new: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    validate_branch_input(old)?;
    validate_branch_input(new)?;
    let git = require_git(backend).await?;
    ensure_branch_format(backend, &root, &git.path, new, generation, request_id).await?;
    let current = load_branch_state(backend, &root, generation, internal_request_id()).await?;
    let Some(branch) = current
        .branches
        .iter()
        .find(|branch| !branch.remote && branch.name == old)
    else {
        return Err(
            AppError::new("branch_missing", "没有这个本地分支，未重命名。")
                .with_generation(current.generation),
        );
    };
    if let Some(worktree) = &branch.worktree {
        if !branch.current && !same_worktree(worktree, &root) {
            return Err(AppError::new(
                "branch_worktree",
                format!("该分支正被其他工作区使用，未重命名。工作区路径：{worktree}"),
            )
            .with_generation(current.generation));
        }
    }
    if old == new {
        return Ok(current);
    }
    if current
        .branches
        .iter()
        .any(|branch| !branch.remote && branch.name == new)
    {
        return Err(duplicate_branch().with_generation(current.generation));
    }
    let (program, args) = rename_branch_command(&git.path, &root, old, new);
    let scheduled = write_repo(
        backend,
        &root,
        current.generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote(
            "branch_rename_failed",
            &scheduled,
            "没有重命名分支。",
        ));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })
}

/// 远程分支的短名已被另一个跟踪别处的本地分支占用（例如 upstream/main 与跟踪 origin/main 的 main）：
/// 用新的本地名检出并跟踪它。名称已存在时由 Git 拒绝，不覆盖任何分支。
pub async fn track_remote_as(
    backend: &Backend,
    path: &str,
    remote_branch: &str,
    local: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    validate_branch_input(remote_branch)?;
    validate_branch_input(local)?;
    let git = require_git(backend).await?;
    ensure_branch_format(backend, &root, &git.path, local, generation, request_id).await?;
    let current = load_branch_state(backend, &root, generation, internal_request_id()).await?;
    if !current
        .branches
        .iter()
        .any(|branch| branch.remote && branch.name == remote_branch)
    {
        return Err(AppError::new("branch_missing", "没有这个远程分支，未切换。")
            .with_generation(current.generation));
    }
    if current
        .branches
        .iter()
        .any(|branch| !branch.remote && branch.name == local)
    {
        return Err(duplicate_branch().with_generation(current.generation));
    }
    let (program, args) = switch_track_as_command(&git.path, &root, local, remote_branch);
    let scheduled = write_repo(
        backend,
        &root,
        current.generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote(
            "switch_failed",
            &scheduled,
            "没有切换，HEAD 和工作区保持原样。",
        ));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })
}

pub async fn switch_branch(
    backend: &Backend,
    path: &str,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    validate_branch_input(name)?;
    let git = require_git(backend).await?;
    let current = load_branch_state(backend, &root, generation, request_id).await?;
    let (program, args) = match switch_plan(&current.branches, name) {
        SwitchPlan::Local(local) => switch_command(&git.path, &root, &local),
        SwitchPlan::Track(remote) => switch_track_command(&git.path, &root, &remote),
        SwitchPlan::UpstreamMismatch { local, selected } => {
            return Err(AppError::new(
                "branch_upstream_mismatch",
                format!(
                    "本地分支 {local} 已占用这个短名，但它的上游不是 {selected}。没有切换，HEAD 和工作区保持原样。"
                ),
            )
            .with_generation(current.generation));
        }
        SwitchPlan::Missing => {
            return Err(AppError::new("branch_missing", "没有这个分支，未切换。"));
        }
    };
    let scheduled = write_repo(
        backend,
        &root,
        current.generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_remote(
            "switch_failed",
            &scheduled,
            "没有切换分支，工作区保持原样。",
        ));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })
}

/// R1：在单写锁内完成「暂存工作区改动 → 切换分支 → 可选带回改动（Apply）」。
///
/// - 切分支失败时保留刚创建的储藏并在错误说明中给出 `stash_oid`，绝不静默丢弃用户改动；
/// - `mode == "apply"` 发生冲突时保留原储藏记录并返回冲突路径，交由既有冲突处理流程解决；
/// - 拦截进行中操作（合并/变基/拣选/还原/bisect/冲突）、`index.lock` 与过期 generation。
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub async fn switch_branch_with_stash(
    backend: &Backend,
    path: &str,
    name: &str,
    track_as_name: Option<&str>,
    mode: &str,
    include_untracked: bool,
    generation: u64,
    request_id: u64,
) -> Result<SwitchWithStashResult, AppError> {
    let root = repo_root(path)?;
    validate_branch_input(name)?;
    let track_as = match track_as_name.map(str::trim).filter(|value| !value.is_empty()) {
        Some(local) => {
            validate_branch_input(local)?;
            Some(local.to_string())
        }
        None => None,
    };
    let mode = match mode.trim() {
        "keep" => "keep",
        "apply" => "apply",
        _ => {
            return Err(AppError::new(
                "invalid_mode",
                "无效的暂存并切换模式，仅支持 keep 或 apply，未修改仓库。",
            ));
        }
    };
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    let outcome = switch_with_stash_in_guard(
        &mut guard,
        &git.path,
        &root,
        name,
        track_as.as_deref(),
        mode,
        include_untracked,
    )
    .await;
    let generation = guard.finish();
    let switched = outcome.map_err(|error| attach_error_generation(error, generation))?;
    let branch_state = settle_read!(backend, &root, generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })?;
    let snapshot = branch_state.snapshot.clone();
    Ok(SwitchWithStashResult {
        generation: branch_state.generation,
        branch_state,
        snapshot,
        stash_oid: switched.stash_oid,
        mode: mode.to_string(),
        applied: switched.applied,
        kept: true,
        conflicted: switched.conflicted,
        conflict_paths: switched.conflict_paths,
        note: switched.note,
    })
}

struct SwitchWithStashOutcome {
    stash_oid: String,
    applied: bool,
    conflicted: bool,
    conflict_paths: Vec<String>,
    note: String,
}

async fn status_in_guard_sync(
    guard: &mut WriteGuard<'_, crate::git::runner::RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<StatusSnapshot, AppError> {
    let (program, args) = status_command(git, root);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "status_failed",
            &output,
            "无法读取工作区状态，未修改仓库。",
        ));
    }
    parse_status(&output.stdout)
}

async fn branches_in_guard_sync(
    guard: &mut WriteGuard<'_, crate::git::runner::RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Vec<BranchRecord>, AppError> {
    let (program, args) = branch_list_command(git, root);
    let output = guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "branch_list_failed",
            &output,
            "无法读取分支列表，未切换分支。",
        ));
    }
    Ok(parse_branches(&output.stdout)?.branches)
}

fn operation_display_name(operation: &str) -> &'static str {
    match operation {
        "merge" => "合并",
        "rebase" => "变基",
        "cherry-pick" => "拣选",
        "revert" => "还原",
        "bisect" => "二分排查（bisect）",
        "squash" => "压缩合并",
        "unmerged" => "未解决冲突",
        _ => "进行中操作",
    }
}

#[allow(clippy::too_many_arguments)]
async fn switch_with_stash_in_guard(
    guard: &mut WriteGuard<'_, crate::git::runner::RealRunner>,
    git: &Path,
    root: &Path,
    name: &str,
    track_as: Option<&str>,
    mode: &str,
    include_untracked: bool,
) -> Result<SwitchWithStashOutcome, AppError> {
    ensure_no_index_lock(root)?;
    let snapshot = status_in_guard_sync(guard, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation != "none" {
        return Err(AppError::new(
            "switch_blocked_operation",
            format!(
                "仓库正在进行{}，不能暂存并切换分支。请先完成或中止当前操作，工作区保持原样。",
                operation_display_name(&operation)
            ),
        ));
    }
    if snapshot.files.iter().any(|file| file.unmerged) {
        return Err(AppError::new(
            "switch_blocked_operation",
            "工作区存在未解决的冲突，不能暂存并切换分支。请先解决冲突。",
        ));
    }
    if snapshot.branch.unborn {
        return Err(AppError::new(
            "stash_empty",
            "当前分支还没有任何提交，无法创建储藏，未切换分支。",
        ));
    }

    let branches = branches_in_guard_sync(guard, git, root).await?;
    let (switch_cmd, target_label) = if let Some(local) = track_as {
        let (check_prog, check_args) = check_branch_command(git, root, local);
        let checked = guard
            .run(CommandSpec {
                program: check_prog,
                args: check_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: false,
            })
            .await?;
        if checked.exit_code != 0 {
            return Err(AppError::new(
                "branch_invalid",
                "本地分支名称不符合 Git 规则，未创建储藏或切换分支。",
            ));
        }
        if !branches
            .iter()
            .any(|branch| branch.remote && branch.name == name)
        {
            return Err(AppError::new("branch_missing", "没有这个远程分支，未切换。"));
        }
        if branches
            .iter()
            .any(|branch| !branch.remote && branch.name == local)
        {
            return Err(duplicate_branch());
        }
        (
            switch_track_as_command(git, root, local, name),
            local.to_string(),
        )
    } else {
        match switch_plan(&branches, name) {
            SwitchPlan::Local(local) => {
                if !snapshot.branch.detached
                    && snapshot.branch.name.as_deref() == Some(local.as_str())
                {
                    return Err(AppError::new(
                        "branch_same",
                        "当前已经位于该分支，未创建储藏或切换。",
                    ));
                }
                (switch_command(git, root, &local), local)
            }
            SwitchPlan::Track(remote) => {
                (switch_track_command(git, root, &remote), remote)
            }
            SwitchPlan::UpstreamMismatch { local, selected } => {
                return Err(AppError::new(
                    "branch_upstream_mismatch",
                    format!(
                        "本地分支 {local} 已占用这个短名，但它的上游不是 {selected}。没有切换，HEAD 和工作区保持原样。"
                    ),
                ));
            }
            SwitchPlan::Missing => {
                return Err(AppError::new("branch_missing", "没有这个分支，未切换。"));
            }
        }
    };

    let has_tracked = snapshot
        .files
        .iter()
        .any(|file| !file.untracked && !file.unmerged);
    let has_untracked = snapshot.files.iter().any(|file| file.untracked);
    if !has_tracked && !(include_untracked && has_untracked) {
        return Err(AppError::new(
            "stash_empty",
            "工作区没有可暂存的改动，无需暂存并切换。",
        ));
    }

    let (list_prog, list_args) = stash_list_command(git, root);
    let before_list = guard
        .run(CommandSpec {
            program: list_prog,
            args: list_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    let before_top = if before_list.exit_code == 0 {
        parse_stash_list(&before_list.stdout)?
            .first()
            .map(|record| record.oid.clone())
    } else {
        None
    };

    let stash_message = format!("twiglane: 切换至 {target_label} 前暂存");
    let (push_prog, push_args) = stash_push_options_command(
        git,
        root,
        include_untracked,
        false,
        false,
        Some(&stash_message),
        &[],
    );
    let pushed = guard
        .run(CommandSpec {
            program: push_prog,
            args: push_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await?;
    if pushed.exit_code != 0 {
        let lower = output_text(&pushed).to_ascii_lowercase();
        if lower.contains("no local changes") {
            return Err(AppError::new(
                "stash_empty",
                "工作区没有可暂存的改动，未切换分支。",
            ));
        }
        return Err(git_failure(
            "stash_failed",
            &pushed,
            "暂存工作区改动失败，未切换分支，工作区保持原样。",
        ));
    }

    let (list_prog, list_args) = stash_list_command(git, root);
    let after_list = guard
        .run(CommandSpec {
            program: list_prog,
            args: list_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if after_list.exit_code != 0 {
        return Err(git_failure(
            "stash_failed",
            &after_list,
            "暂存已执行，但无法核验新储藏记录，已中止切换分支。",
        ));
    }
    let records = parse_stash_list(&after_list.stdout)?;
    let stash_oid = match records.first() {
        Some(top) if before_top.as_deref() != Some(top.oid.as_str()) => top.oid.clone(),
        _ => {
            return Err(AppError::new(
                "stash_failed",
                "暂存命令已结束，但没有生成新的储藏记录，未切换分支。",
            ));
        }
    };

    let (switch_prog, switch_args) = switch_cmd;
    let switched = guard
        .run(CommandSpec {
            program: switch_prog,
            args: switch_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await?;
    if switched.exit_code != 0 {
        let detail = git_failure("switch_failed", &switched, "").message;
        let reason = if detail.is_empty() {
            String::new()
        } else {
            format!("原因：{detail}")
        };
        return Err(AppError::new(
            "switch_after_stash_failed",
            format!(
                "切换至分支 {target_label} 失败，已保留刚创建的储藏 {stash_oid}，你的改动没有丢失。{reason}"
            ),
        ));
    }

    if mode == "keep" {
        return Ok(SwitchWithStashOutcome {
            stash_oid,
            applied: false,
            conflicted: false,
            conflict_paths: Vec::new(),
            note: format!("已暂存未提交改动并切换到分支 {target_label}，改动保留在临时保存中。"),
        });
    }

    let before_apply = status_in_guard_sync(guard, git, root).await?;
    let before_unmerged: HashSet<String> = before_apply
        .files
        .iter()
        .filter(|file| file.unmerged)
        .map(|file| file.path.clone())
        .collect();
    let (apply_prog, apply_args) = stash_apply_command(git, root, &stash_oid);
    let applied = guard
        .run(CommandSpec {
            program: apply_prog,
            args: apply_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await?;

    let after_apply = status_in_guard_sync(guard, git, root).await?;
    let conflict_paths: Vec<String> = after_apply
        .files
        .iter()
        .filter(|file| file.unmerged && !before_unmerged.contains(&file.path))
        .map(|file| file.path.clone())
        .collect();

    let (verify_prog, verify_args) = stash_list_command(git, root);
    let verify_list = guard
        .run(CommandSpec {
            program: verify_prog,
            args: verify_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if verify_list.exit_code != 0
        || !parse_stash_list(&verify_list.stdout)?
            .iter()
            .any(|record| record.oid == stash_oid)
    {
        return Err(AppError::new(
            "stash_lost",
            "已切换分支并尝试带回改动，但未能再核对到原储藏记录。请刷新后核对工作区。",
        ));
    }

    if !conflict_paths.is_empty() {
        return Ok(SwitchWithStashOutcome {
            stash_oid,
            applied: true,
            conflicted: true,
            conflict_paths,
            note: format!(
                "已切换到分支 {target_label} 并尝试带回改动，但产生冲突；原储藏记录已保留。请在改动视图处理冲突文件。"
            ),
        });
    }

    if applied.exit_code != 0 {
        let detail = git_failure("stash_apply_failed", &applied, "").message;
        return Ok(SwitchWithStashOutcome {
            stash_oid,
            applied: false,
            conflicted: false,
            conflict_paths: Vec::new(),
            note: format!(
                "已切换到分支 {target_label}，但未能自动带回改动（{detail}）。原储藏记录已保留，可在临时保存中手动恢复。"
            ),
        });
    }

    Ok(SwitchWithStashOutcome {
        stash_oid,
        applied: true,
        conflicted: false,
        conflict_paths: Vec::new(),
        note: format!(
            "已暂存改动、切换到分支 {target_label} 并带回工作区；原储藏记录仍保留，需要移除时可在临时保存中删除。"
        ),
    })
}

pub async fn delete_branch(
    backend: &Backend,
    path: &str,
    name: &str,
    confirm_unmerged: bool,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("branch", &repo_key(&root)))?;
    validate_branch_input(name)?;
    let git = require_git(backend).await?;
    let current = load_branch_state(backend, &root, generation, request_id).await?;
    protect_local_delete(&current, &root, name)?;
    let (program, args) = delete_branch_command(&git.path, &root, name, false);
    let scheduled = write_repo(
        backend,
        &root,
        current.generation,
        internal_request_id(),
        program,
        args,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        let text = output_text(&scheduled.output);
        if classify_problem(&text) == Some(crate::git::advice::GitProblem::UnmergedBranch)
            && confirm_unmerged
        {
            let (program, args) = delete_branch_command(&git.path, &root, name, true);
            let forced = write_repo(
                backend,
                &root,
                scheduled.generation,
                internal_request_id(),
                program,
                args,
            )
            .await?;
            if forced.output.exit_code != 0 {
                return Err(finish_remote("delete_failed", &forced, "没有删除分支。"));
            }
            return settle_read!(backend, &root, forced.generation, |current| {
                load_branch_state(backend, &root, current, internal_request_id()).await
            });
        }
        return Err(finish_remote("delete_failed", &scheduled, "没有删除分支。"));
    }
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn delete_remote_branch(
    backend: &Backend,
    path: &str,
    remote: &str,
    name: &str,
    confirm: bool,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<BranchState, AppError> {
    if !confirm {
        return Err(AppError::new(
            "confirm_required",
            "删除远程分支会从远程移除它。尚未确认，未执行。",
        ));
    }
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let _guard = backend
        .actions
        .enter(action_key("sync", &repo_key(&root)))?;
    validate_remote_name(remote)?;
    validate_branch_input(name)?;
    let git = require_git(backend).await?;
    let (program, args) = delete_remote_branch_command(&git.path, &root, remote, name);
    let result = async {
        let scheduled =
            remote_write_repo_env(backend, &root, generation, request_id, program, args, auth).await?;
        if scheduled.output.exit_code != 0 {
            return Err(finish_push(
                "delete_failed",
                &scheduled,
                "没有删除远程分支。",
            ));
        }
        // push 按远程的 fetch refspec 同步本地跟踪引用。
        settle_read!(backend, &root, scheduled.generation, |current| {
            load_branch_state(backend, &root, current, internal_request_id()).await
        }).map_err(sync_readback)
    }.await;
    settle_credential(backend, &root, credential, result).await
}

async fn push_after_commit(
    backend: &Backend,
    root: &Path,
    expected_oid: &str,
    expected_branch: &str,
    generation: u64,
) -> Result<StatusSnapshot, AppError> {
    // 刚提交完写入的 ref/index 可能在 300ms 去抖后触发监视器推进 generation；
    // 只要核对当前 HEAD 与分支仍与刚创建的提交一致，就可以按最新代次继续推送。
    let mut current_gen = generation;
    for attempt in 0..=2 {
        let before = settle_read!(backend, root, current_gen, |gen| {
            snapshot_at(backend, root, gen, internal_request_id()).await
        })?;
        if before.branch.detached
            || before.branch.name.as_deref() != Some(expected_branch)
            || before.branch.head_oid.as_deref() != Some(expected_oid)
        {
            return Err(AppError::new(
                "stale",
                "提交后分支位置已变化，已停止自动推送，请确认后再手动推送。",
            )
            .with_generation(before.generation));
        }
        let result = if before.branch.upstream.is_some() {
            push_with_upstream(backend, root, before.generation, internal_request_id(), Vec::new()).await
        } else {
            publish_to(backend, root, "", before.generation, internal_request_id(), Vec::new()).await
        };
        match result {
            Err(error) if error.code == "stale" && error.sync_effect.is_none() && attempt < 2 => {
                current_gen = error.generation.unwrap_or_else(|| {
                    backend.scheduler.current_generation(&repo_key(root))
                });
            }
            other => return other,
        }
    }
    unreachable!()
}

async fn push_with_upstream(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    auth: Vec<(OsString, OsString)>,
) -> Result<StatusSnapshot, AppError> {
    let before = snapshot_at(backend, root, generation, request_id).await?;
    if before.branch.detached || before.branch.name.is_none() {
        return Err(detached_error());
    }
    let Some(upstream) = before.branch.upstream.clone() else {
        return publish_to(backend, root, "", before.generation, internal_request_id(), auth).await;
    };
    let git = require_git(backend).await?;
    let branch = before.branch.name.clone().unwrap_or_default();
    let (program, args) = if upstream_matches_branch(&upstream, &branch) {
        push_command(&git.path, root)
    } else {
        push_to_upstream_command(&git.path, root)
    };
    let scheduled = remote_write_repo_env(
        backend,
        root,
        before.generation,
        internal_request_id(),
        program,
        args,
        auth,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_push(
            "push_failed",
            &scheduled,
            "推送没有完成，没有强行推送。",
        ));
    }
    backend.remote_checks.note(&repo_key(root), now_ms());
    settle_read!(backend, root, scheduled.generation, |current| snapshot_at(
        backend,
        root,
        current,
        internal_request_id()
    )
    .await).map_err(sync_readback)
}

async fn publish_to(
    backend: &Backend,
    root: &Path,
    remote: &str,
    generation: u64,
    request_id: u64,
    auth: Vec<(OsString, OsString)>,
) -> Result<StatusSnapshot, AppError> {
    let git = require_git(backend).await?;
    let before = snapshot_at(backend, root, generation, request_id).await?;
    if before.branch.unborn {
        return Err(AppError::new("no_commit", "还没有提交，不能发布分支。"));
    }
    if before.branch.detached {
        return Err(detached_error());
    }
    let Some(branch) = before.branch.name.clone() else {
        return Err(detached_error());
    };
    let remote = resolve_remote(backend, root, &git.path, remote, before.generation).await?;
    let (program, args) = publish_command(&git.path, root, &remote, &branch);
    let scheduled = remote_write_repo_env(
        backend,
        root,
        before.generation,
        internal_request_id(),
        program,
        args,
        auth,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_push(
            "publish_failed",
            &scheduled,
            "没有发布分支，也没有强行推送。",
        ));
    }
    backend.remote_checks.note(&repo_key(root), now_ms());
    settle_read!(backend, root, scheduled.generation, |current| snapshot_at(
        backend,
        root,
        current,
        internal_request_id()
    )
    .await).map_err(sync_readback)
}

#[cfg(feature = "agent")]
pub(crate) use push_continuation::{capture_push_destination, resume_pinned_push};

#[cfg(feature = "agent")]
mod push_continuation {
    use super::*;

    fn lock_config(git_dir: &Path) -> std::io::Result<tempfile::TempPath> {
        let path = git_dir.join("config.lock");
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&path)?;
        tempfile::TempPath::try_from_path(path)
    }

    struct PushDestination {
        remote: String,
        remote_ref: String,
        publish: bool,
        digest: String,
        urls: Vec<u8>,
    }

    async fn read_sync_config(
        backend: &Backend,
        root: &Path,
        git: &Path,
        key: &str,
        generation: u64,
    ) -> Result<Vec<String>, AppError> {
        let (program, args) = crate::git::command::config_values_command(git, root, key);
        let read = read_repo(backend, root, generation, internal_request_id(), program, args).await?;
        match read.output.exit_code {
            0 if !read.output.stdout_truncated => String::from_utf8(read.output.stdout)
                .map(|values| values.split_terminator('\0').map(str::to_owned).collect())
                .map_err(|_| AppError::new("push_config_unavailable", "无法读取当前推送配置。")),
            1 if read.output.stdout.is_empty() => Ok(Vec::new()),
            _ => Err(AppError::new("push_config_unavailable", "无法读取当前推送配置。")),
        }
    }

    async fn push_urls(
        backend: &Backend,
        root: &Path,
        git: &Path,
        remote: &str,
        generation: u64,
    ) -> Result<Vec<u8>, AppError> {
        let (program, args) = crate::git::command::push_urls_command(git, root, remote);
        let urls = read_repo(backend, root, generation, internal_request_id(), program, args).await?;
        if urls.output.exit_code != 0 || urls.output.stdout.is_empty() {
            return Err(AppError::new("push_target_missing", "无法读取远程的推送地址。"));
        }
        let count = urls.output.stdout.split(|byte| *byte == b'\n').filter(|line| !line.is_empty()).count();
        if count != 1 {
            return Err(AppError::new("push_target_ambiguous", "这个远程配置了多个推送地址。请选择并单独推送。"));
        }
        Ok(urls.output.stdout)
    }

    async fn tracked_push_ref(
        backend: &Backend,
        root: &Path,
        git: &Path,
        line: &TrackLine,
        remote: &str,
        generation: u64,
    ) -> Result<String, AppError> {
        let branch = &line.track.name;
        let local_ref = format!("refs/heads/{branch}");
        let unsupported = || AppError::new("push_target_ambiguous", "当前 Git 推送配置没有唯一的单分支目标。请单独推送。");
        let mapping = read_sync_config(backend, root, git, &format!("remote.{remote}.push"), generation).await?;
        match mapping.as_slice() {
            [] => {}
            [spec] => {
                let (source, target) = spec.split_once(':').unwrap_or((spec, spec));
                if source != branch && source != local_ref {
                    return Err(unsupported());
                }
                let target = if target.starts_with("refs/") { target.to_owned() } else { format!("refs/heads/{target}") };
                validate_remote_ref(&target).map_err(|_| unsupported())?;
                return Ok(target);
            }
            _ => return Err(unsupported()),
        }
        let raw_mode = read_sync_config(backend, root, git, "push.default", generation).await?;
        let mode = if line.remote_ref != local_ref { "upstream" } else {
            raw_mode.last().map_or("simple", String::as_str)
        };
        match mode {
            "simple" | "current" => Ok(local_ref),
            "upstream" | "tracking" if remote == line.remote => Ok(line.remote_ref.clone()),
            _ => Err(unsupported()),
        }
    }

    async fn resolve_push_destination(
        backend: &Backend,
        root: &Path,
        git: &Path,
        branch: &str,
        generation: u64,
    ) -> Result<PushDestination, AppError> {
        validate_branch_input(branch)?;
        let (branches, generation) =
            read_tracking(backend, root, git, generation, internal_request_id()).await?;
        let tracked = branches.into_iter().find(|line| {
            line.track.name == branch && line.track.upstream.is_some()
        });
        let publish = tracked.is_none();
        let (remote, remote_ref) = match tracked {
            Some(line) => {
                let remote = line.push_remote.clone();
                validate_remote_name(&remote)?;
                let mirror = read_sync_config(backend, root, git, &format!("remote.{remote}.mirror"), generation).await?;
                if mirror.last().is_some_and(|value| !matches!(value.to_ascii_lowercase().as_str(), "false" | "no" | "off" | "0")) {
                    return Err(AppError::new("push_target_ambiguous", "镜像远程可能推送多个引用。请核对远程后单独推送。"));
                }
                let target = tracked_push_ref(backend, root, git, &line, &remote, generation).await?;
                (remote, target)
            }
            None => (
                resolve_remote(backend, root, git, "", generation).await?,
                format!("refs/heads/{branch}"),
            ),
        };
        validate_remote_name(&remote)?;
        validate_remote_ref(&remote_ref)?;
        let urls = push_urls(backend, root, git, &remote, generation).await?;
        let mut digest = Sha256::new();
        digest.update(b"twiglane-push-destination/v1\0");
        digest.update([u8::from(publish)]);
        for field in [branch.as_bytes(), remote.as_bytes(), remote_ref.as_bytes(), &urls] {
            digest.update((field.len() as u64).to_be_bytes());
            digest.update(field);
        }
        Ok(PushDestination {
            remote,
            remote_ref,
            publish,
            digest: format!("{:x}", digest.finalize()),
            urls,
        })
    }

    pub(crate) async fn capture_push_destination(
        backend: &Backend,
        root: &Path,
        branch: Option<&str>,
        generation: u64,
    ) -> Result<String, AppError> {
        let branch = branch.ok_or_else(detached_error)?;
        let git = require_git(backend).await?;
        Ok(resolve_push_destination(backend, root, &git.path, branch, generation).await?.digest)
    }

    pub(crate) async fn resume_pinned_push(
        backend: &Backend,
        root: &Path,
        git_dir: &Path,
        branch: &str,
        oid: &str,
        expected: &str,
        generation: u64,
    ) -> Result<StatusSnapshot, AppError> {
        let changed = || AppError::new(
            "push_target_changed",
            "原推送目标已变化。请恢复提交时的远程地址和上游分支后再重试。",
        );
        let key = repo_key(root);
        let _guard = backend.actions.enter(action_key("sync", &key))?;
        let git = require_git(backend).await?;
        let destination = resolve_push_destination(backend, root, &git.path, branch, generation)
            .await
            .map_err(|_| changed())?;
        if destination.digest != expected {
            return Err(changed());
        }
        if push_urls(backend, root, &git.path, &destination.remote, generation)
            .await
            .map_err(|_| changed())? != destination.urls
        {
            return Err(changed());
        }
        let (program, args) = crate::git::command::push_continuation_command(
            &git.path, root, &destination.remote, oid, &destination.remote_ref,
        );
        let scheduled =
            remote_write_repo(backend, root, generation, internal_request_id(), program, args).await?;
        if scheduled.output.exit_code != 0 {
            if push_ref_updated(&scheduled.output) {
                return Err(tracking_unfinished(scheduled.generation));
            }
            return Err(finish_push("push_failed", &scheduled, "推送没有完成，没有强行推送。"));
        }
        backend.remote_checks.note(&key, now_ms());
        let after = settle_read!(backend, root, scheduled.generation, |current| snapshot_at(
            backend, root, current, internal_request_id()
        ).await)
        .map_err(|error| {
            if destination.publish { tracking_unfinished(error.generation.unwrap_or(scheduled.generation)) }
            else { sync_readback(error) }
        })?;
        if !destination.publish {
            return Ok(after);
        }
        if after.branch.name.as_deref() != Some(branch) || after.branch.head_oid.as_deref() != Some(oid) {
            return Err(tracking_unfinished(after.generation));
        }
        let linked_generation = establish_published_upstream(
            backend, root, &git.path, git_dir, &destination, &after,
        ).await?;
        settle_read!(backend, root, linked_generation, |current| snapshot_at(
            backend, root, current, internal_request_id()
        ).await)
        .map_err(sync_readback)
    }

    /// A narrow fetch refspec may not create refs/remotes/<remote>/<branch>.
    /// Use Git to prepare both branch settings and publish them under its
    /// normal config lock without requiring that tracking ref.
    async fn establish_published_upstream(
        backend: &Backend,
        root: &Path,
        git: &Path,
        git_dir: &Path,
        destination: &PushDestination,
        pushed: &StatusSnapshot,
    ) -> Result<u64, AppError> {
        let generation = pushed.generation;
        let unfinished = || tracking_unfinished(generation);
        let branch = pushed.branch.name.as_deref().ok_or_else(unfinished)?;
        let remote_key = format!("branch.{branch}.remote");
        let merge_key = format!("branch.{branch}.merge");
        let draft = lock_config(git_dir).map_err(|_| unfinished())?;
        let remote = read_sync_config(backend, root, git, &remote_key, generation).await.map_err(|_| unfinished())?;
        let merge = read_sync_config(backend, root, git, &merge_key, generation).await.map_err(|_| unfinished())?;
        if remote == [destination.remote.as_str()] && merge == [destination.remote_ref.as_str()] {
            return Ok(generation);
        }
        if !remote.is_empty() || !merge.is_empty() {
            return Err(unfinished());
        }

        let config = git_dir.join("config");
        let metadata = fs::symlink_metadata(&config).map_err(|_| unfinished())?;
        if !metadata.is_file() {
            return Err(unfinished());
        }
        let before = fs::read(&config).map_err(|_| unfinished())?;
        fs::write(&draft, &before).map_err(|_| unfinished())?;
        for (key, value) in [(&remote_key, &destination.remote), (&merge_key, &destination.remote_ref)] {
            let (program, args) = crate::git::command::set_config_in_file_command(git, root, &draft, key, value);
            let edit = read_repo(backend, root, generation, internal_request_id(), program, args)
                .await
                .map_err(|_| unfinished())?;
            if edit.output.exit_code != 0 {
                return Err(unfinished());
            }
        }
        let prepared = fs::OpenOptions::new().write(true).open(&draft).map_err(|_| unfinished())?;
        prepared.set_permissions(metadata.permissions()).map_err(|_| unfinished())?;
        prepared.sync_all().map_err(|_| unfinished())?;
        drop(prepared);
        if !read_sync_config(backend, root, git, &remote_key, generation).await.map_err(|_| unfinished())?.is_empty()
            || !read_sync_config(backend, root, git, &merge_key, generation).await.map_err(|_| unfinished())?.is_empty()
        {
            return Err(unfinished());
        }
        let current = snapshot_at(backend, root, generation, internal_request_id()).await.map_err(|_| unfinished())?;
        if current.branch.name != pushed.branch.name
            || current.branch.head_oid != pushed.branch.head_oid
            || !fs::read(&config).is_ok_and(|bytes| bytes == before)
        {
            return Err(unfinished());
        }
        draft.persist(&config).map_err(|_| unfinished())?;
        Ok(backend.scheduler.bump_generation(&repo_key(root)))
    }

    fn tracking_unfinished(generation: u64) -> AppError {
        AppError::new(
            "push_tracking_unfinished",
            "请刷新分支列表并核对上游。如需建立跟踪，请从分支列表设置。",
        )
        .with_generation(generation)
        .after_sync_effect(SyncEffect::Pushed)
    }
}

async fn resolve_remote(
    backend: &Backend,
    root: &Path,
    git: &Path,
    requested: &str,
    generation: u64,
) -> Result<String, AppError> {
    let (pairs, _) = remote_pairs(backend, root, git, generation, internal_request_id()).await?;
    if requested.is_empty() {
        if pairs.iter().any(|remote| remote.name == "origin") {
            return Ok("origin".to_string());
        }
        if pairs.len() == 1 {
            return Ok(pairs[0].name.clone());
        }
        if pairs.is_empty() {
            return Err(AppError::new(
                "no_remote",
                "还没有远程，不能发布。没有推送。",
            ));
        }
        return Err(AppError::new(
            "remote_choice",
            "有多个远程。请指定要发布到的名称。没有推送。",
        ));
    }
    validate_remote_name(requested)?;
    if !pairs.iter().any(|remote| remote.name == requested) {
        return Err(AppError::new("remote_missing", "没有这个远程，没有推送。"));
    }
    Ok(requested.to_string())
}

async fn confirm_remote_url(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    url: &str,
    generation: u64,
) -> Result<(), AppError> {
    let (pairs, _) = remote_pairs(backend, root, git, generation, internal_request_id()).await?;
    let Some(found) = pairs.iter().find(|remote| remote.name == name) else {
        return Err(AppError::new(
            "remote_unverified",
            "Git 没有留下这个远程，请刷新后重试。",
        ));
    };
    if found.fetch != url {
        return Err(AppError::new(
            "remote_unverified",
            format!(
                "远程地址与 Git 记录不一致，未把它当作已更新。当前记录是 {}。",
                redact(&found.fetch)
            ),
        ));
    }
    Ok(())
}

async fn confirm_remote_presence(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    present: bool,
    generation: u64,
) -> Result<(), AppError> {
    let (pairs, _) = remote_pairs(backend, root, git, generation, internal_request_id()).await?;
    if pairs.iter().any(|remote| remote.name == name) != present {
        return Err(AppError::new(
            "remote_unverified",
            "远程配置与预期不一致，未把它当作已更新。请刷新后核对。",
        ));
    }
    Ok(())
}

async fn confirm_push_url(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    url: Option<&str>,
    generation: u64,
) -> Result<(), AppError> {
    let (pairs, _) = remote_pairs(backend, root, git, generation, internal_request_id()).await?;
    let Some(found) = pairs.iter().find(|remote| remote.name == name) else {
        return Err(AppError::new("remote_unverified", "Git 没有留下这个远程，请刷新后重试。"));
    };
    let push = found.push.as_deref().unwrap_or(&found.fetch);
    let ok = match url {
        Some(url) => push == url,
        None => push == found.fetch,
    };
    if !ok {
        return Err(AppError::new(
            "remote_unverified",
            format!("推送地址与 Git 记录不一致，未把它当作已更新。当前记录是 {}。", redact(push)),
        ));
    }
    Ok(())
}

/// `branch.<b>.remote == name` 的本地分支，按名称排序去重。
async fn branches_tracking(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    generation: u64,
) -> Result<(Vec<String>, u64), AppError> {
    let (program, args) = branch_remotes_command(git, root);
    let read = read_repo(backend, root, generation, internal_request_id(), program, args).await?;
    match read.output.exit_code {
        0 => Ok((parse_branch_remotes(&read.output.stdout, name), read.generation)),
        // 没有任何分支配置了上游远程。
        1 => Ok((Vec::new(), read.generation)),
        _ => Err(git_failure("remote_failed", &read.output, "无法读取分支的上游配置。")
            .with_generation(read.generation)),
    }
}

fn parse_branch_remotes(bytes: &[u8], name: &str) -> Vec<String> {
    let text = String::from_utf8_lossy(bytes);
    let mut branches: Vec<String> = text
        .split('\0')
        .filter_map(|record| {
            let (key, value) = record.split_once('\n')?;
            let branch = key.strip_prefix("branch.")?.strip_suffix(".remote")?;
            (value == name && !branch.is_empty()).then(|| branch.to_string())
        })
        .collect();
    branches.sort();
    branches.dedup();
    branches
}

async fn load_remote_state(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<RemoteState, AppError> {
    let git = require_git(backend).await?;
    let (pairs, generation) =
        remote_pairs(backend, root, &git.path, generation, request_id).await?;
    let snapshot = snapshot_at(backend, root, generation, internal_request_id()).await?;
    Ok(RemoteState {
        generation: snapshot.generation,
        remotes: pairs.into_iter().map(RemotePair::present).collect(),
        snapshot,
    })
}

async fn remote_pairs(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(Vec<RemotePair>, u64), AppError> {
    let (program, args) = remote_verbose_command(git, root);
    let scheduled = read_repo(backend, root, generation, request_id, program, args).await?;
    if scheduled.output.exit_code != 0 {
        return Err(
            git_failure("remote_failed", &scheduled.output, "无法读取远程。")
                .with_generation(scheduled.generation),
        );
    }
    let pairs = parse_remote_pairs(&scheduled.output.stdout)?;
    Ok((pairs, scheduled.generation))
}

pub async fn branch_list(backend: &Backend, path: &str, generation: u64, request_id: u64) -> Result<crate::model::BranchListing, AppError> {
    let root = repo_root(path)?;
    let mut listed = load_branch_list(backend, &root, generation, request_id).await?;
    listed.generation = mark_merged(backend, &root, listed.generation, &mut listed.branches, listed.default_branch.as_deref()).await?;
    Ok(listed)
}

async fn load_branch_list(backend: &Backend, root: &Path, generation: u64, request_id: u64) -> Result<crate::model::BranchListing, AppError> {
    let git = require_git(backend).await?;
    let (program, args) = branch_list_command(&git.path, root);
    let listed = read_repo(backend, root, generation, request_id, program, args).await?;
    if listed.output.exit_code != 0 {
        return Err(
            git_failure("branch_failed", &listed.output, "无法读取分支。")
                .with_generation(listed.generation),
        );
    }
    let parsed = parse_branches(&listed.output.stdout)?;
    let mut branches = parsed.branches;
    branches.sort_by(|left, right| {
        right
            .current
            .cmp(&left.current)
            .then(left.remote.cmp(&right.remote))
            .then(left.name.cmp(&right.name))
    });
    let default_branch = choose_default_branch(&branches, &parsed.origin_head);
    let bases = merge_bases(&branches, default_branch.as_deref());
    Ok(crate::model::BranchListing {
        generation: listed.generation,
        branches, default_branch,
        merge_bases: bases.into_iter().map(|(name, _)| name).collect(),
    })
}

async fn load_branch_state(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let listed = load_branch_list(backend, root, generation, request_id).await?;
    let mut branches = listed.branches;
    let default_branch = listed.default_branch;
    let bases = merge_bases(&branches, default_branch.as_deref());
    let generation = mark_merged(backend, root, listed.generation, &mut branches, default_branch.as_deref()).await?;
    let snapshot = snapshot_at(backend, root, generation, internal_request_id()).await?;
    Ok(BranchState {
        generation: snapshot.generation,
        branches,
        snapshot,
        default_branch,
        merge_bases: bases.into_iter().map(|(name, _)| name).collect(),
    })
}

/// 标记「已合入主干」，返回读完后的 generation。
///
/// - 本地分支：本地主干和它的远程对应分支都包含才算（只合进本地主干、还没推上去不算安全）；
/// - 远程分支：看远程主干（例如 origin/main）。MR/PR 在服务器上合并后本地主干往往还没拉取，
///   不能因此把已合入的远程分支说成未合入；没有远程主干时退回本地主干。
///
/// 只是提示：任一条读不出来就整份不标记，不让分支列表失败。
async fn mark_merged(
    backend: &Backend,
    root: &Path,
    generation: u64,
    branches: &mut [BranchRecord],
    default_branch: Option<&str>,
) -> Result<u64, AppError> {
    let bases = merge_bases(branches, default_branch);
    if bases.is_empty() {
        return Ok(generation);
    }
    let git = require_git(backend).await?;
    let mut generation = generation;
    let mut sets: Vec<(bool, HashSet<String>)> = Vec::new();
    for (_, base) in &bases {
        let (program, args) = merged_branches_command(&git.path, root, base);
        let read = read_repo(backend, root, generation, internal_request_id(), program, args).await?;
        generation = read.generation;
        if read.output.exit_code != 0 {
            return Ok(generation);
        }
        let refs: HashSet<String> = String::from_utf8_lossy(&read.output.stdout)
            .lines()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.is_empty())
            .collect();
        sets.push((base.starts_with("refs/remotes/"), refs));
    }
    let mut local_merged: HashSet<String> = sets.first().map(|(_, refs)| refs.clone()).unwrap_or_default();
    for (_, refs) in sets.iter().skip(1) {
        local_merged.retain(|name| refs.contains(name));
    }
    let remote_merged = sets
        .iter()
        .find(|(remote, _)| *remote)
        .or_else(|| sets.first())
        .map(|(_, refs)| refs);
    for branch in branches.iter_mut() {
        let refname = branch_refname(branch);
        branch.merged = !bases.iter().any(|(_, base)| *base == refname)
            && if branch.remote {
                remote_merged.is_some_and(|refs| refs.contains(&refname))
            } else {
                local_merged.contains(&refname)
            };
    }
    Ok(generation)
}

fn branch_refname(branch: &BranchRecord) -> String {
    if branch.remote {
        format!("refs/remotes/{}", branch.name)
    } else {
        format!("refs/heads/{}", branch.name)
    }
}

/// 判定「已合入主干」的基准：本地默认分支，以及它的远程对应分支（优先上游，否则 origin/同名）。
/// 返回（显示名，完整引用名）。
fn merge_bases(branches: &[BranchRecord], default_branch: Option<&str>) -> Vec<(String, String)> {
    let Some(name) = default_branch else {
        return Vec::new();
    };
    let Some(local) = branches.iter().find(|branch| !branch.remote && branch.name == name) else {
        return Vec::new();
    };
    let mut bases = vec![(local.name.clone(), branch_refname(local))];
    let fallback = format!("origin/{name}");
    let remote = local
        .upstream
        .as_deref()
        .and_then(|upstream| branches.iter().find(|branch| branch.remote && branch.name == upstream))
        .or_else(|| branches.iter().find(|branch| branch.remote && branch.name == fallback));
    if let Some(remote) = remote {
        bases.push((remote.name.clone(), branch_refname(remote)));
    }
    bases
}

async fn ensure_branch_format(
    backend: &Backend,
    root: &Path,
    git: &Path,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<(), AppError> {
    let (program, args) = check_branch_command(git, root, name);
    let scheduled = read_repo(backend, root, generation, request_id, program, args).await?;
    if scheduled.output.exit_code != 0 {
        return Err(
            AppError::new("branch_invalid", "分支名称无效，未创建分支。")
                .with_generation(scheduled.generation),
        );
    }
    Ok(())
}

pub(crate) async fn snapshot_at(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let git = require_git(backend).await?;
    let (program, args) = status_command(&git.path, root);
    let scheduled = read_repo(backend, root, generation, request_id, program, args).await?;
    status_from_output(backend, root, &scheduled).await
}

async fn read_repo(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    program: PathBuf,
    args: Vec<std::ffi::OsString>,
) -> Result<ScheduledOutput, AppError> {
    run_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        request_id,
        program,
        args,
        Some(generation),
    )
    .await
}

async fn write_repo(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    program: PathBuf,
    args: Vec<std::ffi::OsString>,
) -> Result<ScheduledOutput, AppError> {
    match run_git(
        backend,
        &repo_key(root),
        JobKind::Write,
        request_id,
        program,
        args,
        Some(generation),
    )
    .await
    {
        Err(error) => Err(attach_generation(backend, root, remote_timeout(error))),
        Ok(scheduled) => Ok(scheduled),
    }
}

/// 访问远程的写入：用户可以在设备卡住（网络、凭据）时取消。取消后远程可能已经收到请求，
/// 本地只按刷新后的实际状态显示，不假设成功或失败。
async fn remote_write_repo(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    program: PathBuf,
    args: Vec<std::ffi::OsString>,
) -> Result<ScheduledOutput, AppError> {
    remote_write_repo_env(backend, root, generation, request_id, program, args, Vec::new()).await
}

/// 带一次性环境变量（认证头）的远程写入。环境变量只给这一个 Git 进程。
pub(crate) async fn remote_write_repo_env(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    program: PathBuf,
    args: Vec<std::ffi::OsString>,
    env: Vec<(OsString, OsString)>,
) -> Result<ScheduledOutput, AppError> {
    match run_remote_git(
        backend,
        &repo_key(root),
        JobKind::Write,
        request_id,
        program,
        args,
        Some(generation),
        env,
    )
    .await
    {
        Err(error) if error.code == "cancelled" => Err(attach_generation(
            backend,
            root,
            AppError::new(
                "cancelled",
                "已取消远程操作。远程可能已经收到部分请求，请以刷新后的状态为准。",
            ),
        )),
        Err(error) => Err(attach_generation(backend, root, remote_timeout(error))),
        Ok(scheduled) => Ok(scheduled),
    }
}

/// 停止这个仓库正在进行的远程操作。
pub fn cancel_remote(backend: &Backend, path: &str) -> Result<(), AppError> {
    let root = repo_root(path)?;
    backend.scheduler.cancel_remote(&repo_key(&root));
    Ok(())
}

/// 把当前分支推送到指定远程的同名分支。用于有多个远程时推送到上游以外的远程；
/// 不强推，也不改变当前分支的上游。
pub async fn push_to_remote(
    backend: &Backend,
    path: &str,
    remote: &str,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let result = push_to_remote_at(backend, &root, &key, remote, generation, request_id, auth).await;
    settle_credential(backend, &root, credential, result).await
}

async fn push_to_remote_at(
    backend: &Backend,
    root: &Path,
    key: &str,
    remote: &str,
    generation: u64,
    request_id: u64,
    auth: Vec<(OsString, OsString)>,
) -> Result<StatusSnapshot, AppError> {
    let root = root.to_path_buf();
    let key = key.to_string();
    let git = require_git(backend).await?;
    let before = snapshot_at(backend, &root, generation, request_id).await?;
    if before.branch.unborn {
        return Err(AppError::new("no_commit", "还没有提交，不能推送。"));
    }
    if before.branch.detached {
        return Err(detached_error());
    }
    let Some(branch) = before.branch.name.clone() else {
        return Err(detached_error());
    };
    validate_branch_input(&branch)?;
    let remote = resolve_remote(backend, &root, &git.path, remote, before.generation).await?;
    let (program, args) = push_to_remote_command(&git.path, &root, &remote, &branch);
    reject_force(&args)?;
    let scheduled = remote_write_repo_env(
        backend,
        &root,
        before.generation,
        internal_request_id(),
        program,
        args,
        auth,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_push(
            "push_failed",
            &scheduled,
            &format!("没有推送到 {remote}，也没有强行推送。"),
        ));
    }
    backend.remote_checks.note(&key, now_ms());
    settle_read!(backend, &root, scheduled.generation, |current| snapshot_at(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await).map_err(sync_readback)
}

/* ------------------------------------------------------------------ *
 * 安全强推：只在用户看过预览并确认后执行，只带 `--force-with-lease=<引用>:<期望值>`。
 * 期望值取自预览时的本地远程跟踪引用；确认时跟踪引用已变（例如又获取过）就不推送，
 * 远程在预览后被别人更新时由 Git 拒绝覆盖（lease_rejected）。其他推送路径仍由 reject_force 拒绝强推。
 * ------------------------------------------------------------------ */

const FORCE_PREVIEW_LIMIT: usize = 100;

struct ForcePlan {
    generation: u64,
    branch: String,
    upstream: String,
    remote: String,
    remote_ref: String,
    expected_oid: String,
    head_oid: String,
}

fn full_oid(text: &str) -> Option<String> {
    let text = text.trim();
    (matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| text.to_ascii_lowercase())
}

async fn load_force_plan(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<ForcePlan, AppError> {
    let before = snapshot_at(backend, root, generation, request_id).await?;
    if before.branch.unborn {
        return Err(AppError::new("no_commit", "还没有提交，不能推送。").with_generation(before.generation));
    }
    if before.branch.detached {
        return Err(detached_error().with_generation(before.generation));
    }
    let Some(branch) = before.branch.name.clone() else {
        return Err(detached_error().with_generation(before.generation));
    };
    validate_branch_input(&branch)?;
    let (lines, generation) = read_tracking(backend, root, git, before.generation, internal_request_id()).await?;
    let line = lines.into_iter().find(|line| line.track.name == branch);
    let Some((line, upstream)) = line.and_then(|line| line.track.upstream.clone().map(|upstream| (line, upstream))) else {
        return Err(AppError::new(
            "no_upstream",
            "当前分支没有上游，不需要强制推送。请直接发布。远程没有改动。",
        )
        .with_generation(generation));
    };
    if line.track.gone {
        return Err(AppError::new(
            "upstream_gone",
            format!("上游 {upstream} 已经不在远程上，不能强制推送。远程没有改动。"),
        )
        .with_generation(generation));
    }
    if line.remote.is_empty() || line.remote == "." {
        return Err(AppError::new(
            "upstream_invalid",
            "上游不是远程分支，不能强制推送。远程没有改动。",
        )
        .with_generation(generation));
    }
    validate_remote_name(&line.remote)?;
    validate_remote_ref(&line.remote_ref)?;
    let (program, args) = unpushed_tips_command(git, root);
    let tips = read_repo(backend, root, generation, internal_request_id(), program, args).await?;
    let text = String::from_utf8_lossy(&tips.output.stdout).into_owned();
    let mut tip_lines = text.lines();
    let head_oid = tip_lines.next().and_then(full_oid);
    let expected_oid = tip_lines.next().and_then(full_oid);
    let (Some(head_oid), Some(expected_oid)) = (head_oid, expected_oid) else {
        return Err(AppError::new(
            "upstream_missing",
            format!("本地没有 {upstream} 的跟踪记录，请先获取更新。远程没有改动。"),
        )
        .with_generation(tips.generation));
    };
    Ok(ForcePlan {
        generation: tips.generation,
        branch,
        upstream,
        remote: line.remote,
        remote_ref: line.remote_ref,
        expected_oid,
        head_oid,
    })
}

async fn read_commit_briefs(
    backend: &Backend,
    root: &Path,
    git: &Path,
    range: &str,
    generation: u64,
) -> Result<(Vec<crate::model::CommitBrief>, bool, u64), AppError> {
    let (program, args) = commit_brief_log_command(git, root, range, FORCE_PREVIEW_LIMIT + 1);
    let read = read_repo(backend, root, generation, internal_request_id(), program, args).await?;
    if read.output.exit_code != 0 {
        return Err(git_failure("history_failed", &read.output, "无法读取提交列表。")
            .with_generation(read.generation));
    }
    let mut commits = parse_commit_briefs(&read.output.stdout);
    let truncated = commits.len() > FORCE_PREVIEW_LIMIT || read.output.stdout_truncated;
    commits.truncate(FORCE_PREVIEW_LIMIT);
    Ok((commits, truncated, read.generation))
}

fn parse_commit_briefs(bytes: &[u8]) -> Vec<crate::model::CommitBrief> {
    String::from_utf8_lossy(bytes)
        .split('\u{1e}')
        .filter_map(|record| {
            let record = record.trim_start_matches(['\n', '\r']);
            let mut fields = record.splitn(4, '\u{1f}');
            let oid = full_oid(fields.next()?)?;
            let author_name = fields.next()?.to_string();
            let authored_at = fields.next()?.trim().parse().unwrap_or(0);
            let summary = fields.next().unwrap_or("").trim_end().to_string();
            Some(crate::model::CommitBrief { oid, summary, author_name, authored_at })
        })
        .collect()
}

/// 只读：强制推送会覆盖哪些远程提交、会推送哪些本地提交，以及确认时使用的期望值。
pub async fn force_push_preview(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::ForcePushPreview, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let plan = load_force_plan(backend, &root, &git.path, generation, request_id).await?;
    if plan.head_oid == plan.expected_oid {
        return Err(AppError::new(
            "nothing_to_push",
            "本地与上游一致，不需要强制推送。",
        )
        .with_generation(plan.generation));
    }
    let (overwritten, overwritten_truncated, generation) = read_commit_briefs(
        backend, &root, &git.path, &format!("{}..{}", plan.head_oid, plan.expected_oid), plan.generation,
    ).await?;
    let (pushing, pushing_truncated, generation) = read_commit_briefs(
        backend, &root, &git.path, &format!("{}..{}", plan.expected_oid, plan.head_oid), generation,
    ).await?;
    Ok(crate::model::ForcePushPreview {
        generation,
        branch: plan.branch,
        upstream: plan.upstream,
        remote: plan.remote,
        remote_ref: plan.remote_ref,
        expected_oid: plan.expected_oid,
        head_oid: plan.head_oid,
        overwritten,
        overwritten_truncated,
        pushing,
        pushing_truncated,
    })
}

/// 确认后的安全强推。`expected_oid` 必须是预览时的上游提交，且仍是当前远程跟踪引用的值；
/// `expected_head` 是预览时的本地 HEAD，给出时本地 HEAD 必须仍是它（推送的提交集合与预览一致）。
pub async fn force_push_with_lease(
    backend: &Backend,
    path: &str,
    expected_oid: &str,
    expected_head: Option<&str>,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<StatusSnapshot, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    let result = force_push_at(backend, &root, &key, expected_oid, expected_head, generation, request_id, auth).await;
    settle_credential(backend, &root, credential, result).await
}

#[allow(clippy::too_many_arguments)]
async fn force_push_at(
    backend: &Backend,
    root: &Path,
    key: &str,
    expected_oid: &str,
    expected_head: Option<&str>,
    generation: u64,
    request_id: u64,
    auth: Vec<(OsString, OsString)>,
) -> Result<StatusSnapshot, AppError> {
    let root = root.to_path_buf();
    let key = key.to_string();
    let Some(expected_oid) = full_oid(expected_oid).filter(|oid| oid == expected_oid) else {
        return Err(AppError::new("force_invalid", "强制推送的期望提交无效，没有推送。"));
    };
    let expected_head = match expected_head {
        None => None,
        Some(head) => match full_oid(head).filter(|oid| oid == head) {
            Some(head) => Some(head),
            None => return Err(AppError::new("force_invalid", "预览时的本地提交无效，没有推送。")),
        },
    };
    let git = require_git(backend).await?;
    let plan = load_force_plan(backend, &root, &git.path, generation, request_id).await?;
    if expected_head.as_ref().is_some_and(|head| head != &plan.head_oid) {
        // 本地 HEAD 在预览后变化（例如在外部终端提交或重置，工作区监视不一定推进代次）：
        // 要推送的提交已不是预览里列出的那些，不推送。
        return Err(AppError::new(
            "stale_preview",
            format!("本地 {} 的提交在预览后已经变化，没有推送。请重新打开强制推送预览核对。", plan.branch),
        )
        .with_generation(plan.generation));
    }
    if plan.expected_oid != expected_oid {
        return Err(AppError::new(
            "stale_preview",
            format!(
                "{} 的跟踪记录在预览后已经变化，没有推送。请重新打开强制推送预览核对。",
                plan.upstream
            ),
        )
        .with_generation(plan.generation));
    }
    if plan.head_oid == plan.expected_oid {
        return Err(AppError::new("nothing_to_push", "本地与上游一致，不需要强制推送。")
            .with_generation(plan.generation));
    }
    let (program, args) = force_push_with_lease_command(
        &git.path, &root, &plan.remote, &plan.remote_ref, &plan.expected_oid, &plan.head_oid,
    );
    require_lease_only(&args, &plan.remote_ref, &plan.expected_oid)?;
    let scheduled =
        remote_write_repo_env(backend, &root, plan.generation, internal_request_id(), program, args, auth).await?;
    if scheduled.output.exit_code != 0 {
        let text = output_text(&scheduled.output);
        let error = finish_push("push_failed", &scheduled, "没有强制推送，远程保持原样。");
        if error.code != "lease_rejected" && text.to_ascii_lowercase().contains("remote rejected") {
            // 平台侧拒绝（例如受保护分支）：附上脱敏后的原文，不重试。
            let detail = crate::redact::redact_error_text(text.trim());
            return Err(AppError::new(
                "push_rejected",
                format!("远程拒绝了强制推送（可能是受保护分支），远程没有被覆盖。 {detail}"),
            )
            .with_generation(scheduled.generation));
        }
        return Err(error);
    }
    backend.remote_checks.note(&key, now_ms());
    settle_read!(backend, &root, scheduled.generation, |current| snapshot_at(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await).map_err(sync_readback)
}

/// 强推命令的运行时自检：只允许一个带期望值的 lease，没有 `--force`、`-f` 或 `+` refspec。
fn require_lease_only(args: &[OsString], remote_ref: &str, expected_oid: &str) -> Result<(), AppError> {
    let lease = format!("--force-with-lease={remote_ref}:{expected_oid}");
    let mut leases = 0;
    for arg in args {
        let text = arg.to_string_lossy();
        if text == lease {
            leases += 1;
        } else if text.starts_with("--force") || text == "-f" || text.starts_with('+') || text.contains(":+") {
            leases = usize::MAX;
            break;
        }
    }
    if leases == 1 {
        Ok(())
    } else {
        Err(AppError::new("force_rejected", "强制推送只允许带期望值的安全模式，没有推送。"))
    }
}

/// 只读：仓库 `pull.rebase` 对应的整合方式，只用于标注。
pub async fn pull_config_hint(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::PullConfigHint, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let (program, args) = pull_rebase_config_command(&git.path, &root);
    let read = read_repo(backend, &root, generation, request_id, program, args).await?;
    let value = String::from_utf8_lossy(&read.output.stdout).trim().to_ascii_lowercase();
    let integration = match (read.output.exit_code, value.as_str()) {
        (0, "true" | "yes" | "on" | "1" | "merges" | "interactive" | "i" | "m") => Some("rebase"),
        (0, "false" | "no" | "off" | "0") => Some("merge"),
        _ => None,
    };
    Ok(crate::model::PullConfigHint {
        generation: read.generation,
        integration: integration.map(str::to_string),
    })
}

/// 一条本地分支的上游跟踪信息（含快进/推送需要的远程名与远程引用名）。
#[derive(Debug, Clone, PartialEq, Eq)]
struct TrackLine {
    track: crate::model::BranchTrack,
    remote: String,
    remote_ref: String,
    #[cfg(feature = "agent")]
    push_remote: String,
}

/// 解析 `ahead 3, behind 2` / `ahead 1` / `behind 4` / `gone` / 空。
fn parse_track(text: &str) -> (u32, u32, bool) {
    let text = text.trim();
    if text == "gone" {
        return (0, 0, true);
    }
    let mut ahead = 0;
    let mut behind = 0;
    for part in text.split(',') {
        let mut words = part.split_whitespace();
        match (words.next(), words.next().and_then(|n| n.parse::<u32>().ok())) {
            (Some("ahead"), Some(n)) => ahead = n,
            (Some("behind"), Some(n)) => behind = n,
            _ => {}
        }
    }
    (ahead, behind, false)
}

fn parse_tracking(bytes: &[u8]) -> Vec<TrackLine> {
    let text = String::from_utf8_lossy(bytes);
    let mut lines = Vec::new();
    for line in text.split('\n') {
        let mut parts = line.split('\u{1f}');
        let Some(name) = parts.next().and_then(|refname| refname.strip_prefix("refs/heads/")) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let upstream = parts.next().unwrap_or("").trim();
        let (ahead, behind, gone) = parse_track(parts.next().unwrap_or(""));
        let remote = parts.next().unwrap_or("").trim().to_string();
        let remote_ref = parts.next().unwrap_or("").trim().to_string();
        #[cfg(feature = "agent")]
        let push_remote = parts.next().unwrap_or("").trim().to_string();
        lines.push(TrackLine {
            track: crate::model::BranchTrack {
                name: name.to_string(),
                upstream: (!upstream.is_empty()).then(|| upstream.to_string()),
                ahead,
                behind,
                gone,
            },
            remote,
            remote_ref,
            #[cfg(feature = "agent")]
            push_remote,
        });
    }
    lines
}

async fn read_tracking(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(Vec<TrackLine>, u64), AppError> {
    let (program, args) = crate::git::command::branch_tracking_command(git, root);
    let read = read_repo(backend, root, generation, request_id, program, args).await?;
    if read.output.exit_code != 0 {
        return Err(git_failure("branch_failed", &read.output, "无法读取分支的上游状态。")
            .with_generation(read.generation));
    }
    Ok((parse_tracking(&read.output.stdout), read.generation))
}

/// 全部本地分支相对上游的领先/落后：只读、不访问远程，一次 `for-each-ref`。
pub async fn branch_tracking(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<crate::model::BranchTracking, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let (lines, generation) = read_tracking(backend, &root, &git.path, generation, request_id).await?;
    Ok(crate::model::BranchTracking {
        generation,
        branches: lines.into_iter().map(|line| line.track).collect(),
    })
}

/// 远程引用名只接受普通的 `refs/heads/...`，拼进 refspec 前排除冒号、通配符与强制前缀。
fn validate_remote_ref(remote_ref: &str) -> Result<(), AppError> {
    let Some(short) = remote_ref.strip_prefix("refs/heads/") else {
        return Err(AppError::new("upstream_invalid", "上游不是普通分支，未执行。"));
    };
    validate_branch_input(short)
        .map_err(|_| AppError::new("upstream_invalid", "上游分支名称无效，未执行。"))
}

fn validate_track_remote(remote: &str) -> Result<(), AppError> {
    if remote == "." {
        return Ok(());
    }
    validate_remote_name(remote)
}

/// 不切换分支地把一个非当前的本地分支快进到上游（`git fetch <remote> <src>:<dst>`）。
/// 不能快进时 Git 拒绝更新，分支保持原样；当前分支走常规拉取，其他工作区检出的分支不碰。
pub async fn update_branch(
    backend: &Backend,
    path: &str,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    validate_branch_input(name)?;
    let git = require_git(backend).await?;
    let current = load_branch_state(backend, &root, generation, request_id).await?;
    let Some(branch) = current.branches.iter().find(|branch| !branch.remote && branch.name == name) else {
        return Err(AppError::new("branch_missing", "没有这个本地分支，未拉取。")
            .with_generation(current.generation));
    };
    if branch.current || current.snapshot.branch.name.as_deref() == Some(name) {
        return Err(AppError::new(
            "branch_current",
            "这是当前分支，请用同步菜单里的「拉取」更新它和工作区。",
        )
        .with_generation(current.generation));
    }
    if let Some(worktree) = &branch.worktree {
        if !same_worktree(worktree, &root) {
            return Err(AppError::new(
                "branch_worktree",
                format!("{name} 正在其他工作区检出，请在那个工作区里拉取。工作区路径：{worktree}"),
            )
            .with_generation(current.generation));
        }
    }
    let (lines, generation) =
        read_tracking(backend, &root, &git.path, current.generation, internal_request_id()).await?;
    let Some(line) = lines.into_iter().find(|line| line.track.name == name) else {
        return Err(AppError::new("branch_missing", "没有这个本地分支，未拉取。").with_generation(generation));
    };
    let Some(upstream) = line.track.upstream.clone() else {
        return Err(AppError::new(
            "no_upstream",
            format!("{name} 没有上游，无法拉取。可以先推送并建立上游。"),
        )
        .with_generation(generation));
    };
    if line.track.gone {
        return Err(AppError::new(
            "upstream_gone",
            format!("{name} 的上游 {upstream} 已经不在远程上，未拉取。"),
        )
        .with_generation(generation));
    }
    validate_track_remote(&line.remote)?;
    validate_remote_ref(&line.remote_ref)?;
    let (program, args) =
        crate::git::command::fetch_into_branch_command(&git.path, &root, &line.remote, &line.remote_ref, name);
    reject_force(&args)?;
    let scheduled = remote_write_repo(backend, &root, generation, internal_request_id(), program, args).await?;
    if scheduled.output.exit_code != 0 {
        let text = output_text(&scheduled.output);
        let lower = text.to_ascii_lowercase();
        if lower.contains("non-fast-forward") || lower.contains("[rejected]") || text.contains("非快进") || text.contains("[已拒绝]") {
            return Err(AppError::new(
                "branch_not_fast_forward",
                format!(
                    "{name} 与 {upstream} 已经分叉（本地领先 {} 个提交），不能快进。分支保持原样；请切换到它后合并或变基。",
                    line.track.ahead
                ),
            )
            .with_generation(scheduled.generation));
        }
        if lower.contains("refusing to fetch into") || lower.contains("checked out at") {
            return Err(AppError::new(
                "branch_worktree",
                format!("{name} 正在某个工作区检出，Git 拒绝直接更新它。请在那个工作区里拉取。"),
            )
            .with_generation(scheduled.generation));
        }
        return Err(finish_remote("pull_failed", &scheduled, "拉取没有完成，分支保持原样。"));
    }
    backend.remote_checks.note(&key, now_ms());
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    }).map_err(sync_readback)
}

/// 不切换分支地推送一个本地分支：有上游时推到上游，没有上游时发布到默认远程并建立跟踪。不强推。
pub async fn push_local_branch(
    backend: &Backend,
    path: &str,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<BranchState, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    validate_branch_input(name)?;
    let git = require_git(backend).await?;
    let (lines, generation) = read_tracking(backend, &root, &git.path, generation, request_id).await?;
    let Some(line) = lines.into_iter().find(|line| line.track.name == name) else {
        return Err(AppError::new("branch_missing", "没有这个本地分支，未推送。").with_generation(generation));
    };
    let (program, args) = match (&line.track.upstream, line.remote.as_str()) {
        (Some(_), remote) if !remote.is_empty() && remote != "." && !line.track.gone => {
            validate_remote_name(remote)?;
            validate_remote_ref(&line.remote_ref)?;
            crate::git::command::push_branch_to_command(&git.path, &root, remote, name, &line.remote_ref)
        }
        _ => {
            let remote = resolve_remote(backend, &root, &git.path, "", generation).await?;
            publish_command(&git.path, &root, &remote, name)
        }
    };
    reject_force(&args)?;
    let scheduled = remote_write_repo(backend, &root, generation, internal_request_id(), program, args).await?;
    if scheduled.output.exit_code != 0 {
        return Err(finish_push(
            "push_failed",
            &scheduled,
            &format!("{name} 没有推送，也没有强行推送。"),
        ));
    }
    backend.remote_checks.note(&key, now_ms());
    settle_read!(backend, &root, scheduled.generation, |current| {
        load_branch_state(backend, &root, current, internal_request_id()).await
    }).map_err(sync_readback)
}

fn attach_generation(backend: &Backend, root: &Path, error: AppError) -> AppError {
    if error.generation.is_some() {
        error
    } else {
        error.with_generation(backend.scheduler.current_generation(&repo_key(root)))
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

fn finish_remote(code: &str, scheduled: &ScheduledOutput, fallback: &str) -> AppError {
    let text = output_text(&scheduled.output);
    let error = if let Some(problem) = classify_problem(&text) {
        let error = problem_error(problem, &text);
        if problem == GitProblem::Auth {
            // 只有 HTTP(S) 地址有可登录的目标；SSH 的 publickey 失败不带目标，界面也不弹登录。
            error.with_auth_target(auth_target_in(&text))
        } else {
            error
        }
    } else {
        git_failure(code, &scheduled.output, fallback)
    };
    error.with_generation(scheduled.generation)
}

pub(super) fn push_ref_updated(output: &ProcessOutput) -> bool {
    // Only Git's porcelain status records prove an effect. '=' is already up
    // to date and '!' is a rejection. The destination is a full refname.
    output.stdout.split(|byte| *byte == b'\n').any(|line| {
        let mut fields = line.splitn(3, |byte| *byte == b'\t');
        matches!(fields.next(), Some(b" " | b"+" | b"-" | b"*"))
            && fields.next().is_some_and(|refspec| {
                refspec
                    .splitn(2, |byte| *byte == b':')
                    .nth(1)
                    .is_some_and(|target| target.starts_with(b"refs/"))
            })
            && fields.next().is_some_and(|summary| !summary.is_empty())
    })
}

pub(crate) fn finish_push(code: &str, scheduled: &ScheduledOutput, fallback: &str) -> AppError {
    if push_ref_updated(&scheduled.output) {
        finish_remote(code, scheduled, "还有远程引用未能更新。")
            .after_sync_effect(SyncEffect::PushRefsUpdated)
    } else if scheduled.output.stdout_truncated {
        finish_remote(code, scheduled, "推送回执不完整。").after_unconfirmed_write()
    } else {
        finish_remote(code, scheduled, fallback)
    }
}

/// 带凭据的同步结果可以带回凭据助手保存结果的说明。
pub(crate) trait CredentialNoted {
    fn set_credential_note(&mut self, note: String);
}

impl CredentialNoted for StatusSnapshot {
    fn set_credential_note(&mut self, note: String) {
        self.credential_note = Some(note);
    }
}

impl CredentialNoted for crate::model::BranchState {
    fn set_credential_note(&mut self, note: String) {
        self.snapshot.credential_note = Some(note);
    }
}

impl CredentialNoted for crate::model::TagState {
    fn set_credential_note(&mut self, note: String) {
        self.snapshot.credential_note = Some(note);
    }
}

/// 带凭据的同步操作收尾：服务器不接受这组凭据时说清楚，并保留认证目标供再次登录；
/// 失败指向另一台主机时（例如推送到多个远程）保留原说明与那台主机，界面改为登录那台主机；
/// 已认证但没有权限（permission）时保留权限码与脱敏原文，不带认证目标、不回到登录窗；
/// 成功且用户选择「记住」时交给系统凭据助手保存（没有配置凭据助手时不保存），结果说明随快照返回。
pub(crate) async fn settle_credential<T: CredentialNoted>(
    backend: &Backend,
    root: &Path,
    credential: Option<&HttpCredential>,
    result: Result<T, AppError>,
) -> Result<T, AppError> {
    let Some(credential) = credential else {
        return result;
    };
    match result {
        Ok(mut value) => {
            if let (true, Some(target)) = (credential.remember, credential.target.as_ref()) {
                let note = match require_git(backend).await {
                    Ok(git) => remember_credential(backend, &git.path, root, &target.origin_url(), credential, None).await,
                    Err(_) => "没有找到 Git，凭据未保存；之后拉取或推送时需要再次输入。".to_string(),
                };
                value.set_credential_note(note);
            }
            Ok(value)
        }
        Err(mut error) if error.code == "permission" => {
            error.auth_target = None;
            Err(error)
        }
        Err(error)
            if error.code == "auth"
                && error.auth_target.is_some()
                && error.auth_target.as_deref() != credential.target.as_ref() =>
        {
            // 这组凭据只对原主机生效；另一台主机需要单独登录，不说成「凭据被拒绝」。
            Err(error)
        }
        Err(error) if error.code == "auth" => {
            let target = error.auth_target.as_deref().cloned().or_else(|| credential.target.clone());
            let mut rejected = AppError::new(
                "auth",
                "服务器没有接受这组用户名和密码（或访问令牌）。请核对后重试；启用了双重验证的平台需要使用访问令牌代替密码。",
            )
            .with_auth_target(target);
            rejected.generation = error.generation;
            rejected.write_unconfirmed = error.write_unconfirmed;
            rejected.sync_effect = error.sync_effect;
            Err(rejected)
        }
        Err(error) => Err(error),
    }
}

fn clone_failure(destination: &Path, error: AppError) -> AppError {
    let residual = match fs::symlink_metadata(destination) {
        Ok(_) => format!(
            "目标路径仍在：{}。请检查是否有未完成内容。其他目录没有被覆盖。",
            destination.display()
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound =>
            "没有留下目标目录，已有文件没有被改写。".to_string(),
        Err(_) => format!("无法检查目标路径 {}，请核对后再重试。", destination.display()),
    };
    AppError::new(error.code, format!("{} {residual}", error.message))
}

fn output_text(output: &ProcessOutput) -> String {
    format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    )
}

fn detached_error() -> AppError {
    AppError::new(
        "detached",
        "当前是游离 HEAD，不能推送或发布。请先创建或切换到分支。没有改写远程。",
    )
}

fn duplicate_branch() -> AppError {
    AppError::new("branch_duplicate", "已有同名分支，未再创建一个。")
}

fn short_oid(oid: &str) -> String {
    oid.chars().take(7).collect()
}

fn dir_empty(path: &Path) -> Result<bool, AppError> {
    let mut entries = fs::read_dir(path).map_err(|error| {
        AppError::new(
            "path_unreadable",
            format!(
                "无法读取克隆目标，未写入文件。{}",
                crate::redact::redact_error_text(&error.to_string())
            ),
        )
    })?;
    Ok(entries.next().is_none())
}

fn validate_clone_name(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.starts_with('-')
        || name.contains(['/', '\\', '\0', '\n', '\r'])
    {
        return Err(AppError::new(
            "clone_name",
            "克隆目录名无效，未创建目标，也没有覆盖已有文件。",
        ));
    }
    Ok(())
}

pub(crate) fn clone_destination_name(url: &str, name: &str) -> Result<String, AppError> {
    if !name.trim().is_empty() {
        let name = name.trim();
        validate_clone_name(name)?;
        return Ok(name.to_owned());
    }
    let trimmed = url.trim_end_matches(['/', '\\']);
    let trimmed = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    let name = trimmed.rsplit(['/', '\\', ':']).next().unwrap_or("");
    validate_clone_name(name)?;
    Ok(name.to_string())
}

fn validate_remote_name(name: &str) -> Result<(), AppError> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('-')
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.contains("..")
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
        });
    if ok {
        Ok(())
    } else {
        Err(AppError::new(
            "remote_name",
            "远程名称无效，未修改远程配置。",
        ))
    }
}

pub(crate) fn validate_remote_url(url: &str) -> Result<(), AppError> {
    if url.is_empty()
        || url
            .chars()
            .any(|character| character.is_whitespace() || character == '\0')
        || url.starts_with('-')
    {
        return Err(AppError::new(
            "remote_url",
            "远程地址无效，未修改配置，也没有覆盖文件。",
        ));
    }
    if contains_secret(url) {
        return Err(AppError::new(
            "remote_secret",
            "远程地址包含凭据或令牌，未写入 Git 配置。请使用系统凭据助手或 SSH agent，不要把秘密放进地址。",
        ));
    }
    let allowed = url.starts_with("https://")
        || url.starts_with("http://")
        || url.starts_with("ssh://")
        || url.starts_with("git://")
        || url.starts_with("file://")
        || Path::new(url).is_absolute()
        || scp_like(url);
    if allowed {
        Ok(())
    } else {
        Err(AppError::new(
            "remote_url",
            "只接受 HTTPS、SSH、file 或本机绝对路径。未修改远程配置。",
        ))
    }
}

fn scp_like(url: &str) -> bool {
    let Some((user_host, path)) = url.split_once(':') else {
        return false;
    };
    let Some((user, host)) = user_host.split_once('@') else {
        return false;
    };
    !user.is_empty() && !host.is_empty() && !host.contains('/') && !path.is_empty()
}

fn validate_branch_input(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name.starts_with('-')
        || name
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
        || name.contains(['~', '^', ':', '?', '*', '[', '\\'])
        || name.contains("..")
        || name.contains("@{")
        || name.ends_with('.')
        || name.ends_with(".lock")
    {
        return Err(AppError::new(
            "branch_invalid",
            "分支名称无效，未创建或切换分支。",
        ));
    }
    Ok(())
}

enum SwitchPlan {
    Local(String),
    Track(String),
    UpstreamMismatch { local: String, selected: String },
    Missing,
}

fn switch_plan(branches: &[BranchRecord], name: &str) -> SwitchPlan {
    if branches
        .iter()
        .any(|branch| branch.remote && branch.name == name)
    {
        // 远程行只在本地分支已经跟踪这条远程 ref 时复用短名。
        let Some((_, short)) = name.split_once('/') else {
            return SwitchPlan::Track(name.to_string());
        };
        if let Some(local) = branches
            .iter()
            .find(|branch| !branch.remote && branch.name == short)
        {
            if local.upstream.as_deref() == Some(name) {
                return SwitchPlan::Local(short.to_string());
            }
            return SwitchPlan::UpstreamMismatch {
                local: short.to_string(),
                selected: name.to_string(),
            };
        }
        return SwitchPlan::Track(name.to_string());
    }
    if branches
        .iter()
        .any(|branch| !branch.remote && branch.name == name)
    {
        return SwitchPlan::Local(name.to_string());
    }
    SwitchPlan::Missing
}

fn reject_force(args: &[OsString]) -> Result<(), AppError> {
    let forced = args.iter().any(|arg| {
        let text = arg.to_string_lossy();
        text == "--force"
            || text == "-f"
            || text == "--force-with-lease"
            || text.starts_with("--force=")
            || text.starts_with("--force-with-lease")
    });
    if forced {
        Err(AppError::new(
            "force_rejected",
            "不会强行推送，也不会强行改写分支。这次没有改写远程。",
        ))
    } else {
        Ok(())
    }
}

/// 上游是否就是「某个远程/同名分支」。只有同名时才沿用 Git 默认推送规则；
/// 否则（包括无法确定时）按上游推送，避免 `simple` 模式因名称不同而拒绝。
fn upstream_matches_branch(upstream: &str, branch: &str) -> bool {
    if branch.is_empty() {
        return false;
    }
    upstream
        .strip_suffix(branch)
        .and_then(|prefix| prefix.strip_suffix('/'))
        .is_some_and(|remote| !remote.is_empty() && !remote.contains('/'))
}

fn upstream_ref_missing(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("does not exist")
        || lower.contains("no such ref")
        || text.contains("不存在")
        || text.contains("没有这个")
}

fn protect_local_delete(state: &BranchState, root: &Path, name: &str) -> Result<(), AppError> {
    let Some(branch) = state
        .branches
        .iter()
        .find(|branch| !branch.remote && branch.name == name)
    else {
        return Err(AppError::new(
            "branch_missing",
            "没有这个本地分支，未删除。",
        ));
    };
    if branch.current || state.snapshot.branch.name.as_deref() == Some(name) {
        return Err(AppError::new(
            "branch_current",
            "不能删除当前分支。请先切换到其他分支。",
        ));
    }
    if let Some(worktree) = &branch.worktree {
        if !same_worktree(worktree, root) {
            return Err(AppError::new(
                "branch_worktree",
                format!("该分支正被工作区占用，未删除。工作区路径：{worktree}"),
            ));
        }
    }
    Ok(())
}

fn same_worktree(worktree: &str, root: &Path) -> bool {
    let path = Path::new(worktree);
    match (dunce::canonicalize(path), dunce::canonicalize(root)) {
        (Ok(left), Ok(right)) => left == right,
        _ => path == root,
    }
}

struct RemotePair {
    name: String,
    fetch: String,
    push: Option<String>,
}

impl RemotePair {
    fn present(self) -> RemoteInfo {
        let fetch_url = redact(&self.fetch);
        let push_url = self
            .push
            .map(|url| redact(&url))
            .filter(|url| url != &fetch_url);
        RemoteInfo {
            name: self.name,
            fetch_url,
            push_url,
        }
    }
}

fn parse_remote_pairs(bytes: &[u8]) -> Result<Vec<RemotePair>, AppError> {
    let text = String::from_utf8(bytes.to_vec())
        .map_err(|_| AppError::new("remote_encoding", "远程地址无法安全解码，未修改配置。"))?;
    let mut pairs: Vec<RemotePair> = Vec::new();
    for line in text.lines() {
        let Some((name, rest)) = line.split_once('\t').or_else(|| line.split_once(' ')) else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        let (url, fetch) = if let Some(url) = rest.strip_suffix(" (fetch)") {
            (url.trim(), true)
        } else if let Some(url) = rest.strip_suffix(" (push)") {
            (url.trim(), false)
        } else {
            continue;
        };
        if let Some(existing) = pairs.iter_mut().find(|remote| remote.name == name) {
            if fetch {
                existing.fetch = url.to_string();
            } else {
                existing.push = Some(url.to_string());
            }
        } else {
            pairs.push(RemotePair {
                name: name.to_string(),
                fetch: if fetch {
                    url.to_string()
                } else {
                    String::new()
                },
                push: if fetch { None } else { Some(url.to_string()) },
            });
        }
    }
    Ok(pairs)
}

enum OriginHead {
    Missing,
    /// 有 `origin/HEAD`，但指不到一个本地分支名。此时不再退回 main/master/develop。
    Unreadable,
    Local(String),
}

struct ParsedBranchList {
    branches: Vec<BranchRecord>,
    origin_head: OriginHead,
}

fn local_name_from_origin_head(symref: &str) -> Option<String> {
    let trimmed = symref.trim();
    let name = trimmed
        .strip_prefix("refs/remotes/origin/")
        .or_else(|| trimmed.strip_prefix("origin/"))?;
    if name.is_empty() || name == "HEAD" || name.ends_with("/HEAD") {
        None
    } else {
        Some(name.to_string())
    }
}

fn choose_default_branch(branches: &[BranchRecord], origin_head: &OriginHead) -> Option<String> {
    let named = |name: &str| {
        branches
            .iter()
            .find(|branch| !branch.remote && branch.name == name)
            .map(|branch| branch.name.clone())
    };
    match origin_head {
        OriginHead::Local(name) => named(name),
        OriginHead::Unreadable => None,
        OriginHead::Missing => ["main", "master", "develop"].into_iter().find_map(named),
    }
}

fn parse_branches(bytes: &[u8]) -> Result<ParsedBranchList, AppError> {
    let text = String::from_utf8(bytes.to_vec())
        .map_err(|_| AppError::new("branch_encoding", "分支名称无法安全解码，未修改仓库。"))?;
    let mut branches = Vec::new();
    let mut origin_head = OriginHead::Missing;
    for line in text.split('\n') {
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('\u{1f}');
        let Some(refname) = parts.next() else {
            continue;
        };
        let upstream = parts.next().unwrap_or("");
        let worktree = parts.next().unwrap_or("");
        let head = parts.next().unwrap_or("");
        let target_oid = parts
            .next()
            .filter(|oid| !oid.is_empty())
            .map(str::to_string);
        let symref = parts.next().unwrap_or("");
        let (name, remote) = if let Some(short) = refname.strip_prefix("refs/remotes/") {
            if short == "origin/HEAD" {
                origin_head = match local_name_from_origin_head(symref) {
                    Some(local) => OriginHead::Local(local),
                    None => OriginHead::Unreadable,
                };
                continue;
            }
            if short.ends_with("/HEAD") {
                continue;
            }
            (short, true)
        } else if let Some(short) = refname.strip_prefix("refs/heads/") {
            (short, false)
        } else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        branches.push(BranchRecord {
            merged: false,
            target_oid,
            name: name.to_string(),
            remote,
            current: !remote && head.trim() == "*",
            upstream: if upstream.is_empty() {
                None
            } else {
                Some(upstream.to_string())
            },
            worktree: if worktree.is_empty() {
                None
            } else {
                Some(worktree.to_string())
            },
        });
    }
    Ok(ParsedBranchList {
        branches,
        origin_head,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::process::Command;

    use crate::git::changes::stage_files;
    use crate::git::credential::AuthTarget;
    use crate::git::ops::{add_repository, refresh_status};

    #[tokio::test]
    async fn batch_sync_pins_the_preview_and_blocks_dirty_stale_or_diverged_worktrees() {
        use crate::git::batch::{apply, preview};
        let fixture = crate::test_support::git_fixture("batch-sync");
        let backend = fixture.backend();
        let upstream = fixture.repo("upstream");
        let repo = fixture.repo("local");
        git(&upstream, &["init", "-b", "main"]);
        git(&upstream, &["commit", "--allow-empty", "-m", "base"]);
        git(&repo, &["clone", upstream.to_str().unwrap(), "."]);
        let path = repo.to_str().unwrap();
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        let linked = fixture.path().join("linked");
        git(&repo, &["worktree", "add", "-b", "linked", linked.to_str().unwrap()]);
        let fetch = preview(&backend, path, true, 1).await.unwrap();
        assert_eq!(preview(&backend, linked.to_str().unwrap(), true, 2).await.unwrap().common_id, fetch.common_id);
        fs::write(upstream.join("incoming.txt"), "new").unwrap();
        git(&upstream, &["add", "."]);
        git(&upstream, &["commit", "-m", "incoming"]);
        let tip = git_text(&upstream, &["rev-parse", "HEAD"]);
        git(&repo, &["remote", "set-url", "origin", "nonexistent"]);
        let changed = apply(&backend, path, true, fetch.token.as_deref().unwrap(), fetch.generation, 3).await.unwrap_err();
        assert_eq!(changed.code, "stale");
        git(&repo, &["remote", "set-url", "origin", upstream.to_str().unwrap()]);
        apply(&backend, path, true, fetch.token.as_deref().unwrap(), fetch.generation, 3).await.unwrap();
        let plan = preview(&backend, path, false, 4).await.unwrap();
        assert_eq!(plan.commits[0].summary, "incoming");
        assert_eq!(plan.files[0].path, "incoming.txt");
        let token = plan.token.as_deref().unwrap();
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), base);
        fs::write(repo.join(".git/CHERRY_PICK_HEAD"), &base).unwrap();
        assert!(preview(&backend, path, false, 5).await.unwrap().token.is_none());
        fs::remove_file(repo.join(".git/CHERRY_PICK_HEAD")).unwrap();
        fs::write(repo.join("keep"), "local").unwrap();
        assert!(apply(&backend, path, false, token, plan.generation, 5).await.is_err());
        assert_eq!(fs::read_to_string(repo.join("keep")).unwrap(), "local");
        fs::remove_file(repo.join("keep")).unwrap();
        git(&repo, &["update-ref", "refs/remotes/origin/main", &base]);
        assert!(apply(&backend, path, false, token, plan.generation, 6).await.is_err());
        git(&repo, &["update-ref", "refs/remotes/origin/main", &tip]);
        backend.scheduler.bump_generation(path);
        assert!(apply(&backend, path, false, token, plan.generation, 7).await.is_err());
        let fresh = preview(&backend, path, false, 8).await.unwrap();
        // A newer upstream commit must never enter the checkout via an implicit second fetch.
        git(&upstream, &["commit", "--allow-empty", "-m", "later"]);
        apply(&backend, path, false, fresh.token.as_deref().unwrap(), fresh.generation, 9).await.unwrap();
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), tip);
        git(&repo, &["commit", "--allow-empty", "-m", "diverge"]);
        git(&repo, &["fetch"]);
        assert!(preview(&backend, path, false, 10).await.unwrap().blocker.unwrap().contains("分叉"));
        git(&repo, &["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"]);
        assert!(preview(&backend, path, true, 11).await.unwrap().token.is_none());
    }

    #[tokio::test]
    async fn batch_sync_fetch_does_not_touch_submodules_or_local_tags() {
        use crate::git::batch::{apply, preview};
        let fixture = crate::test_support::git_fixture("batch-fetch-scope");
        let backend = fixture.backend();
        let upstream = fixture.repo("upstream");
        let child = fixture.repo("child");
        let repo = fixture.repo("local");
        let path = repo.to_str().unwrap();
        git(&child, &["init", "-b", "main"]);
        git(&child, &["commit", "--allow-empty", "-m", "child base"]);
        git(&upstream, &["init", "-b", "main"]);
        git(&upstream, &["-c", "protocol.file.allow=always", "submodule", "add", child.to_str().unwrap(), "sub"]);
        git(&upstream, &["commit", "-m", "base"]);
        git(&repo, &["-c", "protocol.file.allow=always", "clone", "--recurse-submodules", upstream.to_str().unwrap(), "."]);
        git(&repo, &["tag", "keep-local"]);
        git(&repo, &["config", "fetch.pruneTags", "true"]);
        let base = git_text(&repo, &["rev-parse", "HEAD"]);
        let sub = repo.join("sub");
        let child_base = git_text(&sub, &["rev-parse", "origin/main"]);
        for round in ["single", "multiple"] {
            if round == "multiple" {
                git(&repo, &["remote", "add", "second", upstream.to_str().unwrap()]);
                git(&repo, &["config", "remote.second.pruneTags", "true"]);
                git(&repo, &["config", "fetch.recurseSubmodules", "true"]);
            }
            git(&child, &["commit", "--allow-empty", "-m", round]);
            let child_tip = git_text(&child, &["rev-parse", "HEAD"]);
            git(&upstream, &["update-index", "--cacheinfo", "160000", &child_tip, "sub"]);
            git(&upstream, &["commit", "-m", round]);
            let plan = preview(&backend, path, true, 1).await.unwrap();
            apply(&backend, path, true, plan.token.as_deref().unwrap(), plan.generation, 2).await.unwrap();
            let tip = git_text(&upstream, &["rev-parse", "HEAD"]);
            assert_eq!(git_text(&repo, &["rev-parse", "origin/main"]), tip);
            if round == "multiple" {
                assert_eq!(git_text(&repo, &["rev-parse", "second/main"]), tip);
            }
            assert_eq!(git_text(&sub, &["rev-parse", "origin/main"]), child_base);
            assert_eq!(git_text(&repo, &["tag", "--list"]), "keep-local");
            assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), base);
        }
    }

    #[tokio::test]
    async fn batch_sync_fetch_blocks_skipped_remotes_without_marking_them_fresh() {
        use crate::git::batch::{apply, preview};
        let fixture = crate::test_support::git_fixture("batch-fetch-skip");
        let backend = fixture.backend();
        let (origin, repo) = seed_bare(&fixture);
        git(&repo, &["remote", "add", "second", origin.to_str().unwrap()]);
        let path = repo.to_str().unwrap();
        for setting in ["remote.origin.skipFetchAll", "remote.origin.skipDefaultUpdate"] {
            git(&repo, &["config", setting, "false"]);
            let plan = preview(&backend, path, true, 1).await.unwrap();
            git(&repo, &["config", setting, "yes"]);
            let rejected = preview(&backend, path, true, 2).await.unwrap();
            assert!(rejected.token.is_none() && rejected.blocker.unwrap().contains("跳过"));
            let error = apply(&backend, path, true, plan.token.as_deref().unwrap(), plan.generation, 3).await.unwrap_err();
            assert_eq!(error.code, "stale");
            assert!(backend.remote_checks.get(path).is_none());
            git(&repo, &["config", "--unset", setting]);
        }
    }

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "{args:?} in {}", dir.display());
    }

    fn git_text(dir: &Path, args: &[&str]) -> String {
        let output = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?} {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn seed_bare(fixture: &crate::test_support::GitFixture) -> (PathBuf, PathBuf) {
        let seed = fixture.repo("seed");
        git(&seed, &["init", "-b", "main"]);
        fs::write(seed.join("file.txt"), "base\n").unwrap();
        git(&seed, &["add", "--", "file.txt"]);
        git(&seed, &["commit", "-m", "base"]);
        let origin = fixture.path().join("origin.git");
        git(
            fixture.path(),
            &["clone", "--bare", repo_key(&seed).as_str(), "origin.git"],
        );
        let work = fixture.path().join("work");
        git(
            fixture.path(),
            &["clone", repo_key(&origin).as_str(), "work"],
        );
        (origin, work)
    }

    /// 本机监听一个端口，记下 Git 发来的第一份 HTTP 请求头并回 401。
    fn capture_http_once() -> (u16, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => request.extend_from_slice(&buffer[..read]),
                }
            }
            let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"t\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            String::from_utf8_lossy(&request).into_owned()
        });
        (port, handle)
    }

    #[tokio::test]
    async fn clone_cancel_waits_for_git_and_only_stops_its_transport() {
        use crate::git::clone_task::Task;
        use std::time::Duration;
        let fixture = crate::test_support::git_fixture("clone-stop");
        let backend = fixture.backend();
        let parent = repo_key(&fixture.repo("parent"));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/demo.git", listener.local_addr().unwrap());
        let id = internal_request_id();
        let key = format!("local:{id}");
        let other = Task::register(format!("local:{}", internal_request_id())).unwrap();
        let cancel = async {
            loop {
                match listener.accept() {
                    Ok((peer, _)) => {
                        let task = Task::get(&key).unwrap();
                        assert!(task.snapshot().path.unwrap().ends_with("demo"));
                        assert!(task.request_cancel() && task.request_cancel());
                        return peer;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock =>
                        tokio::time::sleep(Duration::from_millis(20)).await,
                    Err(error) => panic!("{error}"),
                }
            }
        };
        let (outcome, mut peer) = tokio::time::timeout(Duration::from_secs(15), async {
            tokio::join!(
                clone_repository_with_submodules(&backend, &url, &parent, "demo", None, id, false),
                cancel,
            )
        }).await.unwrap();
        assert_eq!(outcome.unwrap_err().code, "cancelled");
        assert!(Task::get(&key).is_none());
        assert!(!other.cancel.is_cancelled());
        peer.set_nonblocking(false).unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        if let Err(error) = std::io::Read::read_to_end(&mut peer, &mut Vec::new()) {
            assert_eq!(error.kind(), std::io::ErrorKind::ConnectionReset, "{error}");
        }
    }

    #[tokio::test]
    async fn http_clone_sends_credential_only_as_scoped_header_and_explains_rejection() {
        use base64::Engine;
        let fixture = crate::test_support::git_fixture("clone-http-auth");
        let backend = fixture.backend();
        let parent = fixture.repo("parent");

        let (port, server) = capture_http_once();
        let url = format!("http://127.0.0.1:{port}/group/app.git");
        let plain = clone_repository(&backend, &url, &repo_key(&parent), "plain", None, 1)
            .await
            .unwrap_err();
        let request = server.join().unwrap();
        assert!(!request.to_ascii_lowercase().contains("authorization:"), "{request}");
        assert_eq!(plain.code, "auth", "{}", plain.message);

        let (port, server) = capture_http_once();
        let url = format!("http://127.0.0.1:{port}/group/app.git");
        let credential = HttpCredential { username: "alice".into(), password: "s3cret-token".into(), remember: true, target: None };
        let rejected = clone_repository(&backend, &url, &repo_key(&parent), "with-auth", Some(&credential), 2)
            .await
            .unwrap_err();
        let request = server.join().unwrap();
        let expected = base64::engine::general_purpose::STANDARD.encode("alice:s3cret-token");
        assert!(request.contains(&format!("Authorization: Basic {expected}")), "{request}");
        assert_eq!(rejected.code, "auth");
        assert!(rejected.message.contains("用户名和密码"), "{}", rejected.message);
        assert!(!rejected.message.contains("s3cret-token"));
        assert!(!parent.join("with-auth").exists(), "失败的克隆不留下目录");
        let state = std::fs::read_to_string(fixture.path().join("state.json")).unwrap_or_default();
        assert!(!state.contains("s3cret-token"), "凭据不进应用数据");

        // SSH / 本机地址不接受用户名密码，直接拒绝，不启动克隆。
        let local = fixture.repo("local");
        let refused = clone_repository(&backend, &repo_key(&local), &repo_key(&parent), "x", Some(&credential), 3)
            .await
            .unwrap_err();
        assert_eq!(refused.code, "credential_scheme");
    }

    /// 本机最小 Git HTTP 服务：先核对 Basic 认证（不对就回 401），再交给 `git http-backend`。
    /// 记下每个请求带来的 Authorization 头（没有时记空串）。
    fn serve_git_http(
        project_root: PathBuf,
        username: &str,
        password: &str,
    ) -> (u16, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use base64::Engine;
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let expected = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"))
        );
        let log = std::sync::Arc::clone(&seen);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let root = project_root.clone();
                let expected = expected.clone();
                let log = std::sync::Arc::clone(&log);
                std::thread::spawn(move || {
                    stream.set_read_timeout(Some(std::time::Duration::from_secs(20))).unwrap();
                    let mut raw = Vec::new();
                    let mut buffer = [0u8; 8192];
                    let head_end = loop {
                        if let Some(at) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            break at + 4;
                        }
                        match stream.read(&mut buffer) {
                            Ok(0) | Err(_) => return,
                            Ok(read) => raw.extend_from_slice(&buffer[..read]),
                        }
                    };
                    let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
                    let mut lines = head.split("\r\n");
                    let mut request_line = lines.next().unwrap_or("").split(' ');
                    let method = request_line.next().unwrap_or("").to_string();
                    let target = request_line.next().unwrap_or("").to_string();
                    let headers: Vec<(String, String)> = lines
                        .filter_map(|line| line.split_once(':'))
                        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
                        .collect();
                    let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
                    let mut body = raw[head_end..].to_vec();
                    if header("transfer-encoding").is_some_and(|v| v.eq_ignore_ascii_case("chunked")) {
                        let mut decoded = Vec::new();
                        loop {
                            while !body.windows(2).any(|w| w == b"\r\n") {
                                let read = stream.read(&mut buffer).unwrap_or(0);
                                if read == 0 { break; }
                                body.extend_from_slice(&buffer[..read]);
                            }
                            let line_end = body.windows(2).position(|w| w == b"\r\n").unwrap();
                            let size = usize::from_str_radix(
                                String::from_utf8_lossy(&body[..line_end]).split(';').next().unwrap().trim(),
                                16,
                            )
                            .unwrap();
                            while body.len() < line_end + 2 + size + 2 {
                                let read = stream.read(&mut buffer).unwrap_or(0);
                                if read == 0 { break; }
                                body.extend_from_slice(&buffer[..read]);
                            }
                            decoded.extend_from_slice(&body[line_end + 2..line_end + 2 + size]);
                            body.drain(..line_end + 2 + size + 2);
                            if size == 0 { break; }
                        }
                        body = decoded;
                    } else {
                        let length: usize = header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
                        while body.len() < length {
                            match stream.read(&mut buffer) {
                                Ok(0) | Err(_) => break,
                                Ok(read) => body.extend_from_slice(&buffer[..read]),
                            }
                        }
                    }
                    let authorization = header("authorization").unwrap_or_default();
                    log.lock().unwrap().push(authorization.clone());
                    if authorization != expected {
                        let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"t\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        return;
                    }
                    let (path, query) = target.split_once('?').unwrap_or((&target, ""));
                    let mut command = Command::new(crate::test_support::system_git());
                    command
                        .arg("http-backend")
                        .env("GIT_CONFIG_NOSYSTEM", "1")
                        .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
                        .env("GIT_PROJECT_ROOT", &root)
                        .env("GIT_HTTP_EXPORT_ALL", "1")
                        .env("REMOTE_USER", "tester")
                        .env("REMOTE_ADDR", "127.0.0.1")
                        .env("REQUEST_METHOD", &method)
                        .env("PATH_INFO", path)
                        .env("QUERY_STRING", query)
                        .env("CONTENT_LENGTH", body.len().to_string())
                        .stdin(std::process::Stdio::piped())
                        .stdout(std::process::Stdio::piped())
                        .stderr(std::process::Stdio::null());
                    for (name, env) in [
                        ("content-type", "CONTENT_TYPE"),
                        ("content-encoding", "HTTP_CONTENT_ENCODING"),
                        ("git-protocol", "GIT_PROTOCOL"),
                    ] {
                        if let Some(value) = header(name) {
                            command.env(env, value);
                        }
                    }
                    let mut child = command.spawn().unwrap();
                    let mut stdin = child.stdin.take().unwrap();
                    let writer = std::thread::spawn(move || {
                        let _ = stdin.write_all(&body);
                    });
                    let output = child.wait_with_output().unwrap();
                    writer.join().unwrap();
                    let out = output.stdout;
                    let (split, skip) = match out.windows(4).position(|w| w == b"\r\n\r\n") {
                        Some(at) => (at, 4),
                        None => (out.windows(2).position(|w| w == b"\n\n").unwrap_or(out.len()), 2),
                    };
                    let cgi_head = String::from_utf8_lossy(&out[..split]).into_owned();
                    let content = &out[(split + skip).min(out.len())..];
                    let mut status = "200 OK".to_string();
                    let mut response = Vec::new();
                    let mut extra = String::new();
                    for line in cgi_head.lines() {
                        let Some((key, value)) = line.split_once(':') else { continue };
                        if key.trim().eq_ignore_ascii_case("status") {
                            status = value.trim().to_string();
                        } else {
                            extra.push_str(&format!("{}: {}\r\n", key.trim(), value.trim()));
                        }
                    }
                    response.extend_from_slice(
                        format!(
                            "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
                            content.len()
                        )
                        .as_bytes(),
                    );
                    response.extend_from_slice(content);
                    let _ = stream.write_all(&response);
                });
            }
        });
        (port, seen)
    }

    #[tokio::test]
    async fn sync_over_http_asks_for_login_and_retries_with_one_shot_credential() {
        use base64::Engine;
        let fixture = crate::test_support::git_fixture("sync-http-auth");
        let trace = fixture.path().join("trace.log");
        let backend = fixture
            .backend_with_extra_env(vec![("GIT_TRACE".into(), trace.as_os_str().to_os_string())]);
        let (origin, work) = seed_bare(&fixture);
        git(&origin, &["config", "http.receivepack", "true"]);
        let (port, seen) = serve_git_http(fixture.path().to_path_buf(), "alice", "s3cret-token");
        let url = format!("http://127.0.0.1:{port}/origin.git");
        git(&work, &["remote", "set-url", "origin", &url]);
        fs::write(work.join("file.txt"), "base\nlocal\n").unwrap();
        git(&work, &["commit", "-am", "local"]);
        let head = git_text(&work, &["rev-parse", "HEAD"]);
        let remote_main = || git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]);
        let before = remote_main();
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let target = Some(AuthTarget { scheme: "http".into(), host: format!("127.0.0.1:{port}") });

        // 没有凭据：认证失败并带上可登录的目标，远程没有变化。
        let plain = push_branch(&backend, &opened.summary.path, opened.generation, 2, None).await.unwrap_err();
        assert_eq!(plain.code, "auth", "{}", plain.message);
        assert_eq!(plain.auth_target.as_deref(), target.as_ref());
        let json = serde_json::to_value(&plain).unwrap();
        assert_eq!(json["authTarget"]["host"], format!("127.0.0.1:{port}"));
        assert_eq!(remote_main(), before);
        assert!(seen.lock().unwrap().iter().all(String::is_empty), "没有凭据时不发认证头");

        // 错误凭据：说清楚是这组凭据不被接受，保留目标，远程仍没有变化。
        let wrong = HttpCredential {
            username: "alice".into(),
            password: "wrong-password".into(),
            remember: false,
            target: target.clone(),
        };
        let generation = backend.scheduler.current_generation(&opened.summary.path);
        let rejected = push_branch(&backend, &opened.summary.path, generation, 3, Some(&wrong)).await.unwrap_err();
        assert_eq!(rejected.code, "auth");
        assert!(rejected.message.contains("用户名和密码"), "{}", rejected.message);
        assert!(!rejected.message.contains("wrong-password"));
        assert_eq!(rejected.auth_target.as_deref(), target.as_ref());
        assert_eq!(remote_main(), before);

        // 正确凭据：同一操作重试成功；获取同样可以带凭据。
        let right = HttpCredential {
            username: "alice".into(),
            password: "s3cret-token".into(),
            remember: false,
            target: target.clone(),
        };
        let generation = backend.scheduler.current_generation(&opened.summary.path);
        let pushed = push_branch(&backend, &opened.summary.path, generation, 4, Some(&right)).await.unwrap();
        assert_eq!(remote_main(), head);
        assert_eq!(pushed.branch.ahead, Some(0));
        let fetch_plain = fetch_remote(&backend, &opened.summary.path, pushed.generation, 5, None).await.unwrap_err();
        assert_eq!(fetch_plain.code, "auth");
        assert_eq!(fetch_plain.auth_target.as_deref(), target.as_ref());
        let generation = backend.scheduler.current_generation(&opened.summary.path);
        fetch_remote(&backend, &opened.summary.path, generation, 6, Some(&right)).await.unwrap();

        // 认证头只经环境变量交给 Git：服务器收到了，但进程参数、仓库配置与应用数据里都没有。
        let token = base64::engine::general_purpose::STANDARD.encode("alice:s3cret-token");
        assert!(seen.lock().unwrap().iter().any(|header| header == &format!("Basic {token}")));
        let traced = fs::read_to_string(&trace).unwrap();
        assert!(traced.contains("push"), "trace 记录了进程参数");
        for secret in ["s3cret-token", "wrong-password", token.as_str()] {
            assert!(!traced.contains(secret), "进程参数不含凭据");
            let config = fs::read_to_string(work.join(".git").join("config")).unwrap();
            assert!(!config.contains(secret), ".git/config 不含凭据");
            let state = fs::read_to_string(fixture.path().join("state.json")).unwrap_or_default();
            assert!(!state.contains(secret), "应用数据不含凭据");
        }
    }

    #[tokio::test]
    async fn force_push_after_auth_failure_retries_with_credential_at_the_failure_generation() {
        let fixture = crate::test_support::git_fixture("force-lease-http-auth");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        let (pushed, rewritten) = rewrite_after_push(&work);
        git(&origin, &["config", "http.receivepack", "true"]);
        let (port, _seen) = serve_git_http(fixture.path().to_path_buf(), "alice", "s3cret-token");
        git(&work, &["remote", "set-url", "origin", &format!("http://127.0.0.1:{port}/origin.git")]);
        let remote_main = || git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let preview = force_push_preview(&backend, &opened.summary.path, opened.generation, 2).await.unwrap();
        assert_eq!(preview.expected_oid, pushed);

        // 没有凭据：认证失败带上目标与失败后的 generation（写入失败也会推进 generation）。
        let failed = force_push_with_lease(&backend, &opened.summary.path, &preview.expected_oid, Some(&preview.head_oid), preview.generation, 3, None)
            .await
            .unwrap_err();
        assert_eq!(failed.code, "auth", "{}", failed.message);
        let target = AuthTarget { scheme: "http".into(), host: format!("127.0.0.1:{port}") };
        assert_eq!(failed.auth_target.as_deref(), Some(&target));
        let after = failed.generation.expect("认证失败带回 generation");
        assert!(after > preview.generation);
        assert_eq!(remote_main(), pushed);

        let credential = HttpCredential {
            username: "alice".into(),
            password: "s3cret-token".into(),
            remember: true,
            target: Some(target),
        };
        // 沿用预览的旧 generation 会被当成过期；界面必须用失败带回的 generation 重试。
        let stale = force_push_with_lease(&backend, &opened.summary.path, &preview.expected_oid, Some(&preview.head_oid), preview.generation, 4, Some(&credential))
            .await
            .unwrap_err();
        assert_eq!(stale.code, "stale", "{}", stale.message);
        assert_eq!(remote_main(), pushed);
        let snapshot = force_push_with_lease(&backend, &opened.summary.path, &preview.expected_oid, Some(&preview.head_oid), after, 5, Some(&credential))
            .await
            .unwrap();
        assert_eq!(remote_main(), rewritten, "租约期望值仍是预览时的上游提交");
        // 隔离的 Git 配置没有凭据助手：如实说明没有保存。
        let note = snapshot.credential_note.clone().expect("选择保存时返回保存结果");
        assert!(note.contains("未保存"), "{note}");
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["credentialNote"], note);
    }

    #[tokio::test]
    async fn settled_credential_keeps_permission_and_other_host_failures_as_they_are() {
        let fixture = crate::test_support::git_fixture("sync-auth-settle");
        let backend = fixture.backend();
        let target = |host: &str| AuthTarget { scheme: "https".into(), host: host.into() };
        let credential = HttpCredential {
            username: "alice".into(),
            password: "pw".into(),
            remember: true,
            target: Some(target("a.example")),
        };
        let root = fixture.path();
        let permission = AppError::new("permission", "远程拒绝访问。 remote: You do not have permission")
            .with_auth_target(Some(target("a.example")))
            .with_generation(7);
        let settled = settle_credential::<StatusSnapshot>(&backend, root, Some(&credential), Err(permission))
            .await
            .unwrap_err();
        assert_eq!(settled.code, "permission");
        assert!(settled.message.contains("You do not have permission"), "{}", settled.message);
        assert!(settled.auth_target.is_none(), "权限不足不回到登录窗");
        assert_eq!(settled.generation, Some(7));

        let other = AppError::new("auth", "认证失败。").with_auth_target(Some(target("b.example")));
        let settled = settle_credential::<StatusSnapshot>(&backend, root, Some(&credential), Err(other))
            .await
            .unwrap_err();
        assert_eq!(settled.code, "auth");
        assert_eq!(settled.message, "认证失败。");
        assert_eq!(settled.auth_target.as_deref(), Some(&target("b.example")));

        let same = AppError::new("auth", "认证失败。").with_auth_target(Some(target("a.example")));
        let settled = settle_credential::<StatusSnapshot>(&backend, root, Some(&credential), Err(same))
            .await
            .unwrap_err();
        assert!(settled.message.contains("用户名和密码"), "{}", settled.message);
    }

    #[tokio::test]
    async fn sync_credential_without_target_is_refused_before_running_git() {
        let fixture = crate::test_support::git_fixture("sync-auth-target");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let credential = HttpCredential { username: "a".into(), password: "b".into(), remember: false, target: None };
        let refused = push_branch(&backend, &opened.summary.path, opened.generation, 2, Some(&credential))
            .await
            .unwrap_err();
        assert_eq!(refused.code, "credential_scheme");
    }

    #[tokio::test]
    async fn clone_opens_new_directory_and_refuses_to_overwrite() {
        let fixture = crate::test_support::git_fixture("clone-safe");
        let backend = fixture.backend();
        let (origin, _work) = seed_bare(&fixture);
        let parent = fixture.path().join("destinations");
        fs::create_dir(&parent).unwrap();
        let occupied = parent.join("occupied");
        fs::create_dir(&occupied).unwrap();
        fs::write(occupied.join("keep.txt"), b"keep").unwrap();
        let refused = clone_repository(
            &backend,
            &repo_key(&origin),
            &repo_key(&parent),
            "occupied",
            None,
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(refused.code, "clone_destination");
        assert_eq!(fs::read(occupied.join("keep.txt")).unwrap(), b"keep");
        assert!(!occupied.join(".git").exists());

        let secret = clone_repository(
            &backend,
            "https://user:ghp_abcdefghijklmnopqrstuvwxyz1234@github.com/acme/app.git",
            &repo_key(&parent),
            "secret-dest",
            None,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(secret.code, "remote_secret");
        assert!(!secret
            .message
            .contains("ghp_abcdefghijklmnopqrstuvwxyz1234"));
        assert!(!parent.join("secret-dest").exists());

        let cloned = clone_repository(
            &backend,
            &repo_key(&origin),
            &repo_key(&parent),
            "copied",
            None,
            3,
        )
        .await
        .unwrap();
        assert_eq!(cloned.opened.snapshot.branch.name.as_deref(), Some("main"));
        assert_eq!(
            fs::read(parent.join("copied").join("file.txt")).unwrap(),
            b"base\n"
        );
        assert_eq!(
            cloned.opened.summary.path,
            repo_key(&canonical_existing(&parent.join("copied")).unwrap())
        );
    }

    #[tokio::test]
    async fn failed_clone_reports_the_residual_path() {
        let fixture = crate::test_support::git_fixture("clone-fail");
        let backend = fixture.backend();
        let parent = fixture.path().join("parent");
        fs::create_dir(&parent).unwrap();
        // Exercise a path alias even when TEMP does not use Windows 8.3 names.
        let parent = parent.join(".");
        let sibling = parent.join("sibling.txt");
        fs::write(&sibling, b"same").unwrap();
        let destination = parent.join("residual");
        fs::create_dir(&destination).unwrap();
        let expected_destination = canonical_existing(&destination).unwrap();
        let error = clone_repository(
            &backend,
            "https://127.0.0.1:9/nope.git",
            &repo_key(&parent),
            "residual",
            None,
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "network");
        assert!(
            error
                .message
                .contains(&expected_destination.display().to_string()),
            "{}",
            error.message
        );
        assert!(error.message.contains("重试"));
        assert!(destination.is_dir());
        assert_eq!(fs::read(&sibling).unwrap(), b"same");

        let missing = parent.join("missing-origin");
        let gone = clone_repository(
            &backend,
            &repo_key(&missing),
            &repo_key(&parent),
            "no-residual",
            None,
            2,
        )
        .await
        .unwrap_err();
        assert!(!parent.join("no-residual").exists());
        assert!(gone.message.contains("没有留下目标目录"));
    }

    #[tokio::test]
    async fn remote_url_matches_git_and_existing_secrets_are_hidden() {
        let fixture = crate::test_support::git_fixture("remote-url");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let listed = remote_state(&backend, &opened.summary.path, opened.generation, 2)
            .await
            .unwrap();
        assert_eq!(listed.remotes[0].name, "origin");
        assert_eq!(listed.remotes[0].fetch_url, repo_key(&origin));
        let replacement = fixture.path().join("other.git");
        git(
            fixture.path(),
            &["clone", "--bare", repo_key(&origin).as_str(), "other.git"],
        );
        let updated = set_remote_url(
            &backend,
            &opened.summary.path,
            "origin",
            &repo_key(&replacement),
            listed.generation,
            3,
        )
        .await
        .unwrap();
        assert_eq!(updated.remotes[0].fetch_url, repo_key(&replacement));
        assert_eq!(
            git_text(&work, &["remote", "get-url", "origin"]),
            repo_key(&replacement)
        );
        let secret = "https://user:ghp_abcdefghijklmnopqrstuvwxyz1234@github.com/acme/app.git";
        let rejected = set_remote_url(
            &backend,
            &opened.summary.path,
            "origin",
            secret,
            updated.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(rejected.code, "remote_secret");
        assert!(!rejected
            .message
            .contains("ghp_abcdefghijklmnopqrstuvwxyz1234"));
        assert_eq!(
            git_text(&work, &["remote", "get-url", "origin"]),
            repo_key(&replacement)
        );
        git(&work, &["remote", "set-url", "origin", secret]);
        let hidden = remote_state(&backend, &opened.summary.path, updated.generation, 5)
            .await
            .unwrap();
        let shown = &hidden.remotes[0].fetch_url;
        assert!(!shown.contains("ghp_abcdefghijklmnopqrstuvwxyz1234"));
        assert!(shown.contains("[redacted]"));
    }

    #[tokio::test]
    async fn remote_rename_remove_and_push_url_update_git_config() {
        let fixture = crate::test_support::git_fixture("remote-manage");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        git(&work, &["branch", "--set-upstream-to", "origin/main", "main"]);
        git(&work, &["branch", "side"]);
        git(&work, &["config", "branch.side.remote", "origin"]);
        git(&work, &["config", "branch.side.merge", "refs/heads/main"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let path = opened.summary.path.clone();

        // 重命名：上游随之改到新名字。
        let renamed = rename_remote(&backend, &path, "origin", "upstream", opened.generation, 2)
            .await
            .unwrap();
        assert_eq!(renamed.remotes.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["upstream"]);
        assert_eq!(git_text(&work, &["config", "branch.main.remote"]), "upstream");
        assert_eq!(renamed.snapshot.branch.upstream.as_deref(), Some("upstream/main"));
        let taken = rename_remote(&backend, &path, "upstream", "upstream", renamed.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(taken.code, "remote_exists");
        let missing = rename_remote(&backend, &path, "nope", "other", renamed.generation, 4)
            .await
            .unwrap_err();
        assert_eq!(missing.code, "remote_missing");
        let invalid = rename_remote(&backend, &path, "upstream", "-x", renamed.generation, 5)
            .await
            .unwrap_err();
        assert_eq!(invalid.code, "remote_name");

        // 推送地址：设置后 `remote -v` 的 push 行不同于 fetch，清除后回到获取地址。
        let mirror = fixture.path().join("mirror.git");
        git(fixture.path(), &["clone", "--bare", repo_key(&origin).as_str(), "mirror.git"]);
        let pushed = set_remote_push_url(&backend, &path, "upstream", Some(&repo_key(&mirror)), renamed.generation, 6)
            .await
            .unwrap();
        assert_eq!(pushed.remotes[0].push_url.as_deref(), Some(repo_key(&mirror).as_str()));
        assert_eq!(pushed.remotes[0].fetch_url, repo_key(&origin));
        assert!(git_text(&work, &["remote", "-v"]).contains(&format!("{} (push)", repo_key(&mirror))));
        let secret = "https://user:ghp_abcdefghijklmnopqrstuvwxyz1234@github.com/acme/app.git";
        let rejected = set_remote_push_url(&backend, &path, "upstream", Some(secret), pushed.generation, 7)
            .await
            .unwrap_err();
        assert_eq!(rejected.code, "remote_secret");
        let cleared = set_remote_push_url(&backend, &path, "upstream", None, pushed.generation, 8)
            .await
            .unwrap();
        assert_eq!(cleared.remotes[0].push_url, None);
        assert!(!git_text(&work, &["config", "--list", "--local"]).contains("pushurl"));
        // 本来就没有推送地址时再清除一次也算成功。
        let cleared = set_remote_push_url(&backend, &path, "upstream", None, cleared.generation, 9)
            .await
            .unwrap();

        // 删除：预览列出将失去上游的分支，清单不一致时不删。
        let preview = remove_remote_preview(&backend, &path, "upstream", cleared.generation, 10)
            .await
            .unwrap();
        assert_eq!(preview.branches, ["main", "side"]);
        let stale = remove_remote(&backend, &path, "upstream", &["main".to_string()], preview.generation, 11)
            .await
            .unwrap_err();
        assert_eq!(stale.code, "remote_branches_changed");
        assert_eq!(git_text(&work, &["remote"]), "upstream");
        let removed = remove_remote(&backend, &path, "upstream", &preview.branches, preview.generation, 12)
            .await
            .unwrap();
        assert!(removed.remotes.is_empty());
        assert_eq!(removed.snapshot.branch.upstream, None);
        assert_eq!(git_text(&work, &["remote"]), "");
        let gone = remove_remote_preview(&backend, &path, "upstream", removed.generation, 13)
            .await
            .unwrap_err();
        assert_eq!(gone.code, "remote_missing");
    }

    #[tokio::test]
    async fn background_fetch_skips_while_a_sync_is_running() {
        let fixture = crate::test_support::git_fixture("auto-fetch-busy");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let held = backend
            .actions
            .enter(action_key("sync", &opened.summary.path))
            .unwrap();
        let skipped = fetch_remote_background(&backend, &opened.summary.path, opened.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(skipped.code, "busy_skipped");
        assert!(backend.remote_checks.get(&opened.summary.path).is_none(), "跳过的一轮没有核对远程");
        drop(held);
        let fetched = fetch_remote_background(&backend, &opened.summary.path, opened.generation, 3)
            .await
            .unwrap();
        assert!(fetched.snapshot.branch.remote_checked_at_ms.is_some());
        assert!(fetched.snapshot.branch.live_remote_checked);
        // 没有外部变更：获取自己推进了正好一格，代次可以替调用方换过去。
        assert_eq!(fetched.fetched_generation, Some(opened.generation + 1));
        assert_eq!(fetched.snapshot.generation, opened.generation + 1);
        // 没有后台获取在途：后台取消什么都不做。
        assert!(!cancel_background_fetch(&backend, &opened.summary.path).unwrap());
    }

    #[tokio::test]
    async fn background_fetch_cancel_only_targets_an_active_background_round() {
        let fixture = crate::test_support::git_fixture("auto-fetch-cancel-scope");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let key = opened.summary.path.clone();
        // 手动远程操作在途（没有后台登记）时，后台取消不碰仓库级的远程取消令牌。
        let before = backend.scheduler.remote_token_for_test(&key);
        assert!(!cancel_background_fetch(&backend, &key).unwrap());
        assert!(!before.is_cancelled());
        let entry = backend.background_fetches.enter(&key);
        assert!(cancel_background_fetch(&backend, &key).unwrap());
        assert!(before.is_cancelled());
        drop(entry);
        assert!(!cancel_background_fetch(&backend, &key).unwrap());
    }

    /// 后台获取进行中仓库被外部改动（watcher 推进代次）：不给出「获取自身代次」，
    /// 拿着获取前代次换算出来的值去放弃修改会被代次检查拒绝，文件不动。
    #[cfg(unix)]
    #[tokio::test]
    async fn background_fetch_withholds_its_generation_after_an_external_change() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::test_support::git_fixture("auto-fetch-external-change");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let script = fixture.path().join("slow-upload-pack.sh");
        fs::write(&script, "#!/bin/sh\nsleep 1\nexec git-upload-pack \"$@\"\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        git(&work, &["config", "remote.origin.uploadpack", script.to_str().unwrap()]);
        fs::write(work.join("file.txt"), "base\nlocal edit\n").unwrap();
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let path = opened.summary.path.clone();
        let from = opened.generation;
        let external = async {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            // 编辑器保存了文件：watcher 推进代次。
            fs::write(work.join("file.txt"), "base\nlocal edit\nsaved again\n").unwrap();
            backend.scheduler.bump_generation(&path)
        };
        let (result, _bumped) = tokio::join!(fetch_remote_background(&backend, &path, from, 2), external);
        match result {
            Ok(fetched) => {
                assert_eq!(fetched.fetched_generation, None);
                assert!(fetched.snapshot.generation > from + 1);
            }
            Err(error) => assert_eq!(error.generation, None, "{error:?}"),
        }
        // 前端若仍把获取前代次换成 from + 1，这次放弃修改必须被拒绝。
        let rejected = crate::git::resolve::discard_changes(&backend, &path, &["file.txt".to_string()], true, from + 1, 3)
            .await
            .unwrap_err();
        assert_eq!(rejected.code, "stale");
        assert_eq!(fs::read_to_string(work.join("file.txt")).unwrap(), "base\nlocal edit\nsaved again\n");
    }

    /// 用真实文件监听把变化窗口交给 note_watch_batch，记下每次推进出的代次。
    fn watch_like_app(backend: &Arc<Backend>, path: &str) -> (crate::watch::WatchHub, Arc<std::sync::Mutex<Vec<u64>>>) {
        let bumps = Arc::new(std::sync::Mutex::new(Vec::new()));
        let hub = crate::watch::WatchHub::new();
        let (watched, events_backend, recorded) = (path.to_string(), Arc::clone(backend), Arc::clone(&bumps));
        hub.watch(
            PathBuf::from(path),
            Arc::new(move |batch: crate::watch::ChangeBatch| {
                if let Some(generation) = note_watch_batch(&events_backend, &watched, &batch) {
                    recorded.lock().unwrap().push(generation);
                }
            }),
            Arc::new(|| {}),
        )
        .unwrap();
        (hub, bumps)
    }

    /// 等监听把已经发生的写入报完（去抖 300ms）：一段时间内没有新的推进就算安静。
    async fn settle_watch(bumps: &std::sync::Mutex<Vec<u64>>) {
        let mut seen = usize::MAX;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(900)).await;
            let now = bumps.lock().unwrap().len();
            if now == seen {
                return;
            }
            seen = now;
        }
    }

    /// R1：后台获取确有新提交（写入 .git/refs/remotes 与其 reflog）时，监听报出的这些写入归属获取，
    /// 不再推进代次；拿获取换出的代次（获取前 + 1）同时发起的推送成功。
    #[tokio::test]
    async fn background_fetch_own_remote_ref_writes_do_not_block_a_concurrent_push() {
        let fixture = crate::test_support::git_fixture("auto-fetch-own-refs");
        let backend = Arc::new(fixture.backend());
        let (origin, work) = seed_bare(&fixture);
        // 另一位协作者推送了新分支：获取会真的写入新的远程跟踪引用。
        git(fixture.path(), &["clone", repo_key(&origin).as_str(), "other"]);
        let other = fixture.path().join("other");
        git(&other, &["switch", "-c", "feature"]);
        fs::write(other.join("feature.txt"), "feature\n").unwrap();
        git(&other, &["add", "--", "feature.txt"]);
        git(&other, &["commit", "-m", "feature"]);
        git(&other, &["push", "origin", "feature"]);
        // 本地领先一个提交，等着推送。
        fs::write(work.join("local.txt"), "local\n").unwrap();
        git(&work, &["add", "--", "local.txt"]);
        git(&work, &["commit", "-m", "local"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let path = opened.summary.path.clone();
        let (hub, bumps) = watch_like_app(&backend, &path);
        settle_watch(&bumps).await;
        let from = backend.scheduler.current_generation(&path);
        bumps.lock().unwrap().clear();

        let fetched = fetch_remote_background(&backend, &path, from, 2).await.unwrap();
        assert_eq!(fetched.fetched_generation, Some(from + 1));
        assert!(work.join(".git/refs/remotes/origin/feature").exists(), "获取应写入新的远程跟踪引用");
        settle_watch(&bumps).await;
        assert!(bumps.lock().unwrap().is_empty(), "获取自身的远程引用写入被当成外部变更: {:?}", bumps.lock().unwrap());
        assert_eq!(backend.scheduler.current_generation(&path), from + 1);

        let pushed = push_branch(&backend, &path, from + 1, 3, None).await.unwrap();
        assert_eq!(pushed.branch.ahead, Some(0));
        assert_eq!(
            git_text(&origin, &["rev-parse", "main"]),
            git_text(&work, &["rev-parse", "HEAD"])
        );
        // 回合结束后再改远程跟踪引用（如终端里另行获取）仍按外部变更推进代次。
        bumps.lock().unwrap().clear();
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        git(&work, &["update-ref", "refs/remotes/origin/feature", "HEAD"]);
        settle_watch(&bumps).await;
        assert!(!bumps.lock().unwrap().is_empty(), "回合外的远程引用变化必须推进代次");
        hub.stop();
    }

    /// 后台获取期间工作区被外部改动：这一窗口不只有远程引用，照常推进代次；
    /// 拿获取前代次换出的值放弃修改被代次检查拒绝，文件不动。
    #[cfg(unix)]
    #[tokio::test]
    async fn background_fetch_round_still_reports_external_worktree_changes() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::test_support::git_fixture("auto-fetch-own-refs-external");
        let backend = Arc::new(fixture.backend());
        let (origin, work) = seed_bare(&fixture);
        git(fixture.path(), &["clone", repo_key(&origin).as_str(), "other"]);
        let other = fixture.path().join("other");
        git(&other, &["switch", "-c", "feature"]);
        git(&other, &["commit", "--allow-empty", "-m", "feature"]);
        git(&other, &["push", "origin", "feature"]);
        let script = fixture.path().join("slow-upload-pack.sh");
        fs::write(&script, "#!/bin/sh\nsleep 1\nexec git-upload-pack \"$@\"\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        git(&work, &["config", "remote.origin.uploadpack", script.to_str().unwrap()]);
        fs::write(work.join("file.txt"), "base\nlocal edit\n").unwrap();
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let path = opened.summary.path.clone();
        let (hub, bumps) = watch_like_app(&backend, &path);
        settle_watch(&bumps).await;
        let from = backend.scheduler.current_generation(&path);
        bumps.lock().unwrap().clear();
        let external = async {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            fs::write(work.join("file.txt"), "base\nlocal edit\nsaved again\n").unwrap();
        };
        let (result, ()) = tokio::join!(fetch_remote_background(&backend, &path, from, 2), external);
        settle_watch(&bumps).await;
        assert!(!bumps.lock().unwrap().is_empty(), "获取期间的工作区变化必须推进代次");
        if let Ok(fetched) = &result {
            // 外部变更与获取同在一个回合：获取不能再被当成唯一变化。
            assert!(fetched.fetched_generation.is_none() || backend.scheduler.current_generation(&path) > from + 1);
        }
        let rejected = crate::git::resolve::discard_changes(&backend, &path, &["file.txt".to_string()], true, from + 1, 3)
            .await
            .unwrap_err();
        assert_eq!(rejected.code, "stale");
        assert_eq!(fs::read_to_string(work.join("file.txt")).unwrap(), "base\nlocal edit\nsaved again\n");
        hub.stop();
    }

    #[test]
    fn watch_batches_are_owned_only_inside_a_background_round() {
        use crate::watch::ChangeBatch;
        use std::time::{Duration, Instant};
        let fixture = crate::test_support::git_fixture("auto-fetch-round-window");
        let backend = fixture.backend();
        let key = "/repo";
        let before = Instant::now();
        std::thread::sleep(Duration::from_millis(5));
        let batch = |remote_refs_only: bool, first: Instant, last: Instant| ChangeBatch { remote_refs_only, first, last };
        // 没有登记过回合：照常推进。
        let now = Instant::now();
        let base = backend.scheduler.current_generation(key);
        assert_eq!(note_watch_batch(&backend, key, &batch(true, now, now)), Some(base + 1));
        let entry = backend.background_fetches.enter(key);
        let inside = Instant::now();
        assert_eq!(note_watch_batch(&backend, key, &batch(true, inside, inside)), None);
        // 其他路径（工作区、索引、packed-refs 等）在回合内也照常推进。
        assert_eq!(note_watch_batch(&backend, key, &batch(false, inside, inside)), Some(base + 2));
        // 窗口起点早于回合开始：不能确认是这次获取写的。
        assert_eq!(note_watch_batch(&backend, key, &batch(true, before, inside)), Some(base + 3));
        drop(entry);
        let after = Instant::now();
        assert_eq!(note_watch_batch(&backend, key, &batch(true, inside, after)), None, "投递余量内仍归属获取");
        let late = after + FETCH_ROUND_EVENT_GRACE + Duration::from_millis(1);
        assert_eq!(note_watch_batch(&backend, key, &batch(true, inside, late)), Some(base + 4));
        assert!(note_watch_batch(&backend, "/other", &batch(true, inside, inside)).is_some());
    }

    #[test]
    fn branch_remote_config_lists_only_branches_on_that_remote() {
        let raw = b"branch.main.remote\norigin\0branch.feat/x.y.remote\norigin\0branch.other.remote\nfork\0";
        assert_eq!(parse_branch_remotes(raw, "origin"), ["feat/x.y", "main"]);
        assert_eq!(parse_branch_remotes(raw, "fork"), ["other"]);
        assert!(parse_branch_remotes(b"", "origin").is_empty());
    }

    #[tokio::test]
    async fn fetch_does_not_touch_worktree_and_fast_forward_pull_refreshes() {
        let fixture = crate::test_support::git_fixture("fetch-pull");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        let other = fixture.path().join("other");
        git(
            fixture.path(),
            &["clone", repo_key(&origin).as_str(), "other"],
        );
        fs::write(other.join("file.txt"), "base\nupstream\n").unwrap();
        git(&other, &["commit", "-am", "upstream"]);
        git(&other, &["push"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let before = fs::read(work.join("file.txt")).unwrap();
        let head = git_text(&work, &["rev-parse", "HEAD"]);
        let fetched = fetch_remote(&backend, &opened.summary.path, opened.generation, 2, None)
            .await
            .unwrap();
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), before);
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), head);
        assert_eq!(fetched.branch.behind, Some(1));
        assert!(fetched.branch.live_remote_checked);
        assert!(!fetched.branch.remote_check_stale);
        assert!(fetched.branch.remote_checked_at_ms.is_some());
        let pulled = pull_fast_forward(&backend, &opened.summary.path, fetched.generation, 3, None)
            .await
            .unwrap();
        assert_eq!(
            fs::read(work.join("file.txt")).unwrap(),
            b"base\nupstream\n"
        );
        assert_eq!(pulled.branch.behind, Some(0));
        assert_eq!(pulled.branch.ahead, Some(0));
        assert_eq!(
            git_text(&work, &["log", "-1", "--format=%P"])
                .split_whitespace()
                .count(),
            1,
            "快进不创建合并提交"
        );
        assert!(pulled.branch.live_remote_checked);
        backend.remote_checks.note(&opened.summary.path, 1);
        let stale = refresh_status(&backend, &opened.summary.path, pulled.generation, 4)
            .await
            .unwrap();
        assert!(stale.branch.remote_check_stale);
        assert!(!stale.branch.live_remote_checked);
        assert_eq!(stale.branch.remote_checked_at_ms, Some(1));
    }

    #[tokio::test]
    async fn divergence_is_not_merged_or_force_pushed_and_duplicate_sync_is_rejected() {
        let fixture = crate::test_support::git_fixture("diverge");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        let other = fixture.path().join("other");
        git(
            fixture.path(),
            &["clone", repo_key(&origin).as_str(), "other"],
        );
        fs::write(other.join("file.txt"), "base\nupstream\n").unwrap();
        git(&other, &["commit", "-am", "upstream"]);
        git(&other, &["push"]);
        fs::write(work.join("file.txt"), "base\nlocal\n").unwrap();
        git(&work, &["commit", "-am", "local"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let before = fs::read(work.join("file.txt")).unwrap();
        let head = git_text(&work, &["rev-parse", "HEAD"]);
        let origin_head = git_text(
            fixture.path(),
            &["--git-dir", "origin.git", "rev-parse", "main"],
        );
        let pulled = pull_fast_forward(&backend, &opened.summary.path, opened.generation, 2, None)
            .await
            .unwrap_err();
        assert_eq!(pulled.code, "diverged");
        assert!(pulled.message.contains("合并"));
        assert!(pulled.message.contains("变基"));
        assert!(pulled.message.contains("当前分支没有移动"));
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), before);
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), head);
        let pushed = push_branch(
            &backend,
            &opened.summary.path,
            pulled.generation.unwrap(),
            3,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(pushed.code, "push_rejected");
        assert!(pushed.message.contains("没有强行推送"));
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            origin_head
        );
        let _held = backend
            .actions
            .enter(action_key("sync", &opened.summary.path))
            .unwrap();
        let duplicate = fetch_remote(
            &backend,
            &opened.summary.path,
            pushed.generation.unwrap(),
            4,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(duplicate.code, "duplicate");
    }

    #[tokio::test]
    async fn detached_pull_keeps_the_existing_explanation() {
        let fixture = crate::test_support::git_fixture("detached-pull");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["checkout", "--detach"]);
        let opened = add_repository(&backend, &repo_key(&repo), 1).await.unwrap();
        let head = git_text(&repo, &["rev-parse", "HEAD"]);
        let pulled = pull_fast_forward(&backend, &opened.summary.path, opened.generation, 2, None)
            .await
            .unwrap_err();
        assert_eq!(pulled.code, "detached");
        assert!(pulled.message.contains("游离"));
        assert_eq!(git_text(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(fs::read_to_string(repo.join("file.txt")).unwrap(), "base\n");
    }

    #[tokio::test]
    async fn publish_sets_upstream_and_commit_push_retries_only_the_push() {
        let fixture = crate::test_support::git_fixture("publish-push");
        let backend = fixture.backend();
        let origin = fixture.path().join("origin.git");
        git(
            fixture.path(),
            &["init", "--bare", "-b", "main", "origin.git"],
        );
        let work = fixture.repo("local");
        git(&work, &["init", "-b", "main"]);
        fs::write(work.join("file.txt"), "one\n").unwrap();
        git(&work, &["add", "--", "file.txt"]);
        git(&work, &["commit", "-m", "one"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let added = add_remote(
            &backend,
            &opened.summary.path,
            "origin",
            &repo_key(&origin),
            opened.generation,
            2,
        )
        .await
        .unwrap();
        assert!(added.snapshot.branch.upstream.is_none());
        let published = publish_branch(
            &backend,
            &opened.summary.path,
            "origin",
            added.generation,
            3,
            None,
        )
        .await
        .unwrap();
        assert_eq!(published.branch.upstream.as_deref(), Some("origin/main"));
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            git_text(&work, &["rev-parse", "HEAD"])
        );
        fs::write(work.join("file.txt"), "one\ntwo\n").unwrap();
        let staged = stage_files(
            &backend,
            &opened.summary.path,
            &["file.txt".into()],
            published.generation,
            4,
        )
        .await
        .unwrap();
        let report = commit_and_push(&backend, &opened.summary.path, "two", staged.generation, 5)
            .await
            .unwrap();
        assert!(report.committed);
        assert!(report.pushed);
        assert!(!report.retry_push);
        assert!(report.summary.contains("推送已完成"));
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            report.oid
        );
        let other = fixture.path().join("other");
        git(
            fixture.path(),
            &["clone", repo_key(&origin).as_str(), "other"],
        );
        fs::write(other.join("file.txt"), "one\nupstream\n").unwrap();
        git(&other, &["commit", "-am", "upstream"]);
        git(&other, &["push"]);
        fs::write(work.join("file.txt"), "one\ntwo\nlocal\n").unwrap();
        let staged = stage_files(
            &backend,
            &opened.summary.path,
            &["file.txt".into()],
            report.generation,
            6,
        )
        .await
        .unwrap();
        let failed = commit_and_push(
            &backend,
            &opened.summary.path,
            "local only",
            staged.generation,
            7,
        )
        .await
        .unwrap();
        assert!(failed.committed);
        assert!(!failed.pushed);
        assert!(failed.retry_push);
        assert!(failed.push_error.unwrap().contains("没有强行推送"));
        let commits = git_text(&work, &["rev-list", "--count", "HEAD"]);
        let origin_head = git_text(
            fixture.path(),
            &["--git-dir", "origin.git", "rev-parse", "main"],
        );
        let again = push_branch(&backend, &opened.summary.path, failed.generation, 8, None)
            .await
            .unwrap_err();
        assert_eq!(again.code, "push_rejected");
        assert_eq!(git_text(&work, &["rev-list", "--count", "HEAD"]), commits);
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            origin_head
        );
        assert_ne!(origin_head, failed.oid);
        let empty = commit_and_push(&backend, &opened.summary.path, "   ", failed.generation, 9)
            .await
            .unwrap_err();
        assert_eq!(empty.code, "empty_message");
        assert_eq!(git_text(&work, &["rev-list", "--count", "HEAD"]), commits);
    }

    #[tokio::test]
    async fn create_worktree_adds_branch_in_new_directory_without_touching_current_work() {
        let fixture = crate::test_support::git_fixture("create-worktree");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        fs::write(work.join("file.txt"), "local edit\n").unwrap();
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let parent = repo_key(fixture.path());

        for bad in ["", "..", "a/b", "-x", "a\\b"] {
            let error = create_worktree(&backend, &opened.summary.path, "topic", "main", &parent, bad, opened.generation, 2)
                .await
                .unwrap_err();
            assert_eq!(error.code, "worktree_directory", "{bad}");
        }
        let occupied = create_worktree(&backend, &opened.summary.path, "topic", "main", &parent, "work", opened.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(occupied.code, "worktree_destination");
        let invalid = create_worktree(&backend, &opened.summary.path, "bad..name", "main", &parent, "wt", opened.generation, 4)
            .await
            .unwrap_err();
        assert_eq!(invalid.code, "branch_invalid");
        assert!(!fixture.path().join("wt").exists());

        let created = create_worktree(&backend, &opened.summary.path, "topic", "main", &parent, "work-topic", opened.generation, 5)
            .await
            .unwrap();
        assert_eq!(created.branch, "topic");
        let target = fixture.path().join("work-topic");
        assert_eq!(created.path, repo_key(&canonical_existing(&target).unwrap()));
        assert_eq!(git_text(&target, &["symbolic-ref", "--short", "HEAD"]), "topic");
        assert_eq!(fs::read_to_string(target.join("file.txt")).unwrap().replace("\r\n", "\n"), "base\n");
        // 当前工作区不切换、不动未提交改动。
        assert_eq!(git_text(&work, &["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(fs::read_to_string(work.join("file.txt")).unwrap(), "local edit\n");
        assert!(created.generation > opened.generation);

        let duplicate = create_worktree(&backend, &opened.summary.path, "topic", "main", &parent, "again", created.generation, 6)
            .await
            .unwrap_err();
        assert_eq!(duplicate.code, "branch_duplicate");
        assert!(!fixture.path().join("again").exists());
    }

    #[tokio::test]
    async fn branches_are_created_switched_and_protected() {
        let fixture = crate::test_support::git_fixture("branches");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let invalid = create_branch(
            &backend,
            &opened.summary.path,
            "bad..name",
            opened.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(invalid.code, "branch_invalid");
        assert!(!git_text(&work, &["branch", "--list"]).contains("bad..name"));
        let created = create_branch(
            &backend,
            &opened.summary.path,
            "feature",
            opened.generation,
            3,
        )
        .await
        .unwrap();
        assert!(created
            .branches
            .iter()
            .any(|branch| branch.name == "feature" && !branch.remote));
        assert_eq!(created.snapshot.branch.name.as_deref(), Some("main"));
        let duplicate = create_branch(
            &backend,
            &opened.summary.path,
            "feature",
            created.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(duplicate.code, "branch_duplicate");
        let switched = switch_branch(
            &backend,
            &opened.summary.path,
            "feature",
            created.generation,
            5,
        )
        .await
        .unwrap();
        assert_eq!(switched.snapshot.branch.name.as_deref(), Some("feature"));
        fs::write(work.join("file.txt"), "changed\n").unwrap();
        git(&work, &["commit", "-am", "feature work"]);
        let back = switch_branch(
            &backend,
            &opened.summary.path,
            "main",
            switched.generation,
            6,
        )
        .await
        .unwrap();
        fs::write(work.join("file.txt"), "dirty\n").unwrap();
        let blocked = switch_branch(
            &backend,
            &opened.summary.path,
            "feature",
            back.generation,
            7,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "local_changes");
        assert!(blocked.message.contains("临时保存"));
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), b"dirty\n");
        assert_eq!(git_text(&work, &["branch", "--show-current"]), "main");
        fs::write(work.join("file.txt"), "base\n").unwrap();
        let generation = blocked.generation.expect("switch failure generation");
        let current = delete_branch(&backend, &opened.summary.path, "main", false, generation, 8)
            .await
            .unwrap_err();
        assert_eq!(current.code, "branch_current");
        let unmerged = delete_branch(
            &backend,
            &opened.summary.path,
            "feature",
            false,
            generation,
            9,
        )
        .await
        .unwrap_err();
        assert_eq!(unmerged.code, "branch_unmerged");
        assert!(git_text(&work, &["branch", "--list"]).contains("feature"));
        let removed = delete_branch(
            &backend,
            &opened.summary.path,
            "feature",
            true,
            unmerged.generation.expect("delete failure generation"),
            10,
        )
        .await
        .unwrap();
        assert!(!removed
            .branches
            .iter()
            .any(|branch| !branch.remote && branch.name == "feature"));
        git(&work, &["branch", "occupied"]);
        let linked = fixture.path().join("linked");
        git(
            &work,
            &["worktree", "add", repo_key(&linked).as_str(), "occupied"],
        );
        let protected = delete_branch(
            &backend,
            &opened.summary.path,
            "occupied",
            true,
            removed.generation,
            11,
        )
        .await
        .unwrap_err();
        assert_eq!(protected.code, "branch_worktree");
        assert!(
            protected.message.contains(&linked.display().to_string())
                || protected.message.contains("linked")
        );
        assert!(git_text(&work, &["branch", "--list"]).contains("occupied"));
    }

    #[tokio::test]
    async fn create_branch_from_creates_and_switches_atomically_and_reports_dirty_switch_failure() {
        let fixture = crate::test_support::git_fixture("create-branch-from");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();

        // 在同一把写锁内创建并切换到含斜杠的新分支，只推进一个 generation。
        let switched = create_branch_from(
            &backend,
            &opened.summary.path,
            "feature/login",
            "main",
            true,
            opened.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(switched.generation, opened.generation + 1);
        assert_eq!(
            switched.snapshot.branch.name.as_deref(),
            Some("feature/login")
        );
        assert_eq!(
            git_text(&work, &["branch", "--show-current"]),
            "feature/login"
        );

        // 在 feature/login 上提交 file.txt 改动后再脏改工作区，从不同起点 main 创建并切换时应保留分支并报 local_changes。
        fs::write(work.join("file.txt"), "login version\n").unwrap();
        git(&work, &["commit", "-am", "login commit"]);
        fs::write(work.join("file.txt"), "uncommitted edit\n").unwrap();
        let gen = backend.scheduler.bump_generation(&repo_key(&work));
        let blocked = create_branch_from(
            &backend,
            &opened.summary.path,
            "hotfix/other",
            "main",
            true,
            gen,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "local_changes");
        assert!(blocked
            .message
            .contains("分支 hotfix/other 已创建，但没有切换过去"));
        assert!(git_text(&work, &["branch", "--list"]).contains("hotfix/other"));
        assert_eq!(
            git_text(&work, &["branch", "--show-current"]),
            "feature/login"
        );
    }

    #[tokio::test]
    async fn remote_branch_delete_requires_confirmation_and_preserves_tag_on_repeat() {
        let fixture = crate::test_support::git_fixture("remote-branch");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        git(&work, &["push", "origin", "HEAD:refs/heads/topic", "HEAD:refs/tags/topic"]);
        let tag = git_text(&origin, &["rev-parse", "refs/tags/topic"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let held = delete_remote_branch(
            &backend,
            &opened.summary.path,
            "origin",
            "topic",
            false,
            opened.generation,
            2,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(held.code, "confirm_required");
        assert_eq!(git_text(&origin, &["rev-parse", "refs/heads/topic"]), tag);
        let removed = delete_remote_branch(
            &backend,
            &opened.summary.path,
            "origin",
            "topic",
            true,
            opened.generation,
            3,
            None,
        )
        .await
        .unwrap();
        assert!(git_text(&origin, &["branch", "--list", "topic"]).is_empty());
        assert!(!removed
            .branches
            .iter()
            .any(|branch| branch.remote && branch.name == "origin/topic"));

        // 模拟远程已删除、客户端仍持有旧跟踪引用的状态。
        git(&work, &["update-ref", "refs/remotes/origin/topic", "HEAD"]);
        let removed = delete_remote_branch(
            &backend,
            &opened.summary.path,
            "origin",
            "topic",
            true,
            removed.generation,
            4,
            None,
        )
        .await
        .unwrap();
        assert!(!removed
            .branches
            .iter()
            .any(|branch| branch.remote && branch.name == "origin/topic"));
        assert_eq!(git_text(&origin, &["rev-parse", "refs/tags/topic"]), tag);
    }

    #[tokio::test]
    async fn fetch_branches_returns_discovered_and_pruned_refs_with_current_snapshot() {
        let fixture = crate::test_support::git_fixture("fetch-branches");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        git(&origin, &["branch", "new-topic", "main"]);
        git(&work, &["update-ref", "refs/remotes/origin/old-topic", "HEAD"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let state = fetch_branches(&backend, &opened.summary.path, opened.generation, 2, None).await.unwrap();
        assert!(state.branches.iter().any(|b| b.remote && b.name == "origin/new-topic"));
        assert!(!state.branches.iter().any(|b| b.remote && b.name == "origin/old-topic"));
        assert_eq!(state.snapshot.generation, state.generation);
    }

    #[tokio::test]
    async fn push_to_named_remote_reaches_the_second_remote_without_moving_upstream() {
        let fixture = crate::test_support::git_fixture("push-second-remote");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        git(
            fixture.path(),
            &["clone", "--bare", repo_key(&work).as_str(), "mirror.git"],
        );
        let mirror = fixture.path().join("mirror.git");
        git(&work, &["remote", "add", "mirror", repo_key(&mirror).as_str()]);
        fs::write(work.join("file.txt"), "next\n").unwrap();
        git(&work, &["commit", "-am", "next"]);
        let head = git_text(&work, &["rev-parse", "HEAD"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let missing = push_to_remote(&backend, &opened.summary.path, "nowhere", opened.generation, 2, None)
            .await
            .unwrap_err();
        assert_eq!(missing.code, "remote_missing");
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        let pushed = push_to_remote(&backend, &opened.summary.path, "mirror", generation, 3, None)
            .await
            .unwrap();
        assert_eq!(
            git_text(fixture.path(), &["--git-dir", "mirror.git", "rev-parse", "main"]).trim(),
            head.trim()
        );
        // 上游仍是 origin/main，origin 没有收到这次推送。
        assert_eq!(pushed.branch.upstream.as_deref(), Some("origin/main"));
        assert_ne!(
            git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]).trim(),
            head.trim()
        );
        // 没有进行中的远程操作时取消不报错，也不影响随后的推送。
        cancel_remote(&backend, &opened.summary.path).unwrap();
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        push_branch(&backend, &opened.summary.path, generation, 4, None).await.unwrap();
        assert_eq!(
            git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]).trim(),
            head.trim()
        );
    }

    #[tokio::test]
    async fn remote_short_name_taken_can_be_checked_out_under_a_new_name() {
        let fixture = crate::test_support::git_fixture("track-as");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        git(&work, &["remote", "add", "upstream", repo_key(&origin).as_str()]);
        git(&work, &["fetch", "upstream"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let held = switch_branch(&backend, &opened.summary.path, "upstream/main", opened.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(held.code, "branch_upstream_mismatch");
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        let taken = track_remote_as(&backend, &opened.summary.path, "upstream/main", "main", generation, 3)
            .await
            .unwrap_err();
        assert_eq!(taken.code, "branch_duplicate");
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        let state = track_remote_as(&backend, &opened.summary.path, "upstream/main", "upstream-main", generation, 4)
            .await
            .unwrap();
        assert_eq!(state.snapshot.branch.name.as_deref(), Some("upstream-main"));
        assert_eq!(state.snapshot.branch.upstream.as_deref(), Some("upstream/main"));
        let main = state.branches.iter().find(|branch| !branch.remote && branch.name == "main").unwrap();
        assert_eq!(main.upstream.as_deref(), Some("origin/main"));
    }

    fn record(name: &str, remote: bool, upstream: Option<&str>) -> BranchRecord {
        BranchRecord {
            name: name.to_string(),
            remote,
            current: false,
            upstream: upstream.map(str::to_string),
            worktree: None,
            target_oid: None,
            merged: false,
        }
    }

    #[test]
    fn remote_switch_reuses_local_only_when_upstream_matches() {
        let branches = vec![
            record("feature", false, None),
            record("origin/feature", true, None),
            record("tracked", false, Some("origin/tracked")),
            record("origin/tracked", true, None),
            record("origin/fresh", true, None),
            record("other", false, Some("upstream/other")),
            record("upstream/other", true, None),
            record("origin/other", true, None),
            record("origin/feature", false, None),
        ];
        assert!(
            matches!(switch_plan(&branches, "feature"), SwitchPlan::Local(name) if name == "feature")
        );
        assert!(matches!(
            switch_plan(&branches, "origin/feature"),
            SwitchPlan::UpstreamMismatch { local, selected }
                if local == "feature" && selected == "origin/feature"
        ));
        assert!(
            matches!(switch_plan(&branches, "origin/tracked"), SwitchPlan::Local(name) if name == "tracked")
        );
        assert!(
            matches!(switch_plan(&branches, "origin/fresh"), SwitchPlan::Track(name) if name == "origin/fresh")
        );
        assert!(matches!(
            switch_plan(&branches, "origin/other"),
            SwitchPlan::UpstreamMismatch { local, .. } if local == "other"
        ));
        assert!(
            matches!(switch_plan(&branches, "upstream/other"), SwitchPlan::Local(name) if name == "other")
        );
        assert!(matches!(
            switch_plan(&branches, "missing"),
            SwitchPlan::Missing
        ));
        let exact_name = vec![
            record("origin/feature", true, None),
            record("origin/feature", false, Some("origin/main")),
        ];
        assert!(matches!(
            switch_plan(&exact_name, "origin/feature"),
            SwitchPlan::Track(name) if name == "origin/feature"
        ));
        let forced = vec![OsString::from("branch"), OsString::from("--force")];
        assert_eq!(reject_force(&forced).unwrap_err().code, "force_rejected");
        assert!(reject_force(&[OsString::from("--force-with-lease")]).is_err());
    }

    #[tokio::test]
    async fn remote_switch_does_not_move_head_onto_unrelated_local_branch() {
        let fixture = crate::test_support::git_fixture("remote-switch");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        let other = fixture.path().join("other");
        git(
            fixture.path(),
            &["clone", repo_key(&origin).as_str(), "other"],
        );
        git(&other, &["switch", "-c", "feature"]);
        fs::write(other.join("feature.txt"), "remote-b\n").unwrap();
        git(&other, &["add", "--", "feature.txt"]);
        git(&other, &["commit", "-m", "remote feature"]);
        git(&other, &["push", "-u", "origin", "feature"]);
        git(&work, &["fetch", "origin"]);
        git(&work, &["branch", "feature"]);
        let main_oid = git_text(&work, &["rev-parse", "HEAD"]);
        let local_feature = git_text(&work, &["rev-parse", "feature"]);
        let remote_feature = git_text(&work, &["rev-parse", "origin/feature"]);
        assert_eq!(local_feature, main_oid);
        assert_ne!(local_feature, remote_feature);
        fs::write(work.join("file.txt"), "base\ndirty\n").unwrap();
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let blocked = switch_branch(
            &backend,
            &opened.summary.path,
            "origin/feature",
            opened.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "branch_upstream_mismatch");
        assert!(blocked.message.contains("origin/feature"));
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), main_oid);
        assert_eq!(git_text(&work, &["branch", "--show-current"]), "main");
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), b"base\ndirty\n");
        assert!(!work.join("feature.txt").exists());

        fs::write(work.join("file.txt"), "base\n").unwrap();
        git(
            &work,
            &["branch", "--set-upstream-to=origin/main", "feature"],
        );
        let wrong_upstream = switch_branch(
            &backend,
            &opened.summary.path,
            "origin/feature",
            blocked.generation.expect("mismatch generation"),
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(wrong_upstream.code, "branch_upstream_mismatch");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), main_oid);
        assert!(!work.join("feature.txt").exists());

        git(
            &work,
            &["branch", "--set-upstream-to=origin/feature", "feature"],
        );
        let switched = switch_branch(
            &backend,
            &opened.summary.path,
            "origin/feature",
            wrong_upstream
                .generation
                .expect("second mismatch generation"),
            4,
        )
        .await
        .unwrap();
        assert_eq!(switched.snapshot.branch.name.as_deref(), Some("feature"));
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), local_feature);
        assert_ne!(git_text(&work, &["rev-parse", "HEAD"]), remote_feature);
        assert!(!work.join("feature.txt").exists());
        let back = switch_branch(
            &backend,
            &opened.summary.path,
            "main",
            switched.generation,
            5,
        )
        .await
        .unwrap();
        git(&work, &["branch", "-D", "feature"]);
        let tracked = switch_branch(
            &backend,
            &opened.summary.path,
            "origin/feature",
            back.generation,
            6,
        )
        .await
        .unwrap();
        assert_eq!(tracked.snapshot.branch.name.as_deref(), Some("feature"));
        assert_eq!(
            tracked.snapshot.branch.upstream.as_deref(),
            Some("origin/feature")
        );
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), remote_feature);
        assert_eq!(fs::read(work.join("feature.txt")).unwrap(), b"remote-b\n");
    }

    fn upstream_configured(dir: &Path) -> bool {
        Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args([
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "@{upstream}",
            ])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::test_support::isolated_gitconfig(),
            )
            .output()
            .unwrap()
            .status
            .success()
    }

    #[tokio::test]
    async fn rejected_publish_associates_without_push_then_fast_forwards() {
        let fixture = crate::test_support::git_fixture("associate-ff");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        git(&work, &["branch", "--unset-upstream"]);
        let other = fixture.path().join("other");
        git(
            fixture.path(),
            &["clone", repo_key(&origin).as_str(), "other"],
        );
        fs::write(other.join("file.txt"), "base\nremote\n").unwrap();
        git(&other, &["commit", "-am", "remote"]);
        git(&other, &["push"]);
        let remote_oid = git_text(
            fixture.path(),
            &["--git-dir", "origin.git", "rev-parse", "main"],
        );
        let local_oid = git_text(&work, &["rev-parse", "HEAD"]);
        assert_ne!(local_oid, remote_oid);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        assert!(opened.snapshot.branch.upstream.is_none());
        let published = publish_branch(&backend, &opened.summary.path, "", opened.generation, 2, None)
            .await
            .unwrap_err();
        assert_eq!(published.code, "push_rejected");
        assert!(published.message.contains("只关联上游"));
        assert!(published.message.contains("快进拉取"));
        assert!(published.message.contains("没有强行推送"));
        assert!(!published.message.contains("请先拉取或合并"));
        assert!(!upstream_configured(&work));
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            remote_oid
        );
        let pulled = pull_fast_forward(
            &backend,
            &opened.summary.path,
            published.generation.expect("publish generation"),
            3,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(pulled.code, "no_upstream");
        assert!(pulled.message.contains("只关联上游"));
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), b"base\n");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), local_oid);
        let retried = push_branch(
            &backend,
            &opened.summary.path,
            pulled.generation.expect("pull generation"),
            4,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(retried.code, "push_rejected");
        assert_ne!(retried.code, "no_upstream");
        assert_eq!(git_text(&work, &["rev-list", "--count", "HEAD"]), "1");
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            remote_oid
        );
        let associated = associate_upstream(
            &backend,
            &opened.summary.path,
            "",
            retried.generation.expect("retry generation"),
            5,
        )
        .await
        .unwrap();
        assert_eq!(associated.branch.upstream.as_deref(), Some("origin/main"));
        assert!(associated.branch.live_remote_checked);
        assert_eq!(associated.branch.behind, Some(1));
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), b"base\n");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), local_oid);
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            remote_oid
        );
        let forwarded = pull_fast_forward(&backend, &opened.summary.path, associated.generation, 6, None)
            .await
            .unwrap();
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), b"base\nremote\n");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), remote_oid);
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            remote_oid
        );
        assert_eq!(forwarded.branch.ahead, Some(0));
        assert_eq!(forwarded.branch.behind, Some(0));
    }

    #[tokio::test]
    async fn associate_does_not_merge_or_force_when_histories_diverge() {
        let fixture = crate::test_support::git_fixture("associate-diverge");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        git(&work, &["branch", "--unset-upstream"]);
        let other = fixture.path().join("other");
        git(
            fixture.path(),
            &["clone", repo_key(&origin).as_str(), "other"],
        );
        fs::write(other.join("file.txt"), "base\nremote\n").unwrap();
        git(&other, &["commit", "-am", "remote"]);
        git(&other, &["push"]);
        fs::write(work.join("file.txt"), "base\nlocal\n").unwrap();
        git(&work, &["commit", "-am", "local"]);
        let remote_oid = git_text(
            fixture.path(),
            &["--git-dir", "origin.git", "rev-parse", "main"],
        );
        let local_oid = git_text(&work, &["rev-parse", "HEAD"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let published = publish_branch(&backend, &opened.summary.path, "", opened.generation, 2, None)
            .await
            .unwrap_err();
        assert_eq!(published.code, "push_rejected");
        assert!(!upstream_configured(&work));
        let associated = associate_upstream(
            &backend,
            &opened.summary.path,
            "origin",
            published.generation.expect("publish generation"),
            3,
        )
        .await
        .unwrap();
        assert_eq!(associated.branch.upstream.as_deref(), Some("origin/main"));
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), b"base\nlocal\n");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), local_oid);
        let diverged = pull_fast_forward(&backend, &opened.summary.path, associated.generation, 4, None)
            .await
            .unwrap_err();
        assert_eq!(diverged.code, "diverged");
        assert!(diverged.message.contains("合并"));
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), b"base\nlocal\n");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), local_oid);
        assert_eq!(
            git_text(
                fixture.path(),
                &["--git-dir", "origin.git", "rev-parse", "main"]
            ),
            remote_oid
        );
    }

    #[tokio::test]
    async fn associate_refuses_missing_remote_branch_without_pushing() {
        let fixture = crate::test_support::git_fixture("associate-missing");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        git(&work, &["branch", "--unset-upstream"]);
        git(&work, &["switch", "-c", "topic"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let missing = associate_upstream(
            &backend,
            &opened.summary.path,
            "origin",
            opened.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(missing.code, "upstream_missing");
        assert!(!missing.message.contains("强行推送已"));
        assert!(!upstream_configured(&work));
        assert!(!git_text(
            fixture.path(),
            &["--git-dir", "origin.git", "branch", "--list"]
        )
        .contains("topic"));
        assert_eq!(git_text(&work, &["branch", "--show-current"]), "topic");
        let broken = fixture.path().join("not-a-repo");
        git(
            &work,
            &["remote", "set-url", "origin", repo_key(&broken).as_str()],
        );
        let failed = associate_upstream(
            &backend,
            &opened.summary.path,
            "origin",
            missing.generation.expect("missing generation"),
            3,
        )
        .await
        .unwrap_err();
        assert_ne!(failed.code, "upstream_unconfirmed");
        assert!(!upstream_configured(&work));
        assert_eq!(
            git_text(&work, &["rev-parse", "HEAD"]),
            git_text(&work, &["rev-parse", "topic"])
        );
    }

    #[tokio::test]
    async fn create_upstream_pushes_new_remote_branch_and_tracks_it() {
        let fixture = crate::test_support::git_fixture("upstream-create");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        git(&work, &["fetch", "origin"]);
        git(&work, &["switch", "-c", "topic"]);
        let head = git_text(&work, &["rev-parse", "HEAD"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let outside = create_upstream(&backend, &opened.summary.path, "nowhere/x", opened.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(outside.code, "remote_missing");
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        let created = create_upstream(&backend, &opened.summary.path, "origin/feat/renamed", generation, 3)
            .await
            .unwrap();
        assert_eq!(created.snapshot.branch.upstream.as_deref(), Some("origin/feat/renamed"));
        assert_eq!(
            git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "feat/renamed"]).trim(),
            head.trim()
        );
        assert!(!git_text(fixture.path(), &["--git-dir", "origin.git", "branch", "--list"]).contains("topic"));
        // 远程已有时只改上游配置。
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        let back = create_upstream(&backend, &opened.summary.path, "origin/main", generation, 4)
            .await
            .unwrap();
        assert_eq!(back.snapshot.branch.upstream.as_deref(), Some("origin/main"));
    }

    #[tokio::test]
    async fn set_upstream_to_differently_named_branch_and_push_reaches_it() {
        let fixture = crate::test_support::git_fixture("upstream-rename");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        git(&work, &["push", "origin", "main:develop"]);
        git(&work, &["fetch", "origin"]);
        git(&work, &["switch", "-c", "topic"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let missing = set_upstream(&backend, &opened.summary.path, "origin/nowhere", opened.generation, 2)
            .await
            .unwrap_err();
        assert_eq!(missing.code, "upstream_missing");
        let invalid = set_upstream(&backend, &opened.summary.path, "-origin/x", opened.generation, 3)
            .await
            .unwrap_err();
        assert_eq!(invalid.code, "upstream_invalid");
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        let changed = set_upstream(&backend, &opened.summary.path, "origin/develop", generation, 4)
            .await
            .unwrap();
        assert_eq!(changed.snapshot.branch.upstream.as_deref(), Some("origin/develop"));
        fs::write(work.join("file.txt"), "topic\n").unwrap();
        git(&work, &["commit", "-am", "topic"]);
        let head = git_text(&work, &["rev-parse", "HEAD"]);
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        let pushed = push_branch(&backend, &opened.summary.path, generation, 5, None).await.unwrap();
        assert_eq!(pushed.branch.upstream.as_deref(), Some("origin/develop"));
        assert_eq!(
            git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "develop"]).trim(),
            head.trim()
        );
        // 没有在远程新建同名的 topic。
        assert!(!git_text(fixture.path(), &["--git-dir", "origin.git", "branch", "--list"]).contains("topic"));
        // 再改回 origin/main：同名上游切换也只改配置。
        let generation = backend.scheduler.current_generation(&repo_key(&work));
        let back = set_upstream(&backend, &opened.summary.path, "origin/main", generation, 6)
            .await
            .unwrap();
        assert_eq!(back.snapshot.branch.upstream.as_deref(), Some("origin/main"));
        assert_ne!(
            git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]).trim(),
            head.trim()
        );
    }

    #[test]
    fn upstream_name_match_only_for_same_named_branch() {
        assert!(upstream_matches_branch("origin/main", "main"));
        assert!(upstream_matches_branch("origin/feature/x", "feature/x"));
        assert!(!upstream_matches_branch("origin/develop", "main"));
        assert!(!upstream_matches_branch("origin/feature/x", "x"));
        assert!(!upstream_matches_branch("origin/main", ""));
    }

    fn branch_line(fields: [&str; 6]) -> String {
        fields.join("\u{1f}")
    }

    #[test]
    fn default_branch_prefers_origin_head_then_main_master_develop() {
        let origin_main = parse_branches(
            [
                branch_line(["refs/remotes/origin/HEAD", "", "", " ", "abc", "origin/main"]),
                branch_line(["refs/heads/master", "", "", " ", "def", ""]),
                branch_line(["refs/heads/main", "", "", "*", "abc", ""]),
                branch_line(["refs/remotes/origin/main", "", "", " ", "abc", ""]),
                branch_line(["refs/remotes/upstream/HEAD", "", "", " ", "def", "upstream/master"]),
            ]
            .join("\n")
            .as_bytes(),
        )
        .unwrap();
        assert!(
            !origin_main
                .branches
                .iter()
                .any(|branch| branch.name.ends_with("/HEAD")),
            "远程 HEAD 不进入分支列表"
        );
        assert_eq!(
            choose_default_branch(&origin_main.branches, &origin_main.origin_head).as_deref(),
            Some("main")
        );

        let release = parse_branches(
            [
                branch_line(["refs/remotes/origin/HEAD", "", "", " ", "abc", "origin/release"]),
                branch_line(["refs/heads/main", "", "", "*", "abc", ""]),
                branch_line(["refs/heads/release", "", "", " ", "abc", ""]),
            ]
            .join("\n")
            .as_bytes(),
        )
        .unwrap();
        assert_eq!(
            choose_default_branch(&release.branches, &release.origin_head).as_deref(),
            Some("release")
        );

        let missing_local = parse_branches(
            [
                branch_line(["refs/remotes/origin/HEAD", "", "", " ", "abc", "origin/release"]),
                branch_line(["refs/heads/master", "", "", "*", "def", ""]),
                branch_line(["refs/heads/develop", "", "", " ", "ghi", ""]),
            ]
            .join("\n")
            .as_bytes(),
        )
        .unwrap();
        assert_eq!(
            choose_default_branch(&missing_local.branches, &missing_local.origin_head).as_deref(),
            None
        );

        let unreadable = parse_branches(
            [
                branch_line(["refs/remotes/origin/HEAD", "", "", " ", "abc", ""]),
                branch_line(["refs/heads/master", "", "", "*", "def", ""]),
            ]
            .join("\n")
            .as_bytes(),
        )
        .unwrap();
        assert_eq!(
            choose_default_branch(&unreadable.branches, &unreadable.origin_head).as_deref(),
            None
        );

        let fallback = parse_branches(
            [
                branch_line(["refs/heads/develop", "", "", " ", "ghi", ""]),
                branch_line(["refs/heads/master", "", "", "*", "def", ""]),
                branch_line(["refs/heads/topic", "", "", " ", "jkl", ""]),
            ]
            .join("\n")
            .as_bytes(),
        )
        .unwrap();
        assert_eq!(
            choose_default_branch(&fallback.branches, &fallback.origin_head).as_deref(),
            Some("master")
        );

        let none = parse_branches(
            branch_line(["refs/heads/topic", "", "", "*", "jkl", ""]).as_bytes(),
        )
        .unwrap();
        assert_eq!(
            choose_default_branch(&none.branches, &none.origin_head).as_deref(),
            None
        );
    }

    #[tokio::test]
    async fn branch_state_default_follows_origin_head_without_rewriting_commits() {
        let fixture = crate::test_support::git_fixture("default-branch");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let head = git_text(&work, &["rev-parse", "HEAD"]);
        let file = fs::read(work.join("file.txt")).unwrap();
        let opened = open_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let mut generation = opened.generation;
        let mut listed = branch_state(&backend, &opened.summary.path, generation, 2)
            .await
            .unwrap();
        assert_eq!(listed.default_branch.as_deref(), Some("main"));
        assert!(!listed.branches.iter().any(|branch| branch.name.ends_with("/HEAD")));

        git(&work, &["branch", "master"]);
        git(&work, &["branch", "develop"]);
        git(&work, &["branch", "release"]);
        git(&work, &["update-ref", "refs/remotes/origin/release", "HEAD"]);
        git(
            &work,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/release",
            ],
        );
        generation = listed.generation;
        listed = branch_state(&backend, &opened.summary.path, generation, 3)
            .await
            .unwrap();
        assert_eq!(listed.default_branch.as_deref(), Some("release"));

        git(&work, &["branch", "-D", "release"]);
        generation = listed.generation;
        listed = branch_state(&backend, &opened.summary.path, generation, 4)
            .await
            .unwrap();
        assert_eq!(listed.default_branch.as_deref(), None);

        git(&work, &["update-ref", "-d", "refs/remotes/origin/HEAD"]);
        generation = listed.generation;
        listed = branch_state(&backend, &opened.summary.path, generation, 5)
            .await
            .unwrap();
        assert_eq!(listed.default_branch.as_deref(), Some("main"));

        git(&work, &["switch", "develop"]);
        git(&work, &["branch", "-D", "main"]);
        generation = listed.generation;
        listed = branch_state(&backend, &opened.summary.path, generation, 6)
            .await
            .unwrap();
        assert_eq!(listed.default_branch.as_deref(), Some("master"));

        git(&work, &["switch", "-c", "topic"]);
        git(&work, &["branch", "-D", "master"]);
        git(&work, &["branch", "-D", "develop"]);
        generation = listed.generation;
        listed = branch_state(&backend, &opened.summary.path, generation, 7)
            .await
            .unwrap();
        assert_eq!(listed.default_branch.as_deref(), None);
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), file);
        assert_eq!(git_text(&work, &["rev-parse", "topic"]), head);
    }

    #[tokio::test]
    async fn branch_state_marks_branches_contained_in_local_and_remote_main() {
        let fixture = crate::test_support::git_fixture("merged-branches");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        // done：主干本地和远程都包含；origin/done 同理。
        git(&work, &["branch", "done"]);
        git(&work, &["update-ref", "refs/remotes/origin/done", "HEAD"]);
        // ahead：多一个主干没有的提交。
        git(&work, &["switch", "-c", "ahead"]);
        fs::write(work.join("file.txt"), "ahead\n").unwrap();
        git(&work, &["commit", "-am", "ahead"]);
        git(&work, &["switch", "main"]);
        // local-only：只合进了本地 main，远程 main 还没有，不能算安全。
        git(&work, &["switch", "-c", "local-only"]);
        fs::write(work.join("file.txt"), "local\n").unwrap();
        git(&work, &["commit", "-am", "local"]);
        git(&work, &["switch", "main"]);
        git(&work, &["merge", "--ff-only", "local-only"]);
        let head = git_text(&work, &["rev-parse", "HEAD"]);

        let opened = open_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let listed = branch_state(&backend, &opened.summary.path, opened.generation, 2)
            .await
            .unwrap();
        let merged = |name: &str| {
            listed
                .branches
                .iter()
                .find(|branch| branch.name == name)
                .unwrap_or_else(|| panic!("没有 {name}"))
                .merged
        };
        assert_eq!(listed.merge_bases, vec!["main".to_string(), "origin/main".to_string()]);
        assert!(merged("done"));
        assert!(merged("origin/done"));
        assert!(!merged("ahead"));
        assert!(!merged("local-only"));
        assert!(!merged("main"), "主干自己不标记");
        assert!(!merged("origin/main"), "主干的远程对应分支不标记");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), head, "只读判断，不移动任何分支");
    }

    #[tokio::test]
    async fn remote_branch_merged_on_server_counts_even_when_local_main_is_behind() {
        let fixture = crate::test_support::git_fixture("merged-remote-branches");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let base = git_text(&work, &["rev-parse", "HEAD"]);
        // 服务器上已经把 feature 合进 origin/main，本地 main 还没拉取。
        git(&work, &["switch", "-c", "feature"]);
        fs::write(work.join("file.txt"), "feature\n").unwrap();
        git(&work, &["commit", "-am", "feature"]);
        let feature = git_text(&work, &["rev-parse", "HEAD"]);
        git(&work, &["update-ref", "refs/remotes/origin/feature", &feature]);
        git(&work, &["update-ref", "refs/remotes/origin/main", &feature]);
        git(&work, &["switch", "main"]);
        assert_eq!(git_text(&work, &["rev-parse", "main"]), base);

        let opened = open_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let listed = branch_list(&backend, &opened.summary.path, opened.generation, 2)
            .await
            .unwrap();
        let merged = |name: &str| {
            listed
                .branches
                .iter()
                .find(|branch| branch.name == name)
                .unwrap_or_else(|| panic!("没有 {name}"))
                .merged
        };
        assert!(merged("origin/feature"), "远程分支看远程主干");
        assert!(!merged("feature"), "本地分支仍要本地与远程主干都包含");
        assert!(!merged("origin/main"));
    }

    #[tokio::test]
    async fn opening_another_worktree_leaves_both_checkouts_unchanged() {
        let fixture = crate::test_support::git_fixture("open-worktree");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        git(&work, &["branch", "occupied"]);
        let linked = fixture.path().join("linked");
        git(
            &work,
            &["worktree", "add", repo_key(&linked).as_str(), "occupied"],
        );
        let main_head = git_text(&work, &["rev-parse", "HEAD"]);
        let linked_head = git_text(&linked, &["rev-parse", "HEAD"]);
        let main_file = fs::read(work.join("file.txt")).unwrap();
        let linked_file = fs::read(linked.join("file.txt")).unwrap();
        let opened = open_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let switched = open_repository(&backend, &repo_key(&linked), 2).await.unwrap();
        assert_eq!(
            switched.summary.path,
            repo_key(&canonical_existing(&linked).unwrap())
        );
        assert_ne!(switched.summary.path, opened.summary.path);
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), main_head);
        assert_eq!(git_text(&linked, &["rev-parse", "HEAD"]), linked_head);
        assert_eq!(git_text(&work, &["branch", "--show-current"]), "main");
        assert_eq!(git_text(&linked, &["branch", "--show-current"]), "occupied");
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), main_file);
        assert_eq!(fs::read(linked.join("file.txt")).unwrap(), linked_file);
        let listed = branch_state(&backend, &opened.summary.path, opened.generation, 3)
            .await
            .unwrap();
        let occupied = listed
            .branches
            .iter()
            .find(|branch| branch.name == "occupied")
            .expect("occupied branch");
        let worktree = occupied.worktree.as_deref().unwrap_or("");
        assert_eq!(
            canonical_existing(Path::new(worktree)).unwrap(),
            canonical_existing(&linked).unwrap()
        );

        let missing = fixture.path().join("missing-worktree");
        let missing_error = open_repository(&backend, &repo_key(&missing), 4)
            .await
            .unwrap_err();
        assert!(
            missing_error.code == "path_missing" || missing_error.code == "path_unreadable",
            "{}",
            missing_error.code
        );
        assert!(!missing.exists());
        let plain = fixture.path().join("plain-dir");
        fs::create_dir(&plain).unwrap();
        let plain_error = open_repository(&backend, &repo_key(&plain), 5)
            .await
            .unwrap_err();
        assert_eq!(plain_error.code, "not_repository");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), main_head);
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), main_file);
    }

    #[test]
    fn parses_tracking_counts_and_gone_upstreams() {
        assert_eq!(parse_track(""), (0, 0, false));
        assert_eq!(parse_track("ahead 3"), (3, 0, false));
        assert_eq!(parse_track("behind 12"), (0, 12, false));
        assert_eq!(parse_track("ahead 1, behind 2"), (1, 2, false));
        assert_eq!(parse_track("gone"), (0, 0, true));
        let text = "refs/heads/main\u{1f}origin/main\u{1f}behind 2\u{1f}origin\u{1f}refs/heads/main\nrefs/heads/solo\u{1f}\u{1f}\u{1f}\u{1f}\n";
        let lines = parse_tracking(text.as_bytes());
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].track.behind, 2);
        assert_eq!(lines[0].remote, "origin");
        assert_eq!(lines[0].remote_ref, "refs/heads/main");
        assert_eq!(lines[1].track.upstream, None);
        assert!(validate_remote_ref("refs/heads/feature/x").is_ok());
        for bad in ["refs/tags/v1", "refs/heads/a:b", "refs/heads/-x", "+refs/heads/main", "refs/heads/*"] {
            assert!(validate_remote_ref(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn branch_remote_commands_use_argument_arrays_without_force() {
        let root = Path::new("/repo");
        let (_, args) = crate::git::command::fetch_into_branch_command(Path::new("git"), root, "origin", "refs/heads/dev", "dev");
        let text: Vec<String> = args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
        let at = text.iter().position(|arg| arg == "fetch").unwrap();
        assert_eq!(&text[at..], ["fetch", "--", "origin", "refs/heads/dev:refs/heads/dev"]);
        assert!(reject_force(&args).is_ok());
        let (_, args) = crate::git::command::push_branch_to_command(Path::new("git"), root, "origin", "dev", "refs/heads/dev");
        let text: Vec<String> = args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
        let at = text.iter().position(|arg| arg == "push").unwrap();
        assert_eq!(&text[at..], ["push", "--porcelain", "--", "origin", "refs/heads/dev:refs/heads/dev"]);
        assert!(!text.iter().any(|arg| arg.starts_with('+')));
    }

    /// 在 work 里准备一个跟踪 origin/dev 的非当前分支 dev，并让远程 dev 前进一个提交。
    fn seed_dev_behind(fixture: &crate::test_support::GitFixture, origin: &Path, work: &Path) -> PathBuf {
        git(work, &["switch", "-c", "dev"]);
        git(work, &["push", "-u", "origin", "dev"]);
        git(work, &["switch", "main"]);
        let other = fixture.path().join("other");
        git(fixture.path(), &["clone", "-b", "dev", repo_key(origin).as_str(), "other"]);
        fs::write(other.join("file.txt"), "base\ndev upstream\n").unwrap();
        git(&other, &["commit", "-am", "dev upstream"]);
        git(&other, &["push"]);
        other
    }

    #[tokio::test]
    async fn tracking_reports_ahead_behind_after_fetch_and_updates_branch_without_switching() {
        let fixture = crate::test_support::git_fixture("branch-update-ff");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        let other = seed_dev_behind(&fixture, &origin, &work);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let fetched = fetch_remote(&backend, &opened.summary.path, opened.generation, 2, None).await.unwrap();
        let tracking = branch_tracking(&backend, &opened.summary.path, fetched.generation, 3).await.unwrap();
        let dev = tracking.branches.iter().find(|item| item.name == "dev").unwrap();
        assert_eq!((dev.ahead, dev.behind, dev.gone), (0, 1, false));
        assert_eq!(dev.upstream.as_deref(), Some("origin/dev"));
        let main = tracking.branches.iter().find(|item| item.name == "main").unwrap();
        assert_eq!((main.ahead, main.behind), (0, 0));

        let head = git_text(&work, &["rev-parse", "HEAD"]);
        let file = fs::read(work.join("file.txt")).unwrap();
        let updated = update_branch(&backend, &opened.summary.path, "dev", tracking.generation, 4).await.unwrap();
        assert_eq!(updated.snapshot.branch.name.as_deref(), Some("main"), "不切换分支");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), head);
        assert_eq!(fs::read(work.join("file.txt")).unwrap(), file, "工作区不变");
        assert_eq!(git_text(&work, &["rev-parse", "dev"]), git_text(&other, &["rev-parse", "HEAD"]));

        // 当前分支不走这条路，交给常规拉取。
        let current = update_branch(&backend, &opened.summary.path, "main", updated.generation, 5).await.unwrap_err();
        assert_eq!(current.code, "branch_current");
    }

    #[tokio::test]
    async fn update_branch_refuses_diverged_branch_and_leaves_it_untouched() {
        let fixture = crate::test_support::git_fixture("branch-update-diverged");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        seed_dev_behind(&fixture, &origin, &work);
        git(&work, &["switch", "dev"]);
        fs::write(work.join("file.txt"), "base\nlocal dev\n").unwrap();
        git(&work, &["commit", "-am", "local dev"]);
        git(&work, &["switch", "main"]);
        let local_dev = git_text(&work, &["rev-parse", "dev"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let error = update_branch(&backend, &opened.summary.path, "dev", opened.generation, 2).await.unwrap_err();
        assert_eq!(error.code, "branch_not_fast_forward", "{}", error.message);
        assert!(error.message.contains("不能快进"));
        assert_eq!(git_text(&work, &["rev-parse", "dev"]), local_dev, "分叉时分支不动");

        let missing = update_branch(&backend, &opened.summary.path, "nope", error.generation.unwrap(), 3).await.unwrap_err();
        assert_eq!(missing.code, "branch_missing");
        let invalid = update_branch(&backend, &opened.summary.path, "--force", error.generation.unwrap(), 4).await.unwrap_err();
        assert_eq!(invalid.code, "branch_invalid");
    }

    #[tokio::test]
    async fn push_local_branch_pushes_non_current_branch_and_publishes_untracked_one() {
        let fixture = crate::test_support::git_fixture("branch-push-local");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        git(&work, &["switch", "-c", "dev"]);
        git(&work, &["push", "-u", "origin", "dev"]);
        fs::write(work.join("file.txt"), "base\ndev local\n").unwrap();
        git(&work, &["commit", "-am", "dev local"]);
        git(&work, &["switch", "main"]);
        git(&work, &["branch", "solo"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let tracking = branch_tracking(&backend, &opened.summary.path, opened.generation, 2).await.unwrap();
        assert_eq!(tracking.branches.iter().find(|item| item.name == "dev").unwrap().ahead, 1);

        let pushed = push_local_branch(&backend, &opened.summary.path, "dev", tracking.generation, 3).await.unwrap();
        assert_eq!(pushed.snapshot.branch.name.as_deref(), Some("main"));
        assert_eq!(
            git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "dev"]),
            git_text(&work, &["rev-parse", "dev"])
        );
        let published = push_local_branch(&backend, &opened.summary.path, "solo", pushed.generation, 4).await.unwrap();
        let solo = published.branches.iter().find(|item| !item.remote && item.name == "solo").unwrap();
        assert_eq!(solo.upstream.as_deref(), Some("origin/solo"));
    }

    #[tokio::test]
    async fn push_local_branch_is_rejected_without_force_when_remote_moved() {
        let fixture = crate::test_support::git_fixture("branch-push-rejected");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        seed_dev_behind(&fixture, &origin, &work);
        git(&work, &["switch", "dev"]);
        fs::write(work.join("file.txt"), "base\nlocal dev\n").unwrap();
        git(&work, &["commit", "-am", "local dev"]);
        git(&work, &["switch", "main"]);
        let remote_dev = git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "dev"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let error = push_local_branch(&backend, &opened.summary.path, "dev", opened.generation, 2).await.unwrap_err();
        assert_eq!(error.code, "push_rejected", "{}", error.message);
        assert_eq!(
            git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "dev"]),
            remote_dev,
            "不强推"
        );
    }

    /// 工作区推过一条提交后又变基到另一条，本地与上游分叉。
    fn rewrite_after_push(work: &Path) -> (String, String) {
        fs::write(work.join("file.txt"), "base\npushed\n").unwrap();
        git(work, &["commit", "-am", "pushed"]);
        git(work, &["push"]);
        let pushed = git_text(work, &["rev-parse", "HEAD"]);
        git(work, &["reset", "--hard", "HEAD~1"]);
        fs::write(work.join("file.txt"), "base\nrewritten\n").unwrap();
        git(work, &["commit", "-am", "rewritten"]);
        (pushed, git_text(work, &["rev-parse", "HEAD"]))
    }

    #[tokio::test]
    async fn force_push_with_lease_previews_both_sides_and_overwrites_after_confirmation() {
        let fixture = crate::test_support::git_fixture("force-lease-ok");
        let trace = fixture.path().join("trace.log");
        let backend = fixture
            .backend_with_extra_env(vec![("GIT_TRACE".into(), trace.as_os_str().to_os_string())]);
        let (_origin, work) = seed_bare(&fixture);
        let (pushed, rewritten) = rewrite_after_push(&work);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();

        // 普通推送仍然被拒绝、不强推。
        let rejected = push_branch(&backend, &opened.summary.path, opened.generation, 2, None).await.unwrap_err();
        assert_eq!(rejected.code, "push_rejected");
        assert_eq!(git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]), pushed);

        let preview = force_push_preview(&backend, &opened.summary.path, rejected.generation.unwrap(), 3).await.unwrap();
        assert_eq!(preview.branch, "main");
        assert_eq!(preview.upstream, "origin/main");
        assert_eq!(preview.remote_ref, "refs/heads/main");
        assert_eq!(preview.expected_oid, pushed);
        assert_eq!(preview.head_oid, rewritten);
        assert_eq!(preview.overwritten.iter().map(|c| c.oid.as_str()).collect::<Vec<_>>(), vec![pushed.as_str()]);
        assert_eq!(preview.overwritten[0].summary, "pushed");
        assert_eq!(preview.pushing.iter().map(|c| c.oid.as_str()).collect::<Vec<_>>(), vec![rewritten.as_str()]);
        assert!(!preview.overwritten_truncated && !preview.pushing_truncated);

        let invalid = force_push_with_lease(&backend, &opened.summary.path, "HEAD", None, preview.generation, 4, None).await.unwrap_err();
        assert_eq!(invalid.code, "force_invalid");

        let before = fs::read_to_string(&trace).unwrap_or_default().len();
        let snapshot = force_push_with_lease(&backend, &opened.summary.path, &preview.expected_oid, Some(&preview.head_oid), preview.generation, 5, None)
            .await
            .unwrap();
        assert_eq!(snapshot.branch.ahead, Some(0));
        assert_eq!(snapshot.branch.behind, Some(0));
        assert_eq!(git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]), rewritten);
        let traced = fs::read_to_string(&trace).unwrap();
        let push_lines: Vec<&str> = traced[before..].lines().filter(|line| line.contains("git push") || line.contains("built-in: git push")).collect();
        assert!(!push_lines.is_empty());
        for line in push_lines {
            assert!(line.contains(&format!("--force-with-lease=refs/heads/main:{pushed}")), "{line}");
            assert!(!line.contains(" --force ") && !line.contains(" -f ") && !line.contains("--force-with-lease "), "{line}");
        }
    }

    #[tokio::test]
    async fn force_push_with_lease_refuses_when_remote_moved_after_preview() {
        let fixture = crate::test_support::git_fixture("force-lease-rejected");
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        let (_pushed, rewritten) = rewrite_after_push(&work);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let preview = force_push_preview(&backend, &opened.summary.path, opened.generation, 2).await.unwrap();

        // 别人在预览之后又推了一条提交，本地没有获取。
        let other = fixture.path().join("other");
        git(fixture.path(), &["clone", repo_key(&origin).as_str(), "other"]);
        fs::write(other.join("file.txt"), "base\npushed\nother\n").unwrap();
        git(&other, &["commit", "-am", "other"]);
        git(&other, &["push"]);
        let theirs = git_text(&other, &["rev-parse", "HEAD"]);

        let error = force_push_with_lease(&backend, &opened.summary.path, &preview.expected_oid, Some(&preview.head_oid), preview.generation, 3, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, "lease_rejected", "{}", error.message);
        assert!(error.message.contains("未覆盖"));
        assert_eq!(git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]), theirs, "远程提交保留");
        assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), rewritten);

        // 获取之后跟踪引用已变：旧预览的期望值不再接受，也不推送。
        let fetched = fetch_remote(&backend, &opened.summary.path, error.generation.unwrap(), 4, None).await.unwrap();
        let stale = force_push_with_lease(&backend, &opened.summary.path, &preview.expected_oid, Some(&preview.head_oid), fetched.generation, 5, None)
            .await
            .unwrap_err();
        assert_eq!(stale.code, "stale_preview");
        assert_eq!(git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]), theirs);
    }

    #[tokio::test]
    async fn force_push_with_lease_refuses_when_local_head_moved_after_preview() {
        let fixture = crate::test_support::git_fixture("force-lease-head");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let (pushed, rewritten) = rewrite_after_push(&work);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let preview = force_push_preview(&backend, &opened.summary.path, opened.generation, 2).await.unwrap();
        assert_eq!(preview.head_oid, rewritten);

        // 预览之后在外部终端又提交了一次：没有经过本程序，代次不一定推进，跟踪记录也没变。
        fs::write(work.join("file.txt"), "base\nrewritten\nmore\n").unwrap();
        git(&work, &["commit", "-am", "more"]);
        assert_eq!(backend.scheduler.current_generation(&opened.summary.path), preview.generation);

        let stale = force_push_with_lease(
            &backend, &opened.summary.path, &preview.expected_oid, Some(&preview.head_oid), preview.generation, 3, None,
        )
        .await
        .unwrap_err();
        assert_eq!(stale.code, "stale_preview", "{}", stale.message);
        assert!(stale.message.contains("没有推送"), "{}", stale.message);
        assert_eq!(git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]), pushed, "远程保持原样");

        // 登录后的重试同样带预览时的 HEAD：换成最新代次也不会推送预览以外的提交。
        let generation = backend.scheduler.current_generation(&opened.summary.path);
        let retried = force_push_with_lease(
            &backend, &opened.summary.path, &preview.expected_oid, Some(&preview.head_oid), generation, 4, None,
        )
        .await
        .unwrap_err();
        assert_eq!(retried.code, "stale_preview");
        let invalid = force_push_with_lease(
            &backend, &opened.summary.path, &preview.expected_oid, Some("HEAD"), generation, 5, None,
        )
        .await
        .unwrap_err();
        assert_eq!(invalid.code, "force_invalid");
        assert_eq!(git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]), pushed);

        // 重新预览后按新的 HEAD 确认：推送成功。
        let again = force_push_preview(&backend, &opened.summary.path, generation, 6).await.unwrap();
        assert_ne!(again.head_oid, rewritten);
        force_push_with_lease(
            &backend, &opened.summary.path, &again.expected_oid, Some(&again.head_oid), again.generation, 7, None,
        )
        .await
        .unwrap();
        assert_eq!(git_text(fixture.path(), &["--git-dir", "origin.git", "rev-parse", "main"]), again.head_oid);
    }

    /// 分叉后快进拉取失败，用户确认方式后走现有的合并/变基；冲突时中止回到执行前。
    async fn diverged_pull_fixture(
        name: &str,
        upstream_file: &str,
        local_file: &str,
    ) -> (crate::test_support::GitFixture, Arc<Backend>, PathBuf, String, u64) {
        let fixture = crate::test_support::git_fixture(name);
        let backend = fixture.backend();
        let (origin, work) = seed_bare(&fixture);
        let other = fixture.path().join("other");
        git(fixture.path(), &["clone", repo_key(&origin).as_str(), "other"]);
        fs::write(other.join(upstream_file), "theirs\n").unwrap();
        git(&other, &["add", "."]);
        git(&other, &["commit", "-m", "upstream"]);
        git(&other, &["push"]);
        fs::write(work.join(local_file), "ours\n").unwrap();
        git(&work, &["add", "."]);
        git(&work, &["commit", "-m", "local"]);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let error = pull_fast_forward(&backend, &opened.summary.path, opened.generation, 2, None).await.unwrap_err();
        assert_eq!(error.code, "diverged");
        let path = opened.summary.path.clone();
        (fixture, Arc::new(backend), work, path, error.generation.unwrap())
    }

    #[tokio::test]
    async fn diverged_pull_rebases_or_merges_after_choice_and_conflicts_abort_to_the_start() {
        use crate::git::resolve::{abort_merge, complete_merge, start_merge};
        for mode in ["rebase", "merge"] {
            let (_fixture, backend, work, path, generation) =
                diverged_pull_fixture(&format!("diverged-{mode}"), "up.txt", "local.txt").await;
            // 两侧改的是不同文件：变基与合并都不会冲突。
            let upstream = git_text(&work, &["rev-parse", "origin/main"]);
            let mut session = start_merge(&backend, &path, "origin/main", Some("main"), Some(mode), generation, 3)
                .await
                .unwrap();
            if mode == "merge" && session.operation == "merge" {
                assert_eq!(session.unresolved, 0, "{}", session.note);
                let done = complete_merge(&backend, &path, "Merge origin/main", session.generation, 4).await.unwrap();
                session.operation = done.operation.clone();
            }
            assert!(matches!(session.operation.as_str(), "none" | "merge"), "{mode}: {}", session.note);
            let contains = Command::new(crate::test_support::system_git())
                .current_dir(&work)
                .args(["merge-base", "--is-ancestor", &upstream, "HEAD"])
                .status()
                .unwrap();
            assert!(contains.success(), "{mode} 后当前分支包含上游");
            if mode == "rebase" {
                assert!(session.rebased || git_text(&work, &["rev-parse", "HEAD"]) == upstream);
            } else {
                assert!(git_text(&work, &["rev-list", "--count", "--merges", "HEAD"]) == "1");
            }
        }

        for mode in ["rebase", "merge"] {
            let (_fixture, backend, work, path, generation) =
                diverged_pull_fixture(&format!("diverged-conflict-{mode}"), "up.txt", "up.txt").await;
            let head = git_text(&work, &["rev-parse", "HEAD"]);
            let session = start_merge(&backend, &path, "origin/main", Some("main"), Some(mode), generation, 3)
                .await
                .unwrap();
            assert_ne!(session.operation, "none", "{mode} 应停在冲突");
            assert!(session.unresolved > 0);
            let aborted = abort_merge(&backend, &path, true, session.generation, 4).await.unwrap();
            assert!(aborted.wrote);
            assert_eq!(git_text(&work, &["rev-parse", "HEAD"]), head, "{mode} 中止后回到执行前");
            assert_eq!(git_text(&work, &["branch", "--show-current"]), "main");
            assert_eq!(fs::read_to_string(work.join("up.txt")).unwrap(), "ours\n");
        }
    }

    #[test]
    fn lease_guard_accepts_only_the_expected_lease() {
        let oid = "c".repeat(40);
        let good = crate::git::command::force_push_with_lease_command(
            Path::new("git"), Path::new("/tmp/x"), "origin", "refs/heads/main", &oid, &"d".repeat(40),
        ).1;
        assert!(require_lease_only(&good, "refs/heads/main", &oid).is_ok());
        assert!(reject_force(&good).is_err(), "其他路径的拒绝规则不放行 lease");
        let mut forced = good.clone();
        forced.push(OsString::from("--force"));
        assert_eq!(require_lease_only(&forced, "refs/heads/main", &oid).unwrap_err().code, "force_rejected");
        let bare = vec![OsString::from("push"), OsString::from("--force-with-lease")];
        assert!(require_lease_only(&bare, "refs/heads/main", &oid).is_err());
        let plus = vec![OsString::from(format!("--force-with-lease=refs/heads/main:{oid}")), OsString::from("+HEAD:refs/heads/main")];
        assert!(require_lease_only(&plus, "refs/heads/main", &oid).is_err());
    }

    #[tokio::test]
    async fn pull_config_hint_reads_pull_rebase_without_changing_it() {
        let fixture = crate::test_support::git_fixture("pull-hint");
        let backend = fixture.backend();
        let (_origin, work) = seed_bare(&fixture);
        let opened = add_repository(&backend, &repo_key(&work), 1).await.unwrap();
        let hint = pull_config_hint(&backend, &opened.summary.path, opened.generation, 2).await.unwrap();
        assert_eq!(hint.integration, None);
        git(&work, &["config", "pull.rebase", "true"]);
        let hint = pull_config_hint(&backend, &opened.summary.path, hint.generation, 3).await.unwrap();
        assert_eq!(hint.integration.as_deref(), Some("rebase"));
        git(&work, &["config", "pull.rebase", "false"]);
        let hint = pull_config_hint(&backend, &opened.summary.path, hint.generation, 4).await.unwrap();
        assert_eq!(hint.integration.as_deref(), Some("merge"));
    }

    /// 测试里的子模块地址是本机路径：Git 默认不让子模块走 file 协议，只在测试进程里放开。
    fn submodule_backend(fixture: &crate::test_support::GitFixture) -> Backend {
        fixture.backend_with_extra_env(vec![
            ("GIT_CONFIG_COUNT".into(), "1".into()),
            ("GIT_CONFIG_KEY_0".into(), "protocol.file.allow".into()),
            ("GIT_CONFIG_VALUE_0".into(), "always".into()),
        ])
    }

    /// lib：main 上 c1 → c2，side 分支从 c1 分出 c3。super 记录 lib 的 c1。
    fn seed_submodule(fixture: &crate::test_support::GitFixture) -> (PathBuf, [String; 3]) {
        let lib = fixture.repo("lib");
        git(&lib, &["init", "-b", "main"]);
        fs::write(lib.join("a.txt"), "one\n").unwrap();
        git(&lib, &["add", "--", "a.txt"]);
        git(&lib, &["commit", "-m", "one"]);
        let c1 = git_text(&lib, &["rev-parse", "HEAD"]);
        fs::write(lib.join("a.txt"), "two\n").unwrap();
        git(&lib, &["commit", "-am", "two"]);
        let c2 = git_text(&lib, &["rev-parse", "HEAD"]);
        git(&lib, &["checkout", "-q", "-b", "side", &c1]);
        fs::write(lib.join("a.txt"), "three\n").unwrap();
        git(&lib, &["commit", "-am", "three"]);
        let c3 = git_text(&lib, &["rev-parse", "HEAD"]);
        git(&lib, &["checkout", "-q", "main"]);
        let sup = fixture.repo("super");
        git(&sup, &["init", "-b", "main"]);
        fs::write(sup.join("readme.txt"), "super\n").unwrap();
        git(&sup, &["add", "--", "readme.txt"]);
        git(&sup, &["commit", "-m", "base"]);
        git(&sup, &["-c", "protocol.file.allow=always", "submodule", "add", "--", repo_key(&lib).as_str(), "libs/lib"]);
        git(&sup.join("libs/lib"), &["checkout", "-q", &c1]);
        git(&sup, &["add", "--", "libs/lib"]);
        git(&sup, &["commit", "-m", "add lib"]);
        (sup, [c1, c2, c3])
    }

    fn submodule_states(list: &crate::model::SubmoduleList) -> Vec<(String, crate::model::SubmoduleState, String)> {
        list.entries.iter().map(|entry| (entry.path.clone(), entry.state, entry.oid.clone())).collect()
    }

    #[tokio::test]
    async fn submodules_are_listed_updated_and_diffed_with_their_commits() {
        use crate::git::submodule::submodule_list;
        use crate::model::SubmoduleState::*;
        let fixture = crate::test_support::git_fixture("submodule-flow");
        let backend = submodule_backend(&fixture);
        let (sup, [c1, c2, c3]) = seed_submodule(&fixture);
        let parent = fixture.repo("clones");

        // 普通克隆：子模块未初始化。
        let cloned = clone_repository_with_submodules(&backend, &repo_key(&sup), &repo_key(&parent), "plain", None, 1, false)
            .await
            .unwrap();
        let work = PathBuf::from(&cloned.path);
        let list = submodule_list(&backend, &cloned.path, cloned.opened.generation, 2).await.unwrap();
        assert_eq!(submodule_states(&list), [("libs/lib".to_string(), Uninitialized, c1.clone())]);
        assert!(!work.join("libs/lib/a.txt").exists());

        // 初始化并更新：检出记录的提交。
        let updated = submodule_update(&backend, &cloned.path, &["libs/lib".to_string()], list.generation, 3, None)
            .await
            .unwrap();
        assert!(updated.files.is_empty(), "{:?}", updated.files);
        let list = submodule_list(&backend, &cloned.path, updated.generation, 4).await.unwrap();
        assert_eq!(submodule_states(&list), [("libs/lib".to_string(), CheckedOut, c1.clone())]);
        assert_eq!(fs::read_to_string(work.join("libs/lib/a.txt")).unwrap(), "one\n");
        assert_eq!(list.entries[0].recorded_oid, None);

        // 子模块里检出别的提交：状态标出指针变化，差异给出新旧提交。
        git(&work.join("libs/lib"), &["checkout", "-q", &c2]);
        let status = refresh_status(&backend, &cloned.path, backend.scheduler.current_generation(&cloned.path), 5).await.unwrap();
        let change = status.files.iter().find(|file| file.path == "libs/lib").expect("gitlink row");
        assert_eq!(change.submodule, Some(crate::model::SubmoduleChange { commit_changed: true, modified: false, untracked: false }));
        let list = submodule_list(&backend, &cloned.path, status.generation, 6).await.unwrap();
        assert_eq!(submodule_states(&list), [("libs/lib".to_string(), PointerChanged, c2.clone())]);
        // 指针不同：oid 是子模块当前检出的提交，recorded_oid 是超级仓库记录、更新会检出的提交。
        assert_eq!(list.entries[0].recorded_oid.as_deref(), Some(c1.as_str()));
        let diff = crate::git::changes::load_diff(&backend, &cloned.path, "libs/lib", None, false, list.generation, 7, 0, 1000)
            .await
            .unwrap();
        let gitlink = diff.submodule.expect("gitlink diff");
        assert_eq!((gitlink.old_oid.as_deref(), gitlink.new_oid.as_deref(), gitlink.dirty), (Some(c1.as_str()), Some(c2.as_str()), false));
        assert!(diff.summary.contains(&c1[..8]) && diff.summary.contains(&c2[..8]), "{}", diff.summary);

        // 子模块内有未提交修改：拒绝更新，不覆盖文件，也不移动子模块的提交。
        fs::write(work.join("libs/lib/a.txt"), "local\n").unwrap();
        let status = refresh_status(&backend, &cloned.path, backend.scheduler.current_generation(&cloned.path), 8).await.unwrap();
        let change = status.files.iter().find(|file| file.path == "libs/lib").unwrap();
        assert!(change.submodule.is_some_and(|sub| sub.modified && sub.commit_changed));
        let refused = submodule_update(&backend, &cloned.path, &["libs/lib".to_string()], status.generation, 9, None)
            .await
            .unwrap_err();
        assert_eq!(refused.code, "submodule_dirty", "{}", refused.message);
        assert_eq!(fs::read_to_string(work.join("libs/lib/a.txt")).unwrap(), "local\n");
        assert_eq!(git_text(&work.join("libs/lib"), &["rev-parse", "HEAD"]), c2);

        // 放弃修改后再更新：回到记录的提交。
        git(&work.join("libs/lib"), &["checkout", "--", "a.txt"]);
        let generation = backend.scheduler.current_generation(&cloned.path);
        let updated = submodule_update(&backend, &cloned.path, &["libs/lib".to_string()], generation, 10, None)
            .await
            .unwrap();
        assert_eq!(git_text(&work.join("libs/lib"), &["rev-parse", "HEAD"]), c1);
        assert!(updated.files.is_empty(), "{:?}", updated.files);
        let missing = submodule_update(&backend, &cloned.path, &["readme.txt".to_string()], updated.generation, 11, None)
            .await
            .unwrap_err();
        assert_eq!(missing.code, "submodule_missing");

        // 两边把子模块指到分叉的提交再合并：子模块处于冲突，更新被拒绝。
        git(&work, &["checkout", "-q", "-b", "x"]);
        git(&work.join("libs/lib"), &["checkout", "-q", &c2]);
        git(&work, &["commit", "-qam", "to c2"]);
        git(&work, &["checkout", "-q", "main"]);
        git(&work.join("libs/lib"), &["checkout", "-q", &c3]);
        git(&work, &["commit", "-qam", "to c3"]);
        let merged = Command::new(crate::test_support::system_git())
            .current_dir(&work)
            .args(["merge", "--no-edit", "x"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            // CI 主机推导不出提交身份：不给身份时合并会在产生冲突前就失败。
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .output()
            .unwrap();
        assert!(!merged.status.success());
        assert!(
            !git_text(&work, &["ls-files", "--unmerged"]).is_empty(),
            "merge must stop on a submodule conflict: {}",
            String::from_utf8_lossy(&merged.stderr)
        );
        let status = refresh_status(&backend, &cloned.path, backend.scheduler.current_generation(&cloned.path), 12).await.unwrap();
        let list = submodule_list(&backend, &cloned.path, status.generation, 13).await.unwrap();
        assert_eq!(list.entries[0].state, Conflict);
        let conflict = submodule_update(&backend, &cloned.path, &["libs/lib".to_string()], list.generation, 14, None)
            .await
            .unwrap_err();
        assert_eq!(conflict.code, "submodule_conflict");

        // 克隆时勾选同时初始化子模块：克隆完就是已检出。
        let recursive = clone_repository_with_submodules(&backend, &repo_key(&sup), &repo_key(&parent), "recursive", None, 15, true)
            .await
            .unwrap();
        let list = submodule_list(&backend, &recursive.path, recursive.opened.generation, 16).await.unwrap();
        assert_eq!(submodule_states(&list), [("libs/lib".to_string(), CheckedOut, c1.clone())]);
        assert_eq!(fs::read_to_string(PathBuf::from(&recursive.path).join("libs/lib/a.txt")).unwrap(), "one\n");
    }

    #[tokio::test]
    async fn submodule_update_over_http_asks_for_login_and_retries_with_one_shot_credential() {
        let fixture = crate::test_support::git_fixture("submodule-http");
        let backend = fixture.backend();
        let (origin, _work) = seed_bare(&fixture);
        fs::rename(&origin, fixture.path().join("lib.git")).unwrap();
        let oid = git_text(fixture.path(), &["--git-dir", "lib.git", "rev-parse", "main"]);
        let (port, seen) = serve_git_http(fixture.path().to_path_buf(), "alice", "s3cret-token");
        let sup = fixture.repo("super");
        git(&sup, &["init", "-b", "main"]);
        fs::write(
            sup.join(".gitmodules"),
            format!("[submodule \"lib\"]\n\tpath = lib\n\turl = http://127.0.0.1:{port}/lib.git\n"),
        )
        .unwrap();
        git(&sup, &["add", "--", ".gitmodules"]);
        git(&sup, &["update-index", "--add", "--cacheinfo", &format!("160000,{oid},lib")]);
        git(&sup, &["commit", "-m", "lib"]);
        let opened = add_repository(&backend, &repo_key(&sup), 1).await.unwrap();
        let path = opened.summary.path.clone();
        let target = Some(AuthTarget { scheme: "http".into(), host: format!("127.0.0.1:{port}") });

        let plain = submodule_update(&backend, &path, &["lib".to_string()], opened.generation, 2, None).await.unwrap_err();
        assert_eq!(plain.code, "auth", "{}", plain.message);
        assert_eq!(plain.auth_target.as_deref(), target.as_ref());

        let right = HttpCredential { username: "alice".into(), password: "s3cret-token".into(), remember: false, target };
        let generation = backend.scheduler.current_generation(&path);
        submodule_update(&backend, &path, &["lib".to_string()], generation, 3, Some(&right)).await.unwrap();
        assert_eq!(fs::read_to_string(sup.join("lib/file.txt")).unwrap(), "base\n");
        assert!(seen.lock().unwrap().iter().any(|header| header.starts_with("Basic ")));
        let list = crate::git::submodule::submodule_list(&backend, &path, backend.scheduler.current_generation(&path), 4)
            .await
            .unwrap();
        assert_eq!(list.entries[0].state, crate::model::SubmoduleState::CheckedOut);
        for config in [sup.join(".git/config"), sup.join(".git/modules/lib/config")] {
            assert!(!fs::read_to_string(&config).unwrap().contains("s3cret-token"), "{}", config.display());
        }
    }

    #[tokio::test]
    async fn submodule_update_is_cancelled_through_the_remote_channel() {
        let fixture = crate::test_support::git_fixture("submodule-cancel");
        let backend = Arc::new(fixture.backend());
        // 远端接到一次连接后不应答，等测试发出取消。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let sup = fixture.repo("super");
        git(&sup, &["init", "-b", "main"]);
        fs::write(sup.join(".gitmodules"), format!("[submodule \"lib\"]\n\tpath = lib\n\turl = http://127.0.0.1:{port}/lib.git\n")).unwrap();
        git(&sup, &["add", "--", ".gitmodules"]);
        git(&sup, &["update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,lib"]);
        git(&sup, &["commit", "-m", "lib"]);
        let opened = add_repository(&backend, &repo_key(&sup), 1).await.unwrap();
        let path = opened.summary.path.clone();
        let task = {
            let backend = Arc::clone(&backend);
            let path = path.clone();
            tokio::spawn(async move {
                submodule_update(&backend, &path, &["lib".to_string()], opened.generation, 2, None).await
            })
        };
        let stream = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                    Err(error) => panic!("accept submodule connection: {error}"),
                }
            }
        })
        .await
        .expect("submodule update should connect before cancellation");
        drop(listener);
        cancel_remote(&backend, &path).unwrap();
        let result = tokio::time::timeout(std::time::Duration::from_secs(10), task).await;
        // 关闭连接，避免失败时 Git 的子进程仍等着服务器应答。
        drop(stream);
        let result = result.expect("cancelled submodule update should return").unwrap();
        assert_eq!(result.unwrap_err().code, "cancelled");
    }
}

#[cfg(test)]
mod start_point_tests {
    use super::*;
    use crate::model::{BranchInfo, StatusSnapshot};

    fn state(names: &[(&str, bool)]) -> BranchState {
        BranchState {
            generation: 3,
            branches: names
                .iter()
                .map(|(name, remote)| BranchRecord {
                    name: (*name).to_string(),
                    remote: *remote,
                    current: false,
                    upstream: None,
                    worktree: None,
                    target_oid: None,
                    merged: false,
                })
                .collect(),
            snapshot: StatusSnapshot {
                generation: 3,
                branch: BranchInfo::default(),
                files: Vec::new(),
                credential_note: None,
            },
            default_branch: None,
            merge_bases: Vec::new(),
        }
    }

    #[test]
    fn start_point_accepts_known_branches_and_commit_ids_only() {
        let known = state(&[("main", false), ("origin/main", true)]);
        assert_eq!(validate_start_point(&known, "main").unwrap(), "main");
        assert_eq!(
            validate_start_point(&known, "origin/main").unwrap(),
            "origin/main"
        );
        assert_eq!(validate_start_point(&known, "ABCDEF1").unwrap(), "abcdef1");
        for bad in [
            "--orphan",
            "HEAD~1",
            "main^",
            "abc",
            "deadbeef; rm",
            "",
            "nope/branch",
        ] {
            let error = validate_start_point(&known, bad).unwrap_err();
            assert_eq!(error.code, "branch_start_invalid", "{bad}");
        }
    }

    #[tokio::test]
    async fn commit_and_push_with_options_and_worktree_modes_work_on_real_git() {
        fn git(dir: &Path, args: &[&str]) {
            let output = std::process::Command::new(crate::test_support::system_git())
                .current_dir(dir)
                .args(args)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
                .env("GIT_AUTHOR_NAME", "Twiglane Test")
                .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
                .env("GIT_COMMITTER_NAME", "Twiglane Test")
                .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{args:?} {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        let fixture = crate::test_support::git_fixture("sync-r4-r6-modes");
        let backend = fixture.backend();
        let origin = fixture.path().join("origin.git");
        let repo = fixture.repo("demo");
        git(fixture.path(), &["init", "--bare", "-b", "main", &repo_key(&origin)]);
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Ada"]);
        git(&repo, &["config", "user.email", "ada@example.com"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["remote", "add", "origin", &repo_key(&origin)]);
        git(&repo, &["push", "-u", "origin", "main"]);
        git(&repo, &["branch", "topic"]);

        let path = repo_key(&repo);
        let opened = open_repository(&backend, &path, 1).await.unwrap();

        // R4: commit_and_push_with_options with --allow-empty and --signoff.
        let report = commit_and_push_with_options(
            &backend,
            &path,
            "chore: empty pushed",
            &CommitOptions {
                signoff: true,
                allow_empty: true,
                ..Default::default()
            },
            opened.generation,
            2,
        )
        .await
        .unwrap();
        assert!(report.committed && report.pushed);
        let head_oid = report.oid.clone();

        // R6: existing-branch mode rejects branch already checked out in main worktree (`main`).
        let occupied = create_worktree_with_mode(
            &backend,
            &path,
            WorktreeCreateMode::ExistingBranch,
            Some("main"),
            "main",
            &repo_key(fixture.path()),
            "wt-main-dup",
            report.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(occupied.code, "worktree_branch_in_use");

        // R6: existing-branch mode checks out free local branch `topic`.
        let wt_existing = create_worktree_with_mode(
            &backend,
            &path,
            WorktreeCreateMode::ExistingBranch,
            Some("topic"),
            "topic",
            &repo_key(fixture.path()),
            "wt-topic",
            occupied.generation.unwrap_or(report.generation),
            4,
        )
        .await
        .unwrap();
        assert_eq!(wt_existing.branch, "topic");
        assert!(!wt_existing.detached);
        assert!(Path::new(&wt_existing.path).join("a.txt").is_file());

        // R6: detach mode creates detached worktree at commit OID.
        let wt_detach = create_worktree_with_mode(
            &backend,
            &path,
            WorktreeCreateMode::Detach,
            None,
            &head_oid,
            &repo_key(fixture.path()),
            "wt-detach",
            wt_existing.generation,
            5,
        )
        .await
        .unwrap();
        assert!(wt_detach.detached);
        assert!(wt_detach.branch.is_empty());
        assert!(Path::new(&wt_detach.path).join("a.txt").is_file());
    }

    #[tokio::test]
    async fn switch_branch_with_stash_keep_apply_conflict_failure_and_guards() {
        use crate::test_support::{git_fixture, isolated_gitconfig, system_git};
        fn git(repo: &Path, args: &[&str]) -> String {
            let output = std::process::Command::new(system_git())
                .current_dir(repo)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", isolated_gitconfig())
                .env("GIT_AUTHOR_NAME", "Twiglane Test")
                .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
                .env("GIT_COMMITTER_NAME", "Twiglane Test")
                .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }
        let fixture = git_fixture("switch-with-stash");
        let repo = fixture.repo("repo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("shared.txt"), "base\n").unwrap();
        fs::write(repo.join("clean.txt"), "clean\n").unwrap();
        git(&repo, &["add", "shared.txt", "clean.txt"]);
        git(&repo, &["commit", "-m", "base"]);

        git(&repo, &["checkout", "-b", "feature-clean"]);
        fs::write(repo.join("feature.txt"), "feature\n").unwrap();
        git(&repo, &["add", "feature.txt"]);
        git(&repo, &["commit", "-m", "feature commit"]);

        git(&repo, &["checkout", "-b", "feature-conflict", "main"]);
        fs::write(repo.join("shared.txt"), "branch-version\n").unwrap();
        git(&repo, &["add", "shared.txt"]);
        git(&repo, &["commit", "-m", "conflicting branch"]);

        git(&repo, &["checkout", "main"]);
        let backend = fixture.backend();
        let path = repo.to_str().unwrap().to_string();
        let opened = open_repository(&backend, &path, 1).await.unwrap();

        // 1. Stale generation rejected without creating stash or switching branch.
        fs::write(repo.join("shared.txt"), "dirty-keep\n").unwrap();
        fs::write(repo.join("extra.txt"), "untracked-keep\n").unwrap();
        let stale = switch_branch_with_stash(
            &backend,
            &path,
            "feature-clean",
            None,
            "keep",
            true,
            opened.generation + 99,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(stale.code, "stale");
        assert_eq!(git(&repo, &["branch", "--show-current"]), "main");
        assert!(git(&repo, &["stash", "list"]).is_empty());

        // 2. Keep mode: stashes tracked + untracked and switches cleanly.
        let kept = switch_branch_with_stash(
            &backend,
            &path,
            "feature-clean",
            None,
            "keep",
            true,
            opened.generation,
            3,
        )
        .await
        .unwrap();
        assert_eq!(kept.mode, "keep");
        assert!(!kept.applied);
        assert!(kept.kept);
        assert!(!kept.conflicted);
        assert_eq!(kept.snapshot.branch.name.as_deref(), Some("feature-clean"));
        assert!(kept.snapshot.files.is_empty());
        assert!(!repo.join("extra.txt").exists());
        assert!(git(&repo, &["stash", "list", "--format=%H"]).contains(&kept.stash_oid));

        // 3. Apply mode (clean): stashes and applies back onto main while keeping stash record.
        fs::write(repo.join("clean.txt"), "clean-edited\n").unwrap();
        let applied = switch_branch_with_stash(
            &backend,
            &path,
            "main",
            None,
            "apply",
            false,
            kept.generation,
            4,
        )
        .await
        .unwrap();
        assert_eq!(applied.mode, "apply");
        assert!(applied.applied);
        assert!(applied.kept);
        assert!(!applied.conflicted);
        assert!(applied.conflict_paths.is_empty());
        assert_eq!(applied.snapshot.branch.name.as_deref(), Some("main"));
        assert_eq!(
            fs::read_to_string(repo.join("clean.txt")).unwrap(),
            "clean-edited\n"
        );
        assert!(git(&repo, &["stash", "list", "--format=%H"]).contains(&applied.stash_oid));

        // Reset clean.txt, create conflicting worktree change, apply onto feature-conflict.
        git(&repo, &["checkout", "--", "clean.txt"]);
        fs::write(repo.join("shared.txt"), "local-conflict-edit\n").unwrap();
        let conflicted = switch_branch_with_stash(
            &backend,
            &path,
            "feature-conflict",
            None,
            "apply",
            false,
            applied.generation,
            5,
        )
        .await
        .unwrap();
        assert!(conflicted.applied);
        assert!(conflicted.kept);
        assert!(conflicted.conflicted);
        assert_eq!(conflicted.conflict_paths, vec!["shared.txt".to_string()]);
        assert_eq!(
            conflicted.snapshot.branch.name.as_deref(),
            Some("feature-conflict")
        );
        assert!(git(&repo, &["stash", "list", "--format=%H"]).contains(&conflicted.stash_oid));

        // 4. Ongoing conflict blocks switch_branch_with_stash.
        let blocked = switch_branch_with_stash(
            &backend,
            &path,
            "main",
            None,
            "keep",
            false,
            conflicted.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, "switch_blocked_operation");

        // Resolve conflict and test switch failure after stash (target branch checked out in worktree).
        git(&repo, &["reset", "--hard", "HEAD"]);
        let wt_dir = fixture.repo("wt-main");
        git(&repo, &["worktree", "add", wt_dir.to_str().unwrap(), "main"]);
        fs::write(repo.join("shared.txt"), "precious-local-work\n").unwrap();
        let fail_err = switch_branch_with_stash(
            &backend,
            &path,
            "main",
            None,
            "keep",
            false,
            conflicted.generation,
            7,
        )
        .await
        .unwrap_err();
        assert_eq!(fail_err.code, "switch_after_stash_failed");
        let top_stash = git(&repo, &["stash", "list", "-1", "--format=%H"]);
        assert!(
            fail_err.message.contains(&top_stash),
            "expected preserved stash_oid {top_stash} in error: {}",
            fail_err.message
        );
        assert!(git(&repo, &["stash", "show", "-p", &top_stash]).contains("precious-local-work"));
    }
}
