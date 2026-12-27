pub(crate) mod review;
#[cfg(test)]
mod live;

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{ipc::Channel, AppHandle, Runtime, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::time::Instant;
use uuid::Uuid;

use crate::change_request;
use crate::error::AppError;
use crate::git::clone_task::{Phase as ClonePhase, Progress as CloneProgress, Task as CloneTask};
use crate::remote_ssh::{self, AgentArtifact, AgentProbe, RemoteSsh};
use crate::remote_worktree_transport::{AgentTransport, ScopedChild};
use crate::state::{AppStore, SshTarget};
use crate::terminal::TerminalActivity;

const FLAG: &str = "--twiglane-remote-v1";
/// v2 差异一页的解析行数：分页只切远端行窗口，前端看到的仍是拼接后的完整 unified 文本。
const V2_DIFF_PAGE_LINES: u64 = 2000;

type Result<T> = std::result::Result<T, AppError>;
type Managed<'a> = State<'a, Arc<RemoteWorktrees>>;

pub(crate) struct RemoteWorktrees {
    data: PathBuf,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// 打开仓库前的目录浏览会话：只有传输与 hello，没有仓库会话，也不承载任何写入。
    browses: Mutex<HashMap<String, Arc<Browse>>>,
    openings: Mutex<HashMap<String, tokio::task::AbortHandle>>,
    installs: Mutex<HashMap<String, InstallTarget>>,
    mutations: Mutex<()>,
    reviews: Mutex<review::Book>,
    terminals: Mutex<HashMap<(String, String), TerminalRecord>>,
    file_copies: Mutex<Vec<tempfile::TempDir>>,
}

struct TerminalRecord {
    seq: u64,
    running: bool,
}

impl RemoteWorktrees {
    pub(crate) fn new(data: PathBuf) -> Self {
        Self {
            data,
            sessions: Mutex::default(),
            browses: Mutex::default(),
            openings: Mutex::default(),
            installs: Mutex::default(),
            mutations: Mutex::default(),
            reviews: Mutex::default(),
            terminals: Mutex::default(),
            file_copies: Mutex::default(),
        }
    }

    fn session(&self, id: &str) -> Result<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::new("remote_disconnected", "远端工作树连接已断开，请重连。"))
    }

    fn record_terminal(&self, connection: &str, id: &str, seq: u64, running: bool) {
        let key = (connection.to_owned(), id.to_owned());
        let mut entries = self.terminals.lock().unwrap();
        if entries.get(&key).is_none_or(|old| seq > old.seq || seq == old.seq && !running) {
            entries.insert(key, TerminalRecord { seq, running });
        }
    }

    fn record_terminal_snapshot(&self, connection: &str, session: &Session, value: &Value) {
        if value["repoPath"].as_str() != Some(session.repo.as_str()) {
            return;
        }
        if let (Some(id), Some(seq), Some(running)) = (
            value["sessionId"].as_str(), value["seq"].as_u64(), value["running"].as_bool(),
        ) {
            self.record_terminal(connection, id, seq, running);
        }
    }

    fn terminal_targets(&self) -> Vec<(String, String, Arc<Session>)> {
        let sessions = self.sessions.lock().unwrap();
        self.terminals.lock().unwrap().iter().filter_map(|((connection, id), record)| {
            if !record.running {
                return None;
            }
            let session = sessions.get(connection)?;
            session.agent.is_connected().then(|| (connection.clone(), id.clone(), Arc::clone(session)))
        }).collect()
    }

    pub(crate) fn active_terminals(&self) -> Vec<TerminalActivity> {
        self.terminal_targets().iter().map(|(connection, id, session)| {
            terminal_activity(connection, id, session)
        }).collect()
    }

    pub(crate) async fn terminate_terminals(&self) -> Result<Vec<TerminalActivity>> {
        let mut terminated = Vec::new();
        let mut first_error = None;
        for (connection, id, session) in self.terminal_targets() {
            let result = session.agent.rpc("terminalClose", json!({
                "repo": session.repo, "sessionId": id,
            })).await;
            match result {
                Ok(reply) if terminal_closed_reply(&session, &id, &reply) => {
                    self.record_terminal(&connection, &id, u64::MAX, false);
                    terminated.push(terminal_activity(&connection, &id, &session));
                }
                Ok(_) => {
                    first_error.get_or_insert_with(protocol_mismatch);
                }
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        first_error.map_or(Ok(terminated), Err)
    }
}

fn terminal_activity(connection: &str, id: &str, session: &Session) -> TerminalActivity {
    TerminalActivity {
        session_id: format!("ssh-terminal:{connection}:{id}"),
        repo_path: format!("{} · {}", session.target.name, session.root),
    }
}

fn terminal_closed_reply(session: &Session, id: &str, reply: &Value) -> bool {
    reply["repo"].as_str() == Some(session.repo.as_str())
        && reply["sessionId"].as_str() == Some(id)
        && reply["closed"].as_bool() == Some(true)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    target_id: String,
    target_revision: String,
    name: String,
    host: String,
    user: String,
    port: u16,
    auth_method: String,
    default_path: Option<String>,
    effective_host: Option<String>,
    unavailable_reason: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRequest {
    request_id: String,
    target_id: String,
    target_revision: String,
    path: String,
    baseline: Option<String>,
    allow_install: bool,
    install_confirmation: Option<String>,
    review_id: Option<String>,
    provision: Option<crate::remote_provision::RepositoryProvision>,
    replace_pending_provision: Option<String>,
    check_pending_provision: Option<String>,
    project_host_id: Option<String>,
    #[serde(default)]
    project_batch: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct InstallTarget {
    review_id: Option<String>,
    target_id: String,
    revision: String,
    peer: String,
    path: String,
    baseline: Option<String>,
    provision_digest: Option<String>,
    replace_pending_provision: Option<String>,
    check_pending_provision: Option<String>,
    project_host_id: Option<String>,
    digest: String,
    version: String,
    size: u64,
}

enum Opened {
    Worktree(Box<Session>, Value),
    NeedsInstall(Box<InstallTarget>),
    ProvisionPending { operation_id: String, message: String },
}

/// 本机保存的目标与 Cliora 主机簿各自有独立的身份空间。
const NATIVE_TARGET_PREFIX: &str = "native:";

impl Target {
    fn native(target: &crate::state::SshTarget) -> Self {
        Self {
            target_id: format!(
                "{NATIVE_TARGET_PREFIX}{}",
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&target.id)
            ),
            target_revision: target.revision.to_string(),
            name: target.display_name.clone(),
            host: target.host.clone(),
            user: target.user.clone(),
            port: target.port,
            auth_method: target.auth_method.clone(),
            default_path: target.default_path.clone(),
            effective_host: None,
            unavailable_reason: (!target.enabled).then(|| "这台 Twiglane SSH 主机已停用。".into()),
        }
    }
}


/// 一次打开可用的本机 v2 会话入口：自有主机簿、自有 SSH 规则与产物目录。
pub(crate) struct V2Access<'a> {
    pub(crate) store: &'a AppStore,
    pub(crate) ssh: &'a RemoteSsh,
    /// 开发/测试显式指定的产物目录；发行构建缺省用资源目录里的 `agent-v2`。
    pub(crate) v2_dir: Option<PathBuf>,
}

impl<'a> V2Access<'a> {
    /// 生产入口：产物目录只来自环境变量（开发联调）或发行包资源目录。
    pub(crate) fn new(store: &'a AppStore, ssh: &'a RemoteSsh) -> Self {
        Self {
            store,
            ssh,
            v2_dir: std::env::var_os("TWIGLANE_AGENT_V2_DIR").map(PathBuf::from),
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    phase: &'static str,
    sent_bytes: Option<u64>,
    total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    host_name: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Pending {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    review_id: Option<String>,
    operation_id: String,
    /// 远端 op 名：既覆盖 `stage`/`unstage`/`commit`，也覆盖桥接命令转发的写入 op。
    /// 旧记录里存的就是 `stage` 这类小写名，改成字符串后仍能读回。
    op: String,
    repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worktree_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    push_commit_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    draft_digest: Option<String>,
}

impl Pending {
    fn wire_op(&self) -> &str {
        if self.op == "commitAndPush" { "commit" } else { &self.op }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PushContinuation {
    head: String,
    branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    commit_operation_id: Option<String>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum WriteKind {
    Stage,
    Unstage,
    Commit,
}

impl WriteKind {
    fn name(self) -> &'static str {
        match self {
            Self::Stage => "stage",
            Self::Unstage => "unstage",
            Self::Commit => "commit",
        }
    }
}

struct Session {
    review_id: Option<String>,
    peer_revision: String,
    agent: AgentTransport,
    repo: String,
    target: Target,
    root: String,
    worktree_identity: Option<String>,
    peer_identity: String,
    journal_identity: String,
    host_identity: String,
    legacy_cliora: Vec<LegacyCliora>,
    baseline: Option<String>,
    /// 远端组件是否声明了按块/按行写入（agent v2 的 `patch`）。只由 `open` 返回的
    /// capabilities 决定：没有声明就一律按整文件暂存处理，不假设远端能力。
    hunk_stageable: bool,
    /// 远端组件是否在握手 `features` 里声明了 `syncCredential`：同步写入接受一次性凭据、
    /// 认证失败带 `authTarget`。没有声明时不转发凭据，也不让界面弹出就地登录。
    sync_credential: bool,
    /// 远端组件在握手时声明的全部能力与细粒度特性，供桌面桥接门禁与前端功能降级使用。
    capabilities: Vec<String>,
    features: Vec<String>,
    /// 实际使用的组件版本（v1 为 `v1`，v2 为清单/握手给出的版本）。
    agent_version: String,
    /// v2 写入令牌：open/status/diff 都会刷新，写入必须带最新值。v1 会话始终为空。
    state_token: Mutex<SessionState>,
    /// v2 会话的私有目录（冻结配置、known_hosts 副本与一次性 askpass）必须活到会话结束。
    /// 只作为生命周期守卫持有，代码不读取它。
    _session_dir: Option<tempfile::TempDir>,
}

#[derive(Clone)]
struct LegacyCliora {
    helper: PathBuf,
    target: Target,
    peer_identity: String,
}

#[derive(Default)]
struct SessionState {
    status_request: u64,
    status_response: u64,
    last_state: Option<(u64, String)>,
}

impl Session {
    /// 记录远端刷新出来的写入令牌。v1 的响应里没有这个字段，因此保持为空。
    fn remember_state(&self, value: &Value, status_request: Option<u64>) -> Result<()> {
        let mut state = self.state_token.lock().unwrap_or_else(|e| e.into_inner());
        let observed = value["generation"].as_u64().zip(value["stateToken"].as_str());
        if status_request.is_some_and(|request| request < state.status_response) {
            if observed.is_some_and(|(generation, token)| state.last_state.as_ref().is_some_and(|(last, latest)| {
                generation == *last && token == latest
            })) {
                return Ok(());
            }
            return Err(AppError::new("stale_state", "较旧的远端状态响应已丢弃。"));
        }
        if let Some((generation, token)) = observed {
            if state.last_state.as_ref().is_some_and(|(seen, _)| *seen > generation) {
                return Err(AppError::new("stale_state", "较旧的远端状态响应已丢弃。"));
            }
            state.last_state = Some((generation, token.to_string()));
        }
        if let Some(request) = status_request {
            state.status_response = request;
        }
        Ok(())
    }

    fn protocol(&self) -> u32 {
        self.agent.protocol()
    }

    fn has_feature(&self, feature: &str) -> bool {
        self.features.iter().any(|item| item == feature)
    }

    /// 写入/读取请求的版本上下文。v1 用字符串 `generation`；v2 只认数字 generation
    /// 与最新的 `stateToken`，绝不把字符串 generation 发过去。
    fn with_generation(&self, fields: &mut Value, generation: Option<&str>) -> bool {
        if self.protocol() == 2 {
            let state = self.state_token.lock().unwrap_or_else(|e| e.into_inner());
            let Some((current, token)) = state.last_state.as_ref() else {
                return false;
            };
            if let Some(expected) = generation {
                if expected.parse::<u64>().ok() != Some(*current) {
                    return false;
                }
                fields["generation"] = json!(current);
            }
            fields["stateToken"] = json!(token);
        } else if let Some(generation) = generation {
            fields["generation"] = json!(generation);
        }
        true
    }
    fn journal(&self, base: &Path) -> PathBuf {
        let worktree = self.worktree_identity.as_deref().unwrap_or(&self.repo);
        let key = json!([self.journal_identity, worktree]);
        base.join(format!("journal-{:x}.json", Sha256::digest(key.to_string().as_bytes())))
    }

    fn checkout_preferences_key(&self) -> Result<String> {
        let worktree = self.worktree_identity.as_deref().ok_or_else(protocol_mismatch)?;
        let identity = json!([self.journal_identity, worktree]);
        Ok(format!("{:x}", Sha256::digest(identity.to_string().as_bytes())))
    }

    fn project_host_id(&self) -> String {
        project_host_id(&self.journal_identity)
    }

    fn push_continuation_path(&self, base: &Path) -> PathBuf {
        self.journal(base).with_extension("push")
    }

    fn legacy_worktree_journal(&self, base: &Path, host_identity: &str) -> PathBuf {
        let key = json!([host_identity, self.target.user, self.root]);
        base.join(format!(
            "worktree-{:x}.json",
            Sha256::digest(key.to_string().as_bytes())
        ))
    }

    fn legacy_journal(&self, base: &Path, target_id: &str, peer_identity: &str) -> PathBuf {
        let key = json!([target_id, peer_identity, self.target.user, self.root]);
        base.join(format!("{:x}.json", Sha256::digest(key.to_string().as_bytes())))
    }

    fn journal_paths(&self, base: &Path) -> BTreeSet<PathBuf> {
        let mut paths = BTreeSet::from([
            self.journal(base),
            self.legacy_worktree_journal(base, &self.host_identity),
            self.legacy_journal(base, &self.target.target_id, &self.peer_identity),
        ]);
        for binding in &self.legacy_cliora {
            paths.insert(self.legacy_journal(base, &binding.target.target_id, &binding.peer_identity));
            paths.insert(self.legacy_worktree_journal(base, &binding.peer_identity));
        }
        paths
    }

    fn legacy_pending(&self, pending: &Pending) -> bool {
        self.protocol() == 2 && self.worktree_identity.as_deref() == Some(&pending.repo)
    }

    async fn status(&self) -> Result<Value> {
        self.status_for(self.baseline.as_deref()).await
    }

    async fn status_for(&self, baseline: Option<&str>) -> Result<Value> {
        let status_request = {
            let mut state = self.state_token.lock().unwrap_or_else(|e| e.into_inner());
            state.status_request = state.status_request.wrapping_add(1);
            state.status_request
        };
        let mut fields = json!({"repo":self.repo});
        if let Some(baseline) = baseline {
            fields["baseline"] = json!(baseline);
        }
        let result = self.agent.rpc("status", fields).await?;
        if result["repo"].as_str() != Some(&self.repo)
            || self.worktree_identity.as_ref().is_some_and(|identity| {
                result["worktreeIdentity"].as_str() != Some(identity)
                    || result["worktreePath"].as_str() != Some(&self.root)
            })
        {
            return Err(AppError::new("target_changed", "远端工作树身份已变化。"));
        }
        self.remember_state(&result, Some(status_request))?;
        // v2 把状态放在 `snapshot` 里；拍平成 v1 视图后，前端与写入核对都用同一份形状。
        let result = if self.protocol() == 2 {
            flatten_v2(&result)?
        } else {
            result
        };
        Ok(result)
    }
}

/// 把 v2 的结构化状态拍平成 v1 视图。
///
/// 前端只认一份形状：`repo/root/host/generation/head/branch/files`。v2 把状态放在
/// `snapshot`（`StatusSnapshot`）里，代次是数字；这里统一成前端已经在用的字符串代次，
/// 界面不需要知道背后是哪个组件。
fn flatten_v2(result: &Value) -> Result<Value> {
    let snapshot = result
        .get("snapshot")
        .filter(|value| value.is_object())
        .ok_or_else(|| AppError::new("remote_protocol", "远端返回的工作树状态无效。"))?;
    let generation = snapshot
        .get("generation")
        .and_then(Value::as_u64)
        .or_else(|| result["generation"].as_u64())
        .ok_or_else(|| AppError::new("remote_protocol", "远端返回的工作树代次无效。"))?;
    let branch = &snapshot["branch"];
    let mut files = Vec::new();
    for file in snapshot["files"].as_array().into_iter().flatten() {
        let Some(path) = file["path"].as_str().filter(|path| !path.is_empty()) else {
            return Err(AppError::new("remote_protocol", "远端返回的改动列表无效。"));
        };
        files.push(json!({"path":path,"xy":change_xy(file)}));
    }
    let mut view = json!({
        "repo": result["repo"],
        "host": result["host"],
        "generation": generation.to_string(),
        "head": branch["headOid"],
        "branch": branch["name"],
        "files": files,
        "status": snapshot,
    });
    for key in ["root", "name", "baseline", "worktreeIdentity", "reviewFiles", "reviewFilesTruncated", "reviewError", "watchDegraded"] {
        if let Some(value) = result.get(key) {
            view[key] = value.clone();
        }
    }
    if let Some(path) = result.get("worktreePath") {
        view["root"] = path.clone();
    }
    Ok(view)
}

/// v2 的 `FileChange` 翻成 v1 的两位状态码：界面按这个码决定新增/修改/未跟踪/冲突。
fn change_xy(file: &Value) -> String {
    if file["untracked"].as_bool() == Some(true) {
        return "??".into();
    }
    if file["unmerged"].as_bool() == Some(true) {
        return "UU".into();
    }
    let mark = |value: &Value| match value.as_str().unwrap_or_default() {
        "added" => 'A',
        "deleted" => 'D',
        "renamed" => 'R',
        "copied" => 'C',
        "modified" => 'M',
        "typeChanged" => 'T',
        "unmerged" => 'U',
        _ => ' ',
    };
    let mut xy = String::with_capacity(2);
    xy.push(mark(&file["staged"]));
    xy.push(mark(&file["unstaged"]));
    xy
}

/// 把 v2 的结构化差异渲染回 unified 文本：前端解析器、分页与块标记都不用改。
fn render_v2_diff(diff: &Value) -> String {
    if diff["binary"].as_bool() == Some(true) {
        let path = diff["path"].as_str().unwrap_or_default();
        return format!("Binary files a/{path} and b/{path} differ\n");
    }
    let mut text = String::new();
    for line in diff["lines"].as_array().into_iter().flatten() {
        text.push_str(line["text"].as_str().unwrap_or_default());
        match line["eol"].as_str() {
            // 行尾类型由远端标注：CRLF 与单独 CR 都还原成 CRLF，显示与解析口径一致。
            Some("crlf" | "cr") => text.push_str("\r\n"),
            _ => text.push('\n'),
        }
    }
    text
}

const V2_CURSOR_PREFIX: &str = "v2:";

/// v2 差异的分页游标：只记录下一页的行偏移，远端自己的 cursor 不暴露给前端。
fn v2_cursor(offset: u64) -> String {
    format!("{V2_CURSOR_PREFIX}{offset}")
}

fn invalid_diff_cursor() -> AppError {
    AppError::new("remote_request", "远端差异游标无效，请重新打开这个文件。")
}

/// 游标里的下一页偏移。本地游标直接写着偏移；对端游标是不透明令牌，它内部也记着
/// 下一页偏移，这里只读那一个字段，绑定关系（仓库、状态令牌、选择）仍由对端自己校验。
fn v2_cursor_offset(cursor: &str) -> Result<u64> {
    if let Some(value) = cursor.strip_prefix(V2_CURSOR_PREFIX) {
        return value.parse::<u64>().map_err(|_| invalid_diff_cursor());
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cursor)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|body| body.get("offset").and_then(Value::as_u64))
        .ok_or_else(invalid_diff_cursor)
}

/// 一页 v2 差异的分页结果：渲染好的文本与下一页游标。
///
/// 对端的 `DiffResponse` 走 camelCase，总行数只出现在 `totalLines` 上；读错键会让
/// 「还有下一页」恒假，于是超过一页的差异只能取回首页，界面还把首页当成完整差异。
/// 对端给了 `nextCursor` 就原样透传（它绑定了仓库状态令牌与选择），只有对端没给
/// 时才用本地行偏移推算，保证末页游标仍然为 null。
fn v2_diff_page(diff: &Value, peer_next: Option<&str>, offset: u64) -> (String, Option<String>) {
    let text = render_v2_diff(diff);
    let lines = diff["lines"].as_array().map_or(0, |lines| lines.len() as u64);
    let consumed = offset.saturating_add(lines);
    let total = diff["totalLines"].as_u64().unwrap_or(consumed);
    let next = match peer_next.filter(|cursor| !cursor.is_empty()) {
        Some(cursor) => Some(cursor.to_string()),
        None => (consumed < total).then(|| v2_cursor(consumed)),
    };
    (text, next)
}

pub(crate) fn remote_error(code: &str) -> AppError {
    // agent v2 的错误码与本地分类不同名：把它们翻成同一套面向用户的分类，既不把
    // 「仓库状态已变」说成 SSH 失败，也不把「组件不支持」折叠成连接问题。
    match code {
        "unsupported_operation" | "unsupported_capability" => {
            return AppError::new(
                "remote_unsupported",
                "当前远端组件不支持这项操作，请更新远端组件后重试。",
            )
        }
        "state_mismatch" => {
            return AppError::new("stale_state", "远端工作树已有变化，请刷新后重试。")
        }
        "operation_conflict" => {
            return AppError::new(
                "remote_request",
                "这个操作标识已经用于另一个请求，本次没有再次写入。",
            )
        }
        "operation_pending" => {
            return AppError::new(
                "write_pending",
                "此前的远端操作结果仍未确认，请先核对再重试。",
            )
        }
        "invalid_operation" | "invalid_patch" | "verify_failed" => {
            return AppError::new(
                "remote_request",
                "远端拒绝了这次请求，工作树没有按此请求改动。",
            )
        }
        "message_too_large" | "request_too_large" => {
            return AppError::new(
                "remote_request_size",
                "操作内容超出单次请求大小，请缩短后重试。",
            )
        }
        _ => {}
    }
    let message = match code {
        "remote_disabled" => "请先在 Cliora 中启用 SSH 主机。",
        "database_unavailable" => "无法读取 Cliora 的主机配置。",
        "target_unavailable" | "target_changed" => "SSH 主机配置已变化，请重新选择主机。",
        "worktree_changed" => "远端工作树身份已变化，请重新打开。",
        "unsupported_action" | "remote_bootstrap_failed" => "当前 Cliora 连接器无法启动此远端组件，请检查远端环境与版本。",
        "probe_required" | "ssh_peer_unverified" => "远端主机身份未确认，请重新连接后重试。",
        "password_required" => "请先在 Cliora 中为该主机保存 SSH 密码。",
        "invalid_artifact" | "development_artifact_unavailable" => {
            "远端组件的版本或验证信息不匹配。"
        }
        "agent_digest_mismatch" => "远端组件不完整或已经更换，请重新安装。",
        "unsafe_install_directory" | "unsafe_agent" | "agent_io" => {
            "无法在该 SSH 账号的个人目录安全安装远端组件。"
        }
        "stale_state" => "远端工作树已有变化，请刷新后重试。",
        "remote_busy" => "远端请求仍在处理，本次操作尚未发送，可以重试。",
        "remote_request_size" => "操作内容超出单次请求大小，请缩短提交说明后重试。",
        "remote_not_sent" => "远端连接已关闭，本次操作尚未发送，请重连后重试。",
        "remote_journal" => "无法核对本机保存的远端操作记录。",
        "remote_request" => "远端操作参数无效，本次操作尚未发送。",
        "invalid_selection" | "selection_expands" => "远端文件状态已变化或选择范围不完整。",
        "index_locked" => "远端 Git 正在写入暂存区，请等待后刷新。",
        "nothing_staged" => "远端暂存区没有可提交的内容。",
        "unmerged" | "git_operation_active" => "远端存在进行中的 Git 操作或冲突，请先处理。",
        "hook_failed" | "hook_rejected" => "远端的 Git hook 拒绝了此次提交。",
        "signing_failed" => "远端提交签名失败，没有创建提交。请检查远端的签名程序与密钥配置。",
        "upstream_missing" => "远程还没有对应分支。可以选择已有上游或发布当前分支。",
        "upstream_failed" | "upstream_unconfirmed" => "Git 未确认上游关联，请在分支列表核对。",
        "diverged" => "当前分支和上游已分叉，请选择合并或变基。",
        "local_changes" => "未提交的工作区改动阻止整合。请提交或贮藏这些改动后再拉取。",
        "push_rejected" => "Git 拒绝更新部分或全部远程引用，请核对最新远程状态。",
        "lease_rejected" => "远程已有新提交，未覆盖。请先获取并查看这些新提交。",
        "stale_preview" => "远程跟踪记录在预览后已经变化，没有推送。请重新打开强制推送预览核对。",
        "force_invalid" | "force_rejected" => "强制推送只允许带期望值的安全模式，没有推送。",
        "nothing_to_push" => "本地与上游一致，不需要强制推送。",
        "push_tracking_unfinished" => "请刷新分支列表并核对上游。如需建立跟踪，请从分支列表设置。",
        "push_target_changed" => "原推送目标已变化。请恢复提交时的远程地址和上游分支后再重试。",
        "push_intent_changed" => "原提交回执与当前分支或提交不符，请重新打开仓库核对。",
        "busy_skipped" => "另一项同步操作正在进行，这一轮自动获取已跳过。",
        "duplicate" => "该操作正在执行，未重复启动。",
        "remote_exists" => "已有同名远程，没有修改远程配置。",
        "remote_missing" => "没有这个远程，没有修改远程配置。",
        "remote_name" => "远程名称无效，没有修改远程配置。",
        "remote_url" => "远程地址无效，没有修改远程配置。",
        "remote_secret" => "远程地址包含凭据或令牌，没有写入 Git 配置。",
        "remote_failed" => "Git 没有完成这次远程配置修改。",
        "remote_unverified" => "远程配置与预期不一致，请刷新后核对。",
        "remote_branches_changed" => "以这个远程为上游的分支已变化，没有删除。请重新确认。",
        "reflog_dirty" => "暂存区或工作区有未提交改动。请先提交或临时保存，未恢复。",
        "reflog_detached" => "当前不在本地分支上（游离 HEAD），未恢复。",
        "reflog_head_changed" => "当前提交在预览后已经变化，未恢复。请重新打开操作记录核对。",
        "reflog_operation" => "仓库有进行中的合并、变基或冲突。请先完成或中止，未恢复。",
        "reflog_same" => "当前分支已经在这个提交上，不需要恢复。",
        "reflog_target" => "这条记录指向的提交已不存在或无效，未恢复。",
        "reflog_failed" => "Git 没有完成恢复，当前分支与工作区保持原样。",
        "submodule_dirty" => "子模块内有未提交的修改。请先在子模块里提交或临时保存，未更新。",
        "submodule_conflict" => "子模块处于合并冲突。请先解决冲突，未更新。",
        "submodule_missing" => "所选路径不是这个仓库的子模块，未更新。请刷新后重试。",
        "submodule_failed" => "子模块没有完成初始化或更新。已检出的文件以刷新后的状态为准。",
        "rebase_dirty" => "暂存区或工作区有未提交改动。请先提交或临时保存，未开始变基。",
        "rebase_detached" => "当前不在本地分支上（游离 HEAD），未开始变基。",
        "rebase_head_changed" => "当前提交在预览后已经变化，未开始变基。请重新打开交互式变基核对。",
        "rebase_operation" => "仓库有进行中的合并、变基或冲突。请先完成或中止，未开始变基。",
        "rebase_base" => "变基起点无效或不在当前分支的历史上，未开始变基。",
        "rebase_empty" => "起点之后没有提交，未开始变基。",
        "rebase_too_many" => "起点之后的提交过多，未开始变基。请选择更近的起点。",
        "rebase_merge_commits" => "范围内有合并提交，未开始变基。",
        "rebase_plan_invalid" => "变基计划无效，未开始变基。请重新打开交互式变基。",
        "rebase_noop" => "计划与当前历史相同，未开始变基。",
        "rebase_published" => "这些提交已经推送到远程，需要确认后才能改写，未开始变基。",
        "rebase_editor" => "远端组件无法作为变基编辑器运行，未开始变基。",
        "rebase_failed" => "Git 没有完成变基，当前分支与工作区应保持原样。",
        // R1–R4 远端对等错误码
        "invalid_mode" => "操作模式无效，未修改仓库。",
        "switch_blocked_operation" => "存在进行中的合并、变基、拣选、还原或二分排查，不能暂存并切换分支。",
        "switch_after_stash_failed" => "已创建储藏，但切换分支失败；刚创建的储藏已保留。",
        "stash_empty" => "工作区没有可暂存的改动，未创建储藏。",
        "stash_failed" => "创建储藏失败，未修改当前分支。",
        "stash_lost" => "未能确认储藏记录是否保留，请刷新储藏列表核对。",
        "branch_exists" => "已有同名本地分支，未创建或切换。",
        "invalid_branch_name" => "分支名称不符合 Git 规则，未修改仓库。",
        "branch_invalid" => "分支名称无效，未修改仓库。",
        "branch_missing" => "找不到目标分支，未切换。",
        "branch_same" => "当前已经位于该分支，未修改仓库。",
        "branch_upstream_mismatch" => "本地分支上游与所选远程分支不一致，未切换。",
        "commit_missing" => "找不到目标提交，未修改仓库。",
        "restore_no_parent" => "首个提交没有父提交，无法恢复到此提交之前。",
        "restore_conflicted" => "工作区存在未解决的冲突，不能恢复历史文件。",
        "restore_unsupported_entry" => "仅支持恢复普通文件，不支持子模块、符号链接或目录。",
        "restore_failed" => "恢复历史文件到工作区失败。",
        "invalid_revision" => "指定的提交或父提交无效，未修改仓库。",
        "bisect_invalid_rev" => "请提供有效的好/坏提交标识，未启动二分排查。",
        "bisect_busy" => "仓库正在进行其他操作，不能启动二分排查。",
        "bisect_dirty" => "工作区存在未提交改动，二分排查操作被阻止。",
        "bisect_same_commit" => "好提交与坏提交相同，无法构成有效二分排查范围。",
        "bisect_invalid_range" => "所选好/坏提交无法构成有效二分排查范围。",
        "bisect_invalid_verdict" => "无效的二分排查标记，仅支持 good、bad 或 skip。",
        "bisect_not_active" => "当前没有进行中的二分排查。",
        "bisect_start_failed" => "启动二分排查失败。",
        "bisect_mark_failed" => "标记二分排查结果失败。",
        "bisect_reset_failed" => "结束并重置二分排查失败。",
        "clean_empty" => "请先选择至少一个待清理的未跟踪条目，未删除任何文件。",
        "clean_conflicted" => "工作区存在未解决的冲突，不能执行清理。",
        "clean_nothing" => "所选路径中没有可清理的未跟踪条目，未删除任何文件。",
        "clean_failed" => "清理未跟踪文件失败。",
        _ => {
            return AppError::new(
                "ssh_failed",
                "SSH 连接未完成。请检查主机、认证和已信任的主机密钥。",
            )
        }
    };
    AppError::new(code, message)
}

fn connector_marker(path: &Path) -> bool {
    use std::io::Read;
    const MARKER: &[u8] = b"cliora-twiglane-connector-v1";
    const CHUNK: usize = 64 * 1024;
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let finder = memchr::memmem::Finder::new(MARKER);
    let mut bytes = vec![0; CHUNK + MARKER.len()];
    let mut prefix = 0;
    loop {
        let Ok(count) = file.read(&mut bytes[prefix..]) else {
            return false;
        };
        if count == 0 {
            return false;
        }
        let size = prefix + count;
        if finder.find(&bytes[..size]).is_some() {
            return true;
        }
        prefix = (MARKER.len() - 1).min(size);
        bytes.copy_within(size - prefix..size, 0);
    }
}

async fn connector() -> Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("TWIGLANE_CLIORA_CONNECTOR").map(PathBuf::from) {
        if path.is_absolute() && path.is_file() {
            return Ok(path);
        }
    }

    let mut candidates = Vec::new();
    #[cfg(target_os = "macos")]
    {
        let path = "Cliora.app/Contents/MacOS/cliora";
        candidates.push(Path::new("/Applications").join(path));
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join("Applications").join(path));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = dirs::data_local_dir() {
            candidates.push(local.join("Cliora").join("cliora.exe"));
            candidates.push(local.join("Programs").join("Cliora").join("cliora.exe"));
        }
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            candidates.push(
                PathBuf::from(program_files)
                    .join("Cliora")
                    .join("cliora.exe"),
            );
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        candidates.push(PathBuf::from("/usr/bin/cliora"));
        candidates.push(PathBuf::from("/usr/local/bin/cliora"));
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join(".local/bin/cliora"));
        }
    }
    tokio::task::spawn_blocking(move || {
        candidates
            .into_iter()
            .find(|path| path.is_file() && connector_marker(path))
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| {
        AppError::new(
            "cliora_unavailable",
            "请安装支持 Twiglane 远端连接的 Cliora。",
        )
    })
}

fn command(path: &Path, action: &str, target: Option<&Target>) -> Command {
    let mut cmd = Command::new(path);
    cmd.args([FLAG, action]).kill_on_drop(true);
    if let Some(target) = target {
        cmd.args([target.target_id.as_str(), target.target_revision.as_str()]);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd
}

fn output_error(stderr: &[u8]) -> AppError {
    let stderr = String::from_utf8_lossy(stderr);
    let codes = stderr.lines().rev().filter_map(|line| {
        serde_json::from_str::<Value>(line).ok()?.get("error")?.as_str().map(str::to_owned)
    });
    let mut wrapper = false;
    for code in codes {
        if code == "remote_bootstrap_failed" {
            wrapper = true;
        } else {
            let error = remote_error(&code);
            if error.code != "ssh_failed" {
                return error;
            }
        }
    }
    if stderr.contains("Host key verification failed")
        || stderr.contains("REMOTE HOST IDENTIFICATION HAS CHANGED")
    {
        return AppError::new("ssh_host_key_untrusted", "SSH 主机密钥未受信任，请核对本机已信任的记录。");
    }
    if stderr.lines().any(|line| {
        line.split_once("Permission denied (")
            .is_some_and(|(_, detail)| [")", ")."].iter().any(|suffix| detail.trim_end().ends_with(suffix)))
            || line.contains("No more authentication methods to try.")
    }) {
        return AppError::new("ssh_auth_failed", "SSH 认证失败，请检查主机的密钥或密码。");
    }
    remote_error(if wrapper { "remote_bootstrap_failed" } else { "ssh_failed" })
}

async fn bounded_output<A: tokio::io::AsyncRead + Unpin>(pipe: A, limit: u64) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    pipe.take(limit + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|_| remote_error("ssh_failed"))?;
    if data.len() > limit as usize {
        return Err(AppError::new("remote_protocol", "连接工具的响应超过限制。"));
    }
    Ok(data)
}

async fn query(path: &Path, action: &str, target: Option<&Target>) -> Result<Value> {
    query_command(command(path, action, target)).await
}

async fn query_command(mut cmd: Command) -> Result<Value> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = ScopedChild::spawn(&mut cmd).map_err(|_| remote_error("ssh_failed"))?;
    let stdout = child.take_stdout().unwrap();
    let stderr = child.take_stderr().unwrap();
    let (stdout, stderr, status) = tokio::time::timeout(Duration::from_secs(120), async {
        let wait = async { child.wait().await.map_err(|_| remote_error("ssh_failed")) };
        tokio::try_join!(
            bounded_output(stdout, 4 * 1024 * 1024),
            bounded_output(stderr, 64 * 1024),
            wait
        )
    })
    .await
    .map_err(|_| AppError::new("remote_timeout", "等待 SSH 响应超时。"))??;
    if !status.success() {
        return Err(output_error(&stderr));
    }
    serde_json::from_slice(&stdout).map_err(|_| {
        AppError::new(
            "cliora_incompatible",
            "需要安装支持 Twiglane 远端连接的 Cliora 版本。",
        )
    })
}

async fn connector_capability(helper: &Path, capability: &str) -> Result<()> {
    let version = query(helper, "version", None).await?;
    if version["protocol"].as_u64() != Some(1)
        || !version["capabilities"].as_array().is_some_and(|caps| caps.iter().any(|cap| cap.as_str() == Some(capability)))
    {
        return Err(AppError::new(
            "cliora_incompatible",
            "请更新 Cliora，以连接支持完整仓库操作和审查回执的远端组件。",
        ));
    }
    Ok(())
}

async fn list(path: &Path) -> Result<Vec<Target>> {
    let value = query(path, "list", None).await?;
    if value.get("protocol").and_then(Value::as_u64) != Some(1) {
        return Err(AppError::new(
            "cliora_incompatible",
            "需要更新 Cliora 连接工具。",
        ));
    }
    let mut targets: Vec<Target> = serde_json::from_value(value["targets"].clone())
        .map_err(|_| AppError::new("remote_protocol", "Cliora 返回的主机列表格式无效。"))?;
    for unavailable in value["unavailable"].as_array().into_iter().flatten() {
        if let (Some(id), Some(name)) = (
            unavailable["targetId"].as_str(),
            unavailable["name"].as_str(),
        ) {
            targets.push(Target {
                target_id: id.into(),
                name: name.into(),
                target_revision: String::new(),
                host: String::new(),
                user: String::new(),
                port: 0,
                auth_method: String::new(),
                default_path: None,
                effective_host: None,
                unavailable_reason: Some(
                    "SSH 配置或主机信任信息无法读取，请在 Cliora 检查。".into(),
                ),
            });
        }
    }
    Ok(targets)
}

fn publish(
    channel: &Channel<Progress>,
    phase: &'static str,
    sent: Option<u64>,
    total: Option<u64>,
) {
    let _ = channel.send(Progress {
        phase,
        sent_bytes: sent,
        total_bytes: total,
        host_name: None,
    });
}

fn component_command(
    path: &Path,
    action: &str,
    target_id: &str,
    peer_revision: &str,
    artifact: &AgentArtifact,
) -> Result<Command> {
    if artifact.digest_signature.is_empty() {
        return Err(AppError::new(
            "agent_signature_missing",
            "当前 Twiglane 构建缺少 Cliora 所需的远端组件发布证明，请更新 Twiglane。",
        ));
    }
    let mut cmd = command(path, action, None);
    cmd.args([
        target_id,
        peer_revision,
        &artifact.sha256,
        &artifact.digest_signature,
    ]);
    Ok(cmd)
}

async fn upload(
    mut command: Command,
    artifact: &AgentArtifact,
    progress: &Channel<Progress>,
) -> Result<()> {
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = ScopedChild::spawn(&mut command).map_err(|_| remote_error("ssh_failed"))?;
    let stdin = child.take_stdin().ok_or_else(|| remote_error("ssh_failed"))?;
    let stdout = child.take_stdout().ok_or_else(|| remote_error("ssh_failed"))?;
    let stderr = child.take_stderr().ok_or_else(|| remote_error("ssh_failed"))?;
    let receipt = async {
        let wait = async { child.wait().await.map_err(|_| remote_error("ssh_failed")) };
        let (stdout, stderr, status) = tokio::try_join!(
            bounded_output(stdout, 128 * 1024),
            bounded_output(stderr, 64 * 1024),
            wait
        )?;
        if !status.success() {
            return Err(output_error(&stderr));
        }
        let receipt: Value = serde_json::from_slice(&stdout)
            .map_err(|_| AppError::new("remote_protocol", "远端安装回执格式无效。"))?;
        if receipt["installed"].as_bool() == Some(true)
            && receipt["agentSha256"].as_str() == Some(&artifact.sha256)
        {
            return Ok(());
        }
        Err(AppError::new("remote_protocol", "远端安装尚未产生可核实的回执。"))
    };
    remote_ssh::upload::transfer(
        stdin,
        &artifact.bytes,
        &|sent, total| publish(progress, "installing", Some(sent), Some(total)),
        receipt,
    ).await
}

fn uuid(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|parsed| parsed.to_string() == value)
}

// 不同主机配置可指向同一账号。防止两个窗口请求同时领取同一操作的回执。
static ACTIVE_CLONES: Mutex<BTreeSet<(String, String)>> = Mutex::new(BTreeSet::new());

struct ActiveClone((String, String));

impl ActiveClone {
    fn acquire(account: &str, fingerprint: &str) -> Result<Self> {
        let key = (account.to_owned(), fingerprint.to_owned());
        if !ACTIVE_CLONES.lock().unwrap().insert(key.clone()) {
            return Err(AppError::new("busy", "该账号的克隆正在执行或核对，请在克隆任务中查看。"));
        }
        Ok(Self(key))
    }
}

impl Drop for ActiveClone {
    fn drop(&mut self) {
        ACTIVE_CLONES.lock().unwrap().remove(&self.0);
    }
}

struct ProvisionIntent {
    file: PathBuf,
    id: String,
    existing: bool,
}

fn provision_journal_error() -> AppError {
    AppError::new("provision_journal", "无法保存或核对创建或克隆操作的本机记录。")
}

impl ProvisionIntent {
    // 主机设置或连接入口改变后，选择器可能再次命中同一远端账号的原操作。
    // 先将操作号交还任务列表合并，只有指定该操作号的核对请求才能结算回执。
    fn pending_clone_for_picker(&self, check: Option<&str>) -> Option<Opened> {
        (self.existing && check.is_none()).then(|| Opened::ProvisionPending {
            operation_id: self.id.clone(),
            message: "找到了同一远端账号的克隆任务，请重连核对原任务。".to_string(),
        })
    }

    fn begin(store: &AppStore, account: &str, request: &str, replace: Option<&str>) -> Result<Self> {
        Self::begin_or_check(store, account, request, replace, None)
    }

    fn begin_or_check(store: &AppStore, account: &str, request: &str, replace: Option<&str>, check: Option<&str>) -> Result<Self> {
        let directory = store.path().with_extension("provision");
        std::fs::create_dir_all(&directory).map_err(|_| provision_journal_error())?;
        let _lock = crate::git::gate::RepoWriteLock::acquire(&directory, Duration::from_secs(1))?;
        let key = Sha256::digest(json!([account, request]).to_string().as_bytes());
        let file = directory.join(format!("{key:x}.txt"));
        let current = match std::fs::read_to_string(&file) {
            Ok(id) if uuid(&id) => Some(id),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            _ => return Err(provision_journal_error()),
        };
        if check.is_some() && check != current.as_deref() {
            return Err(AppError::new("target_changed", "原克隆任务的账号、来源或目标目录已变化，未重新克隆。"));
        }
        if let Some(old_id) = replace {
            if current.as_deref() != Some(old_id) {
                return Err(AppError::new("target_changed", "待核对的创建或克隆操作已变化，请重试核对。"));
            }
        } else if let Some(id) = current {
            return Ok(Self { file, id, existing: true });
        }
        let id = Uuid::new_v4().to_string();
        crate::atomic::atomic_write(&file, id.as_bytes()).map_err(|_| provision_journal_error())?;
        Ok(Self { file, id, existing: false })
    }

    /// 只处理首次 provisionRepository 的直接拒绝。远端获取账号写锁后才登记回执；
    /// 若拿锁失败，继续以原操作号查回执永远不会有结果。
    fn release_rejected_clone(&self, code: &str) -> Result<bool> {
        if self.existing || !matches!(code,
            "remote_not_sent" | "remote_request" | "remote_request_size" | "remote_busy"
            | "write_locked" | "write_lock_unavailable" | "provision_session"
            | "invalid_request" | "unsupported_op"
        ) {
            return Ok(false);
        }
        self.finish()?;
        Ok(true)
    }

    fn finish_failure(&self, proof: &Value, checking_clone: bool) -> Result<AppError> {
        let code = proof["code"].as_str().filter(|value| {
            !value.is_empty() && value.len() <= 80 && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        }).ok_or_else(protocol_mismatch)?;
        let message = proof["message"].as_str().ok_or_else(protocol_mismatch)?;
        self.finish()?;
        // 核对时，只有已经落盘的失败回执才能结束任务。连接本身也可能超时或鉴权失败。
        let code = match (checking_clone, code) {
            (true, "cancelled") => "clone_confirmed_cancelled",
            (true, "clone_open") => "clone_open",
            (true, _) => "clone_confirmed_failed",
            (false, code) => code,
        };
        Ok(AppError::new(code, crate::redact::redact_error_text(message)))
    }

    fn finish(&self) -> Result<()> {
        let directory = self.file.parent().ok_or_else(provision_journal_error)?;
        let _lock = crate::git::gate::RepoWriteLock::acquire(directory, Duration::from_secs(1))?;
        match std::fs::read_to_string(&self.file) {
            Ok(id) if id == self.id => std::fs::remove_file(&self.file).map_err(|_| provision_journal_error()),
            Ok(id) if uuid(&id) => Ok(()), // Another open has already settled this ID.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            _ => Err(provision_journal_error()),
        }
    }
}

/// 接收 POSIX 根路径或平台中立的 Windows 盘符路径。Git 相对路径不允许伪装成绝对路径。
fn valid_path(value: &str, absolute: bool) -> bool {
    if value.is_empty() || value.len() > 4096 || value.chars().any(char::is_control) {
        return false;
    }
    let drive = value.as_bytes().get(..3).is_some_and(|bytes| {
        bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\')
    });
    if !absolute {
        return !drive && !value.starts_with('/');
    }
    let tail = if let Some(tail) = value.strip_prefix('/') {
        tail
    } else if drive && value.as_bytes()[2] == b'/' && !value.contains('\\') {
        &value[3..]
    } else {
        return false;
    };
    tail.is_empty() || tail.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

fn probe_identity(value: &Value) -> Result<&str> {
    value.as_str()
        .filter(|value| {
            value.len() == 64
                && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or_else(|| AppError::new("cliora_incompatible", "请更新 Cliora，以核对实际 SSH 主机身份。"))
}

fn protocol_mismatch() -> AppError {
    AppError::new(
        "remote_protocol_mismatch",
        "远端组件与本次会话所需的能力不一致，请更新或重新安装远端组件。",
    )
}

fn project_host_id(journal_identity: &str) -> String {
    let identity = json!(["twiglane-project-ssh-host-v1", journal_identity]);
    let digest = Sha256::digest(identity.to_string().as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes).to_string()
}

enum V2Route {
    Native(Box<(SshTarget, AgentProbe)>),
    Cliora(PathBuf),
}

struct V2Plan {
    route: V2Route,
    target: Target,
    peer_revision: String,
    peer_identity: String,
    host_identity: String,
    installed: Option<String>,
    system: String,
    architecture: String,
    artifact: AgentArtifact,
}

fn select_artifact(access: &V2Access<'_>, system: &str, architecture: &str) -> Result<AgentArtifact> {
    let bundled = access.ssh.artifacts();
    let mut last_error = None;
    for dir in access.v2_dir.as_ref().into_iter().chain(std::iter::once(&bundled)) {
        match remote_ssh::manifest_ready(dir) {
            Ok(()) => return remote_ssh::select_agent(dir, system, architecture),
            Err(error) => last_error = Some(error),
        }
    }
    Err(last_error.expect("one bundled artifact path"))
}

fn check_target(target: &Target, revision: &str) -> Result<()> {
    if let Some(reason) = &target.unavailable_reason {
        return Err(AppError::new("target_unavailable", reason));
    }
    if target.target_revision != revision {
        return Err(remote_error("target_changed"));
    }
    Ok(())
}

async fn plan_v2(
    explicit_helper: Option<&Path>,
    access: &V2Access<'_>,
    request: &OpenRequest,
    source: Option<&review::Source>,
    progress: &Channel<Progress>,
) -> Result<V2Plan> {
    if let Some(encoded) = request.target_id.strip_prefix(NATIVE_TARGET_PREFIX).filter(|_| source.is_none()) {
        let id = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(encoded)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .ok_or_else(|| remote_error("target_unavailable"))?;
        let host = access.store.remote_ssh_enabled()
            .then(|| access.store.remote_ssh_target(&id))
            .flatten()
            .ok_or_else(|| remote_error("target_unavailable"))?;
        let mut target = Target::native(&host);
        check_target(&target, &request.target_revision)?;
        let probe = remote_ssh::probe_agent(access.store, access.ssh, &host).await?;
        target.effective_host = Some(probe.effective_host.clone());
        let artifact = select_artifact(access, &probe.system, &probe.architecture)?;
        let installed = probe.digest.clone().filter(|_| {
            probe.agent.as_ref().is_some_and(|agent| agent["protocol"].as_u64() == Some(2))
        });
        return Ok(V2Plan {
            target,
            peer_revision: probe.peer_revision.clone(),
            peer_identity: probe.peer_identity.clone(),
            host_identity: probe.host_identity.clone().ok_or_else(|| remote_error("ssh_peer_unverified"))?,
            installed,
            system: probe.system.clone(),
            architecture: probe.architecture.clone(),
            route: V2Route::Native(Box::new((host, probe))),
            artifact,
        });
    }

    let helper = match explicit_helper {
        Some(path) => path.to_path_buf(),
        None => connector().await?,
    };
    let (_, targets) = tokio::try_join!(connector_capability(&helper, "agentV2"), list(&helper))?;
    let target = targets.into_iter()
        .find(|target| target.target_id == request.target_id)
        .ok_or_else(|| remote_error("target_unavailable"))?;
    check_target(&target, &request.target_revision)?;
    if source.is_some() {
        let _ = progress.send(Progress {
            phase: "connecting",
            host_name: Some(target.name.clone()),
            sent_bytes: None,
            total_bytes: None,
        });
    }
    plan_cliora(helper, target, source, access).await
}

async fn plan_cliora(
    helper: PathBuf,
    target: Target,
    source: Option<&review::Source>,
    access: &V2Access<'_>,
) -> Result<V2Plan> {
    let probe = query(&helper, "probe-v2", Some(&target)).await?;
    let peer_revision = probe_identity(&probe["peerRevision"])?.to_owned();
    let peer_identity = probe_identity(&probe["peerIdentity"])?.to_owned();
    if let Some(source) = source {
        source.check_peer(&peer_revision, &peer_identity)?;
    }
    let system = probe["system"].as_str().ok_or_else(protocol_mismatch)?.to_owned();
    let architecture = probe["architecture"].as_str().ok_or_else(protocol_mismatch)?.to_owned();
    let artifact = select_artifact(access, &system, &architecture)?;
    if artifact.digest_signature.is_empty() {
        return Err(AppError::new(
            "agent_signature_missing",
            "当前 Twiglane 构建缺少 Cliora 所需的远端组件发布证明，请更新 Twiglane。",
        ));
    }
    Ok(V2Plan {
        route: V2Route::Cliora(helper),
        target,
        peer_revision,
        host_identity: peer_identity.clone(),
        peer_identity,
        installed: probe["agentSha256"].as_str().map(str::to_owned),
        system,
        architecture,
        artifact,
    })
}

async fn connect(
    explicit_helper: Option<&Path>,
    request: &OpenRequest,
    confirm: Option<InstallTarget>,
    source: Option<&review::Source>,
    progress: &Channel<Progress>,
    access: &V2Access<'_>,
) -> Result<Opened> {
    publish(progress, "connecting", None, None);
    let plan = plan_v2(explicit_helper, access, request, source, progress).await?;
    // 已连上主机并读到组件状态：接下来核对（必要时安装）远端组件。
    publish(progress, "verifying", None, None);
    connect_planned(plan, request, confirm, source, progress, access).await
}

/// 已核对握手的 v2 传输：仓库打开与目录浏览共用同一段建连、安装与能力核对。
struct Established {
    agent: AgentTransport,
    session_dir: Option<tempfile::TempDir>,
    hello: Value,
    journal_identity: String,
}

enum Establish {
    Ready(Box<Established>),
    NeedsInstall(Box<InstallTarget>),
}

/// 建立传输并完成 hello：需要首次安装且未确认时返回 `NeedsInstall`，不传输任何字节。
async fn establish(
    plan: &V2Plan,
    request: &OpenRequest,
    confirm: Option<InstallTarget>,
    progress: &Channel<Progress>,
    access: &V2Access<'_>,
) -> Result<Establish> {
    let selected = InstallTarget {
        review_id: request.review_id.clone(),
        target_id: plan.target.target_id.clone(),
        revision: plan.target.target_revision.clone(),
        peer: plan.peer_revision.clone(),
        path: request.path.clone(),
        baseline: request.baseline.clone(),
        provision_digest: request.provision.as_ref().map(|operation| {
            format!("{:x}", Sha256::digest(json!(operation).to_string().as_bytes()))
        }),
        replace_pending_provision: request.replace_pending_provision.clone(),
        check_pending_provision: request.check_pending_provision.clone(),
        project_host_id: request.project_host_id.clone(),
        digest: plan.artifact.sha256.clone(),
        version: plan.artifact.version.clone(),
        size: plan.artifact.bytes.len() as u64,
    };
    if request.allow_install && confirm.as_ref() != Some(&selected) {
        return Err(AppError::new("target_changed", "安装目标已变化，请重新打开并确认。"));
    }
    let needs_install = plan.installed.as_deref() != Some(&plan.artifact.sha256);
    // 只有「第一次把组件放到这台主机」需要确认。主机上已经有 Twiglane 自己的组件（只是旧版本）时，
    // 用户早已同意过：每次升级 Twiglane 都会带来新构建的组件，按升级直接换成本机发行包里签名的那一份，
    // 不再每次弹出安装确认。传输仍然核对摘要、原子替换，失败时保留原组件。
    let upgrade = needs_install && plan.installed.is_some();
    if needs_install && !request.allow_install && !upgrade {
        return Ok(Establish::NeedsInstall(Box::new(selected)));
    }
    if needs_install {
        match &plan.route {
            V2Route::Native(native) => {
                let (host, probe) = native.as_ref();
                remote_ssh::install_verified_artifact(
                    access.store, access.ssh, host, &plan.artifact, probe,
                    &|sent, total| publish(progress, "installing", Some(sent), Some(total)),
                ).await?;
            }
            V2Route::Cliora(path) => {
                let command = component_command(path, "install-v2", &plan.target.target_id, &plan.peer_revision, &plan.artifact)?;
                upload(command, &plan.artifact, progress).await?;
            }
        }
    }
    let (agent, session_dir) = match &plan.route {
        V2Route::Native(native) => {
            let (host, probe) = native.as_ref();
            let connection = remote_ssh::prepare_session(access.store, access.ssh, host, &plan.artifact.sha256, probe).await?;
            let (transport, folder) = AgentTransport::checked_v2(connection);
            (transport, Some(folder))
        }
        V2Route::Cliora(path) => {
            let mut command = component_command(path, "connect-v2", &plan.target.target_id, &plan.peer_revision, &plan.artifact)?;
            (AgentTransport::spawn_connector_v2(&mut command, output_error)?, None)
        }
    };
    let hello = tokio::time::timeout(Duration::from_secs(120), agent.rpc("hello", json!({})))
        .await
        .map_err(|_| AppError::new("remote_timeout", "等待远端组件握手超时。"))??;
    let journal_identity = probe_identity(&hello["journalIdentity"])
        .map_err(|_| protocol_mismatch())?.to_owned();
    let capabilities = hello["capabilities"].as_array().ok_or_else(protocol_mismatch)?;
    if hello["protocol"].as_u64() != Some(2)
        || hello["version"].as_str() != Some(&plan.artifact.version)
        || remote_ssh::platform(
            hello["os"].as_str().unwrap_or_default(),
            hello["arch"].as_str().unwrap_or_default(),
        ) != remote_ssh::platform(&plan.system, &plan.architecture)
        || ["open", "status", "diff", "reviewIdentity", "receipt", "commit"]
            .iter().copied().chain(BRIDGE_READ_OPS.iter().copied())
            .chain(BRIDGE_WRITE_OPS.iter().copied()).chain(TERMINAL_OPS.iter().copied())
            .filter(|op| !BRIDGE_OPTIONAL_OPS.contains(op))
            .chain(["changeRequestGitState", "changeRequestRemotes", "changeRequestTracking", "fileCopy"])
            .any(|required| !capabilities.iter().any(|value| value.as_str() == Some(required)))
    {
        return Err(protocol_mismatch());
    }
    Ok(Establish::Ready(Box::new(Established { agent, session_dir, hello, journal_identity })))
}

fn pending_clone() -> AppError {
    AppError::new("operation_pending", "克隆结果待核对。请重新连接原主机以核对本次任务。")
}

/// 首次连接只发送一次写入。之后的独立连接仅按操作号和指纹读取回执或发出
/// 取消信号，绝不在丢失回执时重新发送克隆地址或凭据。
async fn track_clone(
    agent: &AgentTransport,
    task: &CloneTask,
    intent: &ProvisionIntent,
    fingerprint: &str,
    request: &OpenRequest,
) -> Result<Value> {
    let binding = json!({"operationId":intent.id, "fingerprint":fingerprint});
    let start = async {
        if intent.existing {
            return std::future::pending::<Result<Value>>().await;
        }
        agent.rpc("provisionRepository", json!({
            "path":request.path, "operationId":intent.id, "operation":request.provision,
        })).await
    };
    tokio::pin!(start);
    let mut cancel_sent = false;
    let mut tick = tokio::time::interval(Duration::from_millis(350));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    if intent.existing {
        task.advance(ClonePhase::Checking, None);
    } else {
        tick.tick().await;
    }
    loop {
        let cancel = !cancel_sent && task.cancel.is_cancelled();
        let poll = async {
            if !cancel {
                tokio::select! {
                    _ = tick.tick() => {}
                    _ = task.cancel.cancelled(), if !cancel_sent => {}
                }
            }
            let op = if !cancel_sent && task.cancel.is_cancelled() { "cancelClone" } else { "cloneStatus" };
            let reply = tokio::time::timeout(
                Duration::from_secs(20), agent.rpc(op, binding.clone()),
            ).await.unwrap_or_else(|_| Err(pending_clone()));
            (op, reply)
        };
        let (op, reply) = tokio::select! {
            biased;
            outcome = &mut start => return outcome,
            response = poll => response,
        };
        let state = match reply {
            // 首次请求正在等待目标写锁或登记操作，仍由原请求返回最终结果。
            Err(error) if !intent.existing && error.code == "operation_pending" => {
                if cancel {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                continue;
            }
            // 控制请求即使明确未发送，也不能证明原克隆没有执行。保留原任务，
            // 不把 cloneStatus / cancelClone 的拒绝码传给首次写入的拒绝处理。
            Err(error) if error.code == "target_changed" => return Err(error),
            Err(_) => return Err(pending_clone()),
            Ok(state) => state,
        };
        if state["operationId"].as_str() != Some(&intent.id) {
            return Err(pending_clone());
        }
        if state["state"] != "running" {
            return Ok(state);
        }
        cancel_sent |= op == "cancelClone";
        let progress: CloneProgress = serde_json::from_value(state["progress"].clone())
            .map_err(|_| pending_clone())?;
        if let Some(path) = progress.path.filter(|path| valid_path(path, true)) {
            task.set_path(path);
        }
        task.advance(progress.phase, progress.percent);
        if progress.cancelling {
            task.request_cancel();
            cancel_sent = true;
        }
    }
}

async fn connect_planned(
    plan: V2Plan,
    request: &OpenRequest,
    confirm: Option<InstallTarget>,
    source: Option<&review::Source>,
    progress: &Channel<Progress>,
    access: &V2Access<'_>,
) -> Result<Opened> {
    let Established { agent, session_dir, hello, journal_identity } =
        match establish(&plan, request, confirm, progress, access).await? {
            Establish::Ready(established) => *established,
            Establish::NeedsInstall(selected) => return Ok(Opened::NeedsInstall(selected)),
        };
    let capabilities = hello["capabilities"].as_array().ok_or_else(protocol_mismatch)?;
    if request.project_host_id.as_ref().is_some_and(|expected| expected != &project_host_id(&journal_identity)) {
        return Err(AppError::new("target_changed", "SSH 主机的账号身份与项目记录不一致。"));
    }

    let clone_task = if matches!(request.provision, Some(crate::remote_provision::RepositoryProvision::Clone { .. })) {
        Some(CloneTask::register(format!("remote:{}", request.request_id))?)
    } else {
        None
    };
    let _active_clone;
    let provisioned = if let Some(operation) = &request.provision {
        if hello["provisionReceiptVersion"].as_u64() != Some(crate::remote_provision::PROVISION_RECEIPT_VERSION)
            || !capabilities.iter().any(|capability| capability.as_str() == Some("provisionRepository"))
        {
            return Err(AppError::new("remote_upgrade", "当前远端组件不支持创建或克隆，请先升级远端组件。"));
        }
        let fingerprint = operation.fingerprint(&request.path);
        let intent = if clone_task.is_some() {
            _active_clone = ActiveClone::acquire(&journal_identity, &fingerprint)?;
            // 待确认的克隆不得使用“重新发起”绕过原操作。即使 GUI 未保留任务，
            // 同一账号和指纹的下一次请求也必须先核对。
            let check = request.check_pending_provision.as_deref();
            let intent = ProvisionIntent::begin_or_check(
                access.store, &journal_identity, &fingerprint, None, check.or(request.replace_pending_provision.as_deref()),
            )?;
            if let Some(pending) = intent.pending_clone_for_picker(check) {
                return Ok(pending);
            }
            intent
        } else {
            ProvisionIntent::begin(
                access.store, &journal_identity, &fingerprint, request.replace_pending_provision.as_deref(),
            )?
        };
        publish(progress, "provisioning", None, None);
        let response = tokio::time::timeout(Duration::from_secs(600), async {
            if let Some(task) = &clone_task {
                if ["cloneStatus", "cancelClone"].iter().all(|op| capabilities.iter().any(|c| c == op)) {
                    return track_clone(&agent, task, &intent, &fingerprint, request).await;
                }
                task.advance(ClonePhase::Unsupported, None);
                if intent.existing {
                    return Err(AppError::new("operation_pending", "当前远端组件不能核对原克隆任务，请升级后再次核对。"));
                }
            }
            agent.rpc("provisionRepository", json!({
                "path":request.path, "operationId":intent.id, "operation":operation,
            })).await
        }).await.unwrap_or_else(|_| {
            Err(AppError::new("operation_pending", "等待远端创建或克隆的结果超时，请先核对目标目录。"))
        });
        let proof = match response {
            Err(error) if error.code == "operation_pending" => {
                return Ok(Opened::ProvisionPending { operation_id: intent.id, message: error.message });
            }
            Err(error) if clone_task.is_some() && error.code != "target_changed" => {
                if intent.release_rejected_clone(&error.code)? {
                    return Err(error);
                }
                return Ok(Opened::ProvisionPending { operation_id: intent.id, message: pending_clone().message });
            }
            other => other?,
        };
        if proof["operationId"].as_str() != Some(intent.id.as_str()) {
            return Err(protocol_mismatch());
        }
        if proof["state"] == "failed" {
            return Err(intent.finish_failure(&proof, request.check_pending_provision.is_some())?);
        }
        if proof["state"] != "completed" {
            return Err(protocol_mismatch());
        }
        let path = proof["path"].as_str().filter(|path| valid_path(path, true)).ok_or_else(protocol_mismatch)?.to_owned();
        let identity = probe_identity(&proof["worktreeIdentity"]).map_err(|_| protocol_mismatch())?.to_owned();
        Some((path, identity, proof["credentialNote"].clone(), intent))
    } else {
        None
    };
    if let Some(task) = &clone_task {
        task.advance(ClonePhase::Opening, None);
    }
    publish(progress, "opening", None, None);
    let mut fields = json!({"path":provisioned.as_ref().map_or(request.path.as_str(), |(path, _, _, _)| path.as_str())});
    if let Some((_, identity, _, _)) = &provisioned {
        fields["worktreeIdentity"] = json!(identity);
    }
    if let Some(baseline) = &request.baseline {
        fields["baseline"] = json!(baseline);
    }
    if let Some(source) = source {
        fields["worktreeIdentity"] = json!(source.worktree_identity());
    }
    let snapshot = tokio::time::timeout(Duration::from_secs(120), agent.rpc("open", fields))
        .await
        .unwrap_or_else(|_| Err(AppError::new("remote_timeout", "等待远端仓库状态超时。")))
        .map_err(|error| match (&clone_task, &provisioned) {
            (Some(_), Some((path, ..))) => AppError::new("clone_open", format!(
                "克隆已完成，但打开远端仓库失败。请直接打开 {path}。{}", error.message,
            )),
            _ => error,
        })?;
    publish(progress, "reading", None, None);
    let repo = snapshot["repo"].as_str().filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
        .ok_or_else(protocol_mismatch)?.to_owned();
    let root = snapshot["worktreePath"].as_str().filter(|value| valid_path(value, true))
        .ok_or_else(protocol_mismatch)?.to_owned();
    let worktree_identity = probe_identity(&snapshot["worktreeIdentity"]).map_err(|_| protocol_mismatch())?.to_owned();
    if provisioned.as_ref().is_some_and(|(path, identity, _, _)| path != &root || identity != &worktree_identity) {
        return Err(remote_error("target_changed"));
    }
    if snapshot["journalIdentity"].as_str() != Some(&journal_identity) {
        return Err(AppError::new("target_changed", "远端账号的待确认操作身份已变化，请重新连接。"));
    }
    if snapshot["baseline"].as_str() != request.baseline.as_deref() {
        return Err(AppError::new("invalid_baseline", "远端组件返回的任务起点不一致。"));
    }
    if let Some(source) = source {
        source.check_tree(&root, &worktree_identity)?;
    }
    let hunk_stageable = capabilities.iter().any(|cap| cap.as_str() == Some("patch"));
    let sync_credential = agent_supports_sync_credential(&hello);
    let capabilities_list: Vec<String> = capabilities
        .iter()
        .filter_map(|cap| cap.as_str().map(str::to_owned))
        .collect();
    let features_list: Vec<String> = hello["features"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|feature| feature.as_str().map(str::to_owned))
        .collect();
    let session = Session {
        review_id: request.review_id.clone(),
        peer_revision: plan.peer_revision,
        peer_identity: plan.peer_identity.clone(),
        journal_identity,
        host_identity: plan.host_identity,
        legacy_cliora: match plan.route {
            V2Route::Native(_) => Vec::new(),
            V2Route::Cliora(helper) => vec![LegacyCliora {
                helper,
                target: plan.target.clone(),
                peer_identity: plan.peer_identity,
            }],
        },
        agent,
        repo,
        root,
        worktree_identity: Some(worktree_identity),
        target: plan.target,
        baseline: request.baseline.clone(),
        hunk_stageable,
        sync_credential,
        capabilities: capabilities_list,
        features: features_list,
        agent_version: plan.artifact.version,
        state_token: Mutex::default(),
        _session_dir: session_dir,
    };
    session.remember_state(&snapshot, None)?;
    let mut view = flatten_v2(&snapshot)?;
    if let Some((_, _, note, intent)) = provisioned {
        intent.finish()?;
        view["credentialNote"] = note;
    }
    Ok(Opened::Worktree(Box::new(session), view))
}

fn read_pending(path: &Path) -> Result<Option<Pending>> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let pending: Pending = serde_json::from_slice(&bytes)
                .map_err(|_| AppError::new("remote_journal", "远端操作记录无法读取。"))?;
            Ok(Some(pending))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(AppError::new(
            "remote_journal",
            "无法读取本机保存的远端操作记录。",
        )),
    }
}

struct PendingFile {
    path: PathBuf,
    record: Pending,
}

/// The caller holds the mutations lock while reading or changing the journal set.
fn find_pending(base: &Path, session: &Session) -> Result<Option<PendingFile>> {
    let mut pending = None;
    for path in session.journal_paths(base) {
        let Some(record) = read_pending(&path)? else {
            continue;
        };
        if pending.is_some() {
            return Err(AppError::new("remote_journal", "该远端目录有多条待确认记录，请保留记录并核对来源。"));
        }
        if (record.repo != session.repo && !session.legacy_pending(&record))
            || record.worktree_identity.as_ref().is_some_and(|id| Some(id) != session.worktree_identity.as_ref())
        {
            return Err(AppError::new("target_changed", "远端目录有来自另一工作树的待确认操作。"));
        }
        pending = Some(PendingFile { path, record });
    }
    Ok(pending)
}

fn may_have_legacy_journal(base: &Path) -> bool {
    std::fs::read_dir(base).is_ok_and(|entries| entries.flatten().any(|entry| {
        let name = entry.file_name();
        name.to_str().and_then(|name| name.strip_suffix(".json")).is_some_and(|name| {
            let hash = name.strip_prefix("worktree-").unwrap_or(name);
            hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    }))
}

fn same_catalog_endpoint(left: &Target, right: &Target) -> bool {
    let left_host = left.effective_host.as_deref().unwrap_or(&left.host);
    let right_host = right.effective_host.as_deref().unwrap_or(&right.host);
    left.port == right.port && left.user == right.user && left_host.eq_ignore_ascii_case(right_host)
}

/// An exact old filename identifies the original catalog and SSH peer. A
/// separate authenticated, read-only reopen proves that route owns this
/// account and worktree even when it negotiated a different host key.
async fn bind_legacy_cliora(
    base: &Path,
    session: &mut Session,
    access: &V2Access<'_>,
    progress: &Channel<Progress>,
) {
    if !may_have_legacy_journal(base) {
        return;
    }
    let existing_helper = session.legacy_cliora.first().map(|binding| binding.helper.clone());
    let helper = match existing_helper {
        Some(path) => path,
        None => match connector().await {
            Ok(path) => path,
            Err(_) => return,
        },
    };
    let Ok(targets) = list(&helper).await else {
        return;
    };
    for target in targets.into_iter().filter(|target| {
        target.target_id != session.target.target_id
            && target.unavailable_reason.is_none()
            && same_catalog_endpoint(&session.target, target)
    }) {
        let request = OpenRequest {
            request_id: Uuid::new_v4().to_string(),
            target_id: target.target_id.clone(),
            target_revision: target.target_revision.clone(),
            path: session.root.clone(),
            baseline: None,
            allow_install: false,
            install_confirmation: None,
            review_id: None,
            provision: None,
            replace_pending_provision: None,
            check_pending_provision: None,
            project_host_id: None,
            project_batch: false,
        };
        let Ok(plan) = plan_cliora(helper.clone(), target, None, access).await else {
            continue;
        };
        if !session.legacy_journal(base, &plan.target.target_id, &plan.peer_identity).exists()
            && !session.legacy_worktree_journal(base, &plan.host_identity).exists()
        {
            continue;
        }
        let Ok(Opened::Worktree(mut alternate, _)) =
            connect_planned(plan, &request, None, None, progress, access).await
        else {
            continue;
        };
        if alternate.journal_identity == session.journal_identity
            && alternate.worktree_identity == session.worktree_identity
            && alternate.root == session.root
        {
            session.legacy_cliora.append(&mut alternate.legacy_cliora);
        }
        alternate.agent.close().await;
    }
}

fn save_pending(path: &Path, pending: &Pending) -> Result<()> {
    let bytes = serde_json::to_vec(pending)
        .map_err(|_| AppError::new("remote_journal", "无法编码操作记录。"))?;
    crate::atomic::atomic_write(path, &bytes)
        .map_err(|_| AppError::new("remote_journal", "无法持久保存操作记录。"))
}

fn read_push_continuations(path: &Path) -> Result<Vec<PushContinuation>> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Saved {
        Multiple(Vec<PushContinuation>),
        Previous(PushContinuation),
    }
    match std::fs::read(path) {
        Ok(data) => match serde_json::from_slice(&data).map_err(|_| remote_error("remote_journal"))? {
            Saved::Multiple(intents) => Ok(intents),
            Saved::Previous(intent) => Ok(vec![intent]),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(remote_error("remote_journal")),
    }
}

fn update_push_continuations(
    base: &Path,
    session: &Session,
    pending: &Pending,
    result: &Value,
    push: Option<PushContinuation>,
) -> Result<Vec<PushContinuation>> {
    let path = session.push_continuation_path(base);
    let mut intents = read_push_continuations(&path)?;
    let pushed = pending.op == "resumePush" && result["state"] == "partial" && result["phase"] == "pushed";
    if result["state"] != "completed" && !pushed {
        return Ok(intents);
    }
    let changed = if let Some(push) = push {
        intents.retain(|intent| intent.commit_operation_id != push.commit_operation_id);
        intents.push(push);
        true
    } else if let Some(commit_id) = pending.push_commit_id.as_deref() {
        let before = intents.len();
        intents.retain(|intent| intent.commit_operation_id.as_deref() != Some(commit_id));
        intents.len() != before
    } else {
        false
    };
    if changed {
        let bytes = serde_json::to_vec(&intents).map_err(|_| remote_error("remote_journal"))?;
        crate::atomic::atomic_write(&path, &bytes).map_err(|_| remote_error("remote_journal"))?;
    }
    Ok(intents)
}

fn native_targets(store: &AppStore) -> Vec<Target> {
    if !store.remote_ssh_enabled() {
        return Vec::new();
    }
    store.remote_ssh_targets().iter().map(Target::native).collect()
}

#[tauri::command]
pub async fn remote_worktree_targets(backend: State<'_, Arc<crate::git::ops::Backend>>) -> Result<Vec<Target>> {
    let mut native = native_targets(&backend.store);
    let cli_targets = match connector().await {
        Ok(helper) => list(&helper).await,
        Err(error) => Err(error),
    };
    match cli_targets {
        Ok(targets) => native.extend(targets),
        Err(error) if native.is_empty() && !backend.store.remote_ssh_enabled() => return Err(error),
        Err(_) => {}
    }
    Ok(native)
}

#[tauri::command]
pub async fn remote_worktree_open(
    state: Managed<'_>,
    // 本机 v2 组件要经自有主机簿与自有 SSH 规则拉起，因此这条命令拿得到这两份状态；
    // 前端契约不变（State 参数由 Tauri 注入，不进入 invoke 参数）。
    backend: State<'_, Arc<crate::git::ops::Backend>>,
    ssh: State<'_, Arc<RemoteSsh>>,
    request: OpenRequest,
    on_progress: Channel<Progress>,
) -> Result<Value> {
    if !uuid(&request.request_id) || !valid_path(&request.path, true) {
        return Err(AppError::new("invalid_path", "请选择有效的远端绝对目录。"));
    }
    if request.provision.is_some() && (request.review_id.is_some() || request.baseline.is_some()) {
        return Err(AppError::new("invalid_request", "创建或克隆与打开 Cliora 审查是独立操作。"));
    }
    if request.replace_pending_provision.as_deref().is_some_and(|id| request.provision.is_none() || !uuid(id)) {
        return Err(AppError::new("invalid_request", "请选择要重新发起的创建或克隆操作。"));
    }
    if request.check_pending_provision.as_deref().is_some_and(|id| {
        !uuid(id) || request.replace_pending_provision.is_some()
            || !matches!(request.provision, Some(crate::remote_provision::RepositoryProvision::Clone { .. }))
    }) {
        return Err(AppError::new("invalid_request", "请选择要核对的原克隆任务。"));
    }
    let source = request
        .review_id
        .as_deref()
        .map(|id| state.reviews.lock().unwrap().source(id))
        .transpose()?;
    if let Some(source) = &source {
        source.check_request(&request)?;
    }
    // 项目总览的短期连接不改变最近仓库，也不代替用户确认安装。
    let project_batch = request.project_batch;
    if project_batch && (request.project_host_id.is_none() || request.review_id.is_some()
        || request.allow_install || request.provision.is_some()) {
        return Err(AppError::new("invalid_request", "项目连接需要已关联的 SSH 主机与可用组件。"));
    }
    let review_id = request.review_id.clone();
    let key = request.request_id.clone();
    let confirm = state.take_install(request.allow_install, request.install_confirmation.as_deref());
    let join = {
        let mut openings = state.openings.lock().unwrap();
        if openings.contains_key(&key) || openings.len() >= 4 {
            return Err(AppError::new("remote_busy", "其他远端连接仍在进行。"));
        }
        // 状态句柄不能跨线程：先把 Arc 复制进任务，再在任务里借出。
        let backend = Arc::clone(backend.inner());
        let ssh = Arc::clone(ssh.inner());
        let journal_base = state.data.clone();
        let join = tokio::spawn(async move {
            let access = V2Access::new(&backend.store, &ssh);
            let mut opened = connect(
                None,
                &request,
                confirm,
                source.as_ref(),
                &on_progress,
                &access,
            )
            .await?;
            if let Opened::Worktree(session, _) = &mut opened {
                bind_legacy_cliora(&journal_base, session, &access, &on_progress).await;
            }
            Ok::<_, AppError>(opened)
        });
        openings.insert(key.clone(), join.abort_handle());
        join
    };
    let response = join.await;
    let mut openings = state.openings.lock().unwrap();
    if openings.remove(&key).is_none() {
        return Err(AppError::new("remote_cancelled", "远端打开操作已取消。"));
    }
    let response =
        response.map_err(|_| AppError::new("remote_cancelled", "远端打开操作已取消。"))??;
    // A cancelled/rejected review cannot leave an orphan session or a usable
    // install offer if its asynchronous connection completes afterwards.
    if let Some(id) = review_id {
        state.reviews.lock().unwrap().source(&id)?;
    }
    let (session, snapshot) = match response {
        Opened::Worktree(session, snapshot) => (session, snapshot),
        Opened::ProvisionPending { operation_id, message } => {
            return Ok(json!({"kind":"provision_pending", "operationId":operation_id, "message":message}));
        }
        Opened::NeedsInstall(offer) => return Ok(state.offer_install(*offer)),
    };
    let (pending, push_continuations) = {
        let _guard = state.mutations.lock().unwrap();
        (
            find_pending(&state.data, &session)?.map(|file| file.record),
            read_push_continuations(&session.push_continuation_path(&state.data))?,
        )
    };
    let protocol = session.protocol();
    let host_name = session.target.name.clone();
    let preferences = backend.store.remote_checkout(&session.checkout_preferences_key()?);
    let workspace_host_id = session.project_host_id();
    let name = session.root.rsplit('/').next()
        .filter(|_| !session.root.as_bytes().get(1).is_some_and(|byte| *byte == b':'))
        .or_else(|| session.root.rsplit(['/', '\\']).next())
        .filter(|name| !name.is_empty()).unwrap_or(&session.root).to_owned();
    let recent_warning = if project_batch { None } else { backend.store.touch_remote_recent(crate::state::RemoteRecentRepo {
        target_id: session.target.target_id.clone(),
        project_host_id: Some(workspace_host_id.clone()),
        host: session.target.name.clone(),
        path: session.root.clone(),
        name,
        opened_at_ms: crate::state::now_ms(),
    }, crate::state::RemoteProjectHost {
        workspace_host_id: workspace_host_id.clone(),
        target_id: session.target.target_id.clone(),
        host: session.target.name.clone(),
    }).err().map(|error| error.message) };
    let agent_version = session.agent_version.clone();
    let capabilities = session.capabilities.clone();
    let features = session.features.clone();
    let review_outcome = session.review_id.as_deref()
        .and_then(|id| state.reviews.lock().unwrap().latest(id))
        .map(review::Outcome::name);
    let session_id = Uuid::new_v4().to_string();
    state
        .sessions
        .lock()
        .unwrap()
        .insert(session_id.clone(), Arc::from(session));
    Ok(json!({
        "kind":"open",
        "hostName":host_name,
        "sessionId":session_id,
        "snapshot":snapshot,
        "preferences":preferences,
        "preferencesWarning":recent_warning,
        "projectHostId":workspace_host_id,
        "pendingWrite":pending,
        "pushContinuations":push_continuations,
        "protocol":protocol,
        "events":protocol == 2,
        "agentVersion":agent_version,
        "capabilities":capabilities,
        "features":features,
        "reviewOutcome":review_outcome,
    }))
}

#[tauri::command]
pub fn remote_worktree_cancel_open(state: Managed<'_>, request_id: String) {
    if let Some(task) = CloneTask::get(&format!("remote:{request_id}")) {
        // 在连接阶段点击取消、但已切换到克隆执行阶段时不能丢弃原回执。
        task.request_cancel();
        return;
    }
    if let Some(abort) = state.openings.lock().unwrap().remove(&request_id) {
        abort.abort();
    }
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) fn clone_task_progress(task_id: String) -> Option<CloneProgress> {
    CloneTask::get(&task_id).map(|task| task.snapshot())
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) fn cancel_clone_task(task_id: String) -> bool {
    CloneTask::get(&task_id).is_some_and(|task| task.request_cancel())
}

/// 一台主机上的目录浏览会话：持有传输与私有会话目录，关闭选择器即关闭。
/// 选择器没能关闭它（例如界面重载）时，由空闲超时或传输断开回收，不会一直占着名额。
struct Browse {
    agent: AgentTransport,
    _session_dir: Option<tempfile::TempDir>,
    last_used: Mutex<Instant>,
}

impl Browse {
    fn touch(&self) {
        *self.last_used.lock().unwrap() = Instant::now();
    }

    fn idle_deadline(&self) -> Instant {
        *self.last_used.lock().unwrap() + BROWSE_IDLE_TIMEOUT
    }

    /// 传输已断开，或超过空闲时限没有列举：应当回收。
    fn expired(&self, now: Instant) -> bool {
        !self.agent.is_connected() || now >= self.idle_deadline()
    }
}

/// 同时存在的浏览会话上限：选择器一次只用一个，留一点余量给尚未关闭的旧会话。
const MAX_BROWSE_SESSIONS: usize = 4;
/// 浏览会话的空闲时限：这么久没有列举就关闭传输并移除。
const BROWSE_IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseOpenRequest {
    request_id: String,
    target_id: String,
    target_revision: String,
    #[serde(default)]
    allow_install: bool,
    install_confirmation: Option<String>,
}

impl BrowseOpenRequest {
    /// 浏览复用打开仓库的建连与安装确认；路径留空，确认因此不会被仓库打开冒用，反之亦然。
    fn as_open(&self) -> OpenRequest {
        OpenRequest {
            request_id: self.request_id.clone(),
            target_id: self.target_id.clone(),
            target_revision: self.target_revision.clone(),
            path: String::new(),
            baseline: None,
            allow_install: self.allow_install,
            install_confirmation: self.install_confirmation.clone(),
            review_id: None,
            provision: None,
            replace_pending_provision: None,
            check_pending_provision: None,
            project_host_id: None,
            project_batch: false,
        }
    }
}

fn browse_closed() -> AppError {
    AppError::new("remote_browse_closed", "远端目录浏览已结束，请重新打开浏览。")
}

fn browse_busy() -> AppError {
    AppError::new("remote_busy", "已有多个远端目录浏览未关闭，请先关闭后再试。")
}

/// 浏览建连：与打开仓库同一份计划、安装确认与握手核对，但不发 `open`。
async fn browse_establish(
    explicit_helper: Option<&Path>,
    request: &BrowseOpenRequest,
    confirm: Option<InstallTarget>,
    access: &V2Access<'_>,
) -> Result<Establish> {
    let open = request.as_open();
    let progress = Channel::new(|_| Ok(()));
    let plan = plan_v2(explicit_helper, access, &open, None, &progress).await?;
    establish(&plan, &open, confirm, &progress, access).await
}

impl RemoteWorktrees {
    /// 记下一份待确认的安装：界面只带回 `confirmationId`，确认时原样取出核对。
    fn offer_install(&self, offer: InstallTarget) -> Value {
        let mut installs = self.installs.lock().unwrap();
        // The UI carries only one offer. Keep a small bounded set for resumed requests.
        if installs.len() >= 16 {
            installs.clear();
        }
        let id = Uuid::new_v4().to_string();
        let (version, size) = (offer.version.clone(), offer.size);
        installs.insert(id.clone(), offer);
        json!({"kind":"install_required", "version":version, "size":size, "confirmationId":id})
    }

    fn take_install(&self, allow: bool, confirmation: Option<&str>) -> Option<InstallTarget> {
        if !allow {
            return None;
        }
        confirmation.and_then(|id| self.installs.lock().unwrap().remove(id))
    }

    /// 回收传输已断开或空闲超时的浏览会话：移出登记并关闭传输。返回回收的个数。
    async fn reap_browses(&self, now: Instant) -> usize {
        let expired: Vec<Arc<Browse>> = {
            let mut browses = self.browses.lock().unwrap();
            let ids: Vec<String> =
                browses.iter().filter(|(_, browse)| browse.expired(now)).map(|(id, _)| id.clone()).collect();
            ids.iter().filter_map(|id| browses.remove(id)).collect()
        };
        for browse in &expired {
            browse.agent.close().await;
        }
        expired.len()
    }

    /// 把建好的传输登记为浏览会话；组件不支持列目录时如实拒绝并关闭传输。
    async fn adopt_browse(self: &Arc<Self>, established: Established) -> Result<Value> {
        let Established { agent, session_dir, hello, .. } = established;
        let supported = hello["capabilities"].as_array()
            .is_some_and(|capabilities| capabilities.iter().any(|value| value.as_str() == Some("listDirectory")));
        if !supported {
            agent.close().await;
            return Err(AppError::new(
                "remote_unsupported",
                "这台主机上的远端组件不支持浏览目录，请直接输入远端路径。",
            ));
        }
        self.reap_browses(Instant::now()).await;
        let browse_id = Uuid::new_v4().to_string();
        let browse = Arc::new(Browse { agent, _session_dir: session_dir, last_used: Mutex::new(Instant::now()) });
        let accepted = {
            let mut browses = self.browses.lock().unwrap();
            if browses.len() >= MAX_BROWSE_SESSIONS {
                false
            } else {
                browses.insert(browse_id.clone(), Arc::clone(&browse));
                true
            }
        };
        if !accepted {
            browse.agent.close().await;
            return Err(browse_busy());
        }
        self.spawn_browse_reaper(browse_id.clone(), &browse);
        Ok(json!({"kind":"browse", "browseId":browse_id}))
    }

    async fn browse_list(&self, browse_id: &str, path: Option<String>, show_hidden: bool) -> Result<Value> {
        let path = path.filter(|path| !path.is_empty());
        if path.as_deref().is_some_and(|path| !valid_path(path, true)) {
            return Err(AppError::new("invalid_path", "请选择有效的远端绝对目录。"));
        }
        let browse = {
            let browses = self.browses.lock().unwrap();
            let browse = browses.get(browse_id).filter(|browse| !browse.expired(Instant::now())).ok_or_else(browse_closed)?;
            browse.touch();
            Arc::clone(browse)
        };
        let mut fields = json!({"showHidden": show_hidden});
        if let Some(path) = &path {
            fields["path"] = json!(path);
        }
        let listed = tokio::time::timeout(Duration::from_secs(60), browse.agent.rpc("listDirectory", fields))
            .await
            .map_err(|_| AppError::new("remote_timeout", "等待远端目录列表超时。"));
        browse.touch();
        let listed = match listed {
            Ok(Ok(listed)) => listed,
            Ok(Err(error)) => {
                // 传输在列举中断开：会话已不可用，立即移除，之后的列举明确报“浏览已结束”。
                if !browse.agent.is_connected() {
                    self.browse_close(browse_id).await;
                }
                return Err(error);
            }
            Err(timeout) => {
                // 远端一直不回答：不再复用这条传输。
                self.browse_close(browse_id).await;
                return Err(timeout);
            }
        };
        check_listing(&listed, path.as_deref())?;
        Ok(listed)
    }

    async fn browse_close(&self, browse_id: &str) {
        let browse = self.browses.lock().unwrap().remove(browse_id);
        if let Some(browse) = browse {
            browse.agent.close().await;
        }
    }

    /// 超时或断开后移出登记，使传输和私有会话目录都能释放。
    fn spawn_browse_reaper(self: &Arc<Self>, browse_id: String, browse: &Browse) {
        let state = Arc::downgrade(self);
        let stopped = browse.agent.wait_stopped();
        let mut deadline = browse.idle_deadline();
        tokio::spawn(async move {
            tokio::pin!(stopped);
            loop {
                let disconnected = tokio::select! {
                    _ = &mut stopped => true,
                    _ = tokio::time::sleep_until(deadline) => false,
                };
                let Some(state) = state.upgrade() else { return };
                let expired = {
                    let mut browses = state.browses.lock().unwrap();
                    let Some(browse) = browses.get(&browse_id) else { return };
                    deadline = browse.idle_deadline();
                    if !disconnected && Instant::now() < deadline {
                        continue;
                    }
                    browses.remove(&browse_id)
                };
                if let Some(browse) = expired {
                    browse.agent.close().await;
                }
                return;
            }
        });
    }
}

/// 为目录浏览建立 SSH 传输并握手，不打开任何仓库。需要首次安装组件时返回
/// `install_required`，确认后带 `confirmationId` 再调用一次（与打开仓库同一套确认）。
/// 进行中的建连可以用 `remote_worktree_cancel_open(requestId)` 取消。
#[tauri::command]
pub async fn remote_ssh_browse_open(
    state: Managed<'_>,
    backend: State<'_, Arc<crate::git::ops::Backend>>,
    ssh: State<'_, Arc<RemoteSsh>>,
    request: BrowseOpenRequest,
) -> Result<Value> {
    if !uuid(&request.request_id) {
        return Err(AppError::new("invalid_request", "浏览请求标识无效。"));
    }
    let confirm = state.take_install(request.allow_install, request.install_confirmation.as_deref());
    let key = request.request_id.clone();
    let join = {
        let mut openings = state.openings.lock().unwrap();
        if openings.contains_key(&key) || openings.len() >= 4 {
            return Err(AppError::new("remote_busy", "其他远端连接仍在进行。"));
        }
        let full = {
            let now = Instant::now();
            let browses = state.browses.lock().unwrap();
            browses.values().filter(|browse| !browse.expired(now)).count() >= MAX_BROWSE_SESSIONS
        };
        if full {
            return Err(browse_busy());
        }
        let backend = Arc::clone(backend.inner());
        let ssh = Arc::clone(ssh.inner());
        let join = tokio::spawn(async move {
            let access = V2Access::new(&backend.store, &ssh);
            browse_establish(None, &request, confirm, &access).await
        });
        openings.insert(key.clone(), join.abort_handle());
        join
    };
    let response = join.await;
    let cancelled = state.openings.lock().unwrap().remove(&key).is_none();
    if cancelled {
        if let Ok(Ok(Establish::Ready(established))) = response {
            established.agent.close().await;
        }
        return Err(AppError::new("remote_cancelled", "远端目录浏览已取消。"));
    }
    match response.map_err(|_| AppError::new("remote_cancelled", "远端目录浏览已取消。"))?? {
        Establish::Ready(established) => state.adopt_browse(*established).await,
        Establish::NeedsInstall(offer) => Ok(state.offer_install(*offer)),
    }
}

/// 列出浏览会话里的一个远端目录；`path` 缺省时列远端用户的主目录。只读。
#[tauri::command]
pub async fn remote_ssh_browse_list(
    state: Managed<'_>,
    browse_id: String,
    path: Option<String>,
    show_hidden: Option<bool>,
) -> Result<Value> {
    state.browse_list(&browse_id, path, show_hidden.unwrap_or(false)).await
}

/// 核对 agent 返回的目录列表形状：路径必须是绝对路径，条目名不能带分隔符。
fn check_listing(listed: &Value, requested: Option<&str>) -> Result<()> {
    let path = listed["path"].as_str().filter(|path| valid_path(path, true)).ok_or_else(protocol_mismatch)?;
    if requested.is_some_and(|requested| requested.trim_end_matches('/') != path.trim_end_matches('/')) {
        return Err(protocol_mismatch());
    }
    if !listed["parent"].is_null() && !listed["parent"].as_str().is_some_and(|parent| valid_path(parent, true)) {
        return Err(protocol_mismatch());
    }
    let entries = listed["entries"].as_array().ok_or_else(protocol_mismatch)?;
    let valid = entries.iter().all(|entry| {
        entry["name"].as_str().is_some_and(|name| {
            !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\']) && !name.chars().any(char::is_control)
        }) && entry["isDir"].is_boolean() && entry["isRepository"].is_boolean() && entry["readable"].is_boolean()
    });
    if !valid || !listed["truncated"].is_boolean() {
        return Err(protocol_mismatch());
    }
    Ok(())
}

/// 关闭浏览会话并结束其传输；已关闭的会话再关一次也是成功。
#[tauri::command]
pub async fn remote_ssh_browse_close(state: Managed<'_>, browse_id: String) -> Result<()> {
    state.browse_close(&browse_id).await;
    Ok(())
}

fn reconnect_request(session: &Session) -> OpenRequest {
    OpenRequest {
        request_id: Uuid::new_v4().to_string(),
        target_id: session.target.target_id.clone(),
        target_revision: session.target.target_revision.clone(),
        path: session.root.clone(),
        baseline: session.baseline.clone(),
        allow_install: false,
        install_confirmation: None,
        review_id: session.review_id.clone(),
        provision: None,
        replace_pending_provision: None,
        check_pending_provision: None,
        project_host_id: Some(session.project_host_id()),
        project_batch: false,
    }
}

fn peer_changed() -> AppError {
    AppError::new("target_changed", "SSH 对端的身份已变化，不会自动重连。请核对主机后重新打开仓库。")
}

/// 对同一目标、同一路径新建传输并重新 hello/open，核对对端、账号与工作树身份都未变。
/// 只读建连：不安装组件（需要确认时返回不可重试码），也不重发任何写入。
async fn reconnect_session(
    old: &Session,
    explicit_helper: Option<&Path>,
    source: Option<&review::Source>,
    progress: &Channel<Progress>,
    access: &V2Access<'_>,
) -> Result<(Box<Session>, Value)> {
    if old.target.target_id.starts_with(NATIVE_TARGET_PREFIX) && !access.store.remote_ssh_enabled() {
        return Err(AppError::new(
            "remote_ssh_disabled",
            "远程 SSH 已在设置中关闭，不会自动重连。开启总开关后重新打开仓库。",
        ));
    }
    let request = reconnect_request(old);
    publish(progress, "connecting", None, None);
    let plan = plan_v2(explicit_helper, access, &request, source, progress).await?;
    if plan.peer_identity != old.peer_identity || plan.host_identity != old.host_identity {
        return Err(peer_changed());
    }
    publish(progress, "verifying", None, None);
    let (mut session, view) = match connect_planned(plan, &request, None, source, progress, access).await? {
        Opened::Worktree(session, view) => (session, view),
        Opened::NeedsInstall(_) => {
            return Err(AppError::new(
                "agent_install_required",
                "远端组件需要重新安装，不会自动重连。请重新打开仓库并确认安装。",
            ));
        }
        Opened::ProvisionPending { .. } => return Err(protocol_mismatch()),
    };
    if session.journal_identity != old.journal_identity
        || session.worktree_identity != old.worktree_identity
        || session.root != old.root
        || session.protocol() != old.protocol()
    {
        session.agent.close().await;
        return Err(AppError::new(
            "target_changed",
            "远端仓库的身份已变化，不会自动重连。请重新打开仓库。",
        ));
    }
    // 旧会话已经核实过的 Cliora 旧记录绑定原样保留，重连后仍能核对老回执。
    for binding in &old.legacy_cliora {
        if !session.legacy_cliora.iter().any(|known| known.target.target_id == binding.target.target_id) {
            session.legacy_cliora.push(binding.clone());
        }
    }
    Ok((session, view))
}

/// 断线后原地重建同一会话的传输：会话 ID 不变，旧传输关闭，旧终端记录作废。
/// 返回与打开相同形状的摘要，并带回持久的 `pendingWrite`，由前端先核对再恢复写入。
#[tauri::command]
pub async fn remote_worktree_reconnect(
    state: Managed<'_>,
    backend: State<'_, Arc<crate::git::ops::Backend>>,
    ssh: State<'_, Arc<RemoteSsh>>,
    session_id: String,
    on_progress: Channel<Progress>,
) -> Result<Value> {
    let closed = || AppError::new("remote_session_closed", "这个远端会话已关闭，请重新打开仓库。");
    let old = state.sessions.lock().unwrap().get(&session_id).cloned().ok_or_else(closed)?;
    let source = old
        .review_id
        .as_deref()
        .map(|id| state.reviews.lock().unwrap().source(id))
        .transpose()
        .map_err(|_| AppError::new("remote_session_closed", "审查来源已结束，请从 Cliora 重新打开。"))?;
    let key = format!("reconnect:{session_id}");
    let join = {
        let mut openings = state.openings.lock().unwrap();
        if openings.contains_key(&key) {
            return Err(AppError::new("remote_busy", "这个远端仓库正在重连。"));
        }
        let backend = Arc::clone(backend.inner());
        let ssh = Arc::clone(ssh.inner());
        let previous = Arc::clone(&old);
        let progress = on_progress.clone();
        let join = tokio::spawn(async move {
            let access = V2Access::new(&backend.store, &ssh);
            reconnect_session(&previous, None, source.as_ref(), &progress, &access).await
        });
        openings.insert(key.clone(), join.abort_handle());
        join
    };
    let response = join.await;
    if state.openings.lock().unwrap().remove(&key).is_none() {
        return Err(AppError::new("remote_cancelled", "远端重连已取消。"));
    }
    let (session, snapshot) =
        response.map_err(|_| AppError::new("remote_cancelled", "远端重连已取消。"))??;
    let session: Arc<Session> = Arc::from(session);
    let replaced = {
        let mut sessions = state.sessions.lock().unwrap();
        match sessions.get(&session_id) {
            Some(current) if Arc::ptr_eq(current, &old) => {
                sessions.insert(session_id.clone(), Arc::clone(&session));
                true
            }
            _ => false,
        }
    };
    if !replaced {
        session.agent.close().await;
        return Err(closed());
    }
    // 终端 PTY 属于旧 agent 进程：旧记录作废，前端可以在新传输上新建。
    state.terminals.lock().unwrap().retain(|(connection, _), _| connection != &session_id);
    old.agent.close().await;
    let (pending, push_continuations) = {
        let _guard = state.mutations.lock().unwrap();
        (
            find_pending(&state.data, &session)?.map(|file| file.record),
            read_push_continuations(&session.push_continuation_path(&state.data))?,
        )
    };
    publish(&on_progress, "reading", None, None);
    let protocol = session.protocol();
    Ok(json!({
        "kind":"open",
        "reconnected":true,
        "hostName":session.target.name,
        "sessionId":session_id,
        "snapshot":snapshot,
        "projectHostId":session.project_host_id(),
        "pendingWrite":pending,
        "pushContinuations":push_continuations,
        "protocol":protocol,
        "events":protocol == 2,
        "agentVersion":session.agent_version,
        "capabilities":session.capabilities,
        "features":session.features,
    }))
}

/// 取消尚在进行的重连：只终止重连任务，旧会话保持断线只读。
#[tauri::command]
pub fn remote_worktree_cancel_reconnect(state: Managed<'_>, session_id: String) {
    if let Some(abort) = state.openings.lock().unwrap().remove(&format!("reconnect:{session_id}")) {
        abort.abort();
    }
}

#[tauri::command]
pub async fn remote_worktree_close(state: Managed<'_>, session_id: String) -> Result<()> {
    let session = state.sessions.lock().unwrap().remove(&session_id);
    state.terminals.lock().unwrap().retain(|(connection, _), _| connection != &session_id);
    if let Some(session) = session {
        session.agent.close().await;
    }
    Ok(())
}

#[tauri::command]
pub async fn remote_worktree_status(state: Managed<'_>, session_id: String) -> Result<Value> {
    state.session(&session_id)?.status().await
}

#[tauri::command]
pub async fn remote_worktree_events(state: Managed<'_>, session_id: String) -> Result<Value> {
    let session = state.session(&session_id)?;
    let (mut events, overflow, disconnected) = session.agent.next_events().await;
    let replaced = state.sessions.lock().unwrap().get(&session_id).is_some_and(|current| !Arc::ptr_eq(current, &session));
    if replaced {
        // 等待期间会话已重连到新传输：旧传输的断开不属于当前会话，交给新一轮读取。
        return Ok(json!({"events": [], "overflow": false, "disconnected": false, "replaced": true}));
    }
    events.retain(|event| event["repo"].as_str() == Some(session.repo.as_str()));
    if disconnected {
        state.terminals.lock().unwrap().retain(|(connection, _), _| connection != &session_id);
    } else {
        for event in &events {
            if event["event"].as_str() == Some("terminalExit") {
                if let (Some(id), Some(seq)) = (event["sessionId"].as_str(), event["seq"].as_u64()) {
                    state.record_terminal(&session_id, id, seq, false);
                }
            }
        }
    }
    Ok(json!({"events": events, "overflow": overflow, "disconnected": disconnected}))
}

#[tauri::command]
pub async fn remote_worktree_cancel_reads(state: Managed<'_>, session_id: String, request_id: Option<u64>) -> Result<()> {
    state.session(&session_id)?.agent.cancel_reads(request_id).await;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffRequest {
    session_id: String,
    generation: String,
    path: String,
    view: String,
    cursor: Option<String>,
    original: Option<String>,
    original_known: Option<bool>,
    head: Option<String>,
    context: Option<u32>,
    as_text: Option<bool>,
    diff_algorithm: Option<crate::model::DiffAlgorithm>,
}

/// 差异载荷里的块级可暂存标记：只由远端声明的能力和视图决定，界面不自行推断。
///
/// `task` 是只读视图（审查基线），即使远端支持按块写入也不能暂存。
fn annotate_diff(session: &Session, view: &str, mut result: Value) -> Value {
    let stageable = session.hunk_stageable && view != "task";
    let reason = if stageable {
        None
    } else if view == "task" {
        Some("任务差异是只读视图，不能暂存。")
    } else {
        Some("当前远端组件只支持整文件暂存，请更新远端组件后重试。")
    };
    if let Value::Object(map) = &mut result {
        map.insert("hunksStageable".into(), json!(stageable));
        map.insert("hunksStageableReason".into(), json!(reason));
    }
    result
}

async fn diff_call(state: &RemoteWorktrees, request: DiffRequest) -> Result<Value> {
    let session = state.session(&request.session_id)?;
    if !valid_path(&request.path, false)
        || !matches!(request.view.as_str(), "staged" | "unstaged" | "task")
    {
        return Err(AppError::new(
            "invalid_selection",
            "请选择远端工作树内的改动文件。",
        ));
    }
    if session.protocol() == 2 {
        return diff_v2(&session, &request).await;
    }
    let mut fields = json!({
        "repo": session.repo, "generation": request.generation, "path": request.path, "view": request.view,
    });
    if request.view == "task" {
        let baseline = session
            .baseline
            .as_deref()
            .ok_or_else(|| AppError::new("invalid_baseline", "这次审查没有可用的任务起点。"))?;
        fields["baseline"] = json!(baseline);
    }
    if let Some(cursor) = request.cursor {
        fields["cursor"] = json!(cursor);
    }
    let result = session.agent.rpc("diff", fields).await?;
    Ok(annotate_diff(&session, &request.view, result))
}

/// v2 的差异：远端给的是结构化 `DiffResponse`，这里渲染回前端已经在解析的 unified 文本，
/// 普通差异与任务净差异共用同一套分页。
async fn diff_v2(session: &Session, request: &DiffRequest) -> Result<Value> {
    let cursor = request.cursor.as_deref();
    let offset = cursor.map(v2_cursor_offset).transpose()?.unwrap_or(0);
    let mut fields = json!({
        "repo": session.repo,
        "path": request.path,
        "view": request.view,
        "offset": offset,
        "limit": V2_DIFF_PAGE_LINES,
    });
    if request.view == "task" {
        let baseline = session.baseline.as_deref().ok_or_else(|| {
            AppError::new("invalid_baseline", "这次审查没有可用的任务起点。")
        })?;
        fields["baseline"] = json!(baseline);
        if let Some(head) = &request.head {
            fields["head"] = json!(head);
        }
        if let Some(original_known) = request.original_known {
            fields["originalKnown"] = json!(original_known);
        }
    }
    if let Some(original) = &request.original {
        fields["original"] = json!(original);
    }
    if let Some(context) = request.context {
        fields["context"] = json!(context);
    }
    if let Some(as_text) = request.as_text {
        fields["asText"] = json!(as_text);
    }
    let uses_diff_options = request
        .diff_algorithm
        .is_some_and(|alg| !alg.is_default())
        || request
            .context
            .is_some_and(|ctx| ctx != 3 && ctx < crate::git::changes::FULL_FILE_CONTEXT);
    if uses_diff_options && !session.has_feature("diff_options") {
        return Err(AppError::new(
            "remote_unsupported",
            "当前远端组件不支持自定义 Diff 算法或上下文行数，没有执行。请更新远端组件后重试。",
        ));
    }
    if let Some(alg) = request.diff_algorithm.filter(|alg| !alg.is_default()) {
        fields["diffAlgorithm"] = json!(alg);
    }
    // 对端游标绑定了仓库状态令牌与选择：原样回传让它重新校验，状态已变就明确报错，
    // 而不是拿一个偏移静默读出另一段内容。本地偏移游标没有可校验的令牌，只发偏移。
    if let Some(cursor) = cursor.filter(|cursor| !cursor.starts_with(V2_CURSOR_PREFIX)) {
        fields["cursor"] = json!(cursor);
    }
    let result = session.agent.rpc("diff", fields).await?;
    let diff = result.get("diff").cloned().unwrap_or_else(|| json!({}));
    let (text, next) = v2_diff_page(
        &diff,
        result.get("nextCursor").and_then(Value::as_str),
        offset,
    );
    let page = json!({
        "data": base64::engine::general_purpose::STANDARD.encode(text.as_bytes()),
        "nextCursor": next,
        "snapshot": diff["snapshot"],
        "truncated": diff["truncated"],
        "stageableHunks": diff["hunks"].as_array().into_iter().flatten()
            .filter(|hunk| hunk["stageable"].as_bool() == Some(true))
            .filter_map(|hunk| hunk["index"].as_u64()).collect::<Vec<_>>(),
    });
    let mut page = annotate_diff(session, &request.view, page);
    let full_file = request
        .context
        .is_some_and(|context| context >= crate::git::changes::FULL_FILE_CONTEXT);
    let legacy_custom_context =
        !session.has_feature("diff_options") && request.context.is_some_and(|context| context != 3);
    if request.view != "task" && (full_file || legacy_custom_context || request.as_text == Some(true)) {
        page["hunksStageable"] = json!(false);
        page["hunksStageableReason"] = json!(if full_file || request.as_text == Some(true) {
            "完整文件或按文本查看模式下不能按块或按行暂存。"
        } else {
            "切换到默认上下文和原始差异后可以按块或按行暂存。"
        });
    }
    Ok(page)
}

#[tauri::command]
pub async fn remote_worktree_diff(state: Managed<'_>, request: DiffRequest) -> Result<Value> {
    diff_call(&state, request).await
}

/* ------------------------------------------------------------------ *
 * 通用桥接：一条远端命令覆盖 agent v2 的其余 Git 能力
 *
 * 白名单与 agent v2 的 CAPABILITIES 同名，分成只读与写入两组：
 * - 只读 op 直通，不写待确认记录；
 * - 写入 op 复用 journal + finish_write，先记待确认，只有明确未生效才清记录，
 *   没有可核对的回执一律 unknown。
 * 未列入白名单的 op 返回 remote_unsupported；参数里出现程序、命令、shell、
 * 工作目录或环境变量一律 invalid_request —— 桥接不引入任何任意执行面。
 * ------------------------------------------------------------------ */

/// 只读 op：与 agent v2 的只读入口同名，直接转发 `fields`。
const BRIDGE_READ_OPS: &[&str] = &[
    "reviewToken",
    "taskReview",
    "taskReviewToken",
    "history",
    "fileHistory",
    "commitDetail",
    "commitDiff",
    "compare",
    "commitBranches",
    "compareFileDiff",
    "branchList",
    "branchState",
    "branchTracking",
    "batchSyncPreview",
    "tagState",
    "tagRemoteState",
    "tagRange",
    "remoteState",
    "forcePushPreview",
    "pullConfigHint",
    "remoteRemovePreview",
    "submoduleList",
    "stashState",
    "mergePreview",
    "mergeSession",
    "conflictView",
    "mergeAbortPreview",
    "revertPreview",
    "undoCommitPreview",
    "reflogList",
    "reflogRestorePreview",
    "interactiveRebasePlan",
    "amendCommitPreview",
    "discardPreview",
    "cancelRemote",
    "worktrees",
    "worktreeRemovalPreview",
    "worktreeBranchPlan",
    "fileBlame",
    "blameView",
    "diffContextLines",
    "stashDetail",
    "stashFileDiff",
    "directory",
    "fileContent",
    "filePreview",
    "projectCandidates",
    "document",
    "documentResource",
    "documentRemoteImage",
    "pathSearch",
    "contentSearch",
    "editSnapshot",
    // 核心 Git 短板补齐与体验增强（R1–R8、R12）只读 op
    "resetPreview",
    "commitTemplate",
    "lineHistory",
    "resolveRevision",
    "worktreePrunePreview",
    "exportPatch",
    "applyPatchPreview",
    "gitConfigList",
    "gitActivityLog",
    "clearGitActivityLog",
    // 高频体验打磨与核心短板补齐（R2–R4）只读 op
    "restoreCommitFilePreview",
    "commitWorktreeFileDiff",
    "bisectState",
    "cleanPreview",
    // 标签、配置、忽略规则与放弃备份补强（可选能力）只读 op
    "tagVerify",
    "changelogChunk",
    "compareFilesPage",
    "gitConfigListAll",
    "ignoreFileRead",
    "ignoredTrackedFiles",
    "discardBackupsList",
    // 单仓库高频体验增强（R4）：储藏轻量计数与单文件恢复预览
    "stashCount",
    "stashRestoreFilePreview",
];

/// 写入 op：每类写入自成一类回执，因此 op 名原样进入 journal，不作为「同类」合并。
const BRIDGE_WRITE_OPS: &[&str] = &[
    "stage",
    "unstage",
    "patch",
    "branchCreate",
    "branchSwitch",
    "branchRename",
    "branchDelete",
    "branchTrack",
    "branchUpdate",
    "branchPublish",
    "setUpstream",
    "associateUpstream",
    "fetchBranches",
    "deleteRemoteBranch",
    "tagCreate",
    "tagDelete",
    "tagPush",
    "remoteAdd",
    "remoteSetUrl",
    "remoteRename",
    "remoteRemove",
    "remoteSetPushUrl",
    "fetch",
    "submoduleUpdate",
    "pull",
    "batchSyncApply",
    "push",
    "resumePush",
    "pushToRemote",
    "forcePushWithLease",
    "publishBranch",
    "stashSave",
    "stashApply",
    "stashDelete",
    "mergeStart",
    "mergeComplete",
    "mergeAbort",
    "resolveConflict",
    "cherryPick",
    "revert",
    "undoCommit",
    "reflogRestore",
    "interactiveRebaseStart",
    "checkoutCommit",
    "amendCommit",
    "discard",
    "discardHunks",
    "discardLines",
    "stashPop",
    "worktreeCreate",
    "worktreeRemoveTarget",
    "worktreeRemoveWithBranches",
    "editSave",
    "ignorePath",
    "createEntry",
    "copyEntry",
    "moveEntry",
    "deleteEntries",
    // 核心 Git 短板补齐与体验增强（R1–R8）写入 op
    "resetBranch",
    "stashBranch",
    "deleteRemoteTag",
    "worktreePrune",
    "lockWorktree",
    "unlockWorktree",
    "applyPatch",
    "gitConfigSet",
    "gitConfigUnset",
    // 高频体验打磨与核心短板补齐（R1–R4）写入 op
    "branchSwitchWithStash",
    "restoreCommitFile",
    "bisectStart",
    "bisectMark",
    "bisectReset",
    "cleanUntracked",
    // 标签、配置、忽略规则与放弃备份补强（可选能力）写入 op
    "tagMove",
    "tagPushForce",
    "tagFetch",
    "ignoreFileWrite",
    "untrackPaths",
    "discardBackupRestore",
    // 单仓库高频体验增强（R4）：储藏单文件恢复
    "stashRestoreFile",
];

/// 可选能力：旧版远端组件没有它们也能打开仓库，调用时提示更新组件，不判为协议不匹配。
const BRIDGE_OPTIONAL_OPS: &[&str] = &[
    "batchSyncPreview",
    "batchSyncApply",
    "forcePushPreview",
    "forcePushWithLease",
    "pullConfigHint",
    "remoteRename",
    "remoteRemovePreview",
    "remoteRemove",
    "remoteSetPushUrl",
    "reflogList",
    "reflogRestorePreview",
    "reflogRestore",
    "interactiveRebasePlan",
    "interactiveRebaseStart",
    "submoduleList",
    "submoduleUpdate",
    // SSH 远端补齐：逐行追溯、按块/行放弃、展开上下文、临时保存预览与恢复并删除、新建工作区、删除工作区并删分支。
    "fileBlame",
    "blameView",
    "discardHunks",
    "discardLines",
    "diffContextLines",
    "stashDetail",
    "stashFileDiff",
    "stashPop",
    "worktreeCreate",
    "worktreeBranchPlan",
    "worktreeRemoveWithBranches",
    // 核心 Git 短板补齐与体验增强（R1–R8、R12）：旧组件没有也能打开仓库，调用时提示升级。
    "resetPreview",
    "resetBranch",
    "stashBranch",
    "commitTemplate",
    "lineHistory",
    "resolveRevision",
    "deleteRemoteTag",
    "worktreePrunePreview",
    "worktreePrune",
    "lockWorktree",
    "unlockWorktree",
    "exportPatch",
    "applyPatchPreview",
    "applyPatch",
    "gitConfigList",
    "gitConfigSet",
    "gitConfigUnset",
    "gitActivityLog",
    "clearGitActivityLog",
    // 高频体验打磨与核心短板补齐（R1–R4）：旧组件没有也能打开仓库，调用时按 remote_unsupported 提示升级。
    "branchSwitchWithStash",
    "restoreCommitFilePreview",
    "restoreCommitFile",
    "commitWorktreeFileDiff",
    "bisectState",
    "bisectStart",
    "bisectMark",
    "bisectReset",
    "cleanPreview",
    "cleanUntracked",
    // 标签视图的区间读取（可选能力）：旧组件没有时只影响变更区，提示更新远端组件。
    "tagRange",
    // 标签、配置、忽略规则与放弃备份补强：旧组件没有也能打开仓库，调用时按 remote_unsupported 提示升级。
    "tagMove",
    "tagPushForce",
    "tagFetch",
    "tagVerify",
    "changelogChunk",
    "compareFilesPage",
    "gitConfigListAll",
    "ignoreFileRead",
    "ignoreFileWrite",
    "ignoredTrackedFiles",
    "untrackPaths",
    "discardBackupsList",
    "discardBackupRestore",
    // 单仓库高频体验增强（R4）：旧组件没有也能打开仓库，调用时按 remote_unsupported 提示升级。
    "stashCount",
    "stashRestoreFilePreview",
    "stashRestoreFile",
];

/// 可选能力在旧组件上调用时，agent 回 `unsupported_op`：翻成「请更新远端组件」，并明确这次没有执行。
fn optional_unsupported(op: &str, response: Result<Value>) -> Result<Value> {
    match response {
        Err(error) if BRIDGE_OPTIONAL_OPS.contains(&op) && error.code == "unsupported_op" => Err(AppError::new(
            "remote_unsupported",
            "当前远端组件不支持这项操作，没有执行。请更新远端组件后重试。",
        )),
        other => other,
    }
}

/// R6：桌面端为远端仓库导出完整变更日志时的分块来源：逐块调用 agent 的只读 `changelogChunk`，
/// 由 `git::changelog::export_from_chunks` 在本机流式写出。旧组件没有这项能力时按
/// `remote_unsupported` 提示升级。
pub(crate) struct RemoteChangelogSource {
    session: Arc<Session>,
}

/// 按会话取分块来源；审查会话同样核对绑定，与桥接调用一致。
pub(crate) fn changelog_source(state: &RemoteWorktrees, session_id: &str) -> Result<RemoteChangelogSource> {
    let session = state.session(session_id)?;
    if let Some(id) = &session.review_id {
        state.reviews.lock().unwrap().check_bound(id, session_id, &session)?;
    }
    Ok(RemoteChangelogSource { session })
}

impl crate::git::changelog::ChunkSource for RemoteChangelogSource {
    fn fetch<'a>(
        &'a self,
        base: Option<&'a str>,
        head: &'a str,
        cursor: u64,
        limit: u32,
        include_merges: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<crate::model::ChangelogChunk>> + Send + 'a>> {
        Box::pin(async move {
            let fields = json!({
                "repo": self.session.repo,
                "base": base,
                "head": head,
                "cursor": cursor,
                "limit": limit,
                "includeMerges": include_merges,
            });
            let result = optional_unsupported("changelogChunk", self.session.agent.rpc("changelogChunk", fields).await)?;
            serde_json::from_value(result["changelogChunk"].clone())
                .map_err(|_| AppError::new("remote_protocol", "远端返回的变更日志分块格式无效。"))
        })
    }
}

const FILE_READ_OPS: &[&str] = &[
    "directory", "fileContent", "filePreview", "document", "documentResource",
    "documentRemoteImage", "pathSearch", "contentSearch", "editSnapshot", "projectCandidates",
    "history", "lineHistory",
    // 超大区间的分块 / 分页读取：可按 readId 取消。
    "changelogChunk", "compareFilesPage",
];
const TERMINAL_OPS: &[&str] = &[
    "terminalProfiles", "terminalList", "terminalCreate", "terminalAttach",
    "terminalInput", "terminalResize", "terminalRestart", "terminalClose",
];
/// 桥接参数里永远不允许出现的字段：普通 Git RPC 也照样拒绝这些名字。
const BRIDGE_FORBIDDEN_FIELDS: &[&str] = &[
    "program", "command", "shell", "cwd", "env", "args", "id", "v", "op", "generation", "operationId", "stateToken",
    "largeFileResponse",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BridgeKind {
    Read,
    Write,
    Terminal,
}

fn bridge_kind(op: &str) -> Result<BridgeKind> {
    if BRIDGE_READ_OPS.contains(&op) {
        Ok(BridgeKind::Read)
    } else if BRIDGE_WRITE_OPS.contains(&op) {
        Ok(BridgeKind::Write)
    } else if TERMINAL_OPS.contains(&op) {
        Ok(BridgeKind::Terminal)
    } else {
        Err(AppError::new(
            "remote_unsupported",
            "这项远端操作还没有接通，没有在本机回退执行。",
        ))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRequest {
    session_id: String,
    op: String,
    #[serde(default)]
    fields: Value,
    generation: Option<String>,
    read_id: Option<u64>,
}

/// 组装转发字段：仓库键由会话决定，调用方给的 `repo` 一律被覆盖；
/// 出现禁用字段则整条拒绝，不做「静默忽略」。只读时不带 `operationId`。
fn bridge_fields(session: &Session, request: &CallRequest) -> Result<Value> {
    let mut fields = match request.fields.clone() {
        Value::Object(fields) => fields,
        Value::Null => serde_json::Map::new(),
        _ => {
            return Err(AppError::new(
                "invalid_request",
                "远端操作参数必须是对象。",
            ))
        }
    };
    if BRIDGE_FORBIDDEN_FIELDS
        .iter()
        .any(|name| fields.contains_key(*name))
    {
        return Err(AppError::new(
            "invalid_request",
            "远端操作参数包含不允许的字段（程序、命令、shell、工作目录或环境变量）。",
        ));
    }
    fields.insert("repo".into(), json!(session.repo));
    if let Some(generation) = &request.generation {
        if session.protocol() == 2 {
            // v2 的 generation 只能是数字：解析不了就不发，绝不把字符串 generation 送到远端。
            if let Ok(value) = generation.parse::<u64>() {
                fields.insert("generation".into(), json!(value));
            }
        } else {
            fields.insert("generation".into(), json!(generation));
        }
    }
    Ok(Value::Object(fields))
}

async fn bridge_call(state: &RemoteWorktrees, request: CallRequest) -> Result<Value> {
    let session = state.session(&request.session_id)?;
    let kind = bridge_kind(&request.op)?;
    let fields = bridge_fields(&session, &request)?;
    check_sync_credential(&session, &fields)?;
    check_bridge_features(&session, &request.op, &fields)?;
    if let Some(id) = &session.review_id {
        state
            .reviews
            .lock()
            .unwrap()
            .check_bound(id, &request.session_id, &session)?;
    }
    if kind == BridgeKind::Terminal && matches!(request.op.as_str(), "terminalCreate" | "terminalInput" | "terminalRestart") {
        let _guard = state.mutations.lock().unwrap();
        if find_pending(&state.data, &session)?.is_some() {
            return Err(remote_error("operation_pending"));
        }
    }
    if kind != BridgeKind::Write {
        if let Some(id) = request.read_id {
            if !FILE_READ_OPS.contains(&request.op.as_str()) {
                return Err(AppError::new("invalid_request", "这个操作不能作为文件读取取消。"));
            }
            return optional_unsupported(&request.op, session.agent.rpc_read(&request.op, fields, id).await);
        }
        let id = fields["sessionId"].as_str().map(str::to_owned);
        let result = optional_unsupported(&request.op, session.agent.rpc(&request.op, fields).await)?;
        if kind == BridgeKind::Terminal {
            match request.op.as_str() {
                "terminalCreate" | "terminalAttach" | "terminalRestart" => {
                    state.record_terminal_snapshot(&request.session_id, &session, &result["terminal"]);
                }
                "terminalList" => {
                    if let Some(snapshots) = result["sessions"].as_array() {
                        for snapshot in snapshots {
                            state.record_terminal_snapshot(&request.session_id, &session, snapshot);
                        }
                    }
                }
                "terminalClose" => {
                    if let Some(id) = id.filter(|id| terminal_closed_reply(&session, id, &result)) {
                        state.record_terminal(&request.session_id, &id, u64::MAX, false);
                    }
                }
                _ => {}
            }
        }
        return Ok(result);
    }
    if request.read_id.is_some() {
        return Err(AppError::new("invalid_request", "写入不能作为文件读取取消。"));
    }
    let operation_id = Uuid::new_v4().to_string();
    let mut fields = fields;
    fields["operationId"] = json!(operation_id);
    // v2 写入要带最新的状态令牌；没有令牌就不发，免得远端把它当成过期请求。
    if !session.with_generation(&mut fields, request.generation.as_deref()) {
        return Err(AppError::new(
            "stale_state",
            "远端状态令牌缺失，请刷新后重试。",
        ));
    }
    let push_commit_id = if request.op == "resumePush" {
        fields["commitOperationId"].as_str().filter(|id| uuid(id)).map(str::to_owned)
    } else {
        None
    };
    let pending = Pending {
        review_id: session.review_id.clone(),
        operation_id,
        op: request.op,
        repo: session.repo.clone(),
        worktree_identity: session.worktree_identity.clone(),
        push_commit_id,
        draft_digest: None,
    };
    let journal = session.journal(&state.data);
    {
        let _guard = state.mutations.lock().unwrap();
        // 已有待确认记录时不再发第二条写入：结果未知的写入只能先核对。
        if let Some(existing) = find_pending(&state.data, &session)? {
            return Ok(pending_unknown(&existing.record));
        }
        if pending.op == "resumePush" && !read_push_continuations(&session.push_continuation_path(&state.data))?
            .iter()
            .any(|intent| intent.commit_operation_id.is_some() && intent.commit_operation_id == pending.push_commit_id)
        {
            return Err(AppError::new("push_intent_changed", "找不到这次提交的待推送记录。"));
        }
        save_pending(&journal, &pending)?;
    }
    let response = optional_unsupported(&pending.op, session.agent.rpc(&pending.op, fields).await);
    finish_write(state, &session, &journal, &pending, response, false, None).await
}

#[tauri::command]
pub async fn remote_worktree_call(
    state: Managed<'_>,
    backend: State<'_, Arc<crate::git::ops::Backend>>,
    mut request: CallRequest,
) -> Result<Value> {
    match request.op.as_str() {
        "desktopForgetRemoteRecent" => {
            let target = request.fields["targetId"].as_str().filter(|target| !target.is_empty())
                .ok_or_else(|| remote_error("remote_request"))?;
            let path = request.fields["path"].as_str().filter(|path| valid_path(path, true))
                .ok_or_else(|| remote_error("remote_request"))?;
            backend.store.forget_remote_recent(target, path)?;
            let snapshot = backend.store.snapshot();
            Ok(json!({"recent":snapshot.recent, "remoteRecent":snapshot.remote_recent}))
        }
        "desktopSaveRemoteDraft" => {
            let identity = state.session(&request.session_id)?.checkout_preferences_key()?;
            let message = request.fields["message"].as_str().ok_or_else(|| remote_error("remote_request"))?;
            backend.store.save_remote_checkout_draft(identity, message.to_owned())?;
            Ok(json!({"saved":true}))
        }
        "desktopSaveReviewProgress" => {
            let identity = state.session(&request.session_id)?.checkout_preferences_key()?;
            let progress: crate::state::StoredReviewProgress = serde_json::from_value(request.fields["progress"].clone())
                .map_err(|_| remote_error("remote_request"))?;
            if progress.iter().any(|(scope, paths)| {
                let valid_scope = scope == "changes" || scope.strip_prefix("task:").is_some_and(|oid| {
                    matches!(oid.len(), 40 | 64) && oid.bytes().all(|byte| byte.is_ascii_hexdigit())
                });
                !valid_scope || paths.iter().any(|(path, token)| {
                    !valid_path(path, false) || token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
            }) {
                return Err(remote_error("remote_request"));
            }
            backend.store.save_remote_review_progress(identity, progress)?;
            Ok(json!({"saved":true}))
        }
        "projectCandidates" => {
            let session = state.session(&request.session_id)?;
            let fields = request.fields.as_object_mut().ok_or_else(|| remote_error("remote_request"))?;
            let known = backend.store.workspace_locations(&session.project_host_id());
            fields.insert("known".into(), json!(known.into_iter().take(400).collect::<Vec<_>>()));
            bridge_call(&state, request).await
        }
        "worktreeRemoveTarget" | "worktreeRemoveWithBranches" => {
            let target = state.session(&request.session_id)?.target.target_id.clone();
            let path = request.fields["target"].as_str().map(str::to_owned);
            let result = bridge_call(&state, request).await?;
            if result["state"] == "completed" {
                if let Some(path) = path {
                    let _ = backend.store.forget_remote_recent(&target, &path);
                }
            }
            Ok(result)
        }
        "exportPatch" => {
            // SSH 远端导出补丁并保存至本机文件：先在桌面校验目标路径、剥离 destPath，
            // 从远端取回补丁文本后再由桌面端经 atomic_write 落盘。
            let dest_path = request
                .fields
                .as_object_mut()
                .and_then(|map| map.remove("destPath"))
                .and_then(|value| value.as_str().map(|s| s.trim().to_owned()))
                .filter(|path| !path.is_empty());
            if let Some(target) = dest_path.as_deref() {
                crate::validate_local_save_path(target)?;
            }
            let result = bridge_call(&state, request).await?;
            if let Some(target) = dest_path {
                let text = result["patch"]["patchText"]
                    .as_str()
                    .ok_or_else(protocol_mismatch)?
                    .as_bytes()
                    .to_vec();
                tauri::async_runtime::spawn_blocking(move || {
                    crate::write_bounded_local_file(
                        &target,
                        &text,
                        crate::git::patch::MAX_PATCH_BYTES,
                        "补丁文件",
                    )
                })
                .await
                .map_err(|_| AppError::new("file_write_failed", "保存补丁文件已中断。"))??;
            }
            Ok(result)
        }
        _ => bridge_call(&state, request).await,
    }
}

struct ChangeRequestReader<'a>(&'a Session);

impl ChangeRequestReader<'_> {
    async fn read<T: serde::de::DeserializeOwned>(&self, op: &str, mut fields: Value) -> Result<T> {
        fields["repo"] = json!(self.0.repo);
        let response = self.0.agent.rpc(op, fields).await?;
        if response["repo"].as_str() != Some(&self.0.repo) {
            return Err(remote_error("worktree_changed"));
        }
        serde_json::from_value(response["facts"].clone()).map_err(|_| protocol_mismatch())
    }
}

impl change_request::RepositoryReader for ChangeRequestReader<'_> {
    async fn state(&self) -> Result<crate::git::sync::ChangeRequestGitState> {
        self.read("changeRequestGitState", json!({})).await
    }

    async fn remotes(&self) -> Result<Vec<crate::model::RemoteInfo>> {
        self.read("changeRequestRemotes", json!({})).await
    }

    async fn tracking(&self, remote: &str, branch: &str, generation: u64) -> Result<(bool, u64)> {
        self.read("changeRequestTracking", json!({
            "remote": remote,
            "branch": branch,
            "generation": generation,
        })).await
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteChangeRequest {
    session_id: String,
    generation: String,
    #[serde(flatten)]
    action: ChangeRequestAction,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum ChangeRequestAction {
    Prepare { remote: Option<String>, gitlab_instance_url: Option<String> },
    Create {
        remote: String,
        expected: change_request::ExpectedSource,
        target_branch: String,
        title: String,
        body: String,
    },
    Token {
        remote: String,
        expected: change_request::ExpectedSource,
        credential: ChangeRequestCredential,
    },
    OpenWeb {
        remote: String,
        expected: change_request::ExpectedSource,
        target_branch: String,
        title: String,
        body: String,
    },
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase")]
enum ChangeRequestCredential {
    Status,
    Set { token: String },
    Delete,
}

#[tauri::command]
pub async fn remote_change_request<R: Runtime>(
    app: AppHandle<R>,
    backend: State<'_, Arc<crate::git::ops::Backend>>,
    state: Managed<'_>,
    request: RemoteChangeRequest,
) -> Result<Value> {
    crate::git::ops::require_change_requests(backend.inner())?;
    let session = state.session(&request.session_id)?;
    if let Some(id) = &session.review_id {
        state.reviews.lock().unwrap().check_bound(id, &request.session_id, &session)?;
    }
    if !session.with_generation(&mut json!({}), Some(&request.generation)) {
        return Err(AppError::new(
            "change_request_stale",
            "远端仓库已有变化，请重新打开创建 MR/PR 的页面。",
        ));
    }
    let git = ChangeRequestReader(&session);
    let http = change_request::Http::default_app()?;
    match request.action {
        ChangeRequestAction::Prepare { remote, gitlab_instance_url } => {
            let store = &backend.inner().store;
            let saved = |host: &str| store.gitlab_instance_for(host);
            let prepared = change_request::prepare_for_saved(
                &git, remote.as_deref(), &http, gitlab_instance_url.as_deref(), &saved,
            ).await?;
            crate::remember_gitlab_instance(backend.inner(), gitlab_instance_url.is_some(), &prepared);
            Ok(json!(prepared))
        }
        ChangeRequestAction::OpenWeb { remote, expected, target_branch, title, body } => {
            let input = change_request::CreateInput {
                path: session.root.clone(),
                remote: Some(remote),
                target_branch,
                title,
                body,
            };
            let store = change_request::KeyringStore::new();
            let pending = change_request::web_for_with_store(&git, &input, &http, Some(&store), Some(&expected)).await?;
            Ok(json!(change_request::complete_fallback(&crate::OpenerHandle(app), pending)?))
        }
        ChangeRequestAction::Create { remote, expected, target_branch, title, body } => {
            let input = change_request::CreateInput {
                path: session.root.clone(),
                remote: Some(remote),
                target_branch,
                title,
                body,
            };
            let store = change_request::KeyringStore::new();
            let decision = change_request::create_for(&git, &input, &http, &store, Some(&expected)).await?;
            let outcome = match decision {
                change_request::CreateDecision::Created(outcome) => outcome,
                change_request::CreateDecision::Fallback(pending) => {
                    change_request::complete_fallback(&crate::OpenerHandle(app), pending)?
                }
            };
            Ok(json!(outcome))
        }
        ChangeRequestAction::Token { remote, expected, credential } => {
            use change_request::TokenAction;
            let action = match &credential {
                ChangeRequestCredential::Status => TokenAction::Status,
                ChangeRequestCredential::Set { token } => TokenAction::Set(token),
                ChangeRequestCredential::Delete => TokenAction::Delete,
            };
            let store = change_request::KeyringStore::new();
            Ok(json!(change_request::token_for(&git, &remote, action, &http, &store, Some(&expected)).await?))
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFileCopyRequest {
    session_id: String,
    generation: String,
    relative: String,
    reveal: bool,
}

#[tauri::command]
pub async fn remote_worktree_file_copy<R: Runtime>(
    app: AppHandle<R>,
    state: Managed<'_>,
    request: RemoteFileCopyRequest,
) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;

    let session = state.session(&request.session_id)?;
    if let Some(id) = &session.review_id {
        state.reviews.lock().unwrap().check_bound(id, &request.session_id, &session)?;
    }
    let stale = || AppError::new("stale_state", "远端状态已有变化，请刷新后重试。");
    let mut fields = json!({"repo": session.repo, "relative": request.relative});
    if !session.with_generation(&mut fields, Some(&request.generation)) {
        return Err(stale());
    }
    let name = local_copy_name(&request.relative)?;
    let write_error = |_| AppError::new("open_failed", "无法在本机临时目录创建远端文件副本。");
    let mut builder = tempfile::Builder::new();
    builder.prefix("twiglane-ssh-file-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let folder = builder.tempdir().map_err(write_error)?;
    let path = folder.path().join(name);
    let mut copy = tokio::fs::File::create_new(&path).await.map_err(write_error)?;
    let mut offset = 0_u64;
    let mut version = None;
    let mut size = None;
    loop {
        if !Arc::ptr_eq(&session, &state.session(&request.session_id)?)
            || !session.with_generation(&mut fields, Some(&request.generation))
        {
            return Err(stale());
        }
        fields["offset"] = json!(offset);
        if let Some(version) = &version {
            fields["version"] = json!(version);
        }
        let reply = session.agent.rpc("fileCopy", fields.clone()).await?;
        let reply_version = probe_identity(&reply["version"]).map_err(|_| protocol_mismatch())?;
        let reply_size = reply["size"].as_u64().filter(|size| *size >= offset).ok_or_else(protocol_mismatch)?;
        if reply["repo"].as_str() != Some(&session.repo)
            || reply["generation"] != fields["generation"]
            || reply["offset"].as_u64() != Some(offset)
            || version.as_deref().is_some_and(|expected| expected != reply_version)
            || size.is_some_and(|expected| expected != reply_size)
        {
            return Err(protocol_mismatch());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(reply["data"].as_str().ok_or_else(protocol_mismatch)?)
            .map_err(|_| protocol_mismatch())?;
        let expected_length = (reply_size - offset).min(crate::git::files::FILE_COPY_CHUNK_BYTES as u64);
        if bytes.len() as u64 != expected_length {
            return Err(protocol_mismatch());
        }
        copy.write_all(&bytes).await.map_err(write_error)?;
        offset += expected_length;
        if offset == reply_size {
            break;
        }
        version = Some(reply_version.to_owned());
        size = Some(reply_size);
    }
    copy.flush().await.map_err(write_error)?;
    drop(copy);
    if !Arc::ptr_eq(&session, &state.session(&request.session_id)?)
        || !session.with_generation(&mut json!({}), Some(&request.generation))
    {
        return Err(stale());
    }
    let result = if request.reveal {
        app.opener().reveal_item_in_dir(&path)
    } else {
        app.opener().open_path(path.to_string_lossy(), None::<&str>)
    };
    result.map_err(|_| AppError::new("open_failed", "系统无法打开远端文件的本机副本。"))?;
    state.file_copies.lock().unwrap().push(folder);
    Ok(())
}

fn local_copy_name(relative: &str) -> Result<String> {
    let name = relative.rsplit('/').next().unwrap_or_default();
    if name.is_empty() || matches!(name, "." | "..") || name.chars().any(|ch| ch.is_control() || ch == '\\') {
        return Err(AppError::new("invalid_path", "远端文件名无法用于本机副本。"));
    }
    #[cfg(windows)]
    crate::git::files::windows_entry::validate_name(name.as_ref())?;
    Ok(name.to_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteRequest {
    session_id: String,
    generation: String,
    operation_id: String,
    op: WriteKind,
    path: Option<String>,
    message: Option<String>,
    #[serde(default)]
    push_after: bool,
    #[serde(default)]
    options: Option<crate::model::CommitOptions>,
}

fn unknown(operation_id: &str) -> Value {
    json!({"state":"unknown","operationId":operation_id,"message":"远端操作结果待确认，请重新连接并核对。"})
}

fn pending_unknown(pending: &Pending) -> Value {
    let mut result = unknown(&pending.operation_id);
    result["op"] = json!(pending.op);
    result
}

/// 握手 `features` 里是否声明了同步时的一次性凭据。
fn agent_supports_sync_credential(hello: &Value) -> bool {
    hello["features"].as_array().is_some_and(|features| features.iter().any(|feature| feature.as_str() == Some("syncCredential")))
}

/// 旧组件不认识 `credential` 字段：不转发，直接说明需要更新远端组件，避免反复要求登录。
fn check_sync_credential(session: &Session, fields: &Value) -> Result<()> {
    if fields.get("credential").is_some_and(|value| !value.is_null()) && !session.sync_credential {
        return Err(AppError::new(
            "remote_unsupported",
            "当前远端组件不支持在同步时登录，没有执行。请更新远端组件后重试，或在远端主机上配置 Git 凭据助手。",
        ));
    }
    Ok(())
}

/// 既有 op 携带新增语义敏感参数时，必须先核对远端握手声明的细粒度 `features`，
/// 避免旧版远端组件静默忽略 `--squash`、`--staged`、`-s`、`--no-verify` 等参数。
fn check_bridge_features(session: &Session, op: &str, fields: &Value) -> Result<()> {
    let unsupported = |detail: &str| {
        Err(AppError::new(
            "remote_unsupported",
            format!("当前远端组件不支持{detail}，没有执行。请更新远端组件后重试。"),
        ))
    };
    match op {
        "mergeStart"
            if fields.get("mode").and_then(Value::as_str) == Some("squash")
                && !session.has_feature("mergeSquash") =>
        {
            return unsupported("压缩合并（Squash）");
        }
        "stashState" | "stashSave" => {
            let uses_advanced = fields.get("stagedOnly").and_then(Value::as_bool) == Some(true)
                || fields.get("keepIndex").and_then(Value::as_bool) == Some(true)
                || fields
                    .get("paths")
                    .and_then(Value::as_array)
                    .is_some_and(|paths| !paths.is_empty());
            if uses_advanced && !session.has_feature("stashOptions") {
                return unsupported("精细化暂存选项（局部路径 / --staged / --keep-index）");
            }
        }
        "history" => {
            let uses_advanced = fields
                .get("pickaxe")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
                || fields.get("pickaxeRegex").and_then(Value::as_bool) == Some(true)
                || fields.get("grepRegex").and_then(Value::as_bool) == Some(true)
                || fields.get("caseSensitive").and_then(Value::as_bool) == Some(true)
                || fields.get("firstParent").and_then(Value::as_bool) == Some(true)
                || fields.get("noMerges").and_then(Value::as_bool) == Some(true);
            if uses_advanced && !session.has_feature("historyAdvanced") {
                return unsupported("历史高级检索与拓扑筛选");
            }
            let uses_multi_branches = fields
                .get("branches")
                .and_then(Value::as_array)
                .is_some_and(|branches| !branches.is_empty());
            if uses_multi_branches && !session.has_feature("history_multi_branches") {
                return unsupported("历史多分支叠加筛选");
            }
        }
        "compareFileDiff" => {
            if fields.get("asText").and_then(Value::as_bool) == Some(true)
                && !session.has_feature("historyAdvanced")
            {
                return unsupported("按文本查看对比差异");
            }
            let uses_diff_options = has_non_default_diff_algorithm(fields)
                || has_custom_non_full_context(fields);
            if uses_diff_options && !session.has_feature("diff_options") {
                return unsupported("自定义 Diff 算法或上下文行数");
            }
        }
        "commitDiff" | "commitWorktreeFileDiff" => {
            let uses_diff_options = has_non_default_diff_algorithm(fields)
                || has_custom_non_full_context(fields);
            if uses_diff_options && !session.has_feature("diff_options") {
                return unsupported("自定义 Diff 算法或上下文行数");
            }
        }
        "stashFileDiff" => {
            let uses_diff_options = has_non_default_diff_algorithm(fields)
                || fields
                    .get("context")
                    .and_then(Value::as_u64)
                    .is_some_and(|ctx| ctx != 3)
                || fields.get("asText").and_then(Value::as_bool) == Some(true);
            if uses_diff_options && !session.has_feature("diff_options") {
                return unsupported("临时保存差异的自定义算法、上下文或按文本查看");
            }
        }
        "patch" | "discardHunks" | "discardLines" => {
            let uses_diff_options = has_non_default_diff_algorithm(fields)
                || fields
                    .get("context")
                    .and_then(Value::as_u64)
                    .is_some_and(|ctx| ctx != 3);
            if uses_diff_options && !session.has_feature("diff_options") {
                return unsupported("在自定义 Diff 算法或上下文下按块/按行操作");
            }
        }
        "exportPatch"
            if fields
                .get("source")
                .and_then(|source| source.get("kind"))
                .and_then(Value::as_str)
                == Some("stash")
                && !session.has_feature("stash_export_patch") =>
        {
            return unsupported("从临时保存导出补丁");
        }
        "tagCreate"
            if fields.get("sign").and_then(Value::as_bool) == Some(true)
                && !session.has_feature("tagSignAuth") =>
        {
            return unsupported("签名标签（git tag -s）");
        }
        "tagPush"
            if fields.get("credential").is_some_and(|v| !v.is_null())
                && !session.has_feature("tagSignAuth") =>
        {
            return unsupported("标签推送时携带临时凭据");
        }
        "worktreeCreate"
            if fields
                .get("mode")
                .and_then(Value::as_str)
                .is_some_and(|mode| mode != "new-branch")
                && !session.has_feature("worktreeModes") =>
        {
            return unsupported("已有分支或游离 HEAD 模式创建附属工作区");
        }
        _ => {}
    }
    Ok(())
}

fn has_non_default_diff_algorithm(fields: &Value) -> bool {
    match fields.get("diffAlgorithm") {
        None | Some(Value::Null) => false,
        Some(Value::String(alg)) => alg != "myers",
        Some(_) => true,
    }
}

fn has_custom_non_full_context(fields: &Value) -> bool {
    fields
        .get("context")
        .and_then(Value::as_u64)
        .is_some_and(|ctx| ctx != 3 && ctx < u64::from(crate::git::changes::FULL_FILE_CONTEXT))
}

/// 明确失败的写入结果。HTTP(S) 认证失败附带 `authTarget`（协议 + 主机），界面据此就地登录；
/// 远端组件不支持同步凭据时不带目标，界面不会弹出无法生效的登录窗。
fn failed_write(session: &Session, pending: &Pending, error: &AppError) -> Value {
    let mut result = json!({"state":"failed","operationId":pending.operation_id,"code":error.code,"message":error.message});
    if let Some(target) = error.auth_target.as_ref().filter(|_| session.sync_credential) {
        result["authTarget"] = json!(target);
    }
    result
}

/// 带凭据的同步写入成功后，远端凭据助手保存结果的说明（不含凭据本身）。
fn credential_note_of(response: &Value) -> Option<String> {
    [
        &response["snapshot"],
        &response["branches"]["snapshot"],
        &response["tags"]["snapshot"],
    ]
        .into_iter()
        .find_map(|snapshot| snapshot["credentialNote"].as_str())
        .filter(|note| !note.is_empty() && note.len() <= 1024 && !note.chars().any(char::is_control))
        .map(crate::redact::redact_error_text)
}

fn definitive_error(code: &str) -> bool {
    matches!(
        code,
        "remote_busy"
            | "remote_not_sent"
            | "remote_request"
            | "remote_request_size"
            | "bad_request"
            | "invalid_path"
            | "invalid_selection"
            | "selection_expands"
            | "stale_state"
            | "index_locked"
            | "nothing_staged"
            | "unmerged"
            | "git_operation_active"
            | "hook_rejected"
            | "hook_failed"
            | "signing_failed"
            | "empty_message"
            // 操作记录恢复在写锁内复查后整体拒绝：这些码都表示没有执行 reset。
            | "reflog_dirty"
            | "reflog_detached"
            | "reflog_head_changed"
            | "reflog_operation"
            | "reflog_same"
            | "reflog_target"
            | "reflog_failed"
            // 子模块更新前的核对拒绝：没有运行 submodule update。
            | "submodule_dirty"
            | "submodule_conflict"
            | "submodule_missing"
            // 交互式变基在写锁内复查后整体拒绝，或 Git 已放弃变基：都表示没有改写提交。
            | "rebase_dirty"
            | "rebase_detached"
            | "rebase_head_changed"
            | "rebase_operation"
            | "rebase_base"
            | "rebase_empty"
            | "rebase_too_many"
            | "rebase_merge_commits"
            | "rebase_plan_invalid"
            | "rebase_noop"
            | "rebase_published"
            | "rebase_editor"
            | "draft_secret"
            // 远端组件明确说「没有这个操作」或在执行前拒绝：请求没有生效，不算结果未知。
            // 这里同时收 v1/v2 的原始码与翻译后的码，避免先在 remote_error 里翻过一遍而漏判。
            | "remote_unsupported"
            | "unsupported_operation"
            | "unsupported_capability"
            | "state_mismatch"
            | "operation_conflict"
            | "invalid_operation"
            | "invalid_patch"
            | "stale_patch"
            | "edit_conflict"
            | "edit_write_failed"
            | "edit_digest"
            | "edit_content"
            | "entry_exists"
            | "entry_changed"
            | "entry_platform_unsupported"
            | "nested_repository"
            | "unsupported_entry"
            | "invalid_request"
            | "file_path"
            // R8–R10 预写拒绝码：配置校验、忽略规则哈希冲突、取消跟踪参数，均在写入前整体拒绝。
            // config_value_invalid / config_secret 已在下方 R8 配置码中。
            | "config_path_missing"
            | "file_changed"
            | "ignore_file_invalid"
            | "ignore_file_too_large"
            | "ignore_file_unsupported"
            | "untrack_empty"
            | "untrack_too_many"
            | "identity_profile_invalid"
            // R1–R8 新增写入的明确前置校验与拒绝码：表示没有写入或已由 Git 原样中止。
            | "reset_detached"
            | "reset_unborn"
            | "reset_operation"
            | "reset_target_invalid"
            | "reset_branch_changed"
            | "reset_head_changed"
            | "dirty_hard_confirmation_required"
            | "reset_failed"
            | "stash_options_conflict"
            | "stash_empty"
            | "stash_conflicts"
            | "stash_staged_unsupported"
            | "stash_missing"
            | "branch_exists"
            | "invalid_branch_name"
            | "confirm_required"
            | "tag_missing"
            | "tag_duplicate"
            | "tag_invalid"
            | "tag_target"
            | "remote_invalid"
            | "worktree_branch_in_use"
            | "worktree_dir_not_empty"
            | "worktree_locked"
            | "worktree_not_locked"
            | "worktree_main_not_lockable"
            | "worktree_missing"
            | "worktree_lock_reason_invalid"
            | "patch_empty"
            | "patch_too_large"
            | "patch_path_traversal"
            | "patch_invalid"
            | "patch_apply_failed"
            | "config_key_forbidden"
            | "config_value_invalid"
            | "config_secret"
            | "config_no_repository"
            | "config_write_failed"
            // 高频体验打磨与核心短板补齐（R1–R4）预写拒绝码：均在修改磁盘/引用前整体拦截。
            | "invalid_mode"
            | "switch_blocked_operation"
            | "branch_invalid"
            | "branch_missing"
            | "branch_same"
            | "branch_upstream_mismatch"
            | "commit_missing"
            | "restore_no_parent"
            | "restore_conflicted"
            | "restore_unsupported_entry"
            | "invalid_revision"
            | "bisect_invalid_rev"
            | "bisect_busy"
            | "bisect_dirty"
            | "bisect_same_commit"
            | "bisect_invalid_range"
            | "bisect_invalid_verdict"
            | "bisect_not_active"
            | "clean_empty"
            | "clean_conflicted"
            | "clean_nothing"
            // R2/R3 标签预写拒绝码：写锁内比对拒绝、git tag -f 失败（引用未改）、lease 拒绝（远程未覆盖）、
            // 强推自检拒绝（命令未发出）、拉取前读取远程标签失败（尚未拉取）。拉取冲突在结果里逐条报告。
            // 已有同步副作用的同名码（例如关联上游在 fetch 之后的 force_rejected）不会走到这里：
            // 远端 agent 把带 sync_effect 的错误登记为 partial 回执并以成功响应返回（effectError），不是拒绝。
            | "tag_changed"
            | "tag_message_required"
            | "tag_move_failed"
            | "lease_rejected"
            | "force_rejected"
            | "tag_remote_failed"
            // 单仓库高频体验增强（R2/R4）预写拒绝码：均在修改磁盘/索引前整体拦截。
            | "full_file_patch_unsupported"
            | "file_missing"
            | "invalid_oid"
            | "not_text"
            | "truncated_diff"
            | "empty_lines"
            | "empty_hunks"
            | "discard_staged_unsupported"
            | "discard_untracked_unsupported"
    )
}

/// 一次写入的回执证据：v1 组件把 `operationId`/`state` 放在响应顶层，
/// v2 组件把它放在 `receipt` 里。两种形态都要能核对，不能只看一种就当成功。
struct WriteProof<'a> {
    operation_id: &'a str,
    state: &'a str,
    head: Option<&'a str>,
    branch: Option<&'a str>,
    reason: Option<&'a str>,
    op: Option<&'a str>,
    repo: Option<&'a str>,
    review_outcome: Option<&'a str>,
    push_destination: Option<&'a str>,
    push_target_error: Option<&'a str>,
    readback_error: Option<&'a str>,
    phase: Option<&'a str>,
}

fn write_proof(response: &Value) -> Option<WriteProof<'_>> {
    if let (Some(operation_id), Some(state)) = (
        response["operationId"].as_str(),
        response["state"].as_str(),
    ) {
        return Some(WriteProof {
            operation_id,
            state,
            head: response["head"].as_str(),
            branch: response["branch"].as_str(),
            reason: response["reason"].as_str(),
            op: response["op"].as_str(),
            repo: response["repo"].as_str(),
            review_outcome: None,
            push_destination: None,
            push_target_error: None,
            readback_error: None,
            phase: None,
        });
    }
    let receipt = response.get("receipt")?;
    Some(WriteProof {
        operation_id: receipt["operationId"].as_str()?,
        state: receipt["state"].as_str()?,
        head: receipt["head"].as_str(),
        branch: receipt["branch"].as_str(),
        reason: receipt["reason"].as_str(),
        op: receipt["op"].as_str(),
        repo: receipt["repo"].as_str(),
        review_outcome: receipt["reviewOutcome"].as_str(),
        push_destination: receipt["pushDestination"].as_str(),
        push_target_error: receipt["pushTargetError"].as_str(),
        readback_error: receipt["readbackError"].as_str(),
        phase: receipt["phase"].as_str(),
    })
}

fn matching_proof<'a>(response: &'a Value, session: &Session, pending: &Pending, strict: bool) -> Option<WriteProof<'a>> {
    write_proof(response).filter(|proof| {
        proof.operation_id == pending.operation_id
            && response["repo"].as_str().is_none_or(|repo| repo == pending.repo)
            && if strict || session.protocol() == 2 && session.worktree_identity.is_some() {
                proof.repo == Some(&pending.repo) && proof.op == Some(pending.wire_op())
            } else {
                proof.repo.is_none_or(|repo| repo == pending.repo)
                    && proof.op.is_none_or(|op| op == pending.wire_op())
            }
    })
}

fn write_result_field(op: &str) -> Option<&'static str> {
    match op {
        "editSave" => Some("edit"),
        "ignorePath" => Some("ignore"),
        "deleteEntries" => Some("delete"),
        "commit" => Some("commit"),
        "mergeStart" | "mergeComplete" | "mergeAbort" | "resolveConflict" => Some("merge"),
        "stashSave" | "stashApply" | "stashPop" | "stashDelete" | "stashBranch" => Some("stash"),
        "tagCreate" | "tagDelete" | "tagPush" | "deleteRemoteTag" | "tagMove" | "tagPushForce" => Some("tags"),
        "tagFetch" => Some("tagFetch"),
        "ignoreFileWrite" => Some("ignoreFile"),
        "untrackPaths" => Some("untrack"),
        "discardBackupRestore" => Some("discardRestore"),
        "worktreeCreate" => Some("worktree"),
        "worktreeRemoveWithBranches" => Some("removal"),
        "worktreePrune" => Some("prune"),
        "lockWorktree" | "unlockWorktree" => Some("lock"),
        "cherryPick" => Some("cherryPick"),
        "revert" => Some("revert"),
        "undoCommit" => Some("undo"),
        "reflogRestore" => Some("reflog"),
        "interactiveRebaseStart" => Some("rebase"),
        "amendCommit" => Some("amend"),
        "discard" => Some("discard"),
        "resetBranch" => Some("reset"),
        "applyPatch" => Some("patch"),
        "gitConfigSet" | "gitConfigUnset" => Some("config"),
        "branchSwitchWithStash" => Some("switchWithStash"),
        "restoreCommitFile" | "stashRestoreFile" => Some("restore"),
        "bisectStart" | "bisectMark" | "bisectReset" => Some("bisect"),
        "cleanUntracked" => Some("clean"),
        _ => None,
    }
}

async fn finish_write(
    state: &RemoteWorktrees,
    session: &Session,
    journal: &Path,
    pending: &Pending,
    response: Result<Value>,
    receipt_lookup: bool,
    store: Option<&AppStore>,
) -> Result<Value> {
    let mut outcome = None;
    let mut push = None;
    let mut completed = match response {
        Ok(response) => {
            let Some(proof) = matching_proof(&response, session, pending, receipt_lookup) else {
                return Ok(unknown(&pending.operation_id));
            };
            match proof.state {
                "completed" => {
                    let mut status = session.status().await;
                    if status.as_ref().is_err_and(|failure| failure.code == "stale_state") {
                        status = session.status().await;
                    }
                    let Ok(snapshot) = status else {
                        return Ok(unknown(&pending.operation_id));
                    };
                    if proof.readback_error.is_none() && (
                        snapshot["head"].as_str() != proof.head
                            || snapshot["branch"].as_str() != proof.branch
                    ) {
                        return Ok(unknown(&pending.operation_id));
                    }
                    outcome = match (pending.wire_op(), proof.op, proof.review_outcome) {
                        ("commit", Some("commit"), Some("committed") | None) => Some(review::Outcome::Committed),
                        ("amendCommit" | "cherryPick" | "revert", _, Some("committed")) => Some(review::Outcome::Committed),
                        ("mergeStart" | "mergeComplete", Some("mergeStart" | "mergeComplete"), Some("merged")) => Some(review::Outcome::Merged),
                        ("mergeComplete", Some("mergeComplete"), Some("committed")) => Some(review::Outcome::Committed),
                        _ => None,
                    };
                    let mut result = json!({"state":"completed","operationId":pending.operation_id,"snapshot":snapshot,"head":snapshot["head"]});
                    if pending.wire_op() == "commit" {
                        result["op"] = json!(pending.op);
                    }
                    if pending.op == "commitAndPush" {
                        if let Some((head, branch)) = proof.head.zip(proof.branch).filter(|_| {
                            proof.push_destination.is_some_and(|digest| digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
                        }) {
                            push = Some(PushContinuation {
                                head: head.to_owned(),
                                branch: Some(branch.to_owned()),
                                commit_operation_id: Some(pending.operation_id.clone()),
                            });
                        } else {
                            result["pushTargetError"] = json!(proof.push_target_error.unwrap_or("push_intent_unavailable"));
                        }
                    }
                    if !receipt_lookup {
                        if let Some(note) = credential_note_of(&response) {
                            result["credentialNote"] = json!(note);
                        }
                        // This status was re-read after the write. Only the matching
                        // original response can identify a partial discard backup.
                        if matches!(pending.wire_op(), "discardHunks" | "discardLines") {
                            if let Some(status) = result["snapshot"]["status"].as_object_mut() {
                                for name in ["backupId", "backupSkipped"] {
                                    if let Some(value) = response["snapshot"].get(name) {
                                        status.insert(name.to_owned(), value.clone());
                                    }
                                }
                            }
                        }
                        let field = write_result_field(pending.wire_op());
                        if let Some((field, value)) = field.and_then(|field| response.get(field).map(|value| (field, value))) {
                            result[field] = value.clone();
                        }
                    }
                    result
                }
                "failed" => {
                    let reason = proof.reason.unwrap_or("ssh_failed");
                    let error = remote_error(reason);
                    json!({"state":"failed","operationId":pending.operation_id,"code":reason,"message":error.message})
                }
                "partial" => {
                    let (phase, detail) = match (pending.op.as_str(), proof.phase) {
                        ("associateUpstream", Some("fetched")) => ("fetched", "已获取远程引用，上游关联尚未确认。"),
                        ("pull", Some("fetched")) => ("fetched", "已获取远程引用，拉取未全部完成。"),
                        ("resumePush", Some("pushed")) => ("pushed", "原提交已推送，上游跟踪尚未确认。"),
                        ("push" | "publishBranch" | "pushToRemote" | "forcePushWithLease" | "branchPublish" | "deleteRemoteBranch" | "tagPush" | "deleteRemoteTag" | "tagPushForce", Some("refs_pushed")) =>
                            ("refs_pushed", "部分远程引用已更新。"),
                        _ => return Ok(pending_unknown(pending)),
                    };
                    let reason = proof.reason.unwrap_or("ssh_failed");
                    let message = response["effectError"]["message"].as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| remote_error(reason).message);
                    json!({
                        "state":"partial", "operationId":pending.operation_id, "code":reason, "phase":phase,
                        "message":format!("{detail}{message}"),
                    })
                }
                _ => return Ok(unknown(&pending.operation_id)),
            }
        }
        Err(error) if !receipt_lookup && error.code == "operation_pending" => {
            let mut result = pending_unknown(pending);
            result["message"] = json!(error.message);
            return Ok(result);
        }
        Err(error) if !receipt_lookup && definitive_error(&error.code) => {
            failed_write(session, pending, &error)
        }
        Err(error) if !receipt_lookup && session.protocol() == 2 => {
            // A normal rejection (e.g. rejected push) carries an agent failure
            // receipt, whereas a dropped or cancelled transfer stays pending.
            let receipt = session.agent.rpc("receipt", json!({
                "repo": pending.repo, "operationId": pending.operation_id,
            })).await;
            let confirmed = receipt.as_ref().ok()
                .and_then(|value| matching_proof(value, session, pending, true))
                .is_some_and(|proof| proof.state == "failed" && proof.reason == Some(&error.code));
            if !confirmed {
                return Ok(unknown(&pending.operation_id));
            }
            failed_write(session, pending, &error)
        }
        _ => return Ok(unknown(&pending.operation_id)),
    };
    let _guard = state.mutations.lock().unwrap();
    let cleared = match find_pending(&state.data, session)? {
        Some(current) if current.path == journal && current.record == *pending => {
            let intents = update_push_continuations(&state.data, session, pending, &completed, push)?;
            completed["pushContinuations"] = json!(intents);
            if let Some((store, expected)) = store.zip(pending.draft_digest.as_deref()).filter(|_| completed["op"].is_string()) {
                let identity = session.checkout_preferences_key()?;
                let cleared = match store.clear_remote_checkout_draft(&identity, expected) {
                    Ok(cleared) => cleared,
                    Err(error) => {
                        let mut result = pending_unknown(pending);
                        result["message"] = json!(error.message);
                        return Ok(result);
                    }
                };
                completed["draftCleared"] = json!(cleared);
            }
            if std::fs::remove_file(journal).is_err() {
                return Ok(pending_unknown(pending));
            }
            true
        }
        Some(current) => return Ok(pending_unknown(&current.record)),
        None => false, // A concurrent recovery already removed the verified record.
    };
    if cleared && completed["state"] == "completed" {
        if let (Some(outcome), Some(id), Some(head)) = (outcome, &pending.review_id, completed["head"].as_str()) {
            let recorded = state
                .reviews
                .lock()
                .unwrap()
                .record_result(id, session, outcome, head);
            completed["reviewOutcome"] = json!(recorded.map(review::Outcome::name));
        }
    }
    Ok(completed)
}

#[tauri::command]
pub async fn remote_worktree_write(
    state: Managed<'_>,
    backend: State<'_, Arc<crate::git::ops::Backend>>,
    request: WriteRequest,
) -> Result<Value> {
    let session = state.session(&request.session_id)?;
    let fail = |message: &str| json!({"state":"failed","operationId":request.operation_id,"message":message});
    if !uuid(&request.operation_id) {
        return Ok(fail("远端操作标识无效。"));
    }
    let mut fields = json!({"repo":session.repo,"operationId":request.operation_id});
    // v1 用字符串 generation；v2 只带最新 stateToken（必要时把 generation 转成数字）。
    if !session.with_generation(&mut fields, Some(&request.generation)) {
        return Ok(fail("远端状态令牌缺失，请刷新后重试。"));
    }
    match request.op {
        WriteKind::Stage | WriteKind::Unstage => {
            let Some(path) = request
                .path
                .as_deref()
                .filter(|path| valid_path(path, false))
            else {
                return Ok(fail("请选择远端工作树内的改动文件。"));
            };
            fields["paths"] = json!([path]);
        }
        WriteKind::Commit => {
            let Some(message) = request.message.as_deref().filter(|text| {
                !text.trim().is_empty() && !text.contains('\0') && text.len() <= 32768
            }) else {
                return Ok(fail("请输入有效的提交说明。"));
            };
            fields["message"] = json!(message);
            if let Some(options) = request.options.filter(|opts| !opts.is_default()) {
                if !session.has_feature("commitOptions") {
                    return Err(AppError::new(
                        "remote_unsupported",
                        "当前远端组件不支持提交选项（如 --signoff、签名、--allow-empty、--no-verify），没有执行。请更新远端组件后重试。",
                    ));
                }
                fields["options"] = json!(options);
            }
            if request.push_after && session.protocol() == 2 {
                fields["recordPushIntent"] = json!(true);
            }
        }
    }
    let journal = session.journal(&state.data);
    if let Some(id) = &session.review_id {
        state
            .reviews
            .lock()
            .unwrap()
            .check_bound(id, &request.session_id, &session)?;
    }
    let pending = Pending {
        review_id: session.review_id.clone(),
        operation_id: request.operation_id,
        op: if request.push_after && request.op == WriteKind::Commit {
            "commitAndPush".to_owned()
        } else {
            request.op.name().to_owned()
        },
        repo: session.repo.clone(),
        worktree_identity: session.worktree_identity.clone(),
        push_commit_id: None,
        draft_digest: request.message.as_deref().filter(|_| request.op == WriteKind::Commit)
            .map(|message| format!("{:x}", Sha256::digest(message.as_bytes()))),
    };
    {
        let _guard = state.mutations.lock().unwrap();
        if let Some(existing) = find_pending(&state.data, &session)? {
            return Ok(pending_unknown(&existing.record));
        }
        save_pending(&journal, &pending)?;
    }
    let response = session.agent.rpc(request.op.name(), fields).await;
    finish_write(&state, &session, &journal, &pending, response, false, Some(&backend.store)).await
}

#[tauri::command]
pub async fn remote_worktree_recover(
    state: Managed<'_>,
    backend: State<'_, Arc<crate::git::ops::Backend>>,
    session_id: String,
    operation_id: String,
) -> Result<Value> {
    let session = state.session(&session_id)?;
    if let Some(id) = &session.review_id {
        state
            .reviews
            .lock()
            .unwrap()
            .check_bound(id, &session_id, &session)?;
    }
    recover_pending(&state, &session, &operation_id, Some(&backend.store)).await
}

async fn recover_pending(
    state: &RemoteWorktrees, session: &Session, operation_id: &str, store: Option<&AppStore>,
) -> Result<Value> {
    let file = {
        let _guard = state.mutations.lock().unwrap();
        find_pending(&state.data, session)?.filter(|file| file.record.operation_id == operation_id)
    };
    let Some(file) = file else {
        return Ok(unknown(operation_id));
    };
    let response = if session.legacy_pending(&file.record) {
        legacy_receipt(&state.data, session, &file).await
    } else {
        session.agent.rpc("receipt", json!({"repo":session.repo,"operationId":operation_id})).await
    };
    finish_write(state, session, &file.path, &file.record, response, true, store).await
}

/// v1 and v2 store receipts separately. The legacy connection is used only to
/// authenticate the recorded worktree and read its receipt.
async fn legacy_receipt(base: &Path, session: &Session, file: &PendingFile) -> Result<Value> {
    let binding = session.legacy_cliora.iter().find(|binding| {
        session.legacy_journal(base, &binding.target.target_id, &binding.peer_identity) == file.path
    }).ok_or_else(|| remote_error("target_changed"))?;
    let probe = query(&binding.helper, "probe", Some(&binding.target)).await?;
    if probe_identity(&probe["peerIdentity"])? != binding.peer_identity {
        return Err(remote_error("target_changed"));
    }
    let peer_revision = probe_identity(&probe["peerRevision"])?;
    let digest = probe_identity(&probe["agentSha256"])?;
    let signature = probe["agentSignature"].as_str().filter(|value| !value.is_empty())
        .ok_or_else(protocol_mismatch)?;
    let mut cmd = command(&binding.helper, "connect", None);
    cmd.args([binding.target.target_id.as_str(), peer_revision, digest, signature]);
    let agent = AgentTransport::spawn(&mut cmd)?;
    let result = tokio::time::timeout(Duration::from_secs(120), async {
        let hello = agent.rpc("hello", json!({})).await?;
        if hello["protocol"].as_u64() != Some(1) || hello["agent"].as_str() != Some("twiglane-agent/1") {
            return Err(protocol_mismatch());
        }
        let opened = agent.rpc("open", json!({"path":session.root})).await?;
        if opened["repo"].as_str() != Some(&file.record.repo) || opened["root"].as_str() != Some(&session.root) {
            return Err(remote_error("target_changed"));
        }
        agent.rpc("receipt", json!({"repo":file.record.repo,"operationId":file.record.operation_id})).await
    }).await;
    agent.close().await;
    result.map_err(|_| AppError::new("remote_timeout", "等待旧版远端操作回执超时。"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 桥接只转发白名单操作，旧组件缺少能力时明确拒绝，差异分页完整。
    #[test]
    fn bridge_only_forwards_supported_operations() {
        crate::test_support::steps![
            tag_pre_write_rejections_are_definitive,
            async sync_credential_needs_the_agent_feature_and_notes_pass_through,
            bridged_calls_only_accept_the_whitelisted_git_ops,
            remote_management_ops_are_optional_bridge_capabilities,
            tag_config_ignore_and_backup_ops_are_optional_bridge_capabilities,
            tag_range_is_an_optional_bridge_read,
            force_push_ops_are_optional_bridge_capabilities,
            ssh_parity_ops_are_optional_bridge_capabilities,
            submodule_ops_are_optional_bridge_capabilities,
            reflog_ops_are_optional_bridge_capabilities,
            interactive_rebase_ops_are_optional_bridge_capabilities,
            async bridged_fields_never_carry_programs_shells_directories_or_environment,
            async v2_diff_pages_through_every_line_until_the_peer_says_done,
            core_git_enhancement_ops_are_optional_and_cancellable_where_needed,
            async legacy_agent_missing_features_blocks_new_semantic_parameters,
            git_ux_enhancement_ops_are_optional_with_result_fields_and_definitive_codes,
            async single_repo_ux_ops_and_feature_gates_degrade_cleanly_for_legacy_agents,
            async diff_payload_says_whether_hunks_can_be_staged,
        ];
    }

    fn tag_pre_write_rejections_are_definitive() {
        // R2/R3：移动标签写锁内比对拒绝、lease 拒绝、强推自检拒绝、拉取前读远程失败都确定没写入。
        for code in [
            "tag_changed",
            "tag_message_required",
            "tag_move_failed",
            "lease_rejected",
            "force_rejected",
            "tag_remote_failed",
        ] {
            assert!(definitive_error(code), "{code}");
        }
        // 拉取可能已写入部分批次：不算确定未生效。
        assert!(!definitive_error("tag_fetch_failed"));
    }

    /// 克隆与推送恢复只认原始意图和回执，不重复写入。
    #[test]
    fn clone_and_push_recovery_never_repeat_the_write() {
        crate::test_support::steps![
            clone_retries_after_rejected_start_but_not_after_lost_reply_or_failed_check,
            clone_check_marks_only_valid_failure_receipts_as_final,
            clone_check_only_accepts_original_account_and_fingerprint,
            provision_intent_survives_restart_until_its_verified_result_is_settled,
            replacing_a_provision_intent_requires_the_current_id_after_restart,
            async a_resumed_push_retires_only_its_original_commit_intent,
            async push_failure_is_confirmed_by_the_original_receipt,
            async a_completed_push_with_failed_readback_reconciles_without_a_second_push,
            clone_check_has_one_consumer_per_account_and_fingerprint,
        ];
    }

    fn clone_retries_after_rejected_start_but_not_after_lost_reply_or_failed_check() {
        let root = tempfile::tempdir().unwrap();
        let store = AppStore::open(root.path().join("state.json"));
        let begin = || ProvisionIntent::begin_or_check(&store, "host", "target", None, None).unwrap();
        let mut first = begin();
        for code in ["write_locked", "write_lock_unavailable", "remote_not_sent", "remote_busy"] {
            assert!(!first.existing);
            assert!(first.release_rejected_clone(code).unwrap());
            let retry = begin();
            assert!(!retry.existing);
            assert_ne!(first.id, retry.id);
            first = retry;
        }
        for code in ["remote_disconnected", "remote_timeout", "remote_protocol", "operation_pending"] {
            assert!(!first.release_rejected_clone(code).unwrap());
            let check = begin();
            assert!(check.existing);
            assert_eq!(check.id, first.id);
            assert!(!check.release_rejected_clone("remote_not_sent").unwrap());
            assert!(!check.release_rejected_clone("write_locked").unwrap());
            assert_eq!(begin().id, first.id);
        }
    }

    fn clone_check_marks_only_valid_failure_receipts_as_final() {
        let root = tempfile::tempdir().unwrap();
        let store = AppStore::open(root.path().join("state.json"));
        let begin = || ProvisionIntent::begin_or_check(&store, "host", "target", None, None).unwrap();
        for (code, expected) in [
            ("timeout", "clone_confirmed_failed"),
            ("create_failed", "clone_confirmed_failed"),
            ("auth", "clone_confirmed_failed"),
            ("cancelled", "clone_confirmed_cancelled"),
            ("clone_open", "clone_open"),
        ] {
            let intent = begin();
            assert!(!intent.existing);
            assert!(intent.finish_failure(&json!({"code": code}), true).is_err());
            assert_eq!(begin().id, intent.id);
            let proof = json!({"code":code, "message":"请检查 /srv/r"});
            let error = intent.finish_failure(&proof, true).unwrap();
            assert_eq!(error.code, expected);
            assert_eq!(error.message, "请检查 /srv/r");
        }
        assert!(!begin().existing);
    }

    fn clone_check_only_accepts_original_account_and_fingerprint() {
        let root = tempfile::tempdir().unwrap();
        let store = AppStore::open(root.path().join("state.json"));
        let first = ProvisionIntent::begin_or_check(&store, "host", "target", None, None).unwrap();
        assert!(!first.existing);
        assert!(first.pending_clone_for_picker(None).is_none());
        let check = |host, target| ProvisionIntent::begin_or_check(&store, host, target, None, Some(&first.id));
        assert!(check("host", "target").unwrap().existing);
        assert_eq!(check("other", "target").err().unwrap().code, "target_changed");
        assert_eq!(check("host", "other").err().unwrap().code, "target_changed");
        let duplicate = ProvisionIntent::begin_or_check(&store, "host", "target", None, None).unwrap();
        assert!(matches!(duplicate.pending_clone_for_picker(None),
            Some(Opened::ProvisionPending { operation_id, .. }) if operation_id == first.id));
        assert!(check("host", "target").unwrap().pending_clone_for_picker(Some(&first.id)).is_none());
        assert_eq!(std::fs::read_dir(first.file.parent().unwrap()).unwrap().count(), 1);
    }

    fn provision_intent_survives_restart_until_its_verified_result_is_settled() {
        let root = tempfile::tempdir().unwrap();
        let state_path = root.path().join("state.json");
        let store = AppStore::open(state_path.clone());
        let request = crate::remote_provision::RepositoryProvision::Create.fingerprint("/srv/repo");
        let first = ProvisionIntent::begin(&store, "account", &request, None).unwrap();
        let saved = first.id.clone();
        drop(first);
        drop(store);

        let store = AppStore::open(state_path);
        let retry = ProvisionIntent::begin(&store, "account", &request, None).unwrap();
        assert_eq!(retry.id, saved);
        let distinct_account = ProvisionIntent::begin(&store, "other-account", &request, None).unwrap();
        assert_ne!(distinct_account.id, saved);
        let concurrent = ProvisionIntent::begin(&store, "account", &request, None).unwrap();
        retry.finish().unwrap();
        let next = ProvisionIntent::begin(&store, "account", &request, None).unwrap();
        assert_ne!(next.id, saved);
        concurrent.finish().unwrap();
        assert_eq!(ProvisionIntent::begin(&store, "account", &request, None).unwrap().id, next.id);
        assert_eq!(std::fs::read_to_string(next.file).unwrap(), next.id);
    }

    fn replacing_a_provision_intent_requires_the_current_id_after_restart() {
        let root = tempfile::tempdir().unwrap();
        let state_path = root.path().join("state.json");
        let store = AppStore::open(state_path.clone());
        let request = crate::remote_provision::RepositoryProvision::Create.fingerprint("/srv/repo");
        let original = ProvisionIntent::begin(&store, "account", &request, None).unwrap();
        drop(store);

        let store = AppStore::open(state_path);
        let replacement = |account: &str, request: &str, old: &str| ProvisionIntent::begin(&store, account, request, Some(old));
        for (account, fingerprint) in [("other-account", request.as_str()), ("account", "changed-request")] {
            assert_eq!(replacement(account, fingerprint, &original.id).err().unwrap().code, "target_changed");
        }
        let barrier = std::sync::Barrier::new(2);
        let next = std::thread::scope(|scope| {
            let attempt = || {
                barrier.wait();
                replacement("account", &request, &original.id)
            };
            let first = scope.spawn(attempt);
            let second = scope.spawn(attempt);
            match (first.join().unwrap(), second.join().unwrap()) {
                (Ok(next), Err(stale)) | (Err(stale), Ok(next)) => {
                    assert_eq!(stale.code, "target_changed");
                    next
                }
                _ => panic!("exactly one confirmation may replace the old ID"),
            }
        });
        assert_ne!(next.id, original.id);
        let next_id = next.id.clone();
        original.finish().unwrap();
        assert_eq!(ProvisionIntent::begin(&store, "account", &request, None).unwrap().id, next_id);
        next.finish().unwrap();
        assert_eq!(replacement("account", &request, &next_id).err().unwrap().code, "target_changed");
    }

    /// 连接、安装提示与重连核对开关、主机密钥与工作区身份，旧终端快照不覆盖已退出状态。
    #[test]
    fn connecting_and_reconnecting_verify_the_peer() {
        crate::test_support::steps![
            connector_errors_keep_authentication_and_trust_diagnostics,
            async connector_hello_preserves_authentication_and_protocol_failures,
            #[cfg(unix)]
            async cliora_v2_checks_capability_and_install_offer_before_writing,
            #[cfg(unix)]
            async reconnect_stops_for_disabled_switch_or_host_without_connecting,
            #[cfg(unix)]
            async reconnect_with_an_untrusted_host_key_is_final,
            #[cfg(unix)]
            async reconnect_rebuilds_the_transport_and_checks_peer_and_worktree_identity,
            #[cfg(unix)]
            async browse_opens_a_session_without_a_repository_and_reuses_install_confirmation,
            crate::remote_worktree::live::terminal_exit_and_close_win_over_stale_snapshots,
            #[cfg(unix)]
            async upload_delivers_eof_before_waiting_for_install_receipt,
        ];
    }

    fn connector_errors_keep_authentication_and_trust_diagnostics() {
        let wrapper = r#"{"error":"remote_bootstrap_failed"}"#;
        for (stderr, expected) in [
            (format!("secret-host: Permission denied (publickey,password).\n{wrapper}"), "ssh_auth_failed"),
            (format!("debug1: No more authentication methods to try.\n{wrapper}"), "ssh_auth_failed"),
            (format!("Host key verification failed.\n{wrapper}"), "ssh_host_key_untrusted"),
            (format!("Permission denied (publickey).\n{{\"error\":\"target_changed\"}}\n{wrapper}"), "target_changed"),
            (format!("touch: Permission denied\n{wrapper}"), "remote_bootstrap_failed"),
        ] {
            let error = output_error(stderr.as_bytes());
            assert_eq!(error.code, expected);
            assert!(!error.message.contains("secret-host"));
        }
    }

    async fn connector_hello_preserves_authentication_and_protocol_failures() {
        let mut probe = Command::new("node");
        probe.args(["-e", r#"process.stdout.write('{"system":"Linux"}')"#]);
        assert_eq!(query_command(probe).await.unwrap()["system"], "Linux");

        for (stdout, expected) in [("", "ssh_auth_failed"), ("invalid frame\n", "remote_protocol")] {
            let mut command = Command::new("node");
            let stdout = json!(stdout);
            command.args(["-e", &format!(r#"
                process.stdin.once("data", () => {{
                    process.stderr.write(
                        "fixture-private: Permission denied (publickey).\n" +
                        '{{"error":"remote_bootstrap_failed"}}\n',
                        () => process.stdout.write({stdout}, () => process.exit(1)),
                    );
                }});
            "#)]);
            let agent = AgentTransport::spawn_connector_v2(&mut command, output_error).unwrap();
            let error = agent.rpc("hello", json!({})).await.unwrap_err();
            assert_eq!(error.code, expected);
            assert!(!error.message.contains("fixture-private"));
            agent.close().await;
        }
    }

    /// 远端写入未确认时不再发送，只有匹配的回执才算完成。
    #[test]
    fn pending_remote_writes_are_confirmed_by_receipts() {
        crate::test_support::steps![
            #[cfg(unix)]
            async an_unsent_oversized_commit_does_not_leave_an_uncertain_write,
            async a_pending_write_blocks_a_second_provider_without_sending_another_write,
            async only_exact_legacy_journals_apply_even_with_the_same_remote_path,
            #[cfg(unix)]
            async a_bridged_write_completes_only_with_a_matching_receipt,
            async an_op_the_remote_component_lacks_fails_without_leaving_a_pending_write,
            async equivalent_status_replies_do_not_interrupt_a_receipt_check,
        ];
    }

    #[cfg(unix)]
    async fn an_unsent_oversized_commit_does_not_leave_an_uncertain_write() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteWorktrees::new(dir.path().to_path_buf());
        let mut child = Command::new("/bin/cat");
        let agent = AgentTransport::spawn(&mut child).unwrap();
        let target = serde_json::from_value(json!({
            "targetId": "host-a", "targetRevision": "original-catalog", "name": "A",
            "host": "test.invalid", "port": 22, "user": "test", "authMethod": "key",
        }))
        .unwrap();
        let mut session = Session {
            review_id: None,
            peer_revision: "same-peer-revision".into(),
            agent,
            repo: "repo-a".into(),
            target,
            root: "/repo".into(),
            worktree_identity: None,
            peer_identity: "same-host".into(),
            journal_identity: "same-account".into(),
            host_identity: "same-host".into(),
            legacy_cliora: Vec::new(),
            baseline: None,
            hunk_stageable: false,
            sync_credential: true,
            capabilities: Vec::new(),
            features: vec!["syncCredential".into()],
            agent_version: "v1".into(),
            state_token: Mutex::default(),
            _session_dir: None,
        };
        let journal = session.journal(dir.path());
        session.target.target_revision = "edited-catalog".into();
        assert_eq!(journal, session.journal(dir.path()));
        session.host_identity = "replacement-host".into();
        assert_eq!(journal, session.journal(dir.path()));
        session.journal_identity = "replacement-account".into();
        assert_ne!(journal, session.journal(dir.path()));
        session.journal_identity = "same-account".into();

        let pending = Pending {
            review_id: None,
            operation_id: Uuid::new_v4().to_string(),
            op: WriteKind::Commit.name().to_owned(),
            repo: session.repo.clone(),
            worktree_identity: None,
            push_commit_id: None,
            draft_digest: None,
        };
        save_pending(&journal, &pending).unwrap();
        let response = session
            .agent
            .rpc("commit", json!({"message": "\u{0001}".repeat(24_000)}))
            .await;
        assert_eq!(response.as_ref().unwrap_err().code, "remote_request_size");
        let result = finish_write(&state, &session, &journal, &pending, response, false, None)
            .await
            .unwrap();
        assert_eq!(result["state"], "failed");
        assert!(!journal.exists());
        assert!(definitive_error("remote_busy"));
        assert!(!definitive_error("remote_disconnected"));
        // R8–R10 预写拒绝码（如远端 gitConfigSet 的 config_path_missing）：确定没写入，不能归为结果未知。
        for code in [
            "config_path_missing",
            "config_value_invalid",
            "config_secret",
            "file_changed",
            "ignore_file_invalid",
            "ignore_file_too_large",
            "ignore_file_unsupported",
            "untrack_empty",
            "untrack_too_many",
            "identity_profile_invalid",
        ] {
            assert!(definitive_error(code), "{code}");
        }
        // 钩子拒绝与签名失败：两种钩子码（v1 hook_failed、本机/v2 hook_rejected）与签名失败都算没写进去。
        for code in ["hook_rejected", "hook_failed", "signing_failed"] {
            assert!(definitive_error(code), "{code}");
            // 码表也要认识它们：不能被兜底成 ssh_failed，否则就丢了“确定没写入”的语义。
            let mapped = remote_error(code);
            assert_eq!(mapped.code, code);
            assert!(definitive_error(&mapped.code), "{code}");
        }
        session.agent.close().await;
        let rejected = session.agent.rpc("commit", json!({})).await.unwrap_err();
        assert_eq!(rejected.code, "remote_not_sent");
        assert!(definitive_error(&rejected.code));
    }

    /* ---------------- 通用桥接：白名单、待确认语义与块级标记 ---------------- */

    const FAKE_AGENT: &str = r#"
const fs = require("node:fs");
const input = require("node:readline").createInterface({input:process.stdin});
const log = process.env.FAKE_LOG;
const mode = process.env.FAKE_MODE || "complete";
const head = "a".repeat(40);
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
input.on("line", line => {
    const req = JSON.parse(line);
    fs.appendFileSync(log, req.op + "\n");
    if (req.op === "status") {
        return send({v:1, id:req.id, ok:true, result:{repo:req.repo, head, branch:"main", files:[]}});
    }
    if (mode === "silent") {
        return send({v:1, id:req.id, ok:true, result:{}});
    }
    if (mode === "unsupported") {
        return send({v:1, id:req.id, ok:false,
            error:{code:"unsupported_operation", message:"Unknown operation"}});
    }
    send({v:1, id:req.id, ok:true, result:{repo:req.repo, operationId:req.operationId, op:req.op,
        state:"completed", head, branch:"main"}});
});
"#;

    /// 一个只会回固定帧的假远端组件：用来确认「桥接有没有真的发出去」以及
    /// 「没有可核对回执时不谎称完成」。
    fn fake_agent(dir: &Path, mode: &str) -> AgentTransport {
        let mut command = Command::new("node");
        command
            .args(["-e", FAKE_AGENT])
            .env("FAKE_LOG", dir.join("requests.log"))
            .env("FAKE_MODE", mode)
            .kill_on_drop(true);
        AgentTransport::spawn(&mut command).unwrap()
    }

    fn test_session(agent: AgentTransport) -> Session {
        let target = serde_json::from_value(json!({
            "targetId": "host-a", "targetRevision": "peer", "name": "A",
            "host": "test.invalid", "port": 22, "user": "test", "authMethod": "key",
        }))
        .unwrap();
        Session {
            review_id: None,
            peer_revision: "peer-revision".into(),
            agent,
            repo: "repo-a".into(),
            target,
            root: "/repo".into(),
            worktree_identity: None,
            peer_identity: "a".repeat(64),
            journal_identity: "stable-account".into(),
            host_identity: "a".repeat(64),
            legacy_cliora: Vec::new(),
            baseline: None,
            hunk_stageable: false,
            sync_credential: true,
            capabilities: Vec::new(),
            features: vec!["syncCredential".into()],
            agent_version: "test".into(),
            state_token: Mutex::default(),
            _session_dir: None,
        }
    }

    async fn sync_credential_needs_the_agent_feature_and_notes_pass_through() {
        assert!(agent_supports_sync_credential(&json!({"features":["syncCredential"]})));
        assert!(!agent_supports_sync_credential(&json!({"capabilities":["push"]})));
        let dir = tempfile::tempdir().unwrap();
        let mut session = test_session(fake_agent(dir.path(), "complete"));
        let pending = Pending {
            review_id: None,
            operation_id: "op".into(),
            op: "push".into(),
            repo: "repo".into(),
            worktree_identity: None,
            push_commit_id: None,
            draft_digest: None,
        };
        let auth = AppError::new("auth", "denied").with_auth_target(Some(crate::error::AuthTarget {
            scheme: "https".into(),
            host: "git.example.com".into(),
        }));
        let credential = json!({"credential":{"username":"a","password":"b"}});
        assert!(check_sync_credential(&session, &credential).is_ok());
        assert_eq!(failed_write(&session, &pending, &auth)["authTarget"]["host"], "git.example.com");

        // 旧组件没有声明这项特性：不转发凭据、不弹登录，说明需要更新远端组件。
        session.sync_credential = false;
        let refused = check_sync_credential(&session, &credential).unwrap_err();
        assert_eq!(refused.code, "remote_unsupported");
        assert!(refused.message.contains("更新远端组件"));
        assert!(check_sync_credential(&session, &json!({"remote":"origin"})).is_ok());
        assert!(failed_write(&session, &pending, &auth).get("authTarget").is_none());

        assert_eq!(
            credential_note_of(&json!({"snapshot":{"credentialNote":"凭据未保存"}})).as_deref(),
            Some("凭据未保存")
        );
        assert_eq!(
            credential_note_of(&json!({"branches":{"snapshot":{"credentialNote":"已保存"}}})).as_deref(),
            Some("已保存")
        );
        assert_eq!(
            credential_note_of(&json!({"tags":{"snapshot":{"credentialNote":"已保存标签凭据"}}})).as_deref(),
            Some("已保存标签凭据")
        );
        assert!(credential_note_of(&json!({"snapshot":{}})).is_none());
    }

    async fn a_resumed_push_retires_only_its_original_commit_intent() {
        let dir = tempfile::tempdir().unwrap();
        let session = test_session(fake_agent(dir.path(), "complete"));
        let mut operation = Pending {
            review_id: None,
            operation_id: Uuid::new_v4().to_string(),
            op: "commitAndPush".into(),
            repo: session.repo.clone(),
            worktree_identity: None,
            push_commit_id: None,
            draft_digest: None,
        };
        let first = operation.operation_id.clone();
        let second = Uuid::new_v4().to_string();
        let completed = json!({"state":"completed"});
        for (id, branch, digit) in [(&first, "main", "a"), (&second, "topic", "b")] {
            let intent = PushContinuation {
                head: digit.repeat(40),
                branch: Some(branch.into()),
                commit_operation_id: Some(id.clone()),
            };
            update_push_continuations(dir.path(), &session, &operation, &completed, Some(intent)).unwrap();
        }
        let path = session.push_continuation_path(dir.path());
        assert_eq!(operation.wire_op(), "commit");
        operation.op = "push".into();
        assert_eq!(update_push_continuations(dir.path(), &session, &operation, &completed, None).unwrap().len(), 2);
        operation.op = "resumePush".into();
        operation.push_commit_id = Some(first);
        assert_eq!(update_push_continuations(dir.path(), &session, &operation, &json!({"state":"failed"}), None).unwrap().len(), 2);
        let tracking_unfinished = json!({"state":"partial", "phase":"pushed"});
        assert_eq!(update_push_continuations(dir.path(), &session, &operation, &tracking_unfinished, None).unwrap().len(), 1);
        let remaining = read_push_continuations(&path).unwrap();
        assert_eq!(remaining[0].commit_operation_id.as_deref(), Some(second.as_str()));
        session.agent.close().await;
    }

    async fn push_failure_is_confirmed_by_the_original_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteWorktrees::new(dir.path().to_path_buf());
        let mut child = Command::new("node");
        child.args(["-e", r#"
const input = require("node:readline").createInterface({input: process.stdin});
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
let written;
input.on("line", line => {
    const req = JSON.parse(line);
    if (req.op === "push" && !written) {
        written = req;
        send({v:2,id:req.id,ok:false,error:{code:"push_failed",message:"Upstream declined",generation:3}});
    } else if (req.op === "receipt" && req.operationId === written?.operationId && req.repo === written.repo) {
        send({v:2,id:req.id,ok:true,result:{receipt:{
            operationId:written.operationId,repo:written.repo,op:"push",state:"failed",reason:"push_failed",
        }}});
    } else {
        process.exit(1);
    }
});
"#]);
        let session = test_session(AgentTransport::spawn_v2(&mut child).unwrap());
        session.state_token.lock().unwrap().last_state = Some((3, "state".into()));
        let journal = session.journal(&state.data);
        state.sessions.lock().unwrap().insert("s".into(), Arc::new(session));
        let result = bridge_call(&state, CallRequest {
            session_id: "s".into(), op: "push".into(), fields: json!({}), generation: Some("3".into()), read_id: None,
        }).await.unwrap();
        assert_eq!(result["state"], "failed");
        assert_eq!(result["code"], "push_failed");
        assert_eq!(result["message"], "Upstream declined");
        assert!(!journal.exists());
        state.session("s").unwrap().agent.close().await;
    }

    async fn a_completed_push_with_failed_readback_reconciles_without_a_second_push() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteWorktrees::new(dir.path().to_path_buf());
        let session = test_session(fake_agent(dir.path(), "complete"));
        let commit_id = Uuid::new_v4().to_string();
        let pending = Pending {
            review_id: None,
            operation_id: Uuid::new_v4().to_string(),
            op: "resumePush".into(),
            repo: session.repo.clone(),
            worktree_identity: None,
            push_commit_id: Some(commit_id.clone()),
            draft_digest: None,
        };
        let intent = PushContinuation {
            head: "c".repeat(40),
            branch: Some("other".into()),
            commit_operation_id: Some(commit_id),
        };
        let journal = session.journal(&state.data);
        save_pending(&journal, &pending).unwrap();
        update_push_continuations(&state.data, &session, &pending, &json!({"state":"completed"}), Some(intent)).unwrap();
        let response = json!({"receipt": {
            "operationId": pending.operation_id,
            "op": pending.op,
            "repo": pending.repo,
            "state": "completed",
            "readbackError": "status_failed",
        }});
        let result = finish_write(&state, &session, &journal, &pending, Ok(response), true, None).await.unwrap();
        assert_eq!(result["state"], "completed");
        assert_eq!(result["snapshot"]["branch"], "main");
        assert_eq!(result["pushContinuations"], json!([]));
        assert!(!journal.exists());
        assert_eq!(requests(dir.path()), ["status"]);
        session.agent.close().await;
    }

    fn requests(dir: &Path) -> Vec<String> {
        std::fs::read_to_string(dir.join("requests.log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn bridged_calls_only_accept_the_whitelisted_git_ops() {
        assert!(matches!(bridge_kind("history"), Ok(BridgeKind::Read)));
        assert!(matches!(
            bridge_kind("mergeSession"),
            Ok(BridgeKind::Read)
        ));
        assert!(matches!(bridge_kind("fetch"), Ok(BridgeKind::Write)));
        assert!(matches!(bridge_kind("batchSyncPreview"), Ok(BridgeKind::Read)));
        assert!(matches!(bridge_kind("batchSyncApply"), Ok(BridgeKind::Write)));
        for op in ["batchSyncPreview", "batchSyncApply"] {
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op));
        }
        assert!(matches!(bridge_kind("worktreeRemoveTarget"), Ok(BridgeKind::Write)));
        assert!(matches!(bridge_kind("stage"), Ok(BridgeKind::Write)));
        assert!(matches!(bridge_kind("patch"), Ok(BridgeKind::Write)));
        for op in ["commit", "open", "targets", "receipt", "worktreeRemove"] {
            assert_eq!(
                bridge_kind(op).unwrap_err().code,
                "remote_unsupported",
                "{op} 有自己的命令，不经过桥接"
            );
        }
        for op in ["program", "command", "shell", "cwd", "env", "node"] {
            assert!(bridge_kind(op).is_err(), "{op} 必须被白名单拒绝");
        }
        for op in BRIDGE_READ_OPS.iter().chain(BRIDGE_WRITE_OPS.iter()) {
            assert!(bridge_kind(op).is_ok(), "{op}");
        }
    }

    fn remote_management_ops_are_optional_bridge_capabilities() {
        assert!(matches!(bridge_kind("remoteRemovePreview"), Ok(BridgeKind::Read)));
        for op in ["remoteRename", "remoteRemove", "remoteSetPushUrl"] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Write)), "{op}");
        }
        for op in ["remoteRename", "remoteRemovePreview", "remoteRemove", "remoteSetPushUrl"] {
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "旧组件没有 {op} 也能打开仓库");
            let missing = optional_unsupported(op, Err(AppError::new("unsupported_op", "x"))).unwrap_err();
            assert_eq!(missing.code, "remote_unsupported");
        }
        for code in ["busy_skipped", "remote_exists", "remote_branches_changed"] {
            assert_eq!(remote_error(code).code, code, "{code} 保留原分类");
        }
    }

    fn tag_config_ignore_and_backup_ops_are_optional_bridge_capabilities() {
        for op in [
            "tagVerify", "changelogChunk", "compareFilesPage", "gitConfigListAll",
            "ignoreFileRead", "ignoredTrackedFiles", "discardBackupsList",
        ] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Read)), "{op}");
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "旧组件没有 {op} 也能打开仓库");
        }
        for op in ["tagMove", "tagPushForce", "tagFetch", "ignoreFileWrite", "untrackPaths", "discardBackupRestore"] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Write)), "{op}");
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "旧组件没有 {op} 也能打开仓库");
            let missing = optional_unsupported(op, Err(AppError::new("unsupported_op", "x"))).unwrap_err();
            assert_eq!(missing.code, "remote_unsupported", "{op}");
            assert!(definitive_error(&missing.code), "旧组件拒绝时这次写入一定没有生效");
        }
        // 超大区间的分块 / 分页读取可按 readId 取消。
        assert!(FILE_READ_OPS.contains(&"changelogChunk"));
        assert!(FILE_READ_OPS.contains(&"compareFilesPage"));
        // 写入结果字段：标签写入带回标签状态，其余带回各自的结果 DTO。
        assert_eq!(write_result_field("tagMove"), Some("tags"));
        assert_eq!(write_result_field("tagPushForce"), Some("tags"));
        assert_eq!(write_result_field("tagFetch"), Some("tagFetch"));
        assert_eq!(write_result_field("ignoreFileWrite"), Some("ignoreFile"));
        assert_eq!(write_result_field("untrackPaths"), Some("untrack"));
        assert_eq!(write_result_field("discardBackupRestore"), Some("discardRestore"));
    }

    fn tag_range_is_an_optional_bridge_read() {
        assert!(matches!(bridge_kind("tagRange"), Ok(BridgeKind::Read)));
        assert!(BRIDGE_OPTIONAL_OPS.contains(&"tagRange"), "旧组件没有 tagRange 也能打开仓库");
        let missing = optional_unsupported(
            "tagRange",
            Err(AppError::new("unsupported_op", "v2 不支持操作 tagRange。")),
        )
        .unwrap_err();
        assert_eq!(missing.code, "remote_unsupported");
    }

    fn force_push_ops_are_optional_bridge_capabilities() {
        assert!(matches!(bridge_kind("forcePushPreview"), Ok(BridgeKind::Read)));
        assert!(matches!(bridge_kind("forcePushWithLease"), Ok(BridgeKind::Write)));
        assert!(matches!(bridge_kind("pullConfigHint"), Ok(BridgeKind::Read)));
        assert!(BRIDGE_OPTIONAL_OPS.contains(&"pullConfigHint"), "旧组件没有 pullConfigHint 也能打开仓库");
        for op in BRIDGE_OPTIONAL_OPS {
            assert!(BRIDGE_READ_OPS.contains(op) || BRIDGE_WRITE_OPS.contains(op), "{op}");
        }
        let missing = optional_unsupported(
            "forcePushWithLease",
            Err(AppError::new("unsupported_op", "v2 不支持操作 forcePushWithLease。")),
        )
        .unwrap_err();
        assert_eq!(missing.code, "remote_unsupported");
        assert!(missing.message.contains("更新远端组件"));
        assert!(definitive_error(&missing.code), "旧组件拒绝时这次写入一定没有生效");
        // 必需能力缺失仍按原样返回，不被改写成「请更新组件」。
        let required = optional_unsupported("push", Err(AppError::new("unsupported_op", "x"))).unwrap_err();
        assert_eq!(required.code, "unsupported_op");
        assert_eq!(remote_error("lease_rejected").code, "lease_rejected");
        assert!(remote_error("lease_rejected").message.contains("未覆盖"));
    }

    fn ssh_parity_ops_are_optional_bridge_capabilities() {
        for op in ["fileBlame", "blameView", "diffContextLines", "stashDetail", "stashFileDiff", "worktreeBranchPlan"] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Read)), "{op} 是只读桥接");
        }
        for op in ["discardHunks", "discardLines", "stashPop", "worktreeCreate", "worktreeRemoveWithBranches"] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Write)), "{op} 是带回执的写入");
        }
        for op in [
            "fileBlame", "blameView", "discardHunks", "discardLines", "diffContextLines", "stashDetail",
            "stashFileDiff", "stashPop", "worktreeCreate", "worktreeBranchPlan", "worktreeRemoveWithBranches",
        ] {
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "旧组件没有 {op} 也能打开仓库");
            let missing = optional_unsupported(op, Err(AppError::new("unsupported_op", "x"))).unwrap_err();
            assert_eq!(missing.code, "remote_unsupported");
            assert!(missing.message.contains("更新远端组件"), "{op}: {}", missing.message);
        }
        // 完成后把结果 DTO 带回界面：恢复并删除的 stash 结果、新工作区位置、分支处理结果。
        assert_eq!(write_result_field("stashPop"), Some("stash"));
        assert_eq!(write_result_field("worktreeCreate"), Some("worktree"));
        assert_eq!(write_result_field("worktreeRemoveWithBranches"), Some("removal"));
        assert_eq!(write_result_field("discardHunks"), None, "按块放弃只回新状态");
    }

    fn submodule_ops_are_optional_bridge_capabilities() {
        assert!(matches!(bridge_kind("submoduleList"), Ok(BridgeKind::Read)));
        assert!(matches!(bridge_kind("submoduleUpdate"), Ok(BridgeKind::Write)));
        for op in ["submoduleList", "submoduleUpdate"] {
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "旧组件没有 {op} 也能打开仓库");
            let missing = optional_unsupported(op, Err(AppError::new("unsupported_op", "x"))).unwrap_err();
            assert_eq!(missing.code, "remote_unsupported");
        }
        for code in ["submodule_dirty", "submodule_conflict", "submodule_missing"] {
            let mapped = remote_error(code);
            assert_eq!(mapped.code, code, "{code} 保留原分类");
            assert!(mapped.message.contains("未更新"), "{code}: {}", mapped.message);
            assert!(definitive_error(code), "{code} 表示没有运行更新");
        }
        // 更新命令已经运行过：结果以刷新后为准，不算明确未执行。
        assert!(!definitive_error("submodule_failed"));
    }

    fn reflog_ops_are_optional_bridge_capabilities() {
        assert!(matches!(bridge_kind("reflogList"), Ok(BridgeKind::Read)));
        assert!(matches!(bridge_kind("reflogRestorePreview"), Ok(BridgeKind::Read)));
        assert!(matches!(bridge_kind("reflogRestore"), Ok(BridgeKind::Write)));
        assert_eq!(write_result_field("reflogRestore"), Some("reflog"));
        for op in ["reflogList", "reflogRestorePreview", "reflogRestore"] {
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "旧组件没有 {op} 也能打开仓库");
            let missing = optional_unsupported(op, Err(AppError::new("unsupported_op", "x"))).unwrap_err();
            assert_eq!(missing.code, "remote_unsupported");
        }
        for code in [
            "reflog_dirty", "reflog_detached", "reflog_head_changed", "reflog_operation",
            "reflog_same", "reflog_target", "reflog_failed",
        ] {
            let mapped = remote_error(code);
            assert_eq!(mapped.code, code, "{code} 保留原分类");
            assert!(mapped.message.contains("恢复"), "{code}: {}", mapped.message);
            assert!(definitive_error(code), "{code} 表示没有执行 reset");
        }
    }

    fn interactive_rebase_ops_are_optional_bridge_capabilities() {
        assert!(matches!(bridge_kind("interactiveRebasePlan"), Ok(BridgeKind::Read)));
        assert!(matches!(bridge_kind("interactiveRebaseStart"), Ok(BridgeKind::Write)));
        assert_eq!(write_result_field("interactiveRebaseStart"), Some("rebase"));
        for op in ["interactiveRebasePlan", "interactiveRebaseStart"] {
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "旧组件没有 {op} 也能打开仓库");
            let missing = optional_unsupported(op, Err(AppError::new("unsupported_op", "x"))).unwrap_err();
            assert_eq!(missing.code, "remote_unsupported");
        }
        for code in [
            "rebase_dirty", "rebase_detached", "rebase_head_changed", "rebase_operation", "rebase_base",
            "rebase_empty", "rebase_too_many", "rebase_merge_commits", "rebase_plan_invalid", "rebase_noop",
            "rebase_published", "rebase_editor",
        ] {
            let mapped = remote_error(code);
            assert_eq!(mapped.code, code, "{code} 保留原分类");
            assert!(mapped.message.contains("变基"), "{code}: {}", mapped.message);
            assert!(definitive_error(code), "{code} 表示没有改写提交");
        }
        // 「结果未核实」不算确定没有写入。
        assert!(!definitive_error("rebase_unverified"));
    }

    async fn bridged_fields_never_carry_programs_shells_directories_or_environment() {
        let dir = tempfile::tempdir().unwrap();
        let session = test_session(fake_agent(dir.path(), "complete"));
        for forbidden in ["program", "command", "shell", "cwd", "env", "args", "op"] {
            let mut fields = serde_json::Map::new();
            fields.insert("remote".into(), json!("origin"));
            fields.insert(forbidden.into(), json!("x"));
            let request = CallRequest {
                session_id: "session-a".into(),
                op: "fetch".into(),
                fields: Value::Object(fields),
                generation: None,
                read_id: None,
            };
            assert_eq!(
                bridge_fields(&session, &request).unwrap_err().code,
                "invalid_request",
                "{forbidden}"
            );
        }
        // 仓库键由会话决定，调用方给的值被覆盖；generation 原样带上。
        let request = CallRequest {
            session_id: "session-a".into(),
            op: "history".into(),
            fields: json!({"repo":"other/repo","offset":40}),
            generation: Some("7".into()),
            read_id: None,
        };
        let fields = bridge_fields(&session, &request).unwrap();
        assert_eq!(fields["repo"], json!("repo-a"));
        assert_eq!(fields["generation"], json!("7"));
        assert_eq!(fields["offset"], json!(40));
    }

    async fn a_pending_write_blocks_a_second_provider_without_sending_another_write() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteWorktrees::new(dir.path().join("state"));
        let session = test_session(fake_agent(dir.path(), "silent"));
        let journal = session.journal(&state.data);
        state
            .sessions
            .lock()
            .unwrap()
            .insert("session-a".into(), Arc::new(session));

        let first = bridge_call(
            &state,
            CallRequest {
                session_id: "session-a".into(),
                op: "fetch".into(),
                fields: json!({"remote":"origin"}),
                generation: Some("7".into()),
                read_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(first["state"], "unknown");
        assert!(journal.exists(), "没有回执时必须留下待确认记录");
        assert_eq!(requests(dir.path()), vec!["fetch".to_string()]);

        // The alternative provider has independent catalog and peer guards.
        let mut alternate = test_session(fake_agent(dir.path(), "complete"));
        alternate.target.target_id = "alternate-provider".into();
        alternate.peer_identity = "different-route-peer-key".into();
        alternate.peer_revision = "different-route-peer-revision".into();
        alternate.host_identity = "different-negotiated-key".into();
        assert_eq!(journal, alternate.journal(&state.data));
        state.sessions.lock().unwrap().insert("alternate".into(), Arc::new(alternate));
        let second = bridge_call(
            &state,
            CallRequest {
                session_id: "alternate".into(),
                op: "pull".into(),
                fields: json!({}),
                generation: None,
                read_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(second["state"], "unknown");
        assert_eq!(second["operationId"], first["operationId"]);
        assert_eq!(second["op"], "fetch");
        assert_eq!(requests(dir.path()), vec!["fetch".to_string()]);
        let alternate = state.session("alternate").unwrap();
        let operation_id = first["operationId"].as_str().unwrap();
        let mismatch = recover_pending(&state, &alternate, operation_id, None).await.unwrap();
        assert_eq!(mismatch["state"], "unknown");
        assert!(journal.exists());
        assert_eq!(requests(dir.path()), vec!["fetch", "receipt"]);
        state.session("session-a").unwrap().agent.close().await;
        alternate.agent.close().await;
    }

    async fn only_exact_legacy_journals_apply_even_with_the_same_remote_path() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = test_session(fake_agent(dir.path(), "complete"));
        session.worktree_identity = Some("c".repeat(64));
        let record = Pending {
            review_id: None,
            operation_id: Uuid::new_v4().to_string(),
            op: "stage".into(),
            repo: session.repo.clone(),
            worktree_identity: session.worktree_identity.clone(),
            push_commit_id: None,
            draft_digest: None,
        };
        let current = session.journal(dir.path());
        let mut different_host = test_session(fake_agent(dir.path(), "complete"));
        different_host.target.target_id = "other-host".into();
        different_host.host_identity = "other-host-key".into();
        different_host.peer_identity = "other-peer-chain".into();
        different_host.journal_identity = "other-account".into();
        different_host.worktree_identity = session.worktree_identity.clone();
        let foreign = different_host.legacy_journal(dir.path(), &different_host.target.target_id, &different_host.peer_identity);
        let foreign_v2 = different_host.legacy_worktree_journal(dir.path(), &different_host.host_identity);
        save_pending(&foreign, &record).unwrap();
        save_pending(&foreign_v2, &record).unwrap();
        assert!(find_pending(dir.path(), &session).unwrap().is_none());

        let exact = session.legacy_journal(dir.path(), &session.target.target_id, &session.peer_identity);
        save_pending(&exact, &record).unwrap();
        assert_eq!(find_pending(dir.path(), &session).unwrap().unwrap().path, exact);
        save_pending(&current, &record).unwrap();
        assert!(matches!(find_pending(dir.path(), &session), Err(error) if error.code == "remote_journal"));
        assert!(current.is_file() && exact.is_file() && foreign.is_file() && foreign_v2.is_file());
        std::fs::remove_file(exact).unwrap();
        let mut mismatched = record;
        mismatched.worktree_identity = Some("d".repeat(64));
        save_pending(&current, &mismatched).unwrap();
        assert!(matches!(find_pending(dir.path(), &session), Err(error) if error.code == "target_changed"));
        assert!(current.is_file());
        session.agent.close().await;
        different_host.agent.close().await;
    }

    #[cfg(unix)]
    async fn a_bridged_write_completes_only_with_a_matching_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteWorktrees::new(dir.path().join("state"));
        let session = test_session(fake_agent(dir.path(), "complete"));
        let journal = session.journal(&state.data);
        state
            .sessions
            .lock()
            .unwrap()
            .insert("session-a".into(), Arc::new(session));

        let result = bridge_call(
            &state,
            CallRequest {
                session_id: "session-a".into(),
                op: "branchCreate".into(),
                fields: json!({"name":"feature"}),
                generation: None,
                read_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(result["state"], "completed");
        assert_eq!(result["head"], json!("a".repeat(40)));
        assert!(!journal.exists(), "确认完成后必须清掉待确认记录");
        assert_eq!(
            requests(dir.path()),
            vec!["branchCreate".to_string(), "status".to_string()]
        );
        state.session("session-a").unwrap().agent.close().await;
    }

    /// 现在发行的 v1 组件没有这些 op：明确拒绝要按「未生效」收尾并清掉待确认记录，
    /// 而不是留下一条永远核对不掉的写入。
    async fn an_op_the_remote_component_lacks_fails_without_leaving_a_pending_write() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteWorktrees::new(dir.path().join("state"));
        let session = test_session(fake_agent(dir.path(), "unsupported"));
        let journal = session.journal(&state.data);
        state
            .sessions
            .lock()
            .unwrap()
            .insert("session-a".into(), Arc::new(session));

        let result = bridge_call(
            &state,
            CallRequest {
                session_id: "session-a".into(),
                op: "fetch".into(),
                fields: json!({}),
                generation: None,
                read_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(result["state"], "failed");
        assert_eq!(result["code"], "unsupported_operation");
        assert!(result["message"]
            .as_str()
            .is_some_and(|message| message.contains("不支持")));
        assert!(!journal.exists(), "明确未生效的写入不能留下待确认记录");
        assert_eq!(requests(dir.path()), vec!["fetch".to_string()]);
        state.session("session-a").unwrap().agent.close().await;
    }

    /* ---------------- v2 差异分页：总行数是 camelCase，游标优先用对端 ------------- */

    /// 按 offset/limit 分页回 v2 差异帧的假远端组件：总行数、游标形态都由环境变量决定。
    const FAKE_V2_DIFF: &str = r#"
const fs = require("node:fs");
const input = require("node:readline").createInterface({input:process.stdin});
const total = Number(process.env.FAKE_V2_TOTAL || "0");
const fixed = process.env.FAKE_V2_CURSOR || "";
const omit = process.env.FAKE_V2_OMIT === "1";
const log = process.env.FAKE_LOG;
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
input.on("line", line => {
    const req = JSON.parse(line);
    const offset = Number(req.offset || 0);
    const limit = Number(req.limit || 0);
    const take = Math.max(0, Math.min(limit, total - offset));
    const lines = [];
    for (let at = 0; at < take; at += 1) lines.push({text: "line " + (offset + at), eol: "lf"});
    fs.appendFileSync(log, JSON.stringify({offset: offset, cursor: req.cursor || null, context: req.context ?? null, diffAlgorithm: req.diffAlgorithm ?? null}) + "\n");
    const consumed = offset + take;
    const next = consumed < total
        ? (fixed || Buffer.from(JSON.stringify({offset: consumed})).toString("base64url"))
        : null;
    const result = {stateToken: "tok-1", diff: {path: req.path, offset: offset, totalLines: total, lines: lines, binary: false}};
    if (!omit) result.nextCursor = next;
    send({v:2, id:req.id, ok:true, result: result});
});
"#;

    fn fake_v2_diff_agent(dir: &Path, total: u64, cursor: &str, omit: bool) -> AgentTransport {
        let mut command = Command::new("node");
        command
            .args(["-e", FAKE_V2_DIFF])
            .env("FAKE_LOG", dir.join("diff.log"))
            .env("FAKE_V2_TOTAL", total.to_string())
            .env("FAKE_V2_CURSOR", cursor)
            .env("FAKE_V2_OMIT", if omit { "1" } else { "0" })
            .kill_on_drop(true);
        AgentTransport::spawn_v2(&mut command).unwrap()
    }

    fn diff_request(cursor: Option<&str>) -> DiffRequest {
        DiffRequest {
            session_id: "session-a".into(),
            generation: "1".into(),
            path: "a.txt".into(),
            view: "unstaged".into(),
            cursor: cursor.map(str::to_string),
            original: None,
            original_known: None,
            head: None,
            context: None,
            as_text: None,
            diff_algorithm: None,
        }
    }

    fn page_lines(page: &Value) -> Vec<String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(page["data"].as_str().unwrap())
            .unwrap();
        String::from_utf8(bytes)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn diff_requests(dir: &Path) -> Vec<Value> {
        std::fs::read_to_string(dir.join("diff.log"))
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    /// 超过一页的 v2 差异必须能连续翻到最后一页：首页游标非空，末页为 null，
    /// 拼接后的文本既不缺行也不重复。回归点是总行数键：读成 snake_case 时这里只剩一页。
    async fn v2_diff_pages_through_every_line_until_the_peer_says_done() {
        let dir = tempfile::tempdir().unwrap();
        let total = V2_DIFF_PAGE_LINES + 100;
        let session = test_session(fake_v2_diff_agent(dir.path(), total, "", false));
        let mut rendered: Vec<String> = Vec::new();
        let mut cursor: Option<String> = None;
        let mut pages = 0u32;
        loop {
            let page = diff_v2(&session, &diff_request(cursor.as_deref()))
                .await
                .unwrap();
            pages += 1;
            assert!(pages <= 4, "分页没有收敛：第 {pages} 页之后还要下一页");
            rendered.extend(page_lines(&page));
            match page["nextCursor"].as_str() {
                Some(next) => cursor = Some(next.to_string()),
                None => break,
            }
        }
        assert_eq!(pages, 2, "每页 {V2_DIFF_PAGE_LINES} 行、共 {total} 行应当正好两页");
        assert_eq!(rendered.len() as u64, total);
        let last = format!("line {}", total - 1);
        assert_eq!(rendered.first().map(String::as_str), Some("line 0"));
        assert_eq!(rendered.last().map(String::as_str), Some(last.as_str()));
        session.agent.close().await;
    }

    #[cfg(unix)]
    async fn cliora_v2_checks_capability_and_install_offer_before_writing() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let helper = root.join("cliora");
        std::fs::write(&helper, r#"#!/bin/sh
cd -- "$(dirname "$0")" || exit 1
case "$2" in
  version|list|probe-v2) cat "$2.json" ;;
  *) touch wrote; exit 1 ;;
esac
"#).unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        let target = json!({
            "targetId": "host-a", "targetRevision": "catalog-a", "name": "A",
            "host": "test.invalid", "port": 22, "user": "test", "authMethod": "key",
        });
        let write = |name: &str, value: Value| std::fs::write(root.join(name), value.to_string()).unwrap();
        write("version.json", json!({"protocol":1,"capabilities":[]}));
        write("list.json", json!({"protocol":1,"targets":[target]}));
        let mut probe = json!({
            "system":"Linux","architecture":"x86_64","peerRevision":"b".repeat(64),
            "peerIdentity":"c".repeat(64),
        });
        write("probe-v2.json", probe.clone());
        let store = AppStore::open(root.join("state.json"));
        let ssh = RemoteSsh::with_exec(root.join("artifacts"), root.join("unused"), Vec::new());
        let access = V2Access { store: &store, ssh: &ssh, v2_dir: None };
        let mut request = OpenRequest {
            request_id: Uuid::new_v4().to_string(),
            target_id: "host-a".into(),
            target_revision: "catalog-a".into(),
            path: "/repo".into(),
            baseline: None,
            allow_install: false,
            install_confirmation: None,
            review_id: None,
            provision: None,
            replace_pending_provision: None,
            check_pending_provision: None,
            project_host_id: None,
            project_batch: false,
        };
        let progress = Channel::new(|_| Ok(()));
        let absent = connect(Some(&helper), &request, None, None, &progress, &access).await.err().unwrap();
        assert_eq!(absent.code, "cliora_incompatible");
        write("version.json", json!({"protocol":1,"capabilities":["agentV2"]}));
        let absent = connect(Some(&helper), &request, None, None, &progress, &access).await.err().unwrap();
        assert_eq!(absent.code, "agent_artifact_manifest");
        let artifacts = root.join("artifacts");
        std::fs::create_dir(&artifacts).unwrap();
        std::fs::write(artifacts.join("agent"), b"artifact").unwrap();
        std::fs::write(artifacts.join("manifest.json"), json!({
            "format":1,"artifacts":[{"system":"Linux","architecture":"x86_64","file":"agent",
                "version":"1.0.0","sha256":format!("{:x}",Sha256::digest(b"artifact")),"signature":"c2ln",
                "digestSignature":"YXR0"}],
        }).to_string()).unwrap();
        let old_id = Uuid::new_v4().to_string();
        request.provision = Some(crate::remote_provision::RepositoryProvision::Create);
        request.replace_pending_provision = Some(old_id.clone());
        let Opened::NeedsInstall(offer) = connect(Some(&helper), &request, None, None, &progress, &access).await.unwrap() else {
            panic!("missing remote component requires confirmation");
        };
        request.allow_install = true;
        request.replace_pending_provision = Some(Uuid::new_v4().to_string());
        let stale = connect(Some(&helper), &request, Some((*offer).clone()), None, &progress, &access).await.err().unwrap();
        assert_eq!(stale.code, "target_changed");
        assert!(!root.join("wrote").exists(), "changed operation consent must not install or connect");
        request.replace_pending_provision = Some(old_id);
        probe["peerRevision"] = json!("d".repeat(64));
        write("probe-v2.json", probe.clone());
        let stale = connect(Some(&helper), &request, Some(*offer), None, &progress, &access).await.err().unwrap();
        assert_eq!(stale.code, "target_changed");
        assert!(!root.join("wrote").exists(), "mismatched configuration must not install or connect");

        // 主机上已有 Twiglane 的旧版组件：按升级直接传输，不再要求确认。
        // 本用例的连接器在 install-v2 上记下「写入」并失败，足以证明没有停在确认上。
        probe["peerRevision"] = json!("b".repeat(64));
        probe["agentSha256"] = json!("e".repeat(64));
        write("probe-v2.json", probe);
        request.allow_install = false;
        request.replace_pending_provision = None;
        request.provision = None;
        let upgraded = connect(Some(&helper), &request, None, None, &progress, &access).await;
        assert!(!matches!(upgraded, Ok(Opened::NeedsInstall(_))), "an existing older component is upgraded without asking again");
        assert!(root.join("wrote").exists(), "upgrade transfers the bundled component");
    }

    /* ---------------- 断线重连：同一会话原地重建传输 ---------------- */

    /// 与前端 `RECONNECT_FINAL_CODES`（remote-connection.svelte.ts）一致：遇到这些码不自动重试。
    #[cfg(unix)]
    const RECONNECT_FINAL_CODES: &[&str] = &[
        "ssh_host_key_untrusted",
        "ssh_host_key_lookup_unavailable",
        "ssh_peer_unverified",
        "target_changed",
        "target_unavailable",
        "remote_ssh_disabled",
        "agent_install_required",
        "remote_session_closed",
    ];

    #[cfg(unix)]
    fn reconnect_target(target: Target) -> Session {
        let dir = tempfile::tempdir().unwrap();
        let mut session = test_session(fake_agent(dir.path(), "complete"));
        session.target = target;
        session.root = "/repo".into();
        session
    }

    #[cfg(unix)]
    async fn reconnect_stops_for_disabled_switch_or_host_without_connecting() {
        let dir = tempfile::tempdir().unwrap();
        let store = AppStore::open(dir.path().join("state.json"));
        let ssh = RemoteSsh::with_exec(dir.path().join("artifacts"), dir.path().join("missing-ssh"), Vec::new());
        let access = V2Access { store: &store, ssh: &ssh, v2_dir: None };
        let host = store.save_remote_ssh_target(SshTarget {
            id: "host-a".into(), display_name: "A".into(), host: "a.invalid".into(), port: 22,
            user: "deploy".into(), auth_method: "agent".into(), identity_file: None, ssh_config: None,
            default_path: None, enabled: true, shared_host_id: None, revision: 0,
        }).unwrap();
        let old = reconnect_target(Target::native(&host));
        let progress = Channel::new(|_| Ok(()));

        // 总开关关闭：不可重试。
        let error = reconnect_session(&old, None, None, &progress, &access).await.err().unwrap();
        assert_eq!(error.code, "remote_ssh_disabled");
        assert!(RECONNECT_FINAL_CODES.contains(&error.code.as_str()));

        // 主机在主机簿里停用：不可重试，也不会去调用 ssh（这里的 ssh 路径根本不存在）。
        store.set_remote_ssh_enabled(true).unwrap();
        let mut stopped = host.clone();
        stopped.enabled = false;
        store.save_remote_ssh_target(stopped).unwrap();
        let error = reconnect_session(&old, None, None, &progress, &access).await.err().unwrap();
        assert_eq!(error.code, "target_unavailable");
        assert!(RECONNECT_FINAL_CODES.contains(&error.code.as_str()));

        // 主机已删除：同样不可重试。
        store.delete_remote_ssh_target("host-a").unwrap();
        let error = reconnect_session(&old, None, None, &progress, &access).await.err().unwrap();
        assert_eq!(error.code, "target_unavailable");
        old.agent.close().await;
    }

    #[cfg(unix)]
    async fn reconnect_with_an_untrusted_host_key_is_final() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let profile = root.join("profile");
        std::fs::write(&profile, "host a.invalid\nhostname 10.0.0.9\nuser deploy\nport 22\nuserknownhostsfile none\nglobalknownhostsfile none\nrevokedhostkeys none\nproxyjump none\n").unwrap();
        let ssh_path = root.join("ssh");
        std::fs::write(&ssh_path, "#!/bin/sh\nfor arg in \"$@\"; do [ \"$arg\" = \"-G\" ] && { cat \"$STUB_PROFILE\"; exit 0; }; done\necho 'Host key verification failed.' >&2\nexit 255\n").unwrap();
        std::fs::set_permissions(&ssh_path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let store = AppStore::open(root.join("state.json"));
        store.set_remote_ssh_enabled(true).unwrap();
        let host = store.save_remote_ssh_target(SshTarget {
            id: "host-a".into(), display_name: "A".into(), host: "a.invalid".into(), port: 22,
            user: "deploy".into(), auth_method: "agent".into(), identity_file: None, ssh_config: None,
            default_path: None, enabled: true, shared_host_id: None, revision: 0,
        }).unwrap();
        let ssh = RemoteSsh::with_exec(root.join("artifacts"), ssh_path, vec![
            ("STUB_PROFILE".into(), profile.display().to_string()),
        ]);
        let access = V2Access { store: &store, ssh: &ssh, v2_dir: None };
        let old = reconnect_target(Target::native(&host));
        let error = reconnect_session(&old, None, None, &Channel::new(|_| Ok(())), &access).await.err().unwrap();
        assert_eq!(error.code, "ssh_host_key_untrusted");
        assert!(RECONNECT_FINAL_CODES.contains(&error.code.as_str()));
        old.agent.close().await;
    }

    #[cfg(unix)]
    const RECONNECT_AGENT: &str = r#"
const fs = require("node:fs");
const dir = process.argv[1];
const input = require("node:readline").createInterface({input:process.stdin});
const read = name => fs.readFileSync(dir + "/" + name, "utf8").trim();
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
fs.appendFileSync(dir + "/connects", "x\n");
input.on("line", line => {
    const req = JSON.parse(line);
    const ok = result => send({v:2, id:req.id, ok:true, result});
    if (req.op === "hello") {
        return ok({protocol:2, version:"1.0.0", os:"linux", arch:"x86_64",
            journalIdentity:read("journal"), capabilities:JSON.parse(read("caps.json")), features:[]});
    }
    if (req.op === "open" || req.op === "status") {
        return ok({repo:"repo-" + read("connects").length, worktreePath:"/repo", worktreeIdentity:read("worktree"),
            journalIdentity:read("journal"), generation:1, stateToken:"t1",
            snapshot:{generation:1, branch:{name:"main", headOid:"a".repeat(40)}, files:[]}});
    }
    send({v:2, id:req.id, ok:false, error:{code:"unsupported_operation", message:"no"}});
});
"#;

    #[cfg(unix)]
    async fn reconnect_rebuilds_the_transport_and_checks_peer_and_worktree_identity() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let helper = root.join("cliora");
        std::fs::write(&helper, r#"#!/bin/sh
cd -- "$(dirname "$0")" || exit 1
case "$2" in
  version|list|probe-v2) cat "$2.json" ;;
  connect-v2) exec node agent.js "$(pwd)" ;;
  *) touch wrote; exit 1 ;;
esac
"#).unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(root.join("agent.js"), RECONNECT_AGENT.replace("process.argv[1]", "process.argv[2]")).unwrap();
        let write = |name: &str, value: String| std::fs::write(root.join(name), value).unwrap();
        let capabilities: Vec<&str> = ["open", "status", "diff", "reviewIdentity", "receipt", "commit",
            "changeRequestGitState", "changeRequestRemotes", "changeRequestTracking", "fileCopy"]
            .into_iter().chain(BRIDGE_READ_OPS.iter().copied()).chain(BRIDGE_WRITE_OPS.iter().copied())
            .chain(TERMINAL_OPS.iter().copied()).collect();
        write("caps.json", json!(capabilities).to_string());
        write("journal", "4".repeat(64));
        write("worktree", "1".repeat(64));
        write("connects", String::new());
        let target = json!({
            "targetId": "host-a", "targetRevision": "catalog-a", "name": "A",
            "host": "test.invalid", "port": 22, "user": "test", "authMethod": "key",
        });
        write("version.json", json!({"protocol":1,"capabilities":["agentV2"]}).to_string());
        write("list.json", json!({"protocol":1,"targets":[target]}).to_string());
        let artifacts = root.join("artifacts");
        std::fs::create_dir(&artifacts).unwrap();
        std::fs::write(artifacts.join("agent"), b"artifact").unwrap();
        let digest = format!("{:x}", Sha256::digest(b"artifact"));
        std::fs::write(artifacts.join("manifest.json"), json!({
            "format":1,"artifacts":[{"system":"Linux","architecture":"x86_64","file":"agent",
                "version":"1.0.0","sha256":digest,"signature":"c2ln","digestSignature":"YXR0"}],
        }).to_string()).unwrap();
        let mut probe = json!({
            "system":"Linux","architecture":"x86_64","peerRevision":"b".repeat(64),
            "peerIdentity":"c".repeat(64),"agentSha256":digest,
        });
        write("probe-v2.json", probe.to_string());
        let store = AppStore::open(root.join("state.json"));
        let ssh = RemoteSsh::with_exec(artifacts, root.join("unused"), Vec::new());
        let access = V2Access { store: &store, ssh: &ssh, v2_dir: None };
        let request = OpenRequest {
            request_id: Uuid::new_v4().to_string(),
            target_id: "host-a".into(),
            target_revision: "catalog-a".into(),
            path: "/repo".into(),
            baseline: None,
            allow_install: false,
            install_confirmation: None,
            review_id: None,
            provision: None,
            replace_pending_provision: None,
            check_pending_provision: None,
            project_host_id: None,
            project_batch: false,
        };
        let phases = Arc::new(Mutex::new(Vec::<String>::new()));
        let recorded = Arc::clone(&phases);
        let progress: Channel<Progress> = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(text) = body {
                let value: Value = serde_json::from_str(&text).unwrap();
                recorded.lock().unwrap().push(value["phase"].as_str().unwrap().to_owned());
            }
            Ok(())
        });
        let Opened::Worktree(original, _) = connect(Some(&helper), &request, None, None, &progress, &access).await.unwrap() else {
            panic!("fixture opens the repository");
        };
        // 打开按阶段上报：连接主机 → 核对组件 → 打开仓库 → 读取状态。
        assert_eq!(*phases.lock().unwrap(), ["connecting", "verifying", "opening", "reading"]);
        phases.lock().unwrap().clear();

        // 原传输断开后重连：新建一条传输，身份与路径不变，旧传输不再使用。
        original.agent.close().await;
        assert!(!original.agent.is_connected());
        let (session, view) = reconnect_session(&original, Some(&helper), None, &progress, &access).await.unwrap();
        assert!(session.agent.is_connected());
        assert_eq!(session.root, original.root);
        assert_eq!(session.worktree_identity, original.worktree_identity);
        assert_eq!(session.journal_identity, original.journal_identity);
        assert_eq!(view["root"], "/repo");
        assert_eq!(std::fs::read_to_string(root.join("connects")).unwrap().lines().count(), 2);
        assert_eq!(*phases.lock().unwrap(), ["connecting", "verifying", "opening", "reading"]);
        assert!(!root.join("wrote").exists(), "reconnect never installs or writes");
        session.agent.close().await;

        // 同一主机上路径对应的工作树换了身份：不可重试，并关闭刚建的传输。
        write("worktree", "2".repeat(64));
        let error = reconnect_session(&original, Some(&helper), None, &progress, &access).await.err().unwrap();
        assert_eq!(error.code, "target_changed");
        assert!(RECONNECT_FINAL_CODES.contains(&error.code.as_str()));
        write("worktree", "1".repeat(64));

        // SSH 对端身份变了：不再建立会话传输。
        probe["peerIdentity"] = json!("d".repeat(64));
        write("probe-v2.json", probe.to_string());
        let before = std::fs::read_to_string(root.join("connects")).unwrap().lines().count();
        let error = reconnect_session(&original, Some(&helper), None, &progress, &access).await.err().unwrap();
        assert_eq!(error.code, "target_changed");
        assert_eq!(std::fs::read_to_string(root.join("connects")).unwrap().lines().count(), before);

        // 组件被替换成需要确认的版本：不自动安装，返回不可重试码。
        probe["peerIdentity"] = json!("c".repeat(64));
        probe.as_object_mut().unwrap().remove("agentSha256");
        write("probe-v2.json", probe.to_string());
        let error = reconnect_session(&original, Some(&helper), None, &progress, &access).await.err().unwrap();
        assert_eq!(error.code, "agent_install_required");
        assert!(!root.join("wrote").exists());
    }

    /* ---------------- 打开前浏览远端目录 ---------------- */

    #[cfg(unix)]
    const BROWSE_AGENT: &str = r#"
const fs = require("node:fs");
const dir = process.argv[2];
const input = require("node:readline").createInterface({input:process.stdin});
const read = name => fs.readFileSync(dir + "/" + name, "utf8").trim();
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
input.on("line", line => {
    const req = JSON.parse(line);
    fs.appendFileSync(dir + "/ops", JSON.stringify(req) + "\n");
    const ok = result => send({v:2, id:req.id, ok:true, result});
    if (req.op === "hello") {
        return ok({protocol:2, version:"1.0.0", os:"linux", arch:"x86_64",
            journalIdentity:"4".repeat(64), capabilities:JSON.parse(read("caps.json")), features:[]});
    }
    if (req.op === "listDirectory") {
        if (req.path === "/root") {
            return send({v:2, id:req.id, ok:false, error:{code:"permission_denied", message:"没有权限读取远端目录 /root。"}});
        }
        if (req.path === "/crash") process.exit(1);
        const path = req.path || "/home/dev";
        const reply = path === "/bad" ? "/elsewhere" : path;
        return ok({path:reply, parent:"/home", home:"/home/dev", isRepository:false, truncated:false, hiddenCount:0, limit:2000,
            entries:[{name:"app", isDir:true, isRepository:true, readable:true},
                     {name:"locked", isDir:true, isRepository:false, readable:false, reason:"没有读取权限"}]});
    }
    send({v:2, id:req.id, ok:false, error:{code:"unsupported_operation", message:"no"}});
});
"#;

    #[cfg(unix)]
    async fn browse_opens_a_session_without_a_repository_and_reuses_install_confirmation() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let helper = root.join("cliora");
        std::fs::write(&helper, r#"#!/bin/sh
cd -- "$(dirname "$0")" || exit 1
case "$2" in
  version|list|probe-v2) cat "$2.json" ;;
  connect-v2) exec node agent.js "$(pwd)" ;;
  *) touch wrote; exit 1 ;;
esac
"#).unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(root.join("agent.js"), BROWSE_AGENT).unwrap();
        let write = |name: &str, value: String| std::fs::write(root.join(name), value).unwrap();
        let capabilities: Vec<&str> = ["open", "status", "diff", "reviewIdentity", "receipt", "commit",
            "changeRequestGitState", "changeRequestRemotes", "changeRequestTracking", "fileCopy", "listDirectory"]
            .into_iter().chain(BRIDGE_READ_OPS.iter().copied()).chain(BRIDGE_WRITE_OPS.iter().copied())
            .chain(TERMINAL_OPS.iter().copied()).collect();
        write("caps.json", json!(capabilities).to_string());
        let target = json!({
            "targetId": "host-a", "targetRevision": "catalog-a", "name": "A",
            "host": "test.invalid", "port": 22, "user": "test", "authMethod": "key",
        });
        write("version.json", json!({"protocol":1,"capabilities":["agentV2"]}).to_string());
        write("list.json", json!({"protocol":1,"targets":[target]}).to_string());
        let artifacts = root.join("artifacts");
        std::fs::create_dir(&artifacts).unwrap();
        std::fs::write(artifacts.join("agent"), b"artifact").unwrap();
        let digest = format!("{:x}", Sha256::digest(b"artifact"));
        std::fs::write(artifacts.join("manifest.json"), json!({
            "format":1,"artifacts":[{"system":"Linux","architecture":"x86_64","file":"agent",
                "version":"1.0.0","sha256":digest,"signature":"c2ln","digestSignature":"YXR0"}],
        }).to_string()).unwrap();
        let mut probe = json!({
            "system":"Linux","architecture":"x86_64","peerRevision":"b".repeat(64),
            "peerIdentity":"c".repeat(64),
        });
        write("probe-v2.json", probe.to_string());
        let store = AppStore::open(root.join("state.json"));
        let ssh = RemoteSsh::with_exec(artifacts, root.join("unused"), Vec::new());
        let access = V2Access { store: &store, ssh: &ssh, v2_dir: None };
        let state = Arc::new(RemoteWorktrees::new(root.join("data")));
        let mut request = BrowseOpenRequest {
            request_id: Uuid::new_v4().to_string(),
            target_id: "host-a".into(),
            target_revision: "catalog-a".into(),
            allow_install: false,
            install_confirmation: None,
        };

        // 主机上没有组件：停在安装确认，不传输、不连接。
        let Establish::NeedsInstall(offer) = browse_establish(Some(&helper), &request, None, &access).await.unwrap() else {
            panic!("missing component requires confirmation before browsing");
        };
        assert!(!root.join("wrote").exists() && !root.join("ops").exists());
        let offered = state.offer_install(*offer);
        assert_eq!(offered["kind"], "install_required");
        assert_eq!(offered["version"], "1.0.0");
        let confirmation = offered["confirmationId"].as_str().unwrap().to_owned();
        // 浏览的确认只对浏览有效：拿去打开仓库会被当成目标已变化。
        let offer = state.take_install(true, Some(&confirmation)).unwrap();
        let open = OpenRequest { path: "/repo".into(), allow_install: true, ..request.as_open() };
        let error = connect(Some(&helper), &open, Some(offer.clone()), None, &Channel::new(|_| Ok(())), &access).await.err().unwrap();
        assert_eq!(error.code, "target_changed");
        assert!(state.take_install(true, Some(&confirmation)).is_none(), "一次确认只能取出一次");
        // 确认后的浏览请求走同一安装路径（本用例的连接器在 install-v2 上记下写入并失败）。
        request.allow_install = true;
        request.install_confirmation = Some(confirmation);
        assert!(browse_establish(Some(&helper), &request, Some(offer), &access).await.is_err());
        assert!(root.join("wrote").exists(), "confirmed browse installs the bundled component");
        std::fs::remove_file(root.join("wrote")).unwrap();

        // 组件已就绪：只握手，不发送 open。
        probe["agentSha256"] = json!(digest);
        write("probe-v2.json", probe.to_string());
        request.allow_install = false;
        request.install_confirmation = None;
        let Establish::Ready(established) = browse_establish(Some(&helper), &request, None, &access).await.unwrap() else {
            panic!("installed component connects directly");
        };
        let opened = state.adopt_browse(*established).await.unwrap();
        assert_eq!(opened["kind"], "browse");
        let browse_id = opened["browseId"].as_str().unwrap().to_owned();
        assert!(state.sessions.lock().unwrap().is_empty(), "浏览不建立仓库会话");

        let home = state.browse_list(&browse_id, None, false).await.unwrap();
        assert_eq!(home["path"], "/home/dev");
        assert_eq!(home["entries"][0]["isRepository"], true);
        assert_eq!(home["entries"][1]["readable"], false);
        let listed = state.browse_list(&browse_id, Some("/srv".into()), true).await.unwrap();
        assert_eq!(listed["path"], "/srv");
        let denied = state.browse_list(&browse_id, Some("/root".into()), false).await.err().unwrap();
        assert_eq!(denied.code, "permission_denied");
        assert!(denied.message.contains("没有权限"));
        // 路径在本机先校验；回答的路径不是所问目录时按协议不符拒绝。
        assert_eq!(state.browse_list(&browse_id, Some("srv".into()), false).await.err().unwrap().code, "invalid_path");
        assert_eq!(state.browse_list(&browse_id, Some("/srv/../etc".into()), false).await.err().unwrap().code, "invalid_path");
        assert_eq!(state.browse_list(&browse_id, Some("/bad".into()), false).await.err().unwrap().code, "remote_protocol_mismatch");

        let ops: Vec<Value> = std::fs::read_to_string(root.join("ops")).unwrap().lines()
            .map(|line| serde_json::from_str(line).unwrap()).collect();
        let names: Vec<&str> = ops.iter().map(|op| op["op"].as_str().unwrap()).collect();
        assert_eq!(names, ["hello", "listDirectory", "listDirectory", "listDirectory", "listDirectory"]);
        assert!(ops[1].get("path").is_none(), "缺省路径交给远端解析主目录");
        assert_eq!(ops[1]["showHidden"], false);
        assert_eq!(ops[2]["path"], "/srv");
        assert_eq!(ops[2]["showHidden"], true);

        // 关闭即结束传输；之后的列举明确失败，重复关闭无害。
        let transport = Arc::clone(state.browses.lock().unwrap().get(&browse_id).unwrap());
        state.browse_close(&browse_id).await;
        assert!(!transport.agent.is_connected());
        assert_eq!(state.browse_list(&browse_id, None, false).await.err().unwrap().code, "remote_browse_closed");
        state.browse_close(&browse_id).await;

        // 传输在列举中断开：本次如实失败，会话随即移除，之后明确报“浏览已结束”。
        let Establish::Ready(established) = browse_establish(Some(&helper), &request, None, &access).await.unwrap() else {
            panic!("installed component connects directly");
        };
        let opened = state.adopt_browse(*established).await.unwrap();
        let crashed = opened["browseId"].as_str().unwrap().to_owned();
        let lost = state.browse_list(&crashed, Some("/crash".into()), false).await.err().unwrap();
        assert_eq!(lost.code, "remote_disconnected", "{}", lost.message);
        assert!(state.browses.lock().unwrap().is_empty(), "断开的浏览会话被移除");
        assert_eq!(state.browse_list(&crashed, None, false).await.err().unwrap().code, "remote_browse_closed");

        // 选择器没有关闭会话（例如界面重载）：空闲超时后回收并关闭传输，名额随之释放。
        let Establish::Ready(established) = browse_establish(Some(&helper), &request, None, &access).await.unwrap() else {
            panic!("installed component connects directly");
        };
        let opened = state.adopt_browse(*established).await.unwrap();
        let idle = opened["browseId"].as_str().unwrap().to_owned();
        let transport = Arc::clone(state.browses.lock().unwrap().get(&idle).unwrap());
        assert_eq!(state.reap_browses(Instant::now()).await, 0, "仍在使用中的会话不回收");
        assert!(state.browse_list(&idle, None, false).await.is_ok());
        tokio::time::pause();
        tokio::time::advance(BROWSE_IDLE_TIMEOUT + Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        tokio::time::resume();
        assert!(!transport.agent.is_connected(), "回收时关闭传输");
        assert!(state.browses.lock().unwrap().is_empty());
        assert_eq!(state.browse_list(&idle, None, false).await.err().unwrap().code, "remote_browse_closed");

        // 传输在两次列举之间断开时，后台也会主动回收。
        let Establish::Ready(established) = browse_establish(Some(&helper), &request, None, &access).await.unwrap() else {
            panic!("installed component connects directly");
        };
        let opened = state.adopt_browse(*established).await.unwrap();
        let stale = opened["browseId"].as_str().unwrap().to_owned();
        let transport = Arc::clone(state.browses.lock().unwrap().get(&stale).unwrap());
        transport.agent.close().await;
        tokio::time::timeout(Duration::from_secs(1), async {
            while state.browses.lock().unwrap().contains_key(&stale) {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }).await.expect("断开的会话应被后台回收");

        // 组件没有声明 listDirectory：如实拒绝并关闭传输。
        let without: Vec<&str> = capabilities.iter().copied().filter(|op| *op != "listDirectory").collect();
        write("caps.json", json!(without).to_string());
        let Establish::Ready(established) = browse_establish(Some(&helper), &request, None, &access).await.unwrap() else {
            panic!("installed component connects directly");
        };
        assert_eq!(state.adopt_browse(*established).await.err().unwrap().code, "remote_unsupported");
        assert!(state.browses.lock().unwrap().is_empty());
    }

    fn core_git_enhancement_ops_are_optional_and_cancellable_where_needed() {
        for op in [
            "resetPreview",
            "commitTemplate",
            "lineHistory",
            "resolveRevision",
            "worktreePrunePreview",
            "exportPatch",
            "applyPatchPreview",
            "gitConfigList",
            "gitActivityLog",
            "clearGitActivityLog",
        ] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Read)), "{op} 应为只读桥接");
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "{op} 应为可选能力");
        }
        for op in [
            "resetBranch",
            "stashBranch",
            "deleteRemoteTag",
            "worktreePrune",
            "lockWorktree",
            "unlockWorktree",
            "applyPatch",
            "gitConfigSet",
            "gitConfigUnset",
        ] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Write)), "{op} 应为写入桥接");
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "{op} 应为可选能力");
            assert!(write_result_field(op).is_some(), "{op} 应透传结果载荷");
        }
        assert!(FILE_READ_OPS.contains(&"history"));
        assert!(FILE_READ_OPS.contains(&"lineHistory"));
        // R9 外部工具仅限本地，绝不进入远端桥接白名单。
        for local_only in ["detectExternalTools", "setExternalTools", "openExternalTool", "readPatchFile", "saveReviewMarkdown"] {
            assert!(bridge_kind(local_only).is_err(), "{local_only} 不得进入远端桥接");
        }
    }

    async fn legacy_agent_missing_features_blocks_new_semantic_parameters() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = test_session(fake_agent(dir.path(), "complete"));
        session.features = vec!["syncCredential".into()];

        let cases: &[(&str, Value, &str)] = &[
            ("mergeStart", json!({"mode": "squash"}), "mergeSquash"),
            ("stashState", json!({"stagedOnly": true}), "stashOptions"),
            ("stashSave", json!({"keepIndex": true}), "stashOptions"),
            ("stashSave", json!({"paths": ["a.txt"]}), "stashOptions"),
            ("history", json!({"pickaxe": "needle"}), "historyAdvanced"),
            ("history", json!({"grepRegex": true}), "historyAdvanced"),
            ("history", json!({"firstParent": true}), "historyAdvanced"),
            ("history", json!({"noMerges": true}), "historyAdvanced"),
            ("compareFileDiff", json!({"asText": true}), "historyAdvanced"),
            ("tagCreate", json!({"sign": true}), "tagSignAuth"),
            ("tagPush", json!({"credential": {"username": "a", "password": "b"}}), "tagSignAuth"),
            ("worktreeCreate", json!({"mode": "detach"}), "worktreeModes"),
        ];

        for (op, fields, feature) in cases {
            let err = check_bridge_features(&session, op, fields).unwrap_err();
            assert_eq!(err.code, "remote_unsupported", "{op} without {feature}");
            assert!(err.message.contains("更新远端组件"), "{op}: {}", err.message);
        }

        // 默认参数不触发 feature 门禁，旧组件仍可照常使用既有能力。
        assert!(check_bridge_features(&session, "mergeStart", &json!({"mode": "merge"})).is_ok());
        assert!(check_bridge_features(&session, "stashState", &json!({"includeUntracked": true})).is_ok());
        assert!(check_bridge_features(&session, "history", &json!({"query": "fix"})).is_ok());
        assert!(check_bridge_features(&session, "compareFileDiff", &json!({"asText": false})).is_ok());
        assert!(check_bridge_features(&session, "tagCreate", &json!({"sign": false})).is_ok());
        assert!(check_bridge_features(&session, "worktreeCreate", &json!({"mode": "new-branch"})).is_ok());

        // 声明全部新 feature 后放行。
        session.features.extend([
            "mergeSquash".into(),
            "stashOptions".into(),
            "commitOptions".into(),
            "historyAdvanced".into(),
            "tagSignAuth".into(),
            "worktreeModes".into(),
            "activityLog".into(),
        ]);
        for (op, fields, feature) in cases {
            assert!(
                check_bridge_features(&session, op, fields).is_ok(),
                "{op} should pass with {feature}"
            );
        }
    }

    fn git_ux_enhancement_ops_are_optional_with_result_fields_and_definitive_codes() {
        for op in [
            "restoreCommitFilePreview",
            "commitWorktreeFileDiff",
            "bisectState",
            "cleanPreview",
        ] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Read)), "{op} 应为只读桥接");
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "{op} 应为可选能力");
            let degraded = optional_unsupported(
                op,
                Err(AppError::new("unsupported_op", "legacy agent")),
            )
            .unwrap_err();
            assert_eq!(degraded.code, "remote_unsupported", "{op}");
        }

        let expected_fields = [
            ("branchSwitchWithStash", "switchWithStash"),
            ("restoreCommitFile", "restore"),
            ("bisectStart", "bisect"),
            ("bisectMark", "bisect"),
            ("bisectReset", "bisect"),
            ("cleanUntracked", "clean"),
        ];
        for (op, field) in expected_fields {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Write)), "{op} 应为写入桥接");
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "{op} 应为可选能力");
            assert_eq!(write_result_field(op), Some(field), "{op} 载荷字段");
            let degraded = optional_unsupported(
                op,
                Err(AppError::new("unsupported_op", "legacy agent")),
            )
            .unwrap_err();
            assert_eq!(degraded.code, "remote_unsupported", "{op}");
            assert!(definitive_error(&degraded.code));
        }

        for code in [
            "invalid_mode",
            "switch_blocked_operation",
            "branch_invalid",
            "branch_missing",
            "branch_same",
            "branch_upstream_mismatch",
            "commit_missing",
            "restore_no_parent",
            "restore_conflicted",
            "restore_unsupported_entry",
            "invalid_revision",
            "bisect_invalid_rev",
            "bisect_busy",
            "bisect_dirty",
            "bisect_same_commit",
            "bisect_invalid_range",
            "bisect_invalid_verdict",
            "bisect_not_active",
            "clean_empty",
            "clean_conflicted",
            "clean_nothing",
        ] {
            assert!(definitive_error(code), "{code} 应为预写拒绝码");
        }
        // 已产生部分副作用或已执行 Git 写入失败的码，不得当作预写拒绝跳过回执核对。
        for non_definitive in [
            "switch_after_stash_failed",
            "restore_failed",
            "bisect_start_failed",
            "bisect_mark_failed",
            "bisect_reset_failed",
            "clean_failed",
        ] {
            assert!(!definitive_error(non_definitive), "{non_definitive} 不应跳过回执核对");
        }

        // R7 快捷键配置与 R8 本机 CLI 唤起仅限桌面端，绝不进入远端桥接白名单。
        for local_only in ["setKeybindings", "takeCliLaunch"] {
            assert!(bridge_kind(local_only).is_err(), "{local_only} 不得进入远端桥接");
        }

        // 断连回执恢复路径（remote_error）应保留储藏/分支失败语义，不回退到 ssh_failed。
        for code in [
            "stash_empty",
            "stash_failed",
            "stash_lost",
            "branch_exists",
            "invalid_branch_name",
            "switch_after_stash_failed",
        ] {
            let mapped = remote_error(code);
            assert_eq!(mapped.code, code, "{code} 不应回退到 ssh_failed");
        }
    }

    async fn single_repo_ux_ops_and_feature_gates_degrade_cleanly_for_legacy_agents() {
        for op in ["stashCount", "stashRestoreFilePreview"] {
            assert!(matches!(bridge_kind(op), Ok(BridgeKind::Read)), "{op}");
            assert!(BRIDGE_OPTIONAL_OPS.contains(&op), "{op}");
            let degraded = optional_unsupported(
                op,
                Err(AppError::new("unsupported_op", "legacy agent")),
            )
            .unwrap_err();
            assert_eq!(degraded.code, "remote_unsupported", "{op}");
        }
        assert!(matches!(bridge_kind("stashRestoreFile"), Ok(BridgeKind::Write)));
        assert!(BRIDGE_OPTIONAL_OPS.contains(&"stashRestoreFile"));
        assert_eq!(write_result_field("stashRestoreFile"), Some("restore"));
        assert!(definitive_error("full_file_patch_unsupported"));
        assert!(definitive_error("file_missing"));
        assert!(definitive_error("invalid_oid"));
        assert!(definitive_error("stash_missing"));
        assert!(definitive_error("git_operation_active"));
        assert!(!definitive_error("restore_failed"));

        // 桌面本地设置命令不得进入远端桥接
        for local_only in ["setDiffAlgorithm", "setRepoAutolinks"] {
            assert!(bridge_kind(local_only).is_err(), "{local_only}");
        }

        // 缺少新特性标记时，默认参数放行，非默认参数被 remote_unsupported 拦截
        let dir = tempfile::tempdir().unwrap();
        let mut legacy = test_session(fake_agent(dir.path(), "complete"));
        legacy.features = vec!["historyAdvanced".into()];
        assert!(check_bridge_features(&legacy, "commitDiff", &json!({ "context": 3 })).is_ok());
        assert!(check_bridge_features(
            &legacy,
            "commitDiff",
            &json!({ "context": crate::git::changes::FULL_FILE_CONTEXT })
        )
        .is_ok());
        assert!(check_bridge_features(&legacy, "commitDiff", &json!({ "diffAlgorithm": "myers" })).is_ok());
        assert_eq!(
            check_bridge_features(&legacy, "commitDiff", &json!({ "diffAlgorithm": "histogram" }))
                .unwrap_err()
                .code,
            "remote_unsupported"
        );
        assert_eq!(
            check_bridge_features(&legacy, "commitDiff", &json!({ "context": 6 }))
                .unwrap_err()
                .code,
            "remote_unsupported"
        );
        assert_eq!(
            check_bridge_features(&legacy, "stashFileDiff", &json!({ "context": 6 }))
                .unwrap_err()
                .code,
            "remote_unsupported"
        );
        assert_eq!(
            check_bridge_features(&legacy, "stashFileDiff", &json!({ "asText": true }))
                .unwrap_err()
                .code,
            "remote_unsupported"
        );
        assert_eq!(
            check_bridge_features(&legacy, "patch", &json!({ "context": 6 }))
                .unwrap_err()
                .code,
            "remote_unsupported"
        );
        assert_eq!(
            check_bridge_features(
                &legacy,
                "discardHunks",
                &json!({ "diffAlgorithm": "patience" })
            )
            .unwrap_err()
            .code,
            "remote_unsupported"
        );
        assert_eq!(
            check_bridge_features(
                &legacy,
                "exportPatch",
                &json!({ "source": { "kind": "stash", "oid": "1111111111111111111111111111111111111111" } })
            )
            .unwrap_err()
            .code,
            "remote_unsupported"
        );
        assert!(check_bridge_features(
            &legacy,
            "exportPatch",
            &json!({ "source": { "kind": "worktree" } })
        )
        .is_ok());
        assert_eq!(
            check_bridge_features(&legacy, "history", &json!({ "branches": ["main", "feat"] }))
                .unwrap_err()
                .code,
            "remote_unsupported"
        );
        assert!(check_bridge_features(&legacy, "history", &json!({ "branches": [] })).is_ok());

        // 声明新特性后全部放行
        legacy.features.extend([
            "diff_options".into(),
            "stash_export_patch".into(),
            "history_multi_branches".into(),
        ]);
        assert!(check_bridge_features(
            &legacy,
            "commitDiff",
            &json!({ "diffAlgorithm": "histogram", "context": 6 })
        )
        .is_ok());
        assert!(check_bridge_features(
            &legacy,
            "stashFileDiff",
            &json!({ "diffAlgorithm": "minimal", "context": 15, "asText": true })
        )
        .is_ok());
        assert!(check_bridge_features(
            &legacy,
            "patch",
            &json!({ "diffAlgorithm": "histogram", "context": 6 })
        )
        .is_ok());
        assert!(check_bridge_features(
            &legacy,
            "exportPatch",
            &json!({ "source": { "kind": "stash", "oid": "1111111111111111111111111111111111111111" } })
        )
        .is_ok());
        assert!(check_bridge_features(
            &legacy,
            "history",
            &json!({ "branches": ["main", "feat"] })
        )
        .is_ok());

        // diff_v2：仅在完整文件或 as_text 时禁用 hunksStageable，旧版无 diff_options 拦截非默认参数
        let diff_dir = tempfile::tempdir().unwrap();
        let mut session = test_session(fake_v2_diff_agent(diff_dir.path(), 5, "", false));
        session.hunk_stageable = true;

        // 旧版（无 diff_options）：自定义 context=6 或非默认算法被 remote_unsupported 拒绝，但完整文件仍放行且禁用 hunksStageable
        let mut req_custom = diff_request(None);
        req_custom.context = Some(6);
        assert_eq!(
            diff_v2(&session, &req_custom).await.unwrap_err().code,
            "remote_unsupported"
        );
        let mut req_alg = diff_request(None);
        req_alg.diff_algorithm = Some(crate::model::DiffAlgorithm::Histogram);
        assert_eq!(
            diff_v2(&session, &req_alg).await.unwrap_err().code,
            "remote_unsupported"
        );
        let mut req_full = diff_request(None);
        req_full.context = Some(crate::git::changes::FULL_FILE_CONTEXT);
        let legacy_full = diff_v2(&session, &req_full).await.unwrap();
        assert_eq!(legacy_full["hunksStageable"], json!(false));

        // 新版（含 diff_options）：context=6 + histogram 放行且保持 hunksStageable=true；完整文件与 as_text 仍禁用 hunksStageable
        session.features.push("diff_options".into());
        let mut req_modern = diff_request(None);
        req_modern.context = Some(6);
        req_modern.diff_algorithm = Some(crate::model::DiffAlgorithm::Histogram);
        let modern_page = diff_v2(&session, &req_modern).await.unwrap();
        assert_eq!(modern_page["hunksStageable"], json!(true));
        let sent = diff_requests(diff_dir.path());
        let last_req = sent.last().unwrap();
        assert_eq!(last_req["context"], json!(6));
        assert_eq!(last_req["diffAlgorithm"], json!("histogram"));

        let modern_full = diff_v2(&session, &req_full).await.unwrap();
        assert_eq!(modern_full["hunksStageable"], json!(false));
        let mut req_text = diff_request(None);
        req_text.as_text = Some(true);
        let modern_text = diff_v2(&session, &req_text).await.unwrap();
        assert_eq!(modern_text["hunksStageable"], json!(false));
        session.agent.close().await;
    }

    pub(crate) fn clone_check_has_one_consumer_per_account_and_fingerprint() {
        let active = ActiveClone::acquire("account-a", "repo").unwrap();
        assert!(ActiveClone::acquire("account-a", "repo").is_err());
        assert!(ActiveClone::acquire("account-b", "repo").is_ok());
        assert!(ActiveClone::acquire("account-a", "other").is_ok());
        drop(active);
        assert!(ActiveClone::acquire("account-a", "repo").is_ok());
    }

    #[cfg(unix)]
    pub(crate) async fn upload_delivers_eof_before_waiting_for_install_receipt() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let helper = dir.path().join("cliora");
        std::fs::write(&helper, r#"#!/bin/sh
cat > "$(dirname "$0")/received" || exit 1
printf '{"installed":true,"agentSha256":"%s"}\n' "$5"
"#).unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        let bytes = b"fixture\x00binary".to_vec();
        let artifact = AgentArtifact {
            sha256: format!("{:x}", Sha256::digest(&bytes)),
            bytes,
            version: "1.0.0".into(),
            signature: "c2ln".into(),
            digest_signature: "YXR0".into(),
        };
        let command = component_command(&helper, "install-v2", "host-a", &"a".repeat(64), &artifact).unwrap();
        tokio::time::timeout(Duration::from_secs(5), upload(command, &artifact, &Channel::new(|_| Ok(()))))
            .await.expect("installer did not receive EOF").unwrap();
        assert_eq!(std::fs::read(dir.path().join("received")).unwrap(), artifact.bytes);
    }

    pub(crate) async fn equivalent_status_replies_do_not_interrupt_a_receipt_check() {
        let dir = tempfile::tempdir().unwrap();
        let session = test_session(fake_agent(dir.path(), "complete"));
        session.state_token.lock().unwrap().status_request = 2;
        let first = json!({"generation":7,"stateToken":"first"});
        let newest = json!({"generation":8,"stateToken":"latest"});

        session.remember_state(&first, Some(1)).unwrap();
        session.remember_state(&newest, Some(2)).unwrap();
        session.remember_state(&newest, Some(1)).unwrap();
        assert_eq!(session.remember_state(&first, Some(1)).unwrap_err().code, "stale_state");
        let different_at_same_generation = json!({"generation":8,"stateToken":"wrong"});
        assert_eq!(
            session.remember_state(&different_at_same_generation, Some(1)).unwrap_err().code,
            "stale_state"
        );
        assert_eq!(session.state_token.lock().unwrap().last_state, Some((8, "latest".into())));
        session.agent.close().await;
    }

    pub(crate) async fn diff_payload_says_whether_hunks_can_be_staged() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = test_session(fake_agent(dir.path(), "complete"));
        let patch = json!({"data":"eA==","nextCursor":null});
        let plain = annotate_diff(&session, "unstaged", patch.clone());
        assert_eq!(plain["hunksStageable"], json!(false));
        assert!(plain["hunksStageableReason"].as_str().is_some());

        session.hunk_stageable = true;
        let capable = annotate_diff(&session, "unstaged", patch.clone());
        assert_eq!(capable["hunksStageable"], json!(true));
        assert!(capable["hunksStageableReason"].is_null());
        // 任务差异是只读视图：远端支持按块写入也不能暂存。
        let task = annotate_diff(&session, "task", patch);
        assert_eq!(task["hunksStageable"], json!(false));
        assert!(task["hunksStageableReason"].as_str().is_some());
    }
}
