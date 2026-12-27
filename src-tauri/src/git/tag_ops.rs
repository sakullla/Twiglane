//! R2/R3/R5：标签移动、受 lease 保护的强制推送、拉取远程标签与签名验证。
//!
//! - `tag_move`：写锁内 `rev-parse refs/tags/<name>` 比对 `expected_oid`（标签对象 oid，见
//!   `TagRecord::object_oid`），不一致返回 `tag_changed`；通过后 `git tag -f`，轻量保持轻量。
//! - `tag_push_force`：`--force-with-lease=refs/tags/<name>:<expected>`（无远程记录时期望不存在），
//!   复用 `push_tag_with_credential` 的认证重试链路。期望值取 `RemoteTag::object_oid`。
//! - `tag_fetch`：单个 / 批量（每批 ≤ 200 refspec，refspec 不带 `+`）或全部；冲突逐条报告。
//! - `tag_verify`：`git verify-tag --raw` 输出分类为 valid / invalid / unverifiable。

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::path::Path;

use crate::error::{AppError, SyncEffect};
use crate::git::advice::{classify_problem, problem_error, GitProblem};
use crate::git::command::ls_remote_tags_command;
use crate::git::credential::{auth_target_in, sync_auth_env, HttpCredential};
use crate::git::gate::action_key;
use crate::git::ops::{repo_key, require_git, run_git, run_remote_git, Backend};
use crate::git::runner::{ProcessOutput, RealRunner};
use crate::git::schedule::{internal_request_id, CommandSpec, JobKind, ScheduledOutput, WriteGuard};
use crate::git::sync::{
    finish_push, remote_write_repo_env, settle_credential, sync_readback, CredentialNoted,
};
use crate::git::tags::{
    load_tags, parse_remote_tags, repo_root, tag_exists, tag_failure, validate_remote,
    validate_tag_name, validate_target,
};
use crate::model::{
    TagFetchIssue, TagFetchResult, TagState, TagVerifyReport, TagVerifyResult, TagVerifyStatus,
};
use crate::redact::redact_error_text;

/// 单次 `tag_fetch` 的 refspec 批大小。
pub const FETCH_BATCH: usize = 200;
/// 单批 refspec 的字符预算：Windows 命令行总长约 32K，留出路径与选项的余量。
const FETCH_BATCH_CHARS: usize = 24_000;
/// 单次 `tag_verify` 最多验证的标签数。
pub const MAX_VERIFY: usize = 500;

impl CredentialNoted for TagFetchResult {
    fn set_credential_note(&mut self, note: String) {
        self.state.snapshot.credential_note = Some(note);
    }
}

/* ------------------------------------------------------------------ *
 * 移动 / 重打标签
 * ------------------------------------------------------------------ */

/// 移动 / 重打标签到 `target`；`message` 为空时保持轻量（原为轻量时），`sign` 时以 `-s` 重打。
///
/// 附注标签未给新说明时沿用原说明（签名块除外），不会悄悄降级为轻量标签。
#[allow(clippy::too_many_arguments)]
pub async fn tag_move(
    backend: &Backend,
    path: &str,
    name: &str,
    expected_oid: &str,
    target: &str,
    message: Option<&str>,
    sign: bool,
    generation: u64,
    request_id: u64,
) -> Result<TagState, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _action = backend.actions.enter(action_key("tag", &key))?;
    validate_tag_name(name)?;
    validate_target(target)?;
    let expected = normalize_oid(expected_oid).ok_or_else(|| {
        AppError::new("invalid_revision", "标签的原指向无效，未移动标签。请刷新标签列表后重试。")
    })?;
    let message = message.filter(|text| !text.trim().is_empty());
    let git = require_git(backend).await?;
    let mut guard = backend.scheduler.lock_write(&key, request_id, generation).await?;
    let result = move_in_guard(&mut guard, &git.path, &root, name, &expected, target, message, sign).await;
    let written = guard.finish();
    if let Err(mut error) = result {
        error.generation = Some(written);
        return Err(error);
    }
    settle_read!(backend, &root, written, |current| load_tags(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)
}

/// 在同一把写锁内完成比对、解析目标与重打，任一步不满足都不改动仓库。
#[allow(clippy::too_many_arguments)]
async fn move_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    name: &str,
    expected: &str,
    target: &str,
    message: Option<&str>,
    sign: bool,
) -> Result<(), AppError> {
    let mut run = async |args: Vec<OsString>, stdin: Option<Vec<u8>>, writes: bool| {
        guard
            .run(CommandSpec {
                program: git.to_path_buf(),
                args,
                stdin,
                truncate_stdout: false,
                output_limit: None,
                writes,
            })
            .await
    };
    {
        // 1. 写锁内比对：引用本身的值（附注标签为标签对象）必须仍是界面看到的那个。
        let current = run(
            git_args(root, true, ["rev-parse", "--verify", "--quiet", &format!("refs/tags/{name}")]),
            None,
            false,
        )
        .await?;
        let current_oid = String::from_utf8_lossy(&current.stdout).trim().to_ascii_lowercase();
        if current.exit_code != 0 || current_oid.is_empty() {
            return Err(AppError::new(
                "tag_changed",
                "这个标签已被删除或改名，未移动。请刷新标签列表后重试。",
            ));
        }
        if current_oid != expected {
            return Err(AppError::new(
                "tag_changed",
                "这个标签在别处已被修改，未移动。请刷新标签列表、核对新指向后再决定。",
            ));
        }
        // 2. 原标签类型与说明：附注标签未给新说明时沿用原说明。
        let kind = run(git_args(root, true, ["cat-file", "-t", &current_oid]), None, false).await?;
        let annotated = kind.exit_code == 0 && String::from_utf8_lossy(&kind.stdout).trim() == "tag";
        let original = if annotated && message.is_none() {
            let object = run(git_args(root, true, ["cat-file", "tag", &current_oid]), None, false).await?;
            if object.exit_code != 0 {
                return Err(tag_failure("tag_read_failed", &object, 0, "无法读取原标签说明，未移动标签。"));
            }
            Some(tag_object_message(&String::from_utf8_lossy(&object.stdout)))
        } else {
            None
        };
        let text = message.map(str::to_string).or(original);
        if sign && text.as_deref().is_none_or(|value| value.trim().is_empty()) {
            return Err(AppError::new(
                "tag_message_required",
                "签名标签需要说明，未移动标签。请填写标签说明后重试。",
            ));
        }
        // 3. 新目标必须是存在的提交；以完整 oid 重打，避免名称在两步之间被解析成别的对象。
        let resolved = run(
            git_args(root, true, ["rev-parse", "--verify", "--quiet", &format!("{target}^{{commit}}")]),
            None,
            false,
        )
        .await?;
        let commit = String::from_utf8_lossy(&resolved.stdout).trim().to_string();
        if resolved.exit_code != 0 || commit.is_empty() {
            return Err(AppError::new("tag_target", "目标提交不存在或不是有效提交，未移动标签。"));
        }
        // 4. 重打：轻量保持轻量，附注（含说明为空的附注）保持附注；说明经标准输入传入，`#` 开头的行不会被当成注释删除。
        let (args, stdin) = move_tag_args(root, name, &commit, text.as_deref(), annotated, sign);
        let moved = run(args, stdin, true).await?;
        if moved.exit_code != 0 {
            return Err(tag_failure("tag_move_failed", &moved, 0, "没有移动标签。"));
        }
        Ok(())
    }
}

/// `git tag -f [--cleanup=whitespace (-a|-s) -F -] -- <name> <commit>`。
///
/// 原为附注、要求签名或给了非空说明时重打为附注 / 签名标签（说明可为空）；否则为轻量标签。
fn move_tag_args(
    root: &Path,
    name: &str,
    commit: &str,
    message: Option<&str>,
    annotated: bool,
    sign: bool,
) -> (Vec<OsString>, Option<Vec<u8>>) {
    let mut args = git_args(root, false, ["tag", "-f"]);
    let has_text = message.is_some_and(|text| !text.trim().is_empty());
    let stdin = if sign || annotated || has_text {
        args.extend(["--cleanup=whitespace", if sign { "-s" } else { "-a" }, "-F", "-"].map(OsString::from));
        Some(message.unwrap_or_default().as_bytes().to_vec())
    } else {
        None
    };
    args.extend(["--", name, commit].map(OsString::from));
    (args, stdin)
}

/// 标签对象的说明：跳过头部到第一个空行，去掉末尾的签名块。
fn tag_object_message(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n");
    let body = normalized.split_once("\n\n").map(|(_, body)| body).unwrap_or("");
    let mut end = body.len();
    for marker in [
        "-----BEGIN PGP SIGNATURE-----",
        "-----BEGIN SSH SIGNATURE-----",
        "-----BEGIN SIGNED MESSAGE-----",
    ] {
        let found = if body.starts_with(marker) {
            Some(0)
        } else {
            body.find(&format!("\n{marker}")).map(|index| index + 1)
        };
        if let Some(index) = found {
            end = end.min(index);
        }
    }
    body[..end].trim_end().to_string()
}

/* ------------------------------------------------------------------ *
 * 受 lease 保护的强制推送
 * ------------------------------------------------------------------ */

/// 以 lease 保护强制推送标签；`expected_remote_oid` 为空表示要求远程不存在该标签。
#[allow(clippy::too_many_arguments)]
pub async fn tag_push_force(
    backend: &Backend,
    path: &str,
    remote: &str,
    name: &str,
    expected_remote_oid: Option<&str>,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<TagState, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let _guard = backend.actions.enter(action_key("sync", &repo_key(&root)))?;
    validate_tag_name(name)?;
    validate_remote(remote)?;
    let expected = match expected_remote_oid.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(normalize_oid(value).ok_or_else(|| {
            AppError::new("invalid_revision", "远程标签的期望值无效，没有推送。请刷新远程标签状态后重试。")
        })?),
        None => None,
    };
    let git = require_git(backend).await?;
    let (exists, current_generation) = tag_exists(backend, &root, name, generation, request_id).await?;
    if !exists {
        return Err(AppError::new("tag_missing", "这个标签已不存在，没有推送。").with_generation(current_generation));
    }
    let args = force_push_tag_args(&root, remote, name, expected.as_deref());
    require_tag_lease_only(&args, name, expected.as_deref())?;
    let result = async {
        let scheduled = remote_write_repo_env(
            backend,
            &root,
            current_generation,
            internal_request_id(),
            git.path.clone(),
            args,
            auth,
        )
        .await?;
        if scheduled.output.exit_code != 0 {
            let mut error = finish_push("tag_push_failed", &scheduled, "没有强制推送标签，远程保持原样。");
            if error.code == "lease_rejected" {
                error.message = match &expected {
                    Some(_) => "远程标签在上次读取后已被他人修改或删除，没有覆盖。请刷新远程标签状态、核对后再决定。",
                    None => "远程已有同名标签（上次读取时还没有），没有覆盖。请刷新远程标签状态、核对后再决定。",
                }
                .to_string();
            } else if output_text(&scheduled.output).to_ascii_lowercase().contains("remote rejected") {
                // 平台侧拒绝（例如受保护标签）：附上脱敏后的原文，不重试。
                let detail = redact_error_text(output_text(&scheduled.output).trim());
                return Err(AppError::new(
                    "push_rejected",
                    format!("远程拒绝了强制推送（可能是受保护标签），远程没有被覆盖。 {detail}"),
                )
                .with_generation(scheduled.generation));
            }
            return Err(error);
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

/// `git push --porcelain --no-follow-tags --recurse-submodules=no
///  --force-with-lease=refs/tags/<name>:<expected> -- <remote> refs/tags/<name>:refs/tags/<name>`。
fn force_push_tag_args(root: &Path, remote: &str, name: &str, expected: Option<&str>) -> Vec<OsString> {
    let reference = format!("refs/tags/{name}");
    git_args(
        root,
        false,
        [
            "push",
            "--porcelain",
            "--no-follow-tags",
            "--recurse-submodules=no",
            &format!("--force-with-lease={reference}:{}", expected.unwrap_or("")),
            "--",
            remote,
            &format!("{reference}:{reference}"),
        ],
    )
}

/// 强推命令自检：只允许一个带期望值（或期望不存在）的 lease，没有 `--force`、`-f` 或 `+` refspec。
fn require_tag_lease_only(args: &[OsString], name: &str, expected: Option<&str>) -> Result<(), AppError> {
    let lease = format!("--force-with-lease=refs/tags/{name}:{}", expected.unwrap_or(""));
    let mut leases = 0usize;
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

/* ------------------------------------------------------------------ *
 * 拉取远程标签
 * ------------------------------------------------------------------ */

/// 从远程拉取标签：`names` 为 `None` 表示全部（`refs/tags/*:refs/tags/*`，不更新远程跟踪分支）。不覆盖本地同名不同指向的标签。
///
/// 先读本地与远程（`ls-remote --tags`）两侧引用：远程没有的名称报告 `missing`，本地已有且指向不同的
/// 报告 `conflict` 并且不拉取；其余按批（≤ 200 refspec，不带 `+`）拉取。全部模式没有冲突时直接
/// `fetch --no-tags -- <remote> refs/tags/*:refs/tags/*`，有冲突时同样改用无冲突名称的显式 refspec。拉取后重新读取本地引用确认
/// 结果：`fetched` 为现在与远程一致的名称（单个 / 批量时包含原本就一致的，全部时只含新拉取或更新的）。
#[allow(clippy::too_many_arguments)]
pub async fn tag_fetch(
    backend: &Backend,
    path: &str,
    remote: &str,
    names: Option<&[String]>,
    generation: u64,
    request_id: u64,
    credential: Option<&HttpCredential>,
) -> Result<TagFetchResult, AppError> {
    let auth = sync_auth_env(credential)?;
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let _guard = backend.actions.enter(action_key("sync", &key))?;
    validate_remote(remote)
        .map_err(|_| AppError::new("remote_invalid", "远程名称无效，没有拉取标签。"))?;
    let requested = match names {
        Some(list) => {
            let mut seen = HashSet::new();
            let mut unique = Vec::with_capacity(list.len());
            for name in list {
                validate_tag_name(name)
                    .map_err(|_| AppError::new("tag_invalid", format!("标签名称无效：{name}，没有拉取。")))?;
                if seen.insert(name.as_str()) {
                    unique.push(name.clone());
                }
            }
            Some(unique)
        }
        None => None,
    };
    let git = require_git(backend).await?;
    let result = async {
        let (before, local_generation) = local_tag_refs(backend, &root, &git.path, generation, request_id).await?;
        let (remote_tags, remote_generation) =
            remote_tag_refs(backend, &root, &git.path, remote, local_generation, auth.clone()).await?;
        let plan = plan_fetch(requested.as_deref(), &before, &remote_tags);
        let mut current = remote_generation;
        let mut wrote = false;
        let mut failure: Option<ScheduledOutput> = None;
        // 全部且没有冲突时一次显式 `refs/tags/*:refs/tags/*`（不带 `+`、`--no-tags`），只写标签，
        // 不像 `--tags` 那样顺带更新远程跟踪分支；有冲突时 Git 会因「would clobber existing tag」整体失败
        // （新版本连同其他新标签一起不写入），所以改为只拉取无冲突名称的显式 refspec。
        let batches: Vec<Vec<OsString>> = match &requested {
            _ if plan.to_fetch.is_empty() => Vec::new(),
            None if plan.issues.is_empty() => vec![git_args(
                &root,
                false,
                [
                    "fetch",
                    "--no-tags",
                    "--no-prune",
                    "--no-prune-tags",
                    "--recurse-submodules=no",
                    "--",
                    remote,
                    "refs/tags/*:refs/tags/*",
                ],
            )],
            _ => fetch_batches(&plan.to_fetch)
                .into_iter()
                .map(|batch| {
                    let mut args = git_args(
                        &root,
                        false,
                        ["fetch", "--no-tags", "--no-prune", "--no-prune-tags", "--recurse-submodules=no", "--", remote],
                    );
                    args.extend(batch.iter().map(|name| OsString::from(format!("refs/tags/{name}:refs/tags/{name}"))));
                    args
                })
                .collect(),
        };
        for args in batches {
            let scheduled = loop {
                match remote_write_repo_env(
                    backend,
                    &root,
                    current,
                    internal_request_id(),
                    git.path.clone(),
                    args.clone(),
                    auth.clone(),
                )
                .await
                {
                    Ok(done) => break done,
                    // 多批拉取时前一批写入 refs/tags 可能触发监视器推进 generation；
                    // 只要仍在本轮 sync 锁内且已写过前批，就跟进最新代次继续拉取剩余批次。
                    Err(error) if wrote && error.code == "stale" => {
                        let next_gen = error
                            .generation
                            .unwrap_or_else(|| backend.scheduler.current_generation(&key));
                        if next_gen == current {
                            return Err(error.after_sync_effect(SyncEffect::Fetched));
                        }
                        current = next_gen;
                    }
                    Err(error) => {
                        return Err(if wrote {
                            error.after_sync_effect(SyncEffect::Fetched)
                        } else {
                            error
                        });
                    }
                }
            };
            current = scheduled.generation;
            if scheduled.output.exit_code != 0 {
                // 认证、网络、权限这类整体失败直接返回（HTTP(S) 认证失败带登录目标）；单项拒绝留到核对时报告。
                if let Some(problem) = classify_problem(&output_text(&scheduled.output)) {
                    if !matches!(problem, GitProblem::PushRejected | GitProblem::LeaseRejected) {
                        let error = remote_failure("tag_fetch_failed", &scheduled, "没有拉取远程标签。");
                        return Err(if wrote { error.after_sync_effect(SyncEffect::Fetched) } else { error });
                    }
                }
                failure.get_or_insert(scheduled);
            }
            wrote = true;
        }
        let after = if wrote {
            let (after, checked) = settle_read!(backend, &root, current, |generation| local_tag_refs(
                backend,
                &root,
                &git.path,
                generation,
                internal_request_id()
            )
            .await)
            .map_err(sync_readback)?;
            current = checked;
            after
        } else {
            before.clone()
        };
        let outcome = settle_fetch(plan, &before, &after, failure.as_ref().map(|scheduled| &scheduled.output));
        if let (Some(scheduled), true) = (&failure, outcome.fetched.is_empty() && outcome.all_failed) {
            return Err(remote_failure("tag_fetch_failed", scheduled, "没有拉取远程标签。"));
        }
        let state = settle_read!(backend, &root, current, |generation| load_tags(
            backend,
            &root,
            generation,
            internal_request_id()
        )
        .await)
        .map_err(sync_readback)?;
        Ok(TagFetchResult {
            generation: state.generation,
            remote: remote.to_string(),
            all: requested.is_none(),
            fetched: outcome.fetched,
            issues: outcome.issues,
            state,
        })
    }
    .await;
    settle_credential(backend, &root, credential, result).await
}

/// 拉取前的计划：要拉取的名称、已一致的名称与预先确定的问题。
#[derive(Debug, Default)]
struct FetchPlan {
    /// 按远程顺序（全部）或请求顺序（单个 / 批量）。
    to_fetch: Vec<String>,
    up_to_date: Vec<String>,
    issues: Vec<TagFetchIssue>,
}

#[derive(Debug)]
struct FetchOutcome {
    fetched: Vec<String>,
    issues: Vec<TagFetchIssue>,
    /// 计划拉取的名称全部没有落到本地。
    all_failed: bool,
}

fn plan_fetch(
    requested: Option<&[String]>,
    local: &BTreeMap<String, String>,
    remote: &BTreeMap<String, String>,
) -> FetchPlan {
    let mut plan = FetchPlan::default();
    let classify = |name: &str, remote_oid: &str, plan: &mut FetchPlan| match local.get(name) {
        Some(local_oid) if local_oid == remote_oid => plan.up_to_date.push(name.to_string()),
        Some(local_oid) => plan.issues.push(conflict_issue(name, local_oid, remote_oid)),
        None => plan.to_fetch.push(name.to_string()),
    };
    match requested {
        Some(names) => {
            for name in names {
                match remote.get(name) {
                    Some(remote_oid) => classify(name, remote_oid, &mut plan),
                    None => plan.issues.push(TagFetchIssue {
                        name: name.clone(),
                        reason: "missing".to_string(),
                        local_oid: local.get(name).cloned(),
                        remote_oid: None,
                        message: "远程没有这个标签，未拉取。".to_string(),
                    }),
                }
            }
        }
        None => {
            for (name, remote_oid) in remote {
                classify(name, remote_oid, &mut plan);
            }
            // 全部模式只报告变化：已一致的标签不列入结果。
            plan.up_to_date.clear();
        }
    }
    plan
}

fn settle_fetch(
    plan: FetchPlan,
    before: &BTreeMap<String, String>,
    after: &BTreeMap<String, String>,
    failure: Option<&ProcessOutput>,
) -> FetchOutcome {
    let FetchPlan { to_fetch, up_to_date, mut issues } = plan;
    let mut fetched = up_to_date;
    let detail = failure
        .map(|output| redact_error_text(String::from_utf8_lossy(&output.stderr).trim()))
        .unwrap_or_default();
    let mut failed = 0usize;
    for name in &to_fetch {
        match (before.get(name), after.get(name)) {
            (_, Some(now)) if before.get(name) != Some(now) => fetched.push(name.clone()),
            (Some(old), Some(_)) => {
                // 拉取期间本地已有且没有变：远程的新指向没有覆盖它。
                issues.push(TagFetchIssue {
                    name: name.clone(),
                    reason: "conflict".to_string(),
                    local_oid: Some(old.clone()),
                    remote_oid: None,
                    message: "本地已有同名标签且指向不同，没有覆盖。".to_string(),
                });
                failed += 1;
            }
            _ => {
                let message = if detail.is_empty() {
                    "没有拉取到这个标签。".to_string()
                } else {
                    format!("没有拉取到这个标签。{detail}")
                };
                issues.push(TagFetchIssue {
                    name: name.clone(),
                    reason: "failed".to_string(),
                    local_oid: None,
                    remote_oid: None,
                    message,
                });
                failed += 1;
            }
        }
    }
    FetchOutcome {
        all_failed: !to_fetch.is_empty() && failed == to_fetch.len(),
        fetched,
        issues,
    }
}

fn conflict_issue(name: &str, local_oid: &str, remote_oid: &str) -> TagFetchIssue {
    TagFetchIssue {
        name: name.to_string(),
        reason: "conflict".to_string(),
        local_oid: Some(local_oid.to_string()),
        remote_oid: Some(remote_oid.to_string()),
        message: "本地已有同名标签且指向不同，没有覆盖。需要时请先删除或移动本地标签。".to_string(),
    }
}

/// 按数量（≤ `FETCH_BATCH`）与命令行字符预算分批。
fn fetch_batches(names: &[String]) -> Vec<&[String]> {
    let mut batches = Vec::new();
    let mut start = 0;
    let mut chars = 0usize;
    for (index, name) in names.iter().enumerate() {
        // `refs/tags/<n>:refs/tags/<n>` 加分隔空格。
        let cost = name.len() * 2 + 22;
        if index > start && (index - start >= FETCH_BATCH || chars + cost > FETCH_BATCH_CHARS) {
            batches.push(&names[start..index]);
            start = index;
            chars = 0;
        }
        chars += cost;
    }
    if start < names.len() {
        batches.push(&names[start..]);
    }
    batches
}

/// 本地标签引用：名称 → 引用本身的值（附注标签为标签对象）。
async fn local_tag_refs(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
) -> Result<(BTreeMap<String, String>, u64), AppError> {
    let args = git_args(root, true, ["for-each-ref", "--format=%(objectname)%00%(refname)", "refs/tags"]);
    let listed = run_git(backend, &repo_key(root), JobKind::Read, request_id, git.to_path_buf(), args, Some(generation)).await?;
    if listed.output.exit_code != 0 {
        return Err(tag_failure("tag_read_failed", &listed.output, listed.generation, "无法读取本地标签，没有拉取。"));
    }
    Ok((parse_local_refs(&listed.output.stdout), listed.generation))
}

fn parse_local_refs(bytes: &[u8]) -> BTreeMap<String, String> {
    String::from_utf8_lossy(bytes)
        .lines()
        .filter_map(|line| {
            let (oid, reference) = line.split_once('\0')?;
            let name = reference.trim_end_matches('\r').strip_prefix("refs/tags/")?;
            Some((name.to_string(), oid.trim().to_ascii_lowercase()))
        })
        .collect()
}

/// 远程标签引用：名称 → 引用本身的值。走可取消的远程读取，带一次性认证环境。
async fn remote_tag_refs(
    backend: &Backend,
    root: &Path,
    git: &Path,
    remote: &str,
    generation: u64,
    auth: Vec<(OsString, OsString)>,
) -> Result<(BTreeMap<String, String>, u64), AppError> {
    let (program, args) = ls_remote_tags_command(git, root, remote);
    let listed = run_remote_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        internal_request_id(),
        program,
        args,
        Some(generation),
        auth,
    )
    .await
    .map_err(crate::git::advice::remote_timeout)?;
    if listed.output.exit_code != 0 {
        return Err(remote_failure("tag_remote_failed", &listed, "无法读取远程标签，没有拉取。"));
    }
    let tags = parse_remote_tags(&listed.output.stdout)
        .into_iter()
        .map(|tag| {
            let object = tag.object_oid.unwrap_or(tag.oid);
            (tag.name, object)
        })
        .collect();
    Ok((tags, listed.generation))
}

/* ------------------------------------------------------------------ *
 * 签名验证
 * ------------------------------------------------------------------ */

/// 验证标签签名（只读）。
///
/// 轻量标签与没有签名块的附注标签直接返回 `unsigned`，不启动验证进程；本地没有的名称返回
/// `unverifiable` + `tag_missing`。验证针对读取时的标签对象 oid，避免名称在两步之间被改指。
pub async fn tag_verify(
    backend: &Backend,
    path: &str,
    names: &[String],
    generation: u64,
    request_id: u64,
) -> Result<TagVerifyReport, AppError> {
    let root = repo_root(path)?;
    let key = repo_key(&root);
    let mut unique: Vec<&str> = Vec::with_capacity(names.len());
    let mut seen = HashSet::new();
    for name in names {
        validate_tag_name(name)
            .map_err(|_| AppError::new("tag_invalid", format!("标签名称无效：{name}，没有验证。")))?;
        if seen.insert(name.as_str()) {
            unique.push(name);
        }
    }
    if unique.len() > MAX_VERIFY {
        return Err(AppError::new(
            "too_many",
            format!("一次最多验证 {MAX_VERIFY} 个标签，请减少所选标签后重试。"),
        ));
    }
    let git = require_git(backend).await?;
    if unique.is_empty() {
        return Ok(TagVerifyReport { generation: backend.scheduler.current_generation(&key).max(generation), results: Vec::new() });
    }
    let format = ["%(refname)", "%(objectname)", "%(objecttype)", "%(contents:signature)"].join("\u{1f}") + "%00";
    let mut args = git_args(&root, true, ["for-each-ref", &format!("--format={format}")]);
    args.extend(unique.iter().map(|name| OsString::from(format!("refs/tags/{name}"))));
    let listed = run_git(backend, &key, JobKind::Read, request_id, git.path.clone(), args, Some(generation)).await?;
    if listed.output.exit_code != 0 {
        return Err(tag_failure("tag_read_failed", &listed.output, listed.generation, "无法读取标签，没有验证。"));
    }
    let objects = parse_verify_refs(&listed.output.stdout);
    let mut current = listed.generation;
    let mut results = Vec::with_capacity(unique.len());
    for name in unique {
        let Some(object) = objects.get(name) else {
            results.push(TagVerifyResult {
                name: name.to_string(),
                tag_oid: String::new(),
                status: TagVerifyStatus::Unverifiable,
                reason: Some("tag_missing".to_string()),
                signer: None,
                key: None,
                format: None,
                note: "本地没有这个标签，无法验证。请刷新标签列表。".to_string(),
            });
            continue;
        };
        if object.kind != "tag" || object.format.is_none() {
            results.push(TagVerifyResult {
                name: name.to_string(),
                tag_oid: object.oid.clone(),
                status: TagVerifyStatus::Unsigned,
                reason: None,
                signer: None,
                key: None,
                format: None,
                note: if object.kind == "tag" {
                    "附注标签没有签名。".to_string()
                } else {
                    "轻量标签没有签名。".to_string()
                },
            });
            continue;
        }
        let args = git_args(&root, true, ["verify-tag", "--raw", &object.oid]);
        let verified = run_git(backend, &key, JobKind::Read, internal_request_id(), git.path.clone(), args, Some(current)).await?;
        current = verified.generation;
        let text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&verified.output.stderr),
            String::from_utf8_lossy(&verified.output.stdout)
        );
        let outcome = classify_verify_output(&text, verified.output.exit_code == 0, object.format);
        results.push(TagVerifyResult {
            name: name.to_string(),
            tag_oid: object.oid.clone(),
            status: outcome.status,
            reason: outcome.reason.map(str::to_string),
            signer: outcome.signer,
            key: outcome.key,
            format: Some(outcome.format.unwrap_or("gpg").to_string()),
            note: outcome.note,
        });
    }
    Ok(TagVerifyReport { generation: current, results })
}

struct VerifyRef {
    oid: String,
    kind: String,
    /// 签名块格式；没有签名块时为 `None`。
    format: Option<&'static str>,
}

fn parse_verify_refs(bytes: &[u8]) -> BTreeMap<String, VerifyRef> {
    let text = String::from_utf8_lossy(bytes);
    let mut refs = BTreeMap::new();
    for record in text.split('\0') {
        let record = record.trim_start_matches(['\n', '\r']);
        let mut fields = record.splitn(4, '\u{1f}');
        let (Some(reference), Some(oid), Some(kind)) = (fields.next(), fields.next(), fields.next()) else {
            continue;
        };
        let Some(name) = reference.strip_prefix("refs/tags/") else {
            continue;
        };
        let signature = fields.next().unwrap_or("");
        refs.insert(
            name.to_string(),
            VerifyRef {
                oid: oid.trim().to_ascii_lowercase(),
                kind: kind.trim().to_string(),
                format: signature_format(signature),
            },
        );
    }
    refs
}

fn signature_format(signature: &str) -> Option<&'static str> {
    if signature.contains("-----BEGIN SSH SIGNATURE-----") {
        Some("ssh")
    } else if signature.contains("-----BEGIN SIGNED MESSAGE-----") {
        Some("x509")
    } else if signature.contains("-----BEGIN PGP SIGNATURE-----") || !signature.trim().is_empty() {
        Some("gpg")
    } else {
        None
    }
}

/// `verify-tag --raw` 输出的分类结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VerifyOutcome {
    pub status: TagVerifyStatus,
    pub reason: Option<&'static str>,
    pub signer: Option<String>,
    pub key: Option<String>,
    pub format: Option<&'static str>,
    pub note: String,
}

impl VerifyOutcome {
    fn new(status: TagVerifyStatus, reason: Option<&'static str>, format: Option<&'static str>, note: impl Into<String>) -> Self {
        Self { status, reason, signer: None, key: None, format, note: note.into() }
    }

    fn signed_by(mut self, signer: Option<String>, key: Option<String>) -> Self {
        self.signer = signer.filter(|value| !value.is_empty());
        self.key = key.filter(|value| !value.is_empty());
        self
    }
}

/// 将 `git verify-tag --raw` 的输出（stderr 为主）分类。
///
/// GnuPG / gpgsm：`[GNUPG:]` 状态行；SSH：`ssh-keygen -Y` 的输出与 Git 的配置提示。
/// `success` 为进程退出码是否为 0；`format` 为签名块格式（未知时按输出推断）。
pub(crate) fn classify_verify_output(text: &str, success: bool, format: Option<&'static str>) -> VerifyOutcome {
    let lower = text.to_ascii_lowercase();
    let has_status = text.lines().any(|line| line.trim_start().starts_with("[GNUPG:]"));
    let format = format.or(if has_status {
        Some("gpg")
    } else if lower.contains("ssh") || lower.contains("signature for") {
        Some("ssh")
    } else {
        None
    });
    if format == Some("ssh") && !has_status {
        return classify_ssh(text, &lower, success);
    }
    if has_status {
        return classify_gnupg(text, success, format);
    }
    if tool_missing(&lower) {
        return VerifyOutcome::new(
            TagVerifyStatus::Unverifiable,
            Some("tool_missing"),
            format,
            "找不到签名验证工具（gpg），无法验证。请安装 GnuPG 或检查 gpg.program 配置。",
        );
    }
    if lower.contains("no signature found") {
        return VerifyOutcome::new(TagVerifyStatus::Unsigned, None, format, "标签没有签名。");
    }
    if success {
        return VerifyOutcome::new(TagVerifyStatus::Valid, None, format, "签名有效。");
    }
    VerifyOutcome::new(TagVerifyStatus::Invalid, Some("verify_error"), format, failure_note("签名验证失败。", text))
}

fn classify_gnupg(text: &str, success: bool, format: Option<&'static str>) -> VerifyOutcome {
    let mut good: Option<(String, String)> = None;
    let mut valid_fpr: Option<String> = None;
    let mut bad: Option<(String, String)> = None;
    let mut expired_key: Option<(String, String)> = None;
    let mut revoked_key: Option<(String, String)> = None;
    let mut expired_sig: Option<(String, String)> = None;
    let mut err_rc: Option<(String, String)> = None;
    let mut no_pubkey: Option<String> = None;
    for line in text.lines() {
        let Some(rest) = line.trim_start().strip_prefix("[GNUPG:]") else {
            continue;
        };
        let rest = rest.trim();
        let (keyword, args) = rest.split_once(' ').unwrap_or((rest, ""));
        let key_uid = || {
            let (key, uid) = args.split_once(' ').unwrap_or((args, ""));
            (key.trim().to_string(), uid.trim().to_string())
        };
        match keyword {
            "GOODSIG" => good = Some(key_uid()),
            "VALIDSIG" => valid_fpr = args.split_whitespace().next().map(str::to_string),
            "BADSIG" => bad = Some(key_uid()),
            "EXPKEYSIG" => expired_key = Some(key_uid()),
            "REVKEYSIG" => revoked_key = Some(key_uid()),
            "EXPSIG" => expired_sig = Some(key_uid()),
            "ERRSIG" => {
                let fields: Vec<&str> = args.split_whitespace().collect();
                let key = fields.first().copied().unwrap_or("").to_string();
                let rc = fields.get(5).copied().unwrap_or("").to_string();
                err_rc = Some((key, rc));
            }
            "NO_PUBKEY" => no_pubkey = Some(args.split_whitespace().next().unwrap_or("").to_string()),
            _ => {}
        }
    }
    let key_of = |key: String| valid_fpr.clone().or(Some(key));
    if let Some((key, uid)) = bad {
        return VerifyOutcome::new(TagVerifyStatus::Invalid, Some("bad_signature"), format, "签名无效：标签内容与签名不符，可能已被篡改。")
            .signed_by(Some(uid), Some(key));
    }
    if let Some((key, uid)) = revoked_key {
        return VerifyOutcome::new(TagVerifyStatus::Invalid, Some("revoked_key"), format, "签名密钥已被吊销，签名不可信。")
            .signed_by(Some(uid), key_of(key));
    }
    if let Some((key, uid)) = expired_key {
        return VerifyOutcome::new(TagVerifyStatus::Invalid, Some("expired_key"), format, "签名密钥已过期。")
            .signed_by(Some(uid), key_of(key));
    }
    if let Some((key, uid)) = expired_sig {
        return VerifyOutcome::new(TagVerifyStatus::Invalid, Some("expired_signature"), format, "签名已过期。")
            .signed_by(Some(uid), key_of(key));
    }
    if no_pubkey.is_some() || err_rc.as_ref().is_some_and(|(_, rc)| rc == "9") {
        let key = no_pubkey.or_else(|| err_rc.map(|(key, _)| key));
        return VerifyOutcome::new(
            TagVerifyStatus::Unverifiable,
            Some("missing_key"),
            format,
            "本机没有签名者的公钥，无法验证。导入对应公钥后可重新验证。",
        )
        .signed_by(None, key);
    }
    if let Some((key, _)) = err_rc {
        return VerifyOutcome::new(TagVerifyStatus::Invalid, Some("verify_error"), format, failure_note("签名无法校验。", text))
            .signed_by(None, Some(key));
    }
    if let Some((key, uid)) = good {
        let key = key_of(key);
        return if success {
            let note = format!("签名有效：{uid}");
            VerifyOutcome::new(TagVerifyStatus::Valid, None, format, note).signed_by(Some(uid), key)
        } else {
            // 签名本身正确，但密钥信任等级低于 gpg.minTrustLevel。
            VerifyOutcome::new(
                TagVerifyStatus::Unverifiable,
                Some("untrusted_key"),
                format,
                "签名正确，但签名密钥的信任等级不足（gpg.minTrustLevel）。",
            )
            .signed_by(Some(uid), key)
        };
    }
    if let Some(fpr) = valid_fpr.filter(|_| success) {
        return VerifyOutcome::new(TagVerifyStatus::Valid, None, format, "签名有效。").signed_by(None, Some(fpr));
    }
    if tool_missing(&text.to_ascii_lowercase()) {
        return VerifyOutcome::new(TagVerifyStatus::Unverifiable, Some("tool_missing"), format, "找不到签名验证工具，无法验证。");
    }
    VerifyOutcome::new(TagVerifyStatus::Invalid, Some("verify_error"), format, failure_note("签名验证失败。", text))
}

fn classify_ssh(text: &str, lower: &str, success: bool) -> VerifyOutcome {
    let format = Some("ssh");
    if lower.contains("allowedsignersfile needs to be configured") {
        return VerifyOutcome::new(
            TagVerifyStatus::Unverifiable,
            Some("no_allowed_signers"),
            format,
            "尚未配置 gpg.ssh.allowedSignersFile，无法验证 SSH 签名。",
        );
    }
    if tool_missing(lower) {
        return VerifyOutcome::new(
            TagVerifyStatus::Unverifiable,
            Some("tool_missing"),
            format,
            "找不到 ssh-keygen（需要 OpenSSH 8.2p1 及以上），无法验证 SSH 签名。",
        );
    }
    let key = ssh_key(text);
    let good = lower.contains("good \"git\" signature");
    if !good
        && (lower.contains("signature verification failed") || lower.contains("could not verify signature"))
    {
        // 密码学校验已失败（篡改或密钥不匹配）：即使签名者也不在 allowedSignersFile 中，仍是无效而不是无法确认。
        return VerifyOutcome::new(
            TagVerifyStatus::Invalid,
            Some("bad_signature"),
            format,
            failure_note("SSH 签名无效（内容被改动或密钥不匹配）。", text),
        )
        .signed_by(None, key);
    }
    if lower.contains("no principal matched") {
        return VerifyOutcome::new(
            TagVerifyStatus::Unverifiable,
            Some("missing_key"),
            format,
            "签名者不在 gpg.ssh.allowedSignersFile 中，无法确认签名者身份。",
        )
        .signed_by(None, key);
    }
    if let Some(principal) = ssh_principal(text) {
        if success {
            let note = format!("签名有效：{principal}");
            return VerifyOutcome::new(TagVerifyStatus::Valid, None, format, note).signed_by(Some(principal), key);
        }
    }
    if lower.contains("good \"git\" signature with") {
        // 只做了不校验身份的检查（check-novalidate）。
        return VerifyOutcome::new(
            TagVerifyStatus::Unverifiable,
            Some("missing_key"),
            format,
            "签名格式正确，但无法确认签名者身份。",
        )
        .signed_by(None, key);
    }
    if lower.contains("no signature found") {
        return VerifyOutcome::new(TagVerifyStatus::Unsigned, None, format, "标签没有签名。");
    }
    VerifyOutcome::new(TagVerifyStatus::Invalid, Some("bad_signature"), format, failure_note("SSH 签名无效。", text))
        .signed_by(None, key)
}

/// `Good "git" signature for <principal> with <ALG> key <fingerprint>` 中的 principal。
fn ssh_principal(text: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let rest = line.split_once("Good \"git\" signature for ")?.1;
        let principal = rest.split(" with ").next().unwrap_or(rest).trim();
        (!principal.is_empty()).then(|| principal.to_string())
    })
}

/// SSH 输出里的密钥指纹（`SHA256:...`）。
fn ssh_key(text: &str) -> Option<String> {
    text.split_whitespace()
        .find(|word| word.starts_with("SHA256:") || word.starts_with("MD5:"))
        .map(|word| word.trim_end_matches(['.', ',']).to_string())
}

fn tool_missing(lower: &str) -> bool {
    [
        "cannot run",
        "cannot spawn",
        "could not run",
        "failed to start",
        "is not recognized as an internal or external command",
        "is needed for ssh signature verification",
        "command not found",
    ]
    .iter()
    .any(|phrase| lower.contains(phrase))
}

fn failure_note(base: &str, text: &str) -> String {
    let detail: String = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("[GNUPG:]"))
        .take(3)
        .collect::<Vec<_>>()
        .join(" ");
    let detail = redact_error_text(&detail);
    if detail.is_empty() {
        base.to_string()
    } else {
        format!("{base} {detail}")
    }
}

/* ------------------------------------------------------------------ *
 * 共用
 * ------------------------------------------------------------------ */

/// 与 `command.rs` 的仓库前缀一致：`-c core.quotePath=false --literal-pathspecs -C <root> [--no-optional-locks]`。
fn git_args<'a>(root: &Path, optional_locks: bool, rest: impl IntoIterator<Item = &'a str>) -> Vec<OsString> {
    let mut args = vec![
        OsString::from("-c"),
        OsString::from("core.quotePath=false"),
        OsString::from("--literal-pathspecs"),
        OsString::from("-C"),
        root.as_os_str().to_os_string(),
    ];
    if optional_locks {
        args.push(OsString::from("--no-optional-locks"));
    }
    args.extend(rest.into_iter().map(OsString::from));
    args
}

/// 完整十六进制对象标识（SHA-1 40 位或 SHA-256 64 位），统一为小写。
fn normalize_oid(value: &str) -> Option<String> {
    let value = value.trim();
    ((value.len() == 40 || value.len() == 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| value.to_ascii_lowercase())
}

fn output_text(output: &ProcessOutput) -> String {
    format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    )
}

/// 远程命令失败：按常见问题分类（认证失败带 HTTP(S) 登录目标），其余保留脱敏原文。
fn remote_failure(code: &str, scheduled: &ScheduledOutput, fallback: &str) -> AppError {
    let text = output_text(&scheduled.output);
    let error = match classify_problem(&text) {
        Some(GitProblem::Auth) => problem_error(GitProblem::Auth, &text).with_auth_target(auth_target_in(&text)),
        Some(problem) if !matches!(problem, GitProblem::PushRejected | GitProblem::LeaseRejected) => {
            problem_error(problem, &text)
        }
        _ => crate::git::ops::git_failure(code, &scheduled.output, fallback),
    };
    error.with_generation(scheduled.generation)
}


#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::process::Command;

    use super::{
        classify_verify_output, force_push_tag_args, normalize_oid, require_tag_lease_only, tag_fetch,
        tag_move, tag_object_message, tag_push_force, tag_verify, MAX_VERIFY,
    };
    use crate::git::ops::open_repository;
    use crate::git::tags::{tag_remote_state, tag_state};
    use crate::model::{TagRecord, TagState, TagVerifyStatus};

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
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com")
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

    fn find(state: &TagState, name: &str) -> TagRecord {
        state.tags.iter().find(|tag| tag.name == name).unwrap_or_else(|| panic!("{name}")).clone()
    }

    fn init_repo(repo: &Path) -> (String, String) {
        git(repo, &["init", "-b", "main"]);
        git(repo, &["commit", "--allow-empty", "-m", "first"]);
        let first = git_out(repo, &["rev-parse", "HEAD"], None);
        git(repo, &["commit", "--allow-empty", "-m", "second"]);
        let second = git_out(repo, &["rev-parse", "HEAD"], None);
        (first, second)
    }

    /// 标签创建、签名、移动、强推、获取与删除，外部变化时不覆盖。
    #[test]
    fn tag_changes_require_the_expected_object() {
        crate::test_support::steps![
            async tag_move_keeps_kind_edits_message_and_rejects_external_changes,
            force_push_args_carry_exactly_one_tag_lease,
            async tag_push_force_overwrites_only_with_a_matching_lease,
            async tag_fetch_reports_missing_and_conflicts_without_overwriting,
            async crate::git::tags::tests::tag_create_push_and_delete_use_real_git,
            async crate::git::tags::tests::signed_tag_classifies_signing_failure_and_delete_remote_tag_respects_local_choice,
            tag_object_message_drops_header_and_signature,
            async tag_verify_reports_unsigned_missing_and_unverifiable,
            classify_gnupg_status_samples,
            classify_ssh_and_tool_samples,
            async crate::git::tags::tests::remote_tag_state_reads_without_touching_generation,
            async crate::git::tags::tests::tag_range_counts_pages_and_checks_the_current_branch,
        ];
    }

    async fn tag_move_keeps_kind_edits_message_and_rejects_external_changes() {
        let fixture = crate::test_support::git_fixture("tag-move");
        let repo = fixture.repo("demo");
        let (first, second) = init_repo(&repo);
        git(&repo, &["tag", "light", &first]);
        git(&repo, &["tag", "-a", "annotated", "-m", "Release title\n\nbody line", &first]);
        git(&repo, &["tag", "-a", "empty", "-m", "", &first]);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let opened = open_repository(&backend, &path, 1).await.unwrap();
        let state = tag_state(&backend, &path, opened.generation, 2).await.unwrap();

        // 轻量标签移动后仍是轻量。
        let light = find(&state, "light");
        let moved = tag_move(&backend, &path, "light", &light.object_oid, &second, None, false, state.generation, 3)
            .await
            .unwrap();
        let light = find(&moved, "light");
        assert!(!light.annotated);
        assert_eq!(light.target_oid, second);
        assert!(moved.generation > state.generation);

        // 附注标签未给新说明：移动后仍是附注，沿用原说明。
        let annotated = find(&moved, "annotated");
        let moved = tag_move(&backend, &path, "annotated", &annotated.object_oid, &second, None, false, moved.generation, 4)
            .await
            .unwrap();
        let after = find(&moved, "annotated");
        assert!(after.annotated);
        assert_eq!(after.target_oid, second);
        assert_eq!(after.message, "Release title");
        assert_eq!(after.body, "body line");
        assert_ne!(after.object_oid, annotated.object_oid);

        // 编辑附注 = 同一目标重打；大写 oid 也接受。
        let edited = tag_move(
            &backend,
            &path,
            "annotated",
            &after.object_oid.to_ascii_uppercase(),
            &second,
            Some("New title\n\n#7 body"),
            false,
            moved.generation,
            5,
        )
        .await
        .unwrap();
        let edited_tag = find(&edited, "annotated");
        assert_eq!(edited_tag.message, "New title");
        assert_eq!(edited_tag.body, "#7 body");
        assert_eq!(edited_tag.target_oid, second);

        // 说明为空的附注标签：移动后仍是附注，不降级为轻量。
        let empty = find(&edited, "empty");
        assert!(empty.annotated);
        let edited = tag_move(&backend, &path, "empty", &empty.object_oid, &second, None, false, edited.generation, 13)
            .await
            .unwrap();
        let moved_empty = find(&edited, "empty");
        assert!(moved_empty.annotated, "{moved_empty:?}");
        assert_eq!(moved_empty.target_oid, second);
        assert_eq!(git_out(&repo, &["cat-file", "-t", "refs/tags/empty"], None), "tag");

        // 外部修改：期望值已过时，拒绝且不改动。
        git(&repo, &["tag", "-f", "light", &first]);
        let changed = tag_move(&backend, &path, "light", &second, &second, None, false, edited.generation, 6)
            .await
            .unwrap_err();
        assert_eq!(changed.code, "tag_changed");
        assert!(changed.generation.is_some());
        assert_eq!(git_out(&repo, &["rev-parse", "refs/tags/light"], None), first);

        let missing = tag_move(&backend, &path, "absent", &first, &second, None, false, edited.generation, 7)
            .await
            .unwrap_err();
        assert_eq!(missing.code, "tag_changed");

        // 轻量标签改签名却没有说明：拒绝。
        let unsigned = tag_move(&backend, &path, "light", &first, &second, None, true, edited.generation, 8)
            .await
            .unwrap_err();
        assert_eq!(unsigned.code, "tag_message_required");

        let target = tag_move(&backend, &path, "light", &first, "no-such-commit", None, false, edited.generation, 9)
            .await
            .unwrap_err();
        assert_eq!(target.code, "tag_target");
        assert_eq!(git_out(&repo, &["rev-parse", "refs/tags/light"], None), first);

        for bad in ["HEAD", "abc", ""] {
            let error = tag_move(&backend, &path, "light", bad, &second, None, false, edited.generation, 10)
                .await
                .unwrap_err();
            assert_eq!(error.code, "invalid_revision", "{bad}");
        }
        let invalid = tag_move(&backend, &path, "-bad", &first, &second, None, false, edited.generation, 11)
            .await
            .unwrap_err();
        assert_eq!(invalid.code, "tag_invalid");

        // 过期 generation 被调度器拒绝。
        let stale = tag_move(&backend, &path, "light", &first, &second, None, false, 1, 12)
            .await
            .unwrap_err();
        assert_eq!(stale.code, "stale");
        backend.watches.stop();
    }

    fn force_push_args_carry_exactly_one_tag_lease() {
        let root = Path::new("/repo");
        let args = force_push_tag_args(root, "origin", "v1", Some("abc"));
        let text: Vec<String> = args.iter().map(|arg| arg.to_string_lossy().to_string()).collect();
        assert!(text.contains(&"--force-with-lease=refs/tags/v1:abc".to_string()));
        assert_eq!(text.last().unwrap(), "refs/tags/v1:refs/tags/v1");
        assert!(!text.iter().any(|arg| arg == "--force" || arg == "-f" || arg.starts_with('+')));
        require_tag_lease_only(&args, "v1", Some("abc")).unwrap();
        let absent = force_push_tag_args(root, "origin", "v1", None);
        require_tag_lease_only(&absent, "v1", None).unwrap();
        assert!(absent.iter().any(|arg| arg == "--force-with-lease=refs/tags/v1:"));
        let mut forced = args.clone();
        forced.push("--force".into());
        assert_eq!(require_tag_lease_only(&forced, "v1", Some("abc")).unwrap_err().code, "force_rejected");
        assert_eq!(require_tag_lease_only(&args, "v1", Some("other")).unwrap_err().code, "force_rejected");
    }

    async fn tag_push_force_overwrites_only_with_a_matching_lease() {
        let fixture = crate::test_support::git_fixture("tag-push-force");
        let repo = fixture.repo("demo");
        let (first, second) = init_repo(&repo);
        git(&repo, &["tag", "-a", "v1", "-m", "release", &first]);
        let bare = fixture.path().join("remote.git");
        git(fixture.path(), &["init", "--bare", bare.to_string_lossy().as_ref()]);
        git(&repo, &["remote", "add", "origin", bare.to_string_lossy().as_ref()]);
        git(&repo, &["push", "origin", "refs/tags/v1"]);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let opened = open_repository(&backend, &path, 1).await.unwrap();

        let remote = tag_remote_state(&backend, &path, "origin").await.unwrap();
        let remote_object = remote[0].object_oid.clone().unwrap();
        let state = tag_state(&backend, &path, opened.generation, 2).await.unwrap();
        let v1 = find(&state, "v1");
        assert_eq!(remote_object, v1.object_oid);
        let moved = tag_move(&backend, &path, "v1", &v1.object_oid, &second, None, false, state.generation, 3)
            .await
            .unwrap();
        let local_object = find(&moved, "v1").object_oid;
        let remote_value = || git_out(&bare, &["rev-parse", "refs/tags/v1"], None);

        // 期望值过时：拒绝覆盖，远程保持原样。
        let stale = "0123456789abcdef0123456789abcdef01234567";
        let error = tag_push_force(&backend, &path, "origin", "v1", Some(stale), moved.generation, 4, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, "lease_rejected");
        assert_eq!(remote_value(), remote_object);
        // 期望远程不存在，但远程已有：同样拒绝。
        let current = error.generation.unwrap_or(moved.generation);
        let error = tag_push_force(&backend, &path, "origin", "v1", None, current, 5, None).await.unwrap_err();
        assert_eq!(error.code, "lease_rejected");
        assert_eq!(remote_value(), remote_object);
        // 空串等同于缺省。
        let current = error.generation.unwrap_or(current);
        let error = tag_push_force(&backend, &path, "origin", "v1", Some(" "), current, 6, None).await.unwrap_err();
        assert_eq!(error.code, "lease_rejected");

        // 期望值匹配：覆盖成功。
        let current = error.generation.unwrap_or(current);
        let pushed = tag_push_force(&backend, &path, "origin", "v1", Some(&remote_object), current, 7, None)
            .await
            .unwrap();
        assert_eq!(remote_value(), local_object);
        assert_eq!(find(&pushed, "v1").object_oid, local_object);

        // 远程没有的新标签：期望不存在时推送成功。
        git(&repo, &["tag", "v2", &second]);
        let current = open_repository(&backend, &path, 8).await.unwrap().generation;
        tag_push_force(&backend, &path, "origin", "v2", None, current, 9, None).await.unwrap();
        assert_eq!(git_out(&bare, &["rev-parse", "refs/tags/v2"], None), second);

        let current = open_repository(&backend, &path, 10).await.unwrap().generation;
        let missing = tag_push_force(&backend, &path, "origin", "absent", None, current, 11, None).await.unwrap_err();
        assert_eq!(missing.code, "tag_missing");
        let invalid = tag_push_force(&backend, &path, "origin", "v1", Some("xyz"), current, 12, None).await.unwrap_err();
        assert_eq!(invalid.code, "invalid_revision");
        let remote_invalid = tag_push_force(&backend, &path, "--upload-pack=x", "v1", None, current, 13, None)
            .await
            .unwrap_err();
        assert_eq!(remote_invalid.code, "remote_invalid");
        backend.watches.stop();
    }

    async fn tag_fetch_reports_missing_and_conflicts_without_overwriting() {
        let fixture = crate::test_support::git_fixture("tag-fetch");
        let source = fixture.repo("source");
        let (first, second) = init_repo(&source);
        git(&source, &["tag", "a", &first]);
        git(&source, &["tag", "-a", "b", "-m", "annotated", &second]);
        git(&source, &["tag", "c", &second]);
        let bare = fixture.path().join("remote.git");
        git(fixture.path(), &["init", "--bare", bare.to_string_lossy().as_ref()]);
        git(&source, &["remote", "add", "origin", bare.to_string_lossy().as_ref()]);
        git(&source, &["push", "origin", "main", "--tags"]);

        let repo = fixture.repo("dest");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "own"]);
        let own = git_out(&repo, &["rev-parse", "HEAD"], None);
        git(&repo, &["tag", "c", &own]);
        git(&repo, &["remote", "add", "origin", bare.to_string_lossy().as_ref()]);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let opened = open_repository(&backend, &path, 1).await.unwrap();

        let names = ["a", "nope", "c", "a"].map(String::from);
        let result = tag_fetch(&backend, &path, "origin", Some(&names), opened.generation, 2, None)
            .await
            .unwrap();
        assert!(!result.all);
        assert_eq!(result.remote, "origin");
        assert_eq!(result.fetched, vec!["a".to_string()]);
        let reasons: Vec<(&str, &str)> = result
            .issues
            .iter()
            .map(|issue| (issue.name.as_str(), issue.reason.as_str()))
            .collect();
        assert_eq!(reasons, vec![("nope", "missing"), ("c", "conflict")]);
        let conflict = result.issues.iter().find(|issue| issue.name == "c").unwrap();
        assert_eq!(conflict.local_oid.as_deref(), Some(own.as_str()));
        assert_eq!(conflict.remote_oid.as_deref(), Some(second.as_str()));
        assert_eq!(git_out(&repo, &["rev-parse", "refs/tags/c"], None), own);
        assert_eq!(git_out(&repo, &["rev-parse", "refs/tags/a"], None), first);
        assert!(result.state.tags.iter().any(|tag| tag.name == "a"));
        assert!(!result.state.tags.iter().any(|tag| tag.name == "b"));
        assert_eq!(result.generation, result.state.generation);

        // 全部：只拉取新的 b，c 仍是冲突且不覆盖。
        let all = tag_fetch(&backend, &path, "origin", None, result.generation, 3, None).await.unwrap();
        assert!(all.all);
        assert_eq!(all.fetched, vec!["b".to_string()]);
        assert_eq!(all.issues.len(), 1);
        assert_eq!(all.issues[0].reason, "conflict");
        assert_eq!(git_out(&repo, &["rev-parse", "refs/tags/c"], None), own);
        assert!(find(&all.state, "b").annotated);

        // 再拉一次：单个已一致的名称算作已拉取；全部无变化时不再运行 fetch。
        let again = tag_fetch(&backend, &path, "origin", Some(&["a".to_string()]), all.generation, 4, None)
            .await
            .unwrap();
        assert_eq!(again.fetched, vec!["a".to_string()]);
        assert!(again.issues.is_empty());
        let noop = tag_fetch(&backend, &path, "origin", None, again.generation, 5, None).await.unwrap();
        assert!(noop.fetched.is_empty());
        assert_eq!(noop.generation, again.generation);

        // 没有冲突时走 `refs/tags/*:refs/tags/*`：删掉本地 c 后全部拉取拿回远程的 c。
        git(&repo, &["tag", "-d", "c"]);
        let current = open_repository(&backend, &path, 20).await.unwrap().generation;
        let clean = tag_fetch(&backend, &path, "origin", None, current, 21, None).await.unwrap();
        assert_eq!(clean.fetched, vec!["c".to_string()]);
        assert!(clean.issues.is_empty());
        assert_eq!(git_out(&repo, &["rev-parse", "refs/tags/c"], None), second);
        // 只写标签：两条路径都不会更新远程跟踪分支。
        let tracking = git_out(&repo, &["for-each-ref", "refs/remotes"], None);
        assert!(tracking.is_empty(), "{tracking}");

        let invalid = tag_fetch(&backend, &path, "-x", None, noop.generation, 6, None).await.unwrap_err();
        assert_eq!(invalid.code, "remote_invalid");
        let bad_name = tag_fetch(&backend, &path, "origin", Some(&["a b".to_string()]), noop.generation, 7, None)
            .await
            .unwrap_err();
        assert_eq!(bad_name.code, "tag_invalid");
        assert!(tag_fetch(&backend, &path, "missing-remote", None, noop.generation, 8, None).await.is_err());
        backend.watches.stop();
    }

    pub(crate) fn tag_object_message_drops_header_and_signature() {
        let raw = "object abc\ntype commit\ntag v1\ntagger A <a@e> 1 +0000\n\nTitle\n\nBody line\n-----BEGIN PGP SIGNATURE-----\n\nxyz\n-----END PGP SIGNATURE-----\n";
        assert_eq!(tag_object_message(raw), "Title\n\nBody line");
        let ssh = "object abc\ntype commit\ntag v1\ntagger A <a@e> 1 +0000\n\nOnly\n-----BEGIN SSH SIGNATURE-----\nxyz\n-----END SSH SIGNATURE-----\n";
        assert_eq!(tag_object_message(ssh), "Only");
        assert_eq!(tag_object_message("object abc\n\nPlain\n"), "Plain");
        assert_eq!(normalize_oid(" ABCDEF0123456789abcdef0123456789ABCDEF01 ").as_deref(), Some("abcdef0123456789abcdef0123456789abcdef01"));
        assert!(normalize_oid("abcdef").is_none());
    }

    pub(crate) async fn tag_verify_reports_unsigned_missing_and_unverifiable() {
        let fixture = crate::test_support::git_fixture("tag-verify");
        let repo = fixture.repo("demo");
        let (first, _) = init_repo(&repo);
        git(&repo, &["tag", "light", &first]);
        git(&repo, &["tag", "-a", "plain", "-m", "release", &first]);
        let make = |tag: &str, signature: &str| {
            let object = git_out(
                &repo,
                &["mktag"],
                Some(&format!(
                    "object {first}\ntype commit\ntag {tag}\ntagger Signer <s@example.com> 1700000000 +0000\n\n{tag} title\n{signature}"
                )),
            );
            git(&repo, &["update-ref", &format!("refs/tags/{tag}"), &object]);
            object
        };
        let pgp = make("pgp", "-----BEGIN PGP SIGNATURE-----\n\nabc\n-----END PGP SIGNATURE-----\n");
        let ssh = make("ssh", "-----BEGIN SSH SIGNATURE-----\nabc\n-----END SSH SIGNATURE-----\n");
        git(&repo, &["config", "gpg.program", "twiglane-nonexistent-gpg-bin"]);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let opened = open_repository(&backend, &path, 1).await.unwrap();

        let names = ["light", "plain", "pgp", "ssh", "absent", "light"].map(String::from);
        let report = tag_verify(&backend, &path, &names, opened.generation, 2).await.unwrap();
        assert_eq!(report.generation, opened.generation);
        let by = |name: &str| report.results.iter().find(|result| result.name == name).unwrap().clone();
        assert_eq!(report.results.len(), 5);
        assert_eq!(by("light").status, TagVerifyStatus::Unsigned);
        assert_eq!(by("light").tag_oid, first);
        assert_eq!(by("plain").status, TagVerifyStatus::Unsigned);
        let missing = by("absent");
        assert_eq!(missing.status, TagVerifyStatus::Unverifiable);
        assert_eq!(missing.reason.as_deref(), Some("tag_missing"));
        let pgp_result = by("pgp");
        assert_eq!(pgp_result.tag_oid, pgp);
        assert_eq!(pgp_result.format.as_deref(), Some("gpg"));
        assert_eq!(pgp_result.status, TagVerifyStatus::Unverifiable, "{pgp_result:?}");
        assert_eq!(pgp_result.reason.as_deref(), Some("tool_missing"), "{pgp_result:?}");
        let ssh_result = by("ssh");
        assert_eq!(ssh_result.tag_oid, ssh);
        assert_eq!(ssh_result.format.as_deref(), Some("ssh"));
        assert_eq!(ssh_result.status, TagVerifyStatus::Unverifiable, "{ssh_result:?}");
        assert_eq!(ssh_result.reason.as_deref(), Some("no_allowed_signers"), "{ssh_result:?}");

        let empty = tag_verify(&backend, &path, &[], opened.generation, 3).await.unwrap();
        assert!(empty.results.is_empty());
        let too_many: Vec<String> = (0..=MAX_VERIFY).map(|index| format!("t{index}")).collect();
        let error = tag_verify(&backend, &path, &too_many, opened.generation, 4).await.unwrap_err();
        assert_eq!(error.code, "too_many");
        let invalid = tag_verify(&backend, &path, &["bad name".to_string()], opened.generation, 5)
            .await
            .unwrap_err();
        assert_eq!(invalid.code, "tag_invalid");
        backend.watches.stop();
    }

    pub(crate) fn classify_gnupg_status_samples() {
        let good = "[GNUPG:] NEWSIG\n[GNUPG:] KEY_CONSIDERED 0123456789ABCDEF0123456789ABCDEF01234567 0\n[GNUPG:] SIG_ID abc 2024-01-01 1700000000\n[GNUPG:] GOODSIG 89ABCDEF01234567 Alice Example <alice@example.com>\n[GNUPG:] VALIDSIG 0123456789ABCDEF0123456789ABCDEF01234567 2024-01-01 1700000000 0 4 0 1 10 00 0123456789ABCDEF0123456789ABCDEF01234567\n[GNUPG:] TRUST_ULTIMATE 0 pgp\n";
        let outcome = classify_verify_output(good, true, Some("gpg"));
        assert_eq!(outcome.status, TagVerifyStatus::Valid);
        assert_eq!(outcome.signer.as_deref(), Some("Alice Example <alice@example.com>"));
        assert_eq!(outcome.key.as_deref(), Some("0123456789ABCDEF0123456789ABCDEF01234567"));
        assert!(outcome.reason.is_none());
        // 签名正确但信任等级不足（退出码非 0）。
        let untrusted = classify_verify_output(good, false, Some("gpg"));
        assert_eq!(untrusted.status, TagVerifyStatus::Unverifiable);
        assert_eq!(untrusted.reason, Some("untrusted_key"));

        let missing = "[GNUPG:] NEWSIG\n[GNUPG:] ERRSIG 89ABCDEF01234567 1 10 00 1700000000 9 -\n[GNUPG:] NO_PUBKEY 89ABCDEF01234567\n";
        let outcome = classify_verify_output(missing, false, None);
        assert_eq!(outcome.status, TagVerifyStatus::Unverifiable);
        assert_eq!(outcome.reason, Some("missing_key"));
        assert_eq!(outcome.key.as_deref(), Some("89ABCDEF01234567"));
        assert_eq!(outcome.format, Some("gpg"));
        let errsig_only = "[GNUPG:] ERRSIG 89ABCDEF01234567 1 10 00 1700000000 9\n";
        assert_eq!(classify_verify_output(errsig_only, false, Some("gpg")).reason, Some("missing_key"));

        let bad = "[GNUPG:] NEWSIG\n[GNUPG:] BADSIG 89ABCDEF01234567 Mallory <m@example.com>\n";
        let outcome = classify_verify_output(bad, false, Some("gpg"));
        assert_eq!(outcome.status, TagVerifyStatus::Invalid);
        assert_eq!(outcome.reason, Some("bad_signature"));
        assert_eq!(outcome.signer.as_deref(), Some("Mallory <m@example.com>"));

        let unsupported = "[GNUPG:] ERRSIG 89ABCDEF01234567 99 10 00 1700000000 4\n";
        let outcome = classify_verify_output(unsupported, false, Some("gpg"));
        assert_eq!(outcome.status, TagVerifyStatus::Invalid);
        assert_eq!(outcome.reason, Some("verify_error"));

        let expired = "[GNUPG:] EXPKEYSIG 89ABCDEF01234567 Old Key <o@example.com>\n[GNUPG:] VALIDSIG ABCDEF 2020-01-01 1 0 4 0 1 10 00 ABCDEF\n";
        let outcome = classify_verify_output(expired, false, Some("gpg"));
        assert_eq!(outcome.status, TagVerifyStatus::Invalid);
        assert_eq!(outcome.reason, Some("expired_key"));
        assert_eq!(outcome.key.as_deref(), Some("ABCDEF"));
        let revoked = "[GNUPG:] REVKEYSIG 89ABCDEF01234567 Gone <g@example.com>\n";
        assert_eq!(classify_verify_output(revoked, false, Some("gpg")).reason, Some("revoked_key"));
        let expsig = "[GNUPG:] EXPSIG 89ABCDEF01234567 Old <o@example.com>\n";
        assert_eq!(classify_verify_output(expsig, false, Some("gpg")).reason, Some("expired_signature"));

        // x509（gpgsm）同样输出状态行。
        let x509 = "[GNUPG:] GOODSIG 1234 CN=Alice\n[GNUPG:] VALIDSIG FPR 2024 1\n";
        let outcome = classify_verify_output(x509, true, Some("x509"));
        assert_eq!(outcome.status, TagVerifyStatus::Valid);
        assert_eq!(outcome.format, Some("x509"));
    }

    pub(crate) fn classify_ssh_and_tool_samples() {
        let good = "Good \"git\" signature for alice@example.com with ED25519 key SHA256:abcDEF123+/xyz\n";
        let outcome = classify_verify_output(good, true, Some("ssh"));
        assert_eq!(outcome.status, TagVerifyStatus::Valid);
        assert_eq!(outcome.signer.as_deref(), Some("alice@example.com"));
        assert_eq!(outcome.key.as_deref(), Some("SHA256:abcDEF123+/xyz"));
        // 格式未知时按输出识别为 SSH。
        assert_eq!(classify_verify_output(good, true, None).format, Some("ssh"));

        let unconfigured = "error: gpg.ssh.allowedSignersFile needs to be configured and exist for ssh signature verification\n";
        let outcome = classify_verify_output(unconfigured, false, Some("ssh"));
        assert_eq!(outcome.status, TagVerifyStatus::Unverifiable);
        assert_eq!(outcome.reason, Some("no_allowed_signers"));

        let unknown = "Good \"git\" signature with ED25519 key SHA256:abc\nNo principal matched.\n";
        let outcome = classify_verify_output(unknown, false, Some("ssh"));
        assert_eq!(outcome.status, TagVerifyStatus::Unverifiable);
        assert_eq!(outcome.reason, Some("missing_key"));
        assert_eq!(outcome.key.as_deref(), Some("SHA256:abc"));

        let bad = "Signature verification failed: incorrect signature\nCould not verify signature.\n";
        let outcome = classify_verify_output(bad, false, Some("ssh"));
        assert_eq!(outcome.status, TagVerifyStatus::Invalid);
        assert_eq!(outcome.reason, Some("bad_signature"));
        // git 2.52 实测：篡改后的标签、签名密钥不在 allowedSignersFile 中。密码学校验已失败，必须是无效。
        let tampered = "Could not verify signature.\nNo principal matched.\nSignature verification failed: incorrect signature\n";
        let outcome = classify_verify_output(tampered, false, Some("ssh"));
        assert_eq!(outcome.status, TagVerifyStatus::Invalid);
        assert_eq!(outcome.reason, Some("bad_signature"));
        assert_eq!(classify_verify_output(tampered, false, None).status, TagVerifyStatus::Invalid);
        // 同一篡改标签、签名者在 allowedSignersFile 中。
        let tampered_known = "Could not verify signature.\nSignature verification failed: incorrect signature\n";
        assert_eq!(classify_verify_output(tampered_known, false, Some("ssh")).reason, Some("bad_signature"));

        // 签名有效但退出码非 0（例如过期密钥）：不算有效。
        let outcome = classify_verify_output(good, false, Some("ssh"));
        assert_eq!(outcome.status, TagVerifyStatus::Invalid);

        let no_keygen = "error: cannot run ssh-keygen: No such file or directory\n";
        let outcome = classify_verify_output(no_keygen, false, Some("ssh"));
        assert_eq!(outcome.reason, Some("tool_missing"));
        let old_keygen = "error: ssh-keygen -Y find-principals/verify is needed for ssh signature verification (available in openssh version 8.2p1+)\n";
        assert_eq!(classify_verify_output(old_keygen, false, Some("ssh")).reason, Some("tool_missing"));

        let no_gpg = "error: cannot spawn gpg: No such file or directory\nerror: could not run gpg.\n";
        let outcome = classify_verify_output(no_gpg, false, Some("gpg"));
        assert_eq!(outcome.status, TagVerifyStatus::Unverifiable);
        assert_eq!(outcome.reason, Some("tool_missing"));

        let unsigned = "error: no signature found\n";
        assert_eq!(classify_verify_output(unsigned, false, Some("gpg")).status, TagVerifyStatus::Unsigned);
        let other = "error: something odd happened\n";
        let outcome = classify_verify_output(other, false, Some("gpg"));
        assert_eq!(outcome.status, TagVerifyStatus::Invalid);
        assert!(outcome.note.contains("something odd"));
    }
}
