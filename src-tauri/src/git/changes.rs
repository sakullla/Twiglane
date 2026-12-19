use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::AppError;
use crate::git::command::{
    add_stdin_command, apply_cached_command, apply_worktree_command, cat_blob_command,
    commit_command_with_options, file_diff_command, head_command, identity_command,
    ls_files_command, restore_staged_stdin_command, status_command, unstage_unborn_stdin_command,
};
use crate::git::ops::{
    canonical_existing, git_failure, repo_key, require_git, run_git, run_git_with_stdin,
    safe_relative, status_from_output, validate_input_path,
};
use crate::git::patch::{
    build_line_patch, build_patch, first_file_diff, parse_diff, parse_numstat, snapshot_token,
    view_lines, DIFF_PREVIEW_BYTES,
};
use crate::git::runner::ProcessOutput;
use crate::git::schedule::{internal_request_id, CommandSpec, JobKind, WriteGuard};
use crate::model::{
    CommitOptions, CommitResult, DiffContextSlice, DiffLineSelection, DiffResponse, FileChange,
    StatusSnapshot, MAX_DRAFT_CHARS,
};
use crate::redact::{redact_error_text, reject_secret_draft};

const MAX_PATHS: usize = 20_000;

/// 默认 3 行上下文的差异（既有测试的入口；命令层统一走 `load_diff_with_context`）。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub async fn load_diff(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
) -> Result<DiffResponse, AppError> {
    load_diff_with_context(
        backend, path, relative, original, staged, generation, request_id, offset, limit, 3, false,
    )
    .await
}

/// 「查看完整文件」用到的最大上下文行数：足够覆盖整份文件，又不会让 Git 拿到离谱的数值。
pub const FULL_FILE_CONTEXT: u32 = 1_000_000;

#[allow(dead_code, clippy::too_many_arguments)]
pub async fn load_diff_with_context(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
) -> Result<DiffResponse, AppError> {
    load_diff_with_options(
        backend,
        path,
        relative,
        original,
        staged,
        generation,
        request_id,
        offset,
        limit,
        context,
        as_text,
        crate::model::DiffAlgorithm::Myers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn load_diff_with_options(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    generation: u64,
    request_id: u64,
    offset: u32,
    limit: u32,
    context: u32,
    as_text: bool,
    algorithm: crate::model::DiffAlgorithm,
) -> Result<DiffResponse, AppError> {
    let context = context.clamp(0, FULL_FILE_CONTEXT);
    let root = canonical_existing(&validate_input_path(path)?)?;
    let relative_path = repo_file(relative)?;
    let original_path = match original {
        Some(value) if !value.is_empty() => Some(repo_file(value)?),
        _ => None,
    };
    let git = require_git(backend).await?;
    let key = repo_key(&root);
    let untracked = if staged {
        false
    } else {
        is_untracked(
            backend,
            &git.path,
            &root,
            &relative_path,
            generation,
            request_id,
        )
        .await?
    };
    let paths = diff_paths(&relative_path, original_path.as_ref());
    let (program, args) = crate::git::command::file_diff_command_with_context(
        &git.path, &root, &paths, staged, false, untracked, context, as_text, algorithm,
    );
    let scheduled = backend
        .scheduler
        .execute(crate::git::schedule::GitJob {
            repo_key: key,
            kind: JobKind::Read,
            request_id: internal_request_id(),
            generation,
            program,
            args,
            stdin: None,
            truncate_stdout: true,
            output_limit: Some(capture_limit(backend)),
            env: Vec::new(),
        })
        .await?;
    if fatal_git(&scheduled.output) {
        return Err(git_failure(
            "diff_failed",
            &scheduled.output,
            "无法读取差异，未修改仓库。",
        ));
    }
    let raw = first_file_diff(&scheduled.output.stdout);
    let truncated = scheduled.output.stdout_truncated || raw.len() != scheduled.output.stdout.len();
    let parsed = if as_text {
        crate::git::patch::parse_diff_as_text(raw, truncated)?
    } else {
        parse_diff(raw, truncated)?
    };
    // 完整补丁已经包含精确行数和二进制标记，避免再启动 Git 重算同一份差异。
    // 截断时仍需 numstat，不能把预览中的部分行数当作整个文件的统计。
    // 按文本查看时 numstat 会把文件报成二进制，只用预览里数到的行数。
    let counts = if parsed.truncated && !as_text {
        numstat_counts(
            backend,
            &git.path,
            &root,
            &paths,
            staged,
            untracked,
            generation,
            internal_request_id(),
        )
        .await?
    } else {
        None
    };
    // 二进制没有行数，改为给出改动前后的大小：已暂存看 HEAD 与索引，未暂存看索引与工作区文件。
    let sizes = if diff_is_binary(&parsed, counts) {
        use crate::git::sizes::{head_name, index_name, object_sizes, worktree_size};
        let old_path = original.filter(|value| !value.is_empty()).unwrap_or(relative);
        if staged {
            let names = [head_name(old_path), index_name(relative)];
            let found = object_sizes(backend, &git.path, &root, scheduled.generation, &names).await;
            (found.get(&names[0]).copied(), found.get(&names[1]).copied())
        } else if untracked {
            (None, worktree_size(&root, relative))
        } else {
            let names = [index_name(relative)];
            let found = object_sizes(backend, &git.path, &root, scheduled.generation, &names).await;
            (found.get(&names[0]).copied(), worktree_size(&root, relative))
        }
    } else {
        (None, None)
    };
    let mut response = response_from_diff(
        scheduled.generation,
        relative,
        staged,
        &parsed,
        raw,
        counts,
        sizes,
        offset,
        limit,
    )?;
    if context >= FULL_FILE_CONTEXT {
        for hunk in &mut response.hunks {
            hunk.stageable = false;
        }
    }
    if !as_text && crate::git::preview::wants_preview(relative, raw) {
        response.preview = Some(crate::git::preview::PreviewSources {
            repository: root.to_string_lossy().into_owned(),
            old: Some(crate::git::preview::PreviewSource {
                revision: if staged { "HEAD" } else { "index" }.into(),
                path: original.filter(|s| !s.is_empty()).unwrap_or(relative).into(),
            }),
            new: Some(crate::git::preview::PreviewSource {
                revision: if staged { "index" } else { "worktree" }.into(), path: relative.into(),
            }),
        });
    }
    if crate::git::document::is_markdown(relative) || original.is_some_and(crate::git::document::is_markdown) {
        let patch = String::from_utf8_lossy(raw);
        response.document = Some(crate::git::preview::PreviewSources {
            repository: root.to_string_lossy().into_owned(),
            old: (!untracked && !patch.lines().any(|line| line == "--- /dev/null" || line.starts_with("new file mode "))).then(|| crate::git::preview::PreviewSource {
                revision: if staged { "HEAD" } else { "index" }.into(),
                path: original.filter(|value| !value.is_empty()).unwrap_or(relative).into(),
            }),
            new: (!patch.lines().any(|line| line == "+++ /dev/null" || line.starts_with("deleted file mode "))).then(|| crate::git::preview::PreviewSource {
                revision: if staged { "index" } else { "worktree" }.into(), path: relative.into(),
            }),
        });
    }
    Ok(response)
}

pub async fn stage_files(
    backend: &crate::git::ops::Backend,
    path: &str,
    paths: &[String],
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    let requested = validate_paths(paths)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let status = read_status(backend, &root, generation, request_id).await?;
    reject_unmerged(&status, &requested)?;
    let targets = expand_stage_targets(&status, &requested);
    if targets.is_empty() {
        // 所选文件在当前快照里都已处于已暂存且无工作区改动（例如已暂存的删除文件被重复点击），
        // 幂等返回最新快照，避免 git add 对已删除且已暂存路径报 pathspec did not match。
        return Ok(status);
    }
    let (program, args) = add_stdin_command(&git.path, &root);
    let scheduled = run_git_with_stdin(
        backend,
        &repo_key(&root),
        JobKind::Write,
        internal_request_id(),
        program,
        args,
        nul_pathspecs(&targets),
        Some(status.generation),
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(classify_write(
            "stage_failed",
            &scheduled.output,
            "暂存失败，暂存区保持原样。",
        )
        .with_generation(scheduled.generation));
    }
    settle_read!(backend, &root, scheduled.generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)
}

pub async fn unstage_files(
    backend: &crate::git::ops::Backend,
    path: &str,
    paths: &[String],
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    let requested = validate_paths(paths)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let status = read_status(backend, &root, generation, request_id).await?;
    reject_unmerged(&status, &requested)?;
    let targets = expand_paths(&status, &requested);
    let staged_set: HashSet<&str> = status
        .files
        .iter()
        .filter(|file| file.staged != crate::model::ChangeKind::None)
        .flat_map(|file| {
            std::iter::once(file.path.as_str()).chain(file.original_path.as_deref())
        })
        .collect();
    if !targets
        .iter()
        .any(|target| staged_set.contains(target.to_string_lossy().as_ref()))
    {
        return Err(AppError::new(
            "nothing_staged",
            "这些文件没有已暂存的变化，未改动暂存区。",
        ));
    }
    ensure_no_index_lock(&root)?;
    let (program, args) = if status.branch.unborn {
        unstage_unborn_stdin_command(&git.path, &root)
    } else {
        restore_staged_stdin_command(&git.path, &root)
    };
    let scheduled = run_git_with_stdin(
        backend,
        &repo_key(&root),
        JobKind::Write,
        internal_request_id(),
        program,
        args,
        nul_pathspecs(&targets),
        Some(status.generation),
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(classify_write(
            "unstage_failed",
            &scheduled.output,
            "取消暂存失败，暂存区保持原样。",
        )
        .with_generation(scheduled.generation));
    }
    settle_read!(backend, &root, scheduled.generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)
}

/// 逐行暂存与取消暂存。行身份来自前端读取的 canonical diff，后端只把它当作定位信息：
/// 写锁内重新读取未过滤差异、校验 snapshot 与行身份，再构造逐行补丁。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn stage_lines(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    lines: &[DiffLineSelection],
    snapshot: &str,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    stage_lines_with_options(
        backend,
        path,
        relative,
        original,
        staged,
        lines,
        snapshot,
        generation,
        request_id,
        3,
        crate::model::DiffAlgorithm::Myers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn stage_lines_with_options(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    lines: &[DiffLineSelection],
    snapshot: &str,
    generation: u64,
    request_id: u64,
    context: u32,
    algorithm: crate::model::DiffAlgorithm,
) -> Result<StatusSnapshot, AppError> {
    if lines.is_empty() {
        return Err(AppError::new(
            "empty_lines",
            "没有选中的行，未修改暂存区。",
        ));
    }
    stage_patch(
        backend,
        path,
        relative,
        original,
        staged,
        snapshot,
        generation,
        request_id,
        context,
        algorithm,
        |parsed| build_line_patch(parsed, lines, staged),
    )
    .await
}

#[allow(dead_code, clippy::too_many_arguments)]
pub async fn stage_hunks(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    hunks: &[u32],
    snapshot: &str,
    generation: u64,
    request_id: u64,
) -> Result<StatusSnapshot, AppError> {
    stage_hunks_with_options(
        backend,
        path,
        relative,
        original,
        staged,
        hunks,
        snapshot,
        generation,
        request_id,
        3,
        crate::model::DiffAlgorithm::Myers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn stage_hunks_with_options(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    hunks: &[u32],
    snapshot: &str,
    generation: u64,
    request_id: u64,
    context: u32,
    algorithm: crate::model::DiffAlgorithm,
) -> Result<StatusSnapshot, AppError> {
    stage_patch(
        backend,
        path,
        relative,
        original,
        staged,
        snapshot,
        generation,
        request_id,
        context,
        algorithm,
        |parsed| {
            if parsed.binary || parsed.undecodable {
                return Err(AppError::new(
                    "not_text",
                    "二进制或无法解码的文件不能按代码块暂存。可以暂存整个文件。",
                ));
            }
            build_patch(parsed, hunks)
        },
    )
    .await
}

/// 按块与按行共用的写入顺序：写锁 → index.lock → 重新读取未过滤差异 → snapshot 校验 →
/// 构造补丁 → apply --cached --check → 实际 apply → 刷新 generation。
/// 补丁构造（含行身份校验）由调用方传入，失败时什么都不写。
#[allow(clippy::too_many_arguments)]
async fn stage_patch<F>(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    snapshot: &str,
    generation: u64,
    request_id: u64,
    context: u32,
    algorithm: crate::model::DiffAlgorithm,
    build: F,
) -> Result<StatusSnapshot, AppError>
where
    F: FnOnce(&crate::git::patch::ParsedDiff) -> Result<Vec<u8>, AppError>,
{
    let context = context.clamp(0, FULL_FILE_CONTEXT);
    if context >= FULL_FILE_CONTEXT {
        return Err(AppError::new(
            "full_file_patch_unsupported",
            "完整文件模式下不支持按块或按行暂存。请退出完整文件模式后重试。",
        ));
    }
    if snapshot.is_empty() {
        return Err(AppError::new(
            "invalid_snapshot",
            "缺少差异快照，未修改暂存区。",
        ));
    }
    let root = canonical_existing(&validate_input_path(path)?)?;
    let relative_path = repo_file(relative)?;
    let original_path = match original {
        Some(value) if !value.is_empty() => Some(repo_file(value)?),
        _ => None,
    };
    let git = require_git(backend).await?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    if let Err(error) = ensure_no_index_lock(&root) {
        return Err(finish_error(guard, error));
    }
    let untracked = if staged {
        false
    } else {
        match untracked_in_guard(&mut guard, &git.path, &root, &relative_path).await {
            Ok(value) => value,
            Err(error) => return Err(finish_error(guard, error)),
        }
    };
    let paths = diff_paths(&relative_path, original_path.as_ref());
    let (program, args) = crate::git::command::file_diff_command_with_context(
        &git.path, &root, &paths, staged, false, untracked, context, false, algorithm,
    );
    let diff = match guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: true,
            output_limit: Some(capture_limit(backend)),
            writes: false,
        })
        .await
    {
        Ok(diff) => diff,
        Err(error) => return Err(finish_error(guard, error)),
    };
    if fatal_git(&diff) {
        return Err(finish_error(
            guard,
            git_failure("diff_failed", &diff, "无法核对差异，未修改暂存区。"),
        ));
    }
    let raw = first_file_diff(&diff.stdout);
    let truncated = diff.stdout_truncated || raw.len() != diff.stdout.len();
    let parsed = match parse_diff(raw, truncated) {
        Ok(parsed) => parsed,
        Err(error) => return Err(finish_error(guard, error)),
    };
    let token = snapshot_token(raw, parsed.truncated, relative, staged);
    if token != snapshot {
        return Err(finish_error(
            guard,
            AppError::new(
                "stale_patch",
                "差异已变化，未应用过期的代码块。请查看刷新后的内容。",
            ),
        ));
    }
    if parsed.binary || parsed.undecodable {
        return Err(finish_error(
            guard,
            AppError::new(
                "not_text",
                "二进制或无法解码的文件不能按代码块暂存。可以暂存整个文件。",
            ),
        ));
    }
    let patch = match build(&parsed) {
        Ok(patch) => patch,
        Err(error) => return Err(finish_error(guard, error)),
    };
    let (check_program, check_args) = apply_cached_command(&git.path, &root, staged, true);
    let check = match guard
        .run(CommandSpec {
            program: check_program,
            args: check_args,
            stdin: Some(patch.clone()),
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await
    {
        Ok(check) => check,
        Err(error) => return Err(finish_error(guard, error)),
    };
    if check.exit_code != 0 {
        return Err(finish_error(
            guard,
            classify_write(
                "apply_failed",
                &check,
                "代码块与当前索引不一致，未修改暂存区。",
            ),
        ));
    }
    let (apply_program, apply_args) = apply_cached_command(&git.path, &root, staged, false);
    let applied = match guard
        .run(CommandSpec {
            program: apply_program,
            args: apply_args,
            stdin: Some(patch),
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await
    {
        Ok(applied) => applied,
        Err(error) => return Err(finish_error(guard, error)),
    };
    if applied.exit_code != 0 {
        return Err(finish_error(
            guard,
            classify_write("apply_failed", &applied, "代码块没有写入暂存区。"),
        ));
    }
    let generation = guard.finish();
    settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)
}

/// 按段展开单文件差异的只读上下文行（1 起算）。
/// 未暂存读取工作区（文件已删时退回索引），已暂存读取索引（索引已删时退回 HEAD），
/// 严守仓库路径边界、大小预算与 generation 校验，不改动原始差异快照与块索引。
#[allow(clippy::too_many_arguments)]
pub async fn diff_context_lines(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    start_line: u32,
    count: u32,
    generation: u64,
    request_id: u64,
) -> Result<DiffContextSlice, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    let relative_path = repo_file(relative)?;
    let original_path = match original {
        Some(value) if !value.is_empty() => Some(repo_file(value)?),
        _ => None,
    };
    let git = require_git(backend).await?;
    let key = repo_key(&root);
    let start = start_line.max(1);
    let limit = count.min(500) as usize;
    let old_relative = original_path
        .as_ref()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| relative.to_string());

    let bytes = backend
        .scheduler
        .read_session(&key, request_id, generation, |_| async {
            if staged {
                match read_blob_bounded(
                    backend,
                    &git.path,
                    &root,
                    &key,
                    generation,
                    &format!(":{relative}"),
                )
                .await
                {
                    Ok(bytes) => Ok(bytes),
                    Err(primary) => {
                        if primary.code == "context_too_large" || primary.code == "stale" {
                            return Err(primary);
                        }
                        read_blob_bounded(
                            backend,
                            &git.path,
                            &root,
                            &key,
                            generation,
                            &format!("HEAD:{old_relative}"),
                        )
                        .await
                    }
                }
            } else {
                let full = root.join(&relative_path);
                if full.exists() {
                    let canonical = canonical_existing(&full).map_err(|_| {
                        AppError::new("context_unavailable", "无法读取该文件的上下文行。")
                    })?;
                    if !canonical.starts_with(&root) || !canonical.is_file() {
                        return Err(AppError::new(
                            "context_unavailable",
                            "路径超出仓库边界或不是普通文件，无法展开上下文行。",
                        ));
                    }
                    let meta = fs::metadata(&canonical).map_err(|_| {
                        AppError::new("context_unavailable", "无法读取文件信息，未展开上下文。")
                    })?;
                    if meta.len() > DIFF_PREVIEW_BYTES as u64 {
                        return Err(AppError::new(
                            "context_too_large",
                            "文件过大，无法展开更多上下文行。",
                        ));
                    }
                    fs::read(&canonical).map_err(|_| {
                        AppError::new("context_unavailable", "无法读取文件内容，未展开上下文。")
                    })
                } else {
                    read_blob_bounded(
                        backend,
                        &git.path,
                        &root,
                        &key,
                        generation,
                        &format!(":{relative}"),
                    )
                    .await
                }
            }
        })
        .await?;

    if bytes.contains(&0) {
        return Err(AppError::new("not_text", "二进制文件不支持展开上下文行。"));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| AppError::new("not_text", "文件不是 UTF-8 文本，无法展开上下文行。"))?;
    let all_lines: Vec<&str> = text.lines().collect();
    let total_lines = u32::try_from(all_lines.len()).unwrap_or(u32::MAX);
    let start_idx = (start.saturating_sub(1) as usize).min(all_lines.len());
    let end_idx = start_idx.saturating_add(limit).min(all_lines.len());
    let lines = all_lines[start_idx..end_idx]
        .iter()
        .map(|line| (*line).to_string())
        .collect();
    Ok(DiffContextSlice {
        generation,
        path: relative.to_string(),
        staged,
        start_line: start,
        total_lines,
        lines,
    })
}

async fn read_blob_bounded(
    backend: &crate::git::ops::Backend,
    git: &Path,
    root: &Path,
    key: &str,
    generation: u64,
    object_spec: &str,
) -> Result<Vec<u8>, AppError> {
    let (program, args) = cat_blob_command(git, root, object_spec);
    let scheduled = backend
        .scheduler
        .execute(crate::git::schedule::GitJob {
            repo_key: key.to_string(),
            kind: JobKind::Read,
            request_id: internal_request_id(),
            generation,
            program,
            args,
            stdin: None,
            truncate_stdout: true,
            output_limit: Some(DIFF_PREVIEW_BYTES),
            env: Vec::new(),
        })
        .await?;
    if scheduled.output.exit_code != 0 {
        return Err(git_failure(
            "context_unavailable",
            &scheduled.output,
            "无法读取该文件的上下文行。",
        ));
    }
    if scheduled.output.stdout_truncated {
        return Err(AppError::new(
            "context_too_large",
            "文件过大，无法展开更多上下文行。",
        ));
    }
    Ok(scheduled.output.stdout)
}

/// Keep the snapshot wire format and bind recovery to this exact discard.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardPatchResult {
    #[serde(flatten)]
    pub snapshot: StatusSnapshot,
    pub backup_id: Option<String>,
    pub backup_skipped: Vec<String>,
}

/// 按块放弃未暂存的已跟踪文本改动（直接逆向应用补丁到工作区）。
/// 拒绝 staged、untracked、binary、truncated 或过期的 snapshot。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn discard_hunks(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    hunks: &[u32],
    snapshot: &str,
    generation: u64,
    request_id: u64,
) -> Result<DiscardPatchResult, AppError> {
    discard_hunks_with_options(
        backend,
        path,
        relative,
        original,
        staged,
        hunks,
        snapshot,
        generation,
        request_id,
        3,
        crate::model::DiffAlgorithm::Myers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn discard_hunks_with_options(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    hunks: &[u32],
    snapshot: &str,
    generation: u64,
    request_id: u64,
    context: u32,
    algorithm: crate::model::DiffAlgorithm,
) -> Result<DiscardPatchResult, AppError> {
    if hunks.is_empty() {
        return Err(AppError::new(
            "empty_hunks",
            "没有选中的代码块，未修改工作区。",
        ));
    }
    discard_patch(
        backend,
        path,
        relative,
        original,
        staged,
        snapshot,
        generation,
        request_id,
        context,
        algorithm,
        |parsed| build_patch(parsed, hunks),
    )
    .await
}

/// 按行放弃未暂存的已跟踪文本改动（直接逆向应用逐行补丁到工作区）。
/// 拒绝 staged、untracked、binary、truncated 或过期的 snapshot。
#[allow(dead_code, clippy::too_many_arguments)]
pub async fn discard_lines(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    lines: &[DiffLineSelection],
    snapshot: &str,
    generation: u64,
    request_id: u64,
) -> Result<DiscardPatchResult, AppError> {
    discard_lines_with_options(
        backend,
        path,
        relative,
        original,
        staged,
        lines,
        snapshot,
        generation,
        request_id,
        3,
        crate::model::DiffAlgorithm::Myers,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn discard_lines_with_options(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    lines: &[DiffLineSelection],
    snapshot: &str,
    generation: u64,
    request_id: u64,
    context: u32,
    algorithm: crate::model::DiffAlgorithm,
) -> Result<DiscardPatchResult, AppError> {
    if lines.is_empty() {
        return Err(AppError::new(
            "empty_lines",
            "没有选中的行，未修改工作区。",
        ));
    }
    discard_patch(
        backend,
        path,
        relative,
        original,
        staged,
        snapshot,
        generation,
        request_id,
        context,
        algorithm,
        |parsed| build_line_patch(parsed, lines, true),
    )
    .await
}

/// 按块与按行放弃共用的写锁序列：拒绝 staged → 写锁 → index.lock → 拒绝 untracked →
/// 重读未过滤差异 → 校验 snapshot → 拒绝 binary/truncated → 构造补丁 →
/// `git apply --reverse --check` → `git apply --reverse` → 刷新 generation。
#[allow(clippy::too_many_arguments)]
async fn discard_patch<F>(
    backend: &crate::git::ops::Backend,
    path: &str,
    relative: &str,
    original: Option<&str>,
    staged: bool,
    snapshot: &str,
    generation: u64,
    request_id: u64,
    context: u32,
    algorithm: crate::model::DiffAlgorithm,
    build: F,
) -> Result<DiscardPatchResult, AppError>
where
    F: FnOnce(&crate::git::patch::ParsedDiff) -> Result<Vec<u8>, AppError>,
{
    let context = context.clamp(0, FULL_FILE_CONTEXT);
    if context >= FULL_FILE_CONTEXT {
        return Err(AppError::new(
            "full_file_patch_unsupported",
            "完整文件模式下不支持按块或按行放弃。请退出完整文件模式后重试。",
        ));
    }
    if staged {
        return Err(AppError::new(
            "discard_staged_unsupported",
            "已暂存的改动不能直接按块或按行放弃。请先取消暂存，或直接放弃整个文件。",
        ));
    }
    if snapshot.is_empty() {
        return Err(AppError::new(
            "invalid_snapshot",
            "缺少差异快照，未修改工作区。",
        ));
    }
    let root = canonical_existing(&validate_input_path(path)?)?;
    let relative_path = repo_file(relative)?;
    let original_path = match original {
        Some(value) if !value.is_empty() => Some(repo_file(value)?),
        _ => None,
    };
    let git = require_git(backend).await?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    if let Err(error) = ensure_no_index_lock(&root) {
        return Err(finish_error(guard, error));
    }
    let untracked = match untracked_in_guard(&mut guard, &git.path, &root, &relative_path).await {
        Ok(value) => value,
        Err(error) => return Err(finish_error(guard, error)),
    };
    if untracked {
        return Err(finish_error(
            guard,
            AppError::new(
                "discard_untracked_unsupported",
                "未跟踪的文件不能按块或按行放弃。请使用整文件放弃删除该文件。",
            ),
        ));
    }
    let paths = diff_paths(&relative_path, original_path.as_ref());
    let (program, args) = crate::git::command::file_diff_command_with_context(
        &git.path, &root, &paths, false, false, false, context, false, algorithm,
    );
    let diff = match guard
        .run(CommandSpec {
            program,
            args,
            stdin: None,
            truncate_stdout: true,
            output_limit: Some(capture_limit(backend)),
            writes: false,
        })
        .await
    {
        Ok(diff) => diff,
        Err(error) => return Err(finish_error(guard, error)),
    };
    if fatal_git(&diff) {
        return Err(finish_error(
            guard,
            git_failure("diff_failed", &diff, "无法核对差异，未修改工作区。"),
        ));
    }
    let raw = first_file_diff(&diff.stdout);
    let truncated = diff.stdout_truncated || raw.len() != diff.stdout.len();
    let parsed = match parse_diff(raw, truncated) {
        Ok(parsed) => parsed,
        Err(error) => return Err(finish_error(guard, error)),
    };
    let token = snapshot_token(raw, parsed.truncated, relative, false);
    if token != snapshot {
        return Err(finish_error(
            guard,
            AppError::new(
                "stale_patch",
                "差异已变化，未放弃过期的改动。请查看刷新后的内容。",
            ),
        ));
    }
    if parsed.binary || parsed.undecodable {
        return Err(finish_error(
            guard,
            AppError::new(
                "not_text",
                "二进制或无法解码的文件不能按块或按行放弃。",
            ),
        ));
    }
    if parsed.truncated {
        return Err(finish_error(
            guard,
            AppError::new(
                "truncated_diff",
                "差异超过预览上限，不能按块或按行放弃。请放弃整个文件。",
            ),
        ));
    }
    let patch = match build(&parsed) {
        Ok(patch) => patch,
        Err(error) => return Err(finish_error(guard, error)),
    };
    let (check_program, check_args) = apply_worktree_command(&git.path, &root, true, true);
    let check = match guard
        .run(CommandSpec {
            program: check_program,
            args: check_args,
            stdin: Some(patch.clone()),
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await
    {
        Ok(check) => check,
        Err(error) => return Err(finish_error(guard, error)),
    };
    if check.exit_code != 0 {
        return Err(finish_error(
            guard,
            classify_write(
                "apply_failed",
                &check,
                "所选改动与当前工作区不一致，未修改工作区。",
            ),
        ));
    }
    // R17：同一写锁内、反向应用之前备份该文件；备份失败则不放弃。
    let targets = [crate::git::discard_backup::BackupTarget::new(relative, false)];
    let pending = match crate::git::discard_backup::begin_in_guard(
        &mut guard, &git.path, &root, &targets,
    )
    .await
    {
        Ok(pending) => pending,
        Err(error) => return Err(finish_error(guard, error)),
    };
    let (apply_program, apply_args) = apply_worktree_command(&git.path, &root, true, false);
    let applied = guard
        .run(CommandSpec {
            program: apply_program,
            args: apply_args,
            stdin: Some(patch),
            truncate_stdout: false,
            output_limit: None,
            writes: true,
        })
        .await;
    // 无论成功与否都记下放弃后的状态；未改动时清单会被删除。
    let backup_skipped = pending.skipped().to_vec();
    let backup_id =
        crate::git::discard_backup::finish_in_guard(&mut guard, &git.path, &root, pending).await;
    let applied = match applied {
        Ok(applied) => applied,
        Err(error) => return Err(finish_error(guard, error)),
    };
    if applied.exit_code != 0 {
        return Err(finish_error(
            guard,
            classify_write("apply_failed", &applied, "未能放弃所选改动，请刷新后确认工作区。"),
        ));
    }
    let generation = guard.finish();
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    Ok(DiscardPatchResult {
        snapshot,
        backup_id,
        backup_skipped,
    })
}

pub async fn commit_index(
    backend: &crate::git::ops::Backend,
    path: &str,
    message: &str,
    generation: u64,
    request_id: u64,
) -> Result<CommitResult, AppError> {
    commit_index_with_options(
        backend,
        path,
        message,
        &CommitOptions::default(),
        generation,
        request_id,
    )
    .await
}

/// R4：支持 `--signoff`、`-S`/`--no-gpg-sign`、`--allow-empty`、`--no-verify` 的提交写入。
#[allow(dead_code)]
pub async fn commit_index_with_options(
    backend: &crate::git::ops::Backend,
    path: &str,
    message: &str,
    options: &CommitOptions,
    generation: u64,
    request_id: u64,
) -> Result<CommitResult, AppError> {
    if message.trim().is_empty() {
        return Err(AppError::new(
            "empty_message",
            "请先填写提交说明。说明草稿和暂存区都未改动。",
        ));
    }
    if message.chars().count() > MAX_DRAFT_CHARS {
        return Err(AppError::new(
            "message_too_large",
            "提交说明过长，未创建提交。说明草稿和暂存区都未改动。",
        ));
    }
    reject_secret_draft(message)?;
    let root = canonical_existing(&validate_input_path(path)?)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let status = read_status(backend, &root, generation, request_id).await?;
    if status.files.iter().any(|file| file.unmerged) {
        return Err(AppError::new(
            "unmerged",
            "还有未解决的冲突，不能创建提交。说明和暂存区都未改动。",
        ));
    }
    let files: Vec<String> = status
        .files
        .iter()
        .filter(|file| file.staged != crate::model::ChangeKind::None)
        .map(|file| file.path.clone())
        .collect();
    if files.is_empty() && !options.allow_empty {
        return Err(AppError::new(
            "empty_index",
            "暂存区是空的，没有可以提交的内容。说明草稿未改动。",
        ));
    }
    ensure_identity(backend, &git.path, &root, status.generation).await?;
    ensure_no_index_lock(&root)?;
    let (program, args) = commit_command_with_options(&git.path, &root, message, options);
    let scheduled = run_git(
        backend,
        &repo_key(&root),
        JobKind::Write,
        internal_request_id(),
        program,
        args,
        Some(status.generation),
    )
    .await?;
    if scheduled.output.exit_code != 0 {
        return Err(
            classify_commit_with_options(&root, &scheduled.output, options.no_verify)
                .with_generation(scheduled.generation),
        );
    }
    let _ = backend.store.save_draft(&repo_key(&root), "");
    let head = settle_read!(backend, &root, scheduled.generation, |current| {
        let (head_program, head_args) = head_command(&git.path, &root);
        run_git(
            backend,
            &repo_key(&root),
            JobKind::Read,
            internal_request_id(),
            head_program,
            head_args,
            Some(current),
        )
        .await
    })
    .map_err(AppError::after_unconfirmed_write)?;
    if head.output.exit_code != 0 {
        return Err(git_failure(
            "commit_unverified",
            &head.output,
            "提交命令已返回，但无法确认新的提交。请刷新后查看历史，不要重复提交。",
        )
        .with_generation(head.generation)
        .after_unconfirmed_write());
    }
    let oid = String::from_utf8_lossy(&head.output.stdout)
        .trim()
        .to_string();
    let snapshot = settle_read!(backend, &root, head.generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)
    .map_err(AppError::after_unconfirmed_write)?;
    let branch = snapshot
        .branch
        .name
        .clone()
        .unwrap_or_else(|| "当前 HEAD".to_string());
    let summary = if files.is_empty() {
        format!("已在 {branch} 创建空提交，没有推送。")
    } else {
        format!(
            "已在 {branch} 创建本地提交，包含 {} 个文件，没有推送。",
            files.len()
        )
    };
    Ok(CommitResult {
        oid,
        generation: snapshot.generation,
        branch,
        summary,
        files,
        pushed: false,
        snapshot,
    })
}

/// 差异是否按二进制处理：解析出二进制、无法解码，或 numstat 两侧都是 `-`。
pub(crate) fn diff_is_binary(parsed: &crate::git::patch::ParsedDiff, counts: Option<(Option<u64>, Option<u64>)>) -> bool {
    parsed.binary || parsed.undecodable || counts == Some((None, None))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn response_from_diff(
    generation: u64,
    relative: &str,
    staged: bool,
    parsed: &crate::git::patch::ParsedDiff,
    raw: &[u8],
    counts: Option<(Option<u64>, Option<u64>)>,
    sizes: (Option<u64>, Option<u64>),
    offset: u32,
    limit: u32,
) -> Result<DiffResponse, AppError> {
    let binary = diff_is_binary(parsed, counts);
    let additions = counts
        .and_then(|(added, _)| added)
        .unwrap_or(parsed.additions);
    let deletions = counts
        .and_then(|(_, deleted)| deleted)
        .unwrap_or(parsed.deletions);
    let snapshot = snapshot_token(raw, parsed.truncated, relative, staged);
    let submodule = crate::git::submodule::submodule_diff(raw);
    if binary {
        let summary = if parsed.undecodable {
            "差异无法按文本解码，没有文本预览。".to_string()
        } else {
            crate::git::sizes::binary_summary(sizes.0, sizes.1)
        };
        return Ok(DiffResponse {
            preview: None,
            document: None,
            generation,
            path: relative.to_string(),
            staged,
            binary: true,
            text: None,
            summary,
            additions: 0,
            deletions: 0,
            complete: true,
            truncated: false,
            snapshot,
            hunks: Vec::new(),
            lines: Vec::new(),
            offset: 0,
            total_lines: 0,
            old_size: sizes.0,
            new_size: sizes.1,
            submodule,
        });
    }
    let (lines, hunks, total_lines) = view_lines(parsed, offset, limit);
    let summary = if let Some(change) = &submodule {
        crate::git::submodule::submodule_summary(change)
    } else if parsed.hunks.is_empty() && parsed.preamble.contains("rename ") {
        "这是重命名，没有行级文本差异。".to_string()
    } else if parsed.hunks.is_empty() && parsed.preamble.trim().is_empty() {
        "没有文本差异。".to_string()
    } else if parsed.truncated {
        format!(
            "差异超过预览上限，新增约 {additions} 行，删除约 {deletions} 行。截断的代码块不能部分暂存。"
        )
    } else {
        format!("新增 {additions} 行，删除 {deletions} 行。")
    };
    let text = if !parsed.truncated && offset == 0 && raw.len() <= 64 * 1024 {
        Some(String::from_utf8_lossy(raw).into_owned())
    } else {
        None
    };
    Ok(DiffResponse {
        preview: None,
        document: None,
        generation,
        path: relative.to_string(),
        staged,
        binary: false,
        text,
        summary,
        additions,
        deletions,
        complete: !parsed.truncated,
        truncated: parsed.truncated,
        snapshot,
        hunks,
        lines,
        offset: offset.min(total_lines),
        total_lines,
        old_size: None,
        new_size: None,
        submodule,
    })
}

#[allow(clippy::too_many_arguments)]
async fn numstat_counts(
    backend: &crate::git::ops::Backend,
    git: &Path,
    root: &Path,
    paths: &[PathBuf],
    staged: bool,
    untracked: bool,
    generation: u64,
    request_id: u64,
) -> Result<Option<(Option<u64>, Option<u64>)>, AppError> {
    let (program, args) = file_diff_command(git, root, paths, staged, true, untracked);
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
    if fatal_git(&scheduled.output) {
        return Ok(None);
    }
    Ok(parse_numstat(&scheduled.output.stdout))
}

async fn is_untracked(
    backend: &crate::git::ops::Backend,
    git: &Path,
    root: &Path,
    relative: &Path,
    generation: u64,
    request_id: u64,
) -> Result<bool, AppError> {
    let (program, args) = ls_files_command(git, root, relative);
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
    if scheduled.output.exit_code != 0 {
        return Err(git_failure(
            "diff_failed",
            &scheduled.output,
            "无法确认文件是否已跟踪，未修改仓库。",
        ));
    }
    Ok(scheduled.output.stdout.is_empty() && root.join(relative).is_file())
}

async fn untracked_in_guard<R: crate::git::runner::ProcessRunner>(
    guard: &mut WriteGuard<'_, R>,
    git: &Path,
    root: &Path,
    relative: &Path,
) -> Result<bool, AppError> {
    let (program, args) = ls_files_command(git, root, relative);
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
            "diff_failed",
            &output,
            "无法确认文件是否已跟踪，未修改暂存区。",
        ));
    }
    Ok(output.stdout.is_empty() && root.join(relative).is_file())
}

async fn ensure_identity(
    backend: &crate::git::ops::Backend,
    git: &Path,
    root: &Path,
    generation: u64,
) -> Result<(), AppError> {
    for variable in ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] {
        let (program, args) = identity_command(git, root, variable);
        let scheduled = run_git(
            backend,
            &repo_key(root),
            JobKind::Read,
            internal_request_id(),
            program,
            args,
            Some(generation),
        )
        .await?;
        let detail = command_text(&scheduled.output);
        if scheduled.output.exit_code != 0 || is_identity_error(&detail) {
            return Err(identity_error(&detail));
        }
    }
    Ok(())
}

async fn read_status(
    backend: &crate::git::ops::Backend,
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

fn validate_paths(paths: &[String]) -> Result<Vec<String>, AppError> {
    if paths.is_empty() {
        return Err(AppError::new(
            "empty_paths",
            "没有选中的文件，未修改暂存区。",
        ));
    }
    if paths.len() > MAX_PATHS {
        return Err(AppError::new(
            "too_many_paths",
            "一次选择的文件过多，未修改暂存区。",
        ));
    }
    let mut clean = Vec::with_capacity(paths.len());
    for path in paths {
        let relative = repo_file(path)?;
        clean.push(relative.to_string_lossy().into_owned());
    }
    Ok(clean)
}

fn repo_file(path: &str) -> Result<PathBuf, AppError> {
    let relative = safe_relative(path)?;
    if relative
        .components()
        .any(|component| component.as_os_str() == ".git")
    {
        return Err(AppError::new(
            "invalid_path",
            "不能把 .git 当作普通文件暂存。",
        ));
    }
    Ok(relative)
}

fn diff_paths(relative: &Path, original: Option<&PathBuf>) -> Vec<PathBuf> {
    let mut paths = vec![relative.to_path_buf()];
    if let Some(original) = original {
        if original != relative {
            paths.push(original.clone());
        }
    }
    paths
}

fn nul_pathspecs(paths: &[PathBuf]) -> Vec<u8> {
    let mut stdin = Vec::new();
    for path in paths {
        let text = path.to_string_lossy();
        let normalized = text.replace('\\', "/");
        stdin.extend_from_slice(normalized.as_bytes());
        stdin.push(0);
    }
    stdin
}

fn status_index(status: &StatusSnapshot) -> HashMap<&str, Vec<&FileChange>> {
    let mut by_path: HashMap<&str, Vec<&FileChange>> = HashMap::with_capacity(status.files.len() * 2);
    for file in &status.files {
        by_path.entry(file.path.as_str()).or_default().push(file);
        if let Some(original) = file.original_path.as_deref() {
            by_path.entry(original).or_default().push(file);
        }
    }
    by_path
}

fn expand_paths(status: &StatusSnapshot, requested: &[String]) -> Vec<PathBuf> {
    let by_path = status_index(status);
    let mut seen = HashSet::with_capacity(requested.len());
    let mut paths = Vec::with_capacity(requested.len());
    for path in requested {
        if let Some(files) = by_path.get(path.as_str()) {
            for file in files {
                push_unique(&mut seen, &mut paths, PathBuf::from(&file.path));
                if let Some(original) = &file.original_path {
                    push_unique(&mut seen, &mut paths, PathBuf::from(original));
                }
            }
        } else {
            push_unique(&mut seen, &mut paths, PathBuf::from(path));
        }
    }
    paths
}

/// 暂存专用目标展开：已在暂存区且无工作区未暂存/未跟踪改动的条目（例如已暂存的删除文件）跳过，
/// 其余（有工作区改动、未跟踪、或不在状态列表中的路径）原样展开交给 `git add`。
fn expand_stage_targets(status: &StatusSnapshot, requested: &[String]) -> Vec<PathBuf> {
    let by_path = status_index(status);
    let mut seen = HashSet::with_capacity(requested.len());
    let mut paths = Vec::with_capacity(requested.len());
    for path in requested {
        if let Some(files) = by_path.get(path.as_str()) {
            for file in files {
                let needs_stage = file.untracked || file.unstaged != crate::model::ChangeKind::None;
                if !needs_stage && file.staged != crate::model::ChangeKind::None {
                    continue;
                }
                push_unique(&mut seen, &mut paths, PathBuf::from(&file.path));
                if let Some(original) = &file.original_path {
                    push_unique(&mut seen, &mut paths, PathBuf::from(original));
                }
            }
        } else {
            push_unique(&mut seen, &mut paths, PathBuf::from(path));
        }
    }
    paths
}

fn push_unique(seen: &mut HashSet<PathBuf>, paths: &mut Vec<PathBuf>, path: PathBuf) {
    if seen.insert(path.clone()) {
        paths.push(path);
    }
}

fn reject_unmerged(status: &StatusSnapshot, requested: &[String]) -> Result<(), AppError> {
    let blocked = status
        .files
        .iter()
        .any(|file| file.unmerged && path_selected(file, requested));
    if blocked {
        Err(AppError::new(
            "unmerged",
            "冲突文件需要在合并流程里处理，这次没有改动暂存区。",
        ))
    } else {
        Ok(())
    }
}

fn path_selected(file: &FileChange, requested: &[String]) -> bool {
    requested
        .iter()
        .any(|path| path == &file.path || file.original_path.as_deref() == Some(path))
}

fn ensure_no_index_lock(root: &Path) -> Result<(), AppError> {
    let git_dir = root.join(".git");
    if git_dir.is_dir() && git_dir.join("index.lock").exists() {
        return Err(AppError::new(
            "index_lock",
            "索引锁仍在，可能有另一个 Git 进程正在写入。未删除该锁，也没有改动暂存区。",
        ));
    }
    Ok(())
}

fn capture_limit(backend: &crate::git::ops::Backend) -> usize {
    backend.runner.output_limit.min(DIFF_PREVIEW_BYTES)
}

fn finish_error<R: crate::git::runner::ProcessRunner>(
    guard: WriteGuard<'_, R>,
    error: AppError,
) -> AppError {
    let generation = guard.finish();
    if error.generation.is_none() {
        error.with_generation(generation)
    } else {
        error
    }
}

fn fatal_git(output: &ProcessOutput) -> bool {
    if output.stdout_truncated {
        return false;
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
    output.exit_code > 1 && stderr.contains("fatal")
}

fn command_text(output: &ProcessOutput) -> String {
    format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    )
}

fn classify_write(code: &str, output: &ProcessOutput, fallback: &str) -> AppError {
    let detail = command_text(output);
    if is_index_lock(&detail) {
        return AppError::new(
            "index_lock",
            "索引锁仍在，可能有另一个 Git 进程正在写入。未删除该锁，也没有改动暂存区。",
        );
    }
    git_failure(code, output, fallback)
}

fn classify_commit_with_options(
    root: &Path,
    output: &ProcessOutput,
    no_verify: bool,
) -> AppError {
    let detail = redact_error_text(command_text(output).trim());
    if is_identity_error(&detail) {
        return identity_error(&detail);
    }
    if is_index_lock(&detail) {
        return AppError::new(
            "index_lock",
            "索引锁仍在，提交没有创建。未删除该锁。说明和暂存区都还保留。",
        );
    }
    if is_signing_failure(&detail) {
        return signing_error(&detail, "说明和已暂存内容都还保留。");
    }
    // 启用 `--no-verify` 时 Git 已跳过 pre-commit/commit-msg，绝不能因钩子文件存在而误判为 hook_rejected。
    let hook = !no_verify
        && (detail.to_ascii_lowercase().contains("hook")
            || hook_executable(root, "pre-commit")
            || hook_executable(root, "commit-msg"));
    if hook {
        let reason = if detail.is_empty() {
            "提交钩子拒绝了这次提交。".to_string()
        } else {
            format!("提交钩子拒绝了这次提交。{detail}")
        };
        return AppError::new(
            "hook_rejected",
            format!("{reason} 说明和已暂存内容都还保留。"),
        );
    }
    let reason = if detail.is_empty() {
        "提交没有完成。".to_string()
    } else {
        format!("提交没有完成。{detail}")
    };
    AppError::new(
        "commit_failed",
        format!("{reason} 说明和已暂存内容都还保留。"),
    )
}

/// 修订提交失败的分类。与普通提交共用身份、索引锁和钩子判定，但提示保留修订草稿。
pub(crate) fn classify_amend(root: &Path, output: &ProcessOutput) -> AppError {
    let detail = redact_error_text(command_text(output).trim());
    if is_identity_error(&detail) {
        let base = "缺少提交身份。请配置 user.name 与 user.email 后再试。修订草稿和暂存区都还保留。";
        return if detail.is_empty() {
            AppError::new("identity_missing", base)
        } else {
            AppError::new("identity_missing", format!("{base} {detail}"))
        };
    }
    if is_index_lock(&detail) {
        return AppError::new(
            "index_lock",
            "索引锁仍在，修订没有创建。未删除该锁。修订草稿和暂存区都还保留。",
        );
    }
    if is_signing_failure(&detail) {
        return signing_error(&detail, "修订草稿和暂存区都还保留。");
    }
    let hook = detail.to_ascii_lowercase().contains("hook")
        || hook_executable(root, "pre-commit")
        || hook_executable(root, "commit-msg");
    if hook {
        let reason = if detail.is_empty() {
            "提交钩子拒绝了这次修订。".to_string()
        } else {
            format!("提交钩子拒绝了这次修订。{detail}")
        };
        return AppError::new(
            "hook_rejected",
            format!("{reason} 修订草稿和暂存区都还保留。"),
        );
    }
    let reason = if detail.is_empty() {
        "修订没有完成。".to_string()
    } else {
        format!("修订没有完成。{detail}")
    };
    AppError::new(
        "commit_failed",
        format!("{reason} 修订草稿和暂存区都还保留。"),
    )
}

/// 提交签名失败：commit.gpgsign 打开后签名程序缺失、密钥不可用或签名被拒。
/// Git 在钩子通过之后才签名，所以要先于钩子判定，避免把签名失败说成钩子拒绝。
pub(crate) fn is_signing_failure(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    let write_failed = lower.contains("failed to write commit object")
        || detail.contains("无法写提交对象")
        || lower.contains("unable to sign the tag")
        || lower.contains("failed to sign the tag");
    lower.contains("gpg failed to sign")
        || lower.contains("failed to sign the data")
        || lower.contains("unable to sign the tag")
        || lower.contains("failed to sign the tag")
        || lower.contains("couldn't load public key")
        || lower.contains("user.signingkey")
        || lower.contains("signing key")
        || lower.contains("ssh-keygen")
        || detail.contains("无法为数据签名")
        || detail.contains("无法对标签签名")
        || (write_failed
            && (lower.contains("gpg")
                || lower.contains("sign")
                || detail.contains("签名")
                || lower.contains("cannot exec")
                || lower.contains("cannot run")))
}

pub(crate) fn signing_error(detail: &str, kept: &str) -> AppError {
    let base = format!(
        "提交签名失败，没有创建提交。请检查 commit.gpgsign、gpg.format、gpg.program 与 user.signingkey 配置，或在 Git 配置里关闭提交签名。{kept}"
    );
    let detail = redact_error_text(detail.trim());
    if detail.is_empty() {
        AppError::new("signing_failed", base)
    } else {
        AppError::new("signing_failed", format!("{base} {detail}"))
    }
}

fn identity_error(detail: &str) -> AppError {
    let detail = redact_error_text(detail.trim());
    let base = "缺少提交身份。请配置 user.name 与 user.email 后再试。说明和已暂存内容都还保留。";
    if detail.is_empty() {
        AppError::new("identity_missing", base)
    } else {
        AppError::new("identity_missing", format!("{base} {detail}"))
    }
}

fn is_identity_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("author identity unknown")
        || lower.contains("committer identity unknown")
        || lower.contains("empty ident")
        || lower.contains("no email was given")
        || lower.contains("unable to auto-detect email")
        || text.contains("作者身份未知")
        || text.contains("提交者身份未知")
        || text.contains("未提供邮件地址")
}

fn is_index_lock(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("index.lock") || lower.contains("another git process")
}

fn hook_executable(root: &Path, name: &str) -> bool {
    let path = root.join(".git").join("hooks").join(name);
    let Ok(meta) = fs::metadata(&path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::process::Command;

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
        assert!(status.success(), "{args:?}");
    }

    fn git_bytes(dir: &Path, args: &[&str]) -> Vec<u8> {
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
        output.stdout
    }

    async fn open_repo(backend: &crate::git::ops::Backend, repo: &Path) -> (String, u64) {
        let opened = crate::git::ops::add_repository(
            backend,
            &repo_key(&canonical_existing(repo).unwrap()),
            1,
        )
        .await
        .unwrap();
        (opened.summary.path, opened.generation)
    }

    #[tokio::test]
    async fn oversized_hunk_is_rejected_but_other_complete_hunks_remain_stageable() {
        let fixture = crate::test_support::git_fixture("long-line-stage");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(&repo, &["config", "user.email", "twiglane-test@example.com"]);
        let mut lines: Vec<String> = (0..24).map(|line| format!("line {line}")).collect();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);
        lines[3] = "SMALL CHANGE".into();
        lines[18] = "界".repeat(50_000);
        let worktree = lines.join("\n") + "\n";
        fs::write(repo.join("demo.txt"), &worktree).unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(&backend, &path, "demo.txt", None, false, generation, 2, 0, 0).await.unwrap();
        assert!(diff.truncated);
        assert_eq!(diff.hunks.len(), 2);
        assert!(diff.hunks[0].stageable);
        assert!(!diff.hunks[1].stageable);
        let refused = stage_hunks(&backend, &path, "demo.txt", None, false, &[diff.hunks[1].index], &diff.snapshot, generation, 3).await.unwrap_err();
        assert_eq!(refused.code, "truncated_hunk");
        assert!(git_bytes(&repo, &["diff", "--cached"]).is_empty());
        stage_hunks(&backend, &path, "demo.txt", None, false, &[diff.hunks[0].index], &diff.snapshot, refused.generation.unwrap(), 4).await.unwrap();
        let staged = String::from_utf8(git_bytes(&repo, &["diff", "--cached"])).unwrap();
        assert!(staged.contains("+SMALL CHANGE"));
        assert!(!staged.contains("界"));
        assert_eq!(fs::read_to_string(repo.join("demo.txt")).unwrap(), worktree);
    }

    #[tokio::test]
    async fn partial_hunk_commit_keeps_the_other_hunk_in_the_worktree() {
        let fixture = crate::test_support::git_fixture("hunk-commit");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        let mut lines: Vec<String> = (1..=20).map(|index| format!("line {index}")).collect();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        lines[3] = "CHANGED A".to_string();
        lines[14] = "CHANGED B".to_string();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        let bare = fixture.path().join("bare.git");
        git(fixture.path(), &["init", "--bare", "bare.git"]);
        git(
            &repo,
            &["remote", "add", "origin", repo_key(&bare).as_str()],
        );
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "demo.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        assert!(!diff.binary);
        assert!(diff.text.as_ref().unwrap().contains("+CHANGED A"));
        assert_eq!(diff.hunks.iter().filter(|hunk| hunk.stageable).count(), 2);
        let staged = stage_hunks(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[diff.hunks[0].index],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap();
        let committed = commit_index(&backend, &path, "only A", staged.generation, 4)
            .await
            .unwrap();
        assert!(!committed.pushed);
        assert_eq!(committed.files, vec!["demo.txt".to_string()]);
        let head = git_bytes(&repo, &["show", "HEAD:demo.txt"]);
        let work = fs::read(repo.join("demo.txt")).unwrap();
        let head_text = String::from_utf8(head).unwrap();
        let work_text = String::from_utf8(work).unwrap();
        assert!(head_text.contains("CHANGED A"));
        assert!(head_text.contains("line 15\n"));
        assert!(!head_text.contains("CHANGED B"));
        assert!(work_text.contains("CHANGED A"));
        assert!(work_text.contains("CHANGED B"));
        assert!(!bare.join("refs").join("heads").join("main").exists());
    }

    #[tokio::test]
    async fn stale_patch_is_rejected_and_refreshed_without_writing() {
        let fixture = crate::test_support::git_fixture("stale-hunk");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("demo.txt"), "one\ntwo\nthree\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        fs::write(repo.join("demo.txt"), "ONE\ntwo\nthree\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "demo.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        fs::write(repo.join("demo.txt"), "ONE\nTWO\nthree\n").unwrap();
        let error = stage_hunks(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[0],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "stale_patch");
        assert!(error.generation.is_some());
        let cached = git_bytes(&repo, &["diff", "--cached", "--", "demo.txt"]);
        assert!(cached.is_empty());
        assert_eq!(
            fs::read(repo.join("demo.txt")).unwrap(),
            b"ONE\nTWO\nthree\n"
        );
    }

    #[tokio::test]
    async fn signing_failure_is_reported_as_signing_failed_and_keeps_the_index() {
        let fixture = crate::test_support::git_fixture("commit-signing-fail");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        fs::write(repo.join("file.txt"), "keep\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        let head_before = git_bytes(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["config", "commit.gpgsign", "true"]);
        git(&repo, &["config", "gpg.format", "openpgp"]);
        let missing = fixture.path().join("no-such-gpg-program");
        git(
            &repo,
            &["config", "gpg.program", missing.to_str().unwrap()],
        );
        // 钩子存在且通过时也不能把签名失败说成钩子拒绝。
        let hook = repo.join(".git").join("hooks").join("pre-commit");
        fs::write(&hook, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = fs::metadata(&hook).unwrap().permissions();
            permissions.set_mode(0o755);
            fs::set_permissions(&hook, permissions).unwrap();
        }
        fs::write(repo.join("file.txt"), "changed\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        let index_before = git_bytes(&repo, &["diff", "--cached"]);
        let tree_before = git_bytes(&repo, &["write-tree"]);
        let (path, generation) = open_repo(&backend, &repo).await;
        backend.store.save_draft(&path, "签名说明").unwrap();
        let error = commit_index(&backend, &path, "签名说明", generation, 2)
            .await
            .unwrap_err();
        assert_eq!(error.code, "signing_failed", "{}", error.message);
        assert!(error.message.contains("签名"));
        assert!(error.message.contains("保留"));
        assert_eq!(backend.store.draft(&path), "签名说明");
        assert_eq!(git_bytes(&repo, &["rev-parse", "HEAD"]), head_before);
        assert_eq!(git_bytes(&repo, &["diff", "--cached"]), index_before);
        assert_eq!(git_bytes(&repo, &["write-tree"]), tree_before);
    }

    #[test]
    fn signing_failure_detection_covers_gpg_and_ssh_messages() {
        assert!(is_signing_failure(
            "error: gpg failed to sign the data\nfatal: failed to write commit object"
        ));
        assert!(is_signing_failure(
            "错误：gpg 无法为数据签名：\n致命错误：无法写提交对象"
        ));
        assert!(is_signing_failure(
            "error: Couldn't load public key /k.pub: No such file or directory?\nfatal: failed to write commit object"
        ));
        assert!(is_signing_failure(
            "fatal: cannot exec '/x': No such file or directory\nerror: \nfatal: failed to write commit object"
        ));
        assert!(!is_signing_failure("hook refused the commit"));
        assert!(!is_signing_failure("Author identity unknown"));
    }

    #[tokio::test]
    async fn commit_failures_keep_the_draft_and_index() {
        let fixture = crate::test_support::git_fixture("commit-fail");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        fs::write(repo.join("file.txt"), "keep\n").unwrap();
        git(&repo, &["add", "--", "file.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        fs::write(repo.join("file.txt"), "changed\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        backend.store.save_draft(&path, "保留的说明").unwrap();
        let empty = commit_index(&backend, &path, "   ", generation, 2)
            .await
            .unwrap_err();
        assert_eq!(empty.code, "empty_message");
        let unstaged = commit_index(&backend, &path, "保留的说明", generation, 3)
            .await
            .unwrap_err();
        assert_eq!(unstaged.code, "empty_index");
        assert_eq!(backend.store.draft(&path), "保留的说明");

        let staged = stage_files(&backend, &path, &["file.txt".to_string()], generation, 4)
            .await
            .unwrap();
        assert!(staged
            .files
            .iter()
            .any(|file| file.path == "file.txt" && file.staged != crate::model::ChangeKind::None));
        let hook = repo.join(".git").join("hooks").join("pre-commit");
        fs::write(
            &hook,
            "#!/bin/sh\necho hook refused the commit >&2\nexit 1\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = fs::metadata(&hook).unwrap().permissions();
            permissions.set_mode(0o755);
            fs::set_permissions(&hook, permissions).unwrap();
        }
        let rejected = commit_index(&backend, &path, "保留的说明", staged.generation, 6)
            .await
            .unwrap_err();
        assert_eq!(rejected.code, "hook_rejected");
        assert!(rejected.message.contains("hook refused"));
        assert!(rejected.message.contains("保留"));
        assert_eq!(backend.store.draft(&path), "保留的说明");
        let still = git_bytes(&repo, &["diff", "--cached", "--", "file.txt"]);
        assert!(String::from_utf8_lossy(&still).contains("+changed"));

        git(&repo, &["config", "--unset", "user.name"]);
        git(&repo, &["config", "--unset", "user.email"]);
        let anonymous = fixture.backend_with_extra_env(vec![
            (OsString::from("GIT_AUTHOR_NAME"), OsString::from("")),
            (OsString::from("GIT_AUTHOR_EMAIL"), OsString::from("")),
            (OsString::from("GIT_COMMITTER_NAME"), OsString::from("")),
            (OsString::from("GIT_COMMITTER_EMAIL"), OsString::from("")),
        ]);
        let (_anon_path, anon_generation) = open_repo(&anonymous, &repo).await;
        anonymous.store.save_draft(&path, "保留的说明").unwrap();
        let missing = commit_index(&anonymous, &path, "保留的说明", anon_generation, 8)
            .await
            .unwrap_err();
        assert_eq!(missing.code, "identity_missing");
        assert!(missing.message.contains("user.name"));
        assert_eq!(anonymous.store.draft(&path), "保留的说明");
        assert!(String::from_utf8_lossy(&git_bytes(
            &repo,
            &["diff", "--cached", "--", "file.txt"]
        ))
        .contains("+changed"));
    }

    #[tokio::test]
    async fn initial_commit_crlf_newline_and_special_paths() {
        let fixture = crate::test_support::git_fixture("special-commit");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        git(&repo, &["config", "core.autocrlf", "false"]);
        fs::create_dir(repo.join("dir")).unwrap();
        fs::write(repo.join("dir").join("文件 名.txt"), "你好\n").unwrap();
        fs::write(repo.join("weird[name].txt"), "brackets\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let staged = stage_files(
            &backend,
            &path,
            &["dir/文件 名.txt".to_string(), "weird[name].txt".to_string()],
            generation,
            2,
        )
        .await
        .unwrap();
        assert!(staged.branch.unborn);
        let removed = unstage_files(
            &backend,
            &path,
            &["weird[name].txt".to_string()],
            staged.generation,
            3,
        )
        .await
        .unwrap();
        assert!(removed
            .files
            .iter()
            .any(|file| file.path == "weird[name].txt" && file.untracked));
        assert!(removed
            .files
            .iter()
            .any(|file| file.path == "dir/文件 名.txt"
                && file.staged == crate::model::ChangeKind::Added));
        let committed = commit_index(
            &backend,
            &path,
            "初始提交 $(touch should-not-run)",
            removed.generation,
            4,
        )
        .await
        .unwrap();
        assert!(!committed.pushed);
        assert!(!repo.join("should-not-run").exists());
        assert!(!git_bytes(&repo, &["rev-list", "--max-parents=0", "HEAD"]).is_empty());
        let parents = Command::new(crate::test_support::system_git())
            .current_dir(&repo)
            .args(["rev-parse", "--verify", "HEAD^"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(!parents.status.success());

        fs::write(
            repo.join("crlf.txt"),
            b"a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nj\r\n",
        )
        .unwrap();
        let added = stage_files(
            &backend,
            &path,
            &["crlf.txt".to_string()],
            committed.generation,
            6,
        )
        .await
        .unwrap();
        let base = commit_index(&backend, &path, "crlf base", added.generation, 7)
            .await
            .unwrap();
        fs::write(
            repo.join("crlf.txt"),
            b"A\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\r\ni\r\nJ\r\n",
        )
        .unwrap();
        let diff = load_diff(
            &backend,
            &path,
            "crlf.txt",
            None,
            false,
            base.generation,
            8,
            0,
            0,
        )
        .await
        .unwrap();
        assert!(diff.hunks.len() >= 2);
        let staged_hunk = stage_hunks(
            &backend,
            &path,
            "crlf.txt",
            None,
            false,
            &[diff.hunks[0].index],
            &diff.snapshot,
            diff.generation,
            9,
        )
        .await
        .unwrap();
        let committed_crlf = commit_index(&backend, &path, "crlf hunk", staged_hunk.generation, 10)
            .await
            .unwrap();
        let blob = git_bytes(&repo, &["show", "HEAD:crlf.txt"]);
        let work = fs::read(repo.join("crlf.txt")).unwrap();
        assert!(blob.windows(3).any(|window| window == b"A\r\n"));
        assert!(!blob.windows(3).any(|window| window == b"J\r\n"));
        assert!(work.windows(3).any(|window| window == b"J\r\n"));
        assert!(!committed_crlf.pushed);

        let nl_base: String = (1..=16)
            .map(|index| format!("n{index}"))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(repo.join("n.txt"), nl_base.as_bytes()).unwrap();
        let added_n = stage_files(
            &backend,
            &path,
            &["n.txt".to_string()],
            committed_crlf.generation,
            12,
        )
        .await
        .unwrap();
        let base_n = commit_index(&backend, &path, "nl base", added_n.generation, 13)
            .await
            .unwrap();
        let mut nl_lines: Vec<String> = (1..=16).map(|index| format!("n{index}")).collect();
        nl_lines[0] = "N1".to_string();
        nl_lines[15] = "N16".to_string();
        fs::write(repo.join("n.txt"), nl_lines.join("\n").as_bytes()).unwrap();
        let nl = load_diff(
            &backend,
            &path,
            "n.txt",
            None,
            false,
            base_n.generation,
            14,
            0,
            0,
        )
        .await
        .unwrap();
        assert!(nl
            .text
            .as_ref()
            .unwrap()
            .contains("\\ No newline at end of file"));
        assert!(
            nl.hunks.len() >= 2,
            "hunks {:?}",
            nl.hunks.iter().map(|hunk| &hunk.header).collect::<Vec<_>>()
        );
        let staged_nl = stage_hunks(
            &backend,
            &path,
            "n.txt",
            None,
            false,
            &[nl.hunks[0].index],
            &nl.snapshot,
            nl.generation,
            15,
        )
        .await
        .unwrap();
        let _ = commit_index(&backend, &path, "nl hunk", staged_nl.generation, 16)
            .await
            .unwrap();
        let nl_blob = git_bytes(&repo, &["show", "HEAD:n.txt"]);
        assert!(nl_blob.starts_with(b"N1\n"));
        assert!(nl_blob.ends_with(b"n16"));
        assert!(!nl_blob.ends_with(b"\n"));
        assert!(fs::read(repo.join("n.txt")).unwrap().ends_with(b"N16"));
    }

    #[tokio::test]
    async fn untracked_source_with_nul_can_be_read_as_text() {
        let fixture = crate::test_support::git_fixture("diff-as-text");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("keep.txt"), "keep\n").unwrap();
        git(&repo, &["add", "--", "keep.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        // 源码里混进一个 NUL 字节：Git 按二进制处理，按文本查看仍能逐行读出。
        fs::write(repo.join("files.rs"), b"fn main() {}\nlet raw = b\"abc\x00def\";\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let binary = load_diff(&backend, &path, "files.rs", None, false, generation, 2, 0, 0)
            .await
            .unwrap();
        assert!(binary.binary);
        let text = load_diff_with_context(
            &backend, &path, "files.rs", None, false, binary.generation, 3, 0, 0, 3, true,
        )
        .await
        .unwrap();
        assert!(!text.binary);
        assert_eq!(text.additions, 2);
        assert!(text.lines.iter().any(|line| line.text.contains("abc\u{2400}def")));
        assert!(text.hunks.iter().all(|hunk| !hunk.stageable), "替换过的文本不能拼补丁");
    }

    #[tokio::test]
    async fn binary_changes_report_sizes_instead_of_line_counts() {
        let fixture = crate::test_support::git_fixture("binary-sizes");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("logo.bin"), [0_u8; 100]).unwrap();
        git(&repo, &["add", "--", "logo.bin"]);
        git(&repo, &["commit", "-m", "init"]);
        // 已暂存：100 → 150；随后工作区又改成 400 字节。另有一个新增并暂存的二进制。
        fs::write(repo.join("logo.bin"), [0_u8; 150]).unwrap();
        git(&repo, &["add", "--", "logo.bin"]);
        fs::write(repo.join("logo.bin"), [0_u8; 400]).unwrap();
        fs::write(repo.join("new.bin"), [1_u8, 0, 2]).unwrap();
        git(&repo, &["add", "--", "new.bin"]);
        let (path, generation) = open_repo(&backend, &repo).await;
        let status = read_status(&backend, &repo, generation, 2).await.unwrap();
        let logo = status.files.iter().find(|file| file.path == "logo.bin").unwrap();
        let staged = logo.staged_lines.unwrap();
        assert_eq!((staged.additions, staged.deletions), (None, None));
        assert_eq!((staged.old_size, staged.new_size), (Some(100), Some(150)));
        let unstaged = logo.unstaged_lines.unwrap();
        assert_eq!((unstaged.old_size, unstaged.new_size), (Some(150), Some(400)));
        let added = status.files.iter().find(|file| file.path == "new.bin").unwrap();
        let added = added.staged_lines.unwrap();
        assert_eq!((added.old_size, added.new_size), (None, Some(3)));

        let staged_diff = load_diff(&backend, &path, "logo.bin", None, true, status.generation, 3, 0, 0)
            .await
            .unwrap();
        assert!(staged_diff.binary);
        assert_eq!((staged_diff.old_size, staged_diff.new_size), (Some(100), Some(150)));
        assert_eq!(staged_diff.summary, "二进制文件有变化：100 B → 150 B。");
        let worktree_diff = load_diff(&backend, &path, "logo.bin", None, false, status.generation, 4, 0, 0)
            .await
            .unwrap();
        assert_eq!((worktree_diff.old_size, worktree_diff.new_size), (Some(150), Some(400)));
    }

    #[tokio::test]
    async fn external_index_rename_binary_and_edit_after_stage_are_distinct() {
        let fixture = crate::test_support::git_fixture("status-shapes");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("old.txt"), "same\n").unwrap();
        fs::write(repo.join("note.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "old.txt", "note.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        git(&repo, &["mv", "old.txt", "new.txt"]);
        fs::write(repo.join("data.bin"), b"a\0b").unwrap();
        git(&repo, &["add", "--", "data.bin"]);
        fs::write(repo.join("note.txt"), "staged\n").unwrap();
        git(&repo, &["add", "--", "note.txt"]);
        fs::write(repo.join("note.txt"), "staged\nunstaged\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let status = read_status(&backend, &repo, generation, 2).await.unwrap();
        let renamed = status
            .files
            .iter()
            .find(|file| file.path == "new.txt")
            .unwrap();
        assert_eq!(renamed.staged, crate::model::ChangeKind::Renamed);
        assert_eq!(renamed.original_path.as_deref(), Some("old.txt"));
        let binary = status
            .files
            .iter()
            .find(|file| file.path == "data.bin")
            .unwrap();
        assert_eq!(binary.staged, crate::model::ChangeKind::Added);
        let note = status
            .files
            .iter()
            .find(|file| file.path == "note.txt")
            .unwrap();
        assert_ne!(note.staged, crate::model::ChangeKind::None);
        assert_ne!(note.unstaged, crate::model::ChangeKind::None);
        let staged_diff = load_diff(
            &backend,
            &path,
            "note.txt",
            None,
            true,
            status.generation,
            3,
            0,
            0,
        )
        .await
        .unwrap();
        let unstaged_diff = load_diff(
            &backend,
            &path,
            "note.txt",
            None,
            false,
            status.generation,
            4,
            0,
            0,
        )
        .await
        .unwrap();
        assert!(staged_diff.text.as_ref().unwrap().contains("+staged"));
        assert!(unstaged_diff.text.as_ref().unwrap().contains("+unstaged"));
        let binary_diff = load_diff(
            &backend,
            &path,
            "data.bin",
            None,
            true,
            status.generation,
            5,
            0,
            0,
        )
        .await
        .unwrap();
        assert!(binary_diff.binary);
        assert!(binary_diff.text.is_none());
        assert!(binary_diff.hunks.is_empty());
        assert!(binary_diff.summary.contains("二进制"));
        let unstaged_rename = unstage_files(
            &backend,
            &path,
            &["new.txt".to_string()],
            status.generation,
            6,
        )
        .await
        .unwrap();
        assert!(unstaged_rename
            .files
            .iter()
            .any(|file| file.path == "old.txt"));
    }

    #[tokio::test]
    async fn truncated_hunk_and_index_lock_do_not_write() {
        let fixture = crate::test_support::git_fixture("truncated-lock");
        let backend = fixture.backend_with_limit(700, Vec::new());
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        let original = format!("{}\nsecond\n", "a".repeat(40));
        fs::write(repo.join("wide.txt"), &original).unwrap();
        git(&repo, &["add", "--", "wide.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        let changed = format!("{}\n{}", "B".repeat(40), "C".repeat(4000));
        fs::write(repo.join("wide.txt"), &changed).unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "wide.txt", None, false, generation, 2, 0, 400,
        )
        .await
        .unwrap();
        assert!(diff.truncated || !diff.complete);
        assert_eq!((diff.additions, diff.deletions), (2, 2), "truncated previews still use full numstat counts");
        assert!(diff.text.is_none() || diff.truncated);
        let incomplete = diff.hunks.iter().find(|hunk| !hunk.stageable);
        if let Some(hunk) = incomplete {
            let error = stage_hunks(
                &backend,
                &path,
                "wide.txt",
                None,
                false,
                &[hunk.index],
                &diff.snapshot,
                diff.generation,
                3,
            )
            .await
            .unwrap_err();
            assert_eq!(error.code, "truncated_hunk");
            assert!(git_bytes(&repo, &["diff", "--cached", "--", "wide.txt"]).is_empty());
        } else {
            panic!("expected a truncated hunk, hunks={:?}", diff.hunks);
        }
        fs::write(repo.join(".git").join("index.lock"), b"locked").unwrap();
        let locked = stage_files(
            &backend,
            &path,
            &["wide.txt".to_string()],
            diff.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(locked.code, "index_lock");
        assert_eq!(
            fs::read(repo.join(".git").join("index.lock")).unwrap(),
            b"locked"
        );
        fs::remove_file(repo.join(".git").join("index.lock")).unwrap();
        assert!(git_bytes(&repo, &["diff", "--cached"]).is_empty());
    }

    #[tokio::test]
    async fn dash_and_plus_hunk_can_be_staged_without_the_other_hunk() {
        let fixture = crate::test_support::git_fixture("dash-hunk");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        let mut lines: Vec<String> = (1..=20).map(|index| format!("line {index}")).collect();
        lines[1] = "-- dash".to_string();
        lines[14] = "keep".to_string();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        lines[1] = "++ plus".to_string();
        lines[14] = "CHANGED B".to_string();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "demo.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        assert!(diff
            .lines
            .iter()
            .any(|line| line.kind == "del" && line.text == "--- dash"));
        assert!(diff
            .lines
            .iter()
            .any(|line| line.kind == "add" && line.text == "+++ plus"));
        assert!(diff.hunks.len() >= 2, "hunks {:?}", diff.hunks);
        assert!(diff
            .hunks
            .iter()
            .all(|hunk| hunk.complete && hunk.stageable));
        let staged = stage_hunks(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[diff.hunks[0].index],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap_or_else(|error| {
            panic!(
                "hunk with ---/+++ was not stageable: {} {}",
                error.code, error.message
            )
        });
        let committed = commit_index(&backend, &path, "only markers", staged.generation, 4)
            .await
            .unwrap();
        assert!(!committed.pushed);
        let head = String::from_utf8(git_bytes(&repo, &["show", "HEAD:demo.txt"])).unwrap();
        let work = String::from_utf8(fs::read(repo.join("demo.txt")).unwrap()).unwrap();
        assert!(head.contains("++ plus\n"));
        assert!(head.contains("keep\n"));
        assert!(!head.contains("CHANGED B"));
        assert!(work.contains("++ plus\n"));
        assert!(work.contains("CHANGED B\n"));
    }

    /// 与前端同一份行身份：从 canonical diff 的某一行取 hunkIndex/kind/oldNo/newNo。
    fn pick_of(diff: &DiffResponse, kind: &str, text: &str) -> DiffLineSelection {
        let line = diff
            .lines
            .iter()
            .find(|line| line.kind == kind && line.text == text)
            .unwrap_or_else(|| panic!("missing {kind} {text}"));
        DiffLineSelection {
            hunk_index: line.hunk_index.expect("hunk index"),
            kind: kind.to_string(),
            old_no: line.old_no,
            new_no: line.new_no,
        }
    }

    fn index_text(repo: &Path) -> String {
        String::from_utf8(git_bytes(repo, &["show", ":demo.txt"])).unwrap()
    }

    #[tokio::test]
    async fn line_stage_writes_only_the_selected_line() {
        let fixture = crate::test_support::git_fixture("line-stage");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        let base: Vec<String> = (1..=20).map(|index| format!("line {index}")).collect();
        fs::write(repo.join("demo.txt"), base.join("\n") + "\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        let mut changed = base.clone();
        changed[2] = "LINE 3".to_string();
        changed[17] = "LINE 18".to_string();
        fs::write(repo.join("demo.txt"), changed.join("\n") + "\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "demo.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        assert_eq!(diff.hunks.len(), 2, "hunks {:?}", diff.hunks);
        let staged = stage_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[pick_of(&diff, "add", "+LINE 3")],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap();
        assert!(staged
            .files
            .iter()
            .any(|file| file.path == "demo.txt" && file.staged != crate::model::ChangeKind::None));
        let cached = String::from_utf8(git_bytes(&repo, &["diff", "--cached", "--", "demo.txt"])).unwrap();
        assert!(cached.contains("+LINE 3"), "{cached}");
        assert!(!cached.contains("-line 3"), "{cached}");
        assert!(!cached.contains("LINE 18"), "{cached}");
        // 未选中的删除行留在索引里：索引是「原 line 3 + 新增 LINE 3」，其余行一个都没动。
        let mut expected = base.clone();
        expected.insert(3, "LINE 3".to_string());
        assert_eq!(index_text(&repo), expected.join("\n") + "\n");
        // 工作区没有被写入，未暂存侧仍然是两处改动。
        assert_eq!(
            String::from_utf8(fs::read(repo.join("demo.txt")).unwrap()).unwrap(),
            changed.join("\n") + "\n"
        );
        let unstaged = String::from_utf8(git_bytes(&repo, &["diff", "--", "demo.txt"])).unwrap();
        assert!(unstaged.contains("-line 3"), "{unstaged}");
        assert!(unstaged.contains("+LINE 18"), "{unstaged}");
    }

    #[tokio::test]
    async fn line_stage_spans_hunks_without_touching_the_other_lines() {
        let fixture = crate::test_support::git_fixture("line-multi-hunk");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        let base: Vec<String> = (1..=20).map(|index| format!("line {index}")).collect();
        fs::write(repo.join("demo.txt"), base.join("\n") + "\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        let mut changed = base.clone();
        changed[2] = "LINE 3".to_string();
        changed[17] = "LINE 18".to_string();
        fs::write(repo.join("demo.txt"), changed.join("\n") + "\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "demo.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        // 跨 hunk：一处只写删除，另一处只写新增。
        let picks = [
            pick_of(&diff, "del", "-line 3"),
            pick_of(&diff, "add", "+LINE 18"),
        ];
        stage_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &picks,
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap();
        let mut expected: Vec<String> = base.clone();
        expected.remove(2);
        expected.insert(17, "LINE 18".to_string());
        assert_eq!(index_text(&repo), expected.join("\n") + "\n");
        let cached = String::from_utf8(git_bytes(&repo, &["diff", "--cached", "--", "demo.txt"])).unwrap();
        assert!(cached.contains("-line 3"), "{cached}");
        assert!(cached.contains("+LINE 18"), "{cached}");
        assert!(!cached.contains("+LINE 3"), "{cached}");
        assert!(!cached.contains("-line 18"), "{cached}");
    }

    #[tokio::test]
    async fn line_stage_keeps_adjacent_lines_independent() {
        let fixture = crate::test_support::git_fixture("line-adjacent");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        let base: Vec<String> = (1..=8).map(|index| format!("line {index}")).collect();
        fs::write(repo.join("demo.txt"), base.join("\n") + "\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        let mut changed = base.clone();
        changed[2] = "LINE 3".to_string();
        changed[3] = "LINE 4".to_string();
        fs::write(repo.join("demo.txt"), changed.join("\n") + "\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "demo.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        assert_eq!(diff.hunks.len(), 1);
        let picks = [
            pick_of(&diff, "del", "-line 3"),
            pick_of(&diff, "del", "-line 4"),
        ];
        stage_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &picks,
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap();
        let mut expected = base.clone();
        expected.remove(3);
        expected.remove(2);
        assert_eq!(index_text(&repo), expected.join("\n") + "\n");
        let cached = String::from_utf8(git_bytes(&repo, &["diff", "--cached", "--", "demo.txt"])).unwrap();
        assert!(!cached.contains("LINE 3"), "{cached}");
        assert!(!cached.contains("LINE 4"), "{cached}");
    }

    #[tokio::test]
    async fn line_unstage_reverses_only_the_selected_addition() {
        let fixture = crate::test_support::git_fixture("line-unstage");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        let base: Vec<String> = (1..=10).map(|index| format!("line {index}")).collect();
        fs::write(repo.join("demo.txt"), base.join("\n") + "\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        let mut changed = base.clone();
        changed[4] = "NEW 5".to_string();
        fs::write(repo.join("demo.txt"), changed.join("\n") + "\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        let (path, generation) = open_repo(&backend, &repo).await;
        let staged_diff = load_diff(
            &backend, &path, "demo.txt", None, true, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        assert!(staged_diff.staged);
        // 只取消暂存「新增」那一行：索引里只少了 NEW 5，原来被删的 line 5 不会被塞回去。
        stage_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            true,
            &[pick_of(&staged_diff, "add", "+NEW 5")],
            &staged_diff.snapshot,
            staged_diff.generation,
            3,
        )
        .await
        .unwrap();
        let mut expected = base.clone();
        expected.remove(4);
        assert_eq!(index_text(&repo), expected.join("\n") + "\n");
        let cached = String::from_utf8(git_bytes(&repo, &["diff", "--cached", "--", "demo.txt"])).unwrap();
        assert!(cached.contains("-line 5"), "{cached}");
        assert!(!cached.contains("NEW 5"), "{cached}");
        assert_eq!(
            String::from_utf8(fs::read(repo.join("demo.txt")).unwrap()).unwrap(),
            changed.join("\n") + "\n"
        );
    }

    #[tokio::test]
    async fn line_stage_keeps_crlf_bytes() {
        let fixture = crate::test_support::git_fixture("line-crlf");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        let base: Vec<String> = (1..=8).map(|index| format!("line {index}")).collect();
        fs::write(repo.join("demo.txt"), base.join("\r\n") + "\r\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        let mut changed = base.clone();
        changed[4] = "NEW 5".to_string();
        fs::write(repo.join("demo.txt"), changed.join("\r\n") + "\r\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "demo.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        stage_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[pick_of(&diff, "add", "+NEW 5")],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap();
        let index = git_bytes(&repo, &["show", ":demo.txt"]);
        let newlines = index.iter().filter(|byte| **byte == b'\n').count();
        let crlf = index.windows(2).filter(|pair| pair == b"\r\n").count();
        assert_eq!(newlines, 9, "每一行都必须仍是 CRLF: {:?}", String::from_utf8_lossy(&index));
        assert_eq!(crlf, 9, "{:?}", String::from_utf8_lossy(&index));
        let text = String::from_utf8(index).unwrap();
        let mut expected = base.clone();
        expected.insert(5, "NEW 5".to_string());
        assert_eq!(text, expected.join("\r\n") + "\r\n");
    }

    #[tokio::test]
    async fn line_stage_rejects_stale_binary_and_whole_file_changes() {
        let fixture = crate::test_support::git_fixture("line-reject");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        fs::write(repo.join("demo.txt"), "one\ntwo\nthree\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);

        // 过期快照：读取之后文件又变了，一行都不写。
        fs::write(repo.join("demo.txt"), "ONE\ntwo\nthree\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(
            &backend, &path, "demo.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        let stale_pick = pick_of(&diff, "add", "+ONE");
        fs::write(repo.join("demo.txt"), "ONE\nTWO\nthree\n").unwrap();
        let error = stage_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[stale_pick],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "stale_patch");
        assert!(git_bytes(&repo, &["diff", "--cached"]).is_empty());

        // 索引锁：一个字都不写，锁也不会被删掉。
        fs::write(repo.join(".git").join("index.lock"), b"locked").unwrap();
        let locked = stage_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[pick_of(&diff, "del", "-one")],
            &diff.snapshot,
            diff.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(locked.code, "index_lock");
        assert_eq!(
            fs::read(repo.join(".git").join("index.lock")).unwrap(),
            b"locked"
        );
        fs::remove_file(repo.join(".git").join("index.lock")).unwrap();
        assert!(git_bytes(&repo, &["diff", "--cached"]).is_empty());

        // 新增文件（未跟踪）：文件头语义是整份文件，逐行写入不安全。
        fs::write(repo.join("fresh.txt"), "a\nb\n").unwrap();
        let fresh = load_diff(
            &backend, &path, "fresh.txt", None, false, generation, 5, 0, 0,
        )
        .await
        .unwrap();
        assert!(fresh.lines.iter().any(|line| line.kind == "meta" && line.text.contains("new file mode")));
        let add = fresh
            .lines
            .iter()
            .find(|line| line.kind == "add")
            .expect("added line");
        let whole = DiffLineSelection {
            hunk_index: add.hunk_index.expect("hunk"),
            kind: "add".to_string(),
            old_no: add.old_no,
            new_no: add.new_no,
        };
        let error = stage_lines(
            &backend,
            &path,
            "fresh.txt",
            None,
            false,
            &[whole],
            &fresh.snapshot,
            fresh.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "line_patch_unsupported");
        assert!(git_bytes(&repo, &["diff", "--cached"]).is_empty());

        // 二进制：没有可逐行写入的内容。
        fs::write(repo.join("data.bin"), b"a\0b\n").unwrap();
        let binary = load_diff(
            &backend, &path, "data.bin", None, false, generation, 7, 0, 0,
        )
        .await
        .unwrap();
        assert!(binary.binary);
        let error = stage_lines(
            &backend,
            &path,
            "data.bin",
            None,
            false,
            &[DiffLineSelection {
                hunk_index: 0,
                kind: "add".to_string(),
                old_no: None,
                new_no: Some(1),
            }],
            &binary.snapshot,
            binary.generation,
            8,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "not_text");
    }

    #[tokio::test]
    async fn line_stage_rejects_no_newline_and_truncated_hunks() {
        let fixture = crate::test_support::git_fixture("line-tail");
        let backend = fixture.backend_with_limit(700, Vec::new());
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Twiglane Test"]);
        git(
            &repo,
            &["config", "user.email", "twiglane-test@example.com"],
        );
        // 末尾没有换行：行尾语义无法逐行表达。
        fs::write(repo.join("tail.txt"), "one\ntwo").unwrap();
        git(&repo, &["add", "--", "tail.txt"]);
        git(&repo, &["commit", "-m", "tail"]);
        fs::write(repo.join("tail.txt"), "one\nTWO").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let tail = load_diff(
            &backend, &path, "tail.txt", None, false, generation, 2, 0, 0,
        )
        .await
        .unwrap();
        assert!(tail.lines.iter().any(|line| line.kind == "nonewline"));
        let add = tail
            .lines
            .iter()
            .find(|line| line.kind == "add")
            .expect("added line");
        let pick = DiffLineSelection {
            hunk_index: add.hunk_index.expect("hunk"),
            kind: "add".to_string(),
            old_no: add.old_no,
            new_no: add.new_no,
        };
        let error = stage_lines(
            &backend,
            &path,
            "tail.txt",
            None,
            false,
            &[pick],
            &tail.snapshot,
            tail.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "line_patch_no_newline");
        assert!(git_bytes(&repo, &["diff", "--cached"]).is_empty());

        // 截断的差异：不完整的块里没有可靠的坐标。
        let original = format!("{}\nsecond\n", "a".repeat(40));
        fs::write(repo.join("wide.txt"), &original).unwrap();
        git(&repo, &["add", "--", "wide.txt"]);
        git(&repo, &["commit", "-m", "wide"]);
        let changed = format!("{}\n{}", "B".repeat(40), "C".repeat(4000));
        fs::write(repo.join("wide.txt"), &changed).unwrap();
        let wide = load_diff(
            &backend, &path, "wide.txt", None, false, generation, 4, 0, 400,
        )
        .await
        .unwrap();
        assert!(wide.truncated || !wide.complete);
        let incomplete: Vec<u32> = wide
            .hunks
            .iter()
            .filter(|hunk| !hunk.complete)
            .map(|hunk| hunk.index)
            .collect();
        assert!(!incomplete.is_empty(), "hunks {:?}", wide.hunks);
        let line = wide
            .lines
            .iter()
            .find(|line| {
                line.hunk_index.is_some_and(|index| incomplete.contains(&index))
                    && (line.kind == "add" || line.kind == "del")
            })
            .expect("line in the truncated hunk");
        let error = stage_lines(
            &backend,
            &path,
            "wide.txt",
            None,
            false,
            &[DiffLineSelection {
                hunk_index: line.hunk_index.unwrap(),
                kind: line.kind.clone(),
                old_no: line.old_no,
                new_no: line.new_no,
            }],
            &wide.snapshot,
            wide.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "truncated_hunk");
        assert!(git_bytes(&repo, &["diff", "--cached"]).is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn next_user_request_is_not_blocked_by_an_in_flight_diff() {
        let fixture = crate::test_support::git_fixture("request-gap");
        let backend = std::sync::Arc::new(fixture.backend());
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("demo.txt"), "before\n").unwrap();
        git(&repo, &["add", "--", "demo.txt"]);
        git(&repo, &["commit", "-m", "init"]);
        fs::write(repo.join("demo.txt"), "after\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let started = fixture.path().join("diff-started");
        let release = fixture.path().join("diff-release");
        let _release_guard = ReleaseFile(release.clone());
        install_diff_shim(fixture.path(), &started, &release);
        {
            let mut locator = backend
                .git
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            locator.set_resolved(crate::git::locate::ResolvedGit {
                path: fixture.path().join("git-shim"),
                version: "2.50.0".into(),
                major: 2,
                minor: 50,
                below_baseline: false,
            });
        }

        let first = spawn_diff(backend.clone(), path.clone(), generation, 30);
        wait_for_gate(&started, 1).await;
        let second = spawn_diff(backend.clone(), path.clone(), generation, 31);
        let overlapped = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            wait_for_gate(&started, 2),
        )
        .await;
        if overlapped.is_err() {
            if second.is_finished() {
                let error = second.await.unwrap().unwrap_err();
                panic!(
                    "second diff was rejected early: {} {}",
                    error.code, error.message
                );
            }
            panic!("second diff never reached git");
        }
        fs::write(&release, b"go").unwrap();
        let left = first.await.unwrap().unwrap();
        let right = second.await.unwrap().unwrap();
        assert!(left.text.as_ref().unwrap().contains("+after"));
        assert!(right.text.as_ref().unwrap().contains("+after"));

        fs::remove_file(&release).unwrap();
        let third = spawn_diff(backend.clone(), path.clone(), left.generation, 40);
        let held = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            wait_for_gate(&started, 3),
        )
        .await;
        if held.is_err() {
            panic!("diff did not stay in flight for the next user request");
        }
        let staged = stage_files(
            &backend,
            &path,
            &["demo.txt".to_string()],
            left.generation,
            41,
        )
        .await
        .unwrap_or_else(|error| {
            panic!("next request was blocked: {} {}", error.code, error.message)
        });
        assert!(staged
            .files
            .iter()
            .any(|file| file.path == "demo.txt" && file.staged != crate::model::ChangeKind::None));
        fs::write(&release, b"go").unwrap();
        let finished = third.await.unwrap().unwrap_err();
        assert_ne!(finished.code, "duplicate");
        assert_eq!(finished.code, "stale");
    }

    #[cfg(unix)]
    fn spawn_diff(
        backend: std::sync::Arc<crate::git::ops::Backend>,
        path: String,
        generation: u64,
        request_id: u64,
    ) -> tokio::task::JoinHandle<Result<crate::model::DiffResponse, AppError>> {
        tokio::spawn(async move {
            load_diff(
                &backend, &path, "demo.txt", None, false, generation, request_id, 0, 0,
            )
            .await
        })
    }

    #[cfg(unix)]
    async fn wait_for_gate(path: &Path, bytes: u64) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            let len = fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
            if len >= bytes {
                return;
            }
            if std::time::Instant::now() >= deadline {
                panic!("diff gate stayed at {len} bytes, wanted {bytes}");
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    #[cfg(unix)]
    fn install_diff_shim(root: &Path, started: &Path, release: &Path) {
        let script = root.join("git-shim");
        let body = format!(
            "#!/bin/sh\nreal={real}\nstarted={started}\nrelease={release}\nunified=0\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"--unified=3\" ]; then\n    unified=1\n  fi\ndone\nif [ \"$unified\" -eq 1 ]; then\n  printf x >> \"$started\"\n  while [ ! -f \"$release\" ]; do\n    sleep 0.02\n  done\nfi\nexec \"$real\" \"$@\"\n",
            real = shell_quote(&crate::test_support::system_git()),
            started = shell_quote(started),
            release = shell_quote(release),
        );
        fs::write(&script, body).unwrap();
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(&script).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&script, permissions).unwrap();
    }

    #[cfg(unix)]
    fn shell_quote(path: &Path) -> String {
        format!("'{}'", path.display().to_string().replace('\'', "'\\''"))
    }

    #[cfg(unix)]
    struct ReleaseFile(PathBuf);

    #[cfg(unix)]
    impl Drop for ReleaseFile {
        fn drop(&mut self) {
            let _ = fs::write(&self.0, b"go");
        }
    }

    #[tokio::test]
    async fn discard_hunks_removes_only_target_hunk_and_advances_generation() {
        let fixture = crate::test_support::git_fixture("discard-hunks-basic");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let mut lines: Vec<String> = (1..=25).map(|i| format!("line-{i}")).collect();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        git(&repo, &["add", "demo.txt"]);
        git(&repo, &["commit", "-m", "base"]);

        lines[1] = "line-2-changed".into();
        lines[21] = "line-22-changed".into();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();

        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(&backend, &path, "demo.txt", None, false, generation, 2, 0, 0)
            .await
            .unwrap();
        assert_eq!(diff.hunks.len(), 2);

        let after = discard_hunks(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[0],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap();
        assert!(after.snapshot.generation > diff.generation);
        assert!(after.backup_id.is_some());
        let content = fs::read_to_string(repo.join("demo.txt")).unwrap();
        let updated: Vec<&str> = content.lines().collect();
        assert_eq!(updated[1], "line-2");
        assert_eq!(updated[21], "line-22-changed");
    }

    #[tokio::test]
    async fn discard_lines_removes_only_selected_lines_inside_hunk() {
        let fixture = crate::test_support::git_fixture("discard-lines-basic");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("demo.txt"), "a\nb\nc\nd\n").unwrap();
        git(&repo, &["add", "demo.txt"]);
        git(&repo, &["commit", "-m", "base"]);

        fs::write(repo.join("demo.txt"), "a\nb-mod\nc-extra\nc\nd\n").unwrap();
        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(&backend, &path, "demo.txt", None, false, generation, 2, 0, 0)
            .await
            .unwrap();
        let pick_added = diff
            .lines
            .iter()
            .find(|line| line.kind == "add" && line.text == "+c-extra")
            .expect("c-extra add line");
        let selection = vec![DiffLineSelection {
            hunk_index: pick_added.hunk_index.unwrap(),
            kind: pick_added.kind.clone(),
            old_no: pick_added.old_no,
            new_no: pick_added.new_no,
        }];

        let after = discard_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &selection,
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap();
        assert!(after.snapshot.generation > diff.generation);
        assert!(after.backup_id.is_some());
        assert_eq!(
            fs::read_to_string(repo.join("demo.txt")).unwrap(),
            "a\nb-mod\nc\nd\n"
        );
    }

    #[tokio::test]
    async fn discard_patch_rejects_staged_untracked_binary_truncated_and_stale() {
        let fixture = crate::test_support::git_fixture("discard-patch-guards");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        let mut lines: Vec<String> = (1..=25).map(|i| format!("line-{i}")).collect();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        fs::write(repo.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);

        lines[1] = "line-2-changed".into();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        fs::write(repo.join("untracked.txt"), "new\n").unwrap();
        fs::write(repo.join("bin.dat"), [0u8, 9, 8, 7]).unwrap();

        let (path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff(&backend, &path, "demo.txt", None, false, generation, 2, 0, 0)
            .await
            .unwrap();

        // Reject staged=true
        let err = discard_hunks(
            &backend,
            &path,
            "demo.txt",
            None,
            true,
            &[0],
            &diff.snapshot,
            diff.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "discard_staged_unsupported");

        // Reject untracked file
        let untracked_diff = load_diff(
            &backend,
            &path,
            "untracked.txt",
            None,
            false,
            diff.generation,
            4,
            0,
            0,
        )
        .await
        .unwrap();
        let err = discard_hunks(
            &backend,
            &path,
            "untracked.txt",
            None,
            false,
            &[0],
            &untracked_diff.snapshot,
            untracked_diff.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "discard_untracked_unsupported");

        // Reject binary file
        let bin_diff = load_diff(
            &backend,
            &path,
            "bin.dat",
            None,
            false,
            err.generation.unwrap(),
            6,
            0,
            0,
        )
        .await
        .unwrap();
        let err = discard_hunks(
            &backend,
            &path,
            "bin.dat",
            None,
            false,
            &[0],
            &bin_diff.snapshot,
            bin_diff.generation,
            7,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "not_text");

        // Reject stale snapshot after external edit
        lines[1] = "line-2-changed-again".into();
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        let err = discard_hunks(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[0],
            &diff.snapshot,
            err.generation.unwrap(),
            8,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "stale_patch");

        // Reject truncated diff
        lines[18] = "界".repeat(50_000);
        fs::write(repo.join("demo.txt"), lines.join("\n") + "\n").unwrap();
        let truncated_diff = load_diff(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            err.generation.unwrap(),
            9,
            0,
            0,
        )
        .await
        .unwrap();
        assert!(truncated_diff.truncated);
        let err = discard_hunks(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            &[0],
            &truncated_diff.snapshot,
            truncated_diff.generation,
            10,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "truncated_diff");
    }

    #[tokio::test]
    async fn diff_context_lines_reads_worktree_and_index_slices_and_rejects_stale_or_binary() {
        let fixture = crate::test_support::git_fixture("diff-context-lines");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("demo.txt"), "l1\nl2\nl3\nl4\nl5\n").unwrap();
        fs::write(repo.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);

        // Stage a different version in index, then modify worktree differently
        fs::write(repo.join("demo.txt"), "l1\nidx-2\nl3\nl4\nl5\n").unwrap();
        git(&repo, &["add", "demo.txt"]);
        fs::write(repo.join("demo.txt"), "l1\nwt-2\nl3\nl4\nl5\nl6\n").unwrap();

        let (path, generation) = open_repo(&backend, &repo).await;

        let wt_slice = diff_context_lines(
            &backend, &path, "demo.txt", None, false, 2, 3, generation, 2,
        )
        .await
        .unwrap();
        assert_eq!(wt_slice.start_line, 2);
        assert_eq!(wt_slice.total_lines, 6);
        assert_eq!(wt_slice.lines, vec!["wt-2", "l3", "l4"]);

        let idx_slice = diff_context_lines(
            &backend, &path, "demo.txt", None, true, 1, 3, generation, 3,
        )
        .await
        .unwrap();
        assert_eq!(idx_slice.start_line, 1);
        assert_eq!(idx_slice.total_lines, 5);
        assert_eq!(idx_slice.lines, vec!["l1", "idx-2", "l3"]);

        let bin_err = diff_context_lines(
            &backend, &path, "bin.dat", None, false, 1, 5, generation, 4,
        )
        .await
        .unwrap_err();
        assert_eq!(bin_err.code, "not_text");

        let stale_err = diff_context_lines(
            &backend,
            &path,
            "demo.txt",
            None,
            false,
            1,
            3,
            generation + 99,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(stale_err.code, "stale");
    }

    #[tokio::test]
    async fn commit_options_support_signoff_allow_empty_no_verify_and_accurate_error_classification() {
        let fixture = crate::test_support::git_fixture("commit-options-r4");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Ada Lovelace"]);
        git(&repo, &["config", "user.email", "ada@example.com"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        git(&repo, &["commit", "-m", "base"]);

        let (path, gen) = open_repo(&backend, &repo).await;

        // Default commit on empty index is rejected with empty_index.
        let empty_err = commit_index_with_options(
            &backend,
            &path,
            "should fail",
            &CommitOptions::default(),
            gen,
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(empty_err.code, "empty_index");

        // --allow-empty + --signoff succeeds on empty index and adds Signed-off-by trailer.
        let empty_ok = commit_index_with_options(
            &backend,
            &path,
            "chore: empty signoff",
            &CommitOptions {
                signoff: true,
                allow_empty: true,
                ..Default::default()
            },
            gen,
            2,
        )
        .await
        .unwrap();
        assert!(empty_ok.files.is_empty());
        let body = String::from_utf8_lossy(
            &Command::new(crate::test_support::system_git())
                .current_dir(&repo)
                .args(["log", "-1", "--format=%B"])
                .output()
                .unwrap()
                .stdout,
        )
        .into_owned();
        assert!(
            body.contains("Signed-off-by: ") && body.contains("<") && body.contains(">"),
            "body was: {body}"
        );

        // Install an always-failing pre-commit hook.
        let hook_path = repo.join(".git/hooks/pre-commit");
        fs::write(&hook_path, "#!/bin/sh\necho 'blocked by hook' >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&hook_path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&hook_path, perms).unwrap();
        }

        // Without --no-verify, classify_commit_with_options classifies as hook_rejected.
        let fake_fail = ProcessOutput {
            exit_code: 1,
            stdout: Vec::new(),
            stderr: b"unrelated failure".to_vec(),
            stdout_truncated: false,
        };
        assert_eq!(
            classify_commit_with_options(&repo, &fake_fail, false).code,
            "hook_rejected"
        );
        // With --no-verify active, hook presence must NOT misclassify as hook_rejected!
        assert_eq!(
            classify_commit_with_options(&repo, &fake_fail, true).code,
            "commit_failed"
        );

        // Real git commit with --no-verify bypasses the failing pre-commit hook.
        fs::write(repo.join("a.txt"), "bypassed\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        let bypassed = commit_index_with_options(
            &backend,
            &path,
            "feat: bypass hook",
            &CommitOptions {
                no_verify: true,
                ..Default::default()
            },
            empty_ok.generation,
            3,
        )
        .await
        .unwrap();
        assert_eq!(bypassed.files, vec!["a.txt"]);

        // Forced -S with missing gpg.program returns signing_failed and keeps staged changes.
        git(&repo, &["config", "gpg.program", "twiglane-nonexistent-gpg-bin"]);
        fs::write(repo.join("a.txt"), "signed-attempt\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        let sign_err = commit_index_with_options(
            &backend,
            &path,
            "feat: sign fail",
            &CommitOptions {
                gpg_sign: crate::model::CommitGpgSign::Sign,
                no_verify: true,
                ..Default::default()
            },
            bypassed.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(sign_err.code, "signing_failed");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "signed-attempt\n");
    }

    #[tokio::test]
    async fn stage_and_unstage_over_500_deleted_files_via_stdin_and_idempotent_restage() {
        let fixture = crate::test_support::git_fixture("stage-many-deleted");
        let backend = fixture.backend();
        let repo = fixture.repo("many-deleted");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Tester"]);
        git(&repo, &["config", "user.email", "tester@example.com"]);
        let nested = repo.join("docs/verification/2026-11-08-desktop-ux-rework/native");
        fs::create_dir_all(&nested).unwrap();

        let count = 560usize;
        let mut paths = Vec::with_capacity(count);
        for index in 0..count {
            let rel = format!(
                "docs/verification/2026-11-08-desktop-ux-rework/native/R{index:04}-long-screenshot-verification-asset.png"
            );
            fs::write(repo.join(&rel), format!("img-{index}\n")).unwrap();
            paths.push(rel);
        }
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "add 560 assets"]);

        for rel in &paths {
            fs::remove_file(repo.join(rel)).unwrap();
        }

        let (repo_path, generation) = open_repo(&backend, &repo).await;

        // 一次暂存全部 560 个已删除文件：经 stdin NUL pathspec 传入，不触发 too_many_paths 与命令行超长。
        let staged = stage_files(&backend, &repo_path, &paths, generation, 2)
            .await
            .unwrap();
        assert_eq!(staged.files.len(), count);
        assert!(staged
            .files
            .iter()
            .all(|file| file.staged == crate::model::ChangeKind::Deleted
                && file.unstaged == crate::model::ChangeKind::None));

        // 对已暂存的删除文件再次调用 stage_files：幂等返回最新快照，不再报 pathspec did not match。
        let restaged = stage_files(
            &backend,
            &repo_path,
            &[paths[0].clone()],
            staged.generation,
            3,
        )
        .await
        .unwrap();
        assert_eq!(restaged.files.len(), count);

        // 一次取消暂存全部 560 个文件同样走 stdin pathspec。
        let unstaged = unstage_files(&backend, &repo_path, &paths, restaged.generation, 4)
            .await
            .unwrap();
        assert_eq!(unstaged.files.len(), count);
        assert!(unstaged
            .files
            .iter()
            .all(|file| file.staged == crate::model::ChangeKind::None
                && file.unstaged == crate::model::ChangeKind::Deleted));
    }

    #[tokio::test]
    async fn custom_algorithm_and_context_stage_unstage_discard_and_reject_stale_or_full_file() {
        let fixture = crate::test_support::git_fixture("changes-custom-diff-options");
        let backend = fixture.backend();
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-b", "main"]);

        // 构造超过 30 行且两处改动相距较远的文件，便于验证 6 行上下文独立分块
        let mut base_lines: Vec<String> = (1..=35).map(|i| format!("line-{i:02}")).collect();
        let base_content = format!("{}\n", base_lines.join("\n"));
        fs::write(repo.join("app.txt"), &base_content).unwrap();
        git(&repo, &["add", "app.txt"]);
        git(&repo, &["commit", "-m", "init"]);

        base_lines[3] = "line-04-edited".to_string();
        base_lines[28] = "line-29-edited".to_string();
        let edited_content = format!("{}\n", base_lines.join("\n"));
        fs::write(repo.join("app.txt"), &edited_content).unwrap();

        let (repo_path, generation) = open_repo(&backend, &repo).await;
        let diff = load_diff_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            false,
            generation,
            2,
            0,
            0,
            6,
            false,
            crate::model::DiffAlgorithm::Histogram,
        )
        .await
        .unwrap();
        assert_eq!(diff.hunks.len(), 2);
        assert!(diff.hunks.iter().all(|h| h.stageable));
        // 6 行上下文下首块包含前 3 行（第 1..=3 行）和后 6 行（第 5..=10 行）
        let first_hunk_ctx = diff
            .lines
            .iter()
            .filter(|l| l.hunk_index == Some(0) && l.kind == "context")
            .count();
        assert_eq!(first_hunk_ctx, 9);

        // 在 histogram + context=6 下按块暂存第 0 块
        let staged = stage_hunks_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            false,
            &[0],
            &diff.snapshot,
            diff.generation,
            3,
            6,
            crate::model::DiffAlgorithm::Histogram,
        )
        .await
        .unwrap();
        let staged_diff = load_diff_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            true,
            staged.generation,
            4,
            0,
            0,
            6,
            false,
            crate::model::DiffAlgorithm::Histogram,
        )
        .await
        .unwrap();
        assert_eq!(staged_diff.hunks.len(), 1);
        assert!(staged_diff.lines.iter().any(|l| l.text.contains("line-04-edited")));

        // 按行取消暂存已暂存的新增行
        let added_line = staged_diff
            .lines
            .iter()
            .find(|l| l.kind == "add")
            .cloned()
            .unwrap();
        let del_line = staged_diff
            .lines
            .iter()
            .find(|l| l.kind == "del")
            .cloned()
            .unwrap();
        let unstaged = stage_lines_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            true,
            &[
                DiffLineSelection {
                    hunk_index: del_line.hunk_index.unwrap(),
                    kind: del_line.kind,
                    old_no: del_line.old_no,
                    new_no: del_line.new_no,
                },
                DiffLineSelection {
                    hunk_index: added_line.hunk_index.unwrap(),
                    kind: added_line.kind,
                    old_no: added_line.old_no,
                    new_no: added_line.new_no,
                },
            ],
            &staged_diff.snapshot,
            staged_diff.generation,
            5,
            6,
            crate::model::DiffAlgorithm::Histogram,
        )
        .await
        .unwrap();
        let file_entry = unstaged.files.iter().find(|f| f.path == "app.txt").unwrap();
        assert_eq!(file_entry.staged, crate::model::ChangeKind::None);

        // 外部修改文件后，用旧 snapshot 在 histogram + context=6 下暂存必须被 stale_patch 拒绝
        let stale_diff = load_diff_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            false,
            unstaged.generation,
            6,
            0,
            0,
            6,
            false,
            crate::model::DiffAlgorithm::Histogram,
        )
        .await
        .unwrap();
        base_lines[3] = "line-04-external".to_string();
        fs::write(repo.join("app.txt"), format!("{}\n", base_lines.join("\n"))).unwrap();
        let stale_err = stage_hunks_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            false,
            &[0],
            &stale_diff.snapshot,
            stale_diff.generation,
            7,
            6,
            crate::model::DiffAlgorithm::Histogram,
        )
        .await
        .unwrap_err();
        assert_eq!(stale_err.code, "stale_patch");

        // 在 patience + context=6 下按块放弃第 1 块
        let fresh = load_diff_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            false,
            stale_diff.generation,
            8,
            0,
            0,
            6,
            false,
            crate::model::DiffAlgorithm::Patience,
        )
        .await
        .unwrap();
        let discarded = discard_hunks_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            false,
            &[1],
            &fresh.snapshot,
            fresh.generation,
            9,
            6,
            crate::model::DiffAlgorithm::Patience,
        )
        .await
        .unwrap();
        let after_text = fs::read_to_string(repo.join("app.txt")).unwrap();
        assert!(after_text.contains("line-04-external"));
        assert!(after_text.contains("line-29\n"));
        assert!(!after_text.contains("line-29-edited"));

        // 完整文件模式下 hunk.stageable == false 且写入被拒绝
        let full = load_diff_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            false,
            discarded.snapshot.generation,
            10,
            0,
            0,
            FULL_FILE_CONTEXT,
            false,
            crate::model::DiffAlgorithm::Histogram,
        )
        .await
        .unwrap();
        assert!(full.hunks.iter().all(|h| !h.stageable));
        let full_err = stage_hunks_with_options(
            &backend,
            &repo_path,
            "app.txt",
            None,
            false,
            &[0],
            &full.snapshot,
            full.generation,
            11,
            FULL_FILE_CONTEXT,
            crate::model::DiffAlgorithm::Histogram,
        )
        .await
        .unwrap_err();
        assert_eq!(full_err.code, "full_file_patch_unsupported");
    }
}
