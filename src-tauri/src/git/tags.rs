use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::error::AppError;
use crate::git::advice::{classify_problem, problem_error};
use crate::git::changes::is_signing_failure;
use crate::git::command::{
    ancestor_command, check_tag_command, create_tag_command_with_sign, delete_remote_tag_command,
    delete_tag_command, history_log_command, ls_remote_tags_command, push_tag_command,
    rev_list_count_command, rev_parse_command, status_command, tag_list_command,
    verify_ref_command, HistoryLog, HISTORY_PAGE_SIZE, TAG_LIST_FIELDS,
};
use crate::git::history::{parse_history_records, validate_oid};
use crate::git::credential::{sync_auth_env, HttpCredential};
use crate::git::gate::action_key;
use crate::git::ops::{
    canonical_existing, git_failure, repo_key, require_git, run_git, status_from_output,
    validate_input_path, Backend,
};
use crate::git::runner::{run_process, RunnerError};
use crate::git::schedule::{internal_request_id, JobKind};
use crate::git::sync::{
    finish_push, remote_write_repo_env, settle_credential, sync_readback,
};
use crate::model::{GitActivityKind, RemoteTag, TagRange, TagRecord, TagState};
use crate::redact::redact_error_text;

/// 网络不通时不等满通用的 Git 超时：列表早已显示，这里只决定状态多久变成“未知”。
const REMOTE_TAG_TIMEOUT: Duration = Duration::from_secs(20);

pub async fn tag_state(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    let root = repo_root(path)?;
    load_tags(backend, &root, generation, request_id).await
}

/// 只读查询远程标签。结果描述的是远程，与本地 generation 无关，所以绕开调度器：
/// 不做 generation 校验，也不占读并发名额，慢网络不会拖住其他读取；过期响应由调用方丢弃。
/// 同一仓库同时只跑一个，在途时返回 `duplicate`。不复用在途结果：它可能早于刚完成的推送。
pub async fn tag_remote_state(
    backend: &Backend,
    path: &str,
    remote: &str,
) -> Result<Vec<RemoteTag>, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend
        .actions
        .enter(action_key("tag-remote", &key))?;
    validate_remote(remote)
        .map_err(|_| AppError::new("remote_invalid", "远程名称无效，未读取远程标签。"))?;
    let git = require_git(backend).await?;
    let (program, args) = ls_remote_tags_command(&git.path, &root, remote);
    let mut request = backend
        .runner
        .base_request(program, args, backend.shutdown.clone());
    request.timeout = request.timeout.min(REMOTE_TAG_TIMEOUT);
    let log_args = request.args.clone();
    let started = Instant::now();
    let result = run_process(request).await;
    backend.scheduler.activity().record_outcome(
        &key,
        GitActivityKind::Read,
        &log_args,
        started.elapsed(),
        &result,
    );
    let output = result.map_err(remote_read_error)?;
    if output.exit_code != 0 {
        return Err(git_failure(
            "tag_remote_failed",
            &output,
            "无法读取远程标签。",
        ));
    }
    Ok(parse_remote_tags(&output.stdout))
}

pub async fn create_tag(
    backend: &Backend,
    path: &str,
    name: &str,
    target: &str,
    message: &str,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    create_tag_with_options(
        backend, path, name, target, message, false, generation, request_id,
    )
    .await
}

/// R6：支持轻量、附注（`-a`）与签名（`-s`）标签创建，含签名错误分类。
#[allow(clippy::too_many_arguments)]
pub async fn create_tag_with_options(
    backend: &Backend,
    path: &str,
    name: &str,
    target: &str,
    message: &str,
    sign: bool,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    let root = repo_root(path)?;
    let _guard = backend.actions.enter(action_key("tag", &repo_key(&root)))?;
    validate_tag_name(name)?;
    validate_target(target)?;
    let git = require_git(backend).await?;
    let (program, args) = check_tag_command(&git.path, &root, name);
    let checked = run_git(backend, &repo_key(&root), JobKind::Read, request_id, program, args, Some(generation)).await?;
    if checked.output.exit_code != 0 {
        return Err(AppError::new("tag_invalid", "标签名称无效，未创建标签。").with_generation(checked.generation));
    }
    let (exists, current_generation) =
        tag_exists(backend, &root, name, checked.generation, internal_request_id()).await?;
    if exists {
        return Err(AppError::new("tag_duplicate", "已有同名标签，未再创建。").with_generation(current_generation));
    }
    let revision = format!("{target}^{{commit}}");
    let (program, args) = rev_parse_command(&git.path, &root, &revision);
    let verified = run_git(
        backend,
        &repo_key(&root),
        JobKind::Read,
        internal_request_id(),
        program,
        args,
        Some(current_generation),
    )
    .await?;
    if verified.output.exit_code != 0 {
        return Err(AppError::new("tag_target", "目标提交不存在或不是有效提交，未创建标签。").with_generation(verified.generation));
    }
    let (program, args) = create_tag_command_with_sign(&git.path, &root, name, target, message, sign);
    let scheduled = run_git(
        backend,
        &repo_key(&root),
        JobKind::Write,
        internal_request_id(),
        program,
        args,
        Some(verified.generation),
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(tag_failure("tag_create_failed", &scheduled.output, scheduled.generation, "没有创建标签。"));
    }
    settle_read!(backend, &root, scheduled.generation, |current| load_tags(backend, &root, current, internal_request_id()).await)
}

pub async fn delete_tag(
    backend: &Backend,
    path: &str,
    name: &str,
    confirm: bool,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    if !confirm {
        return Err(AppError::new("confirm_required", "删除标签需要明确确认，未执行。"));
    }
    let root = repo_root(path)?;
    let _guard = backend.actions.enter(action_key("tag", &repo_key(&root)))?;
    validate_tag_name(name)?;
    let git = require_git(backend).await?;
    let (exists, current_generation) = tag_exists(backend, &root, name, generation, request_id).await?;
    if !exists {
        return Err(AppError::new("tag_missing", "这个标签已不存在，没有重复删除。").with_generation(current_generation));
    }
    let (program, args) = delete_tag_command(&git.path, &root, name);
    let scheduled = run_git(
        backend,
        &repo_key(&root),
        JobKind::Write,
        internal_request_id(),
        program,
        args,
        Some(current_generation),
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(tag_failure("tag_delete_failed", &scheduled.output, scheduled.generation, "没有删除标签。"));
    }
    settle_read!(backend, &root, scheduled.generation, |current| load_tags(backend, &root, current, internal_request_id()).await)
}

pub async fn push_tag(
    backend: &Backend,
    path: &str,
    remote: &str,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    push_tag_with_credential(backend, path, remote, name, generation, request_id, None).await
}

/// R6：推送标签，复用 `sync.rs` 的可取消远端调度与 HTTP(S) 凭据登录重试收尾。
#[allow(clippy::too_many_arguments)]
pub async fn push_tag_with_credential(
    backend: &Backend,
    path: &str,
    remote: &str,
    name: &str,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<TagState, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let _guard = backend.actions.enter(action_key("sync", &repo_key(&root)))?;
    validate_tag_name(name)?;
    validate_remote(remote)?;
    let git = require_git(backend).await?;
    let (exists, current_generation) = tag_exists(backend, &root, name, generation, request_id).await?;
    if !exists {
        return Err(AppError::new("tag_missing", "这个标签已不存在，没有推送。").with_generation(current_generation));
    }
    let (program, args) = push_tag_command(&git.path, &root, remote, name);
    let result = async {
        let scheduled = remote_write_repo_env(
            backend,
            &root,
            current_generation,
            internal_request_id(),
            program,
            args,
            auth,
        )
        .await?;
        if scheduled.output.exit_code != 0 {
            return Err(finish_push(
                "tag_push_failed",
                &scheduled,
                "标签推送没有全部完成。",
            ));
        }
        settle_read!(backend, &root, scheduled.generation, |current| load_tags(
            backend,
            &root,
            current,
            internal_request_id(),
        )
        .await)
        .map_err(sync_readback)
    }
    .await;
    settle_credential(backend, &root, credential, result).await
}

/// R6：受保护删除远程标签，可选同步删除本地同名标签；复用可取消远端调度与 HTTP(S) 登录收尾。
#[allow(clippy::too_many_arguments)]
pub async fn delete_remote_tag(
    backend: &Backend,
    path: &str,
    remote: &str,
    name: &str,
    delete_local: bool,
    confirm: bool,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<TagState, AppError> {
    if !confirm {
        return Err(AppError::new(
            "confirm_required",
            "删除远程标签需要明确确认，未执行。",
        ));
    }
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let _guard = backend.actions.enter(action_key("sync", &repo_key(&root)))?;
    validate_tag_name(name)?;
    validate_remote(remote)?;
    let git = require_git(backend).await?;
    let (program, args) = delete_remote_tag_command(&git.path, &root, remote, name);
    let result = async {
        let scheduled = remote_write_repo_env(
            backend,
            &root,
            generation,
            request_id,
            program,
            args,
            auth,
        )
        .await?;
        if scheduled.output.exit_code != 0 {
            return Err(finish_push(
                "tag_remote_delete_failed",
                &scheduled,
                "没有删除远程标签。",
            ));
        }
        let mut next_generation = scheduled.generation;
        if delete_local {
            let (exists, checked_generation) = settle_read!(backend, &root, next_generation, |current| {
                tag_exists(backend, &root, name, current, internal_request_id()).await
            })
            .map_err(sync_readback)?;
            next_generation = checked_generation;
            if exists {
                let (del_program, del_args) = delete_tag_command(&git.path, &root, name);
                let deleted = run_git(
                    backend,
                    &repo_key(&root),
                    JobKind::Write,
                    internal_request_id(),
                    del_program,
                    del_args,
                    None,
                )
                .await
                .map_err(sync_readback)?;
                if deleted.output.exit_code != 0 {
                    return Err(sync_readback(tag_failure(
                        "tag_delete_failed",
                        &deleted.output,
                        deleted.generation,
                        "远程标签已删除，但本地同名标签删除失败。",
                    )));
                }
                next_generation = deleted.generation;
            }
        }
        settle_read!(backend, &root, next_generation, |current| load_tags(
            backend,
            &root,
            current,
            internal_request_id(),
        )
        .await)
        .map_err(sync_readback)
    }
    .await;
    settle_credential(backend, &root, credential, result).await
}

/// 只确认本地是否有这个标签：`show-ref --verify refs/tags/<name>`，不读整份列表与工作区状态。
/// 按完整引用名判断，同名分支存在时也不会因 `refname:short` 变成 `tags/<name>` 而误判。
pub(super) async fn tag_exists(
    backend: &Backend,
    root: &Path,
    name: &str,
    generation: u64,
    request_id: u64,
) -> Result<(bool, u64), AppError> {
    let git = require_git(backend).await?;
    let reference = format!("refs/tags/{name}");
    let (program, args) = verify_ref_command(&git.path, root, &reference);
    let checked = run_git(backend, &repo_key(root), JobKind::Read, request_id, program, args, Some(generation)).await?;
    match checked.output.exit_code {
        0 => Ok((true, checked.generation)),
        1 => Ok((false, checked.generation)),
        _ => Err(tag_failure("tag_read_failed", &checked.output, checked.generation, "无法读取标签。")),
    }
}

pub(super) async fn load_tags(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    let git = require_git(backend).await?;
    let (program, args) = tag_list_command(&git.path, root);
    let listed = run_git(backend, &repo_key(root), JobKind::Read, request_id, program, args, Some(generation)).await?;
    if listed.output.exit_code != 0 {
        return Err(tag_failure("tag_read_failed", &listed.output, listed.generation, "无法读取标签。"));
    }
    let tags = parse_tags(&listed.output.stdout)?;
    let (program, args) = status_command(&git.path, root);
    let status = run_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        internal_request_id(),
        program,
        args,
        Some(listed.generation),
    )
    .await?;
    let snapshot = status_from_output(backend, root, &status).await?;
    Ok(TagState {
        generation: snapshot.generation,
        tags,
        snapshot,
    })
}

/// 解析 `tag_list_command` 的输出：每条记录以 NUL 结尾（for-each-ref 还会在其后补一个换行）。
fn parse_tags(bytes: &[u8]) -> Result<Vec<TagRecord>, AppError> {
    let text = String::from_utf8_lossy(bytes);
    let mut tags = Vec::with_capacity(bytes.iter().filter(|byte| **byte == 0).count());
    for record in text.split('\0') {
        let record = record.trim_start_matches(['\n', '\r']);
        if record.trim().is_empty() {
            continue;
        }
        // 固定长度的字段槽：每条记录不再单独分配一个 Vec。
        let mut fields = [""; TAG_LIST_FIELDS];
        let mut count = 0;
        for (slot, field) in fields.iter_mut().zip(record.splitn(TAG_LIST_FIELDS, '\u{1f}')) {
            *slot = field;
            count += 1;
        }
        if count != TAG_LIST_FIELDS {
            return Err(AppError::new("tag_parse", "无法解析标签列表，未修改仓库。"));
        }
        let annotated = fields[1] == "tag";
        let time = |value: &str| value.trim().parse::<i64>().ok();
        let pick = |direct: &str, peeled: &str| {
            if annotated { peeled.to_string() } else { direct.to_string() }
        };
        let tagger = Some(fields[4].trim()).filter(|value| annotated && !value.is_empty());
        let tagged_at = if annotated { time(fields[5]) } else { None };
        tags.push(TagRecord {
            name: fields[0].to_string(),
            target_oid: if fields[3].is_empty() { fields[2].to_string() } else { fields[3].to_string() },
            object_oid: fields[2].to_string(),
            message: if annotated { fields[7].to_string() } else { String::new() },
            created_at: time(fields[6]).unwrap_or(0),
            annotated,
            signed: annotated && !fields[13].trim().is_empty(),
            tagger: tagger.map(str::to_string),
            tagged_at,
            body: if annotated {
                fields[14].trim_end_matches(['\n', '\r']).to_string()
            } else {
                String::new()
            },
            commit_subject: pick(fields[7], fields[8]),
            commit_author: pick(fields[9], fields[10]),
            committed_at: time(if annotated { fields[12] } else { fields[11] }).unwrap_or(0),
        });
    }
    Ok(tags)
}

/// 标签区间：`<base>..<head>`（没有起点时为 `<head>` 可达的全部提交）的计数与分页提交。
/// 首页顺带判断当前 HEAD 是否包含 `head`；没有 HEAD 时为 `None`。只读，带 generation 校验。
pub async fn tag_range(
    backend: &Backend,
    path: &str,
    head_oid: &str,
    base_oid: Option<&str>,
    offset: u32,
    generation: u64,
    request_id: u64,
) -> Result<TagRange, AppError> {
    let root = repo_root(path)?;
    let head = validate_oid(head_oid)?;
    let base = match base_oid.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(validate_oid(value)?),
        None => None,
    };
    let git = require_git(backend).await?;
    let key = repo_key(&root);

    let (program, args) = rev_list_count_command(&git.path, &root, base.as_deref(), &head);
    let counted = run_git(backend, &key, JobKind::Read, request_id, program, args, Some(generation)).await?;
    if counted.output.exit_code != 0 {
        return Err(range_failure(&counted.output, counted.generation));
    }
    let total = String::from_utf8_lossy(&counted.output.stdout)
        .trim()
        .parse::<u64>()
        .map_err(|_| AppError::new("tag_range_parse", "无法解析提交数量，未修改仓库。"))?;

    let revision = match &base {
        Some(base) => format!("{base}..{head}"),
        None => head.clone(),
    };
    let log = HistoryLog {
        revision: Some(revision),
        case_sensitive: true,
        skip: Some(offset),
        max_count: Some(HISTORY_PAGE_SIZE.saturating_add(1)),
        ..HistoryLog::default()
    };
    let (program, args) = history_log_command(&git.path, &root, &log);
    let listed = run_git(
        backend,
        &key,
        JobKind::Read,
        internal_request_id(),
        program,
        args,
        Some(counted.generation),
    )
    .await?;
    if listed.output.exit_code != 0 {
        return Err(range_failure(&listed.output, listed.generation));
    }
    let mut commits = parse_history_records(&listed.output.stdout)?;
    let has_more = commits.len() > HISTORY_PAGE_SIZE as usize;
    commits.truncate(HISTORY_PAGE_SIZE as usize);
    let mut generation = listed.generation;

    let in_current_branch = if offset == 0 {
        let (program, args) = ancestor_command(&git.path, &root, &head, "HEAD");
        let checked = run_git(
            backend,
            &key,
            JobKind::Read,
            internal_request_id(),
            program,
            args,
            Some(generation),
        )
        .await?;
        generation = checked.generation;
        // 0 包含，1 不包含；其他（例如没有 HEAD 时的 128）视为无法判断。
        match checked.output.exit_code {
            0 => Some(true),
            1 => Some(false),
            _ => None,
        }
    } else {
        None
    };

    Ok(TagRange {
        generation,
        head_oid: head,
        base_oid: base,
        total,
        offset,
        page_size: HISTORY_PAGE_SIZE,
        has_more,
        commits,
        in_current_branch,
    })
}

fn range_failure(output: &crate::git::runner::ProcessOutput, generation: u64) -> AppError {
    let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
    if stderr.contains("bad revision")
        || stderr.contains("unknown revision")
        || stderr.contains("bad object")
        || stderr.contains("invalid revision")
    {
        return AppError::new(
            "commit_missing",
            "找不到标签指向的提交，可能已被移动或清理，请刷新标签列表。",
        )
        .with_generation(generation);
    }
    git_failure("tag_range_failed", output, "无法读取标签包含的提交，未修改仓库。").with_generation(generation)
}

/// `ls-remote --tags` 的输出：`<oid>\trefs/tags/<name>`，附注标签紧跟一行 `<name>^{}`
/// 给出解引用后的提交。本地 `targetOid` 同样是解引用后的值，所以以 `^{}` 行为准。
pub(super) fn parse_remote_tags(bytes: &[u8]) -> Vec<RemoteTag> {
    let text = String::from_utf8_lossy(bytes);
    // 名称 → (解引用后的提交, 引用本身的对象)。
    let mut tags: BTreeMap<String, (Option<String>, Option<String>)> = BTreeMap::new();
    for line in text.lines() {
        let Some((oid, reference)) = line.split_once('\t') else {
            continue;
        };
        let Some(name) = reference.trim().strip_prefix("refs/tags/") else {
            continue;
        };
        let oid = oid.trim().to_ascii_lowercase();
        if let Some(peeled) = name.strip_suffix("^{}") {
            tags.entry(peeled.to_string()).or_default().0 = Some(oid);
        } else {
            tags.entry(name.to_string()).or_default().1 = Some(oid);
        }
    }
    tags.into_iter()
        .filter_map(|(name, (peeled, object))| {
            let oid = peeled.or_else(|| object.clone())?;
            Some(RemoteTag { name, oid, object_oid: object })
        })
        .collect()
}

fn remote_read_error(error: RunnerError) -> AppError {
    match error {
        RunnerError::Timeout => AppError::new("timeout", "读取远程标签超时，已停止。"),
        RunnerError::Cancelled => AppError::new("cancelled", "操作已取消。"),
        RunnerError::OutputLimit => {
            AppError::new("output_limit", "远程标签列表超过上限，已停止读取。")
        }
        RunnerError::Spawn(message) | RunnerError::Io(message) => AppError::new(
            "git_io",
            format!(
                "无法读取远程标签：{}",
                crate::redact::redact_error_text(&message)
            ),
        ),
    }
}

pub(super) fn repo_root(path: &str) -> Result<PathBuf, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    if !root.join(".git").exists() {
        return Err(AppError::new("not_repository", "该目录不是 Git 仓库，未执行标签操作。"));
    }
    Ok(root)
}

pub(super) fn validate_tag_name(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name.starts_with('-')
        || name.chars().any(|character| character.is_whitespace() || character.is_control())
        || name.contains(['~', '^', ':', '?', '*', '[', '\\'])
        || name.contains("..")
        || name.contains("@{")
        || name.ends_with('.')
        || name.ends_with(".lock")
    {
        return Err(AppError::new("tag_invalid", "标签名称无效，未创建或修改标签。"));
    }
    Ok(())
}

pub(super) fn validate_target(target: &str) -> Result<(), AppError> {
    if target.trim().is_empty() || target.starts_with('-') || target.chars().any(|character| character.is_control()) {
        return Err(AppError::new("tag_target", "目标提交无效，未创建标签。"));
    }
    Ok(())
}

pub(super) fn validate_remote(remote: &str) -> Result<(), AppError> {
    if remote.is_empty()
        || remote.starts_with('-')
        || remote.chars().any(|character| character.is_whitespace() || character.is_control())
        || remote.contains([':', '\\'])
    {
        return Err(AppError::new("remote_invalid", "远程名称无效，未推送标签。"));
    }
    Ok(())
}

pub(super) fn tag_failure(code: &str, output: &crate::git::runner::ProcessOutput, generation: u64, fallback: &str) -> AppError {
    let text = format!("{}\n{}", String::from_utf8_lossy(&output.stderr), String::from_utf8_lossy(&output.stdout));
    if is_signing_failure(&text) {
        let detail = redact_error_text(text.trim());
        let base = "标签签名失败，未创建标签。请检查 gpg.format、gpg.program 与 user.signingkey 配置。";
        let message = if detail.is_empty() {
            base.to_string()
        } else {
            format!("{base} {detail}")
        };
        return AppError::new("signing_failed", message).with_generation(generation);
    }
    if let Some(problem) = classify_problem(&text) {
        return problem_error(problem, &text).with_generation(generation);
    }
    git_failure(code, output, fallback).with_generation(generation)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    use super::{
        create_tag, delete_tag, parse_remote_tags, push_tag, repo_root, tag_range, tag_remote_state,
        tag_state,
    };
    use crate::git::gate::action_key;
    use crate::git::ops::{open_repository, repo_key};

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "{args:?}");
    }

    fn git_out(dir: &Path, args: &[&str], stdin: Option<&str>) -> String {
        use std::io::Write;
        use std::process::Stdio;
        let mut child = Command::new(crate::test_support::system_git())
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        if let Some(text) = stdin {
            input.write_all(text.as_bytes()).unwrap();
        }
        drop(input);
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success(), "{args:?}");
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    }

    #[tokio::test]
    async fn tag_list_reads_kind_tagger_body_signature_and_target_commit() {
        let fixture = crate::test_support::git_fixture("tag-metadata");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "Target title", "-m", "commit body"]);
        let head = git_out(&repo, &["rev-parse", "HEAD"], None);
        git(&repo, &["tag", "light"]);
        git(
            &repo,
            &["tag", "-a", "annotated", "-m", "Release title", "-m", "line one\nline two\nline three"],
        );
        // 不依赖本机 gpg：直接写一个带签名块的标签对象。
        let signed = git_out(
            &repo,
            &["mktag"],
            Some(&format!(
                "object {head}\ntype commit\ntag signed\ntagger Signer <s@example.com> 1700000000 +0000\n\nSigned title\n\nsigned body\n-----BEGIN PGP SIGNATURE-----\n\nabc\n-----END PGP SIGNATURE-----\n"
            )),
        );
        git(&repo, &["update-ref", "refs/tags/signed", &signed]);

        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy();
        let opened = open_repository(&backend, &path, 1).await.unwrap();
        let state = tag_state(&backend, &path, opened.generation, 2).await.unwrap();
        let find = |name: &str| state.tags.iter().find(|tag| tag.name == name).unwrap().clone();

        let light = find("light");
        assert!(!light.annotated);
        assert!(!light.signed);
        assert_eq!(light.message, "");
        assert_eq!(light.body, "");
        assert_eq!(light.tagger, None);
        assert_eq!(light.tagged_at, None);
        assert_eq!(light.target_oid, head);
        assert_eq!(light.commit_subject, "Target title");
        assert_eq!(light.commit_author, "Twiglane Test");
        assert!(light.committed_at > 0);
        assert_eq!(light.created_at, light.committed_at);

        let annotated = find("annotated");
        assert!(annotated.annotated);
        assert!(!annotated.signed);
        assert_eq!(annotated.message, "Release title");
        assert_eq!(annotated.body, "line one\nline two\nline three");
        assert_eq!(annotated.tagger.as_deref(), Some("Twiglane Test"));
        assert!(annotated.tagged_at.is_some_and(|at| at > 0));
        assert_eq!(annotated.target_oid, head);
        assert_eq!(annotated.commit_subject, "Target title");
        assert_eq!(annotated.commit_author, "Twiglane Test");
        assert!(annotated.committed_at > 0);

        let signed = find("signed");
        assert!(signed.annotated);
        assert!(signed.signed);
        assert_eq!(signed.message, "Signed title");
        assert_eq!(signed.body, "signed body");
        assert_eq!(signed.tagger.as_deref(), Some("Signer"));
        assert_eq!(signed.tagged_at, Some(1_700_000_000));
        assert_eq!(signed.created_at, 1_700_000_000);
        assert_eq!(signed.target_oid, head);
        assert_eq!(signed.commit_subject, "Target title");

        let json = serde_json::to_value(&light).unwrap();
        for key in ["annotated", "signed", "tagger", "taggedAt", "body", "commitSubject", "commitAuthor", "committedAt"] {
            assert!(json.get(key).is_some(), "{key}");
        }
        // 旧格式的记录（没有新字段）仍能反序列化。
        let legacy: crate::model::TagRecord = serde_json::from_value(serde_json::json!({
            "name": "old", "targetOid": head, "message": "m", "createdAt": 1
        }))
        .unwrap();
        assert!(!legacy.annotated && legacy.tagger.is_none() && legacy.body.is_empty());
        backend.watches.stop();
    }

    #[tokio::test]
    async fn tag_range_counts_pages_and_checks_the_current_branch() {
        let fixture = crate::test_support::git_fixture("tag-range");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "initial"]);
        let base = git_out(&repo, &["rev-parse", "HEAD"], None);
        git(&repo, &["tag", "-a", "v1", "-m", "v1"]);
        crate::test_support::append_main_history(
            &repo,
            None,
            (0..104).map(|index| (format!("change {index}"), 1_700_000_000 + index)),
        );
        let head = git_out(&repo, &["rev-parse", "HEAD"], None);
        git(&repo, &["switch", "-c", "side", &base]);
        git(&repo, &["commit", "--allow-empty", "-m", "side work"]);
        let side = git_out(&repo, &["rev-parse", "HEAD"], None);
        git(&repo, &["switch", "main"]);

        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy();
        let opened = open_repository(&backend, &path, 1).await.unwrap();
        let generation = opened.generation;

        let first = tag_range(&backend, &path, &head, Some(&base), 0, generation, 2).await.unwrap();
        assert_eq!(first.total, 104);
        assert_eq!(first.page_size, 100);
        assert_eq!(first.offset, 0);
        assert_eq!(first.commits.len(), 100);
        assert!(first.has_more);
        assert_eq!(first.commits[0].oid, head);
        assert_eq!(first.commits[0].summary, "change 103");
        assert_eq!(first.base_oid.as_deref(), Some(base.as_str()));
        assert_eq!(first.head_oid, head);
        assert_eq!(first.in_current_branch, Some(true));
        assert_eq!(first.generation, generation);

        let second = tag_range(&backend, &path, &head, Some(&base), 100, generation, 3).await.unwrap();
        assert_eq!(second.total, 104);
        assert_eq!(second.commits.len(), 4);
        assert!(!second.has_more);
        assert_eq!(second.commits.last().unwrap().summary, "change 0");
        assert!(second.commits.iter().all(|commit| commit.oid != base));
        assert_eq!(second.in_current_branch, None);

        // 没有起点：从仓库起点算起；空串与缺省同义。
        let rooted = tag_range(&backend, &path, &base, None, 0, generation, 4).await.unwrap();
        assert_eq!(rooted.total, 1);
        assert_eq!(rooted.base_oid, None);
        assert_eq!(rooted.commits.len(), 1);
        assert!(!rooted.has_more);
        assert_eq!(rooted.in_current_branch, Some(true));
        let blank = tag_range(&backend, &path, &head, Some(""), 0, generation, 5).await.unwrap();
        assert_eq!(blank.total, 105);
        assert_eq!(blank.base_oid, None);

        // 不在当前分支上。
        let other = tag_range(&backend, &path, &side, Some(&base), 0, generation, 6).await.unwrap();
        assert_eq!(other.total, 1);
        assert_eq!(other.commits[0].summary, "side work");
        assert_eq!(other.in_current_branch, Some(false));

        // 非法或不存在的提交标识。
        for bad in ["HEAD", "zzzz", "--all", &head[..12]] {
            let error = tag_range(&backend, &path, bad, None, 0, generation, 7).await.unwrap_err();
            assert_eq!(error.code, "invalid_revision", "{bad}");
            let error = tag_range(&backend, &path, &head, Some(bad), 0, generation, 8).await.unwrap_err();
            assert_eq!(error.code, "invalid_revision", "{bad}");
        }
        let missing = "0123456789abcdef0123456789abcdef01234567";
        let error = tag_range(&backend, &path, missing, None, 0, generation, 9).await.unwrap_err();
        assert_eq!(error.code, "commit_missing");

        // 没有 HEAD（孤儿分支尚无提交）时无法判断是否包含。
        git(&repo, &["switch", "--orphan", "fresh"]);
        let current = open_repository(&backend, &path, 10).await.unwrap().generation;
        let unborn = tag_range(&backend, &path, &head, Some(&base), 0, current, 11).await.unwrap();
        assert_eq!(unborn.total, 104);
        assert_eq!(unborn.in_current_branch, None);
        backend.watches.stop();
    }

    #[test]
    fn remote_tags_use_the_peeled_commit_of_annotated_tags() {
        let raw = b"1111\trefs/tags/v1.0.0\n2222\trefs/tags/v2.0.0\nAAAA\trefs/tags/v2.0.0^{}\n3333\trefs/heads/main\nnot a record\n";
        let tags = parse_remote_tags(raw);
        let pairs: Vec<(&str, &str)> = tags
            .iter()
            .map(|tag| (tag.name.as_str(), tag.oid.as_str()))
            .collect();
        assert_eq!(pairs, vec![("v1.0.0", "1111"), ("v2.0.0", "aaaa")]);
        // 引用本身的值（附注标签为标签对象）作为强制推送的 lease 期望值。
        let objects: Vec<Option<&str>> = tags.iter().map(|tag| tag.object_oid.as_deref()).collect();
        assert_eq!(objects, vec![Some("1111"), Some("2222")]);
        assert!(parse_remote_tags(b"").is_empty());
    }

    #[tokio::test]
    async fn tag_list_orders_versions_numerically_highest_first() {
        let fixture = crate::test_support::git_fixture("tag-version-order");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "initial"]);
        // 混合轻量与附注标签；指向同一提交，排序不能依赖提交时间。
        for name in [
            "v0.2.0",
            "v0.2.1",
            "v0.2.2",
            "v0.2.9",
            "v0.10.0",
            "release-2",
        ] {
            git(&repo, &["tag", name]);
        }
        for name in [
            "v0.2.10",
            "v0.2.11",
            "v0.2.14",
            "v0.2.15",
            "v1.0.0",
            "release-10",
        ] {
            git(&repo, &["tag", "-a", name, "-m", "release"]);
        }
        // 显式版本排序不被仓库原先的默认字符串排序覆盖。
        git(&repo, &["config", "tag.sort", "refname"]);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy();
        let opened = open_repository(&backend, &path, 1).await.unwrap();
        let state = tag_state(&backend, &path, opened.generation, 2)
            .await
            .unwrap();
        let names: Vec<&str> = state.tags.iter().map(|tag| tag.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "v1.0.0",
                "v0.10.0",
                "v0.2.15",
                "v0.2.14",
                "v0.2.11",
                "v0.2.10",
                "v0.2.9",
                "v0.2.2",
                "v0.2.1",
                "v0.2.0",
                "release-10",
                "release-2",
            ]
        );
        assert_eq!(state.generation, opened.generation);
        backend.watches.stop();
    }

    #[tokio::test]
    async fn remote_tag_state_reads_without_touching_generation() {
        let fixture = crate::test_support::git_fixture("tag-remote");
        let repo = fixture.repo("demo");
        fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "content\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "initial"]);
        git(&repo, &["tag", "light"]);
        git(&repo, &["tag", "-a", "annotated", "-m", "release"]);
        let path = repo.to_string_lossy().to_string();
        let backend = std::sync::Arc::new(fixture.backend());
        let opened = open_repository(&backend, &path, 1).await.unwrap();

        let missing = tag_remote_state(&backend, &path, "origin").await.unwrap_err();
        assert_eq!(missing.code, "tag_remote_failed");
        let invalid = tag_remote_state(&backend, &path, "--upload-pack=x").await.unwrap_err();
        assert_eq!(invalid.code, "remote_invalid");

        let key = action_key("tag-remote", &repo_key(&repo_root(&path).unwrap()));
        let held = backend.actions.enter(key).unwrap();
        let busy = tag_remote_state(&backend, &path, "origin").await.unwrap_err();
        assert_eq!(busy.code, "duplicate");
        drop(held);

        let bare = fixture.path().join("remote.git");
        git(fixture.path(), &["init", "--bare", bare.to_string_lossy().as_ref()]);
        git(&repo, &["remote", "add", "origin", bare.to_string_lossy().as_ref()]);
        assert!(tag_remote_state(&backend, &path, "origin").await.unwrap().is_empty());
        git(&repo, &["push", "origin", "--tags"]);

        let local = tag_state(&backend, &path, opened.generation, 2).await.unwrap();
        let remote = tag_remote_state(&backend, &path, "origin").await.unwrap();
        assert_eq!(remote.len(), 2);
        for tag in &local.tags {
            let found = remote.iter().find(|item| item.name == tag.name).unwrap();
            assert_eq!(found.oid, tag.target_oid, "{}", tag.name);
        }
        // generation 不变：沿用旧值的读取不会被判为过期。
        let after = tag_state(&backend, &path, local.generation, 3).await.unwrap();
        assert_eq!(after.generation, opened.generation);
        let activity = backend.scheduler.activity().list(&repo_key(&repo));
        assert!(
            activity
                .iter()
                .any(|entry| entry.args.iter().any(|arg| arg == "ls-remote")),
            "tag_remote_state should record ls-remote in activity log: {activity:?}"
        );
        backend.watches.stop();
    }

    #[tokio::test]
    async fn tag_create_push_and_delete_use_real_git() {
        let fixture = crate::test_support::git_fixture("tag-lifecycle");
        let repo = fixture.repo("demo");
        fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "content\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "initial"]);
        let backend = std::sync::Arc::new(fixture.backend());
        let opened = open_repository(&backend, &repo.to_string_lossy(), 1).await.unwrap();
        let created = create_tag(&backend, &repo.to_string_lossy(), "v1.0.0", "HEAD", "release", opened.generation, 2)
            .await
            .unwrap();
        assert_eq!(created.tags.len(), 1);
        assert_eq!(created.tags[0].name, "v1.0.0");
        assert_eq!(created.tags[0].target_oid.len(), 40);
        assert_eq!(created.tags[0].message, "release");

        let bare = fixture.path().join("remote.git");
        git(fixture.path(), &["init", "--bare", bare.to_string_lossy().as_ref()]);
        git(&repo, &["remote", "add", "origin", bare.to_string_lossy().as_ref()]);
        let pushed = push_tag(&backend, &repo.to_string_lossy(), "origin", "v1.0.0", created.generation, 3)
            .await
            .unwrap();
        assert_eq!(pushed.tags.len(), 1);
        git(&bare, &["show-ref", "--verify", "refs/tags/v1.0.0"]);

        assert!(delete_tag(&backend, &repo.to_string_lossy(), "v1.0.0", false, pushed.generation, 4)
            .await
            .is_err());
        let deleted = delete_tag(&backend, &repo.to_string_lossy(), "v1.0.0", true, pushed.generation, 5)
            .await
            .unwrap();
        assert!(deleted.tags.is_empty());

        // 同名分支存在时 refname:short 会变成 tags/<name>；存在性按完整引用名判断，重名与删除都不误判。
        git(&repo, &["branch", "shared"]);
        let shared = create_tag(&backend, &repo.to_string_lossy(), "shared", "HEAD", "", deleted.generation, 16)
            .await
            .unwrap();
        let duplicate = create_tag(&backend, &repo.to_string_lossy(), "shared", "HEAD", "", shared.generation, 17)
            .await
            .unwrap_err();
        assert_eq!(duplicate.code, "tag_duplicate");
        let missing = delete_tag(&backend, &repo.to_string_lossy(), "absent", true, shared.generation, 18)
            .await
            .unwrap_err();
        assert_eq!(missing.code, "tag_missing");
        let deleted = delete_tag(&backend, &repo.to_string_lossy(), "shared", true, shared.generation, 19)
            .await
            .unwrap();
        assert!(deleted.tags.is_empty());
        git(&repo, &["show-ref", "--verify", "refs/heads/shared"]);
        assert!(tag_state(&backend, &repo.to_string_lossy(), deleted.generation, 6)
            .await
            .unwrap()
            .tags
            .is_empty());
        backend.watches.stop();
    }

    #[tokio::test]
    async fn signed_tag_classifies_signing_failure_and_delete_remote_tag_respects_local_choice() {
        let fixture = crate::test_support::git_fixture("tag-r6-signed-remote-delete");
        let repo = fixture.repo("demo");
        fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("file.txt"), "content\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "initial"]);

        let origin = fixture.path().join("origin.git");
        let mirror = fixture.path().join("mirror.git");
        git(fixture.path(), &["init", "--bare", origin.to_string_lossy().as_ref()]);
        git(fixture.path(), &["init", "--bare", mirror.to_string_lossy().as_ref()]);
        git(&repo, &["remote", "add", "origin", origin.to_string_lossy().as_ref()]);
        git(&repo, &["remote", "add", "mirror", mirror.to_string_lossy().as_ref()]);

        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let opened = open_repository(&backend, &path, 1).await.unwrap();

        // Missing gpg.program on signed tag returns signing_failed and creates no tag.
        git(&repo, &["config", "gpg.program", "twiglane-nonexistent-gpg-bin"]);
        let sign_err = super::create_tag_with_options(
            &backend,
            &path,
            "v-signed",
            "HEAD",
            "signed release",
            true,
            opened.generation,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(sign_err.code, "signing_failed");
        let after_sign_fail =
            tag_state(&backend, &path, sign_err.generation.unwrap_or(opened.generation), 3)
                .await
                .unwrap();
        assert!(after_sign_fail.tags.is_empty());

        // Create and push tag to both remotes.
        let created = create_tag(&backend, &path, "v2.0.0", "HEAD", "release 2", after_sign_fail.generation, 4)
            .await
            .unwrap();
        let pushed1 = push_tag(&backend, &path, "origin", "v2.0.0", created.generation, 5)
            .await
            .unwrap();
        let pushed2 = push_tag(&backend, &path, "mirror", "v2.0.0", pushed1.generation, 6)
            .await
            .unwrap();

        // Unconfirmed delete_remote_tag is rejected.
        let unconfirmed = super::delete_remote_tag(
            &backend,
            &path,
            "mirror",
            "v2.0.0",
            false,
            false,
            pushed2.generation,
            7,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(unconfirmed.code, "confirm_required");

        // Delete on `mirror` with delete_local=false: removed from mirror, kept on origin & locally!
        let after_mirror = super::delete_remote_tag(
            &backend,
            &path,
            "mirror",
            "v2.0.0",
            false,
            true,
            pushed2.generation,
            8,
            None,
        )
        .await
        .unwrap();
        assert_eq!(after_mirror.tags.len(), 1);
        assert!(tag_remote_state(&backend, &path, "mirror").await.unwrap().is_empty());
        assert_eq!(tag_remote_state(&backend, &path, "origin").await.unwrap().len(), 1);

        // Delete on `origin` with delete_local=true: removed from both origin and local!
        let after_origin = super::delete_remote_tag(
            &backend,
            &path,
            "origin",
            "v2.0.0",
            true,
            true,
            after_mirror.generation,
            9,
            None,
        )
        .await
        .unwrap();
        assert!(after_origin.tags.is_empty());
        assert!(tag_remote_state(&backend, &path, "origin").await.unwrap().is_empty());
        backend.watches.stop();
    }
}
