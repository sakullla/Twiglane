//! v2 协议边界：有界 JSON Lines、请求标识、版本握手与响应帧。
//!
//! 与 v1 的差别只在版本号、能力面和请求上限：一条请求一行、UTF-8、请求最多
//! 8 MiB（`MAX_REQUEST_BYTES`）、普通响应最多 4 MiB、同一通道最多 16 个在途请求。
//! 响应可以乱序返回，客户端按 `id` 匹配，因此取消与选择抢占不需要独占整条通道。

use serde_json::{Map, Value};

use crate::error::AppError;

pub const PROTOCOL: u32 = 2;
/// 一条请求的上限。
///
/// 比 v1 的 128 KiB 宽，是因为文件保存走同一条通道：共享实现的编辑上限是 2 MiB 文本，
/// 进 JSON 后还要按转义放大，v1 的 128 KiB 会让稍大的源文件在远端永远存不进去。上限依然
/// 明确：超过就整条拒绝，不截断正文。
///
/// 这个上限在读取侧就生效：`read_lines` 按块读入，一旦超限就丢弃该行剩余字节并回
/// `request_too_large`，不会先把任意大的行缓冲进内存再判断。
pub const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
/// 文件预览允许 16 MiB 原始资源，经过 base64 包装仍须能通过此上限。
pub const MAX_FILE_RESPONSE_BYTES: usize = 24 * 1024 * 1024;
pub const MAX_IN_FLIGHT: usize = 16;
const MAX_TOKEN: usize = 80;

/// 能力面：客户端据此判断能否操作某类仓库行为，缺项即不支持，不回退本机 Git。
pub const CAPABILITIES: &[&str] = &[
    // 基础（T1）
    "open",
    "provisionRepository",
    "cloneStatus",
    "cancelClone",
    "status",
    "diff",
    "taskReview",
    "taskReviewToken",
    "reviewIdentity",
    "stage",
    "unstage",
    "patch",
    "commit",
    "resumePush",
    "receipt",
    "cancel",
    "cancelRemote",
    // 历史、比较与文件历史（T2）
    "history",
    "fileHistory",
    "commitDetail",
    "commitDiff",
    "compare",
    // 提交与任意两点之间的单文件差异（桌面主窗口已在用，v2 必须同名可用）
    "commitBranches",
    "compareFileDiff",
    // 分支、标签、同步（T2）
    "branchList",
    "branchState",
    "branchTracking",
    "batchSyncPreview",
    "fetchBranches",
    "deleteRemoteBranch",
    "setUpstream",
    "associateUpstream",
    "tagRemoteState",
    "tagRange",
    "branchCreate",
    "branchSwitch",
    "branchRename",
    "branchDelete",
    "branchTrack",
    "branchUpdate",
    "branchPublish",
    "tagState",
    "tagCreate",
    "tagDelete",
    "tagPush",
    "remoteState",
    "changeRequestGitState",
    "changeRequestRemotes",
    "changeRequestTracking",
    "remoteAdd",
    "remoteSetUrl",
    // 远程管理（可选能力）：重命名、删除前预览与删除、推送地址。
    "remoteRename",
    "remoteRemovePreview",
    "remoteRemove",
    "remoteSetPushUrl",
    "fetch",
    "pull",
    "batchSyncApply",
    "push",
    "pushToRemote",
    // 安全强推（可选能力）：预览只读，确认后只带期望值的 lease。
    "forcePushPreview",
    "forcePushWithLease",
    // 分叉拉取标注（可选能力）：只读 pull.rebase，不改配置。
    "pullConfigHint",
    "publishBranch",
    // 子模块（可选能力）：列表只读；初始化/更新与获取同走可取消、可带一次性凭据的远程写入。
    "submoduleList",
    "submoduleUpdate",
    // stash、合并/变基/拣选/回退、修订撤销、worktree（T2）
    "stashState",
    "stashSave",
    "stashApply",
    "stashDelete",
    "mergePreview",
    "mergeSession",
    "mergeStart",
    "mergeComplete",
    "mergeAbort",
    "mergeAbortPreview",
    "conflictView",
    "resolveConflict",
    "cherryPick",
    "revert",
    "revertPreview",
    "undoCommit",
    "undoCommitPreview",
    // 操作记录（可选能力）：列表与恢复预览只读，恢复只用 reset --keep。
    "reflogList",
    "reflogRestorePreview",
    "reflogRestore",
    // 交互式变基（可选能力）：计划只读；开始经同一份编辑器助手（本二进制 --twiglane-rebase-editor）执行。
    "interactiveRebasePlan",
    "interactiveRebaseStart",
    "checkoutCommit",
    "amendCommit",
    "amendCommitPreview",
    "discard",
    "discardPreview",
    "worktrees",
    "worktreeRemove",
    "worktreeRemovalPreview",
    "worktreeRemoveTarget",
    // SSH 远端补齐（可选能力）：逐行追溯、按块/行放弃、展开上下文、临时保存预览与恢复并删除、
    // 新建工作区、删除工作区并删分支。读取只读，写入带回执。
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
    // 打开前浏览远端目录（可选能力）：免仓库会话、只读，给选择器列目录与仓库标记。
    "listDirectory",
    // 文件树、正文与资源、文档来源、路径/全文搜索、内容版本（T3）
    "directory",
    "fileContent",
    "filePreview",
    "fileCopy",
    "projectCandidates",
    "document",
    "documentResource",
    "documentRemoteImage",
    "pathSearch",
    "contentSearch",
    "reviewToken",
    "editSnapshot",
    // 文件与目录写入（T3）：与 stage/commit 同一套锁、令牌与回执
    "editSave",
    "createEntry",
    "copyEntry",
    "moveEntry",
    "deleteEntries",
    "ignorePath",
    // 远端变化事件（T3）：带仓库与单调序号的失效通知
    "events",
    // 远端 PTY 会话（T3）：与仓库 RPC 分离的会话 op
    "terminalProfiles",
    "terminalList",
    "terminalCreate",
    "terminalAttach",
    "terminalInput",
    "terminalResize",
    "terminalRestart",
    "terminalClose",
    // 核心 Git 短板补齐与体验增强（R1–R8、R12，可选能力）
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
    // 高频体验打磨与核心短板补齐（R1–R4，可选能力）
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
    // 标签、配置、忽略规则与放弃备份补强（R2–R6、R8、R10、R17，可选能力）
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
    // 单仓库高频体验增强（R4）：储藏轻量计数与单文件恢复预览/执行（可选能力）
    "stashCount",
    "stashRestoreFilePreview",
    "stashRestoreFile",
];

pub struct Request {
    pub id: String,
    pub op: String,
    pub fields: Map<String, Value>,
    pub large_file_response: bool,
}

/// 请求本身不合法时仍要回答，因此连可用的 `id` 一起带回。
pub struct Rejection {
    pub id: String,
    pub error: AppError,
}

impl Rejection {
    fn new(id: impl Into<String>, code: &str, message: &str) -> Self {
        Self {
            id: id.into(),
            error: AppError::new(code, message),
        }
    }
}

/// 帧标识：1–80 个 ASCII 字母、数字、下划线或连字符。
pub fn token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_TOKEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// 超限的唯一回答：读取侧围栏与解析侧检查共用，两处的 `code` 与文案不会漂移。
///
/// 超限行没有可用的 `id`（帧本身不可信），因此固定用占位 `0`。
pub fn too_large_rejection() -> Rejection {
    let limit = MAX_REQUEST_BYTES / (1024 * 1024);
    Rejection::new(
        "0",
        "request_too_large",
        &format!("请求超过 {limit} MiB，未执行。"),
    )
}

pub fn parse_request(line: &[u8]) -> Result<Request, Rejection> {
    if line.len() > MAX_REQUEST_BYTES {
        return Err(too_large_rejection());
    }
    let value: Value = match serde_json::from_slice(line) {
        Ok(value) => value,
        Err(_) => {
            return Err(Rejection::new(
                "0",
                "invalid_json",
                "请求不是合法的 JSON 行，未执行。",
            ))
        }
    };
    let Value::Object(mut fields) = value else {
        return Err(Rejection::new("0", "invalid_request", "请求必须是对象。"));
    };
    let id = match fields.remove("id") {
        Some(Value::String(id)) if token(&id) => id,
        _ => return Err(Rejection::new("0", "invalid_request", "请求标识无效。")),
    };
    match fields.remove("v") {
        Some(Value::Number(number)) if number.as_u64() == Some(PROTOCOL as u64) => {}
        Some(_) => {
            return Err(Rejection::new(
                id,
                "unsupported_protocol",
                "只接受 v2 协议请求。",
            ))
        }
        None => {
            return Err(Rejection::new(
                id,
                "invalid_request",
                "请求缺少协议版本。",
            ))
        }
    }
    let op = match fields.remove("op") {
        Some(Value::String(op)) if token(&op) => op,
        _ => {
            return Err(Rejection::new(
                id,
                "invalid_request",
                "请求缺少可识别的操作。",
            ))
        }
    };
    let large_file_response = fields.remove("largeFileResponse").and_then(|value| value.as_bool()) == Some(true);
    Ok(Request { id, op, fields, large_file_response })
}

pub fn ok_frame(id: &str, result: Value, limit: usize) -> Vec<u8> {
    let frame = serde_json::json!({ "v": PROTOCOL, "id": id, "ok": true, "result": result });
    bounded(id, frame, limit)
}

pub fn err_frame(id: &str, error: &AppError) -> Vec<u8> {
    let frame = serde_json::json!({ "v": PROTOCOL, "id": id, "ok": false, "error": error });
    bounded(id, frame, MAX_RESPONSE_BYTES)
}

/// 事件帧：不携带请求 `id`，客户端按 `event` 字段分派。
///
/// 事件是「失效通知」，不是请求结果：与请求/响应帧在同一条通道上多路复用，丢了或重复
/// 都不改变仓库状态，客户端只按序号前进。帧体超过单帧上限时由调用方负责切分（终端输出
/// 按字符边界分片），这里只在真的放不下时换成一条说明情况的边界帧，绝不发送半截 JSON。
pub fn event_frame(kind: &str, body: Map<String, Value>) -> Vec<u8> {
    let mut frame = body;
    frame.insert("v".into(), Value::Number(PROTOCOL.into()));
    frame.insert("event".into(), Value::String(kind.to_string()));
    let value = Value::Object(frame);
    let mut bytes = serde_json::to_vec(&value).unwrap_or_default();
    if bytes.len() > MAX_RESPONSE_BYTES {
        bytes = serde_json::to_vec(&serde_json::json!({
            "v": PROTOCOL,
            "event": kind,
            "oversized": true,
        }))
        .unwrap_or_default();
    }
    bytes
}
/// 结果超出单帧上限时换成明确的错误，绝不发送半截 JSON。
fn bounded(id: &str, frame: Value, limit: usize) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(&frame).unwrap_or_default();
    if bytes.len() > limit {
        let error = AppError::new(
            "result_too_large",
            format!("响应超过 {} MiB，请减少每页数量或缩小请求范围。", limit / (1024 * 1024)),
        );
        bytes = serde_json::to_vec(&serde_json::json!({
            "v": PROTOCOL,
            "id": id,
            "ok": false,
            "error": error,
        }))
        .unwrap_or_default();
    }
    bytes
}
