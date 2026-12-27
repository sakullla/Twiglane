use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::AppError;
use crate::git::command::{
    ancestor_command, bisect_mark_command, bisect_refs_command, bisect_reset_command,
    bisect_start_command, bisect_vars_command, commit_header_command, git_paths_command,
    head_record_command, rev_parse_command, status_command,
};
use crate::git::gate::action_key;
use crate::git::history::{parse_history_records, validate_oid};
use crate::git::ops::{
    canonical_existing, git_failure, repo_key, require_git, run_git, status_from_output,
    validate_input_path, Backend,
};
use crate::git::parse::parse_status;
use crate::git::resolve::{attach_generation, ensure_no_index_lock, operation_in_guard};
use crate::git::runner::{ProcessOutput, RealRunner};
use crate::git::schedule::{internal_request_id, CommandSpec, GitJob, JobKind, WriteGuard};
use crate::model::{BisectActionResult, BisectState, StatusSnapshot};

const MAX_REV_CHARS: usize = 200;

fn repo_root(path: &str) -> Result<PathBuf, AppError> {
    let root = canonical_existing(&validate_input_path(path)?)?;
    if !root.join(".git").exists() {
        return Err(AppError::new(
            "not_repository",
            "该目录不是 Git 仓库，未执行二分排查操作。",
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

fn validate_rev_input(raw: &str, label: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_REV_CHARS
        || trimmed.starts_with('-')
        || trimmed.chars().any(|ch| ch == '\0' || ch == '\n' || ch == '\r')
    {
        return Err(AppError::new(
            "bisect_invalid_rev",
            format!("请提供有效的{label}提交标识，未修改仓库。"),
        ));
    }
    Ok(trimmed.to_string())
}

fn resolve_git_path(root: &Path, raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = PathBuf::from(trimmed);
    Some(if path.is_absolute() {
        path
    } else {
        root.join(path)
    })
}

async fn read_git(
    backend: &Backend,
    root: &Path,
    generation: u64,
    request_id: u64,
    command: (PathBuf, Vec<OsString>),
    env: Vec<(OsString, OsString)>,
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
            env,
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
            "无法读取工作区状态，未修改仓库。",
        ));
    }
    parse_status(&output.stdout)
}

async fn bisect_start_path_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Option<PathBuf>, AppError> {
    let (program, args) = git_paths_command(git, root, &["BISECT_START"]);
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
        return Ok(None);
    }
    let line = String::from_utf8_lossy(&output.stdout);
    Ok(line.lines().next().and_then(|raw| resolve_git_path(root, raw)))
}

async fn resolve_commit_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    rev: &str,
    label: &str,
) -> Result<String, AppError> {
    let spec = format!("{rev}^{{commit}}");
    let (program, args) = rev_parse_command(git, root, &spec);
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
        return Err(AppError::new(
            "bisect_invalid_rev",
            format!("找不到指定的{label}提交（{rev}），未启动二分排查。"),
        ));
    }
    let oid = String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_ascii_lowercase();
    validate_oid(&oid).map_err(|_| {
        AppError::new(
            "bisect_invalid_rev",
            format!("无法确认指定的{label}提交标识，未启动二分排查。"),
        )
    })
}

fn parse_bisect_terms(path: Option<&Path>) -> (String, String) {
    let Some(path) = path else {
        return ("bad".to_string(), "good".to_string());
    };
    let Ok(contents) = fs::read_to_string(path) else {
        return ("bad".to_string(), "good".to_string());
    };
    let mut lines = contents
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let bad = lines.next().unwrap_or("bad").to_string();
    let good = lines.next().unwrap_or("good").to_string();
    (bad, good)
}

fn parse_bisect_refs(
    stdout: &[u8],
    bad_term: &str,
    good_term: &str,
) -> (Option<String>, Vec<String>, Vec<String>) {
    let text = String::from_utf8_lossy(stdout);
    let mut bad_oid: Option<String> = None;
    let mut good_oids = Vec::new();
    let mut skip_oids = Vec::new();
    let good_prefix = format!("{good_term}-");
    for line in text.lines() {
        let Some((refname, raw_oid)) = line.split_once('\t') else {
            continue;
        };
        let oid = raw_oid.trim().to_ascii_lowercase();
        if validate_oid(&oid).is_err() {
            continue;
        }
        let Some(suffix) = refname.trim().strip_prefix("refs/bisect/") else {
            continue;
        };
        if suffix == bad_term {
            bad_oid = Some(oid);
        } else if suffix.starts_with(&good_prefix) {
            good_oids.push(oid);
        } else if suffix.starts_with("skip-") {
            skip_oids.push(oid);
        }
    }
    good_oids.sort();
    good_oids.dedup();
    skip_oids.sort();
    skip_oids.dedup();
    (bad_oid, good_oids, skip_oids)
}

#[derive(Debug, Default)]
struct BisectLogHints {
    culprit_oid: Option<String>,
    culprit_summary: Option<String>,
    only_skipped: bool,
}

fn parse_bisect_log(contents: &str) -> BisectLogHints {
    let mut hints = BisectLogHints::default();
    for line in contents.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("# first ") {
            if let Some((_, after_commit)) = rest.split_once(" commit:") {
                let after_commit = after_commit.trim();
                if let Some(inner) = after_commit.strip_prefix('[') {
                    if let Some((oid_raw, summary_raw)) = inner.split_once(']') {
                        let oid = oid_raw.trim().to_ascii_lowercase();
                        if validate_oid(&oid).is_ok() {
                            hints.culprit_oid = Some(oid);
                            let summary = summary_raw.trim();
                            hints.culprit_summary = (!summary.is_empty()).then(|| summary.to_string());
                            hints.only_skipped = false;
                        }
                    }
                }
            }
        } else if trimmed.starts_with("# only skipped commits left to test") {
            hints.only_skipped = true;
            hints.culprit_oid = None;
            hints.culprit_summary = None;
        } else if trimmed.starts_with("# possible first ") {
            hints.only_skipped = true;
        }
    }
    hints
}

fn parse_first_bad_from_stdout(stdout: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some((first, rest)) = trimmed.split_once(' ') {
            if rest.starts_with("is the first ") && rest.contains("commit") {
                let oid = first.trim().to_ascii_lowercase();
                if validate_oid(&oid).is_ok() {
                    return Some(oid);
                }
            }
        }
    }
    None
}

#[derive(Debug, Default)]
struct BisectVars {
    rev: Option<String>,
    nr: Option<u32>,
    all: Option<u32>,
    steps: Option<u32>,
}

fn parse_bisect_vars(stdout: &[u8]) -> BisectVars {
    let mut vars = BisectVars::default();
    let text = String::from_utf8_lossy(stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(value) = trimmed.strip_prefix("bisect_rev=") {
            let cleaned = value.trim().trim_matches('\'').to_ascii_lowercase();
            if validate_oid(&cleaned).is_ok() {
                vars.rev = Some(cleaned);
            }
        } else if let Some(value) = trimmed.strip_prefix("bisect_nr=") {
            vars.nr = value.trim().parse().ok();
        } else if let Some(value) = trimmed.strip_prefix("bisect_all=") {
            vars.all = value.trim().parse().ok();
        } else if let Some(value) = trimmed.strip_prefix("bisect_steps=") {
            vars.steps = value.trim().parse().ok();
        }
    }
    vars
}

fn parse_head_record(stdout: &[u8]) -> (Option<String>, Option<String>) {
    let text = String::from_utf8_lossy(stdout);
    let Some(line) = text.lines().next() else {
        return (None, None);
    };
    let mut parts = line.splitn(3, '\u{1f}');
    let oid = parts
        .next()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| validate_oid(value).is_ok());
    let _parents = parts.next();
    let summary = parts
        .next()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    (oid, summary)
}

async fn load_bisect_state(
    backend: &Backend,
    root: &Path,
    git: &Path,
    generation: u64,
    request_id: u64,
    culprit_hint: Option<&str>,
) -> Result<BisectState, AppError> {
    let (paths_out, generation) = read_git(
        backend,
        root,
        generation,
        request_id,
        git_paths_command(git, root, &["BISECT_START", "BISECT_LOG", "BISECT_TERMS"]),
        Vec::new(),
    )
    .await?;
    if paths_out.exit_code != 0 {
        return Err(git_failure(
            "bisect_state_failed",
            &paths_out,
            "无法检查仓库的二分排查状态。",
        ));
    }
    let text = String::from_utf8_lossy(&paths_out.stdout);
    let mut lines = text.lines();
    let start_path = lines.next().and_then(|raw| resolve_git_path(root, raw));
    let log_path = lines.next().and_then(|raw| resolve_git_path(root, raw));
    let terms_path = lines.next().and_then(|raw| resolve_git_path(root, raw));

    let Some(start_path) = start_path.filter(|path| path.exists()) else {
        return Ok(BisectState {
            active: false,
            generation,
            original_ref: None,
            current_oid: None,
            current_summary: None,
            bad_oid: None,
            good_oids: Vec::new(),
            skip_oids: Vec::new(),
            remaining_steps: None,
            remaining_commits: None,
            culprit_oid: None,
            culprit_summary: None,
            status_note: String::new(),
        });
    };

    let original_ref = fs::read_to_string(&start_path)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let (bad_term, good_term) = parse_bisect_terms(terms_path.as_deref());

    let (refs_out, generation) = read_git(
        backend,
        root,
        generation,
        internal_request_id(),
        bisect_refs_command(git, root),
        Vec::new(),
    )
    .await?;
    let (bad_oid, good_oids, skip_oids) = if refs_out.exit_code == 0 {
        parse_bisect_refs(&refs_out.stdout, &bad_term, &good_term)
    } else {
        (None, Vec::new(), Vec::new())
    };

    let (head_out, generation) = read_git(
        backend,
        root,
        generation,
        internal_request_id(),
        head_record_command(git, root),
        Vec::new(),
    )
    .await?;
    let (current_oid, current_summary) = if head_out.exit_code == 0 {
        parse_head_record(&head_out.stdout)
    } else {
        (None, None)
    };

    let log_hints = log_path
        .as_deref()
        .and_then(|path| fs::read_to_string(path).ok())
        .map(|contents| parse_bisect_log(&contents))
        .unwrap_or_default();

    let mut culprit_oid = culprit_hint
        .map(|oid| oid.to_ascii_lowercase())
        .or(log_hints.culprit_oid);
    let mut culprit_summary = log_hints.culprit_summary;
    let mut remaining_commits = None;
    let mut remaining_steps = None;
    let mut generation = generation;

    if let Some(ref bad) = bad_oid {
        if !good_oids.is_empty() {
            let (vars_out, next_gen) = read_git(
                backend,
                root,
                generation,
                internal_request_id(),
                bisect_vars_command(git, root, bad, &good_oids),
                c_locale_env(),
            )
            .await?;
            generation = next_gen;
            if vars_out.exit_code == 0 {
                let vars = parse_bisect_vars(&vars_out.stdout);
                if culprit_oid.is_some() {
                    remaining_commits = Some(0);
                    remaining_steps = Some(0);
                } else if !log_hints.only_skipped
                    && vars.nr == Some(0)
                    && vars.all == Some(1)
                    && vars.rev.as_deref() == Some(bad.as_str())
                    && !skip_oids.iter().any(|oid| oid == bad)
                {
                    culprit_oid = Some(bad.clone());
                    remaining_commits = Some(0);
                    remaining_steps = Some(0);
                } else {
                    remaining_commits = vars.nr;
                    remaining_steps = vars.steps;
                }
            }
        }
    }

    if let Some(ref culprit) = culprit_oid {
        if culprit_summary.is_none() {
            if current_oid.as_deref() == Some(culprit.as_str()) {
                culprit_summary = current_summary.clone();
            } else {
                let (header_out, next_gen) = read_git(
                    backend,
                    root,
                    generation,
                    internal_request_id(),
                    commit_header_command(git, root, culprit),
                    Vec::new(),
                )
                .await?;
                generation = next_gen;
                if header_out.exit_code == 0 {
                    if let Ok(mut parsed) = parse_history_records(&header_out.stdout) {
                        if let Some(commit) = parsed.pop() {
                            culprit_summary = Some(commit.summary);
                        }
                    }
                }
            }
        }
    }

    let status_note = if let Some(ref culprit) = culprit_oid {
        let short = &culprit[..culprit.len().min(7)];
        match culprit_summary.as_deref() {
            Some(summary) if !summary.is_empty() => {
                format!("已定位首个引入问题的坏提交：{short} {summary}")
            }
            _ => format!("已定位首个引入问题的坏提交：{short}"),
        }
    } else if log_hints.only_skipped {
        "剩余待测提交均已被跳过，无法自动确定唯一的首个坏提交。请结束并重置，或人工核对跳过区间。"
            .to_string()
    } else if bad_oid.is_none() || good_oids.is_empty() {
        "二分排查已启动，等待标记好提交或坏提交以确定排查范围。".to_string()
    } else if let (Some(commits), Some(steps)) = (remaining_commits, remaining_steps) {
        format!("二分排查进行中：约剩 {commits} 个提交待测（预计约 {steps} 步）。")
    } else {
        "二分排查进行中：请测试当前检出的提交并标记为好、坏或跳过。".to_string()
    };

    Ok(BisectState {
        active: true,
        generation,
        original_ref,
        current_oid,
        current_summary,
        bad_oid,
        good_oids,
        skip_oids,
        remaining_steps,
        remaining_commits,
        culprit_oid,
        culprit_summary,
        status_note,
    })
}

/// R3：只读探测当前仓库的 Git Bisect 状态（原生兼容外部终端启动的 bisect）。
#[allow(dead_code)]
pub async fn bisect_state(
    backend: &Backend,
    path: &str,
    generation: u64,
    request_id: u64,
) -> Result<BisectState, AppError> {
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    load_bisect_state(backend, &root, &git.path, generation, request_id, None).await
}

/// R3：启动 Git Bisect（指定已知坏提交与好提交）。
#[allow(dead_code)]
pub async fn bisect_start(
    backend: &Backend,
    path: &str,
    bad_rev: &str,
    good_rev: &str,
    generation: u64,
    request_id: u64,
) -> Result<BisectActionResult, AppError> {
    let root = repo_root(path)?;
    let bad_rev = validate_rev_input(bad_rev, "坏")?;
    let good_rev = validate_rev_input(good_rev, "好")?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("bisect", &repo_key(&root)))?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    let outcome = bisect_start_in_guard(&mut guard, &git.path, &root, &bad_rev, &good_rev).await;
    let generation = guard.finish();
    let culprit_hint = outcome.map_err(|error| attach_generation(error, generation))?;
    let (bisect_state, snapshot) = settle_read!(backend, &root, generation, |current| {
        match read_status(backend, &root, current, internal_request_id()).await {
            Ok(snapshot) => load_bisect_state(
                backend,
                &root,
                &git.path,
                snapshot.generation,
                internal_request_id(),
                culprit_hint.as_deref(),
            )
            .await
            .map(|state| (state, snapshot)),
            Err(error) => Err(error),
        }
    })?;
    let note = if bisect_state.culprit_oid.is_some() {
        bisect_state.status_note.clone()
    } else {
        format!("已启动二分排查。{}", bisect_state.status_note)
    };
    Ok(BisectActionResult {
        generation: bisect_state.generation,
        bisect_state,
        snapshot,
        note,
    })
}

async fn bisect_start_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    bad_rev: &str,
    good_rev: &str,
) -> Result<Option<String>, AppError> {
    ensure_no_index_lock(root)?;
    let snapshot = status_in_guard(guard, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if operation != "none" {
        return Err(AppError::new(
            "bisect_busy",
            format!("仓库正在进行 {operation} 操作，不能启动二分排查。请先完成或中止当前操作。"),
        ));
    }
    if snapshot.files.iter().any(|file| !file.untracked) {
        return Err(AppError::new(
            "bisect_dirty",
            "工作区或暂存区存在未提交改动，不能启动二分排查。请先提交、暂存或清理改动。",
        ));
    }

    let bad_oid = resolve_commit_in_guard(guard, git, root, bad_rev, "坏").await?;
    let good_oid = resolve_commit_in_guard(guard, git, root, good_rev, "好").await?;
    if bad_oid == good_oid {
        return Err(AppError::new(
            "bisect_same_commit",
            "好提交与坏提交相同，无法构成有效二分排查范围。",
        ));
    }

    let (rev_anc_prog, rev_anc_args) = ancestor_command(git, root, &bad_oid, &good_oid);
    let bad_is_ancestor_of_good = guard
        .run(CommandSpec {
            program: rev_anc_prog,
            args: rev_anc_args,
            stdin: None,
            truncate_stdout: false,
            output_limit: None,
            writes: false,
        })
        .await?;
    if bad_is_ancestor_of_good.exit_code == 0 {
        return Err(AppError::new(
            "bisect_invalid_range",
            "所选坏提交是好提交的祖先，无法构成有效二分排查范围。请确认好/坏提交顺序。",
        ));
    }

    let (start_prog, start_args) = bisect_start_command(git, root, &bad_oid, &good_oid);
    let started = guard
        .run_with_env(
            CommandSpec {
                program: start_prog,
                args: start_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            },
            c_locale_env(),
        )
        .await?;
    if started.exit_code != 0 {
        if bisect_start_path_in_guard(guard, git, root)
            .await?
            .is_some_and(|path| path.exists())
        {
            let (reset_prog, reset_args) = bisect_reset_command(git, root);
            let _ = guard
                .run_with_env(
                    CommandSpec {
                        program: reset_prog,
                        args: reset_args,
                        stdin: None,
                        truncate_stdout: false,
                        output_limit: None,
                        writes: true,
                    },
                    c_locale_env(),
                )
                .await;
        }
        return Err(git_failure(
            "bisect_start_failed",
            &started,
            "启动二分排查失败，已恢复仓库原状态。",
        ));
    }

    if !bisect_start_path_in_guard(guard, git, root)
        .await?
        .is_some_and(|path| path.exists())
    {
        return Err(AppError::new(
            "bisect_start_failed",
            "二分排查命令已结束，但未进入排查状态。",
        ));
    }
    Ok(parse_first_bad_from_stdout(&started.stdout))
}

/// R3：标记当前（或指定）提交为 `good` / `bad` / `skip`。
#[allow(dead_code)]
pub async fn bisect_mark(
    backend: &Backend,
    path: &str,
    verdict: &str,
    oid: Option<&str>,
    generation: u64,
    request_id: u64,
) -> Result<BisectActionResult, AppError> {
    let root = repo_root(path)?;
    let verdict = match verdict.trim() {
        "good" => "good",
        "bad" => "bad",
        "skip" => "skip",
        _ => {
            return Err(AppError::new(
                "bisect_invalid_verdict",
                "无效的二分排查标记，仅支持 good、bad 或 skip。",
            ));
        }
    };
    let oid = oid
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(validate_oid)
        .transpose()?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("bisect", &repo_key(&root)))?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    let outcome = bisect_mark_in_guard(&mut guard, &git.path, &root, verdict, oid.as_deref()).await;
    let generation = guard.finish();
    let culprit_hint = outcome.map_err(|error| attach_generation(error, generation))?;
    let (bisect_state, snapshot) = settle_read!(backend, &root, generation, |current| {
        match read_status(backend, &root, current, internal_request_id()).await {
            Ok(snapshot) => load_bisect_state(
                backend,
                &root,
                &git.path,
                snapshot.generation,
                internal_request_id(),
                culprit_hint.as_deref(),
            )
            .await
            .map(|state| (state, snapshot)),
            Err(error) => Err(error),
        }
    })?;
    let note = bisect_state.status_note.clone();
    Ok(BisectActionResult {
        generation: bisect_state.generation,
        bisect_state,
        snapshot,
        note,
    })
}

async fn bisect_mark_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    verdict: &str,
    oid: Option<&str>,
) -> Result<Option<String>, AppError> {
    ensure_no_index_lock(root)?;
    if !bisect_start_path_in_guard(guard, git, root)
        .await?
        .is_some_and(|path| path.exists())
    {
        return Err(AppError::new(
            "bisect_not_active",
            "当前没有进行中的二分排查。",
        ));
    }
    let snapshot = status_in_guard(guard, git, root).await?;
    if snapshot.files.iter().any(|file| !file.untracked) {
        return Err(AppError::new(
            "bisect_dirty",
            "工作区存在未提交改动，无法检出下一个待测提交。当前二分排查状态已保留，请先清理或暂存工作区改动。",
        ));
    }

    let (mark_prog, mark_args) = bisect_mark_command(git, root, verdict, oid);
    let marked = guard
        .run_with_env(
            CommandSpec {
                program: mark_prog,
                args: mark_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            },
            c_locale_env(),
        )
        .await?;
    if marked.exit_code == 2 {
        let lower = format!(
            "{}\n{}",
            String::from_utf8_lossy(&marked.stderr),
            String::from_utf8_lossy(&marked.stdout)
        )
        .to_ascii_lowercase();
        if lower.contains("only 'skip'ped commits left")
            || lower.contains("only skipped commits left")
            || lower.contains("cannot bisect more")
        {
            return Ok(None);
        }
    }
    if marked.exit_code != 0 {
        let lower = format!(
            "{}\n{}",
            String::from_utf8_lossy(&marked.stderr),
            String::from_utf8_lossy(&marked.stdout)
        )
        .to_ascii_lowercase();
        if lower.contains("would be overwritten") || lower.contains("local changes") {
            return Err(AppError::new(
                "bisect_dirty",
                "工作区改动阻止了检出下一个待测提交。当前二分排查状态已保留，请先清理工作区。",
            ));
        }
        return Err(git_failure(
            "bisect_mark_failed",
            &marked,
            "标记二分排查结果失败，当前排查状态已保留。",
        ));
    }
    Ok(parse_first_bad_from_stdout(&marked.stdout))
}

/// R3：结束并重置 Git Bisect，回到启动前的原分支或提交。
#[allow(dead_code)]
pub async fn bisect_reset(
    backend: &Backend,
    path: &str,
    confirm_dirty: bool,
    generation: u64,
    request_id: u64,
) -> Result<BisectActionResult, AppError> {
    let root = repo_root(path)?;
    ensure_no_index_lock(&root)?;
    let git = require_git(backend).await?;
    let _gate = backend
        .actions
        .enter(action_key("bisect", &repo_key(&root)))?;
    let mut guard = backend
        .scheduler
        .lock_write(&repo_key(&root), request_id, generation)
        .await?;
    let outcome = bisect_reset_in_guard(&mut guard, &git.path, &root, confirm_dirty).await;
    let generation = guard.finish();
    let original_ref = outcome.map_err(|error| attach_generation(error, generation))?;
    let (bisect_state, snapshot) = settle_read!(backend, &root, generation, |current| {
        match read_status(backend, &root, current, internal_request_id()).await {
            Ok(snapshot) => load_bisect_state(
                backend,
                &root,
                &git.path,
                snapshot.generation,
                internal_request_id(),
                None,
            )
            .await
            .map(|state| (state, snapshot)),
            Err(error) => Err(error),
        }
    })?;
    let note = match original_ref.as_deref() {
        Some(orig) if !orig.is_empty() => format!("已结束二分排查并回到 {orig}。"),
        _ => "已结束二分排查并回到原分支。".to_string(),
    };
    Ok(BisectActionResult {
        generation: bisect_state.generation,
        bisect_state,
        snapshot,
        note,
    })
}

async fn bisect_reset_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    confirm_dirty: bool,
) -> Result<Option<String>, AppError> {
    ensure_no_index_lock(root)?;
    let Some(start_path) = bisect_start_path_in_guard(guard, git, root)
        .await?
        .filter(|path| path.exists())
    else {
        return Err(AppError::new(
            "bisect_not_active",
            "当前没有进行中的二分排查。",
        ));
    };
    let original_ref = fs::read_to_string(&start_path)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let snapshot = status_in_guard(guard, git, root).await?;
    if !confirm_dirty && snapshot.files.iter().any(|file| !file.untracked) {
        return Err(AppError::new(
            "bisect_dirty",
            "工作区存在未提交改动，结束二分排查可能与切回原分支冲突。请先清理改动，或确认继续重置。",
        ));
    }

    let (reset_prog, reset_args) = bisect_reset_command(git, root);
    let reset = guard
        .run_with_env(
            CommandSpec {
                program: reset_prog,
                args: reset_args,
                stdin: None,
                truncate_stdout: false,
                output_limit: None,
                writes: true,
            },
            c_locale_env(),
        )
        .await?;
    if reset.exit_code != 0 {
        let lower = format!(
            "{}\n{}",
            String::from_utf8_lossy(&reset.stderr),
            String::from_utf8_lossy(&reset.stdout)
        )
        .to_ascii_lowercase();
        if lower.contains("would be overwritten") || lower.contains("local changes") {
            return Err(AppError::new(
                "bisect_dirty",
                "工作区未提交改动阻止了重置回原分支，当前二分排查状态仍保留。请先清理或暂存工作区改动。",
            ));
        }
        return Err(git_failure(
            "bisect_reset_failed",
            &reset,
            "结束二分排查失败，当前排查状态仍保留。",
        ));
    }
    Ok(original_ref)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ops::open_repository;
    use crate::git::resolve::discard_changes;
    use crate::test_support::{git_fixture, system_git};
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

    fn init_linear_commits(repo: &Path, count: usize) -> Vec<String> {
        git(repo, &["init", "-b", "main"]);
        let mut oids = Vec::new();
        for i in 1..=count {
            fs::write(repo.join("app.txt"), format!("version {i}\n")).unwrap();
            git(repo, &["add", "app.txt"]);
            git(repo, &["commit", "-m", &format!("commit {i}")]);
            oids.push(git(repo, &["rev-parse", "HEAD"]));
        }
        oids
    }

    /// 二分查找收敛并还原，可接管与跳过，脏、反向与过期起点被拒绝。
    #[test]
    fn bisect_converges_restores_and_rejects_unsafe_starts() {
        crate::test_support::steps![
            async bisect_converges_and_resets_to_original_branch,
            async bisect_takes_over_external_session_and_supports_skip_and_blocks_discard,
            async bisect_start_rejects_dirty_same_commit_reversed_range_and_stale,
            async bisect_mark_handles_exit_code_2_when_only_skipped_commits_remain,
        ];
    }

    async fn bisect_converges_and_resets_to_original_branch() {
        let fixture = git_fixture("bisect-converge");
        let repo = fixture.repo("repo");
        let oids = init_linear_commits(&repo, 5);
        // Commit index 2 (version 3) introduces the regression.
        let culprit = oids[2].clone();
        let backend = fixture.backend();
        let opened = open_repository(&backend, repo.to_str().unwrap(), 1).await.unwrap();

        let idle = bisect_state(&backend, repo.to_str().unwrap(), opened.generation, 2)
            .await
            .unwrap();
        assert!(!idle.active);

        let started = bisect_start(
            &backend,
            repo.to_str().unwrap(),
            &oids[4],
            &oids[0],
            opened.generation,
            3,
        )
        .await
        .unwrap();
        assert!(started.bisect_state.active);
        assert_eq!(started.bisect_state.original_ref.as_deref(), Some("main"));
        assert_eq!(started.bisect_state.bad_oid.as_deref(), Some(oids[4].as_str()));
        assert_eq!(started.bisect_state.good_oids, vec![oids[0].clone()]);

        let mut current_state = started.bisect_state;
        let mut req_id = 10u64;
        for _ in 0..8 {
            if current_state.culprit_oid.is_some() {
                break;
            }
            let content = fs::read_to_string(repo.join("app.txt")).unwrap();
            let version: usize = content
                .trim()
                .strip_prefix("version ")
                .unwrap()
                .parse()
                .unwrap();
            let verdict = if version >= 3 { "bad" } else { "good" };
            let next = bisect_mark(
                &backend,
                repo.to_str().unwrap(),
                verdict,
                None,
                current_state.generation,
                req_id,
            )
            .await
            .unwrap();
            req_id += 1;
            current_state = next.bisect_state;
        }

        assert_eq!(current_state.culprit_oid.as_deref(), Some(culprit.as_str()));
        assert_eq!(current_state.culprit_summary.as_deref(), Some("commit 3"));
        assert_eq!(current_state.remaining_commits, Some(0));
        assert_eq!(current_state.remaining_steps, Some(0));

        let reset = bisect_reset(
            &backend,
            repo.to_str().unwrap(),
            false,
            current_state.generation,
            req_id,
        )
        .await
        .unwrap();
        assert!(!reset.bisect_state.active);
        assert_eq!(reset.snapshot.branch.name.as_deref(), Some("main"));
        assert!(!reset.snapshot.branch.detached);
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), oids[4]);
    }

    async fn bisect_takes_over_external_session_and_supports_skip_and_blocks_discard() {
        let fixture = git_fixture("bisect-external");
        let repo = fixture.repo("repo");
        let oids = init_linear_commits(&repo, 5);
        git(&repo, &["bisect", "start", &oids[4], &oids[0]]);

        let backend = fixture.backend();
        let opened = open_repository(&backend, repo.to_str().unwrap(), 1).await.unwrap();
        let state = bisect_state(&backend, repo.to_str().unwrap(), opened.generation, 2)
            .await
            .unwrap();
        assert!(state.active);
        assert_eq!(state.original_ref.as_deref(), Some("main"));
        assert_eq!(state.bad_oid.as_deref(), Some(oids[4].as_str()));
        assert_eq!(state.good_oids, vec![oids[0].clone()]);

        // Skip current tested commit.
        let tested = state.current_oid.clone().unwrap();
        let skipped = bisect_mark(
            &backend,
            repo.to_str().unwrap(),
            "skip",
            None,
            state.generation,
            3,
        )
        .await
        .unwrap();
        assert!(skipped.bisect_state.skip_oids.contains(&tested));

        // Dirty worktree during bisect: discard_changes MUST be blocked with discard_busy,
        // and bisect_mark MUST fail with bisect_dirty while preserving active bisect.
        fs::write(repo.join("app.txt"), "dirty during bisect\n").unwrap();
        let discard_err = discard_changes(
            &backend,
            repo.to_str().unwrap(),
            &["app.txt".to_string()],
            true,
            skipped.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(discard_err.code, "discard_busy");

        let mark_err = bisect_mark(
            &backend,
            repo.to_str().unwrap(),
            "good",
            None,
            skipped.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(mark_err.code, "bisect_dirty");

        // Reset with confirm_dirty = false is also rejected.
        let reset_err = bisect_reset(
            &backend,
            repo.to_str().unwrap(),
            false,
            skipped.generation,
            6,
        )
        .await
        .unwrap_err();
        assert_eq!(reset_err.code, "bisect_dirty");

        // Still active!
        let still_active = bisect_state(&backend, repo.to_str().unwrap(), skipped.generation, 7)
            .await
            .unwrap();
        assert!(still_active.active);
    }

    async fn bisect_start_rejects_dirty_same_commit_reversed_range_and_stale() {
        let fixture = git_fixture("bisect-guards");
        let repo = fixture.repo("repo");
        let oids = init_linear_commits(&repo, 4);
        let backend = fixture.backend();
        let opened = open_repository(&backend, repo.to_str().unwrap(), 1).await.unwrap();

        // Stale generation rejected.
        let stale = bisect_start(
            &backend,
            repo.to_str().unwrap(),
            &oids[3],
            &oids[0],
            opened.generation + 99,
            2,
        )
        .await
        .unwrap_err();
        assert_eq!(stale.code, "stale");

        // Same commit rejected.
        let same = bisect_start(
            &backend,
            repo.to_str().unwrap(),
            &oids[2],
            &oids[2],
            opened.generation,
            3,
        )
        .await
        .unwrap_err();
        assert_eq!(same.code, "bisect_same_commit");

        // Reversed range (bad is ancestor of good) rejected.
        let reversed = bisect_start(
            &backend,
            repo.to_str().unwrap(),
            &oids[0],
            &oids[3],
            opened.generation,
            4,
        )
        .await
        .unwrap_err();
        assert_eq!(reversed.code, "bisect_invalid_range");

        // Dirty worktree rejected.
        fs::write(repo.join("app.txt"), "modified\n").unwrap();
        let dirty = bisect_start(
            &backend,
            repo.to_str().unwrap(),
            &oids[3],
            &oids[0],
            opened.generation,
            5,
        )
        .await
        .unwrap_err();
        assert_eq!(dirty.code, "bisect_dirty");

        let state = bisect_state(&backend, repo.to_str().unwrap(), opened.generation, 6)
            .await
            .unwrap();
        assert!(!state.active);
    }

    async fn bisect_mark_handles_exit_code_2_when_only_skipped_commits_remain() {
        let fixture = git_fixture("bisect-only-skipped");
        let repo = fixture.repo("repo");
        // 3 linear commits: c1 (good), c2 (only candidate), c3 (bad).
        let oids = init_linear_commits(&repo, 3);
        let backend = fixture.backend();
        let opened = open_repository(&backend, repo.to_str().unwrap(), 1)
            .await
            .unwrap();

        let started = bisect_start(
            &backend,
            repo.to_str().unwrap(),
            &oids[2],
            &oids[0],
            opened.generation,
            2,
        )
        .await
        .unwrap();
        assert_eq!(started.bisect_state.current_oid.as_deref(), Some(oids[1].as_str()));

        // Skipping the sole remaining candidate makes Git exit with code 2 and write
        // `# only skipped commits left to test` to BISECT_LOG. bisect_mark must succeed
        // and return the refreshed BisectActionResult instead of failing.
        let skipped = bisect_mark(
            &backend,
            repo.to_str().unwrap(),
            "skip",
            None,
            started.generation,
            3,
        )
        .await
        .unwrap();
        assert!(skipped.bisect_state.active);
        assert!(skipped.bisect_state.culprit_oid.is_none());
        assert!(skipped.bisect_state.skip_oids.contains(&oids[1]));
        assert!(
            skipped.bisect_state.status_note.contains("跳过"),
            "expected only-skipped status note, got: {}",
            skipped.bisect_state.status_note
        );
    }
}
