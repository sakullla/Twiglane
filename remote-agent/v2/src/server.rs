//! v2 服务循环：有界 JSONL 请求分派、多路响应、取消与选择抢占、写入回执。
//!
//! 所有仓库语义都调用共享的 Rust 实现（git::ops、git::changes、git::patch）：本模块只负责
//! 协议、会话身份、跨进程写锁和回执，不重新实现 Git 行为。

use std::collections::{BinaryHeap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, Semaphore};

use crate::error::{AppError, SyncEffect};
use crate::events::{self, ChangeFeed};
use crate::git::activity;
use crate::git::bisect;
use crate::git::changelog;
use crate::git::changes;
use crate::git::clean;
use crate::git::command::common_dir_command;
use crate::git::config;
use crate::git::discard_backup;
use crate::git::document::{self, DocumentSource};
use crate::git::files::{self, DeleteMode, RepositoryCreateEntryKind};
use crate::git::gate::RepoWriteLock;
use crate::git::heads;
use crate::git::history::{self, HistoryOptions, HistoryRequest};
use crate::git::ignore_rules;
use crate::git::ops::{self, Backend, RepoState};
use crate::git::patch as patch_ops;
use crate::git::range_files;
use crate::git::rebase_editor;
use crate::git::reflog;
use crate::git::resolve;
use crate::git::runner::RealRunner;
use crate::git::schedule::{internal_request_id, JobKind};
use crate::git::sync;
use crate::git::tag_ops;
use crate::git::tags;
use crate::git::task;
use crate::git::worktree as worktree_ops;
use crate::identity::{git_path, worktree_changed, WorktreeIdentity};
use crate::model::{
    CommitOptions, DiffLineSelection, GitConfigScope, IgnoreFileKind, PatchApplyMode,
    PatchExportSource, RepositorySearchScope, ResetMode, StashOptions, TaskReview, WorktreeCreateMode,
};
use crate::protocol::{self, Request, CAPABILITIES, MAX_IN_FLIGHT, MAX_REQUEST_BYTES, PROTOCOL};
use crate::pty::{self, FrameEvents};
use crate::receipts::{Receipt, ReceiptStore, COMPLETED, FAILED, PARTIAL};
use crate::session::{DiffView, Selection, Session};
use crate::shutdown::Shutdown;
use crate::state::AppStore;
use crate::terminal::{TerminalManager, TerminalProfile, TerminalSnapshot};

const AGENT_NAME: &str = "twiglane-agent/2";
const MAX_FIELD: usize = 4096;
const MAX_DIFF_CURSOR_BYTES: usize = 256;
const MAX_PATHS: usize = 20_000;
const DEFAULT_DIFF_LINES: u32 = 200;
const MAX_DIFF_LINES: u32 = 2000;
const MAX_CONTEXT: u32 = 1_000_000;
const WRITE_LOCK_WAIT: Duration = Duration::from_secs(10);
const MESSAGE_LIMIT: usize = 1024 * 1024;
/// 附着时回放的尾部预算：完整回放可能有 2 MiB，进 JSON 后还会被转义放大。
const MAX_ATTACH_TAIL: usize = 512 * 1024;
/// 单条附着响应的上限：给 JSON 转义与其它字段留出余量。
const ATTACH_FRAME_LIMIT: usize = protocol::MAX_RESPONSE_BYTES - 512 * 1024;

/// 普通 Git RPC 与终端 op 都拒绝的字段：任何 op 都不执行任意程序，终端只接受 PTY 输入。
const EXEC_FIELDS: &[&str] = &[
    "program", "command", "args", "argv", "shell", "cwd", "env", "environment",
];

/// 标准输入关闭后等待在途请求收尾的宽限时间。
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// 一条在途请求的可取消句柄。
///
/// 只翻转本进程的标记只能让「还没开始执行」的请求停下来；访问远程的请求还要同时停止共享
/// `git::sync` 调度器里那条远程命令（排队中或运行中的子进程），否则 cancel 对已经在传输中的
/// fetch/pull/push 毫无作用。因此句柄一并记下这次请求是否访问远程。
struct InFlight {
    flag: Arc<AtomicBool>,
    remote: bool,
    provision: bool,
    stop: Arc<tokio::sync::Notify>,
}

pub struct Context {
    backend: Arc<Backend>,
    journal_identity: OnceLock<Result<String, AppError>>,
    session: Mutex<Option<Session>>,
    cancels: Mutex<HashMap<String, InFlight>>,
    slots: Arc<Semaphore>,
    out: mpsc::Sender<Vec<u8>>,
    replies: mpsc::Sender<Vec<u8>>,
    /// 当前仓库的变化事件源；打开新仓库时替换。
    changes: Mutex<Option<Arc<ChangeFeed>>>,
    /// 远端 PTY 会话：与仓库 RPC 物理分离，只有显式的终端 op 会碰它。
    terminal: Arc<TerminalManager>,
    /// 终端会话 → 仓库键，事件帧据此带上 `repo`。
    terminal_repos: Arc<Mutex<HashMap<String, String>>>,
}

/// 会启动远程命令的操作：取消时必须交给共享 sync 层的取消通道，而不能只看本地标记。
/// 读类只有 `tagRemoteState` 走 ls-remote，它的取消同样经由同一条远程通道生效。
fn remote_op(op: &str) -> bool {
    op == "tagRemoteState" || WriteOp::parse(op).is_some_and(WriteOp::uses_upstream)
}

/// 写操作分类：请求摘要、回执与执行分支都以它为准。
///
/// 每个写入都自成一类，而不是共用「有 operationId 就算同类」：合并、变基、拣选、回退、
/// 修订撤销、stash 和 worktree 的 Git 原子边界不同，回执必须能区分是哪一个动作停在半途。
#[derive(Clone, Copy, PartialEq, Eq)]
enum WriteOp {
    Stage,
    Unstage,
    Patch,
    Commit,
    BranchCreate,
    BranchSwitch,
    BranchRename,
    BranchDelete,
    BranchTrack,
    BranchUpdate,
    BranchPublish,
    SetUpstream,
    AssociateUpstream,
    TagCreate,
    TagDelete,
    TagPush,
    RemoteAdd,
    RemoteSetUrl,
    RemoteRename,
    RemoteRemove,
    RemoteSetPushUrl,
    Fetch,
    SubmoduleUpdate,
    FetchBranches,
    BatchSyncApply,
    Pull,
    Push,
    ResumePush,
    PushToRemote,
    ForcePushWithLease,
    PublishBranch,
    DeleteRemoteBranch,
    StashSave,
    StashApply,
    StashDelete,
    MergeStart,
    MergeComplete,
    MergeAbort,
    ResolveConflict,
    CherryPick,
    Revert,
    UndoCommit,
    ReflogRestore,
    InteractiveRebaseStart,
    CheckoutCommit,
    AmendCommit,
    Discard,
    // 按块/按行放弃（可选能力）：与 patch 同一份快照令牌核对，只改这一个文件。
    DiscardHunks,
    DiscardLines,
    StashPop,
    WorktreeCreate,
    WorktreeRemove,
    WorktreeRemoveTarget,
    WorktreeRemoveWithBranches,
    // 文件与目录写入（T3）：与 Git 写入同一套锁、令牌与回执顺序。
    EditSave,
    IgnorePath,
    CreateEntry,
    CopyEntry,
    MoveEntry,
    DeleteEntries,
    // 核心 Git 短板补齐与体验增强（R1–R8）：可选写入能力，带跨进程写锁与回执。
    ResetBranch,
    StashBranch,
    DeleteRemoteTag,
    WorktreePrune,
    LockWorktree,
    UnlockWorktree,
    ApplyPatch,
    GitConfigSet,
    GitConfigUnset,
    // 高频体验打磨与核心短板补齐（R1–R4）：可选写入能力，带跨进程写锁与回执。
    BranchSwitchWithStash,
    RestoreCommitFile,
    BisectStart,
    BisectMark,
    BisectReset,
    CleanUntracked,
    // 标签、忽略规则与放弃备份补强（R2、R3、R10、R17）：可选写入能力，带跨进程写锁与回执。
    TagMove,
    TagPushForce,
    TagFetch,
    IgnoreFileWrite,
    UntrackPaths,
    DiscardBackupRestore,
    // 单仓库高频体验增强（R4）：储藏单文件恢复（可选写入能力，带写锁与回执）
    StashRestoreFile,
}

/// 全部写入操作：`parse` 与 `name` 用同一份清单，避免协议名和执行分支各记一份。
const WRITE_OPS: &[WriteOp] = &[
    WriteOp::Stage,
    WriteOp::Unstage,
    WriteOp::Patch,
    WriteOp::Commit,
    WriteOp::BranchCreate,
    WriteOp::BranchSwitch,
    WriteOp::BranchRename,
    WriteOp::BranchDelete,
    WriteOp::BranchTrack,
    WriteOp::BranchUpdate,
    WriteOp::BranchPublish,
    WriteOp::SetUpstream,
    WriteOp::AssociateUpstream,
    WriteOp::TagCreate,
    WriteOp::TagDelete,
    WriteOp::TagPush,
    WriteOp::RemoteAdd,
    WriteOp::RemoteSetUrl,
    WriteOp::RemoteRename,
    WriteOp::RemoteRemove,
    WriteOp::RemoteSetPushUrl,
    WriteOp::Fetch,
    WriteOp::SubmoduleUpdate,
    WriteOp::FetchBranches,
    WriteOp::BatchSyncApply,
    WriteOp::Pull,
    WriteOp::Push,
    WriteOp::ResumePush,
    WriteOp::PushToRemote,
    WriteOp::ForcePushWithLease,
    WriteOp::PublishBranch,
    WriteOp::DeleteRemoteBranch,
    WriteOp::StashSave,
    WriteOp::StashApply,
    WriteOp::StashDelete,
    WriteOp::MergeStart,
    WriteOp::MergeComplete,
    WriteOp::MergeAbort,
    WriteOp::ResolveConflict,
    WriteOp::CherryPick,
    WriteOp::Revert,
    WriteOp::UndoCommit,
    WriteOp::ReflogRestore,
    WriteOp::InteractiveRebaseStart,
    WriteOp::CheckoutCommit,
    WriteOp::AmendCommit,
    WriteOp::Discard,
    WriteOp::DiscardHunks,
    WriteOp::DiscardLines,
    WriteOp::StashPop,
    WriteOp::WorktreeCreate,
    WriteOp::WorktreeRemove,
    WriteOp::WorktreeRemoveTarget,
    WriteOp::WorktreeRemoveWithBranches,
    WriteOp::EditSave,
    WriteOp::IgnorePath,
    WriteOp::CreateEntry,
    WriteOp::CopyEntry,
    WriteOp::MoveEntry,
    WriteOp::DeleteEntries,
    WriteOp::ResetBranch,
    WriteOp::StashBranch,
    WriteOp::DeleteRemoteTag,
    WriteOp::WorktreePrune,
    WriteOp::LockWorktree,
    WriteOp::UnlockWorktree,
    WriteOp::ApplyPatch,
    WriteOp::GitConfigSet,
    WriteOp::GitConfigUnset,
    WriteOp::BranchSwitchWithStash,
    WriteOp::RestoreCommitFile,
    WriteOp::BisectStart,
    WriteOp::BisectMark,
    WriteOp::BisectReset,
    WriteOp::CleanUntracked,
    WriteOp::TagMove,
    WriteOp::TagPushForce,
    WriteOp::TagFetch,
    WriteOp::IgnoreFileWrite,
    WriteOp::UntrackPaths,
    WriteOp::DiscardBackupRestore,
    WriteOp::StashRestoreFile,
];

impl WriteOp {
    fn uses_upstream(self) -> bool {
        matches!(
            self,
            Self::Fetch
                | Self::SubmoduleUpdate
                | Self::FetchBranches
                | Self::AssociateUpstream
                | Self::BranchUpdate
                | Self::BranchPublish
                | Self::BatchSyncApply
                | Self::Pull
                | Self::Push
                | Self::ResumePush
                | Self::PushToRemote
                | Self::ForcePushWithLease
                | Self::PublishBranch
                | Self::DeleteRemoteBranch
                | Self::TagPush
                | Self::DeleteRemoteTag
                // 标签强推与拉取访问远程：取消要能停掉这条远程命令。
                | Self::TagPushForce
                | Self::TagFetch
                // 顺手删除远程分支会 push --delete：取消要能停掉这条远程命令。
                | Self::WorktreeRemoveWithBranches
        )
    }

    fn name(self) -> &'static str {
        match self {
            Self::Stage => "stage",
            Self::Unstage => "unstage",
            Self::Patch => "patch",
            Self::Commit => "commit",
            Self::BranchCreate => "branchCreate",
            Self::BranchSwitch => "branchSwitch",
            Self::BranchRename => "branchRename",
            Self::BranchDelete => "branchDelete",
            Self::BranchTrack => "branchTrack",
            Self::BranchUpdate => "branchUpdate",
            Self::BranchPublish => "branchPublish",
            Self::SetUpstream => "setUpstream",
            Self::AssociateUpstream => "associateUpstream",
            Self::TagCreate => "tagCreate",
            Self::TagDelete => "tagDelete",
            Self::TagPush => "tagPush",
            Self::RemoteAdd => "remoteAdd",
            Self::RemoteSetUrl => "remoteSetUrl",
            Self::RemoteRename => "remoteRename",
            Self::RemoteRemove => "remoteRemove",
            Self::RemoteSetPushUrl => "remoteSetPushUrl",
            Self::Fetch => "fetch",
            Self::SubmoduleUpdate => "submoduleUpdate",
            Self::FetchBranches => "fetchBranches",
            Self::BatchSyncApply => "batchSyncApply",
            Self::Pull => "pull",
            Self::Push => "push",
            Self::ResumePush => "resumePush",
            Self::PushToRemote => "pushToRemote",
            Self::ForcePushWithLease => "forcePushWithLease",
            Self::PublishBranch => "publishBranch",
            Self::DeleteRemoteBranch => "deleteRemoteBranch",
            Self::StashSave => "stashSave",
            Self::StashApply => "stashApply",
            Self::StashDelete => "stashDelete",
            Self::MergeStart => "mergeStart",
            Self::MergeComplete => "mergeComplete",
            Self::MergeAbort => "mergeAbort",
            Self::ResolveConflict => "resolveConflict",
            Self::CherryPick => "cherryPick",
            Self::Revert => "revert",
            Self::UndoCommit => "undoCommit",
            Self::ReflogRestore => "reflogRestore",
            Self::InteractiveRebaseStart => "interactiveRebaseStart",
            Self::CheckoutCommit => "checkoutCommit",
            Self::AmendCommit => "amendCommit",
            Self::Discard => "discard",
            Self::DiscardHunks => "discardHunks",
            Self::DiscardLines => "discardLines",
            Self::StashPop => "stashPop",
            Self::WorktreeCreate => "worktreeCreate",
            Self::WorktreeRemove => "worktreeRemove",
            Self::WorktreeRemoveTarget => "worktreeRemoveTarget",
            Self::WorktreeRemoveWithBranches => "worktreeRemoveWithBranches",
            Self::EditSave => "editSave",
            Self::IgnorePath => "ignorePath",
            Self::CreateEntry => "createEntry",
            Self::CopyEntry => "copyEntry",
            Self::MoveEntry => "moveEntry",
            Self::DeleteEntries => "deleteEntries",
            Self::ResetBranch => "resetBranch",
            Self::StashBranch => "stashBranch",
            Self::DeleteRemoteTag => "deleteRemoteTag",
            Self::WorktreePrune => "worktreePrune",
            Self::LockWorktree => "lockWorktree",
            Self::UnlockWorktree => "unlockWorktree",
            Self::ApplyPatch => "applyPatch",
            Self::GitConfigSet => "gitConfigSet",
            Self::GitConfigUnset => "gitConfigUnset",
            Self::BranchSwitchWithStash => "branchSwitchWithStash",
            Self::RestoreCommitFile => "restoreCommitFile",
            Self::BisectStart => "bisectStart",
            Self::BisectMark => "bisectMark",
            Self::BisectReset => "bisectReset",
            Self::CleanUntracked => "cleanUntracked",
            Self::TagMove => "tagMove",
            Self::TagPushForce => "tagPushForce",
            Self::TagFetch => "tagFetch",
            Self::IgnoreFileWrite => "ignoreFileWrite",
            Self::UntrackPaths => "untrackPaths",
            Self::DiscardBackupRestore => "discardBackupRestore",
            Self::StashRestoreFile => "stashRestoreFile",
        }
    }

    fn parse(op: &str) -> Option<Self> {
        WRITE_OPS.iter().copied().find(|candidate| candidate.name() == op)
    }
}


pub async fn serve() -> Result<(), AppError> {
    let (out, mut outgoing) = mpsc::channel::<Vec<u8>>(MAX_IN_FLIGHT * 4);
    let (replies, mut responses) = mpsc::channel::<Vec<u8>>(MAX_IN_FLIGHT);
    let writer = tokio::spawn(async move {
        use tokio::io::AsyncWriteExt;
        let mut stdout = tokio::io::stdout();
        loop {
            let frame = tokio::select! {
                Some(frame) = responses.recv() => frame,
                Some(frame) = outgoing.recv() => frame,
                else => break,
            };
            if stdout.write_all(&frame).await.is_err() {
                break;
            }
            if stdout.write_all(b"\n").await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });

    // 终端和普通请求各有有界队列，共用传输时不会挤掉请求回执。
    let terminal_repos = Arc::new(Mutex::new(HashMap::new()));
    let terminal = Arc::new(TerminalManager::new(Arc::new(FrameEvents::new(
        out.clone(),
        Arc::clone(&terminal_repos),
    ))));
    let context = Arc::new(Context {
        backend: Arc::new(build_backend()),
        journal_identity: OnceLock::new(),
        session: Mutex::new(None),
        cancels: Mutex::new(HashMap::new()),
        slots: Arc::new(Semaphore::new(MAX_IN_FLIGHT)),
        out,
        replies,
        changes: Mutex::new(None),
        terminal,
        terminal_repos,
    });

    let (lines, mut incoming) = mpsc::channel::<Line>(MAX_IN_FLIGHT);
    std::thread::spawn(move || read_lines(lines));

    while let Some(line) = incoming.recv().await {
        match line {
            Line::Frame(bytes) => context.handle_line(&bytes).await,
            // 超限行在读取侧就被丢弃，这里只补一条与解析侧完全一致的拒绝。
            Line::TooLarge => context.reject_too_large().await,
        }
    }
    // 标准输入关闭：等在途请求收尾再结束，不半途丢弃已登记的写入。
    // 连接换代后，已登记的克隆仍由原执行者收尾。新连接按原任务号读取
    // 进度和发出停止信号。普通读取仍沿用短时限。
    let drain = if context.cancels.lock().unwrap().values().any(|entry| entry.provision) {
        Duration::from_secs(600)
    } else {
        DRAIN_TIMEOUT
    };
    let _ = tokio::time::timeout(
        drain,
        context.slots.acquire_many(MAX_IN_FLIGHT as u32),
    )
    .await;
    drop(context);
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, writer).await;
    Ok(())
}

/// 读取侧交给处理循环的一行：正常帧，或「这一行超过 `MAX_REQUEST_BYTES`」的围栏命中。
enum Line {
    Frame(Vec<u8>),
    TooLarge,
}

/// 单次读取的块大小：比上限小得多，超限的行因此不会被整行缓冲。
const READ_CHUNK: usize = 64 * 1024;

/// 按块读标准输入并切行：任何时刻内存里最多只有一条上限内的行。
///
/// 单帧上限是 8 MiB，但客户端可以送来任意大的行。旧实现用 `read_until` 把整行读进
/// 无界 `Vec` 才判断上限，等于把内存交给对端；这里改成边读边算长度，越过上限就立刻
/// 丢弃该行剩余字节并交一条 `TooLarge`，下一个换行处恢复切行，通道本身不会再变大。
fn read_lines(sender: mpsc::Sender<Line>) {
    use std::io::Read;
    let stdin = std::io::stdin();
    let mut handle = stdin.lock();
    let mut line: Vec<u8> = Vec::new();
    // 已判定超限、正在丢弃剩余字节：到下一个换行为止都不再累积。
    let mut discarding = false;
    let mut chunk = [0u8; READ_CHUNK];
    loop {
        let read = match handle.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        let mut start = 0;
        while start < read {
            let rest = &chunk[start..read];
            let newline = rest.iter().position(|byte| *byte == b'\n');
            match newline {
                Some(index) => {
                    if !discarding {
                        push_bounded(&mut line, &rest[..index], &mut discarding, &sender);
                    }
                    discarding = false;
                    if !deliver(&sender, std::mem::take(&mut line)) {
                        return;
                    }
                    start += index + 1;
                }
                None => {
                    if !discarding {
                        push_bounded(&mut line, rest, &mut discarding, &sender);
                    }
                    start = read;
                }
            }
        }
    }
    // 标准输入结束时残留的最后一帧按同样规则处理：`read_until` 原本也接受无结尾换行的帧。
    if !discarding {
        let _ = deliver(&sender, line);
    }
}

/// 交出一帧；通道已关闭时返回 false（读线程没有继续的意义）。空行直接跳过。
fn deliver(sender: &mpsc::Sender<Line>, line: Vec<u8>) -> bool {
    line.is_empty() || sender.blocking_send(Line::Frame(line)).is_ok()
}

/// 追加一段字节并在越过上限时立即收手：清空缓冲、发一条 `TooLarge`、转入丢弃状态。
fn push_bounded(
    line: &mut Vec<u8>,
    bytes: &[u8],
    discarding: &mut bool,
    sender: &mpsc::Sender<Line>,
) {
    if line.len().saturating_add(bytes.len()) > MAX_REQUEST_BYTES {
        line.clear();
        *discarding = true;
        let _ = sender.blocking_send(Line::TooLarge);
        return;
    }
    line.extend_from_slice(bytes);
    while line.last().is_some_and(|byte| *byte == b'\r') {
        line.pop();
    }
}

fn build_backend() -> Backend {
    let store = AppStore::open(state_dir().join("settings.json"));
    let runner = RealRunner::default();
    Backend::new(store, runner, Arc::new(Shutdown::new()))
        .with_activity_source(crate::model::GitActivitySource::Remote)
}

/// agent 自己的状态目录，与 v1 的安装目录和桌面设置互不影响。
fn state_dir() -> PathBuf {
    std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("state"))
        })
        .unwrap_or_else(|| std::env::temp_dir().join("twiglane-agent-v2"))
        .join("twiglane")
        .join("agent")
        .join("v2")
}

pub fn host_name() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .filter(|name| !name.trim().is_empty())
        .or_else(|| {
            std::fs::read_to_string("/etc/hostname")
                .ok()
                .map(|text| text.trim().to_string())
                .filter(|name| !name.is_empty())
        })
        .unwrap_or_else(|| "unknown".to_string())
}
impl Context {
    fn journal_identity(&self) -> Result<&str, AppError> {
        self.journal_identity
            .get_or_init(crate::journal_identity::load)
            .as_deref()
            .map_err(Clone::clone)
    }

    /// 读取侧围栏命中：与解析侧超限拒绝同一份 `code` 与文案，且不执行任何东西。
    async fn reject_too_large(&self) {
        let rejection = protocol::too_large_rejection();
        let _ = self.replies.send(protocol::err_frame(&rejection.id, &rejection.error)).await;
    }

    async fn handle_line(self: &Arc<Self>, line: &[u8]) {
        match protocol::parse_request(line) {
            Ok(request) => self.dispatch(request).await,
            Err(rejection) => {
                let _ = self.replies.send(protocol::err_frame(&rejection.id, &rejection.error)).await;
            }
        }
    }

    async fn dispatch(self: &Arc<Self>, request: Request) {
        if request.op == "cancel" {
            let result = self.cancel(&request.fields);
            self.finish(&request.id, result, protocol::MAX_RESPONSE_BYTES).await;
            return;
        }
        let permit = match Arc::clone(&self.slots).try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                self.finish(
                    &request.id,
                    Err(AppError::new("remote_busy", "远端请求已满，请稍后重试。")),
                    protocol::MAX_RESPONSE_BYTES,
                ).await;
                return;
            }
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(tokio::sync::Notify::new());
        self.cancels
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(
                request.id.clone(),
                InFlight {
                    flag: Arc::clone(&cancel),
                    remote: remote_op(&request.op),
                    provision: request.op == "provisionRepository",
                    stop: Arc::clone(&stop),
                },
            );
        let context = Arc::clone(self);
        tokio::spawn(async move {
            let id = request.id.clone();
            let limit = file_response_limit(&request);
            let result = if matches!(request.op.as_str(), "listDirectory" | "directory" | "fileContent" | "filePreview" | "fileCopy" | "projectCandidates"
                | "document" | "documentResource" | "documentRemoteImage" | "pathSearch" | "contentSearch" | "editSnapshot" | "history" | "lineHistory"
                | "changelogChunk" | "compareFilesPage")
            {
                tokio::select! {
                    biased;
                    _ = stop.notified() => Err(AppError::new("cancelled", "请求已取消，未继续。")),
                    result = context.run(&request, &cancel) => result,
                }
            } else {
                context.run(&request, &cancel).await
            };
            context
                .cancels
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .remove(&id);
            context.finish(&id, result, limit).await;
            drop(permit);
        });
    }

    async fn finish(&self, id: &str, result: Result<Value, AppError>, limit: usize) {
        let frame = match result {
            Ok(value) => protocol::ok_frame(id, value, limit),
            Err(error) => protocol::err_frame(id, &error),
        };
        let _ = self.replies.send(frame).await;
    }
    async fn run(&self, request: &Request, cancel: &Arc<AtomicBool>) -> Result<Value, AppError> {
        // 普通 Git RPC 没有「执行程序」这一维：仓库操作只经共享 Git 实现执行。任何请求带上
        // program/command/shell/cwd/env 都必须被拒绝；显式终端会话也不例外——它接受的是
        // PTY 输入（data），不是要执行的程序名或参数。
        if let Some(key) = request
            .fields
            .keys()
            .find(|key| EXEC_FIELDS.contains(&key.as_str()))
        {
            return Err(AppError::new(
                "invalid_request",
                format!(
                    "{} 不接受字段 {key}：任何 op 都不执行任意程序。",
                    safe_op(&request.op)
                ),
            ));
        }
        match request.op.as_str() {
            "hello" => self.hello(&request.fields),
            "open" => self.open(&request.fields, cancel).await,
            "cloneStatus" | "cancelClone" => {
                if self.session.lock().unwrap().is_some() {
                    return Err(AppError::new("provision_session", "请从独立连接核对原克隆任务。"));
                }
                self.journal_identity()?;
                let operation_id = string_field(&request.fields, "operationId")?;
                let fingerprint = string_field(&request.fields, "fingerprint")?;
                crate::provision::clone_status(
                    &self.backend, &operation_id, &fingerprint, request.op == "cancelClone",
                ).await
            }
            "provisionRepository" => {
                if self.session.lock().unwrap().is_some() {
                    return Err(AppError::new("provision_session", "请从新的 SSH 连接创建或克隆仓库。"));
                }
                self.journal_identity()?;
                let path = string_field(&request.fields, "path")?;
                let operation_id = string_field(&request.fields, "operationId")?;
                let operation = deserialize_field(&request.fields, "operation")?;
                check_cancel(cancel)?;
                crate::provision::run(&self.backend, &path, &operation_id, operation).await
            }
            // 打开仓库之前的目录浏览：不需要仓库会话，只读。
            "listDirectory" => list_directory_request(&request.fields, cancel).await,
            "status" => self.status(&request.fields, cancel).await,
            "diff" => self.diff(&request.fields, cancel).await,
            "taskReview" => self.task_review(&request.fields, cancel).await,
            "taskReviewToken" => self.task_review_token(&request.fields, cancel).await,
            "reviewIdentity" => self.review_identity(&request.fields, cancel).await,
            // 历史、比较与文件历史：只按页读取当前选择。
            "history" => self.history(&request.fields, cancel).await,
            "fileHistory" => self.file_history(&request.fields, cancel).await,
            "commitDetail" => self.commit_detail(&request.fields, cancel).await,
            "commitDiff" => self.commit_diff(&request.fields, cancel).await,
            "compare" => self.compare(&request.fields, cancel).await,
            // 分支、标签、同步、stash、合并会话与 worktree 的只读入口。
            "branchList" => self.branches(&request.fields, cancel).await,
            "tagState" => self.tag_state(&request.fields, cancel).await,
            "remoteState" => self.remote_state(&request.fields, cancel).await,
            "forcePushPreview" => self.force_push_preview(&request.fields, cancel).await,
            "reflogList" => self.reflog_list(&request.fields, cancel).await,
            "reflogRestorePreview" => self.reflog_restore_preview(&request.fields, cancel).await,
            "interactiveRebasePlan" => self.interactive_rebase_plan(&request.fields, cancel).await,
            "pullConfigHint" => self.pull_config_hint(&request.fields, cancel).await,
            "submoduleList" => self.submodule_list(&request.fields, cancel).await,
            // 逐行追溯、展开上下文与临时保存预览（可选能力）：只读，调用共享实现。
            "fileBlame" => self.file_blame(&request.fields, cancel).await,
            "blameView" => self.blame_view(&request.fields, cancel).await,
            "diffContextLines" => self.diff_context_lines(&request.fields, cancel).await,
            "stashDetail" => self.stash_detail(&request.fields, cancel).await,
            "stashFileDiff" => self.stash_file_diff(&request.fields, cancel).await,
            "stashCount" => self.stash_count(&request.fields, cancel).await,
            "stashRestoreFilePreview" => {
                self.stash_restore_file_preview(&request.fields, cancel)
                    .await
            }
            "worktreeBranchPlan" => self.worktree_branch_plan(&request.fields, cancel).await,
            "remoteRemovePreview" => self.remote_remove_preview(&request.fields, cancel).await,
            // 核心 Git 短板补齐与体验增强（R1–R8、R12）只读入口。
            "resetPreview" => self.reset_preview(&request.fields, cancel).await,
            "commitTemplate" => self.commit_template(&request.fields, cancel).await,
            "lineHistory" => self.line_history(&request.fields, cancel).await,
            "resolveRevision" => self.resolve_revision(&request.fields, cancel).await,
            "worktreePrunePreview" => self.worktree_prune_preview(&request.fields, cancel).await,
            "exportPatch" => self.export_patch(&request.fields, cancel).await,
            "applyPatchPreview" => self.apply_patch_preview(&request.fields, cancel).await,
            "gitConfigList" => self.git_config_list(&request.fields, cancel).await,
            "gitActivityLog" => self.git_activity_log(&request.fields),
            "clearGitActivityLog" => self.clear_git_activity_log(&request.fields),
            // 高频体验打磨与核心短板补齐（R2–R4）只读入口。
            "restoreCommitFilePreview" => self.restore_commit_file_preview(&request.fields, cancel).await,
            "commitWorktreeFileDiff" => self.commit_worktree_file_diff(&request.fields, cancel).await,
            "bisectState" => self.bisect_state(&request.fields, cancel).await,
            "cleanPreview" => self.clean_preview(&request.fields, cancel).await,
            // 标签、配置、忽略规则与放弃备份补强只读入口（可选能力）。
            "tagVerify" => self.tag_verify(&request.fields, cancel).await,
            "changelogChunk" => self.changelog_chunk(&request.fields, cancel).await,
            "compareFilesPage" => self.compare_files_page(&request.fields, cancel).await,
            "gitConfigListAll" => self.git_config_list_all(&request.fields, cancel).await,
            "ignoreFileRead" => self.ignore_file_read(&request.fields, cancel).await,
            "ignoredTrackedFiles" => self.ignored_tracked_files(&request.fields, cancel).await,
            "discardBackupsList" => self.discard_backups_list(&request.fields, cancel).await,
            op @ ("changeRequestGitState" | "changeRequestRemotes" | "changeRequestTracking") => {
                self.change_request_facts(op, &request.fields, cancel).await
            }
            "stashState" => self.stash_state(&request.fields, cancel).await,
            "mergePreview" => self.merge_preview(&request.fields, cancel).await,
            "mergeSession" => self.merge_session(&request.fields, cancel).await,
            "conflictView" => self.conflict_view(&request.fields, cancel).await,
            "mergeAbortPreview" => self.write_preview(WriteOp::MergeAbort, &request.fields, cancel).await,
            "revertPreview" => self.write_preview(WriteOp::Revert, &request.fields, cancel).await,
            "undoCommitPreview" => self.write_preview(WriteOp::UndoCommit, &request.fields, cancel).await,
            "amendCommitPreview" => self.write_preview(WriteOp::AmendCommit, &request.fields, cancel).await,
            "discardPreview" => self.write_preview(WriteOp::Discard, &request.fields, cancel).await,
            "cancelRemote" => {
                let session = self.session(&request.fields)?;
                Ok(json!({"repo": session.key, "cancelled": self.stop_remote()}))
            }
            "worktrees" => self.worktrees(&request.fields, cancel).await,
            "worktreeRemovalPreview" => self.worktree_removal_preview(&request.fields, cancel).await,
            // 主窗口已在调用、v2 必须同名可用的只读入口。
            "branchState" => self.branch_state(&request.fields, cancel).await,
            "batchSyncPreview" => {
                let session = self.repo_session(&request.fields).await?;
                check_cancel(cancel)?;
                let preview = crate::git::batch::preview(
                    &self.backend, &session.key, bool_field(&request.fields, "fetch"), internal_request_id(),
                ).await?;
                check_cancel(cancel)?;
                Ok(json!({ "repo": session.key, "batchSyncPreview": preview }))
            }
            "branchTracking" => self.branch_tracking(&request.fields, cancel).await,
            "tagRemoteState" => self.tag_remote_state(&request.fields, cancel).await,
            // 标签视图的区间读取（可选能力）：调用与桌面同一份实现。
            "tagRange" => self.tag_range(&request.fields, cancel).await,
            "commitBranches" => self.commit_branches(&request.fields, cancel).await,
            "compareFileDiff" => self.compare_file_diff(&request.fields, cancel).await,
            // 文件树、正文与资源、文档来源、搜索与内容版本（T3）。
            "directory" => self.directory(&request.fields, cancel).await,
            "fileContent" => self.file_content(&request.fields, cancel).await,
            "filePreview" => self.file_preview(&request.fields, cancel).await,
            "fileCopy" => self.file_copy(&request.fields, cancel).await,
            "projectCandidates" => self.project_candidates(&request.fields, cancel).await,
            "document" => self.document(&request.fields, cancel).await,
            "documentResource" => self.document_resource(&request.fields, cancel).await,
            "documentRemoteImage" => self.document_remote_image(&request.fields, cancel).await,
            "pathSearch" => self.path_search(&request.fields, cancel).await,
            "contentSearch" => self.content_search(&request.fields, cancel).await,
            "reviewToken" => self.review_token(&request.fields, cancel).await,
            "editSnapshot" => self.edit_snapshot(&request.fields, cancel).await,
            // 变化事件游标：通知、聚焦与显式刷新都走同一个入口。
            "events" => self.events(&request.fields),
            // 远端 PTY 会话（与仓库 RPC 分离）。
            "terminalProfiles" => self.terminal_profiles(&request.fields),
            "terminalList" => self.terminal_list(&request.fields),
            "terminalCreate" => self.terminal_create(&request.fields).await,
            "terminalAttach" => self.terminal_attach(&request.fields),
            "terminalInput" => self.terminal_input(&request.fields).await,
            "terminalResize" => self.terminal_resize(&request.fields),
            "terminalRestart" => self.terminal_restart(&request.fields).await,
            "terminalClose" => self.terminal_close(&request.fields).await,
            "receipt" => self.receipt(&request.fields),
            other => match WriteOp::parse(other) {
                Some(op) => self.write(op, &request.fields).await,
                None => Err(AppError::new(
                    "unsupported_op",
                    format!("v2 不支持操作 {}。", safe_op(other)),
                )),
            },
        }
    }

    fn hello(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let client = optional_string_field(fields, "client")?.unwrap_or_default();
        Ok(json!({
            "protocol": PROTOCOL,
            "agent": AGENT_NAME,
            "version": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "host": host_name(),
            "client": client,
            "capabilities": CAPABILITIES,
            // 可选特性：不是 op，旧组件没有时桌面端按不支持处理。
            "features": AGENT_FEATURES,
            "receipts": "git-common-dir",
            "provisionReceiptVersion": crate::remote_provision::PROVISION_RECEIPT_VERSION,
            "journalIdentity": self.journal_identity()?,
            "generation": "numeric",
            "stateToken": "opaque",
        }))
    }

    async fn open(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let journal_identity = self.journal_identity()?;
        let baseline = baseline_field(fields)?.map(str::to_owned);
        let expected_identity = optional_string_field(fields, "worktreeIdentity")?;
        let path = string_field(fields, "path")?;
        check_cancel(cancel)?;
        let opened = ops::open_repository(&self.backend, &path, internal_request_id()).await?;
        let root = PathBuf::from(&opened.summary.path);
        let state: RepoState =
            ops::state_token(&self.backend, &root, internal_request_id()).await?;
        let git_dir = self.common_dir(&root).await?;
        let identity = WorktreeIdentity::read(&self.backend, &root).await?;
        if expected_identity
            .as_ref()
            .is_some_and(|expected| expected != &identity.digest)
        {
            return Err(worktree_changed());
        }
        let session = Session::new(
            root,
            opened.summary.path.clone(),
            git_dir,
            state.clone(),
            identity,
            baseline,
        )?;
        let review = self.bound_task_review(&session, opened.generation, false).await?;
        check_cancel(cancel)?;
        // 变化事件源与仓库同生命周期：watch 不可用时如实降级，不启动任何轮询。
        let feed = ChangeFeed::start(
            &session.key,
            &session.root,
            &session.git_dir,
            self.out.clone(),
        );
        let degraded = feed.degraded();
        *self
            .changes
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(feed);
        *self
            .session
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(session.clone());
        Ok(json!({
            "protocol": PROTOCOL,
            "agent": AGENT_NAME,
            "repo": opened.summary.path,
            "root": opened.summary.path,
            "name": opened.summary.name,
            "host": host_name(),
            "generation": opened.generation,
            "stateToken": state.token,
            "snapshot": opened.snapshot,
            "draft": opened.draft,
            "abbrevLength": opened.abbrev_length,
            // 远端变化事件经有序通知帧推送；watch 不可用时为 true，只剩显式刷新。
            "watchDegraded": degraded,
            "events": "notification",
            "capabilities": CAPABILITIES,
            "journalIdentity": journal_identity,
            "worktreeIdentity": session.identity.digest,
            "worktreePath": session.identity.path,
            "baseline": session.baseline,
            "reviewFiles": review_file_paths(review.as_ref()),
            "reviewFilesTruncated": review.is_some_and(|review| review.files_truncated),
        }))
    }
    async fn status(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        check_bound_baseline(&session, fields)?;
        let generation = match optional_u64_field(fields, "generation")? {
            Some(generation) => generation,
            None => self.backend.scheduler.current_generation(&session.key),
        };
        check_cancel(cancel)?;
        let snapshot = ops::refresh_status(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        let state: RepoState =
            ops::state_token(&self.backend, &session.root, internal_request_id()).await?;
        // A branch switch or rewrite can invalidate the review range while
        // leaving the worktree usable for ordinary repository operations.
        let (review, review_error) =
            match self.bound_task_review(&session, snapshot.generation, false).await {
                Ok(review) => (review, None),
                Err(error) => (None, Some(error)),
            };
        session.set_state(state.clone());
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": snapshot.generation,
            "stateToken": state.token,
            "snapshot": snapshot,
            "worktreeIdentity": session.identity.digest,
            "worktreePath": session.identity.path,
            "baseline": session.baseline,
            "reviewFiles": review_file_paths(review.as_ref()),
            "reviewFilesTruncated": review.is_some_and(|review| review.files_truncated),
            "reviewError": review_error,
        }))
    }

    async fn check_identity(&self, session: &Session) -> Result<(), AppError> {
        let identity = WorktreeIdentity::read(&self.backend, &session.root).await?;
        if identity.digest != session.identity.digest || identity.path != session.identity.path {
            return Err(worktree_changed());
        }
        // A linked worktree can keep its own Git directory while its
        // commondir points to another store for refs, objects and writes.
        let common_dir = self.common_dir(&session.root).await?;
        session.git_dir_identity.check(&common_dir)
    }

    async fn review_identity(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "worktreeIdentity": session.identity.digest,
            "worktreePath": session.identity.path,
        }))
    }

    async fn bound_task_review(
        &self,
        session: &Session,
        generation: u64,
        include_commits: bool,
    ) -> Result<Option<TaskReview>, AppError> {
        let Some(baseline) = session.baseline.as_deref() else {
            return Ok(None);
        };
        let review = task::task_review(
            &self.backend,
            &session.key,
            baseline,
            generation,
            internal_request_id(),
            include_commits,
        )
        .await?;
        // The shared local reader also accepts refs and peels tags. A remote
        // review source must identify the commit itself.
        if review.baseline_oid != baseline {
            return Err(invalid_baseline());
        }
        Ok(Some(review))
    }

    async fn task_review(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        check_bound_baseline(&session, fields)?;
        check_cancel(cancel)?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        let include_commits = field(fields, "includeCommits").and_then(Value::as_bool).unwrap_or(true);
        let review = self
            .bound_task_review(&session, generation, include_commits)
            .await?
            .ok_or_else(invalid_baseline)?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "generation": review.generation, "review": review }))
    }

    async fn task_review_token(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        check_bound_baseline(&session, fields)?;
        let baseline = session.baseline.as_deref().ok_or_else(invalid_baseline)?;
        let head = string_field(fields, "head")?;
        let path = string_field(fields, "path")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let token = task::task_review_token(
            &self.backend, &session.key, baseline, &head, &path, generation, internal_request_id(),
        ).await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "token": token }))
    }

    async fn diff(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let path = string_field(fields, "path")?;
        let mut original = optional_string_field(fields, "original")?;
        let view = match string_field(fields, "view")?.as_str() {
            "staged" => DiffView::Staged,
            "unstaged" => DiffView::Unstaged,
            "task" => DiffView::Task,
            _ => {
                return Err(AppError::new(
                    "invalid_view",
                    "差异视图只能是 staged、unstaged 或 task。",
                ))
            }
        };
        let offset = u32::try_from(optional_u64_field(fields, "offset")?.unwrap_or(0))
            .map_err(|_| AppError::new("invalid_request", "差异偏移超出范围。"))?;
        let limit = optional_u64_field(fields, "limit")?
            .map(|limit| limit.clamp(1, u64::from(MAX_DIFF_LINES)) as u32)
            .unwrap_or(DEFAULT_DIFF_LINES);
        let context = optional_u64_field(fields, "context")?
            .map(|context| context.min(u64::from(MAX_CONTEXT)) as u32)
            .unwrap_or(3);
        let as_text = bool_field(fields, "asText");
        let diff_algorithm = optional_diff_algorithm(fields)?;
        let selection = Selection {
            path: path.clone(),
            original: original.clone(),
            view,
        };
        let epoch = session.begin_diff(selection.clone(), offset == 0);
        let cursor = optional_string_field(fields, "cursor")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let task_range = if view == DiffView::Task {
            check_bound_baseline(&session, fields)?;
            let baseline = session.baseline.as_deref().ok_or_else(invalid_baseline)?;
            let state =
                ops::state_token(&self.backend, &session.root, internal_request_id()).await?;
            if optional_string_field(fields, "head")?
                .as_deref()
                .is_some_and(|expected| Some(expected) != state.head.as_deref())
            {
                return Err(cursor_expired());
            }
            Some((baseline, state))
        } else {
            None
        };
        if task_range.is_some() && original.is_none() && !bool_field(fields, "originalKnown") {
            if let Some(review) = self.bound_task_review(&session, generation, false).await? {
                original = review
                    .files
                    .into_iter()
                    .find(|file| file.path == path)
                    .and_then(|file| file.original_path);
            }
        }
        let token = task_range
            .as_ref()
            .map_or_else(|| session.token(), |(_, state)| state.token.clone());
        let query = DiffQuery {
            repo: session.key.clone(),
            identity: session.identity.digest.clone(),
            baseline: session.baseline.clone(),
            token,
            selection,
            limit,
            offset,
            context,
            as_text,
            diff_algorithm,
        };
        if let Some(cursor) = cursor {
            Cursor::decode(&cursor)?.check(&query)?;
        }
        let staged = view == DiffView::Staged;
        let diff = if let Some((baseline, state)) = task_range {
            let head = state.head.as_deref().ok_or_else(invalid_baseline)?;
            let mut diff = task::load_task_diff_with_options(
                &self.backend,
                &session.key,
                baseline,
                head,
                &path,
                original.as_deref(),
                generation,
                internal_request_id(),
                offset,
                limit,
                context,
                as_text,
                diff_algorithm,
            )
            .await?;
            let after =
                ops::state_token(&self.backend, &session.root, internal_request_id()).await?;
            if state.token != after.token {
                return Err(cursor_expired());
            }
            for hunk in &mut diff.hunks {
                hunk.stageable = false;
            }
            // A diff is read-only. Return its observed token without replacing a
            // newer token obtained by a concurrent status or write.
            diff
        } else {
            changes::load_diff_with_options(
                &self.backend,
                &session.key,
                &path,
                original.as_deref(),
                staged,
                generation,
                internal_request_id(),
                offset,
                limit,
                context,
                as_text,
                diff_algorithm,
            )
            .await?
        };
        session.check_epoch(epoch)?;
        check_cancel(cancel)?;
        let consumed = diff.offset + diff.lines.len() as u32;
        let token = query.token.clone();
        let next = (consumed < diff.total_lines).then(|| {
            Cursor::for_query(&DiffQuery {
                offset: consumed,
                ..query
            })
            .encode()
        });
        Ok(json!({
            "repo": session.key,
            "path": diff.path,
            "staged": staged,
            "view": view,
            "generation": diff.generation,
            "stateToken": token,
            "nextCursor": next,
            "diff": diff,
        }))
    }
    /// 历史与搜索：按 offset 分页读取当前范围，只返回这一页和是否还有下一页。
    async fn history(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let request = history_request(fields)?;
        let options = history_options(fields)?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let page = history::history_page_with_options(
            &self.backend,
            &session.key,
            &request,
            &options,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        let next = page
            .has_more
            .then(|| page.offset + page.commits.len() as u32);
        Ok(json!({
            "repo": session.key,
            "page": page,
            "nextOffset": next,
            "generation": page.generation,
        }))
    }

    /// 单个文件的历史：同一个分页与过滤条件，只把范围限制在一条路径上。
    async fn file_history(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "path")?;
        let request = history_request(fields)?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let page = history::file_history(
            &self.backend,
            &session.key,
            &relative,
            &request,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        let next = page
            .has_more
            .then(|| page.offset + page.commits.len() as u32);
        Ok(json!({
            "repo": session.key,
            "path": relative,
            "page": page,
            "nextOffset": next,
            "generation": page.generation,
        }))
    }

    async fn commit_detail(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let oid = string_field(fields, "oid")?;
        let parent = optional_text_field(fields, "parent")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let detail = history::commit_detail(
            &self.backend,
            &session.key,
            &oid,
            parent.as_deref(),
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "commit": detail,
            "generation": detail.generation,
        }))
    }

    /// 某个提交里一个文件的分页差异；limit 与 diff 使用同一默认值和上限。
    async fn commit_diff(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let oid = string_field(fields, "oid")?;
        let parent = optional_text_field(fields, "parent")?;
        let relative = string_field(fields, "path")?;
        let offset = optional_u64_field(fields, "offset")?.unwrap_or(0) as u32;
        let limit = optional_u64_field(fields, "limit")?
            .map(|limit| (limit as u32).clamp(1, MAX_DIFF_LINES))
            .unwrap_or(DEFAULT_DIFF_LINES);
        let context = optional_u64_field(fields, "context")?
            .map(|context| (context as u32).min(MAX_CONTEXT))
            .unwrap_or(3);
        let as_text = bool_field(fields, "asText");
        let diff_algorithm = optional_diff_algorithm(fields)?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let diff = history::commit_file_diff_with_options(
            &self.backend,
            &session.key,
            &oid,
            parent.as_deref(),
            &relative,
            generation,
            internal_request_id(),
            offset,
            limit,
            context,
            as_text,
            diff_algorithm,
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "path": relative,
            "diff": diff,
            "generation": diff.generation,
        }))
    }

    /// 两个提交之间改动的文件清单（base 缺省表示与工作树比较）。
    async fn compare(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let head = string_field(fields, "head")?;
        let base = optional_text_field(fields, "base")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let files = history::compare_files(
            &self.backend,
            &session.key,
            base.as_deref(),
            &head,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "base": base,
            "head": head,
            "compare": files,
        }))
    }

    async fn branches(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let listing = sync::branch_list(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "branches": listing }))
    }

    async fn tag_state(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let state = tags::tag_state(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "tags": state }))
    }

    async fn tag_range(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let head_oid = string_field(fields, "headOid")?;
        // baseOid 可缺省、为 null 或空串：都表示自仓库起点。
        let base_oid = match field(fields, "baseOid") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) if text.is_empty() => None,
            Some(_) => Some(string_field(fields, "baseOid")?),
        };
        let offset = u32::try_from(optional_u64_field(fields, "offset")?.unwrap_or(0))
            .map_err(|_| AppError::new("invalid_request", "提交偏移超出范围。"))?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let range = tags::tag_range(
            &self.backend,
            &session.key,
            &head_oid,
            base_oid.as_deref(),
            offset,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "tagRange": range }))
    }

    async fn remote_state(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let state = sync::remote_state(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "remote": state }))
    }

    async fn change_request_facts(
        &self,
        op: &str,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let facts = match op {
            "changeRequestGitState" => to_value(sync::change_request_git_state(
                &self.backend, &session.key, generation, internal_request_id(),
            ).await?)?,
            "changeRequestRemotes" => to_value(sync::change_request_remotes(
                &self.backend, &session.key, generation, internal_request_id(),
            ).await?)?,
            "changeRequestTracking" => {
                let remote = string_field(fields, "remote")?;
                let branch = string_field(fields, "branch")?;
                let expected = optional_u64_field(fields, "generation")?
                    .ok_or_else(|| AppError::new("invalid_request", "缺少仓库代次。"))?;
                let (exists, generation) = sync::remote_tracking_ref_exists(
                    &self.backend, &session.key, &remote, &branch,
                    expected, internal_request_id(),
                ).await?;
                json!([exists, generation])
            }
            _ => unreachable!("only negotiated change request reads are dispatched here"),
        };
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "facts": facts }))
    }

    async fn stash_state(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let options = stash_options(fields)?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let state = history::stash_state_with_options(
            &self.backend,
            &session.key,
            &options,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "stash": state }))
    }

    async fn reset_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let target = string_field(fields, "target")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = resolve::reset_preview(
            &self.backend,
            &session.key,
            &target,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    async fn commit_template(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let template = config::commit_template(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "template": template }))
    }

    async fn line_history(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let file_path = string_field(fields, "path")?;
        let start_line = optional_u64_field(fields, "startLine")?
            .ok_or_else(|| AppError::new("invalid_request", "缺少字段 startLine。"))?
            as u32;
        let end_line = optional_u64_field(fields, "endLine")?
            .ok_or_else(|| AppError::new("invalid_request", "缺少字段 endLine。"))?
            as u32;
        let rev = optional_text_field(fields, "rev")?;
        let limit = optional_u64_field(fields, "limit")?.map(|v| v as u32);
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let result = history::line_history(
            &self.backend,
            &session.key,
            &file_path,
            start_line,
            end_line,
            rev.as_deref(),
            limit,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "lineHistory": result }))
    }

    async fn resolve_revision(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let rev = string_field(fields, "rev")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let resolved = history::resolve_revision(
            &self.backend,
            &session.key,
            &rev,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "revision": resolved }))
    }

    async fn worktree_prune_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = worktree_ops::worktree_prune_preview(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    async fn export_patch(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let source: PatchExportSource = deserialize_field(fields, "source")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let exported = patch_ops::export_patch(
            &self.backend,
            &session.key,
            &source,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "patch": exported }))
    }

    async fn apply_patch_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let patch_text = raw_text_field(fields, "patchText")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = patch_ops::apply_patch_preview(
            &self.backend,
            &session.key,
            &patch_text,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    async fn git_config_list(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let snapshot = config::git_config_list(
            &self.backend,
            Some(&session.key),
            Some(generation),
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "config": snapshot }))
    }

    fn git_activity_log(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.session(fields)?;
        let entries = activity::git_activity_log(&self.backend, &session.key)?;
        Ok(json!({ "repo": session.key, "entries": entries }))
    }

    fn clear_git_activity_log(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.session(fields)?;
        activity::clear_git_activity_log(&self.backend, &session.key)?;
        Ok(json!({ "repo": session.key, "cleared": true }))
    }

    async fn restore_commit_file_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let commit_oid = string_field(fields, "commitOid")?;
        let parent_oid = optional_text_field(fields, "parentOid")?;
        let mode = string_field(fields, "mode")?;
        let relative = string_field(fields, "path")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = history::restore_commit_file_preview(
            &self.backend,
            &session.key,
            &commit_oid,
            parent_oid.as_deref(),
            &mode,
            &relative,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    async fn commit_worktree_file_diff(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let commit_oid = string_field(fields, "commitOid")?;
        let relative = string_field(fields, "path")?;
        let offset = u32::try_from(optional_u64_field(fields, "offset")?.unwrap_or(0))
            .map_err(|_| AppError::new("invalid_request", "差异偏移超出范围。"))?;
        // 0 表示不分页（与桌面命令及 stashFileDiff/compareFileDiff 同义）；给了上限就按 diff 的上限收紧。
        let limit = optional_u64_field(fields, "limit")?
            .map(|limit| limit.min(u64::from(MAX_DIFF_LINES)) as u32)
            .unwrap_or(0);
        let context = optional_u64_field(fields, "context")?
            .map(|context| context.min(u64::from(MAX_CONTEXT)) as u32)
            .unwrap_or(3);
        let as_text = bool_field(fields, "asText");
        let diff_algorithm = optional_diff_algorithm(fields)?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let diff = history::commit_worktree_file_diff_with_options(
            &self.backend,
            &session.key,
            &commit_oid,
            &relative,
            generation,
            internal_request_id(),
            offset,
            limit,
            context,
            as_text,
            diff_algorithm,
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "path": relative,
            "diff": diff,
            "generation": diff.generation,
        }))
    }

    async fn bisect_state(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let state = bisect::bisect_state(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "bisect": state }))
    }

    /// 标签签名验证（只读）。
    async fn tag_verify(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let names = string_list_field(fields, "names")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let report = tag_ops::tag_verify(
            &self.backend,
            &session.key,
            &names,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "tagVerify": report }))
    }

    /// 变更日志的一块提交元数据（≤ 2000 条），桌面端循环拉取并在本机写出。
    async fn changelog_chunk(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let base = optional_text_field(fields, "base")?.filter(|base| !base.is_empty());
        let head = string_field(fields, "head")?;
        let cursor = optional_u64_field(fields, "cursor")?.unwrap_or(0);
        let limit = optional_u64_field(fields, "limit")?
            .map(|limit| limit.min(u64::from(changelog::CHUNK_LIMIT)) as u32)
            .unwrap_or(changelog::CHUNK_LIMIT);
        let include_merges = bool_field(fields, "includeMerges");
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let chunk = changelog::changelog_chunk(
            &self.backend,
            &session.key,
            base.as_deref(),
            &head,
            cursor,
            limit,
            include_merges,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "changelogChunk": chunk }))
    }

    /// 区间文件列表的一页（统计只覆盖当前页）。
    async fn compare_files_page(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let base = optional_text_field(fields, "base")?.filter(|base| !base.is_empty());
        let head = string_field(fields, "head")?;
        let offset = u32::try_from(optional_u64_field(fields, "offset")?.unwrap_or(0))
            .map_err(|_| AppError::new("invalid_request", "分页偏移超出范围。"))?;
        let limit = optional_u64_field(fields, "limit")?
            .map(|limit| limit.clamp(1, u64::from(range_files::MAX_PAGE_LIMIT)) as u32)
            .unwrap_or(range_files::DEFAULT_PAGE_LIMIT);
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let page = range_files::compare_files_page(
            &self.backend,
            &session.key,
            base.as_deref(),
            &head,
            offset,
            limit,
            None,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "compareFilesPage": page }))
    }

    /// 只读、脱敏的全部 Git 配置。
    async fn git_config_list_all(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let all = config::git_config_list_all(
            &self.backend,
            Some(&session.key),
            Some(generation),
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "configAll": all }))
    }

    /// 读取 `.gitignore` 或 `.git/info/exclude`（内容 + 哈希）。
    async fn ignore_file_read(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let kind: IgnoreFileKind = deserialize_field(fields, "kind")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let file = ignore_rules::ignore_file_read(
            &self.backend,
            &session.key,
            kind,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "ignoreFile": file }))
    }

    /// 被忽略规则命中但仍被跟踪的文件。
    async fn ignored_tracked_files(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let listed = ignore_rules::ignored_tracked_files(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "ignoredTracked": listed }))
    }

    /// 最近的放弃备份。
    async fn discard_backups_list(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let list = discard_backup::discard_backups_list(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "discardBackups": list }))
    }

    async fn clean_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let include_directories = bool_field(fields, "includeDirectories");
        let include_ignored = bool_field(fields, "includeIgnored");
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = clean::clean_preview(
            &self.backend,
            &session.key,
            include_directories,
            include_ignored,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    /// 合并预览：只读，供危险操作确认界面显示将要发生的变化。
    /// 安全强推预览：只读本地远程跟踪引用，不访问网络。
    async fn force_push_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = sync::force_push_preview(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    /// 操作记录：只读 HEAD reflog 最近 100 条。
    async fn reflog_list(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let list = reflog::reflog_list(&self.backend, &session.key, generation, internal_request_id()).await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "reflog": list }))
    }

    /// 子模块列表：只读，顶层子模块与状态。
    async fn submodule_list(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let list = crate::git::submodule::submodule_list(&self.backend, &session.key, generation, internal_request_id()).await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "submodules": list }))
    }

    /// 逐行追溯（旧入口）：每段行归属的提交。
    async fn file_blame(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "path")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let blame = crate::git::blame::file_blame(&self.backend, &session.key, &relative, generation, internal_request_id()).await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "blame": blame }))
    }

    /// 逐行追溯窗口：同一次 blame 带回每行内容；revision 为完整提交号时追溯那个版本。
    async fn blame_view(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "path")?;
        let revision = optional_text_field(fields, "revision")?;
        let options: crate::model::BlameOptions = match field(fields, "options") {
            None | Some(Value::Null) => Default::default(),
            Some(_) => deserialize_field(fields, "options")?,
        };
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let view = crate::git::blame::blame_view(
            &self.backend,
            &session.key,
            &relative,
            revision.as_deref(),
            options,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "blame": view }))
    }

    /// 差异里两块之间被折叠的上下文：按文件行号读一段，只读。
    async fn diff_context_lines(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "path")?;
        let original = optional_text_field(fields, "original")?.filter(|value| !value.is_empty());
        let staged = bool_field(fields, "staged");
        let start_line = u32::try_from(optional_u64_field(fields, "startLine")?.unwrap_or(0))
            .map_err(|_| AppError::new("invalid_request", "起始行超出范围。"))?;
        let count = u32::try_from(optional_u64_field(fields, "count")?.unwrap_or(0))
            .map_err(|_| AppError::new("invalid_request", "行数超出范围。"))?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let slice = changes::diff_context_lines(
            &self.backend,
            &session.key,
            &relative,
            original.as_deref(),
            staged,
            start_line,
            count,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "context": slice }))
    }

    /// 一条临时保存记录的文件清单：只读，不恢复、不删除。
    async fn stash_detail(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let oid = string_field(fields, "oid")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let detail = history::stash_detail(&self.backend, &session.key, &oid, generation, internal_request_id()).await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "stash": detail }))
    }

    /// 临时保存记录里一个文件的只读差异（分页与 diff 同一默认值和上限）。
    async fn stash_file_diff(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let oid = string_field(fields, "oid")?;
        let relative = string_field(fields, "path")?;
        let original = optional_text_field(fields, "original")?.filter(|value| !value.is_empty());
        let untracked = bool_field(fields, "untracked");
        let offset = u32::try_from(optional_u64_field(fields, "offset")?.unwrap_or(0))
            .map_err(|_| AppError::new("invalid_request", "差异偏移超出范围。"))?;
        // 0 表示不分页（与桌面命令同义）；给了上限就按 diff 的上限收紧。
        let limit = optional_u64_field(fields, "limit")?
            .map(|limit| limit.min(u64::from(MAX_DIFF_LINES)) as u32)
            .unwrap_or(0);
        let context = optional_u64_field(fields, "context")?
            .map(|context| context.min(u64::from(MAX_CONTEXT)) as u32)
            .unwrap_or(3);
        let as_text = bool_field(fields, "asText");
        let diff_algorithm = optional_diff_algorithm(fields)?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let diff = history::stash_file_diff_with_options(
            &self.backend,
            &session.key,
            &oid,
            &relative,
            original.as_deref(),
            untracked,
            generation,
            internal_request_id(),
            offset,
            limit,
            context,
            as_text,
            diff_algorithm,
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "diff": diff }))
    }

    /// R4：工作台轻量储藏计数（只读 `git stash list`，不扫描工作区）。
    async fn stash_count(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let count =
            history::stash_count(&self.backend, &session.key, generation, internal_request_id())
                .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "stashCount": count }))
    }

    /// R4：储藏单文件恢复到工作区的只读预览（不写磁盘、索引或 HEAD，不删原储藏）。
    async fn stash_restore_file_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let oid = string_field(fields, "oid")?;
        let relative = string_field(fields, "path")?;
        let untracked = bool_field(fields, "untracked");
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = history::stash_restore_file_preview(
            &self.backend,
            &session.key,
            &oid,
            &relative,
            untracked,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    /// 删除附属工作区前的分支预览：同一仓库的另一棵工作区检出的分支与同名远程分支。
    async fn worktree_branch_plan(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let target = string_field(fields, "target")?;
        check_cancel(cancel)?;
        let (identity, _) = self.linked_worktree_state(&session, &target).await?;
        let plan = worktree_ops::worktree_branch_plan(&self.backend, &identity.path).await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "target": identity.path, "plan": plan }))
    }

    /// 交互式变基计划：只读，`base..HEAD` 的提交与是否已推送（只看本地记录，不联网）。
    async fn interactive_rebase_plan(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let base = string_field(fields, "base")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let plan = rebase_editor::interactive_rebase_plan(
            &self.backend,
            &session.key,
            &base,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "plan": plan }))
    }

    /// 操作记录恢复预览：只读，列出将不再包含与重新找回的提交。
    async fn reflog_restore_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let target = string_field(fields, "target")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = reflog::reflog_restore_preview(
            &self.backend,
            &session.key,
            &target,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    /// 分叉拉取标注：只读仓库 `pull.rebase`，返回 merge/rebase 或空。
    async fn pull_config_hint(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let hint = sync::pull_config_hint(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "integration": hint.integration }))
    }

    /// 删除远程前的只读预览：列出以它为上游、删除后会失去上游的本地分支。
    async fn remote_remove_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let name = string_field(fields, "name")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = sync::remove_remote_preview(
            &self.backend,
            &session.key,
            &name,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    async fn merge_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let source = string_field(fields, "source")?;
        let target = optional_text_field(fields, "target")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = resolve::merge_preview(
            &self.backend,
            &session.key,
            &source,
            target.as_deref(),
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "preview": preview }))
    }

    async fn merge_session(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let merge = resolve::merge_session(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "merge": merge }))
    }

    async fn conflict_view(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "path")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let view = resolve::conflict_view(
            &self.backend,
            &session.key,
            &relative,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "conflict": view }))
    }

    async fn write_preview(
        &self,
        op: WriteOp,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        let mut preview_fields = fields.clone();
        preview_fields.insert("confirm".into(), Value::Bool(false));
        check_cancel(cancel)?;
        let (key, preview) = self.execute(op, &preview_fields, &session, generation).await?;
        check_cancel(cancel)?;
        Ok(json!({"repo": session.key, (key): preview}))
    }

    /// worktree 总览：默认只看当前仓库；显式 paths 时按给定顺序逐项读取。
    async fn worktrees(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let paths = match field(fields, "paths") {
            Some(_) => paths_field(fields)?,
            None => vec![session.key.clone()],
        };
        check_cancel(cancel)?;
        let overview = heads::worktree_overview(&self.backend, &paths, internal_request_id()).await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "worktrees": overview }))
    }

    async fn linked_worktree_state(&self, session: &Session, target: &str) -> Result<(WorktreeIdentity, RepoState), AppError> {
        let root = ops::canonical_existing(&ops::validate_input_path(target)?)?;
        if root == session.root || heads::resolve_git_dir(&root)
            .and_then(|git_dir| heads::linked_main(&root, &git_dir)).is_none()
        {
            return Err(AppError::new("not_worktree", "请选择同一仓库的另一棵附属工作区。"));
        }
        session.git_dir_identity.check(&self.common_dir(&root).await?)?;
        let identity = WorktreeIdentity::read(&self.backend, &root).await?;
        let state = ops::state_token(&self.backend, &root, internal_request_id()).await?;
        Ok((identity, state))
    }

    async fn worktree_removal_preview(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let target = string_field(fields, "target")?;
        check_cancel(cancel)?;
        let (identity, state) = self.linked_worktree_state(&session, &target).await?;
        check_cancel(cancel)?;
        Ok(json!({"repo": session.key, "preview": {
            "target": identity.path,
            "token": worktree_removal_token(&identity, &state),
            "branch": state.branch,
            "head": state.head,
        }}))
    }

    /// 分支跟踪：领先/落后与 gone 由共享实现读取，客户端不能从 BranchListing 推出来。
    async fn branch_tracking(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let tracking = sync::branch_tracking(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "branchTracking": tracking }))
    }

    /// 分支总览：分支列表与当前状态快照一次返回，等价于桌面端的 `branch_state`。
    async fn branch_state(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let state = sync::branch_state(
            &self.backend,
            &session.key,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "branchState": state }))
    }

    /// 远端标签：ls-remote 的结果，供标签界面对照本地标签。
    async fn tag_remote_state(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let remote = string_field(fields, "remote")?;
        check_cancel(cancel)?;
        let tags = tags::tag_remote_state(&self.backend, &session.key, &remote).await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "remote": remote, "tagRemoteState": tags }))
    }

    /// 含某个提交的所有分支。
    async fn commit_branches(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let oid = string_field(fields, "oid")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let branches = history::commit_branches(
            &self.backend,
            &session.key,
            &oid,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({ "repo": session.key, "oid": oid, "commitBranches": branches }))
    }

    /// 任意 base..head 之间一个文件的差异：`commitDiff` 只能到父提交，`compare` 只回文件清单，
    /// 比较视图与合并审阅需要这个入口。base 为空串时按空树比较，与桌面命令层一致。
    async fn compare_file_diff(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let base = optional_text_field(fields, "base")?.unwrap_or_default();
        let head = string_field(fields, "head")?;
        let relative = string_field(fields, "path")?;
        let offset = optional_u64_field(fields, "offset")?.unwrap_or(0) as u32;
        let limit = optional_u64_field(fields, "limit")?
            .map(|limit| (limit as u32).min(MAX_DIFF_LINES))
            .unwrap_or(0);
        let context = optional_u64_field(fields, "context")?
            .map(|context| (context as u32).min(MAX_CONTEXT))
            .unwrap_or(3);
        let as_text = bool_field(fields, "asText");
        let diff_algorithm = optional_diff_algorithm(fields)?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let diff = history::compare_file_diff_with_options(
            &self.backend,
            &session.key,
            &base,
            &head,
            &relative,
            generation,
            internal_request_id(),
            offset,
            limit,
            context,
            as_text,
            diff_algorithm,
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "path": relative,
            "base": base,
            "head": head,
            "generation": diff.generation,
            "compareFileDiff": diff,
        }))
    }

    /// 文件树：一层目录 + 被跳过条目的原因，与桌面同名 DTO。`relative` 留空表示仓库根。
    async fn directory(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = optional_text_field(fields, "relative")?.unwrap_or_default();
        let include_ignored = bool_field(fields, "includeIgnored");
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let listing = files::repository_directory(
            &self.backend,
            &session.key,
            &relative,
            include_ignored,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": listing.generation,
            "directory": listing,
        }))
    }

    /// 文件正文：只读当前文件、只读当前页；分页游标由共享实现给出。
    async fn file_content(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "relative")?;
        let offset = optional_u64_field(fields, "offset")?.unwrap_or(0);
        let limit = optional_u64_field(fields, "limit")?
            .map(|limit| limit.clamp(1, MAX_DIFF_LINES as u64) as usize);
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let content = files::repository_file_content(
            &self.backend,
            &session.key,
            &relative,
            offset,
            limit,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": content.generation,
            "content": content,
        }))
    }

    /// 资源预览（图片、压缩包、LFS 指针）：与桌面共用同一份大小、类型与下载边界。
    async fn file_preview(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let source: crate::git::preview::PreviewSource = deserialize_field(fields, "source")?;
        let download = bool_field(fields, "download");
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let preview = crate::git::preview::file_preview(
            &self.backend,
            &session.key,
            &source,
            generation,
            download,
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": preview.generation,
            "preview": preview,
        }))
    }

    async fn file_copy(&self, fields: &Map<String, Value>, cancel: &AtomicBool) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "relative")?;
        let offset = optional_u64_field(fields, "offset")?.unwrap_or(0);
        let version = optional_text_field(fields, "version")?;
        if offset != 0 && version.is_none() {
            return Err(AppError::new("invalid_request", "缺少远端文件版本。"));
        }
        let generation = optional_u64_field(fields, "generation")?
            .ok_or_else(|| AppError::new("invalid_request", "缺少仓库代次。"))?;
        check_cancel(cancel)?;
        let page = files::repository_file_copy(
            &self.backend, &session.key, &relative, offset, version, generation, internal_request_id(),
        ).await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": generation,
            "version": page.version,
            "size": page.size,
            "offset": offset,
            "data": base64::engine::general_purpose::STANDARD.encode(page.bytes),
        }))
    }

    async fn project_candidates(&self, fields: &Map<String, Value>, cancel: &Arc<AtomicBool>) -> Result<Value, AppError> {
        use crate::git::project_paths::{discover_paths, identity, inspect_candidate};

        const MAX_CANDIDATES: usize = 400;
        let session = self.repo_session(fields).await?;
        let known: Vec<(String, String)> = deserialize_field(fields, "known")?;
        let scan = optional_text_field(fields, "root")?;
        let requested = if scan.is_none() { string_list_field(fields, "paths")? } else { Vec::new() };
        for path in requested.iter().map(String::as_str).chain(scan.as_deref()) {
            ops::validate_input_path(path)?;
        }
        if requested.len() > MAX_CANDIDATES {
            return Err(AppError::new("workspace", "一次最多核对 400 个远端仓库位置。"));
        }
        let stop = Arc::clone(cancel);
        let (paths, mut candidates, mut partial, known) = tokio::task::spawn_blocking(move || {
            let (paths, issues, partial) = match scan {
                Some(root) => discover_paths(&root, &stop)?,
                None => (requested, Vec::new(), false),
            };
            let mut ids = HashMap::new();
            for (path, id) in known.into_iter().take(MAX_CANDIDATES) {
                check_cancel(&stop)?;
                if let Some((_, common)) = identity(&path) {
                    ids.entry(common).or_insert(id);
                }
            }
            Ok::<_, AppError>((paths, issues, partial, ids))
        }).await.map_err(|_| AppError::new("workspace", "远端目录检查中断。"))??;
        check_cancel(cancel)?;
        partial |= paths.len() + candidates.len() > MAX_CANDIDATES;
        candidates.truncate(MAX_CANDIDATES);
        let git = ops::require_git(&self.backend).await?;
        let remaining = MAX_CANDIDATES - candidates.len();
        let mut seen: std::collections::HashSet<_> = candidates.iter().map(|candidate| candidate.path.clone()).collect();
        for path in paths.into_iter().take(remaining) {
            check_cancel(cancel)?;
            let candidate = inspect_candidate(&self.backend, &git.path, path, &known).await;
            if seen.insert(candidate.path.clone()) {
                candidates.push(candidate);
            }
        }
        #[cfg(windows)]
        for candidate in &mut candidates {
            candidate.path = candidate.path.replace('\\', "/");
            candidate.common_directory = candidate.common_directory.take().map(|path| path.replace('\\', "/"));
        }
        Ok(json!({"repo":session.key, "discovery":{"candidates":candidates,"cancelled":false,"partial":partial}}))
    }

    /// Markdown 文档：`mode=document` 排版、`mode=source` 分页源码；版本不一致按 stale 拒绝。
    async fn document(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let mut source: DocumentSource = deserialize_field(fields, "source")?;
        // 来源绑定到当前打开的仓库：另一棵工作树的 source 不能被当成本仓库的文件。
        if source.repository.is_none() {
            source.repository = Some(session.key.clone());
        }
        let mode = optional_text_field(fields, "mode")?.unwrap_or_else(|| "document".to_string());
        let offset = optional_u64_field(fields, "offset")?.unwrap_or(0);
        let limit = optional_u64_field(fields, "limit")?.map(|limit| limit as usize);
        let expected = optional_text_field(fields, "expectedVersion")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let document = document::repository_document(
            &self.backend,
            &session.key,
            &source,
            generation,
            internal_request_id(),
            &mode,
            offset,
            limit,
            expected.as_deref(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": document.generation,
            "document": document,
        }))
    }

    /// 文档内嵌资源：图片、字体等，仍走同一份资源预览 DTO 与大小上限。
    async fn document_resource(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let mut source: DocumentSource = deserialize_field(fields, "source")?;
        if source.repository.is_none() {
            source.repository = Some(session.key.clone());
        }
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let resource = document::document_resource(
            &self.backend,
            &session.key,
            &source,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": resource.generation,
            "resource": resource,
        }))
    }

    /// 远端外链图片：抓取发生在远端（远端自己的网络与信任边界），不经过桌面代理。
    async fn document_remote_image(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let url = string_field(fields, "url")?;
        // 只接受明确的 http(s) 外链：validate_web_url 同时拒绝其它协议与本机路径。
        document::validate_web_url(&url)?;
        check_cancel(cancel)?;
        let image =
            document::document_remote_image(&self.backend, &url, internal_request_id()).await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "image": image,
        }))
    }

    /// 路径搜索：只按当前查询和当前目录读取，结果条数有上限并显式标记截断。
    async fn path_search(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let query = optional_text_field(fields, "query")?.unwrap_or_default();
        let directory = optional_text_field(fields, "directory")?;
        let include_ignored = bool_field(fields, "includeIgnored");
        let limit = optional_u64_field(fields, "limit")?.map(|limit| limit as usize);
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let search = files::repository_path_search(
            &self.backend,
            &session.key,
            &query,
            directory.as_deref(),
            include_ignored,
            limit,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": search.generation,
            "search": search,
        }))
    }

    /// 全文搜索：范围是封闭类型，跳过原因与本地一致（二进制、非 UTF-8、超限、符号链接）。
    async fn content_search(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let query = optional_text_field(fields, "query")?.unwrap_or_default();
        let scope: RepositorySearchScope = deserialize_field(fields, "scope")?;
        let include_ignored = bool_field(fields, "includeIgnored");
        let limit = optional_u64_field(fields, "limit")?.map(|limit| limit as usize);
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let search = files::repository_content_search(
            &self.backend,
            &session.key,
            &query,
            scope,
            include_ignored,
            limit,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": search.generation,
            "search": search,
        }))
    }

    /// 单条路径的审阅令牌：内容版本与暂存状态一起回来，前端据此判断能否标记已审阅。
    async fn review_token(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "relative")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let token = files::repository_review_token(
            &self.backend,
            &session.key,
            &relative,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": token.generation,
            "token": token,
        }))
    }

    /// 编辑基线：`digest` 是保存时要回传的预期内容版本。
    async fn edit_snapshot(
        &self,
        fields: &Map<String, Value>,
        cancel: &AtomicBool,
    ) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let relative = string_field(fields, "relative")?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        check_cancel(cancel)?;
        let snapshot = files::repository_edit_snapshot(
            &self.backend,
            &session.key,
            &relative,
            generation,
            internal_request_id(),
        )
        .await?;
        check_cancel(cancel)?;
        Ok(json!({
            "repo": session.key,
            "generation": snapshot.generation,
            "edit": snapshot,
        }))
    }

    /// 变化事件游标。客户端只在收到通知、聚焦窗口或显式刷新时调用它；agent 不轮询仓库。
    fn events(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.session(fields)?;
        let after = optional_u64_field(fields, "after")?.unwrap_or(0);
        let feed = self
            .changes
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
            .ok_or_else(|| AppError::new("no_repository", "还没有打开远端工作树，请先 open。"))?;
        if feed.key() != session.key {
            return Err(AppError::new(
                "unknown_repo",
                "请求指向的仓库不是当前打开的工作树。",
            ));
        }
        let reply = events::cursor(&feed, after);
        Ok(json!({
            "repo": session.key,
            "seq": reply.seq,
            "watchDegraded": reply.degraded,
            "resync": reply.resync,
            "events": reply.events,
        }))
    }

    /// 远端可用的终端类型。前端只能按 id 选择，不能传程序名或参数。
    fn terminal_profiles(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.session(fields)?;
        let profiles: Vec<TerminalProfile> = self.terminal.profiles();
        Ok(json!({ "repo": session.key, "profiles": profiles }))
    }

    /// 当前仓库的终端会话（含已退出但保留输出的会话）；不带输出，附着时再取。
    fn terminal_list(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.session(fields)?;
        let sessions = self.terminal.list(&session.key)?;
        Ok(json!({ "repo": session.key, "sessions": sessions }))
    }

    /// 新建终端会话：在远端仓库根解析登录 shell，客户端不能指定程序与本机路径。
    async fn terminal_create(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let profile = optional_text_field(fields, "profile")?;
        let manager = Arc::clone(&self.terminal);
        let path = session.key.clone();
        let snapshot = tokio::task::spawn_blocking(move || {
            manager.create(&path, profile.as_deref(), None)
        })
        .await
        .map_err(|_| AppError::new("terminal_start", "终端启动被中断，未创建会话。"))??;
        if let Err(error) = self.remember_terminal(&snapshot, &session.key) {
            // 归属校验失败说明这个 shell 不能留在远端：已建会话必须就地回收，
            // 否则会出现一个没有仓库能认领、却能继续写文件的孤儿进程。
            let manager = Arc::clone(&self.terminal);
            let orphan = snapshot.session_id.clone();
            let _ = tokio::task::spawn_blocking(move || manager.close(&orphan)).await;
            return Err(error);
        }
        Ok(json!({ "repo": session.key, "terminal": snapshot }))
    }

    /// 附着：返回完整重放与它覆盖到的序号。重放超过单帧上限时只回尾部并标记截短。
    fn terminal_attach(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.session(fields)?;
        let id = string_field(fields, "sessionId")?;
        let snapshot = self.terminal.attach(&id)?;
        self.check_terminal_repo(&snapshot, &session.key)?;
        fit_attach(&session.key, &snapshot)
    }

    /// 输入：只有显式创建的终端会话接受 PTY 输入。
    async fn terminal_input(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let id = string_field(fields, "sessionId")?;
        let data = raw_text_field(fields, "data")?;
        // 只要归属：`attach` 会复制最多 2 MiB 的重放缓冲，写输入不该为它付代价。
        self.check_terminal_owner(&self.terminal.repo_of(&id)?, &session.key)?;
        let manager = Arc::clone(&self.terminal);
        let target = id.clone();
        tokio::task::spawn_blocking(move || manager.write(&target, &data))
            .await
            .map_err(|_| AppError::new("terminal_write", "终端输入已中断。"))??;
        Ok(json!({ "repo": session.key, "sessionId": id, "accepted": true }))
    }

    /// resize：行列数由共享实现校验上限，越界即拒绝而不是静默截断。
    fn terminal_resize(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.session(fields)?;
        let id = string_field(fields, "sessionId")?;
        let rows = optional_u64_field(fields, "rows")?.unwrap_or(0);
        let cols = optional_u64_field(fields, "cols")?.unwrap_or(0);
        let rows =
            u16::try_from(rows).map_err(|_| AppError::new("terminal_size", "终端行数超出范围。"))?;
        let cols =
            u16::try_from(cols).map_err(|_| AppError::new("terminal_size", "终端列数超出范围。"))?;
        self.check_terminal_owner(&self.terminal.repo_of(&id)?, &session.key)?;
        self.terminal.resize(&id, rows, cols)?;
        Ok(json!({
            "repo": session.key,
            "sessionId": id,
            "rows": rows,
            "cols": cols,
        }))
    }

    /// 重启：只对已退出的会话生效，仍在运行时拒绝，避免替换正在跑的命令。
    async fn terminal_restart(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.repo_session(fields).await?;
        let id = string_field(fields, "sessionId")?;
        self.check_terminal_owner(&self.terminal.repo_of(&id)?, &session.key)?;
        let manager = Arc::clone(&self.terminal);
        let snapshot = tokio::task::spawn_blocking(move || manager.restart(&id))
            .await
            .map_err(|_| AppError::new("terminal_start", "终端重启被中断。"))??;
        self.remember_terminal(&snapshot, &session.key)?;
        fit_attach(&session.key, &snapshot)
    }

    /// 关闭：先终止 shell 及其子进程，确认结束后才移除会话；重复关闭是幂等的。
    async fn terminal_close(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        // An orphaned session must remain closable after its worktree disappears.
        let session = self.session_by_key(fields)?;
        let id = string_field(fields, "sessionId")?;
        // 关闭也是跨仓库可达的破坏性操作：先确认会话属于当前打开的工作树。
        // 会话已不存在时按幂等处理（重复关闭仍然是 `closed: true`），不在这里报未知。
        if let Ok(owner) = self.terminal.repo_of(&id) {
            self.check_terminal_owner(&owner, &session.key)?;
        }
        let manager = Arc::clone(&self.terminal);
        let target = id.clone();
        let closed = tokio::task::spawn_blocking(move || manager.close(&target))
            .await
            .map_err(|_| AppError::new("terminal_stop", "终端关闭被中断。"))?;
        self.terminal_repos
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&id);
        closed?;
        Ok(json!({ "repo": session.key, "sessionId": id, "closed": true }))
    }

    /// 记录会话所属仓库：事件帧据此带上 `repo`，跨仓库的会话 id 不会串台。
    fn remember_terminal(&self, snapshot: &TerminalSnapshot, key: &str) -> Result<(), AppError> {
        if snapshot.repo_path != key {
            return Err(AppError::new(
                "unknown_repo",
                "终端会话不属于当前打开的工作树。",
            ));
        }
        self.terminal_repos
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(snapshot.session_id.clone(), key.to_string());
        Ok(())
    }

    /// 会话所属仓库必须与请求的 `repo` 一致：终端不会跨仓库找会话。
    fn check_terminal_repo(&self, snapshot: &TerminalSnapshot, key: &str) -> Result<(), AppError> {
        self.check_terminal_owner(&snapshot.repo_path, key)
    }

    /// 归属校验的本体：只比较仓库键，不需要重放缓冲。
    fn check_terminal_owner(&self, repo_key: &str, key: &str) -> Result<(), AppError> {
        if repo_key == key {
            Ok(())
        } else {
            Err(AppError::new(
                "unknown_repo",
                "终端会话不属于当前打开的工作树。",
            ))
        }
    }

    async fn edit_base_changed(
        &self,
        session: &Session,
        fields: &Map<String, Value>,
        generation: u64,
    ) -> bool {
        let (Ok(relative), Ok(digest)) = (
            string_field(fields, "path"),
            string_field(fields, "expectedDigest"),
        ) else {
            return false;
        };
        if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return false;
        }
        files::repository_edit_snapshot(
            &self.backend,
            &session.key,
            &relative,
            generation,
            internal_request_id(),
        )
        .await
        .is_ok_and(|snapshot| {
            !snapshot.editable
                || !snapshot
                    .digest
                    .as_deref()
                    .is_some_and(|current| current.eq_ignore_ascii_case(&digest))
        })
    }

    /// 一次写入的完整顺序：跨进程写锁 → 回执查重 → 令牌核对 → 登记 registered →
    /// 执行共享写入 → 取得新状态 → 改为 completed。
    ///
    /// 回执查重与登记都在写锁临界区内完成：两个客户端用同一个 operationId 并发提交时，
    /// 只有拿到锁的一方看到「没有记录」并登记，另一方必然看到 registered/completed。
    /// 回执文件存在但读不出来时直接报 receipt_unreadable，不按「没写过」重新执行。
    async fn write(&self, op: WriteOp, fields: &Map<String, Value>) -> Result<Value, AppError> {
        // worktreeRemove 只接受声明的字段。客户端若按本地命令的习惯多带一个 path 之类的字段，
        // 必须被明确拒绝：静默忽略后按「当前打开的工作树」删除，会删掉另一棵工作区。
        if op == WriteOp::WorktreeRemove {
            reject_undeclared(
                fields,
                &["repo", "operationId", "stateToken", "force"],
                "worktreeRemove",
            )?;
        }
        let session = self.session(fields)?;
        let operation_id = string_field(fields, "operationId")?;
        if !protocol::token(&operation_id) || operation_id.len() < 8 {
            return Err(AppError::new(
                "invalid_operation",
                "操作 ID 无效，未写入仓库。",
            ));
        }
        let request_digest = request_digest(op, fields);
        let expected = string_field(fields, "stateToken")?;
        session.git_dir_identity.check(&session.git_dir)?;
        // 跨进程写锁：同一 common Git dir 在任一时刻只有一个 agent 在写。
        let lock = {
            let git_dir = session.git_dir.clone();
            tokio::task::spawn_blocking(move || RepoWriteLock::acquire(&git_dir, WRITE_LOCK_WAIT))
                .await
                .map_err(|_| {
                    AppError::new("write_lock_unavailable", "写入锁已中断，未写入仓库。")
                })??
        };
        self.check_identity(&session).await?;
        session.git_dir_identity.check(&session.git_dir)?;
        let store = ReceiptStore::new(&session.git_dir);
        if let Some(existing) = store.read(&operation_id)? {
            if existing.request_digest != request_digest || existing.op != op.name() {
                return Err(AppError::new(
                    "operation_conflict",
                    "该操作 ID 已用于另一个请求，未再次写入。",
                ));
            }
            return match existing.state.as_str() {
                // 重放只回原回执：v2 不保存上次的结果 DTO，客户端应按回执里的 head/branch
                // 重新读取一次状态，而不是复用一条没有结果的响应。
                COMPLETED | PARTIAL => Ok(json!({
                    "receipt": existing,
                    "replayed": true,
                    "result": Value::Null,
                    "reconcile": "reread",
                })),
                FAILED => Err(AppError::new(
                    existing.reason.clone().unwrap_or_else(|| "failed".to_string()),
                    "该操作此前已明确失败，未再次写入。",
                )),
                _ => Err(AppError::new(
                    "operation_pending",
                    "该操作的结果尚未确认，请先用 receipt 核对。",
                )),
            };
        }
        // 拿到锁之后再核对令牌：排队期间仓库可能已被另一个进程改过。
        let guarded: RepoState =
            ops::state_token(&self.backend, &session.root, internal_request_id()).await?;
        let generation = self.backend.scheduler.current_generation(&session.key);
        if guarded.token != expected {
            // 编辑器需要区分仓库的其他变化与草稿所对应文件的变化。
            // 令牌不匹配始终拒绝写入，此处只在锁内读取文件以明确拒绝原因。
            let error = if op == WriteOp::EditSave
                && self.edit_base_changed(&session, fields, generation).await
            {
                AppError::new(
                    "edit_conflict",
                    "文件在编辑期间已变化，保存未写入，草稿仍保留。",
                )
            } else {
                AppError::new(
                    "state_mismatch",
                    "仓库状态在读取之后已经变化，未写入。请刷新后重试。",
                )
            };
            let receipt = Receipt::registered(
                &operation_id,
                &session.key,
                op.name(),
                &request_digest,
                guarded.head,
                generation,
            );
            store.fail(receipt, &error.code)?;
            return Err(error);
        }

        let before_branch = guarded.branch;
        let mut receipt = Receipt::registered(
            &operation_id,
            &session.key,
            op.name(),
            &request_digest,
            guarded.head,
            generation,
        );
        if op == WriteOp::Commit && bool_field(fields, "recordPushIntent") {
            match sync::capture_push_destination(
                &self.backend, &session.root, before_branch.as_deref(), generation,
            ).await {
                Ok(destination) => receipt.push_destination = Some(destination),
                Err(error) => receipt.push_target_error = Some(error.code),
            }
        }
        store.write(&receipt)?;

        let (key, value) = match self.execute(op, fields, &session, generation).await {
            Ok(written) => written,
            Err(error) => {
                let phase = match error.sync_effect {
                    Some(SyncEffect::Completed) => {
                        receipt.readback_error = Some(error.code.clone());
                        let current = self.backend.scheduler.current_generation(&session.key);
                        let receipt = store.complete(receipt, None, None, current)?;
                        return Ok(json!({"repo": session.key, "receipt": receipt}));
                    }
                    Some(SyncEffect::Fetched) => Some("fetched"),
                    Some(SyncEffect::PushRefsUpdated) => Some("refs_pushed"),
                    Some(SyncEffect::Pushed) => Some("pushed"),
                    Some(SyncEffect::NoFetchUpdate) | None => None,
                };
                if let Some(phase) = phase {
                    receipt.generation = self.backend.scheduler.current_generation(&session.key);
                    let receipt = store.partial(receipt, phase, &error.code)?;
                    return Ok(json!({
                        "repo": session.key, "receipt": receipt,
                        "effectError": {"code": error.code, "message": error.message},
                    }));
                }
                if remote_write_unconfirmed(op, &error) {
                    // 取消、超时、网络中断：远端可能已经收到这次请求，按「结果未知」登记，
                    // 客户端据此核对而不是当成失败重发。
                    store.pending(receipt, &error.code)?;
                    if error.write_unconfirmed {
                        return Err(AppError::new("operation_pending", error.message));
                    }
                } else {
                    store.fail(receipt, &error.code)?;
                }
                return Err(error);
            }
        };
        // 写后一次返回新状态：令牌、generation 与具体结果一起回，客户端不需要再补一次 status。
        //
        // 读不到新状态不等于写入失败：worktreeRemove 删掉的正是被读取的那个工作区。
        // 这种情况仍然如实登记为 completed，只是不附令牌，由客户端重新打开仓库。
        let state = match ops::state_token(&self.backend, &session.root, internal_request_id()).await {
            Ok(state) if op == WriteOp::Commit && (
                state.branch != before_branch
                    || state.head == receipt.before_head
                    || state.head.as_deref() != value["oid"].as_str()
            ) => {
                store.pending(receipt, "commit_unverified")?;
                return Err(AppError::new("operation_pending", "提交命令已执行，但当前分支或提交已变化。请重新连接并核对原操作。"));
            }
            Ok(state) => Some(state),
            Err(error) if op == WriteOp::Commit => {
                store.pending(receipt, error.code)?;
                return Err(AppError::new("operation_pending", "提交命令已执行，新的分支状态无法核对。请重新连接并核对原操作。"));
            }
            Err(error) if matches!(op, WriteOp::EditSave | WriteOp::IgnorePath | WriteOp::CreateEntry | WriteOp::CopyEntry | WriteOp::MoveEntry | WriteOp::DeleteEntries) => {
                store.pending(receipt, error.code)?;
                return Err(AppError::new("operation_pending", "文件操作已执行，写入后的状态无法核对。请重新连接并检查工作树。"));
            }
            Err(error) if op.uses_upstream() => {
                receipt.readback_error = Some(error.code);
                None
            }
            Err(_) => None,
        };
        if let Some(state) = state.as_ref() {
            session.set_state(state.clone());
        }
        let generation = self.backend.scheduler.current_generation(&session.key);
        let branch = state.as_ref().and_then(|state| state.branch.clone());
        receipt.review_outcome = state.as_ref().and_then(|state| {
            let head = state.head.as_deref()?;
            match op {
                WriteOp::Commit if value["oid"].as_str() == Some(head) => Some("committed"),
                WriteOp::AmendCommit if value["wrote"].as_bool() == Some(true) && value["headOid"].as_str() == Some(head) => Some("committed"),
                WriteOp::CherryPick | WriteOp::Revert
                    if value["created"].as_u64().is_some_and(|created| created > 0)
                        && value["headOid"].as_str() == Some(head) => Some("committed"),
                WriteOp::MergeStart
                    if (value["fastForwarded"].as_bool() == Some(true) || value["rebased"].as_bool() == Some(true))
                        && receipt.before_head.as_deref() != Some(head) => Some("merged"),
                WriteOp::InteractiveRebaseStart
                    if value["completed"].as_bool() == Some(true)
                        && receipt.before_head.as_deref() != Some(head) => Some("merged"),
                WriteOp::MergeComplete if value["oid"].as_str() == Some(head) => match value["operation"].as_str() {
                    Some("merge" | "rebase") => Some("merged"),
                    Some("cherry-pick" | "revert") => Some("committed"),
                    _ => None,
                },
                _ => None,
            }.map(str::to_string)
        });
        let receipt = store.complete(
            receipt,
            state.as_ref().and_then(|state| state.head.clone()),
            branch,
            generation,
        )?;
        let token = state.map(|state| state.token);
        drop(lock);
        let mut body = json!({
            "repo": session.key,
            "generation": generation,
            "receipt": receipt,
        });
        if let Value::Object(map) = &mut body {
            map.insert(key, value);
            if let Some(token) = token {
                map.insert("stateToken".into(), Value::String(token));
            }
        }
        Ok(body)
    }

    /// 执行共享写入。返回 (结果字段名, 结果 DTO)：字段名让响应保持与本地同名，
    /// 客户端不需要为远端另写一套解析。
    async fn execute(
        &self,
        op: WriteOp,
        fields: &Map<String, Value>,
        session: &Session,
        generation: u64,
    ) -> Result<(String, Value), AppError> {
        let backend = &self.backend;
        let path = session.key.as_str();
        let request_id = internal_request_id();
        match op {
            WriteOp::Stage => {
                let paths = paths_field(fields)?;
                let snapshot = changes::stage_files(backend, path, &paths, generation, request_id)
                    .await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::Unstage => {
                let paths = paths_field(fields)?;
                let snapshot = changes::unstage_files(backend, path, &paths, generation, request_id)
                    .await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::Patch => {
                let path_relative = string_field(fields, "path")?;
                let original = optional_text_field(fields, "original")?;
                let staged = bool_field(fields, "staged");
                let snapshot_token = string_field(fields, "snapshot")?;
                let hunks = optional_u32_list(fields, "hunks")?;
                let lines = optional_lines(fields)?;
                let context = optional_u64_field(fields, "context")?
                    .map(|context| context.min(u64::from(MAX_CONTEXT)) as u32)
                    .unwrap_or(3);
                let diff_algorithm = optional_diff_algorithm(fields)?;
                let snapshot = match (hunks, lines) {
                    (Some(hunks), None) if !hunks.is_empty() => {
                        changes::stage_hunks_with_options(
                            backend,
                            path,
                            &path_relative,
                            original.as_deref(),
                            staged,
                            &hunks,
                            &snapshot_token,
                            generation,
                            request_id,
                            context,
                            diff_algorithm,
                        )
                        .await?
                    }
                    (None, Some(lines)) if !lines.is_empty() => {
                        changes::stage_lines_with_options(
                            backend,
                            path,
                            &path_relative,
                            original.as_deref(),
                            staged,
                            &lines,
                            &snapshot_token,
                            generation,
                            request_id,
                            context,
                            diff_algorithm,
                        )
                        .await?
                    }
                    _ => {
                        return Err(AppError::new(
                            "invalid_patch",
                            "按块或按行写入必须且只能给出一组选择。",
                        ));
                    }
                };
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::Commit => {
                let message = string_field(fields, "message")?;
                if message.len() > MESSAGE_LIMIT {
                    return Err(AppError::new(
                        "message_too_large",
                        "提交说明过长，未创建提交。",
                    ));
                }
                let options: CommitOptions = match field(fields, "options") {
                    None => CommitOptions::default(),
                    Some(value) => serde_json::from_value(value.clone()).map_err(|_| {
                        AppError::new("invalid_request", "字段 options 的形状无效。")
                    })?,
                };
                let result = changes::commit_index_with_options(
                    backend,
                    path,
                    &message,
                    &options,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("commit".to_string(), to_value(result)?))
            }
            WriteOp::BranchCreate => {
                let name = string_field(fields, "name")?;
                let start = optional_text_field(fields, "start")?.filter(|value| !value.is_empty());
                let checkout = bool_field(fields, "checkout");
                let state = match start {
                    Some(start) => {
                        sync::create_branch_from(
                            backend,
                            path,
                            &name,
                            &start,
                            checkout,
                            generation,
                            request_id,
                        )
                        .await?
                    }
                    None => {
                        sync::create_branch(backend, path, &name, generation, request_id).await?
                    }
                };
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::BranchSwitch => {
                let name = string_field(fields, "name")?;
                let state =
                    sync::switch_branch(backend, path, &name, generation, request_id).await?;
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::BranchRename => {
                let old = string_field(fields, "old")?;
                let new = string_field(fields, "new")?;
                let state =
                    sync::rename_branch(backend, path, &old, &new, generation, request_id).await?;
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::BranchDelete => {
                let name = string_field(fields, "name")?;
                let confirm_unmerged = bool_field(fields, "confirmUnmerged");
                let state = sync::delete_branch(
                    backend,
                    path,
                    &name,
                    confirm_unmerged,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::BranchTrack => {
                let remote_branch = string_field(fields, "remoteBranch")?;
                let local = string_field(fields, "name")?;
                let state = sync::track_remote_as(
                    backend,
                    path,
                    &remote_branch,
                    &local,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::BranchUpdate => {
                let name = string_field(fields, "name")?;
                let state =
                    sync::update_branch(backend, path, &name, generation, request_id).await?;
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::BranchPublish => {
                let name = string_field(fields, "name")?;
                let state =
                    sync::push_local_branch(backend, path, &name, generation, request_id).await?;
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::SetUpstream => {
                let upstream = string_field(fields, "upstream")?;
                let create = bool_field(fields, "create");
                let state = if create {
                    sync::create_upstream(backend, path, &upstream, generation, request_id).await?
                } else {
                    sync::set_upstream(backend, path, &upstream, generation, request_id).await?
                };
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::AssociateUpstream => {
                // 桌面端的「关联上游」会带空远程名，交给共享实现按当前分支决定，这里不拒绝空串。
                let remote = optional_text_field(fields, "remote")?.unwrap_or_default();
                let snapshot =
                    sync::associate_upstream(backend, path, &remote, generation, request_id)
                        .await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::TagCreate => {
                let name = string_field(fields, "name")?;
                let target = string_field(fields, "target")?;
                let message = optional_text_field(fields, "message")?.unwrap_or_default();
                let sign = bool_field(fields, "sign");
                let state = tags::create_tag_with_options(
                    backend,
                    path,
                    &name,
                    &target,
                    &message,
                    sign,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("tags".to_string(), to_value(state)?))
            }
            WriteOp::TagDelete => {
                let name = string_field(fields, "name")?;
                let confirm = bool_field(fields, "confirm");
                let state = tags::delete_tag(
                    backend,
                    path,
                    &name,
                    confirm,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("tags".to_string(), to_value(state)?))
            }
            WriteOp::TagPush => {
                let remote = string_field(fields, "remote")?;
                let name = string_field(fields, "name")?;
                let state = tags::push_tag_with_credential(
                    backend,
                    path,
                    &remote,
                    &name,
                    generation,
                    request_id,
                    credential_field(fields)?.as_ref(),
                )
                .await?;
                Ok(("tags".to_string(), to_value(state)?))
            }
            WriteOp::DeleteRemoteTag => {
                let remote = string_field(fields, "remote")?;
                let name = string_field(fields, "name")?;
                let delete_local = bool_field(fields, "deleteLocal");
                let confirm = bool_field(fields, "confirm");
                let state = tags::delete_remote_tag(
                    backend,
                    path,
                    &remote,
                    &name,
                    delete_local,
                    confirm,
                    generation,
                    request_id,
                    credential_field(fields)?.as_ref(),
                )
                .await?;
                Ok(("tags".to_string(), to_value(state)?))
            }
            WriteOp::RemoteAdd => {
                let name = string_field(fields, "name")?;
                let url = string_field(fields, "url")?;
                let state = sync::add_remote(
                    backend,
                    path,
                    &name,
                    &url,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("remote".to_string(), to_value(state)?))
            }
            WriteOp::RemoteSetUrl => {
                let name = string_field(fields, "name")?;
                let url = string_field(fields, "url")?;
                let state = sync::set_remote_url(
                    backend,
                    path,
                    &name,
                    &url,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("remote".to_string(), to_value(state)?))
            }
            WriteOp::RemoteRename => {
                let old = string_field(fields, "old")?;
                let new = string_field(fields, "new")?;
                let state = sync::rename_remote(backend, path, &old, &new, generation, request_id).await?;
                Ok(("remote".to_string(), to_value(state)?))
            }
            WriteOp::RemoteRemove => {
                let name = string_field(fields, "name")?;
                let expected = string_list_field(fields, "expectedBranches")?;
                let state =
                    sync::remove_remote(backend, path, &name, &expected, generation, request_id).await?;
                Ok(("remote".to_string(), to_value(state)?))
            }
            WriteOp::RemoteSetPushUrl => {
                // 缺省或空串表示清除推送地址。
                let url = optional_text_field(fields, "url")?.filter(|url| !url.is_empty());
                let state = sync::set_remote_push_url(
                    backend,
                    path,
                    &string_field(fields, "name")?,
                    url.as_deref(),
                    generation,
                    request_id,
                )
                .await?;
                Ok(("remote".to_string(), to_value(state)?))
            }
            WriteOp::Fetch => {
                // 后台自动获取：不带凭据，同步在途时以 busy_skipped 跳过本轮。
                let snapshot = if bool_field(fields, "background") {
                    sync::fetch_remote_background(backend, path, generation, request_id).await?.snapshot
                } else {
                    sync::fetch_remote(backend, path, generation, request_id, credential_field(fields)?.as_ref()).await?
                };
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::SubmoduleUpdate => {
                let paths = string_list_field(fields, "paths")?;
                let snapshot = sync::submodule_update(
                    backend,
                    path,
                    &paths,
                    generation,
                    request_id,
                    credential_field(fields)?.as_ref(),
                )
                .await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::FetchBranches => {
                let state =
                    sync::fetch_branches(backend, path, generation, request_id, credential_field(fields)?.as_ref()).await?;
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::BatchSyncApply => {
                let token = string_field(fields, "previewToken")?;
                let snapshot = crate::git::batch::apply(
                    backend, path, bool_field(fields, "fetch"), &token, generation, request_id,
                ).await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::Pull => {
                let snapshot =
                    sync::pull_fast_forward(backend, path, generation, request_id, credential_field(fields)?.as_ref()).await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::Push => {
                let snapshot =
                    sync::push_branch(backend, path, generation, request_id, credential_field(fields)?.as_ref()).await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::ResumePush => {
                let commit = string_field(fields, "commitOperationId")?;
                if !protocol::token(&commit) || commit.len() < 8 {
                    return Err(AppError::new("invalid_operation", "原提交操作 ID 无效。"));
                }
                let invalid = || AppError::new("push_intent_changed", "原提交回执与当前分支或提交不符，请重新打开仓库核对。");
                let receipt = ReceiptStore::new(&session.git_dir).read(&commit)?
                    .filter(|proof| proof.repo == session.key && proof.op == "commit" && proof.state == COMPLETED)
                    .ok_or_else(invalid)?;
                let current = ops::state_token(backend, &session.root, internal_request_id()).await?;
                let branch = receipt.branch.as_deref().ok_or_else(invalid)?;
                let head = receipt.head.as_deref().ok_or_else(invalid)?;
                let destination = receipt.push_destination.as_deref().ok_or_else(invalid)?;
                if current.branch.as_deref() != Some(branch) || current.head.as_deref() != Some(head) {
                    return Err(invalid());
                }
                let snapshot = sync::resume_pinned_push(
                    backend, &session.root, &session.git_dir, branch, head, destination, generation,
                ).await?;
                Ok(("snapshot".to_owned(), to_value(snapshot)?))
            }
            WriteOp::PushToRemote => {
                let remote = string_field(fields, "remote")?;
                let snapshot =
                    sync::push_to_remote(backend, path, &remote, generation, request_id, credential_field(fields)?.as_ref()).await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::ForcePushWithLease => {
                let expected = string_field(fields, "expectedOid")?;
                // 预览时的本地 HEAD：给出时 HEAD 已变化就以 stale_preview 拒绝，不推送。
                let expected_head = optional_text_field(fields, "expectedHead")?;
                let snapshot = sync::force_push_with_lease(
                    backend, path, &expected, expected_head.as_deref(), generation, request_id,
                    credential_field(fields)?.as_ref(),
                ).await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::PublishBranch => {
                let remote = optional_text_field(fields, "remote")?.unwrap_or_default();
                let snapshot =
                    sync::publish_branch(backend, path, &remote, generation, request_id, credential_field(fields)?.as_ref()).await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::DeleteRemoteBranch => {
                let remote = string_field(fields, "remote")?;
                let name = string_field(fields, "name")?;
                let confirm = bool_field(fields, "confirm");
                let state = sync::delete_remote_branch(
                    backend,
                    path,
                    &remote,
                    &name,
                    confirm,
                    generation,
                    request_id,
                    credential_field(fields)?.as_ref(),
                )
                .await?;
                Ok(("branches".to_string(), to_value(state)?))
            }
            WriteOp::StashSave => {
                let options = stash_options(fields)?;
                let message = optional_text_field(fields, "message")?.unwrap_or_default();
                let result = history::save_stash_with_options(
                    backend,
                    path,
                    &options,
                    &message,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("stash".to_string(), to_value(result)?))
            }
            WriteOp::StashBranch => {
                let oid = string_field(fields, "oid")?;
                let branch_name = string_field(fields, "branchName")?;
                let result = history::stash_branch(
                    backend,
                    path,
                    &oid,
                    &branch_name,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("stash".to_string(), to_value(result)?))
            }
            WriteOp::StashApply => {
                let oid = string_field(fields, "oid")?;
                let result =
                    history::apply_stash(backend, path, &oid, generation, request_id).await?;
                Ok(("stash".to_string(), to_value(result)?))
            }
            WriteOp::StashPop => {
                let oid = string_field(fields, "oid")?;
                let result = history::pop_stash(backend, path, &oid, generation, request_id).await?;
                Ok(("stash".to_string(), to_value(result)?))
            }
            WriteOp::StashDelete => {
                let oid = string_field(fields, "oid")?;
                let confirm = bool_field(fields, "confirm");
                let state = history::delete_stash(
                    backend,
                    path,
                    &oid,
                    confirm,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("stash".to_string(), to_value(state)?))
            }
            WriteOp::MergeStart => {
                let source = string_field(fields, "source")?;
                let target = optional_text_field(fields, "target")?;
                let mode = optional_text_field(fields, "mode")?;
                let session_state = resolve::start_merge(
                    backend,
                    path,
                    &source,
                    target.as_deref(),
                    mode.as_deref(),
                    generation,
                    request_id,
                )
                .await?;
                Ok(("merge".to_string(), to_value(session_state)?))
            }
            WriteOp::MergeComplete => {
                let message = optional_text_field(fields, "message")?.unwrap_or_default();
                let result = resolve::complete_merge(
                    backend,
                    path,
                    &message,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("merge".to_string(), to_value(result)?))
            }
            WriteOp::MergeAbort => {
                let confirm = bool_field(fields, "confirm");
                let impact =
                    resolve::abort_merge(backend, path, confirm, generation, request_id).await?;
                Ok(("merge".to_string(), to_value(impact)?))
            }
            WriteOp::ResolveConflict => {
                let relative = string_field(fields, "path")?;
                let choice = string_field(fields, "choice")?;
                let content = optional_text_field(fields, "content")?;
                let session_state = resolve::resolve_conflict(
                    backend,
                    path,
                    &relative,
                    &choice,
                    content,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("merge".to_string(), to_value(session_state)?))
            }
            WriteOp::CherryPick => {
                let oids = string_list_field(fields, "oids")?;
                let result = resolve::cherry_pick_commits(
                    backend,
                    path,
                    &oids,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("cherryPick".to_string(), to_value(result)?))
            }
            WriteOp::Revert => {
                let oids = string_list_field(fields, "oids")?;
                let expected_head = string_field(fields, "expectedHead")?;
                let confirm = bool_field(fields, "confirm");
                let result = resolve::revert_commits(
                    backend,
                    path,
                    &oids,
                    &expected_head,
                    confirm,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("revert".to_string(), to_value(result)?))
            }
            WriteOp::UndoCommit => {
                let expected_head = string_field(fields, "expectedHead")?;
                let confirm = bool_field(fields, "confirm");
                let result = resolve::undo_commit(
                    backend,
                    path,
                    &expected_head,
                    confirm,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("undo".to_string(), to_value(result)?))
            }
            WriteOp::ReflogRestore => {
                let target = string_field(fields, "target")?;
                let expected_head = string_field(fields, "expectedHead")?;
                let result = reflog::reflog_restore(
                    backend,
                    path,
                    &target,
                    &expected_head,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("reflog".to_string(), to_value(result)?))
            }
            WriteOp::InteractiveRebaseStart => {
                let base = string_field(fields, "base")?;
                let expected_head = string_field(fields, "expectedHead")?;
                let steps: Vec<crate::model::RebaseStep> = deserialize_field(fields, "steps")?;
                let allow_published = bool_field(fields, "allowPublished");
                let result = rebase_editor::interactive_rebase_start(
                    backend,
                    path,
                    &base,
                    &expected_head,
                    &steps,
                    allow_published,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("rebase".to_string(), to_value(result)?))
            }
            WriteOp::CheckoutCommit => {
                let oid = string_field(fields, "oid")?;
                let snapshot =
                    resolve::checkout_commit(backend, path, &oid, generation, request_id).await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::AmendCommit => {
                let expected_head = string_field(fields, "expectedHead")?;
                let message = optional_text_field(fields, "message")?;
                let include_staged = field(fields, "includeStaged")
                    .map(|value| value.as_bool().unwrap_or(true))
                    .unwrap_or(true);
                let staged_token = optional_text_field(fields, "stagedToken")?;
                let confirm = bool_field(fields, "confirm");
                let outcome = resolve::amend_commit(
                    backend,
                    path,
                    &expected_head,
                    message.as_deref(),
                    include_staged,
                    staged_token.as_deref(),
                    confirm,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("amend".to_string(), to_value(outcome)?))
            }
            WriteOp::Discard => {
                let paths = paths_field(fields)?;
                let confirm = bool_field(fields, "confirm");
                let result = resolve::discard_changes(
                    backend,
                    path,
                    &paths,
                    confirm,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("discard".to_string(), to_value(result)?))
            }
            WriteOp::DiscardHunks | WriteOp::DiscardLines => {
                let relative = string_field(fields, "path")?;
                let original = optional_text_field(fields, "original")?.filter(|value| !value.is_empty());
                let staged = bool_field(fields, "staged");
                let snapshot_token = string_field(fields, "snapshot")?;
                let context = optional_u64_field(fields, "context")?
                    .map(|context| context.min(u64::from(MAX_CONTEXT)) as u32)
                    .unwrap_or(3);
                let diff_algorithm = optional_diff_algorithm(fields)?;
                let snapshot = if op == WriteOp::DiscardHunks {
                    let hunks = optional_u32_list(fields, "hunks")?.unwrap_or_default();
                    changes::discard_hunks_with_options(
                        backend,
                        path,
                        &relative,
                        original.as_deref(),
                        staged,
                        &hunks,
                        &snapshot_token,
                        generation,
                        request_id,
                        context,
                        diff_algorithm,
                    )
                    .await?
                } else {
                    let lines = optional_lines(fields)?.unwrap_or_default();
                    changes::discard_lines_with_options(
                        backend,
                        path,
                        &relative,
                        original.as_deref(),
                        staged,
                        &lines,
                        &snapshot_token,
                        generation,
                        request_id,
                        context,
                        diff_algorithm,
                    )
                    .await?
                };
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::WorktreeCreate => {
                let mode: WorktreeCreateMode = match field(fields, "mode") {
                    None => WorktreeCreateMode::NewBranch,
                    Some(value) => serde_json::from_value(value.clone()).map_err(|_| {
                        AppError::new("invalid_request", "字段 mode 的形状无效。")
                    })?,
                };
                let name = optional_text_field(fields, "name")?;
                let start = string_field(fields, "start")?;
                let parent = string_field(fields, "parent")?;
                let directory = string_field(fields, "directory")?;
                let created = sync::create_worktree_with_mode(
                    backend,
                    path,
                    mode,
                    name.as_deref(),
                    &start,
                    &parent,
                    &directory,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("worktree".to_string(), to_value(created)?))
            }
            WriteOp::WorktreePrune => {
                let pruned =
                    worktree_ops::worktree_prune(backend, path, generation, request_id).await?;
                Ok(("prune".to_string(), to_value(pruned)?))
            }
            WriteOp::LockWorktree => {
                let target_path = string_field(fields, "targetPath")?;
                let reason = optional_text_field(fields, "reason")?;
                let result = worktree_ops::lock_worktree(
                    backend,
                    path,
                    &target_path,
                    reason.as_deref(),
                    generation,
                    request_id,
                )
                .await?;
                Ok(("lock".to_string(), to_value(result)?))
            }
            WriteOp::UnlockWorktree => {
                let target_path = string_field(fields, "targetPath")?;
                let result = worktree_ops::unlock_worktree(
                    backend,
                    path,
                    &target_path,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("lock".to_string(), to_value(result)?))
            }
            WriteOp::ResetBranch => {
                let target = string_field(fields, "target")?;
                let mode: ResetMode = deserialize_field(fields, "mode")?;
                let expected_branch = string_field(fields, "expectedBranch")?;
                let expected_head = string_field(fields, "expectedHead")?;
                let confirm_dirty_hard = bool_field(fields, "confirmDirtyHard");
                let result = resolve::reset_branch(
                    backend,
                    path,
                    &target,
                    mode,
                    &expected_branch,
                    &expected_head,
                    confirm_dirty_hard,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("reset".to_string(), to_value(result)?))
            }
            WriteOp::ApplyPatch => {
                let patch_text = raw_text_field(fields, "patchText")?;
                let mode: PatchApplyMode = deserialize_field(fields, "mode")?;
                let result = patch_ops::apply_patch(
                    backend,
                    path,
                    &patch_text,
                    mode,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("patch".to_string(), to_value(result)?))
            }
            WriteOp::GitConfigSet => {
                let scope: GitConfigScope = deserialize_field(fields, "scope")?;
                let key = string_field(fields, "key")?;
                let value = optional_text_field(fields, "value")?.unwrap_or_default();
                let allow_missing_path = bool_field(fields, "allowMissingPath");
                let snapshot = config::git_config_set_with_options(
                    backend,
                    Some(path),
                    scope,
                    &key,
                    &value,
                    allow_missing_path,
                    Some(generation),
                    request_id,
                )
                .await?;
                Ok(("config".to_string(), to_value(snapshot)?))
            }
            WriteOp::GitConfigUnset => {
                let scope: GitConfigScope = deserialize_field(fields, "scope")?;
                let key = string_field(fields, "key")?;
                let snapshot = config::git_config_unset(
                    backend,
                    Some(path),
                    scope,
                    &key,
                    Some(generation),
                    request_id,
                )
                .await?;
                Ok(("config".to_string(), to_value(snapshot)?))
            }
            WriteOp::BranchSwitchWithStash => {
                let name = string_field(fields, "name")?;
                let track_as_name = optional_text_field(fields, "trackAsName")?;
                let mode = string_field(fields, "mode")?;
                let include_untracked = bool_field(fields, "includeUntracked");
                let result = Box::pin(sync::switch_branch_with_stash(
                    backend,
                    path,
                    &name,
                    track_as_name.as_deref(),
                    &mode,
                    include_untracked,
                    generation,
                    request_id,
                ))
                .await?;
                Ok(("switchWithStash".to_string(), to_value(result)?))
            }
            WriteOp::RestoreCommitFile => {
                let commit_oid = string_field(fields, "commitOid")?;
                let parent_oid = optional_text_field(fields, "parentOid")?;
                let mode = string_field(fields, "mode")?;
                let relative = string_field(fields, "path")?;
                let result = history::restore_commit_file(
                    backend,
                    path,
                    &commit_oid,
                    parent_oid.as_deref(),
                    &mode,
                    &relative,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("restore".to_string(), to_value(result)?))
            }
            WriteOp::StashRestoreFile => {
                let oid = string_field(fields, "oid")?;
                let relative = string_field(fields, "path")?;
                let untracked = bool_field(fields, "untracked");
                let result = history::stash_restore_file(
                    backend,
                    path,
                    &oid,
                    &relative,
                    untracked,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("restore".to_string(), to_value(result)?))
            }
            WriteOp::BisectStart => {
                let bad_rev = string_field(fields, "badRev")?;
                let good_rev = string_field(fields, "goodRev")?;
                let result = bisect::bisect_start(
                    backend,
                    path,
                    &bad_rev,
                    &good_rev,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("bisect".to_string(), to_value(result)?))
            }
            WriteOp::BisectMark => {
                let verdict = string_field(fields, "verdict")?;
                let oid = optional_text_field(fields, "oid")?;
                let result = bisect::bisect_mark(
                    backend,
                    path,
                    &verdict,
                    oid.as_deref(),
                    generation,
                    request_id,
                )
                .await?;
                Ok(("bisect".to_string(), to_value(result)?))
            }
            WriteOp::BisectReset => {
                let confirm_dirty = bool_field(fields, "confirmDirty");
                let result = bisect::bisect_reset(
                    backend,
                    path,
                    confirm_dirty,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("bisect".to_string(), to_value(result)?))
            }
            WriteOp::CleanUntracked => {
                let paths = string_list_field(fields, "paths")?;
                let include_directories = bool_field(fields, "includeDirectories");
                let include_ignored = bool_field(fields, "includeIgnored");
                let result = clean::clean_untracked(
                    backend,
                    path,
                    &paths,
                    include_directories,
                    include_ignored,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("clean".to_string(), to_value(result)?))
            }
            WriteOp::TagMove => {
                let name = string_field(fields, "name")?;
                let expected_oid = string_field(fields, "expectedOid")?;
                let target = string_field(fields, "target")?;
                let message = optional_text_field(fields, "message")?;
                let sign = bool_field(fields, "sign");
                let state = tag_ops::tag_move(
                    backend,
                    path,
                    &name,
                    &expected_oid,
                    &target,
                    message.as_deref(),
                    sign,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("tags".to_string(), to_value(state)?))
            }
            WriteOp::TagPushForce => {
                let remote = string_field(fields, "remote")?;
                let name = string_field(fields, "name")?;
                let expected = optional_text_field(fields, "expectedRemoteOid")?.filter(|oid| !oid.is_empty());
                let state = tag_ops::tag_push_force(
                    backend,
                    path,
                    &remote,
                    &name,
                    expected.as_deref(),
                    generation,
                    request_id,
                    credential_field(fields)?.as_ref(),
                )
                .await?;
                Ok(("tags".to_string(), to_value(state)?))
            }
            WriteOp::TagFetch => {
                let remote = string_field(fields, "remote")?;
                let names = match field(fields, "names") {
                    Some(_) => Some(string_list_field(fields, "names")?),
                    None => None,
                };
                let result = tag_ops::tag_fetch(
                    backend,
                    path,
                    &remote,
                    names.as_deref(),
                    generation,
                    request_id,
                    credential_field(fields)?.as_ref(),
                )
                .await?;
                Ok(("tagFetch".to_string(), to_value(result)?))
            }
            WriteOp::IgnoreFileWrite => {
                let kind: IgnoreFileKind = deserialize_field(fields, "kind")?;
                let content = raw_text_field(fields, "content")?;
                let expected_hash = optional_text_field(fields, "expectedHash")?;
                let result = ignore_rules::ignore_file_write(
                    backend,
                    path,
                    kind,
                    &content,
                    expected_hash.as_deref(),
                    generation,
                    request_id,
                )
                .await?;
                Ok(("ignoreFile".to_string(), to_value(result)?))
            }
            WriteOp::UntrackPaths => {
                let paths = string_list_field(fields, "paths")?;
                let result =
                    ignore_rules::untrack_paths(backend, path, &paths, generation, request_id).await?;
                Ok(("untrack".to_string(), to_value(result)?))
            }
            WriteOp::DiscardBackupRestore => {
                // `id` 是协议帧标识（解析时已移出字段），备份清单 ID 用 `backupId` 传。
                let id = string_field(fields, "backupId")?;
                let paths = match field(fields, "paths") {
                    Some(_) => Some(string_list_field(fields, "paths")?),
                    None => None,
                };
                let overwrite = match field(fields, "overwrite") {
                    Some(_) => string_list_field(fields, "overwrite")?,
                    None => Vec::new(),
                };
                let result = discard_backup::discard_backup_restore(
                    backend,
                    path,
                    &id,
                    paths.as_deref(),
                    &overwrite,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("discardRestore".to_string(), to_value(result)?))
            }
            // 分支计划、删除工作区、远程与本地分支几段共享实现的 future 都很大：单独装箱，
            // 不把它们并进 execute 的状态机（调试构建下会撑爆工作线程的栈）。
            WriteOp::WorktreeRemoveWithBranches => Box::pin(self.remove_worktree_with_branches(fields, session)).await,
            WriteOp::WorktreeRemove => {
                let force = bool_field(fields, "force");
                let recent =
                    worktree_ops::remove_worktree(backend, path, force, request_id).await?;
                Ok(("recent".to_string(), to_value(recent)?))
            }
            WriteOp::WorktreeRemoveTarget => {
                let target = string_field(fields, "target")?;
                let expected = string_field(fields, "targetToken")?;
                let stale = || AppError::new("stale_worktree", "附属工作区已变化，请重新预览后确认。");
                let (identity, state) = self.linked_worktree_state(session, &target).await?;
                if identity.path != target || worktree_removal_token(&identity, &state) != expected {
                    return Err(stale());
                }
                let target = Path::new(&identity.path);
                session.git_dir_identity.check(&session.git_dir)?;
                identity.check_root(target).map_err(|_| stale())?;
                worktree_ops::remove_linked_worktree(
                    backend,
                    &session.root,
                    Some(&session.git_dir),
                    target,
                    bool_field(fields, "force"),
                    request_id,
                ).await?;
                Ok(("removedWorktree".to_string(), json!(identity.path)))
            }
            // 文件保存：预期内容版本（digest）就是这次写入的状态前提，写前写后都要核实。
            WriteOp::EditSave => {
                let relative = string_field(fields, "path")?;
                let expected = string_field(fields, "expectedDigest")?;
                let content = raw_text_field(fields, "content")?;
                let snapshot = files::repository_edit_save(
                    backend,
                    path,
                    &relative,
                    &expected,
                    &content,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("edit".to_string(), to_value(snapshot)?))
            }
            WriteOp::IgnorePath => {
                let pattern = raw_text_field(fields, "pattern")?;
                let local = bool_field(fields, "local");
                let written = crate::git::workspace::ignore_path(
                    backend, path, &pattern, local, generation, request_id,
                ).await?;
                Ok(("ignore".to_string(), json!({ "note": written.note })))
            }
            WriteOp::CreateEntry => {
                let relative = string_field(fields, "path")?;
                let kind: RepositoryCreateEntryKind = deserialize_field(fields, "kind")?;
                let snapshot = files::repository_create_entry(
                    backend,
                    path,
                    &relative,
                    kind,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::CopyEntry => {
                let source = string_field(fields, "source")?;
                let target = string_field(fields, "target")?;
                let snapshot = files::repository_copy_entry(
                    backend,
                    path,
                    &source,
                    &target,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            WriteOp::MoveEntry => {
                let source = string_field(fields, "source")?;
                let target = string_field(fields, "target")?;
                let snapshot = files::repository_move_entry(
                    backend,
                    path,
                    &source,
                    &target,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("snapshot".to_string(), to_value(snapshot)?))
            }
            // 删除：permanent 缺省为假，即进系统回收站；绝不隐式切换成不可恢复的删除。
            WriteOp::DeleteEntries => {
                let relatives = string_list_field(fields, "relatives")?;
                let mode = if bool_field(fields, "permanent") {
                    DeleteMode::Permanent
                } else {
                    DeleteMode::Trash
                };
                let result = files::repository_delete_entries(
                    backend,
                    path,
                    &relatives,
                    mode,
                    generation,
                    request_id,
                )
                .await?;
                Ok(("delete".to_string(), to_value(result)?))
            }
        }
    }

    /// 删除附属工作区并按选择删除它的分支：先读分支计划，再删工作区，然后远程分支、本地分支。
    async fn remove_worktree_with_branches(
        &self,
        fields: &Map<String, Value>,
        session: &Session,
    ) -> Result<(String, Value), AppError> {
        let backend = &self.backend;
        let path = session.key.as_str();
        let request_id = internal_request_id();
        let target = string_field(fields, "target")?;
        let expected = string_field(fields, "targetToken")?;
        let delete_branch = bool_field(fields, "deleteBranch");
        let delete_remote = bool_field(fields, "deleteRemote");
        let stale = || AppError::new("stale_worktree", "附属工作区已变化，请重新预览后确认。");
        let (identity, state) = self.linked_worktree_state(session, &target).await?;
        if identity.path != target || worktree_removal_token(&identity, &state) != expected {
            return Err(stale());
        }
        // 先读分支计划再删工作区：删掉之后就看不出它检出的是哪个分支。
        let plan = if delete_branch || delete_remote {
            Some(worktree_ops::worktree_branch_plan(backend, &identity.path).await?)
        } else {
            None
        };
        let target_path = Path::new(&identity.path);
        session.git_dir_identity.check(&session.git_dir)?;
        identity.check_root(target_path).map_err(|_| stale())?;
        worktree_ops::remove_linked_worktree(
            backend,
            &session.root,
            Some(&session.git_dir),
            target_path,
            bool_field(fields, "force"),
            request_id,
        ).await?;
        // 与本机同一顺序：先删远程分支，再用 git branch -d 删本地分支（未合入时 Git 拒绝并保留）。
        // 工作区已经删掉：后面的分支步骤失败不回滚，如实写进结果。
        let mut outcome = worktree_ops::WorktreeRemoval {
            recent: Vec::new(),
            branch: plan.as_ref().and_then(|plan| plan.branch.clone()),
            branch_deleted: false,
            branch_error: None,
            remote_branch: plan.as_ref().and_then(|plan| plan.remote_branch.clone()),
            remote_deleted: false,
            remote_error: None,
        };
        if delete_remote {
            if let Some((remote, name)) = outcome.remote_branch.clone().as_deref().and_then(|full| full.split_once('/')) {
                let current = backend.scheduler.current_generation(path);
                match sync::delete_remote_branch(backend, path, remote, name, true, current, internal_request_id(), None).await {
                    Ok(_) => outcome.remote_deleted = true,
                    Err(error) => outcome.remote_error = Some(error),
                }
            }
        }
        if delete_branch {
            if let Some(name) = outcome.branch.clone() {
                let current = backend.scheduler.current_generation(path);
                match sync::delete_branch(backend, path, &name, false, current, internal_request_id()).await {
                    Ok(_) => outcome.branch_deleted = true,
                    Err(error) => outcome.branch_error = Some(error),
                }
            }
        }
        let mut value = to_value(outcome)?;
        if let Value::Object(map) = &mut value {
            map.remove("recent");
            map.insert("removedWorktree".into(), json!(identity.path));
        }
        Ok(("removal".to_string(), value))
    }

    fn receipt(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let session = self.session_by_key(fields)?;
        // worktreeRemove can delete the root while its common Git directory
        // still holds the operation's receipt.
        session.git_dir_identity.check(&session.git_dir)?;
        let operation_id = string_field(fields, "operationId")?;
        let store = ReceiptStore::new(&session.git_dir);
        // 回执文件存在但读不出来时不能回答「没有记录」：那会让客户端以为可以重发。
        match store.read(&operation_id)? {
            Some(receipt) if receipt.repo == session.key => Ok(json!({
                "receipt": receipt,
                "operationId": operation_id,
                "repo": session.key,
            })),
            Some(_) => Err(AppError::new(
                "receipt_conflict",
                "该操作 ID 属于另一个仓库，未匹配。",
            )),
            None => Ok(json!({
                "receipt": Value::Null,
                "state": "unknown",
                "reason": "not_recorded",
                "operationId": operation_id,
                "repo": session.key,
            })),
        }
    }

    /// 取消一条在途请求。
    ///
    /// 两条路一起走：本进程标记让尚未进入共享实现的请求立即停下；访问远程的请求还要停掉共享
    /// sync 层那条远程命令（等价于桌面端的 `cancel_remote`）。远程可能已经收到部分请求，因此
    /// 这里的回答只说明「已停止等待」，不表示远端没有变化，结果以刷新后的状态为准。
    fn cancel(&self, fields: &Map<String, Value>) -> Result<Value, AppError> {
        let target = string_field(fields, "targetId")?;
        let entry = self
            .cancels
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&target)
            .map(|entry| (Arc::clone(&entry.flag), entry.remote, Arc::clone(&entry.stop)));
        match entry {
            Some((flag, remote, stop)) => {
                flag.store(true, Ordering::SeqCst);
                stop.notify_one();
                let remote_stopped = if remote { self.stop_remote() } else { false };
                Ok(json!({
                    "targetId": target,
                    "cancelled": true,
                    "remoteStopped": remote_stopped,
                }))
            }
            None => Ok(json!({ "targetId": target, "cancelled": false })),
        }
    }

    /// 停止当前仓库正在运行或排队中的远程命令；没有打开仓库时只翻标记。
    fn stop_remote(&self) -> bool {
        let key = self
            .session
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .map(|session| session.key.clone());
        match key {
            Some(key) => sync::cancel_remote(&self.backend, &key).is_ok(),
            None => false,
        }
    }

    async fn repo_session(&self, fields: &Map<String, Value>) -> Result<Session, AppError> {
        let session = self.session(fields)?;
        self.check_identity(&session).await?;
        Ok(session)
    }

    fn session(&self, fields: &Map<String, Value>) -> Result<Session, AppError> {
        let session = self.session_by_key(fields)?;
        session.identity.check_root(&session.root)?;
        Ok(session)
    }

    fn session_by_key(&self, fields: &Map<String, Value>) -> Result<Session, AppError> {
        let repo = string_field(fields, "repo")?;
        let slot = self
            .session
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let session = slot
            .clone()
            .ok_or_else(|| AppError::new("no_repository", "还没有打开远端工作树，请先 open。"))?;
        if session.key != repo {
            return Err(AppError::new(
                "unknown_repo",
                "请求指向的仓库不是当前打开的工作树。",
            ));
        }
        Ok(session)
    }

    async fn common_dir(&self, root: &Path) -> Result<PathBuf, AppError> {
        let git = ops::require_git(&self.backend).await?;
        let (program, args) = common_dir_command(&git.path, root);
        let output = ops::run_git(
            &self.backend,
            &ops::repo_key(root),
            JobKind::Read,
            internal_request_id(),
            program,
            args,
            None,
        )
        .await?;
        if output.output.exit_code != 0 || output.output.stdout_truncated {
            return Err(AppError::new(
                "not_repository",
                "无法定位 Git 目录，未打开仓库。",
            ));
        }
        let path = git_path(&output.output.stdout)?;
        Ok(if path.is_absolute() { path.to_path_buf() } else { root.join(path) })
    }
}
/// 一次性差异游标：绑定仓库、状态令牌、查询与下一页偏移。
#[derive(Serialize)]
struct DiffQuery {
    repo: String,
    identity: String,
    baseline: Option<String>,
    token: String,
    selection: Selection,
    limit: u32,
    offset: u32,
    context: u32,
    as_text: bool,
    diff_algorithm: crate::model::DiffAlgorithm,
}

fn file_response_limit(request: &Request) -> usize {
    if request.large_file_response
        && matches!(
            request.op.as_str(),
            "fileContent" | "filePreview" | "document" | "documentResource"
                | "documentRemoteImage" | "editSnapshot" | "editSave" | "exportPatch"
        )
    {
        protocol::MAX_FILE_RESPONSE_BYTES
    } else {
        protocol::MAX_RESPONSE_BYTES
    }
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
struct Cursor {
    offset: u32,
    query_digest: String,
}

impl Cursor {
    fn for_query(query: &DiffQuery) -> Self {
        use sha2::{Digest, Sha256};
        // Keep the entire query binding independent of path length. The
        // desktop can still read the next offset from the cursor.
        let bytes = serde_json::to_vec(query).expect("a diff query is always serializable");
        Self {
            offset: query.offset,
            query_digest: format!("{:x}", Sha256::digest(bytes)),
        }
    }

    fn encode(&self) -> String {
        let bytes = serde_json::to_vec(self).expect("a diff cursor is always serializable");
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    }

    fn decode(raw: &str) -> Result<Self, AppError> {
        if raw.len() > MAX_DIFF_CURSOR_BYTES {
            return Err(cursor_expired());
        }
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(raw.as_bytes())
            .map_err(|_| cursor_expired())?;
        serde_json::from_slice(&bytes).map_err(|_| cursor_expired())
    }

    fn check(&self, query: &DiffQuery) -> Result<(), AppError> {
        if self == &Self::for_query(query) {
            Ok(())
        } else {
            Err(cursor_expired())
        }
    }
}

fn invalid_baseline() -> AppError {
    AppError::new(
        "invalid_baseline",
        "任务起点必须是当前工作树的完整提交标识。",
    )
}

fn baseline_field(fields: &Map<String, Value>) -> Result<Option<&str>, AppError> {
    match fields.get("baseline") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value))
            if matches!(value.len(), 40 | 64)
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')) =>
        {
            Ok(Some(value))
        }
        Some(_) => Err(invalid_baseline()),
    }
}

fn check_bound_baseline(session: &Session, fields: &Map<String, Value>) -> Result<(), AppError> {
    if baseline_field(fields)?.is_some_and(|baseline| Some(baseline) != session.baseline.as_deref())
    {
        return Err(invalid_baseline());
    }
    Ok(())
}

fn review_file_paths(review: Option<&TaskReview>) -> Option<Vec<&str>> {
    review.map(|review| {
        let mut paths: Vec<_> = review.files.iter().map(|file| file.path.as_str()).collect();
        paths.sort_unstable();
        paths
    })
}

fn cursor_expired() -> AppError {
    AppError::new(
        "cursor_expired",
        "差异游标绑定的仓库、状态或选择已经变化，请重新读取第一页。",
    )
}

fn worktree_removal_token(identity: &WorktreeIdentity, state: &RepoState) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(identity.digest.as_bytes());
    hasher.update(state.token.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn request_digest(op: WriteOp, fields: &Map<String, Value>) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"twiglane-agent-v2/write\0");
    hasher.update(op.name().as_bytes());
    hasher.update([0]);
    // serde_json 的 Map 默认按 key 排序，同一个请求得到同一个摘要。
    // 一次性凭据不进摘要：回执（journal）里连密码的散列也不留，换一组凭据重试仍是同一个请求。
    let mut fields = fields.clone();
    fields.remove(CREDENTIAL_FIELD);
    if let Ok(bytes) = serde_json::to_vec(&fields) {
        hasher.update(bytes);
    }
    let digest = hasher.finalize();
    let mut text = String::with_capacity(digest.len() * 2);
    for byte in digest {
        text.push_str(&format!("{byte:02x}"));
    }
    text
}

/// 只接受声明过的字段：多带一个字段说明客户端按本地命令的形状在调用，
/// 静默忽略可能让它以为某个字段生效了（例如 worktreeRemove 带 path）。
fn reject_undeclared(
    fields: &Map<String, Value>,
    allowed: &[&str],
    op: &str,
) -> Result<(), AppError> {
    for key in fields.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(AppError::new(
                "invalid_request",
                format!("{op} 不接受字段 {key}，未写入仓库。"),
            ));
        }
    }
    Ok(())
}

/// 远程写入在取消、超时、网络中断时结果未知：远端可能已经收到请求。
/// 这类错误不能记成 failed，否则客户端会把一次可能成功的写入当成可重发。
fn remote_write_unconfirmed(op: WriteOp, error: &AppError) -> bool {
    error.write_unconfirmed
        || op.uses_upstream()
            && error.sync_effect != Some(SyncEffect::NoFetchUpdate)
            && matches!(error.code.as_str(), "cancelled" | "timeout" | "network")
}

fn check_cancel(cancel: &AtomicBool) -> Result<(), AppError> {
    if cancel.load(Ordering::SeqCst) {
        Err(AppError::new("cancelled", "请求已取消，未继续。"))
    } else {
        Ok(())
    }
}

/// 反序列化一个结构字段（预览来源、搜索范围、新建类型）；形状不对就明确拒绝。
fn deserialize_field<T: serde::de::DeserializeOwned>(
    fields: &Map<String, Value>,
    key: &str,
) -> Result<T, AppError> {
    let value = field(fields, key)
        .ok_or_else(|| AppError::new("invalid_request", format!("缺少字段 {key}。")))?;
    serde_json::from_value(value.clone())
        .map_err(|_| AppError::new("invalid_request", format!("字段 {key} 的形状无效。")))
}

/// 正文类字段：允许空串与超长文本（文件内容、终端输入），只受单帧上限约束。
/// 路径类字段仍然走带长度与 NUL 检查的 `string_field`。
fn raw_text_field(fields: &Map<String, Value>, key: &str) -> Result<String, AppError> {
    match field(fields, key) {
        None => Ok(String::new()),
        Some(value) => value
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| AppError::new("invalid_request", format!("字段 {key} 必须是字符串。"))),
    }
}

/// 附着响应有界：先按尾部预算裁剪重放，仍超出单帧上限就继续减半，绝不发出半截 JSON。
fn fit_attach(key: &str, snapshot: &TerminalSnapshot) -> Result<Value, AppError> {
    let mut budget = MAX_ATTACH_TAIL;
    loop {
        let (output, truncated) = pty::fit_tail(&snapshot.output, budget);
        let mut value = to_value(snapshot.clone())?;
        if let Value::Object(map) = &mut value {
            map.insert("output".into(), Value::String(output));
            map.insert("replayTruncated".into(), Value::Bool(truncated));
        }
        let body = json!({ "repo": key, "terminal": value });
        let size = serde_json::to_vec(&body)
            .map(|bytes| bytes.len())
            .unwrap_or(usize::MAX);
        if size <= ATTACH_FRAME_LIMIT || budget == 0 {
            return Ok(body);
        }
        budget /= 2;
    }
}

fn safe_op(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(80)
        .collect()
}
fn paths_field(fields: &Map<String, Value>) -> Result<Vec<String>, AppError> {
    let Some(value) = field(fields, "paths") else {
        return Err(AppError::new("invalid_request", "缺少字段 paths。"));
    };
    let Value::Array(items) = value else {
        return Err(AppError::new("invalid_request", "字段 paths 必须是数组。"));
    };
    if items.is_empty() || items.len() > MAX_PATHS {
        return Err(AppError::new(
            "invalid_request",
            format!("paths 必须是 1–{MAX_PATHS} 个路径。"),
        ));
    }
    let mut paths = Vec::with_capacity(items.len());
    for item in items {
        let text = item
            .as_str()
            .ok_or_else(|| AppError::new("invalid_request", "paths 只能包含字符串。"))?;
        if text.is_empty() || text.len() > MAX_FIELD || text.contains('\0') {
            return Err(AppError::new("invalid_request", "paths 中存在无效路径。"));
        }
        paths.push(text.to_string());
    }
    Ok(paths)
}

fn optional_u32_list(fields: &Map<String, Value>, key: &str) -> Result<Option<Vec<u32>>, AppError> {
    let Some(value) = field(fields, key) else {
        return Ok(None);
    };
    let Value::Array(items) = value else {
        return Err(AppError::new(
            "invalid_request",
            format!("字段 {key} 必须是数组。"),
        ));
    };
    let mut values = Vec::with_capacity(items.len());
    for item in items {
        let number = item.as_u64().ok_or_else(|| {
            AppError::new(
                "invalid_request",
                format!("字段 {key} 只能包含非负整数。"),
            )
        })?;
        values.push(number as u32);
    }
    Ok(Some(values))
}

fn optional_lines(
    fields: &Map<String, Value>,
) -> Result<Option<Vec<DiffLineSelection>>, AppError> {
    let Some(value) = field(fields, "lines") else {
        return Ok(None);
    };
    let lines: Vec<DiffLineSelection> = serde_json::from_value(value.clone())
        .map_err(|_| AppError::new("invalid_request", "字段 lines 不是有效的行选择。"))?;
    Ok(Some(lines))
}
/// 握手声明的可选特性（不是 op，不进 capabilities）。
/// - `syncCredential`：同步类写入接受一次性 `credential` 字段，认证失败的错误带 `authTarget`。
/// - `mergeSquash`：`mergeStart` 支持 `mode: "squash"` 及 `SQUASH_MSG` 冲突中止闭环。
/// - `stashOptions`：`stashState`/`stashSave` 支持 `stagedOnly`/`keepIndex`/`paths` 精细化暂存。
/// - `commitOptions`：`commit` 支持 `options`（`--signoff`/GPG 签名/`--allow-empty`/`--no-verify`）。
/// - `historyAdvanced`：`history` 支持 Pickaxe/正则/大小写/拓扑筛选，`compareFileDiff` 支持 `asText`。
/// - `tagSignAuth`：`tagCreate` 支持 `sign`，`tagPush` 支持一次性 `credential`。
/// - `worktreeModes`：`worktreeCreate` 支持 `existing-branch` / `detach` 模式。
/// - `activityLog`：支持每仓脱敏内存态 Git 活动日志读取与清空。
/// - `discardBackup`：`discard` / `discardHunks` / `discardLines` 写入前备份被放弃的内容，
///   可经 `discardBackupsList` / `discardBackupRestore` 恢复。
pub const AGENT_FEATURES: &[&str] = &[
    "syncCredential",
    "mergeSquash",
    "stashOptions",
    "commitOptions",
    "historyAdvanced",
    "tagSignAuth",
    "worktreeModes",
    "activityLog",
    "discardBackup",
    "diff_options",
    "stash_export_patch",
    "history_multi_branches",
];

fn optional_diff_algorithm(
    fields: &Map<String, Value>,
) -> Result<crate::model::DiffAlgorithm, AppError> {
    match field(fields, "diffAlgorithm") {
        None => Ok(crate::model::DiffAlgorithm::Myers),
        Some(value) => serde_json::from_value(value.clone()).map_err(|_| {
            AppError::new(
                "invalid_request",
                "字段 diffAlgorithm 只能是 myers、histogram、patience 或 minimal。",
            )
        }),
    }
}

/// 同步类写入的一次性 HTTP(S) 凭据字段。只在这一次 Git 进程的环境变量里使用，
/// 不进回执、请求摘要或日志。
const CREDENTIAL_FIELD: &str = "credential";

fn credential_field(
    fields: &Map<String, Value>,
) -> Result<Option<crate::git::credential::HttpCredential>, AppError> {
    match fields.get(CREDENTIAL_FIELD) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone()).map(Some).map_err(|_| {
            AppError::new("credential_invalid", "凭据格式无效，未写入仓库。")
        }),
    }
}

/// 可缺省且允许空串的文本字段：搜索词、提交说明、rebase 基底等都可能被清空。
fn optional_text_field(
    fields: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, AppError> {
    match field(fields, key) {
        None => Ok(None),
        Some(value) => {
            let text = value.as_str().ok_or_else(|| {
                AppError::new(
                    "invalid_request",
                    format!("字段 {key} 必须是字符串。"),
                )
            })?;
            if text.len() > MAX_FIELD || text.contains('\0') {
                return Err(AppError::new(
                    "invalid_request",
                    format!("字段 {key} 过长或包含非法字符。"),
                ));
            }
            Ok(Some(text.to_string()))
        }
    }
}

/// 提交、标签与回退共用的过滤条件；缺省值与桌面命令层保持一致。
fn history_request(fields: &Map<String, Value>) -> Result<HistoryRequest, AppError> {
    Ok(HistoryRequest {
        query: optional_text_field(fields, "query")?.unwrap_or_default(),
        offset: optional_u64_field(fields, "offset")?.unwrap_or(0) as u32,
        scope: optional_text_field(fields, "scope")?.unwrap_or_else(|| "current".to_string()),
        author: optional_text_field(fields, "author")?.unwrap_or_default(),
        since: optional_i64_field(fields, "since")?,
        until: optional_i64_field(fields, "until")?,
        path: optional_text_field(fields, "pathFilter")?.unwrap_or_default(),
    })
}

fn history_options(fields: &Map<String, Value>) -> Result<HistoryOptions, AppError> {
    let branches = match field(fields, "branches") {
        None => Vec::new(),
        Some(_) => string_list_field(fields, "branches")?,
    };
    Ok(HistoryOptions {
        pickaxe: optional_text_field(fields, "pickaxe")?.filter(|value| !value.is_empty()),
        pickaxe_regex: bool_field(fields, "pickaxeRegex"),
        grep_regex: bool_field(fields, "grepRegex"),
        case_sensitive: bool_field(fields, "caseSensitive"),
        first_parent: bool_field(fields, "firstParent"),
        no_merges: bool_field(fields, "noMerges"),
        branches,
    })
}

fn stash_options(fields: &Map<String, Value>) -> Result<StashOptions, AppError> {
    let include_untracked = field(fields, "includeUntracked")
        .map(|value| value.as_bool().unwrap_or(true))
        .unwrap_or(true);
    let staged_only = bool_field(fields, "stagedOnly");
    let keep_index = bool_field(fields, "keepIndex");
    let paths = match field(fields, "paths") {
        None => Vec::new(),
        Some(_) => string_list_field(fields, "paths")?,
    };
    Ok(StashOptions {
        include_untracked,
        staged_only,
        keep_index,
        paths,
    })
}

fn optional_i64_field(fields: &Map<String, Value>, key: &str) -> Result<Option<i64>, AppError> {
    match field(fields, key) {
        None => Ok(None),
        Some(value) => value.as_i64().map(Some).ok_or_else(|| {
            AppError::new(
                "invalid_request",
                format!("字段 {key} 必须是整数。"),
            )
        }),
    }
}

fn string_list_field(fields: &Map<String, Value>, key: &str) -> Result<Vec<String>, AppError> {
    let value = field(fields, key)
        .ok_or_else(|| AppError::new("invalid_request", format!("缺少字段 {key}。")))?;
    let Value::Array(items) = value else {
        return Err(AppError::new(
            "invalid_request",
            format!("字段 {key} 必须是数组。"),
        ));
    };
    let mut values = Vec::with_capacity(items.len());
    for item in items {
        let text = item.as_str().ok_or_else(|| {
            AppError::new(
                "invalid_request",
                format!("字段 {key} 只能包含字符串。"),
            )
        })?;
        if text.is_empty() || text.len() > MAX_FIELD || text.contains('\0') {
            return Err(AppError::new(
                "invalid_request",
                format!("字段 {key} 中存在无效条目。"),
            ));
        }
        values.push(text.to_string());
    }
    Ok(values)
}

fn to_value<T: Serialize>(value: T) -> Result<Value, AppError> {
    serde_json::to_value(value)
        .map_err(|_| AppError::new("result_unserializable", "写入结果无法序列化。"))
}
fn field<'a>(fields: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    fields.get(key).filter(|value| !value.is_null())
}

fn string_field(fields: &Map<String, Value>, key: &str) -> Result<String, AppError> {
    let value = field(fields, key)
        .ok_or_else(|| AppError::new("invalid_request", format!("缺少字段 {key}。")))?;
    let text = value
        .as_str()
        .ok_or_else(|| AppError::new("invalid_request", format!("字段 {key} 必须是字符串。")))?;
    if text.len() > MAX_FIELD || text.contains('\0') {
        return Err(AppError::new(
            "invalid_request",
            format!("字段 {key} 过长或包含非法字符。"),
        ));
    }
    if text.is_empty() {
        return Err(AppError::new(
            "invalid_request",
            format!("字段 {key} 不能为空。"),
        ));
    }
    Ok(text.to_string())
}

fn optional_string_field(
    fields: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, AppError> {
    match field(fields, key) {
        None => Ok(None),
        Some(_) => string_field(fields, key).map(Some),
    }
}

fn optional_u64_field(fields: &Map<String, Value>, key: &str) -> Result<Option<u64>, AppError> {
    match field(fields, key) {
        None => Ok(None),
        Some(value) => value.as_u64().map(Some).ok_or_else(|| {
            AppError::new(
                "invalid_request",
                format!("字段 {key} 必须是非负整数。"),
            )
        }),
    }
}

fn bool_field(fields: &Map<String, Value>, key: &str) -> bool {
    field(fields, key).and_then(Value::as_bool).unwrap_or(false)
}

/// 打开仓库前的目录浏览一次最多返回的条目数；超出只标 `truncated`，不分页。
const MAX_DIRECTORY_ENTRIES: usize = 2000;
/// 最多扫描的目录条目数（含隐藏项）。
const MAX_DIRECTORY_SCAN: usize = 100_000;

/// `listDirectory {path?, showHidden?}`：免仓库会话的只读目录列举。
///
/// 只调用 `metadata`/`read_dir`，不创建、不修改任何文件；路径缺省或为空时列用户主目录。
/// 条目只给选择器需要的事实：名字、是否目录、是否 Git 仓库（含 `.git` 文件或目录）、
/// 能否读取（不能时附原因）。
async fn list_directory_request(
    fields: &Map<String, Value>,
    cancel: &Arc<AtomicBool>,
) -> Result<Value, AppError> {
    let raw = optional_text_field(fields, "path")?.filter(|path| !path.is_empty());
    let show_hidden = bool_field(fields, "showHidden");
    let path = match raw {
        Some(raw) => browse_path(&raw)?,
        None => home_directory().ok_or_else(|| {
            AppError::new("home_unavailable", "无法确定远端用户的主目录，请直接输入绝对路径。")
        })?,
    };
    check_cancel(cancel)?;
    let cancel = Arc::clone(cancel);
    tokio::task::spawn_blocking(move || list_directory(&path, show_hidden, &cancel))
        .await
        .map_err(|_| AppError::new("browse_failed", "读取远端目录时出错。"))?
}

fn home_directory() -> Option<PathBuf> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

/// 只接受绝对路径，且不含 `.`/`..` 段：上一级由返回的 `parent` 给出，不靠拼接 `..`。
fn browse_path(raw: &str) -> Result<PathBuf, AppError> {
    let path = PathBuf::from(raw);
    if !path.is_absolute()
        || raw.chars().any(char::is_control)
        || raw.split(['/', '\\']).any(|part| part == "." || part == "..")
    {
        return Err(AppError::new("invalid_path", "请提供远端绝对目录路径。"));
    }
    // 去掉多余与结尾的分隔符，返回的 `path` 与 `parent` 都是规整形式。
    Ok(path.components().collect())
}

/// 线上的路径统一用 `/` 分隔（Windows 为 `C:/...`），与桌面端的绝对路径校验一致。
fn wire_path(path: &Path) -> Option<String> {
    let text = path.to_str()?;
    if cfg!(windows) {
        let text = text.strip_prefix(r"\\?\").unwrap_or(text);
        Some(text.replace('\\', "/"))
    } else {
        Some(text.to_owned())
    }
}

fn directory_error(path: &str, error: &std::io::Error) -> AppError {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => AppError::new(
            "permission_denied",
            format!("没有权限读取远端目录 {path}。"),
        ),
        std::io::ErrorKind::NotFound => {
            AppError::new("path_not_found", format!("远端目录 {path} 不存在。"))
        }
        std::io::ErrorKind::NotADirectory => {
            AppError::new("not_a_directory", format!("{path} 不是目录。"))
        }
        _ => AppError::new("browse_failed", format!("无法读取远端目录 {path}。")),
    }
}

fn unreadable_reason(error: &std::io::Error) -> &'static str {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => "没有读取权限",
        std::io::ErrorKind::NotFound => "目录已不存在",
        _ => "无法读取",
    }
}

fn list_directory(path: &Path, show_hidden: bool, cancel: &AtomicBool) -> Result<Value, AppError> {
    let shown = wire_path(path)
        .ok_or_else(|| AppError::new("invalid_path", "远端目录路径不是有效的 UTF-8。"))?;
    let metadata = std::fs::metadata(path).map_err(|error| directory_error(&shown, &error))?;
    if !metadata.is_dir() {
        return Err(AppError::new("not_a_directory", format!("{shown} 不是目录。")));
    }
    let reader = std::fs::read_dir(path).map_err(|error| directory_error(&shown, &error))?;
    let mut names = BinaryHeap::new();
    let mut hidden = 0usize;
    let mut truncated = false;
    for (index, item) in reader.enumerate() {
        check_cancel(cancel)?;
        if index == MAX_DIRECTORY_SCAN {
            truncated = true;
            break;
        }
        let Ok(item) = item else { continue };
        // 跳过桌面端不能作为路径分段接收的名字。
        let Ok(name) = item.file_name().into_string() else { continue };
        if name.contains('\\') || name.chars().any(char::is_control) {
            continue;
        }
        if name.starts_with('.') && !show_hidden {
            hidden += 1;
            continue;
        }
        let is_dir = match item.file_type() {
            Ok(kind) if !kind.is_symlink() => kind.is_dir(),
            _ => std::fs::metadata(item.path()).is_ok_and(|meta| meta.is_dir()),
        };
        // 目录优先，不区分大小写排序，同名时比较原始名字。堆顶是保留项中排序最靠后的条目。
        let candidate = (!is_dir, name.to_lowercase(), name);
        if names.len() < MAX_DIRECTORY_ENTRIES {
            names.push(candidate);
        } else if let Some(mut last) = names.peek_mut() {
            truncated = true;
            if candidate < *last {
                *last = candidate;
            }
        }
    }
    let mut entries = Vec::with_capacity(names.len());
    for (not_directory, _, name) in names.into_sorted_vec() {
        check_cancel(cancel)?;
        let mut entry = json!({
            "name": name,
            "isDir": !not_directory,
            "isRepository": false,
            "readable": true,
        });
        if !not_directory {
            let full = path.join(&name);
            match std::fs::read_dir(&full) {
                Ok(_) => {
                    entry["isRepository"] = json!(std::fs::symlink_metadata(full.join(".git")).is_ok());
                }
                Err(error) => {
                    entry["readable"] = json!(false);
                    entry["reason"] = json!(unreadable_reason(&error));
                }
            }
        }
        entries.push(entry);
    }
    Ok(json!({
        "path": shown,
        "parent": path.parent().and_then(wire_path),
        "home": home_directory().as_deref().and_then(wire_path),
        "isRepository": std::fs::symlink_metadata(path.join(".git")).is_ok(),
        "entries": entries,
        "truncated": truncated,
        "hiddenCount": hidden,
        "limit": MAX_DIRECTORY_ENTRIES,
    }))
}
