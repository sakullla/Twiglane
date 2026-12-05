//! 删除 `git worktree add` 建出来的附属工作区。
//!
//! 约束：
//! - 只接受附属工作区；主工作区、子模块、普通目录一律拒绝，绝不退化成删目录；
//! - 删除交给 `git worktree remove`，在主仓库的写锁里执行，参数逐个传入不经过 shell；
//! - 默认不带 `--force`：有未提交改动或未跟踪文件时 Git 拒绝，返回 `worktree_dirty`，
//!   由界面再确认一次才带 `--force`；锁定的工作区（`git worktree lock`）始终拒绝；
//! - 成功后把它移出最近列表，分支本身和提交都保留。

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::AppError;
use crate::git::command::worktree_remove_command;
use crate::git::heads::{linked_main, resolve_git_dir};
use crate::git::ops::{
    canonical_existing, forget_recent, repo_key, require_git, run_git, validate_input_path, Backend,
};
use crate::git::schedule::{internal_request_id, JobKind};
use crate::model::{BranchListing, RecentRepo};
use crate::redact::redact_error_text;

pub async fn remove_worktree(
    backend: &Backend,
    path: &str,
    force: bool,
    request_id: u64,
) -> Result<Vec<RecentRepo>, AppError> {
    let input = validate_input_path(path)?;
    let root = canonical_existing(&input)?;
    let main = resolve_git_dir(&root)
        .and_then(|git_dir| linked_main(&root, &git_dir))
        .ok_or_else(|| {
            AppError::new(
                "not_worktree",
                "这个目录不是附属工作区（git worktree），未删除任何文件。",
            )
        })?;
    remove_linked_worktree(backend, &main, None, &root, force, request_id).await?;
    forget_recent(backend, path)
}

/// 删除工作区时可以顺手处理的分支：工作区检出的本地分支，以及它的同名远程分支。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBranchPlan {
    /// 工作区当前检出的本地分支；游离 HEAD 时为空。
    pub branch: Option<String>,
    pub branch_merged: bool,
    /// 同名远程分支（remote/name）：优先同名的上游，否则 origin/同名。
    /// 名称不同的上游不算——顺手删掉一个别名的远程分支太容易出意外。
    pub remote_branch: Option<String>,
    pub remote_merged: bool,
    /// 判定合入用到的主干（例如 main、origin/main）。
    pub merge_bases: Vec<String>,
}

/// 工作区已删除后，分支处理各自的结果：部分失败不回滚，如实说明哪一步没完成。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoval {
    pub recent: Vec<RecentRepo>,
    pub branch: Option<String>,
    pub branch_deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch_error: Option<AppError>,
    pub remote_branch: Option<String>,
    pub remote_deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_error: Option<AppError>,
}

fn linked_root(path: &str) -> Result<(PathBuf, PathBuf), AppError> {
    let input = validate_input_path(path)?;
    let root = canonical_existing(&input)?;
    let main = resolve_git_dir(&root)
        .and_then(|git_dir| linked_main(&root, &git_dir))
        .ok_or_else(|| {
            AppError::new(
                "not_worktree",
                "这个目录不是附属工作区（git worktree），未删除任何文件。",
            )
        })?;
    Ok((root, main))
}

/// 主仓库的分支列表（带合入标记）。主仓库不一定是当前打开的仓库，按调度器的当前代次读，
/// 读的过程中代次变了就跟上再读一次。
async fn main_branches(backend: &Backend, main: &Path) -> Result<BranchListing, AppError> {
    let key = repo_key(main);
    let generation = backend.scheduler.current_generation(&key);
    match crate::git::sync::branch_list(backend, &key, generation, internal_request_id()).await {
        Err(error) if error.code == "stale" => {
            let next = error.generation.unwrap_or_else(|| backend.scheduler.current_generation(&key));
            crate::git::sync::branch_list(backend, &key, next, internal_request_id()).await
        }
        other => other,
    }
}

fn same_dir(left: &str, right: &Path) -> bool {
    canonical_existing(Path::new(left)).is_ok_and(|path| path == right)
}

fn plan_from(listing: &BranchListing, root: &Path) -> WorktreeBranchPlan {
    let local = listing
        .branches
        .iter()
        .find(|branch| !branch.remote && branch.worktree.as_deref().is_some_and(|path| same_dir(path, root)));
    let remote_named = |full: &str| listing.branches.iter().find(|branch| branch.remote && branch.name == full);
    let twin = local.and_then(|local| {
        let same_name_upstream = local.upstream.as_deref().filter(|upstream| {
            upstream
                .split_once('/')
                .is_some_and(|(remote, name)| !remote.is_empty() && name == local.name)
        });
        same_name_upstream
            .and_then(remote_named)
            .or_else(|| remote_named(&format!("origin/{}", local.name)))
    });
    WorktreeBranchPlan {
        branch: local.map(|branch| branch.name.clone()),
        branch_merged: local.is_some_and(|branch| branch.merged),
        remote_branch: twin.map(|branch| branch.name.clone()),
        remote_merged: twin.is_some_and(|branch| branch.merged),
        merge_bases: listing.merge_bases.clone(),
    }
}

/// 删除前的只读预览：界面据此决定是否给出「同时删除本地/远程分支」的选项。
pub async fn worktree_branch_plan(backend: &Backend, path: &str) -> Result<WorktreeBranchPlan, AppError> {
    let (root, main) = linked_root(path)?;
    let listing = main_branches(backend, &main).await?;
    Ok(plan_from(&listing, &root))
}

/// 删除工作区，并按选择删除它的分支。
///
/// 顺序保证不会丢提交：先删工作区（分支被检出时删不掉），再删远程分支，最后用 `git branch -d`
/// 删本地分支。本地分支不带 `-D`：未合入时 Git 拒绝并保留它，即使远程副本已经删掉，提交仍在本地。
pub async fn remove_worktree_with_branches(
    backend: &Backend,
    path: &str,
    force: bool,
    delete_branch: bool,
    delete_remote: bool,
    request_id: u64,
) -> Result<WorktreeRemoval, AppError> {
    let (root, main) = linked_root(path)?;
    let plan = if delete_branch || delete_remote {
        Some(plan_from(&main_branches(backend, &main).await?, &root))
    } else {
        None
    };
    remove_linked_worktree(backend, &main, None, &root, force, request_id).await?;
    let recent = forget_recent(backend, path)?;
    let mut outcome = WorktreeRemoval {
        recent,
        branch: plan.as_ref().and_then(|plan| plan.branch.clone()),
        branch_deleted: false,
        branch_error: None,
        remote_branch: plan.as_ref().and_then(|plan| plan.remote_branch.clone()),
        remote_deleted: false,
        remote_error: None,
    };
    let key = repo_key(&main);
    if delete_remote {
        if let Some((remote, name)) = outcome.remote_branch.as_deref().and_then(|full| full.split_once('/')) {
            let generation = backend.scheduler.current_generation(&key);
            match crate::git::sync::delete_remote_branch(backend, &key, remote, name, true, generation, internal_request_id(), None).await {
                Ok(_) => outcome.remote_deleted = true,
                Err(error) => outcome.remote_error = Some(error),
            }
        }
    }
    if delete_branch {
        if let Some(name) = outcome.branch.clone() {
            let generation = backend.scheduler.current_generation(&key);
            match crate::git::sync::delete_branch(backend, &key, &name, false, generation, internal_request_id()).await {
                Ok(_) => outcome.branch_deleted = true,
                Err(error) => outcome.branch_error = Some(error),
            }
        }
    }
    Ok(outcome)
}

/// Callers that already verified membership bind Git to the verified common
/// directory. Looking up the target's owning repository again could choose a
/// different repository if the target path was replaced.
pub(crate) async fn remove_linked_worktree(
    backend: &Backend,
    anchor: &Path,
    common_git_dir: Option<&Path>,
    target: &Path,
    force: bool,
    request_id: u64,
) -> Result<(), AppError> {
    let git = require_git(backend).await?;
    let (program, args) = worktree_remove_command(&git.path, anchor, common_git_dir, target, force);
    let scheduled = run_git(
        backend,
        &repo_key(anchor),
        JobKind::Write,
        request_id,
        program,
        args,
        None,
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        let detail = redact_error_text(String::from_utf8_lossy(&scheduled.output.stderr).trim());
        let lower = detail.to_ascii_lowercase();
        return Err(if lower.contains("cannot remove a locked working tree") {
            AppError::new(
                "worktree_locked",
                "该工作区已被锁定（git worktree lock），未删除。请先在命令行解锁后再试。",
            )
        } else if lower.contains("contains modified or untracked files") {
            AppError::new(
                "worktree_dirty",
                "该工作区有未提交的改动或未跟踪文件，未删除。",
            )
        } else {
            let validation_failed = lower.contains("validation failed, cannot remove working tree")
                || lower.contains("is not a working tree")
                || lower.contains("is a main working tree");
            if validation_failed {
                AppError::new("worktree_remove_failed", format!("Git 拒绝删除工作区。{detail}"))
            } else {
                // Git may have removed files or the worktree registration before
                // returning a filesystem error. Keep the operation queryable.
                AppError::new("worktree_remove_failed", format!("无法确认 Git 是否已删除该工作区。{detail}"))
                    .after_unconfirmed_write()
            }
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new(crate::test_support::system_git())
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
        assert!(output.status.success(), "{args:?} {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[tokio::test]
    async fn anchored_removal_does_not_follow_a_replacement_worktree() {
        let fixture = crate::test_support::git_fixture("wt-remove-replaced");
        let backend = fixture.backend();
        let anchor = fixture.repo("anchor");
        let foreign = fixture.repo("foreign");
        for repo in [&anchor, &foreign] {
            git(repo, &["init", "-b", "main"]);
            fs::write(repo.join("kept.txt"), "base\n").unwrap();
            git(repo, &["add", "--", "kept.txt"]);
            git(repo, &["commit", "-m", "base"]);
        }
        let target = fixture.path().join("selected worktree");
        let neighbor = fixture.path().join("anchor worktree");
        let other = fixture.path().join("foreign worktree");
        git(&anchor, &["worktree", "add", "-b", "selected", &repo_key(&target)]);
        git(&anchor, &["worktree", "add", "-b", "neighbor", &repo_key(&neighbor)]);
        git(&foreign, &["worktree", "add", "-b", "foreign", &repo_key(&other)]);

        let common = canonical_existing(&anchor.join(".git")).unwrap();
        let displaced = fixture.path().join("displaced worktree");
        fs::rename(&target, &displaced).unwrap();
        git(&foreign, &["worktree", "move", &repo_key(&other), &repo_key(&target)]);
        fs::write(target.join("kept.txt"), "foreign data\n").unwrap();

        let error = remove_linked_worktree(&backend, &anchor, Some(&common), &target, true, 1)
            .await
            .unwrap_err();
        assert_eq!(error.code, "worktree_remove_failed");
        assert!(!error.write_unconfirmed);
        assert_eq!(fs::read_to_string(target.join("kept.txt")).unwrap(), "foreign data\n");
        assert_eq!(fs::read_to_string(displaced.join("kept.txt")).unwrap(), "base\n");
        assert_eq!(git(&target, &["symbolic-ref", "HEAD"]), "refs/heads/foreign");
        assert!(git(&foreign, &["worktree", "list", "--porcelain"]).contains("branch refs/heads/foreign"));

        git(&foreign, &["worktree", "move", &repo_key(&target), &repo_key(&other)]);
        fs::rename(&displaced, &target).unwrap();
        remove_linked_worktree(&backend, &neighbor, Some(&common), &target, true, 2)
            .await
            .unwrap();
        assert!(!target.exists());
        assert!(neighbor.join("kept.txt").is_file());
        assert_eq!(fs::read_to_string(other.join("kept.txt")).unwrap(), "foreign data\n");
    }

    #[tokio::test]
    async fn removes_clean_linked_worktree_and_keeps_branch() {
        let fixture = crate::test_support::git_fixture("wt-remove");
        let backend = fixture.backend();
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);
        let linked = fixture.path().join("linked");
        git(&main, &["worktree", "add", "-b", "feature", repo_key(&linked).as_str()]);
        let key = repo_key(&canonical_existing(&linked).unwrap());
        backend.store.touch_recent("linked".into(), key.clone()).unwrap();
        backend.store.touch_recent("main".into(), repo_key(&main)).unwrap();

        // 主工作区不是附属工作区，拒绝且不动文件。
        let refused = remove_worktree(&backend, &repo_key(&main), true, 1).await.unwrap_err();
        assert_eq!(refused.code, "not_worktree");
        assert!(main.join("a.txt").exists());

        // 有未跟踪文件时不带 force 被拒绝，文件还在。
        fs::write(linked.join("scratch.txt"), "keep\n").unwrap();
        let dirty = remove_worktree(&backend, &key, false, 2).await.unwrap_err();
        assert_eq!(dirty.code, "worktree_dirty");
        assert!(linked.join("scratch.txt").exists());

        let left = remove_worktree(&backend, &key, true, 3).await.unwrap();
        assert!(!linked.exists());
        assert!(left.iter().all(|repo| repo.path != key));
        assert!(left.iter().any(|repo| repo.path == repo_key(&main)));
        assert_eq!(git(&main, &["branch", "--list", "feature"]), "feature");
        assert!(!git(&main, &["worktree", "list"]).contains("linked"));
    }

    #[tokio::test]
    async fn removal_can_also_delete_merged_local_and_remote_branches() {
        let fixture = crate::test_support::git_fixture("wt-remove-branches");
        let backend = fixture.backend();
        let origin = fixture.path().join("origin.git");
        let main = fixture.repo("main");
        git(fixture.path(), &["init", "--bare", "-b", "main", repo_key(&origin).as_str()]);
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);
        git(&main, &["remote", "add", "origin", repo_key(&origin).as_str()]);
        git(&main, &["push", "-u", "origin", "main"]);
        let linked = fixture.path().join("linked");
        git(&main, &["worktree", "add", "-b", "feature", repo_key(&linked).as_str()]);
        git(&linked, &["push", "-u", "origin", "feature"]);
        // 未合入的分支：另一个工作区多一个提交。
        let busy = fixture.path().join("busy");
        git(&main, &["worktree", "add", "-b", "wip", repo_key(&busy).as_str()]);
        fs::write(busy.join("a.txt"), "wip\n").unwrap();
        git(&busy, &["commit", "-am", "wip"]);
        git(&busy, &["push", "-u", "origin", "wip"]);
        let key = repo_key(&canonical_existing(&linked).unwrap());

        let plan = worktree_branch_plan(&backend, &key).await.unwrap();
        assert_eq!(plan.branch.as_deref(), Some("feature"));
        assert_eq!(plan.remote_branch.as_deref(), Some("origin/feature"));
        assert!(plan.branch_merged && plan.remote_merged);

        let done = remove_worktree_with_branches(&backend, &key, false, true, true, 1).await.unwrap();
        assert!(done.branch_deleted && done.remote_deleted, "{:?} {:?}", done.branch_error, done.remote_error);
        assert!(!linked.exists());
        assert_eq!(git(&main, &["branch", "--list", "feature"]), "");
        assert_eq!(git(&origin, &["branch", "--list", "feature"]), "");

        // 未合入：远程按选择删除，本地分支被 Git 拒绝并保留，提交不丢。
        let busy_key = repo_key(&canonical_existing(&busy).unwrap());
        let partial = remove_worktree_with_branches(&backend, &busy_key, false, true, true, 2).await.unwrap();
        assert!(partial.remote_deleted);
        assert!(!partial.branch_deleted);
        assert_eq!(partial.branch_error.map(|error| error.code).as_deref(), Some("branch_unmerged"));
        assert_eq!(git(&main, &["branch", "--list", "wip"]), "wip");
    }

    #[tokio::test]
    async fn locked_worktree_is_refused_even_with_force() {
        let fixture = crate::test_support::git_fixture("wt-locked");
        let backend = fixture.backend();
        let main = fixture.repo("main");
        git(&main, &["init", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "--", "a.txt"]);
        git(&main, &["commit", "-m", "base"]);
        let linked = fixture.path().join("locked");
        git(&main, &["worktree", "add", "-b", "held", repo_key(&linked).as_str()]);
        git(&main, &["worktree", "lock", repo_key(&linked).as_str()]);
        let error = remove_worktree(&backend, &repo_key(&linked), true, 1).await.unwrap_err();
        assert_eq!(error.code, "worktree_locked");
        assert!(linked.join("a.txt").exists());
    }
}
