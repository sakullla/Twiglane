//! 项目批量同步的单仓边界。只接收项目成员路径和预览令牌。
//! 快进时只整合本地已经核对的上游提交，绝不在确认后再执行 pull。
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::command::{
    ancestor_command, batch_fast_forward_command, batch_fetch_command, batch_skip_config_command,
    common_dir_command, config_values_command,
    merge_incoming_files_command, merge_incoming_log_command, remote_names_command,
    rev_parse_command, status_command,
};
use super::gate::action_key;
use super::history::{parse_history_records, parse_name_status, validate_oid};
use super::ops::{canonical_existing, git_failure, repo_key, require_git, Backend};
use super::parse::parse_status;
use super::resolve::{ensure_no_index_lock, operation_in_guard, repo_root};
use super::runner::{ProcessOutput, RealRunner};
use super::schedule::{internal_request_id, CommandSpec, WriteGuard};
use crate::error::{AppError, SyncEffect};
use crate::model::{CommitFileChange, HistoryCommit, StatusSnapshot};

type Guard<'a> = WriteGuard<'a, RealRunner>;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSyncPreview {
    pub generation: u64,
    pub common_id: String,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub head_oid: Option<String>,
    pub target_oid: Option<String>,
    pub blocker: Option<String>,
    pub token: Option<String>,
    pub commits: Vec<HistoryCommit>,
    pub files: Vec<CommitFileChange>,
}

fn stale() -> AppError {
    AppError::new("stale", "仓库或上游已变化，请重新预览后再操作。")
}

async fn run(
    guard: &mut Guard<'_>,
    (program, args): (PathBuf, Vec<OsString>),
    writes: bool,
) -> Result<ProcessOutput, AppError> {
    guard
        .run(CommandSpec {
            program,
            args,
            writes,
            truncate_stdout: false,
            stdin: None,
            output_limit: None,
        })
        .await
}

async fn read(guard: &mut Guard<'_>, cmd: (PathBuf, Vec<OsString>)) -> Result<Vec<u8>, AppError> {
    let output = run(guard, cmd, false).await?;
    if output.exit_code != 0 || output.stdout_truncated {
        return Err(git_failure(
            "batch_read_failed",
            &output,
            "无法完整核对仓库，未执行批量操作。",
        ));
    }
    Ok(output.stdout)
}

fn text(bytes: &[u8]) -> Result<&str, AppError> {
    std::str::from_utf8(bytes).map_err(|_| AppError::new("invalid_encoding", "无法识别仓库信息。"))
}

// 镜像仓库等自定义映射可能把 fetch 直接写进本地分支。
async fn fetch_blocker(
    guard: &mut Guard<'_>,
    git: &Path,
    root: &Path,
    digest: &mut Sha256,
) -> Result<Option<String>, AppError> {
    let names = read(guard, remote_names_command(git, root)).await?;
    if names.is_empty() {
        return Ok(Some("没有远程，请先配置远程。".into()));
    }
    // --all 跳过指定远程时仍会成功退出，不能据此更新整个仓库的核对时间。
    let skip = run(guard, batch_skip_config_command(git, root), false).await?;
    match skip.exit_code {
        1 if skip.stdout.is_empty() && skip.stderr.is_empty() => {}
        0 if !skip.stdout_truncated && !skip.stdout.is_empty() => {
            if text(&skip.stdout)?.split_terminator('\0').any(|entry| !entry.ends_with("\nfalse")) {
                return Ok(Some("配置要求跳过部分远程，请在单仓分别获取。".into()));
            }
        }
        _ => return Ok(Some("无法核对远程获取配置，请先在单仓处理。".into())),
    }
    digest.update(&names);
    for remote in text(&names)?.lines() {
        // 预览后远程配置变化时停止。地址只参与本机摘要，不经 IPC 传输。
        let urls = read(guard, config_values_command(git, root, &format!("remote.{remote}.url"))).await?;
        digest.update(urls);
        let cmd = config_values_command(git, root, &format!("remote.{remote}.fetch"));
        let output = run(guard, cmd, false).await?;
        let valid = output.exit_code == 0
            && !output.stdout.is_empty()
            && text(&output.stdout)?.split_terminator('\0').all(|spec| {
                spec.starts_with('^')
                    || spec
                        .split_once(':')
                        .is_some_and(|(_, dest)| dest.starts_with("refs/remotes/"))
            });
        digest.update(output.stdout);
        if !valid {
            return Ok(Some("远程使用特殊获取规则，请在单仓中核对。".into()));
        }
    }
    Ok(None)
}

async fn inspect(
    guard: &mut Guard<'_>,
    git: &Path,
    root: &Path,
    generation: u64,
    fetch: bool,
) -> Result<BatchSyncPreview, AppError> {
    let dir = read(guard, common_dir_command(git, root)).await?;
    let dir = text(&dir)?.trim_end_matches(['\r', '\n']);
    let common = canonical_existing(&root.join(dir))?;
    let mut plan = BatchSyncPreview {
        generation,
        common_id: format!(
            "{:x}",
            Sha256::digest(common.as_os_str().as_encoded_bytes())
        ),
        branch: None,
        upstream: None,
        head_oid: None,
        target_oid: None,
        token: None,
        blocker: None,
        commits: vec![],
        files: vec![],
    };
    let mut digest = Sha256::new();
    digest.update(guard.repo_key().as_bytes());
    digest.update(plan.common_id.as_bytes());
    digest.update(generation.to_be_bytes());
    digest.update([u8::from(fetch)]);
    if fetch {
        plan.blocker = fetch_blocker(guard, git, root, &mut digest).await?;
    } else {
        ensure_no_index_lock(root)?;
        let (program, mut args) = status_command(git, root);
        args.push("--ignore-submodules=none".into());
        let raw = read(guard, (program, args)).await?;
        let snapshot = parse_status(&raw)?;
        let branch = &snapshot.branch;
        plan.branch = branch.name.clone();
        plan.upstream = branch.upstream.clone();
        plan.head_oid = branch.head_oid.clone();
        plan.blocker = if branch.detached || branch.unborn || branch.name.is_none() {
            Some("没有可快进的本地分支。".into())
        } else if branch.upstream.is_none() {
            Some("没有上游，请在单仓发布或关联分支。".into())
        } else if !snapshot.files.is_empty() {
            Some("工作区有改动或冲突，请先在单仓处理。".into())
        } else if operation_in_guard(guard, git, root, &snapshot).await? != "none" {
            Some("仓库有未完成操作，请先在单仓处理。".into())
        } else {
            match (branch.ahead, branch.behind) {
                (Some(0), Some(0)) => Some("已与本地记录的上游一致。".into()),
                (Some(_), Some(0)) => Some("本地领先，无需拉取。".into()),
                (Some(0), Some(_)) => None,
                (Some(_), Some(_)) => Some("分支已分叉，请在单仓选择整合方式。".into()),
                _ => Some("没有可核对的上游记录，请先获取。".into()),
            }
        };
        if plan.blocker.is_none() {
            let head = validate_oid(branch.head_oid.as_deref().ok_or_else(stale)?)?;
            let (program, mut args) = rev_parse_command(git, root, "@{upstream}");
            args.insert(args.len() - 1, "--symbolic-full-name".into());
            let reference = read(guard, (program, args)).await?;
            let full_ref = text(&reference)?.trim_end();
            if !full_ref.starts_with("refs/remotes/") || full_ref.contains('\n') {
                plan.blocker = Some("上游不是远程跟踪分支，请在单仓核对。".into());
                return Ok(plan);
            }
            let oid = read(guard, rev_parse_command(git, root, full_ref)).await?;
            let target = validate_oid(text(&oid)?)?;
            read(guard, ancestor_command(git, root, &head, &target)).await?;
            let log = read(
                guard,
                merge_incoming_log_command(git, root, &head, &target, 501),
            )
            .await?;
            plan.commits = parse_history_records(&log)?;
            let files = read(
                guard,
                merge_incoming_files_command(git, root, &head, &target),
            )
            .await?;
            plan.files = parse_name_status(&files)?;
            if plan.commits.is_empty()
                || plan.commits.len() > 500
                || plan.files.len() > 2000
                || Some(plan.commits.len() as u64) != branch.behind
            {
                plan.blocker = Some("改动范围过大或未能完整核对，请在单仓处理。".into());
                plan.files.clear();
                plan.commits.clear();
            }
            digest.update(&raw);
            digest.update(reference);
            digest.update(target.as_bytes());
            plan.target_oid = Some(target);
        }
    }
    if plan.blocker.is_none() {
        plan.token = Some(format!("{:x}", digest.finalize()));
    }
    Ok(plan)
}

pub async fn preview(
    backend: &Backend,
    path: &str,
    fetch: bool,
    request_id: u64,
) -> Result<BatchSyncPreview, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let git = require_git(backend).await?;
    let generation = backend.scheduler.current_generation(&key);
    // 只取得串行权，所有命令均只读，不推进代次。
    let mut guard = backend
        .scheduler
        .lock_write(&key, request_id, generation)
        .await?;
    let plan = inspect(&mut guard, &git.path, &root, generation, fetch).await?;
    if guard.finish() != generation {
        return Err(stale());
    }
    Ok(plan)
}

// sync_effect 供 SSH journal 识别，桌面 IPC 只序列化 code 和 message。
fn batch_error(mut error: AppError) -> AppError {
    if error.sync_effect == Some(SyncEffect::Completed) || error.write_unconfirmed {
        error.code = "batch_unverified".into();
        error.message = "操作已发送，结果无法核对，请在单仓确认后再继续。".into();
    }
    error
}

pub async fn apply(
    backend: &Backend,
    path: &str,
    fetch: bool,
    token: &str,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let git = require_git(backend).await?;
    let mut guard = backend
        .scheduler
        .lock_write(&key, request_id, generation)
        .await?;
    let plan = inspect(&mut guard, &git.path, &root, generation, fetch).await?;
    if plan.token.as_deref() != Some(token)
        || backend.scheduler.current_generation(&key) != generation
    {
        return Err(stale());
    }
    let _common = backend
        .actions
        .enter(action_key("batch", &plan.common_id))?;
    let _action = backend.actions.enter(action_key("sync", &key))?;
    if fetch {
        guard.finish();
        let next = super::sync::run_fetch(
            backend, &root, generation, internal_request_id(),
            batch_fetch_command(&git.path, &root), Vec::new(),
        ).await.map_err(batch_error)?;
        return settle_read!(backend, &root, next, |current| {
            super::sync::snapshot_at(backend, &root, current, internal_request_id()).await
        })
        .map_err(|error| batch_error(super::sync::sync_readback(error)));
    }
    let target = plan.target_oid.ok_or_else(stale)?;
    let result = run(
        &mut guard,
        batch_fast_forward_command(&git.path, &root, &target),
        true,
    )
    .await;
    let next = guard.finish();
    let output = result.map_err(|error| batch_error(error.with_generation(next).after_unconfirmed_write()))?;
    if output.exit_code != 0 {
        return Err(
            git_failure("batch_ff_failed", &output, "快进未完成，请核对仓库状态。")
                .with_generation(next),
        );
    }
    let snapshot = settle_read!(backend, &root, next, |current| {
        super::sync::snapshot_at(backend, &root, current, internal_request_id()).await
    })
    .map_err(|error| batch_error(super::sync::sync_readback(error)))?;
    if snapshot.branch.head_oid.as_deref() != Some(&target) || snapshot.branch.name != plan.branch {
        return Err(super::sync::sync_readback(AppError::new(
            "batch_unverified",
            "快进后仓库又有变化，请重新核对。",
        )));
    }
    Ok(snapshot)
}
