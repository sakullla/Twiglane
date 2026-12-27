//! 交互式变基：计划、执行与 Git 编辑器助手。
//!
//! Git 的交互式变基只能经编辑器修改待办清单与提交说明。这里不启动用户的编辑器，而是把
//! `GIT_SEQUENCE_EDITOR` / `GIT_EDITOR` 指向本程序自己的助手模式
//! （`'<本程序>' --twiglane-rebase-editor todo|message`）。助手只读写两样东西：
//!
//! - 收到 `git-rebase-todo`：先核对 Git 生成的清单与已确认计划是同一组提交，再整份写入计划的清单；
//!   不一致时以失败退出，Git 随即放弃这次变基，不改写任何提交。
//! - 收到提交说明文件：按 `rebase-merge/done` 最后一项的提交找到计划里的说明并写入；
//!   计划里没有说明的提交保持 Git 给出的原文。
//!
//! 编辑器命令只包含本程序路径（单引号转义）与固定参数，不含用户输入；计划目录经环境变量
//! `TWIGLANE_REBASE_PLAN` 传给助手。计划放在 `<git-dir>/twiglane-rebase/plan.json`，变基完成或中止
//! 后删除。冲突后继续时，只有计划的 `origHead` 与 `rebase-merge/orig-head` 一致才附上同样的环境，
//! 这样继续仍按计划写说明。

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::command::{
    ancestor_command, branch_contains_command, git_path_command, interactive_rebase_command,
    interactive_rebase_log_command, push_reflog_command, remote_branch_refs_command,
    rev_parse_command,
};
use crate::gate::action_key;
use crate::ops::{git_failure, repo_key, require_git, Backend};
use crate::resolve::{
    attach_generation, classified_git, ensure_no_index_lock, operation_from_snapshot,
    operation_in_guard, parse_push_reflog, read_status, repo_root, run_read,
    run_spec, status_in_guard, write_lock,
};
use crate::runner::{run_process, ProcessOutput, RealRunner, RunnerError};
use crate::schedule::{internal_request_id, WriteGuard};
use crate::model::{
    GitActivityKind, InteractiveRebasePlan, InteractiveRebaseResult, RebasePlanCommit, RebaseStep,
    StatusSnapshot, MAX_DRAFT_CHARS,
};
use crate::redact::contains_secret;

/// 助手模式的命令行标志。
pub(crate) const EDITOR_FLAG: &str = "--twiglane-rebase-editor";
/// 传给助手的计划目录。
pub(crate) const PLAN_ENV: &str = "TWIGLANE_REBASE_PLAN";
/// `<git-dir>` 下的计划目录名。
pub(crate) const PLAN_DIR: &str = "twiglane-rebase";
const PLAN_FILE: &str = "plan.json";
/// 一次交互式变基最多编辑的提交数。
pub(crate) const PLAN_LIMIT: usize = 200;
const PLAN_VERSION: u32 = 1;

/// 测试里由测试进程自身充当助手（见 tests::editor_process）。
#[cfg(test)]
pub(crate) static TEST_EDITOR_PREFIX: std::sync::OnceLock<String> = std::sync::OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TodoLine {
    pub action: String,
    pub oid: String,
}

/// 写给助手的计划：确认过的待办清单与各提交（含压缩组成员）的最终说明。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditorPlan {
    pub version: u32,
    pub orig_head: String,
    pub onto: String,
    pub todo: Vec<TodoLine>,
    pub messages: BTreeMap<String, String>,
}

impl EditorPlan {
    pub(crate) fn todo_text(&self) -> String {
        let mut text = String::new();
        for line in &self.todo {
            text.push_str(&line.action);
            text.push(' ');
            text.push_str(&line.oid);
            text.push('\n');
        }
        text
    }
}

// ---------------------------------------------------------------------------
// 助手模式
// ---------------------------------------------------------------------------

/// 进程入口：参数为 `--twiglane-rebase-editor <todo|message> <file>` 时执行助手并退出。
/// 其他参数直接返回，交给正常启动流程。
pub fn handle_rebase_editor() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if args.first().map(OsString::as_os_str) != Some(std::ffi::OsStr::new(EDITOR_FLAG)) {
        return;
    }
    let code = match helper_from_args(&args[1..]) {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("twiglane rebase editor: {message}");
            1
        }
    };
    std::process::exit(code);
}

fn helper_from_args(args: &[OsString]) -> Result<(), String> {
    let [mode, file] = args else {
        return Err("参数不完整".to_string());
    };
    let mode = mode.to_str().ok_or("未知模式")?;
    let plan_dir = std::env::var_os(PLAN_ENV).ok_or("缺少计划目录")?;
    run_editor(mode, Path::new(file), Path::new(&plan_dir))
}

/// 助手逻辑：`todo` 写入计划清单，`message` 按计划写入提交说明。
pub(crate) fn run_editor(mode: &str, file: &Path, plan_dir: &Path) -> Result<(), String> {
    if plan_dir.file_name().and_then(|name| name.to_str()) != Some(PLAN_DIR) {
        return Err("计划目录无效".to_string());
    }
    let raw = std::fs::read(plan_dir.join(PLAN_FILE)).map_err(|error| format!("无法读取计划：{error}"))?;
    let plan: EditorPlan = serde_json::from_slice(&raw).map_err(|error| format!("计划无法解析：{error}"))?;
    if plan.version != PLAN_VERSION {
        return Err("计划版本不受支持".to_string());
    }
    match mode {
        "todo" => {
            let generated = std::fs::read_to_string(file).map_err(|error| format!("无法读取待办清单：{error}"))?;
            check_generated_todo(&generated, &plan)?;
            std::fs::write(file, plan.todo_text()).map_err(|error| format!("无法写入待办清单：{error}"))
        }
        "message" => {
            let done_path = plan_dir
                .parent()
                .ok_or("计划目录无效")?
                .join("rebase-merge")
                .join("done");
            let done = std::fs::read_to_string(&done_path).unwrap_or_default();
            match planned_message(&plan, &done) {
                Some(message) => std::fs::write(file, format!("{message}\n"))
                    .map_err(|error| format!("无法写入提交说明：{error}")),
                // 计划里没有这条提交的说明：保持 Git 给出的原文。
                None => Ok(()),
            }
        }
        _ => Err("未知模式".to_string()),
    }
}

/// Git 生成的清单必须恰好是计划里的那组提交（Git 给出的是缩写，按前缀匹配）。
pub(crate) fn check_generated_todo(generated: &str, plan: &EditorPlan) -> Result<(), String> {
    let listed: Vec<String> = generated
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| {
            let mut parts = line.split_whitespace();
            let command = parts.next().unwrap_or("");
            if !matches!(command, "pick" | "p") {
                return Err(format!("待办清单含有意外的指令：{command}"));
            }
            parts
                .next()
                .map(|oid| oid.to_ascii_lowercase())
                .filter(|oid| oid.len() >= 4 && oid.bytes().all(|byte| byte.is_ascii_hexdigit()))
                .ok_or_else(|| "待办清单的提交标识无效".to_string())
        })
        .collect::<Result<_, _>>()?;
    if listed.len() != plan.todo.len() {
        return Err("Git 列出的提交与确认的计划不一致".to_string());
    }
    let mut matched = HashSet::new();
    for short in &listed {
        let hits: Vec<&TodoLine> = plan.todo.iter().filter(|line| line.oid.starts_with(short.as_str())).collect();
        if hits.len() != 1 || !matched.insert(hits[0].oid.clone()) {
            return Err("Git 列出的提交与确认的计划不一致".to_string());
        }
    }
    Ok(())
}

/// `rebase-merge/done` 最后一条指令对应提交的计划说明。
pub(crate) fn planned_message<'a>(plan: &'a EditorPlan, done: &str) -> Option<&'a str> {
    let last = done
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty() && !line.starts_with('#'))?;
    let mut parts = last.split_whitespace();
    parts.next()?;
    let mut oid = parts.next()?;
    if oid == "-C" || oid == "-c" {
        oid = parts.next()?;
    }
    let oid = oid.to_ascii_lowercase();
    if oid.len() < 4 {
        return None;
    }
    let mut hits = plan.messages.iter().filter(|(key, _)| key.starts_with(oid.as_str()));
    let (_, message) = hits.next()?;
    hits.next().is_none().then_some(message.as_str())
}

/// POSIX sh 单引号转义：Git 经 sh 执行编辑器命令，路径里的空格与引号都原样保留。
pub(crate) fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

fn editor_prefix() -> Result<String, AppError> {
    #[cfg(test)]
    if let Some(prefix) = TEST_EDITOR_PREFIX.get() {
        return Ok(prefix.clone());
    }
    let exe = std::env::current_exe().map_err(|_| {
        AppError::new("rebase_editor", "找不到本程序路径，无法执行交互式变基。未改写提交。")
    })?;
    let exe = exe.to_str().ok_or_else(|| {
        AppError::new("rebase_editor", "本程序路径含有无法传给 Git 的字符，未改写提交。")
    })?;
    Ok(format!("{} {EDITOR_FLAG}", shell_quote(&portable_path(exe))))
}

/// Windows 上 Git 自带的 sh 同样接受正斜杠路径；统一成正斜杠，避免反斜杠被当成转义。
fn portable_path(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_string()
    }
}

/// 指向助手的编辑器环境。
pub(crate) fn editor_env(plan_dir: &Path) -> Result<Vec<(OsString, OsString)>, AppError> {
    let prefix = editor_prefix()?;
    Ok(vec![
        (OsString::from("GIT_SEQUENCE_EDITOR"), OsString::from(format!("{prefix} todo"))),
        (OsString::from("GIT_EDITOR"), OsString::from(format!("{prefix} message"))),
        (OsString::from(PLAN_ENV), plan_dir.as_os_str().to_os_string()),
    ])
}

/// 按计划执行时附加的 Git 全局配置：提交说明原样保留（`verbatim`），不按注释字符删行——
/// 计划里的说明就是预览给用户看的全文，以 `#` 开头的行也属于说明。注释字符固定为 `#`，
/// 使 Git 生成的待办清单注释与 `check_generated_todo` 的约定一致。
pub(crate) fn plan_config_args() -> [OsString; 4] {
    [
        OsString::from("-c"),
        OsString::from("commit.cleanup=verbatim"),
        OsString::from("-c"),
        OsString::from("core.commentChar=#"),
    ]
}

/// 在已持有的写锁内运行一条带编辑器助手环境的 Git 写命令。
pub(crate) async fn run_with_editor(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    command: (PathBuf, Vec<OsString>),
    plan_dir: &Path,
) -> Result<ProcessOutput, AppError> {
    Box::pin(async move {
        let env = editor_env(plan_dir)?;
        guard.mark_written();
        let (program, command_args) = command;
        let mut args: Vec<OsString> = plan_config_args().into();
        args.extend(command_args);
        let mut request = backend.runner.base_request(program, args, backend.shutdown.clone());
        let log_args = request.args.clone();
        request.extra_env.extend(env);
        let started = Instant::now();
        let result = run_process(request).await;
        backend.scheduler.activity().record_outcome(
            guard.repo_key(),
            GitActivityKind::Write,
            &log_args,
            started.elapsed(),
            &result,
        );
        result.map_err(|error| match error {
            RunnerError::Timeout => AppError::new("timeout", "操作超时并已停止。"),
            RunnerError::OutputLimit => AppError::new("output_limit", "命令输出超过上限，已停止读取。"),
            RunnerError::Cancelled => AppError::new("cancelled", "操作已取消。"),
            RunnerError::Spawn(message) => AppError::new(
                "git_spawn",
                format!("无法启动 Git：{}", crate::redact::redact_error_text(&message)),
            ),
            RunnerError::Io(message) => AppError::new(
                "git_io",
                format!("读取 Git 输出失败：{}", crate::redact::redact_error_text(&message)),
            ),
        })
    })
    .await
}

// ---------------------------------------------------------------------------
// 计划目录
// ---------------------------------------------------------------------------

async fn git_path_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
    name: &str,
) -> Result<PathBuf, AppError> {
    let output = run_spec(guard, git_path_command(git, root, name), false, false).await?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.exit_code != 0 || text.is_empty() {
        return Err(git_failure("rebase_failed", &output, "无法定位仓库的 Git 目录，未改写提交。"));
    }
    let path = PathBuf::from(text);
    Ok(if path.is_absolute() { path } else { root.join(path) })
}

/// 当前进行中的变基由本程序按计划发起时返回计划目录（用于继续时附上助手环境）。
pub(crate) async fn active_plan_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<Option<PathBuf>, AppError> {
    let plan_dir = git_path_in_guard(guard, git, root, PLAN_DIR).await?;
    let Ok(raw) = std::fs::read(plan_dir.join(PLAN_FILE)) else {
        return Ok(None);
    };
    let Ok(plan) = serde_json::from_slice::<EditorPlan>(&raw) else {
        return Ok(None);
    };
    let orig = git_path_in_guard(guard, git, root, "rebase-merge/orig-head").await?;
    let current = std::fs::read_to_string(orig).unwrap_or_default();
    Ok((current.trim().eq_ignore_ascii_case(&plan.orig_head)).then_some(plan_dir))
}

/// 变基完成或中止后删除计划目录；目录不存在不算错误。
pub(crate) async fn remove_plan_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    git: &Path,
    root: &Path,
) -> Result<(), AppError> {
    let plan_dir = git_path_in_guard(guard, git, root, PLAN_DIR).await?;
    remove_plan_dir(&plan_dir);
    Ok(())
}

fn remove_plan_dir(plan_dir: &Path) {
    if plan_dir.file_name().and_then(|name| name.to_str()) == Some(PLAN_DIR) {
        let _ = std::fs::remove_dir_all(plan_dir);
    }
}

// ---------------------------------------------------------------------------
// 计划构造
// ---------------------------------------------------------------------------

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new("rebase_plan_invalid", message)
}

fn normalize_plan_message(message: &str) -> Result<String, AppError> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(AppError::new("empty_message", "提交说明不能为空，未开始变基。"));
    }
    if trimmed.chars().count() > MAX_DRAFT_CHARS {
        return Err(AppError::new("message_too_large", "提交说明过长，未开始变基。"));
    }
    if trimmed.contains('\0') {
        return Err(invalid("提交说明含有无法写入的字符，未开始变基。"));
    }
    if contains_secret(trimmed) {
        return Err(AppError::new(
            "draft_secret",
            "提交说明包含疑似凭据或私钥，未开始变基。",
        ));
    }
    Ok(trimmed.to_string())
}

/// 由确认的步骤（最终顺序）构造计划。`commits` 为 `base..HEAD` 由旧到新。
///
/// 规则：步骤恰好覆盖每个提交一次；第一个保留的步骤必须是 pick/reword；至少保留一个提交；
/// reword 必须带说明；说明只写在一组（pick/reword 加其后连续的 squash/fixup，跨过 drop）的第一步上，
/// 作为这一组最终提交的说明——组里没有 squash 时第一步改为 reword。
pub(crate) fn build_plan(
    commits: &[RebasePlanCommit],
    steps: &[RebaseStep],
    orig_head: &str,
    onto: &str,
) -> Result<EditorPlan, AppError> {
    if steps.len() != commits.len() {
        return Err(invalid("变基步骤与提交列表不一致。请重新打开交互式变基。"));
    }
    let known: HashSet<&str> = commits.iter().map(|commit| commit.oid.as_str()).collect();
    let mut seen = HashSet::new();
    let mut normalized = Vec::with_capacity(steps.len());
    for step in steps {
        let oid = step.oid.trim().to_ascii_lowercase();
        if !known.contains(oid.as_str()) || !seen.insert(oid.clone()) {
            return Err(invalid("变基步骤与提交列表不一致。请重新打开交互式变基。"));
        }
        let action = step.action.trim().to_ascii_lowercase();
        if !matches!(action.as_str(), "pick" | "reword" | "squash" | "fixup" | "drop") {
            return Err(invalid(format!("不支持的变基动作 {action}。")));
        }
        let message = match step.message.as_deref() {
            Some(message) if !message.trim().is_empty() => Some(normalize_plan_message(message)?),
            _ => None,
        };
        if message.is_some() && !matches!(action.as_str(), "pick" | "reword") {
            return Err(invalid("说明只能写在一组提交的第一个提交上。"));
        }
        if action == "reword" && message.is_none() {
            return Err(AppError::new("empty_message", "改说明的提交需要填写新说明，未开始变基。"));
        }
        normalized.push((oid, action, message));
    }
    let kept: Vec<usize> = (0..normalized.len()).filter(|index| normalized[*index].1 != "drop").collect();
    let Some(first) = kept.first() else {
        return Err(invalid("至少要保留一个提交。要丢弃全部提交，请改用操作记录或重置。"));
    };
    if matches!(normalized[*first].1.as_str(), "squash" | "fixup") {
        return Err(invalid("第一个保留的提交不能压缩到前一个提交里。"));
    }
    let unchanged = normalized.len() == commits.len()
        && normalized
            .iter()
            .zip(commits)
            .all(|((oid, action, message), commit)| oid == &commit.oid && action == "pick" && message.is_none());
    if unchanged {
        return Err(AppError::new("rebase_noop", "计划与当前历史相同，没有需要改写的提交。"));
    }
    // 分组：每个 pick/reword 开始一组，其后的 squash/fixup 归入该组（drop 不打断分组）。
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for index in &kept {
        match normalized[*index].1.as_str() {
            "squash" | "fixup" => groups.last_mut().expect("首个保留步骤已核对").push(*index),
            _ => groups.push(vec![*index]),
        }
    }
    // 每一组都记下最终说明（随组写入每个成员）：没有填写说明时，压缩组按预览拼接第一步与各 squash 的说明，
    // 其余沿用第一步原文。Git 在任何时候（含冲突后继续）打开编辑器，助手都写入这份说明，
    // 不留下 Git 生成的注释行。
    let original: BTreeMap<&str, &str> =
        commits.iter().map(|commit| (commit.oid.as_str(), commit.message.trim())).collect();
    let mut messages = BTreeMap::new();
    for group in &groups {
        let head = group[0];
        let has_squash = group.iter().skip(1).any(|index| normalized[*index].1 == "squash");
        let message = match normalized[head].2.clone() {
            Some(message) => {
                if !has_squash {
                    normalized[head].1 = "reword".to_string();
                }
                message
            }
            None => {
                let parts = std::iter::once(head).chain(
                    group.iter().skip(1).copied().filter(|index| normalized[*index].1 == "squash"),
                );
                let joined = parts
                    .filter_map(|index| original.get(normalized[index].0.as_str()).copied())
                    .filter(|text| !text.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n\n");
                if joined.is_empty() {
                    continue;
                }
                joined
            }
        };
        for index in group {
            messages.insert(normalized[*index].0.clone(), message.clone());
        }
    }
    let todo = normalized
        .into_iter()
        .map(|(oid, action, _)| TodoLine { action, oid })
        .collect();
    Ok(EditorPlan {
        version: PLAN_VERSION,
        orig_head: orig_head.to_string(),
        onto: onto.to_string(),
        todo,
        messages,
    })
}

// ---------------------------------------------------------------------------
// 读取：计划与执行共用
// ---------------------------------------------------------------------------

enum Reader<'g, 'a> {
    Read { backend: &'a Backend, root: &'a Path, generation: u64 },
    Guard(&'g mut WriteGuard<'a, RealRunner>),
}

impl Reader<'_, '_> {
    async fn run(&mut self, command: (PathBuf, Vec<OsString>)) -> Result<ProcessOutput, AppError> {
        match self {
            Reader::Read { backend, root, generation } => {
                let (output, next) = run_read(backend, root, *generation, internal_request_id(), command).await?;
                *generation = next;
                Ok(output)
            }
            Reader::Guard(guard) => run_spec(guard, command, false, false).await,
        }
    }

    fn generation(&self) -> u64 {
        match self {
            Reader::Read { generation, .. } => *generation,
            Reader::Guard(_) => 0,
        }
    }
}

struct Gathered {
    branch: String,
    head: String,
    commits: Vec<RebasePlanCommit>,
    published_refs: Vec<String>,
    published: bool,
}

fn validate_oid(oid: &str) -> Option<String> {
    let oid = oid.trim().to_ascii_lowercase();
    ((oid.len() == 40 || oid.len() == 64) && oid.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(oid)
}

fn validate_base(base: &str) -> Result<String, AppError> {
    validate_oid(base).ok_or_else(|| AppError::new("rebase_base", "变基起点不是有效的提交标识，未开始变基。"))
}

fn tracked_dirty(snapshot: &StatusSnapshot) -> usize {
    snapshot.files.iter().filter(|file| !file.untracked).count()
}

/// 计划与执行共同的前置条件（不含 HEAD 是否变化）。
fn blocker(snapshot: &StatusSnapshot, operation: &str) -> Option<AppError> {
    if operation != "none" {
        return Some(AppError::new(
            "rebase_operation",
            "仓库有进行中的合并、变基或冲突。请先完成或中止，未开始交互式变基。",
        ));
    }
    if snapshot.branch.detached
        || snapshot.branch.unborn
        || snapshot.branch.name.as_deref().is_none_or(str::is_empty)
    {
        return Some(AppError::new(
            "rebase_detached",
            "当前不在本地分支上（游离 HEAD），未开始交互式变基。请先切换到要改写的分支。",
        ));
    }
    let dirty = tracked_dirty(snapshot);
    if dirty > 0 {
        return Some(AppError::new(
            "rebase_dirty",
            format!("暂存区或工作区有 {dirty} 处未提交改动。请先提交或临时保存，未开始交互式变基。"),
        ));
    }
    None
}

async fn gather(
    reader: &mut Reader<'_, '_>,
    git: &Path,
    root: &Path,
    snapshot: &StatusSnapshot,
    base: &str,
) -> Result<Gathered, AppError> {
    let branch = snapshot.branch.name.clone().unwrap_or_default();
    let head = snapshot
        .branch
        .head_oid
        .clone()
        .ok_or_else(|| AppError::new("rebase_detached", "当前分支还没有提交，未开始交互式变基。"))?;
    let verified = reader.run(rev_parse_command(git, root, &format!("{base}^{{commit}}"))).await?;
    if verified.exit_code != 0 {
        return Err(AppError::new("rebase_base", "变基起点不存在或不是提交，未开始变基。"));
    }
    if base == head {
        return Err(AppError::new("rebase_empty", "起点之后没有提交，没有可以改写的内容。"));
    }
    let ancestor = reader.run(ancestor_command(git, root, base, &head)).await?;
    if ancestor.exit_code != 0 {
        return Err(AppError::new(
            "rebase_base",
            "变基起点不在当前分支的历史上，未开始变基。",
        ));
    }
    let log = reader
        .run(interactive_rebase_log_command(git, root, &format!("{base}..{head}"), PLAN_LIMIT + 1))
        .await?;
    if log.exit_code != 0 || log.stdout_truncated {
        return Err(git_failure("history_failed", &log, "无法读取要改写的提交。"));
    }
    let records = parse_plan_log(&log.stdout);
    if records.is_empty() {
        return Err(AppError::new("rebase_empty", "起点之后没有提交，没有可以改写的内容。"));
    }
    if records.len() > PLAN_LIMIT {
        return Err(AppError::new(
            "rebase_too_many",
            format!("起点之后超过 {PLAN_LIMIT} 个提交，交互式变基一次最多编辑 {PLAN_LIMIT} 个。请选择更近的起点。"),
        ));
    }
    if records.iter().any(|(_, parents)| parents.len() > 1) {
        return Err(AppError::new(
            "rebase_merge_commits",
            "范围内有合并提交。交互式变基不会重放合并提交，未开始变基。",
        ));
    }
    let mut commits: Vec<RebasePlanCommit> = records.into_iter().map(|(commit, _)| commit).collect();
    commits.reverse();
    let (published, published_refs) = published_state(reader, git, root, &branch, &commits).await?;
    Ok(Gathered { branch, head, commits, published_refs, published })
}

/// 已推送判断（只读本地记录，不联网）：最旧的提交出现在任一远程跟踪分支上，
/// 或同名远程跟踪分支的本地推送记录里出现过范围内任一提交。记录无法解析时按已推送处理。
async fn published_state(
    reader: &mut Reader<'_, '_>,
    git: &Path,
    root: &Path,
    branch: &str,
    commits: &[RebasePlanCommit],
) -> Result<(bool, Vec<String>), AppError> {
    let Some(oldest) = commits.first() else {
        return Ok((false, Vec::new()));
    };
    let contained = reader.run(branch_contains_command(git, root, &oldest.oid)).await?;
    if contained.exit_code > 1 || contained.stdout_truncated {
        return Ok((true, Vec::new()));
    }
    let text = String::from_utf8_lossy(&contained.stdout).to_string();
    let mut refs: Vec<String> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('(') && !line.contains(" -> "))
        .map(str::to_string)
        .collect();
    if !refs.is_empty() {
        return Ok((true, refs));
    }
    let listed = reader.run(remote_branch_refs_command(git, root, branch)).await?;
    if listed.exit_code != 0 {
        return Ok((true, Vec::new()));
    }
    for refname in String::from_utf8_lossy(&listed.stdout).lines().map(str::trim).filter(|line| !line.is_empty()) {
        let output = reader.run(push_reflog_command(git, root, refname)).await?;
        if output.exit_code != 0 || output.stdout_truncated {
            return Ok((true, Vec::new()));
        }
        for commit in commits {
            match parse_push_reflog(&output.stdout, &commit.oid) {
                Ok(false) => {}
                Ok(true) | Err(()) => {
                    refs.push(refname.trim_start_matches("refs/remotes/").to_string());
                    return Ok((true, refs));
                }
            }
        }
    }
    Ok((false, Vec::new()))
}

/// 解析 `%H \x1f %P \x1f %an \x1f %at \x1f %B \x1e`。
fn parse_plan_log(bytes: &[u8]) -> Vec<(RebasePlanCommit, Vec<String>)> {
    String::from_utf8_lossy(bytes)
        .split('\u{1e}')
        .filter_map(|record| {
            let record = record.trim_start_matches(['\n', '\r']);
            let mut fields = record.splitn(5, '\u{1f}');
            let oid = validate_oid(fields.next()?)?;
            let parents: Vec<String> = fields.next()?.split_whitespace().map(str::to_string).collect();
            let author_name = fields.next()?.to_string();
            let authored_at = fields.next()?.trim().parse().unwrap_or(0);
            let message = fields.next().unwrap_or("").trim_end().to_string();
            let summary = message.lines().next().unwrap_or("").to_string();
            Some((RebasePlanCommit { oid, summary, message, author_name, authored_at }, parents))
        })
        .collect()
}

fn plan_note(published: bool, published_refs: &[String]) -> String {
    if published {
        let refs = if published_refs.is_empty() {
            String::new()
        } else {
            format!("（{}）", published_refs.join("、"))
        };
        format!(
            "这些提交已经推送到远程{refs}。改写后本地与远程会分叉，之后需要用安全强推（--force-with-lease）更新远程。变基本身不会推送。"
        )
    } else {
        "只改写当前分支上起点之后的提交；冲突时可以继续或中止回到变基前。不会推送。".to_string()
    }
}

// ---------------------------------------------------------------------------
// 命令
// ---------------------------------------------------------------------------

/// 只读：`base..HEAD` 的提交与是否已推送。合并提交、游离 HEAD、已跟踪改动或进行中操作时拒绝。
pub async fn interactive_rebase_plan(
    backend: &Backend,
    path: &str,
    base: &str,
    generation: u64,
    request_id: u64,
) -> Result<InteractiveRebasePlan, AppError> {
    let base = validate_base(base)?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    let snapshot = read_status(backend, &root, generation, request_id).await?;
    let operation =
        operation_from_snapshot(backend, &root, &git.path, &snapshot, internal_request_id()).await?;
    if let Some(error) = blocker(&snapshot, &operation) {
        return Err(error.with_generation(snapshot.generation));
    }
    let mut reader = Reader::Read { backend, root: &root, generation: snapshot.generation };
    let gathered = gather(&mut reader, &git.path, &root, &snapshot, &base)
        .await
        .map_err(|error| attach_generation(error, snapshot.generation))?;
    let note = plan_note(gathered.published, &gathered.published_refs);
    Ok(InteractiveRebasePlan {
        generation: reader.generation(),
        base,
        head_oid: gathered.head,
        branch: gathered.branch,
        commits: gathered.commits,
        published: gathered.published,
        published_refs: gathered.published_refs,
        note,
    })
}

struct Started {
    completed: bool,
    branch: String,
    note: String,
}

/// 确认后的交互式变基：写锁内复查前置条件、HEAD 与提交集合，写入计划后经助手执行。
#[allow(clippy::too_many_arguments)]
pub async fn interactive_rebase_start(
    backend: &Backend,
    path: &str,
    base: &str,
    expected_head: &str,
    steps: &[RebaseStep],
    allow_published: bool,
    generation: u64,
    request_id: u64,
) -> Result<InteractiveRebaseResult, AppError> {
    let base = validate_base(base)?;
    let expected_head = validate_oid(expected_head).ok_or_else(|| {
        AppError::new("rebase_head_changed", "预览时的当前提交无效，未开始变基。请重新打开交互式变基。")
    })?;
    let root = repo_root(path)?;
    let git = require_git(backend).await?;
    ensure_no_index_lock(&root)?;
    let _gate = backend.actions.enter(action_key("merge", &repo_key(&root)))?;
    let mut guard = write_lock(backend, &root, generation, request_id).await?;
    let no_update_refs = (git.major, git.minor) >= (2, 38);
    // rebase.rebaseMerges 配置自 Git 2.42 起存在；更早的版本默认就是线性清单。
    let no_rebase_merges = (git.major, git.minor) >= (2, 42);
    let outcome = start_in_guard(
        &mut guard,
        backend,
        &git.path,
        &root,
        &base,
        &expected_head,
        steps,
        allow_published,
        no_update_refs,
        no_rebase_merges,
    )
    .await;
    let generation = guard.finish();
    let started = outcome.map_err(|error| attach_generation(error, generation))?;
    let snapshot = settle_read!(backend, &root, generation, |current| read_status(
        backend,
        &root,
        current,
        internal_request_id()
    )
    .await)?;
    Ok(InteractiveRebaseResult {
        generation: snapshot.generation,
        completed: started.completed,
        previous_head: expected_head,
        head_oid: snapshot.branch.head_oid.clone(),
        branch: started.branch,
        note: started.note,
        snapshot,
    })
}

#[allow(clippy::too_many_arguments)]
async fn start_in_guard(
    guard: &mut WriteGuard<'_, RealRunner>,
    backend: &Backend,
    git: &Path,
    root: &Path,
    base: &str,
    expected_head: &str,
    steps: &[RebaseStep],
    allow_published: bool,
    no_update_refs: bool,
    no_rebase_merges: bool,
) -> Result<Started, AppError> {
    let snapshot = status_in_guard(guard, backend, git, root).await?;
    let operation = operation_in_guard(guard, git, root, &snapshot).await?;
    if let Some(error) = blocker(&snapshot, &operation) {
        return Err(error);
    }
    if snapshot.branch.head_oid.as_deref() != Some(expected_head) {
        return Err(AppError::new(
            "rebase_head_changed",
            "当前提交在预览后已经变化，未开始变基。请重新打开交互式变基核对。",
        ));
    }
    let gathered = {
        let mut reader = Reader::Guard(guard);
        gather(&mut reader, git, root, &snapshot, base).await?
    };
    let plan = build_plan(&gathered.commits, steps, &gathered.head, base)?;
    if gathered.published && !allow_published {
        return Err(AppError::new(
            "rebase_published",
            "这些提交已经推送到远程。需要确认改写已推送的提交后才能开始，未开始变基。",
        ));
    }
    let plan_dir = git_path_in_guard(guard, git, root, PLAN_DIR).await?;
    remove_plan_dir(&plan_dir);
    std::fs::create_dir_all(&plan_dir)
        .and_then(|_| {
            crate::atomic::atomic_write(
                &plan_dir.join(PLAN_FILE),
                &serde_json::to_vec_pretty(&plan).map_err(std::io::Error::other)?,
            )
        })
        .map_err(|error| {
            AppError::new("rebase_failed", format!("无法写入变基计划，未开始变基。{error}"))
        })?;
    let output = run_with_editor(
        guard,
        backend,
        interactive_rebase_command(git, root, base, no_update_refs, no_rebase_merges),
        &plan_dir,
    )
    .await;
    let output = match output {
        Ok(output) => output,
        Err(error) => {
            // 进程没有正常结束：如果 Git 已经留下变基状态，保留计划以便继续或中止。
            let after = status_in_guard(guard, backend, git, root).await?;
            if operation_in_guard(guard, git, root, &after).await? != "rebase" {
                remove_plan_dir(&plan_dir);
            }
            return Err(error);
        }
    };
    let after = status_in_guard(guard, backend, git, root).await?;
    let now = operation_in_guard(guard, git, root, &after).await?;
    if now == "rebase" {
        let conflicts = after.files.iter().filter(|file| file.unmerged).count();
        let note = if conflicts > 0 {
            format!(
                "交互式变基停在冲突上（{conflicts} 个文件）。解决后继续会按计划写入说明；也可以中止回到变基前。不能跳过。没有推送。"
            )
        } else {
            let detail = crate::redact::redact_error_text(String::from_utf8_lossy(&output.stderr).trim());
            format!("交互式变基暂停，还没有完成。可以继续或中止回到变基前。没有推送。{detail}")
        };
        return Ok(Started { completed: false, branch: gathered.branch, note });
    }
    remove_plan_dir(&plan_dir);
    if output.exit_code == 0 && now == "none" {
        let head = after.branch.head_oid.clone().unwrap_or_default();
        if head == expected_head || after.branch.name.as_deref() != Some(gathered.branch.as_str()) {
            return Err(AppError::new(
                "rebase_unverified",
                "变基命令已返回，但当前分支与预期不一致。请刷新后查看历史，不要重复执行。",
            ));
        }
        let kept = plan
            .todo
            .iter()
            .filter(|line| matches!(line.action.as_str(), "pick" | "reword"))
            .count();
        return Ok(Started {
            completed: true,
            branch: gathered.branch.clone(),
            note: format!(
                "已按计划改写 {}：{} 个提交整理为 {kept} 个。没有推送；可在操作记录里恢复到变基前。",
                gathered.branch,
                plan.todo.len()
            ),
        });
    }
    Err(classified_git(
        "rebase_failed",
        &output,
        "交互式变基没有开始，当前分支和工作区应保持原样。",
    ))
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    use crate::ops::open_repository;
    use crate::resolve::{abort_merge, complete_merge};

    /// 测试进程自身充当编辑器助手：Git 经 sh 调用
    /// `'<测试程序>' --exact rebase_editor::tests::editor_process --nocapture -q <mode> <file>`。
    /// 只有带计划目录环境变量时才执行助手并退出；正常跑测试时它什么也不做。
    #[test]
    fn editor_process() {
        let Some(plan_dir) = std::env::var_os(PLAN_ENV) else {
            return;
        };
        let args: Vec<OsString> = std::env::args_os().collect();
        let mode = args
            .iter()
            .rev()
            .skip(1)
            .find_map(|arg| arg.to_str().filter(|text| matches!(*text, "todo" | "message")))
            .unwrap_or("")
            .to_string();
        let file = PathBuf::from(args.last().cloned().unwrap_or_default());
        let code = match run_editor(&mode, &file, Path::new(&plan_dir)) {
            Ok(()) => 0,
            Err(message) => {
                eprintln!("{message}");
                1
            }
        };
        std::process::exit(code);
    }

    /// 把测试程序链接到一个含空格的目录与文件名下，再作为编辑器助手：覆盖路径含空格的情形。
    fn install_test_editor() {
        TEST_EDITOR_PREFIX.get_or_init(|| {
            let exe = std::env::current_exe().unwrap();
            let dir = std::env::temp_dir().join(format!("twiglane rebase editor {}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            let linked = dir.join(format!("twiglane helper's copy{}", std::env::consts::EXE_SUFFIX));
            let _ = fs::remove_file(&linked);
            #[cfg(unix)]
            std::os::unix::fs::symlink(&exe, &linked).unwrap();
            #[cfg(not(unix))]
            if fs::hard_link(&exe, &linked).is_err() {
                fs::copy(&exe, &linked).unwrap();
            }
            let path = portable_path(linked.to_str().unwrap());
            assert!(path.contains(' ') && path.contains('\''));
            format!(
                "{} --exact rebase_editor::tests::editor_process --nocapture -q",
                shell_quote(&path)
            )
        });
    }

    fn git_cmd(dir: &Path) -> Command {
        let mut command = Command::new(crate::test_support::system_git());
        command
            .current_dir(dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", crate::test_support::isolated_gitconfig())
            .env("GIT_AUTHOR_NAME", "Twiglane Test")
            .env("GIT_AUTHOR_EMAIL", "twiglane-test@example.com")
            .env("GIT_COMMITTER_NAME", "Twiglane Test")
            .env("GIT_COMMITTER_EMAIL", "twiglane-test@example.com");
        command
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let output = git_cmd(dir).args(args).output().unwrap();
        assert!(output.status.success(), "{args:?} {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn commit_file(repo: &Path, name: &str, text: &str, message: &str) -> String {
        fs::write(repo.join(name), text).unwrap();
        git(repo, &["add", "--", name]);
        git(repo, &["commit", "-q", "-m", message]);
        git(repo, &["rev-parse", "HEAD"])
    }

    fn subjects(repo: &Path, range: &str) -> Vec<String> {
        git(repo, &["log", "--reverse", "--format=%B%x1e", range])
            .split('\u{1e}')
            .map(|message| message.trim().to_string())
            .filter(|message| !message.is_empty())
            .collect()
    }

    fn step(oid: &str, action: &str, message: Option<&str>) -> RebaseStep {
        RebaseStep { oid: oid.to_string(), action: action.to_string(), message: message.map(str::to_string) }
    }

    fn commit(oid: &str) -> RebasePlanCommit {
        RebasePlanCommit {
            oid: oid.to_string(),
            summary: oid[..1].to_string(),
            message: oid[..1].to_string(),
            author_name: "a".to_string(),
            authored_at: 0,
        }
    }

    /// 交互变基按计划执行，编辑器参数正确转义，冲突可继续或中止，危险起点被拒绝。
    #[test]
    fn interactive_rebase_follows_the_confirmed_plan() {
        crate::test_support::steps![
            shell_quote_survives_spaces_and_quotes,
            helper_mode_checks_todo_and_writes_planned_messages,
            async reorders_squashes_drops_and_rewords_four_commits_as_previewed,
            async conflict_then_continue_keeps_the_planned_message,
            async conflict_then_abort_returns_to_the_original_head_and_cleans_the_plan,
            async plan_and_start_refuse_merges_detached_dirty_changed_and_published,
            build_plan_groups_squash_and_converts_messaged_picks_to_reword,
            async comment_lines_survive_and_rebase_merges_config_does_not_change_the_plan,
            async conflict_on_a_plain_pick_keeps_the_original_message_without_git_comments,
        ];
    }

    fn shell_quote_survives_spaces_and_quotes() {
        assert_eq!(shell_quote("/a b/c"), "'/a b/c'");
        assert_eq!(shell_quote("/it's/x"), "'/it'\\''s/x'");
        assert_eq!(shell_quote("$HOME `y` \"z\""), "'$HOME `y` \"z\"'");
        // 经 Git 的 sh 真实调用含空格与单引号的路径，见 install_test_editor 与下面的变基用例。
    }

    fn helper_mode_checks_todo_and_writes_planned_messages() {
        let dir = crate::test_support::TempDir::new("rebase-helper");
        let git_dir = dir.path().join(".git");
        let plan_dir = git_dir.join(PLAN_DIR);
        fs::create_dir_all(&plan_dir).unwrap();
        fs::create_dir_all(git_dir.join("rebase-merge")).unwrap();
        let (a, b) = ("a1".repeat(20), "b2".repeat(20));
        let plan = build_plan(
            &[commit(&a), commit(&b)],
            &[step(&b, "reword", Some("b renamed")), step(&a, "pick", None)],
            &b,
            &"e".repeat(40),
        )
        .unwrap();
        fs::write(plan_dir.join(PLAN_FILE), serde_json::to_vec(&plan).unwrap()).unwrap();

        // 待办清单：Git 给出缩写，按前缀核对后整份替换。
        let todo = git_dir.join("rebase-merge").join("git-rebase-todo");
        fs::write(&todo, "pick a1a1a1a one\npick b2b2b2b two\n\n# Rebase e..b onto e\n").unwrap();
        run_editor("todo", &todo, &plan_dir).unwrap();
        assert_eq!(fs::read_to_string(&todo).unwrap(), format!("reword {b}\npick {a}\n"));
        // 提交集合不一致（多一个、少一个、意外指令）：失败退出，不写入。
        for bad in [
            "pick a1a1a1a one\n",
            "pick a1a1a1a one\npick b2b2b2b two\npick c3c3c3c three\n",
            "pick a1a1a1a one\nexec rm -rf /\n",
            "pick a1a1a1a one\npick a1a1a1a one\n",
        ] {
            fs::write(&todo, bad).unwrap();
            assert!(run_editor("todo", &todo, &plan_dir).is_err(), "{bad}");
            assert_eq!(fs::read_to_string(&todo).unwrap(), bad);
        }

        // 提交说明：按 done 最后一项找到计划说明；没有说明的提交保持原文。
        let message = git_dir.join("COMMIT_EDITMSG");
        fs::write(&message, "two\n\n# Please enter the commit message\n").unwrap();
        fs::write(git_dir.join("rebase-merge").join("done"), format!("reword {b}\n")).unwrap();
        run_editor("message", &message, &plan_dir).unwrap();
        assert_eq!(fs::read_to_string(&message).unwrap(), "b renamed\n");
        // 未改说明的提交（例如冲突后继续）：写回计划里的原文，不留 Git 附加的注释。
        fs::write(&message, "one\n\n# Conflicts:\n#\ta.txt\n").unwrap();
        fs::write(git_dir.join("rebase-merge").join("done"), format!("reword {b}\npick {a}\n")).unwrap();
        run_editor("message", &message, &plan_dir).unwrap();
        assert_eq!(fs::read_to_string(&message).unwrap(), "a\n");
        // 计划外的提交：保持 Git 给出的原文。
        fs::write(&message, "other\n").unwrap();
        fs::write(git_dir.join("rebase-merge").join("done"), format!("pick {}\n", "c3".repeat(20))).unwrap();
        run_editor("message", &message, &plan_dir).unwrap();
        assert_eq!(fs::read_to_string(&message).unwrap(), "other\n");

        // 计划目录名不对、未知模式、缺参数：都失败。
        assert!(run_editor("message", &message, dir.path()).is_err());
        assert!(run_editor("other", &message, &plan_dir).is_err());
        assert!(helper_from_args(&[OsString::from("todo")]).is_err());
    }

    async fn plan_for(
        backend: &Backend,
        path: &str,
        base: &str,
        key: &str,
    ) -> Result<InteractiveRebasePlan, AppError> {
        let generation = backend.scheduler.current_generation(key);
        interactive_rebase_plan(backend, path, base, generation, internal_request_id()).await
    }

    async fn reorders_squashes_drops_and_rewords_four_commits_as_previewed() {
        install_test_editor();
        let fixture = crate::test_support::git_fixture("irebase-four");
        let repo = fixture.repo("demo repo");
        git(&repo, &["init", "-q", "-b", "main"]);
        let base = commit_file(&repo, "base.txt", "base\n", "base");
        let c1 = commit_file(&repo, "one.txt", "1\n", "c1");
        let c2 = commit_file(&repo, "two.txt", "2\n", "c2");
        let c3 = commit_file(&repo, "three.txt", "3\n", "c3");
        let c4 = commit_file(&repo, "four.txt", "4\n", "c4\n\nbody four");
        // 用户配置的 autosquash 与 update-refs 不能改变确认的计划。
        git(&repo, &["config", "rebase.autoSquash", "true"]);
        git(&repo, &["config", "rebase.updateRefs", "true"]);
        git(&repo, &["branch", "side", &c2]);
        fs::write(repo.join("scratch.txt"), "untracked stays\n").unwrap();

        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let key = open_repository(&backend, &path, 1).await.unwrap().summary.path;
        let plan = plan_for(&backend, &path, &base, &key).await.unwrap();
        assert_eq!(plan.branch, "main");
        assert_eq!(plan.head_oid, c4);
        assert!(!plan.published);
        let oids: Vec<_> = plan.commits.iter().map(|commit| commit.oid.as_str()).collect();
        assert_eq!(oids, [c1.as_str(), c2.as_str(), c3.as_str(), c4.as_str()]);
        assert_eq!(plan.commits[3].summary, "c4");
        assert_eq!(plan.commits[3].message, "c4\n\nbody four");

        // 预览：c3（改说明）→ c1+c4（压缩为一个，说明改为 c1 and c4）；丢弃 c2。
        let steps = [
            step(&c3, "reword", Some("c3 renamed")),
            step(&c1, "pick", Some("c1 and c4")),
            step(&c2, "drop", None),
            step(&c4, "squash", None),
        ];
        let result = interactive_rebase_start(
            &backend,
            &path,
            &base,
            &c4,
            &steps,
            false,
            backend.scheduler.current_generation(&key),
            internal_request_id(),
        )
        .await
        .unwrap();
        assert!(result.completed, "{}", result.note);
        assert_eq!(result.previous_head, c4);
        assert_eq!(result.branch, "main");
        assert_eq!(subjects(&repo, &format!("{base}..HEAD")), ["c3 renamed", "c1 and c4"]);
        assert_eq!(git(&repo, &["rev-parse", "HEAD~2"]), base);
        assert_eq!(result.head_oid.as_deref(), Some(git(&repo, &["rev-parse", "HEAD"]).as_str()));
        assert!(!repo.join("two.txt").exists(), "c2 已丢弃");
        assert_eq!(git(&repo, &["show", "--name-only", "--format=", "HEAD"]), "four.txt\none.txt");
        assert_eq!(git(&repo, &["show", "--name-only", "--format=", "HEAD~1"]), "three.txt");
        assert_eq!(fs::read_to_string(repo.join("scratch.txt")).unwrap(), "untracked stays\n");
        // update-refs 被关闭：其他分支不随之改写。
        assert_eq!(git(&repo, &["rev-parse", "side"]), c2);
        assert!(!repo.join(".git").join(PLAN_DIR).exists(), "完成后删除计划目录");
        assert!(!repo.join(".git").join("rebase-merge").exists());
    }

    /// c1: a.txt base→one；c2: a.txt one→two；c3: b.txt。计划 [c3, c2 改说明, 丢弃 c1] 在 c2 处冲突。
    fn conflicting(repo: &Path) -> (String, String, String, String) {
        git(repo, &["init", "-q", "-b", "main"]);
        let base = commit_file(repo, "a.txt", "base\n", "base");
        let c1 = commit_file(repo, "a.txt", "one\n", "c1");
        let c2 = commit_file(repo, "a.txt", "two\n", "c2");
        let c3 = commit_file(repo, "b.txt", "b\n", "c3");
        (base, c1, c2, c3)
    }

    async fn conflict_then_continue_keeps_the_planned_message() {
        install_test_editor();
        let fixture = crate::test_support::git_fixture("irebase-continue");
        let repo = fixture.repo("demo");
        let (base, c1, c2, c3) = conflicting(&repo);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let key = open_repository(&backend, &path, 1).await.unwrap().summary.path;
        let steps = [
            step(&c3, "pick", None),
            step(&c2, "reword", Some("two renamed\n\n# kept after conflict")),
            step(&c1, "drop", None),
        ];
        let result = interactive_rebase_start(
            &backend, &path, &base, &c3, &steps, false,
            backend.scheduler.current_generation(&key), internal_request_id(),
        )
        .await
        .unwrap();
        assert!(!result.completed);
        assert!(result.note.contains("冲突"), "{}", result.note);
        assert!(result.snapshot.files.iter().any(|file| file.unmerged && file.path == "a.txt"));
        assert!(repo.join(".git").join(PLAN_DIR).join(PLAN_FILE).exists());

        fs::write(repo.join("a.txt"), "two\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        let done = complete_merge(
            &backend, &path, "", backend.scheduler.current_generation(&key), internal_request_id(),
        )
        .await
        .unwrap();
        assert_eq!(done.operation, "rebase");
        assert_eq!(
            subjects(&repo, &format!("{base}..HEAD")),
            ["c3", "two renamed\n\n# kept after conflict"]
        );
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "two\n");
        assert!(!repo.join(".git").join(PLAN_DIR).exists(), "完成后删除计划目录");
        assert!(!repo.join(".git").join("rebase-merge").exists());
    }

    async fn conflict_then_abort_returns_to_the_original_head_and_cleans_the_plan() {
        install_test_editor();
        let fixture = crate::test_support::git_fixture("irebase-abort");
        let repo = fixture.repo("demo");
        let (base, c1, c2, c3) = conflicting(&repo);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let key = open_repository(&backend, &path, 1).await.unwrap().summary.path;
        let steps = [
            step(&c3, "pick", None),
            step(&c2, "reword", Some("two renamed\n\n# kept after conflict")),
            step(&c1, "drop", None),
        ];
        let result = interactive_rebase_start(
            &backend, &path, &base, &c3, &steps, false,
            backend.scheduler.current_generation(&key), internal_request_id(),
        )
        .await
        .unwrap();
        assert!(!result.completed);
        // 进行中时再次打开计划：拒绝。
        let busy = plan_for(&backend, &path, &base, &key).await.unwrap_err();
        assert_eq!(busy.code, "rebase_operation");

        let aborted = abort_merge(
            &backend, &path, true, backend.scheduler.current_generation(&key), internal_request_id(),
        )
        .await
        .unwrap();
        assert!(aborted.wrote);
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), c3);
        assert_eq!(git(&repo, &["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "two\n");
        assert!(!repo.join(".git").join(PLAN_DIR).exists(), "中止后删除计划目录");
    }

    async fn plan_and_start_refuse_merges_detached_dirty_changed_and_published() {
        install_test_editor();
        let fixture = crate::test_support::git_fixture("irebase-refuse");
        let origin = fixture.repo("origin.git");
        git(&origin, &["init", "-q", "--bare", "-b", "main"]);
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-q", "-b", "main"]);
        let base = commit_file(&repo, "a.txt", "base\n", "base");
        let c1 = commit_file(&repo, "a.txt", "one\n", "c1");
        let c2 = commit_file(&repo, "b.txt", "b\n", "c2");
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let key = open_repository(&backend, &path, 1).await.unwrap().summary.path;
        let generation = || backend.scheduler.current_generation(&key);
        let steps = [step(&c2, "pick", None), step(&c1, "pick", None)];

        // 无效与不在历史上的起点、空范围。
        assert_eq!(plan_for(&backend, &path, "HEAD~1", &key).await.unwrap_err().code, "rebase_base");
        assert_eq!(plan_for(&backend, &path, &"0".repeat(40), &key).await.unwrap_err().code, "rebase_base");
        assert_eq!(plan_for(&backend, &path, &c2, &key).await.unwrap_err().code, "rebase_empty");

        // 已跟踪改动。
        fs::write(repo.join("a.txt"), "dirty\n").unwrap();
        assert_eq!(plan_for(&backend, &path, &base, &key).await.unwrap_err().code, "rebase_dirty");
        let dirty = interactive_rebase_start(&backend, &path, &base, &c2, &steps, false, generation(), 2)
            .await
            .unwrap_err();
        assert_eq!(dirty.code, "rebase_dirty");
        git(&repo, &["checkout", "--", "a.txt"]);

        // 预览后 HEAD 变化。
        let changed = interactive_rebase_start(&backend, &path, &base, &c1, &steps, false, generation(), 3)
            .await
            .unwrap_err();
        assert_eq!(changed.code, "rebase_head_changed");

        // 游离 HEAD。
        git(&repo, &["switch", "-q", "--detach", "HEAD"]);
        assert_eq!(plan_for(&backend, &path, &base, &key).await.unwrap_err().code, "rebase_detached");
        git(&repo, &["switch", "-q", "main"]);

        // 范围内有合并提交。
        git(&repo, &["switch", "-q", "-c", "topic", &base]);
        commit_file(&repo, "t.txt", "t\n", "topic");
        git(&repo, &["switch", "-q", "main"]);
        git(&repo, &["merge", "-q", "--no-ff", "-m", "merge topic", "topic"]);
        assert_eq!(plan_for(&backend, &path, &base, &key).await.unwrap_err().code, "rebase_merge_commits");
        git(&repo, &["reset", "-q", "--hard", &c2]);

        // 已推送：计划标出，未确认时开始被拒绝且历史不变；确认后执行。
        git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git(&repo, &["push", "-q", "origin", "main"]);
        let plan = plan_for(&backend, &path, &base, &key).await.unwrap();
        assert!(plan.published);
        assert_eq!(plan.published_refs, ["origin/main"]);
        assert!(plan.note.contains("安全强推"), "{}", plan.note);
        let refused = interactive_rebase_start(&backend, &path, &base, &c2, &steps, false, generation(), 4)
            .await
            .unwrap_err();
        assert_eq!(refused.code, "rebase_published");
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), c2);
        assert!(!repo.join(".git").join(PLAN_DIR).exists());
        let done = interactive_rebase_start(&backend, &path, &base, &c2, &steps, true, generation(), 5)
            .await
            .unwrap();
        assert!(done.completed, "{}", done.note);
        assert_eq!(subjects(&repo, &format!("{base}..HEAD")), ["c2", "c1"]);
        assert_eq!(git(&repo, &["rev-parse", "origin/main"]), c2, "不推送");

        // 远程跟踪分支被改写后，本地推送记录仍标出已推送。
        let rewritten = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["push", "-q", "--force", "origin", "main"]);
        git(&repo, &["reset", "-q", "--hard", &c2]);
        git(&repo, &["update-ref", "refs/remotes/origin/main", &base]);
        let plan = plan_for(&backend, &path, &base, &key).await.unwrap();
        assert!(plan.published, "推送记录里有 {rewritten} 之前的 {c2}");
    }

    pub(crate) fn build_plan_groups_squash_and_converts_messaged_picks_to_reword() {
        let (a, b, c, d) = ("a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40));
        let commits = [commit(&a), commit(&b), commit(&c), commit(&d)];
        let plan = build_plan(
            &commits,
            &[
                step(&c, "reword", Some("  c new  ")),
                step(&a, "pick", Some("a+d")),
                step(&b, "drop", None),
                step(&d, "squash", None),
            ],
            &d,
            &"e".repeat(40),
        )
        .unwrap();
        assert_eq!(plan.todo_text(), format!("reword {c}\npick {a}\ndrop {b}\nsquash {d}\n"));
        assert_eq!(plan.messages.get(&c).map(String::as_str), Some("c new"));
        assert_eq!(plan.messages.get(&a).map(String::as_str), Some("a+d"));
        assert_eq!(plan.messages.get(&d).map(String::as_str), Some("a+d"));
        assert!(!plan.messages.contains_key(&b));

        // 只有 fixup 的组带说明：第一步改为 reword，说明随组写入。
        let plan = build_plan(
            &commits,
            &[step(&a, "pick", Some("x")), step(&b, "fixup", None), step(&c, "pick", None), step(&d, "pick", None)],
            &d,
            &"e".repeat(40),
        )
        .unwrap();
        assert_eq!(plan.todo[0].action, "reword");
        assert_eq!(plan.messages.get(&a).map(String::as_str), Some("x"));
        assert_eq!(plan.messages.get(&b).map(String::as_str), Some("x"));
        // 没有填写说明的组沿用原文（冲突后继续时 Git 会打开编辑器，助手写回原文）。
        assert_eq!(plan.messages.get(&c).map(String::as_str), Some("c"));
        assert_eq!(plan.todo[2].action, "pick");

        // 压缩组没有填写说明：按预览拼接第一步与 squash 的原文，fixup 的说明丢弃。
        let plan = build_plan(
            &commits,
            &[step(&a, "pick", None), step(&b, "squash", None), step(&c, "fixup", None), step(&d, "pick", None)],
            &d,
            &"e".repeat(40),
        )
        .unwrap();
        assert_eq!(plan.todo[0].action, "pick");
        assert_eq!(plan.messages.get(&a).map(String::as_str), Some("a\n\nb"));
        assert_eq!(plan.messages.get(&c).map(String::as_str), Some("a\n\nb"));

        let base = "e".repeat(40);
        let error = |steps: &[RebaseStep]| build_plan(&commits, steps, &d, &base).unwrap_err().code;
        let all = |action: &str| [step(&a, action, None), step(&b, "pick", None), step(&c, "pick", None), step(&d, "pick", None)];
        assert_eq!(error(&all("pick")), "rebase_noop");
        assert_eq!(error(&all("squash")), "rebase_plan_invalid");
        assert_eq!(error(&all("fixup")), "rebase_plan_invalid");
        assert_eq!(error(&all("reword")), "empty_message");
        assert_eq!(error(&all("edit")), "rebase_plan_invalid");
        assert_eq!(error(&all("exec")), "rebase_plan_invalid");
        assert_eq!(error(&all("drop")[..3]), "rebase_plan_invalid");
        assert_eq!(
            error(&[step(&a, "drop", None), step(&b, "drop", None), step(&c, "drop", None), step(&d, "drop", None)]),
            "rebase_plan_invalid"
        );
        // 首个保留步骤前只有 drop 时同样不能压缩。
        assert_eq!(
            error(&[step(&a, "drop", None), step(&b, "fixup", None), step(&c, "pick", None), step(&d, "pick", None)]),
            "rebase_plan_invalid"
        );
        assert_eq!(
            error(&[step(&a, "pick", None), step(&a, "pick", None), step(&c, "pick", None), step(&d, "pick", None)]),
            "rebase_plan_invalid"
        );
        assert_eq!(
            error(&[step(&a, "pick", None), step(&b, "squash", Some("x")), step(&c, "pick", None), step(&d, "pick", None)]),
            "rebase_plan_invalid"
        );
    }

    pub(crate) async fn comment_lines_survive_and_rebase_merges_config_does_not_change_the_plan() {
        install_test_editor();
        let fixture = crate::test_support::git_fixture("irebase-comments");
        let repo = fixture.repo("demo");
        git(&repo, &["init", "-q", "-b", "main"]);
        let base = commit_file(&repo, "base.txt", "base\n", "base");
        let c1 = commit_file(&repo, "one.txt", "1\n", "c1\n\n# kept heading in c1");
        let c2 = commit_file(&repo, "two.txt", "2\n", "c2");
        let c3 = commit_file(&repo, "three.txt", "3\n", "c3\n\n#7 kept in c3");
        let c4 = commit_file(&repo, "four.txt", "4\n", "c4");
        // 用户配置：变基保留合并结构、注释字符改为分号、提交说明按注释删行——都不能改变确认的计划。
        git(&repo, &["config", "rebase.rebaseMerges", "true"]);
        git(&repo, &["config", "core.commentChar", ";"]);
        git(&repo, &["config", "commit.cleanup", "strip"]);

        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let key = open_repository(&backend, &path, 1).await.unwrap().summary.path;
        plan_for(&backend, &path, &base, &key).await.unwrap();

        // c2 改说明（含 # 与 ; 开头的行）；c3 不填说明压缩进 c1：拼接原文；c4 保持。
        let reworded = "c2 renamed\n\n# Heading in body\n; semicolon line\nline";
        let steps = [
            step(&c2, "reword", Some(reworded)),
            step(&c1, "pick", None),
            step(&c3, "squash", None),
            step(&c4, "pick", None),
        ];
        let result = interactive_rebase_start(
            &backend,
            &path,
            &base,
            &c4,
            &steps,
            false,
            backend.scheduler.current_generation(&key),
            internal_request_id(),
        )
        .await
        .unwrap();
        assert!(result.completed, "{}", result.note);
        assert_eq!(
            subjects(&repo, &format!("{base}..HEAD")),
            [reworded, "c1\n\n# kept heading in c1\n\nc3\n\n#7 kept in c3", "c4"]
        );

        // 整条说明都是注释字符开头的行：原样写入，不因“说明为空”而停下。
        let head = git(&repo, &["rev-parse", "HEAD"]);
        let commits: Vec<String> =
            git(&repo, &["rev-list", "--reverse", &format!("{base}..HEAD")]).lines().map(str::to_string).collect();
        let steps = [
            step(&commits[0], "pick", None),
            step(&commits[1], "pick", None),
            step(&commits[2], "reword", Some("# only a comment-like line")),
        ];
        let result = interactive_rebase_start(
            &backend,
            &path,
            &base,
            &head,
            &steps,
            false,
            backend.scheduler.current_generation(&key),
            internal_request_id(),
        )
        .await
        .unwrap();
        assert!(result.completed, "{}", result.note);
        assert_eq!(git(&repo, &["log", "-1", "--format=%B"]), "# only a comment-like line");
        assert!(!repo.join(".git").join("rebase-merge").exists());
    }

    pub(crate) async fn conflict_on_a_plain_pick_keeps_the_original_message_without_git_comments() {
        install_test_editor();
        let fixture = crate::test_support::git_fixture("irebase-pick-continue");
        let repo = fixture.repo("demo");
        let (base, c1, c2, c3) = conflicting(&repo);
        let backend = std::sync::Arc::new(fixture.backend());
        let path = repo.to_string_lossy().to_string();
        let key = open_repository(&backend, &path, 1).await.unwrap().summary.path;
        let steps = [step(&c3, "pick", None), step(&c2, "pick", None), step(&c1, "drop", None)];
        let result = interactive_rebase_start(
            &backend, &path, &base, &c3, &steps, false,
            backend.scheduler.current_generation(&key), internal_request_id(),
        )
        .await
        .unwrap();
        assert!(!result.completed);
        fs::write(repo.join("a.txt"), "two\n").unwrap();
        git(&repo, &["add", "--", "a.txt"]);
        complete_merge(&backend, &path, "", backend.scheduler.current_generation(&key), internal_request_id())
            .await
            .unwrap();
        // 原说明保留，Git 冲突时附加的注释（Conflicts: …）不写进提交。
        assert_eq!(subjects(&repo, &format!("{base}..HEAD")), ["c3", "c2"]);
    }
}
