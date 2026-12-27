use std::collections::HashSet;
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use crate::error::AppError;
use crate::git::command::{clean_preview_command, clean_untracked_command, status_command};
use crate::git::gate::action_key;
use crate::git::ops::{
    canonical_existing, git_failure, repo_key, require_git, run_git, safe_relative,
    status_from_output, validate_input_path, Backend,
};
use crate::git::parse::parse_status;
use crate::git::resolve::{attach_generation, ensure_no_index_lock};
use crate::git::runner::{ProcessOutput, RealRunner};
use crate::git::schedule::{internal_request_id, CommandSpec, GitJob, JobKind, WriteGuard};
use crate::model::{CleanEntry, CleanPreview, CleanResult, StatusSnapshot};

const MAX_CLEAN_PREVIEW: usize = 2000;

fn repo_root(path: &str) -> Result<PathBuf, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    if !root.join(".git").exists() {
        return Err(AppError::new(
            "not_repository",
            "该目录不是 Git 仓库，未执行清理操作。",
        ));
    }
    Ok(root)
}

fn c_locale_env() -> Vec<(OsString, OsString)> {
    vec![
        (OsString::from("LC_ALL"), OsString::from("C")),
        (OsString::from("LANGUAGE"), OsString::from("C")),
    ]
}

fn normalize_clean_relative(raw: &str) -> Result<(PathBuf, String), AppError> {
    let trimmed = raw.trim_end_matches('/');
    let relative = safe_relative(trimmed)?;
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(name) => {
                let text = name.to_string_lossy();
                if text.eq_ignore_ascii_case(".git") {
                    return Err(AppError::new(
                        "invalid_path",
                        "不能清理 .git 目录或其内部文件。",
                    ));
                }
                parts.push(text.into_owned());
            }
            Component::CurDir => {}
            _ => {
                return Err(AppError::new(
                    "invalid_path",
                    "清理路径必须留在仓库内部。",
                ));
            }
        }
    }
    if parts.is_empty() {
        return Err(AppError::new("invalid_path", "清理路径不能为空。"));
    }
    let normalized = parts.join("/");
    Ok((PathBuf::from(&normalized), normalized))
}

fn parse_clean_output(stdout: &[u8], prefix: &str) -> Vec<(String, bool)> {
    let text = String::from_utf8_lossy(stdout);
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        let Some(rest) = line.strip_prefix(prefix) else {
            continue;
        };
        let is_dir = rest.ends_with('/');
        let Ok((_, normalized)) = normalize_clean_relative(rest) else {
            continue;
        };
        if seen.insert(normalized.clone()) {
            entries.push((normalized, is_dir));
        }
    }
    entries
}

async fn read_clean_git(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    command: (PathBuf, Vec<OsString>),
) -> Result<(ProcessOutput, u64), AppError> {
    let (program, args) = command;
    let scheduled = backend
        .scheduler
        .execute(GitJob {
            repo_key: repo_key(root),
            kind: JobKind::Read,
            request_id,
            generation,
            program,
            args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            env: c_locale_env(),
        })
        .await?;
    Ok((scheduled.output, scheduled.generation))
}

async fn read_status(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let git = require_git(backend).await?;
    let (program, args) = status_command(&git.path, root);
    let scheduled = run_git(
        backend,
        &repo_key(root),
        JobKind::Read,
        request_id,
        program,
        args,
        Some(generation),
    )
    .await?;
    status_from_output(backend, root, &scheduled).await
}

async fn status_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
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
            "无法读取工作区状态，未删除任何文件。",
        ));
    }
    parse_status(&output.stdout)
}

/// R4：只读预览可清理的未跟踪文件/目录（dry-run，不删除磁盘文件，跳过嵌套 Git 仓库）。
#[allow(dead_code)]
pub async fn clean_preview(
    backend: &Backend,
    path: &str,
    include_directories: bool,
    include_ignored: bool,
    generation: u64,
    request_id: u64,
) -> Result<CleanPreview, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;

    let (all_out, generation) = read_clean_git(
        backend,
        &root,
        generation,
        request_id,
        clean_preview_command(&git.path, &root, include_directories, include_ignored, false, &[]),
    )
    .await?;
    if all_out.exit_code != 0 {
        return Err(git_failure(
            "clean_preview_failed",
            &all_out,
            "无法预览待清理的未跟踪文件，未修改仓库。",
        ));
    }
    let all_parsed = parse_clean_output(&all_out.stdout, "Would remove ");

    let (ignored_set, generation) = if include_ignored && !all_parsed.is_empty() {
        let (ign_out, next_gen) = read_clean_git(
            backend,
            &root,
            generation,
            internal_request_id(),
            clean_preview_command(&git.path, &root, include_directories, false, true, &[]),
        )
        .await?;
        if ign_out.exit_code != 0 {
            return Err(git_failure(
                "clean_preview_failed",
                &ign_out,
                "无法确认忽略文件列表，未修改仓库。",
            ));
        }
        let set: HashSet<String> = parse_clean_output(&ign_out.stdout, "Would remove ")
            .into_iter()
            .map(|(entry_path, _)| entry_path)
            .collect();
        (set, next_gen)
    } else {
        (HashSet::new(), generation)
    };

    let filtered: Vec<CleanEntry> = all_parsed
        .into_iter()
        .filter(|(entry_path, _)| !root.join(entry_path).join(".git").symlink_metadata().is_ok())
        .map(|(entry_path, is_dir)| {
            let ignored = ignored_set.contains(&entry_path);
            CleanEntry {
                path: entry_path,
                is_dir,
                ignored,
            }
        })
        .collect();

    let total_count = u32::try_from(filtered.len()).unwrap_or(u32::MAX);
    let truncated = filtered.len() > MAX_CLEAN_PREVIEW;
    let entries: Vec<CleanEntry> = filtered.into_iter().take(MAX_CLEAN_PREVIEW).collect();
    let note = if total_count == 0 {
        "当前没有可清理的未跟踪条目。".to_string()
    } else if truncated {
        format!(
            "共检测到 {total_count} 项可清理条目（仅展示前 {MAX_CLEAN_PREVIEW} 项）。删除后无法从 Git 历史或储藏恢复，嵌套 Git 仓库会自动跳过。"
        )
    } else {
        format!(
            "共检测到 {total_count} 项可清理条目。删除后无法从 Git 历史或储藏恢复，已跟踪文件与嵌套 Git 仓库不会被清理。"
        )
    };

    Ok(CleanPreview {
        generation,
        include_directories,
        include_ignored,
        entries,
        total_count,
        truncated,
        note,
    })
}

/// R4：按用户勾选的精确路径清理未跟踪文件/目录（单 `-f` 跳过嵌套仓库，校验 generation 与写锁）。
#[allow(dead_code)]
pub async fn clean_untracked(
    backend: &Backend,
    path: &str,
    paths: &[String],
    include_directories: bool,
    include_ignored: bool,
    generation: u64,
    request_id: u64,
) -> Result<CleanResult, AppError> {
    let root = repo_root(path)?;
    if paths.is_empty() {
        return Err(AppError::new(
            "clean_empty",
            "请先选择至少一个要清理的未跟踪文件或目录，未删除任何内容。",
        ));
    }
    let mut normalized_paths = Vec::with_capacity(paths.len());
    let mut seen = HashSet::new();
    for raw in paths {
        let (rel, display) = normalize_clean_relative(raw)?;
        if seen.insert(display) {
            normalized_paths.push(rel);
        }
    }
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("clean", &repo_key(&root)))?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    let outcome = clean_in_guard(
        &mut guard,
        &git.path,
        &root,
        &normalized_paths,
        include_directories,
        include_ignored,
    )
    .await;
    let generation = guard.finish();
    let removed_paths = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| {
        read_status(backend, &root, current, internal_request_id()).await
    })?;
    let count = removed_paths.len();
    let note = format!("已永久清理 {count} 项未跟踪条目，已跟踪文件与未勾选条目保持不变。");
    Ok(CleanResult {
        generation: snapshot.generation,
        removed_paths,
        note,
        snapshot,
    })
}

async fn clean_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    paths: &[PathBuf],
    include_directories: bool,
    include_ignored: bool,
) -> Result<Vec<String>, AppError> {
    ensure_no_index_lock(root)?;
    let snapshot = status_in_guard(guard, git, root).await?;
    if snapshot.files.iter().any(|file| file.unmerged) {
        return Err(AppError::new(
            "clean_conflicted",
            "工作区存在未解决的冲突，不能执行清理。请先解决冲突。",
        ));
    }

    let safe_targets: Vec<PathBuf> = paths
        .iter()
        .filter(|rel| root.join(rel).join(".git").symlink_metadata().is_err())
        .cloned()
        .collect();
    if safe_targets.is_empty() {
        return Err(AppError::new(
            "clean_nothing",
            "所选路径均为嵌套 Git 仓库或不可清理目标，未删除任何内容。",
        ));
    }

    let (dry_prog, dry_args) = clean_preview_command(
        git,
        root,
        include_directories,
        include_ignored,
        false,
        &safe_targets,
    );
    let dry_out = guard
        .run_with_env(
            CommandSpec {
                program: dry_prog,
                args: dry_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: false,
            },
            c_locale_env(),
        )
        .await?;
    if dry_out.exit_code != 0 {
        return Err(git_failure(
            "clean_failed",
            &dry_out,
            "预检待清理路径失败，未删除任何文件。",
        ));
    }
    let planned: Vec<String> = parse_clean_output(&dry_out.stdout, "Would remove ")
        .into_iter()
        .map(|(entry_path, _)| entry_path)
        .filter(|entry_path| root.join(entry_path).join(".git").symlink_metadata().is_err())
        .collect();
    if planned.is_empty() {
        return Err(AppError::new(
            "clean_nothing",
            "所选路径中没有可清理的未跟踪条目（已跟踪文件与嵌套 Git 仓库不会被清理）。",
        ));
    }

    let planned_pathbufs: Vec<PathBuf> = planned.iter().map(PathBuf::from).collect();
    let (clean_prog, clean_args) = clean_untracked_command(
        git,
        root,
        include_directories,
        include_ignored,
        &planned_pathbufs,
    );
    let cleaned = guard
        .run_with_env(
            CommandSpec {
                program: clean_prog,
                args: clean_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            },
            c_locale_env(),
        )
        .await?;
    if cleaned.exit_code != 0 {
        return Err(git_failure(
            "clean_failed",
            &cleaned,
            "清理未跟踪文件失败，请刷新后核对工作区。",
        ));
    }
    let removed: Vec<String> = parse_clean_output(&cleaned.stdout, "Removing ")
        .into_iter()
        .map(|(entry_path, _)| entry_path)
        .collect();
    Ok(if removed.is_empty() { planned } else { removed })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ops::open_repository;
    use crate::test_support::{git_fixture, system_git};
    use std::fs;
    use std::process::Command;

    fn git(repo: &Path, args: &[&str]) -> String {
        let output = Command::new(system_git())
            .current_dir(repo)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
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

    fn init_repo_with_fixtures(repo: &Path) {
        git(repo, &["init", "-b", "main"]);
        fs::write(repo.join(".gitignore"), "*.log\nignored-dir/\n").unwrap();
        fs::write(repo.join("tracked.txt"), "tracked content\n").unwrap();
        git(repo, &["add", ".gitignore", "tracked.txt"]);
        git(repo, &["commit", "-m", "initial"]);

        // Untracked files, untracked dir, ignored file, ignored dir, unicode filename.
        fs::write(repo.join("keep.env"), "SECRET=1\n").unwrap();
        fs::write(repo.join("temp.tmp"), "temp\n").unwrap();
        fs::write(repo.join("中文 临时.txt"), "unicode\n").unwrap();
        fs::write(repo.join("debug.log"), "ignored log\n").unwrap();
        fs::create_dir_all(repo.join("scratch-dir")).unwrap();
        fs::write(repo.join("scratch-dir/a.txt"), "inside dir\n").unwrap();
        fs::create_dir_all(repo.join("ignored-dir")).unwrap();
        fs::write(repo.join("ignored-dir/cache.bin"), "cache\n").unwrap();

        // Nested git repository — must ALWAYS be skipped.
        let nested = repo.join("nested-repo");
        fs::create_dir_all(&nested).unwrap();
        git(&nested, &["init", "-b", "main"]);
        fs::write(nested.join("inner.txt"), "inner\n").unwrap();
        git(&nested, &["add", "inner.txt"]);
        git(&nested, &["commit", "-m", "inner commit"]);
    }

    /// 清理未跟踪：预览区分类型，只删选中，嵌套仓库、已跟踪与过期请求被拒绝。
    #[test]
    fn clean_removes_only_selected_untracked_paths() {
        crate::test_support::steps![
            async clean_preview_distinguishes_dirs_and_ignored_and_skips_nested_repo,
            async clean_untracked_removes_only_selected_paths_and_protects_nested_tracked_and_stale,
        ];
    }

    async fn clean_preview_distinguishes_dirs_and_ignored_and_skips_nested_repo() {
        let fixture = git_fixture("clean-preview");
        let repo = fixture.repo("repo");
        init_repo_with_fixtures(&repo);
        let backend = fixture.backend();
        let opened = open_repository(&backend, repo.to_str().unwrap(), 1).await.unwrap();

        // Default: include_directories = false, include_ignored = false
        let base = clean_preview(&backend, repo.to_str().unwrap(), false, false, opened.generation, 2)
            .await
            .unwrap();
        let base_paths: Vec<&str> = base.entries.iter().map(|e| e.path.as_str()).collect();
        assert!(base_paths.contains(&"keep.env"));
        assert!(base_paths.contains(&"temp.tmp"));
        assert!(base_paths.contains(&"中文 临时.txt"));
        assert!(!base_paths.contains(&"scratch-dir"));
        assert!(!base_paths.contains(&"debug.log"));
        assert!(!base_paths.contains(&"nested-repo"));
        assert!(base.entries.iter().all(|e| !e.is_dir && !e.ignored));

        // include_directories = true, include_ignored = false
        let with_dirs = clean_preview(&backend, repo.to_str().unwrap(), true, false, opened.generation, 3)
            .await
            .unwrap();
        let scratch = with_dirs
            .entries
            .iter()
            .find(|e| e.path == "scratch-dir")
            .expect("scratch-dir should appear when include_directories=true");
        assert!(scratch.is_dir);
        assert!(!scratch.ignored);
        assert!(!with_dirs.entries.iter().any(|e| e.path == "nested-repo"));
        assert!(!with_dirs.entries.iter().any(|e| e.path == "debug.log"));

        // include_directories = true, include_ignored = true
        let with_ignored = clean_preview(&backend, repo.to_str().unwrap(), true, true, opened.generation, 4)
            .await
            .unwrap();
        let log_entry = with_ignored
            .entries
            .iter()
            .find(|e| e.path == "debug.log")
            .expect("debug.log should appear when include_ignored=true");
        assert!(!log_entry.is_dir);
        assert!(log_entry.ignored);
        let ign_dir = with_ignored
            .entries
            .iter()
            .find(|e| e.path == "ignored-dir")
            .expect("ignored-dir should appear when include_directories & include_ignored");
        assert!(ign_dir.is_dir);
        assert!(ign_dir.ignored);
        let temp_entry = with_ignored
            .entries
            .iter()
            .find(|e| e.path == "temp.tmp")
            .unwrap();
        assert!(!temp_entry.ignored);
        assert!(!with_ignored.entries.iter().any(|e| e.path == "nested-repo"));

        // Dry-run must not delete anything.
        assert!(repo.join("temp.tmp").exists());
        assert!(repo.join("scratch-dir/a.txt").exists());
        assert!(repo.join("debug.log").exists());
        assert!(repo.join("nested-repo/inner.txt").exists());
    }

    async fn clean_untracked_removes_only_selected_paths_and_protects_nested_tracked_and_stale() {
        let fixture = git_fixture("clean-exec");
        let repo = fixture.repo("repo");
        init_repo_with_fixtures(&repo);
        let backend = fixture.backend();
        let opened = open_repository(&backend, repo.to_str().unwrap(), 1).await.unwrap();

        // Stale generation deletes nothing.
        let stale_err = clean_untracked(
            &backend,
            repo.to_str().unwrap(),
            &["temp.tmp".to_string()],
            false,
            false,
            opened.generation + 50,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(stale_err.code, "stale");
        assert!(repo.join("temp.tmp").exists());

        // Path traversal / .git rejected.
        let bad_path = clean_untracked(
            &backend,
            repo.to_str().unwrap(),
            &["../escape.txt".to_string()],
            false,
            false,
            opened.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_path.code, "invalid_path");

        let dot_git = clean_untracked(
            &backend,
            repo.to_str().unwrap(),
            &[".git/config".to_string()],
            false,
            false,
            opened.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(dot_git.code, "invalid_path");

        // Attempting to clean ONLY nested-repo is rejected and leaves nested-repo intact.
        let nested_err = clean_untracked(
            &backend,
            repo.to_str().unwrap(),
            &["nested-repo".to_string()],
            true,
            true,
            opened.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(nested_err.code, "clean_nothing");
        assert!(repo.join("nested-repo/inner.txt").exists());

        // Attempting to clean tracked.txt alone does nothing.
        let tracked_err = clean_untracked(
            &backend,
            repo.to_str().unwrap(),
            &["tracked.txt".to_string()],
            true,
            true,
            opened.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(tracked_err.code, "clean_nothing");
        assert!(repo.join("tracked.txt").exists());

        // Selective clean: delete temp.tmp, scratch-dir, debug.log, 中文 临时.txt,
        // while keeping keep.env, ignored-dir, tracked.txt, and nested-repo untouched.
        let cleaned = clean_untracked(
            &backend,
            repo.to_str().unwrap(),
            &[
                "temp.tmp".to_string(),
                "scratch-dir".to_string(),
                "debug.log".to_string(),
                "中文 临时.txt".to_string(),
                "nested-repo".to_string(),
            ],
            true,
            true,
            opened.generation,
            7,
        )
        .await
        .unwrap();
        assert!(cleaned.generation > opened.generation);
        assert!(!repo.join("temp.tmp").exists());
        assert!(!repo.join("scratch-dir").exists());
        assert!(!repo.join("debug.log").exists());
        assert!(!repo.join("中文 临时.txt").exists());
        assert!(repo.join("keep.env").exists());
        assert!(repo.join("ignored-dir/cache.bin").exists());
        assert!(repo.join("tracked.txt").exists());
        assert!(repo.join("nested-repo/inner.txt").exists());
        assert!(!cleaned.removed_paths.iter().any(|p| p == "nested-repo"));
    }
}
