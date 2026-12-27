import type { Projects, WorkspacePreview, WorkspaceManifest, WorkspaceCandidate, WorkspaceDiscovery } from "./workspaces";
import { captureClioraReview, recordClioraCommit, recordClioraMerge, type ClioraSourceSnapshot } from "./cliora-review.svelte";
import { normalizeError, parseAuthTarget } from "./errors";
import {
  isRemoteRepositoryKey,
  parseRemotePatch,
  parseRemoteRepositoryKey,
  remoteChanges,
  remoteDiffDocument,
  remoteDiffPage,
  remoteRepositoryKey,
  remoteReviewPort,
  remoteStatus,
  remoteWorktreePort,
  repositoryBaseName,
  type RemoteConnectionProgress,
  type RemoteDiffDocument,
  type RemoteDiffPage,
  type RemoteDiffRequest,
  type RemoteDiffView,
  type RemoteOpenRequest,
  type RemoteOpenResult,
  type RemoteAgentFeature,
  type RemoteProvision,
  type RemoteCallOp,
  type RemotePatch,
  type RemotePendingWrite,
  type RemotePushContinuation,
  type RemoteReviewOutcome,
  type RemoteTarget,
  type RemoteTerminalOp,
  type RemoteWriteOp,
  type RemoteWorktreeSnapshot,
  type RemoteWriteAction,
  type RemoteWriteRequest,
  type RemoteWriteResult,
} from "./remote-worktree";
import { submoduleDiffFromPatch } from "./submodule";
import { TERMINAL_EXIT_EVENT, TERMINAL_OUTPUT_EVENT } from "./terminal";
import { REMOTE_HUNKS_UNSTAGEABLE_REASON } from "./types";
import type {
  AutolinkRule,
  BatchDeleteResult,
  BatchSyncPreview,
  BatchSyncSession,
  BranchState,
  ChangeRequestDraft,
  ChangeRequestOutcome,
  ChangeRequestPrepare,
  ChangeRequestTokenStatus,
  BranchListing,
  BranchTracking,
  ClioraOutcome,
  ClioraReturnSent,
  ReviewFeedbackPrepared,
  ReviewFeedbackRequest,
  DiffContextSlice,
  DiffLineSelection,
  PreviewSource,
  DocumentSource,
  RemoteBrowseOpenOutcome,
  RemoteDirectoryListing,
  RepositoryDocument,
  FilePreview,
  CloneResult,
  CreatedWorktree,
  HttpCredential,
  CommitBranches,
  CommitDetail,
  CompareFiles,
  CommitOptions,
  CommitPushReport,
  CommitResult,
  CommitTemplateResult,
  DetectedExternalTool,
  DiffAlgorithm,
  DiffResponse,
  ExternalToolLaunchRequest,
  ExternalToolLaunchResult,
  ExternalToolsConfig,
  FileHistoryPage,
  FileBlame,
  BlameView,
  BlameOptions,
  GitActivityEntry,
  GitConfigScope,
  GitConfigSnapshot,
  GitInfo,
  GitLabInstanceEntry,
  CherryPickOutcome,
  HistoryPage,
  IgnoreOutcome,
  LineHistory,
  MergeMode,
  OpenedRepository,
  PanelWidths,
  PatchApplyMode,
  PatchApplyPreview,
  PatchApplyResult,
  PatchExportResult,
  PatchExportSource,
  ReadPatchFileResult,
  RecentRepo,
  ResetMode,
  ResetPreview,
  ResetResult,
  ResolvedRevision,
  SaveReviewMarkdownResult,
  WorktreeBranchPlan,
  WorktreeCreateMode,
  WorktreeLockResult,
  WorktreePrunePreview,
  WorktreePruneResult,
  WorktreeRemoval,
  RemoteRecentRepo,
  RepositoryContentSearch,
  RepositoryDirectory,
  RepositoryEditSnapshot,
  RepositoryFileContent,
  RepositoryPathSearch,
  RepositorySearchScope,
  RepoHead,
  WorktreeOverview,
  RemoteState,
  ForcePushPreview,
  PullConfigHint,
  RemoteTag,
  SettingsDto,
  StashBranchResult,
  StashDetail,
  StashOptions,
  RemoteSshSettings,
  SshInstallOutcome,
  SshInstallProgress,
  SshProbe,
  SshTarget,
  SshTargetInput,
  AbortImpact,
  ConflictView,
  DiscardResult,
  MergeComplete,
  MergePreview,
  MergeSession,
  StashApplyResult,
  StashCountResult,
  StashRestoreFilePreview,
  StashRestoreFileResult,
  StashSaveResult,
  StashState,
  StatusSnapshot,
  StoredReviewProgress,
  TagRange,
  TagState,
  TaskReview,
  TaskReviewToken,
  TerminalActivity,
  TerminalPrefs,
  TerminalProfile,
  TerminalSnapshot,
  Theme,
  PullIntegration,
  TagSortOrder,
  HistoryMenuMode,
  RemoteRemovePreview,
  UndoResult,
  ReflogList,
  SubmoduleDiff,
  SubmoduleList,
  ReflogRestorePreview,
  ReflogRestoreResult,
  InteractiveRebasePlan,
  InteractiveRebaseResult,
  RebaseStep,
  RevertOutcome,
  AmendOutcome,
  ChangeKind,
  AppFailure,
  RepositoryLocation,
  SwitchWithStashMode,
  SwitchWithStashResult,
  RestoreCommitFileMode,
  RestoreCommitFilePreview,
  RestoreCommitFileResult,
  BisectVerdict,
  BisectState,
  BisectActionResult,
  CleanPreview,
  CleanResult,
  KeybindingOverrides,
  CliLaunchRequest,
  ChangelogExportResult,
  ChangelogOptions,
  ChangelogProgress,
  ChangelogTarget,
  CompareFilesPage,
  DiscardBackupList,
  DiscardRestoreResult,
  GitConfigListAll,
  IdentityApplyFailure,
  IdentityApplyResult,
  IdentityProfile,
  IdentityProfilesState,
  IgnoreFileContent,
  IgnoreFileKind,
  IgnoreFileWriteResult,
  IgnoredTrackedFiles,
  TagFetchResult,
  TagVerifyReport,
  UntrackResult,
} from "./types";

/** 获取选项：background 为后台自动获取（不带凭据、不弹登录、同步在途时跳过）。 */
export interface FetchOptions {
  background?: boolean;
}

/** 历史筛选。缺省字段不传，后端按当前分支、无作者、无日期、无路径与默认选项处理。 */
export interface HistoryFilters {
  scope?: string;
  author?: string;
  since?: number;
  until?: number;
  path?: string;
  query?: string;
  pickaxe?: string;
  pickaxeRegex?: boolean;
  grepRegex?: boolean;
  caseSensitive?: boolean;
  firstParent?: boolean;
  noMerges?: boolean;
  /** R6：多分支叠加范围（本地/远程分支名或完整 ref，上限 32）。 */
  branches?: string[];
}

function historyFilterPayload(filters: HistoryFilters | undefined, fileHistory: boolean): Record<string, unknown> {
  if (!filters) return {};
  const payload: Record<string, unknown> = {};
  if (filters.scope) payload.scope = filters.scope;
  if (filters.author) payload.author = filters.author;
  if (filters.since != null) payload.since = filters.since;
  if (filters.until != null) payload.until = filters.until;
  if (!fileHistory && filters.path) payload.pathFilter = filters.path;
  if (fileHistory && filters.query) payload.query = filters.query;
  if (!fileHistory) {
    if (filters.pickaxe) payload.pickaxe = filters.pickaxe;
    if (filters.pickaxeRegex) payload.pickaxeRegex = true;
    if (filters.grepRegex) payload.grepRegex = true;
    if (filters.caseSensitive) payload.caseSensitive = true;
    if (filters.firstParent) payload.firstParent = true;
    if (filters.noMerges) payload.noMerges = true;
    if (filters.branches && filters.branches.length > 0) payload.branches = filters.branches;
  }
  return payload;
}

function forwardLocal<A extends unknown[], R>(fn: (...args: A) => R, ...args: unknown[]): R {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return fn(...(args.slice(0, end) as A));
}

/** 仅在非默认算法（myers）时序列化 diffAlgorithm，避免向旧版远端组件发送冗余字段。 */
function diffAlgorithmField(diffAlgorithm?: DiffAlgorithm): { diffAlgorithm?: DiffAlgorithm } {
  return diffAlgorithm && diffAlgorithm !== "myers" ? { diffAlgorithm } : {};
}

function isDefaultCommitOptions(options?: CommitOptions | null): boolean {
  if (!options) return true;
  return !options.signoff && (options.gpgSign ?? "default") === "default" && !options.allowEmpty && !options.noVerify;
}

type StashExtraOptions = Pick<StashOptions, "stagedOnly" | "keepIndex" | "paths">;

function stashOptionsPayload(options?: StashExtraOptions | null): Record<string, unknown> {
  if (!options) return {};
  const payload: Record<string, unknown> = {};
  if (options.stagedOnly) payload.stagedOnly = true;
  if (options.keepIndex) payload.keepIndex = true;
  if (options.paths && options.paths.length > 0) payload.paths = options.paths;
  return payload;
}

/* ---------------------------------------------------------------- *
 * 后台自动获取让行（R1）
 *
 * 后台获取永远让手动操作先走：本地仓库在途时只取消这一轮后台获取（cancel_remote 带 background，
 * 后端确认后台获取仍在途才取消，不会打断用户自己的远程操作；获取被打断不改工作区、索引与 HEAD），
 * 远端仓库等它结束（agent 的写入不能半路撤回）。
 *
 * 后台获取本身是一次写入，会把仓库代次推进一格。手动操作拿着获取前的代次进来时，只有确认
 * 「获取前代次 → 获取后代次」之间唯一的变化就是这次获取，才换成获取后的代次：
 * - 本地：后端返回获取写入自己产生的代次（fetchedGeneration，失败时为 error.generation），且只在
 *   它正好是获取前代次 + 1、读回状态时代次没再变时才给；这一轮期间收到同仓库的 repo-changed
 *   （外部文件变更推进了代次）就不换。换过去的代次之后若又有变化，后端写锁的代次检查照常拒绝。
 * - 远端：获取回执推进代次前的值必须等于获取前代次，换代次时会话代次仍须等于获取推进后的值。
 * 不满足时不换，按原代次发送，由代次检查以「状态已变化」拒绝，界面刷新后让用户重新确认。
 *
 * 不换代次（只等待）的操作：
 * - 结果依赖远程跟踪引用的当前位置、又没有期望值把关的（按引用名合并、从引用建分支、跟踪远程分支、
 *   切换到远程分支、更新本地分支）；
 * - 破坏性操作（放弃修改、删除、移除、检出提交、撤销提交、中止合并、解决冲突、应用/弹出储藏、
 *   还原提交、修改上一次提交等）：一律要求用户看过最新状态。
 *
 * 获取自身写入的远程跟踪引用（.git/refs/remotes/** 与 .git/logs/refs/remotes/**）不算外部变更：
 * - 本地：后端监听把「全部路径都落在这两处、且收到时刻落在已登记的后台获取回合内」的变化归属
 *   这次获取，不推进代次、不发 repo-changed（见 sync::note_watch_batch）；其他路径照常推进并发事件。
 * - 远端：agent 的 change 事件带仓库相对路径（最多 16 条）。kind 为 git、路径清单完整（不足上限、
 *   没有工作树外的空路径）且全部是远程跟踪引用（或 Git 内部噪声）、并在这一轮后台获取在途或
 *   结束后 REMOTE_FETCH_EVENT_GRACE_MS 内收到时，归属获取，不推进会话代次。
 *   限制：同一时段远端主机上另一个进程（如终端里的 git fetch）只改远程跟踪引用时无法区分，
 *   同样归属获取；工作树的 Git 目录不在工作树内（链接工作树）时路径无法核对，一律按外部变更处理。
 * ---------------------------------------------------------------- */

interface BackgroundFetchRound {
  /** 这一轮开始时调用方给的代次。 */
  from: number;
  /** 可以替调用方换成的代次：只有这次获取是唯一变化时才有值，否则为 null（不换代次）。 */
  to: number | null;
  settled: boolean;
  /** 这一轮结束的时刻（Date.now）；远端判断迟到的远程引用事件是否仍属于这一轮。 */
  settledAt: number | null;
  /** 这一轮开始后收到同仓库的外部变更：不再换代次。 */
  tainted: boolean;
  /** 已有手动操作请求取消这一轮：后来的等待者不再重复取消。 */
  cancelRequested: boolean;
  /** 远端仓库：当前会话代次，换代次时必须仍等于 to。 */
  current?: () => number;
  done: Promise<void>;
}

const backgroundFetchRounds = new Map<string, BackgroundFetchRound>();

/** 这些结果说明这一轮没有执行到写入：不推进代次，也不能替调用方换代次。 */
const BACKGROUND_FETCH_NOT_RUN = new Set([
  "busy_skipped",
  "duplicate",
  "stale",
  "stale_state",
  "no_remote",
  "remote_disconnected",
  "write_pending",
  "busy",
]);

/** 本地仓库只读命令：后台获取在途时照常执行，既不等待也不取消它。 */
const BACKGROUND_FETCH_READ_COMMANDS = new Set([
  "batch_sync_preview", "blame_view", "branch_list", "branch_state", "branch_tracking",
  "change_request_draft", "change_request_prepare", "change_request_token_status", "change_request_instances",
  "commit_branches", "commit_detail", "commit_file_diff", "compare_file_diff", "compare_files",
  "conflict_view", "diff_context_lines", "document_remote_image", "document_resource",
  "file_blame", "file_history", "file_preview", "force_push_preview", "history_page",
  "load_diff", "load_task_diff", "merge_preview", "merge_session", "pull_config_hint",
  "reflog_list", "reflog_restore_preview", "interactive_rebase_plan", "submodule_list",
  "refresh_status", "remote_state", "remove_remote_preview", "repo_heads",
  "repository_content_search", "repository_directory", "repository_document",
  "repository_edit_snapshot", "repository_file_content", "repository_path_search",
  "stash_detail", "stash_file_diff", "stash_state", "tag_range", "tag_remote_state", "tag_state",
  "task_review", "task_review_token", "worktree_branch_plan", "worktree_overview", "tab_status_poll",
  "cancel_remote", "cancel_reads", "cancel_document_resources",
  "reset_preview", "commit_template", "line_history", "resolve_revision",
  "worktree_prune_preview", "export_patch", "apply_patch_preview",
  "git_config_list", "git_activity_log", "clear_git_activity_log",
  "restore_commit_file_preview", "commit_worktree_file_diff", "bisect_state", "clean_preview",
  // 标签、配置、忽略规则与放弃备份补强的只读命令；变更日志导出只写应用外的目标文件，不改仓库。
  "tag_verify", "tag_changelog_export", "compare_files_page", "git_config_list_all",
  "ignore_file_read", "ignored_tracked_files", "discard_backups_list",
  // R4：储藏轻量计数与单文件恢复只读预览。
  "stash_count", "stash_restore_file_preview",
]);

/** 结果由远程跟踪引用的当前位置决定、又没有期望值把关：只等待，不换代次。 */
const BACKGROUND_FETCH_NO_REMAP = new Set([
  "batch_sync_apply", "start_merge", "create_branch_from", "track_remote_as", "switch_branch", "update_branch",
  // 破坏性操作：明确列出，下面的前缀规则再兜底。
  "checkout_commit", "undo_commit", "abort_merge", "reflog_restore", "interactive_rebase_start",
  "resolve_conflict", "pop_stash", "apply_stash", "revert_commits", "amend_commit",
  "stash_branch", "apply_patch", "worktree_prune",
  "switch_branch_with_stash", "restore_commit_file", "stash_restore_file",
  "bisect_start", "bisect_mark", "bisect_reset", "clean_untracked",
  // 强制推送标签以 lease 把关远程，恢复放弃备份以内容哈希把关：都按调用时的代次执行，不换代次。
  "tag_push_force", "discard_backup_restore",
]);
/** 破坏性命令（放弃、删除、移除、重置）：一律不换代次。 */
const BACKGROUND_FETCH_DESTRUCTIVE = /^(discard_|delete_|remove_|reset_|repository_delete_)/;
const BACKGROUND_FETCH_NO_REMAP_REMOTE = new Set([
  "batchSyncApply", "mergeStart", "branchTrack", "branchSwitch", "branchUpdate",
  "discard", "branchDelete", "tagDelete", "deleteRemoteBranch", "remoteRemove", "stashDelete",
  "mergeAbort", "undoCommit", "reflogRestore", "interactiveRebaseStart", "checkoutCommit", "worktreeRemoveTarget", "deleteEntries",
  "resolveConflict", "stashApply", "revert", "amendCommit",
  // SSH 远端补齐的写入：放弃按块/行、恢复并删除、删工作区（带分支）不换代次；新建工作区的起点同 branchCreate 带 start。
  "discardHunks", "discardLines", "stashPop", "worktreeCreate", "worktreeRemoveWithBranches",
  "resetBranch", "stashBranch", "deleteRemoteTag", "worktreePrune", "applyPatch",
  "branchSwitchWithStash", "restoreCommitFile", "stashRestoreFile",
  "bisectStart", "bisectMark", "bisectReset", "cleanUntracked",
  "tagPushForce", "discardBackupRestore",
]);

/** agent 的 change 事件最多列出这么多条路径：列满时清单可能被截断，不能据此归属获取。 */
const REMOTE_EVENT_PATH_LIMIT = 16;
/** 远端事件经 agent 去抖（300ms，持续写入最多 900ms）与传输才到：结束后这段时间内仍算这一轮。 */
const REMOTE_FETCH_EVENT_GRACE_MS = 3000;
const REMOTE_REF_PATH = /^\.git\/(?:logs\/)?refs\/remotes(?:\/|$)/;
/** 与 watch::is_noise_path 一致的 Git 内部噪声：对象、LFS、FETCH_HEAD 与 .git 下的锁文件。 */
const REMOTE_GIT_NOISE_PATH = /^\.git(?:$|\/(?:objects|lfs|FETCH_HEAD)(?:\/|$)|\/.*\.lock$)/;

/**
 * 远端 change 事件是否只是这一轮后台获取写入的远程跟踪引用（见文件头说明）。
 * 路径清单不完整、含工作区或其他 Git 路径、没有可对应的获取回合时都返回 false。
 */
function remoteChangeOwnedByBackgroundFetch(key: string, event: Record<string, unknown>): boolean {
  const round = backgroundFetchRounds.get(key);
  if (!round || round.current === undefined) return false;
  if (round.settled && (round.settledAt === null || Date.now() - round.settledAt > REMOTE_FETCH_EVENT_GRACE_MS)) return false;
  const paths = event.paths;
  if (event.kind !== "git" || !Array.isArray(paths) || paths.length === 0 || paths.length >= REMOTE_EVENT_PATH_LIMIT) {
    return false;
  }
  let remoteRef = false;
  for (const path of paths) {
    if (typeof path !== "string" || path === "") return false;
    if (REMOTE_REF_PATH.test(path)) remoteRef = true;
    else if (!REMOTE_GIT_NOISE_PATH.test(path)) return false;
  }
  return remoteRef;
}

function remapsAfterBackgroundFetch(command: string): boolean {
  return !BACKGROUND_FETCH_NO_REMAP.has(command) && !BACKGROUND_FETCH_DESTRUCTIVE.test(command);
}

/**
 * 登记一轮后台获取；run 的结果与错误原样返回。settledAt/failedAt 从结果推出可换成的代次，
 * 推不出（不能确认这次获取是唯一变化）时返回 null。
 */
async function runBackgroundFetch<T>(
  key: string,
  generation: number,
  run: () => Promise<T>,
  settledAt: (value: T) => number | null,
  failedAt: (failure: ReturnType<typeof normalizeError>) => number | null,
  current?: () => number,
): Promise<T> {
  let finish!: () => void;
  const round: BackgroundFetchRound = {
    from: generation,
    to: null,
    settled: false,
    settledAt: null,
    tainted: false,
    cancelRequested: false,
    current,
    done: new Promise<void>((resolve) => {
      finish = resolve;
    }),
  };
  backgroundFetchRounds.set(key, round);
  try {
    const value = await run();
    round.to = settledAt(value);
    return value;
  } catch (error) {
    const failure = normalizeError(error);
    round.to = BACKGROUND_FETCH_NOT_RUN.has(failure.code) ? null : failedAt(failure);
    throw error;
  } finally {
    round.settled = true;
    round.settledAt = Date.now();
    finish();
  }
}

/**
 * 同仓库出现了外部变更（repo-changed）：这一轮开始之后的变更都让它不再换代次。
 * 事件代次不超过获取前代次的是旧变化（调用方的代次已经包含），不算。
 */
function noteRepoChangedForBackgroundFetch(path: string, generation: number, degraded: boolean): void {
  const round = backgroundFetchRounds.get(path);
  if (round && (degraded || generation > round.from)) round.tainted = true;
}

function backgroundFetchInFlight(key: string): boolean {
  const round = backgroundFetchRounds.get(key);
  return round !== undefined && !round.settled;
}

/** 调用方的代次是否正好停在某一轮后台获取之前（在途，或已完成且可以换代次）。 */
function behindBackgroundFetch(key: string, generation: number): boolean {
  const round = backgroundFetchRounds.get(key);
  return round !== undefined && round.from === generation && (!round.settled || round.to !== null);
}

/**
 * 手动操作开始前让后台获取先退出：在途就（可选地取消并）等它结束；
 * 调用方的代次只落后这一轮获取、且这次获取是唯一变化时返回获取后的代次，否则原样返回。
 */
async function yieldToBackgroundFetch(
  key: string,
  generation: number,
  remap: boolean,
  cancel?: () => Promise<unknown>,
): Promise<number> {
  let round = backgroundFetchRounds.get(key);
  while (round && !round.settled) {
    if (cancel && !round.cancelRequested) {
      round.cancelRequested = true;
      await cancel().catch(() => undefined);
    }
    await round.done;
    round = backgroundFetchRounds.get(key);
  }
  return remapAfterBackgroundFetch(key, generation, remap);
}

/** 同步部分：后台获取已结束时按它的结果换代次（没有在途的一轮就不让出事件循环）。 */
function remapAfterBackgroundFetch(key: string, generation: number, remap: boolean): number {
  const round = backgroundFetchRounds.get(key);
  if (
    remap &&
    round &&
    round.settled &&
    round.to !== null &&
    round.from === generation &&
    !round.tainted &&
    (round.current === undefined || round.current() === round.to)
  ) {
    return round.to;
  }
  return generation;
}

/** 测试用：清掉各仓库的后台获取记录。 */
export function resetBackgroundFetchRounds(): void {
  backgroundFetchRounds.clear();
}

let tauriCore: Promise<typeof import("@tauri-apps/api/core")> | null = null;

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  // 模块只加载一次：后台获取在途时会有多个命令并发等待加载。
  tauriCore ??= import("@tauri-apps/api/core").catch((error: unknown) => {
    tauriCore = null;
    throw error;
  });
  const { invoke: call } = await tauriCore;
  try {
    if (
      args &&
      typeof args.path === "string" &&
      typeof args.generation === "number" &&
      !BACKGROUND_FETCH_READ_COMMANDS.has(command) &&
      !(command === "fetch_remote" && args.background === true) &&
      backgroundFetchRounds.has(args.path)
    ) {
      const path = args.path;
      const generation = await yieldToBackgroundFetch(
        path,
        args.generation,
        remapsAfterBackgroundFetch(command),
        // 只取消后台获取：后端确认它仍在途才取消，不会打断用户自己在途的远程操作。
        () => invoke<void>("cancel_remote", { path, background: true }),
      );
      if (generation !== args.generation) args = { ...args, generation };
    }
    return await call<T>(command, args);
  } catch (error) {
    throw normalizeError(error);
  }
}

export async function listenEvent<T>(
  name: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<T>(name, (event) => {
    if (name === "repo-changed") {
      const change = event.payload as { path?: unknown; generation?: unknown; degraded?: unknown };
      if (typeof change.path === "string" && typeof change.generation === "number") {
        noteRepoChangedForBackgroundFetch(change.path, change.generation, change.degraded === true);
      }
    }
    handler(event.payload);
  });
  const dispatch = (event: Event) => handler((event as CustomEvent<T>).detail);
  remoteEvents.addEventListener(name, dispatch);
  return () => {
    remoteEvents.removeEventListener(name, dispatch);
    unlisten();
  };
}

/** 当前应用版本号（tauri.conf.json 的 version）；浏览器/预览环境没有 Tauri 运行时，返回 null。 */
export async function appVersion(): Promise<string | null> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return null;
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}

/** 选择一个目录；`defaultPath` 是对话框打开时所在的目录（不存在时由系统退回默认位置）。 */
export async function pickDirectory(title: string, defaultPath?: string): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({ directory: true, multiple: false, title, ...(defaultPath ? { defaultPath } : {}) });
  return typeof selected === "string" ? selected : null;
}

export async function pickFile(title: string): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({ directory: false, multiple: false, title });
  return typeof selected === "string" ? selected : null;
}

/**
 * cliora v2 审查链接解析结果。协议校验在 Rust 侧完成，前端只按它打开准确的 worktree。
 * `worktreePath` 是后端校验过的绝对路径，不含任何凭据。
 */
export interface ClioraReviewRequest {
  protocolVersion: 2 | 3;
  workspaceId: string | null;
  repositoryId: string | null;
  workspaceName: string | null;
  reviewId: string;
  sessionId: string;
  worktreePath: string;
  baseline: string | null;
}

export async function saveWorkspaceFile(): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  return save({ title: "发布项目清单", defaultPath: "project.dev-workspace.json", filters: [{ name: "项目清单", extensions: ["json"] }] });
}
export async function pickDirectories(): Promise<string[]> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({ title: "选择项目仓库（可多选）", directory: true, multiple: true });
  return Array.isArray(selected) ? selected : typeof selected === "string" ? [selected] : [];
}

/** 选择本机补丁文件（.patch / .diff）。 */
export async function pickPatchFile(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    title: "选择补丁文件",
    directory: false,
    multiple: false,
    filters: [{ name: "补丁文件", extensions: ["patch", "diff"] }],
  });
  return typeof selected === "string" ? selected : null;
}

/** 选择补丁导出保存路径。 */
export async function savePatchFile(defaultPath = "changes.patch"): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  return save({
    title: "导出补丁文件",
    defaultPath,
    filters: [{ name: "补丁文件", extensions: ["patch", "diff"] }],
  });
}

/** 选择审阅意见 Markdown 导出保存路径。 */
export async function saveMarkdownFile(defaultPath = "review.md"): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  return save({
    title: "导出审阅意见（Markdown）",
    defaultPath,
    filters: [{ name: "Markdown 文档", extensions: ["md", "markdown"] }],
  });
}

/* ------------------------------------------------------------------ *
 * 仓库位置分派（T6）：本机仓库继续走原生命令，SSH 工作树走远端端口。
 * 两条路径在这一个 API 边界返回同一套 DTO，界面不需要第二套页面；
 * 远端仓库的稳定键（ssh://hostId/path）进入这里时绝不落回本机 Git。
 * ------------------------------------------------------------------ */

/** 远端一次完整差异最多续读的页数：超过就明确截断，不做无界循环。 */
const REMOTE_DIFF_PAGE_LIMIT = 64;

/** 有界差异缓存：按状态令牌失效，不随仓库大小无限增长。 */
const REMOTE_DIFF_CACHE_LIMIT = 32;

/** 明确「没有写进去」的远端错误：可以清掉待确认记录，也不需要重发。 */
const DEFINITIVE_WRITE_CODES = new Set([
  "remote_busy",
  "remote_not_sent",
  "remote_request",
  "remote_request_size",
  "bad_request",
  "invalid_path",
  "invalid_selection",
  "selection_expands",
  "stale_state",
  "index_locked",
  "nothing_staged",
  "unmerged",
  "git_operation_active",
  // 钩子拒绝与签名失败都发生在写入提交对象之前：远端 v1 组件回 hook_failed，
  // 本机分类与 v2 组件回 hook_rejected / signing_failed，三者都表示没有写进去。
  "hook_rejected",
  "hook_failed",
  "signing_failed",
  "empty_message",
  // 操作记录恢复在写锁内复查后整体拒绝：都表示没有执行 reset。
  "reflog_dirty",
  "reflog_detached",
  "reflog_head_changed",
  "reflog_operation",
  "reflog_same",
  "reflog_target",
  "reflog_failed",
  // 子模块更新前的核对拒绝：没有运行 submodule update。
  "submodule_dirty",
  "submodule_conflict",
  "submodule_missing",
  // 交互式变基在写锁内复查后整体拒绝，或 Git 已放弃变基：都表示没有改写提交。
  "rebase_dirty",
  "rebase_detached",
  "rebase_head_changed",
  "rebase_operation",
  "rebase_base",
  "rebase_empty",
  "rebase_too_many",
  "rebase_merge_commits",
  "rebase_plan_invalid",
  "rebase_noop",
  "rebase_published",
  "rebase_editor",
  "draft_secret",
  "remote_unsupported",
  "dirty_hard_confirmation_required",
  "config_key_forbidden",
  "patch_path_traversal",
  "patch_too_large",
  "patch_empty",
  // R1–R4 预写拒绝码：均在修改磁盘/引用前整体拦截，确定未生效。
  "invalid_mode",
  "switch_blocked_operation",
  "stash_empty",
  "branch_exists",
  "invalid_branch_name",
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
  // R8–R10 预写拒绝码（配置校验、忽略规则哈希冲突、取消跟踪参数）：均在写入前整体拒绝，确定未生效。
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
  // R2/R3 标签预写拒绝码：tag_changed / tag_message_required 在写锁内比对后整体拒绝；tag_move_failed 为
  // git tag -f 失败（引用未改）；lease_rejected / force_rejected 表示远程标签未被覆盖或强推命令未发出；
  // tag_remote_failed 为拉取前读取远程标签失败（尚未拉取）。拉取冲突逐条在结果里报告，不是错误码。
  "tag_changed",
  "tag_message_required",
  "tag_move_failed",
  "lease_rejected",
  "force_rejected",
  "tag_remote_failed",
  // 单仓库高频体验增强（R2/R4）预写拒绝码：均在修改磁盘/索引前整体拦截，确定未生效。
  "stash_missing",
  "stale_patch",
  "full_file_patch_unsupported",
  "file_missing",
  "invalid_oid",
  "not_text",
  "truncated_diff",
  "empty_lines",
  "empty_hunks",
  "discard_staged_unsupported",
  "discard_untracked_unsupported",
]);

/**
 * 远端差异缓存的一项：解析好的文档，以及这份差异「不能按块暂存」的真实原因。
 *
 * 原因属于整份差异（而不是某一页），随文档一起缓存，翻页与命中缓存都给同一句话。
 */
interface RemoteDiffCacheEntry {
  document: RemoteDiffDocument;
  hunksStageableReason: string | null;
  /** gitlink 差异的新旧提交：与本机 `DiffResponse.submodule` 同义。 */
  submodule: SubmoduleDiff | null;
}

function newRemoteDiffCache() {
  return {
    entries: new Map<string, RemoteDiffCacheEntry>(),
    pending: new Map<string, Promise<RemoteDiffCacheEntry>>(),
  };
}

type RemoteDiffOptions = Pick<RemoteDiffRequest, "head" | "original" | "originalKnown" | "context" | "asText" | "diffAlgorithm">;

interface RemoteRepositorySession {
  key: string;
  hostId: string;
  hostRevision: string;
  /** 主机显示名；只用于展示，不参与仓库键。 */
  host: string;
  /** 远端仓库身份（agent 返回的 repo 标识），每次响应都要核对。 */
  repo: string;
  root: string;
  sessionId: string;
  /** 远端状态令牌：状态一变就换新值。 */
  token: string;
  /** 数值代次：主界面对旧响应的比较照旧成立。 */
  generation: number;
  latest: RemoteWorktreeSnapshot;
  reviewId: string | null;
  baseline: string | null;
  statusRequest: number;
  pending: RemotePendingWrite | null;
  pushContinuations: RemotePushContinuation[];
  recoveryNotice: string | null;
  draft: string;
  reviewProgress?: StoredReviewProgress;
  projectHostId?: string;
  personalWrites: Promise<unknown>;
  /**
   * 这次远端会话里实际做成的 Git 结果阶段：只由已经核对完成的 commit 推进，
   * 返回 Cliora 时按它声明结果（没有提交就是 reviewed）。
   */
  outcome: RemoteReviewOutcome;
  /**
   * 这次会话里改变过 HEAD、却没有被原生审查账本登记的 op（合入、修订、拣选、还原）。
   * 有值时不能声明 committed/merged，返回 Cliora 时必须说明原因。
   */
  unrecordedHeadOp: string | null;
  /** 这次会话已经成功送回 Cliora 的阶段：只有它能让冲突收到 duplicate 的说法。 */
  returnedOutcome: RemoteReviewOutcome | null;
  /**
   * 连接断开后只读：已读内容保留，但写入与新的读取都不再发送，
   * 直到重新打开这个远端仓库。绝不因为断线改用本机 Git。
   */
  disconnected: boolean;
  /** 导致断线的错误码：前端按它决定是否自动重连（不可重试码只保留手动重连）。 */
  disconnectCode: string | null;
  /** 正在原地重连：重连与核对待确认写入完成前保持断线只读。 */
  reconnecting: boolean;
  /**
   * 重连时核对到的写入结果（已完成、没有执行或只完成一部分）：回执一落定就记下，
   * 只有某次重连成功把它交给调用方之后才清掉，刷新时又断线也不会丢。
   */
  reconnectOutcome: RemoteReconnectWriteOutcome | null;
  /** 传输代数：每次重连加一。旧传输上迟到的失败不再把新连接判成断线。 */
  connection: number;
  /** 远端组件在握手时声明的能力与特性列表（旧版远端可能为空）。 */
  capabilities: string[];
  features: string[];
  diffs: ReturnType<typeof newRemoteDiffCache>;
  terminals: Set<string>;
}

/** 把会话判为断线；`connection` 给出时只认同一代传输上的失败。 */
function markRemoteDisconnected(session: RemoteRepositorySession, code: string, connection = session.connection): void {
  if (connection !== session.connection || session.disconnected) return;
  session.disconnected = true;
  session.disconnectCode = code;
  noteRemoteState();
}

/** 终端与外壳看到的连接身份：重连后换新值，旧终端随之失效。 */
function remoteConnectionKey(session: RemoteRepositorySession): string {
  return session.connection === 0 ? session.sessionId : `${session.sessionId}~${session.connection}`;
}

/** 传输层错误：连接已不可用，界面转入只读。 */
const DISCONNECT_CODES = new Set(["remote_disconnected", "ssh_failed", "remote_timeout", "ssh_auth_failed", "target_changed", "worktree_changed"]);

const remoteSessions = new Map<string, RemoteRepositorySession>();
const remoteEvents = new EventTarget();
let remoteGeneration = 1000;
let remoteOpenEpoch = 0;

function checkRemoteResponse(session: RemoteRepositorySession, generation = session.generation): void {
  if (remoteSessions.get(session.key) !== session) {
    throw remoteError("remote_disconnected", "远端仓库已切换，这次读取已丢弃。");
  }
  if (generation !== session.generation) {
    throw remoteError("stale", "远端仓库已有变化，请重新读取。", session.generation);
  }
}

/**
 * 远端会话状态的订阅者：待确认写入、断线与会话增删都叫醒一次，
 * 外壳据此重新读取 remoteRepositoryState，不必轮询。
 */
const remoteStateListeners = new Set<() => void>();

function noteRemoteState(): void {
  for (const listener of [...remoteStateListeners]) listener();
}

/** 订阅远端会话状态变化，返回取消订阅函数。 */
export function onRemoteStateChange(listener: () => void): () => void {
  remoteStateListeners.add(listener);
  return () => {
    remoteStateListeners.delete(listener);
  };
}

function remoteError(code: string, message: string, generation?: number): AppFailure {
  return generation === undefined ? { code, message } : { code, message, generation };
}

/** 只有真的带了凭据才附上 `credential` 字段：没有凭据的请求形状与以前完全一致。 */
function withCredential<T extends Record<string, unknown>>(
  args: T,
  credential: HttpCredential | null | undefined,
): T & { credential?: HttpCredential } {
  return credential ? { ...args, credential } : args;
}

function newOperationId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-4" + hex.slice(13, 16) + "-a" + hex.slice(17, 20) + "-" + hex.slice(20, 32);
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function remoteSession(key: string): RemoteRepositorySession {
  const session = remoteSessions.get(key);
  if (!session) {
    throw remoteError("remote_disconnected", "远端仓库连接已断开，请重新连接或重新打开这个远端仓库。");
  }
  return session;
}

/**
 * 状态令牌变化时才推进数值代次：同一状态重复读取不会让界面把旧响应当成新代次，
 * 状态真的变化时旧响应又一定会被丢弃。
 */
function advanceRemoteGeneration(session: RemoteRepositorySession, snapshot: RemoteWorktreeSnapshot): number {
  if (session.token !== snapshot.generation) {
    session.token = snapshot.generation;
    remoteGeneration += 1;
    session.generation = remoteGeneration;
    session.diffs = newRemoteDiffCache();
  }
  session.latest = snapshot;
  return session.generation;
}

function openedRemote(session: RemoteRepositorySession): OpenedRepository {
  return {
    summary: {
      name: repositoryBaseName(session.root),
      path: session.key,
      host: session.host,
      remotePath: session.root,
    },
    generation: session.generation,
    snapshot: remoteStatus(session.latest, session.generation),
    draft: session.draft,
    remoteReviewProgress: session.reviewProgress,
    remoteProjectHostId: session.projectHostId,
    watchDegraded: session.latest.watchDegraded ?? false,
  };
}

async function remoteStatusOf(session: RemoteRepositorySession): Promise<RemoteWorktreeSnapshot> {
  if (session.disconnected) {
    throw remoteError("remote_disconnected", "远端连接已断开，正在自动重连或可在状态栏重新连接；当前内容只读。");
  }
  const request = ++session.statusRequest;
  const generation = session.generation;
  const connection = session.connection;
  let snapshot: RemoteWorktreeSnapshot;
  try {
    snapshot = await remoteWorktreePort.status(session.sessionId);
  } catch (error) {
    checkRemoteResponse(session, generation);
    const failure = normalizeError(error);
    if (DISCONNECT_CODES.has(failure.code)) markRemoteDisconnected(session, failure.code, connection);
    session.diffs = newRemoteDiffCache();
    throw failure;
  }
  checkRemoteResponse(session, generation);
  if (request !== session.statusRequest) {
    throw remoteError("cancelled", "已收到较新的远端状态请求，这次结果已丢弃。");
  }
  if (session.disconnected && !session.reconnecting && connection === session.connection) {
    session.disconnected = false;
    session.disconnectCode = null;
    noteRemoteState();
  }
  if (snapshot.repo !== session.repo) {
    throw remoteError("target_changed", "远端工作树身份已变化，请重新打开这个远端仓库。");
  }
  const changedHead = session.latest.head !== snapshot.head || session.latest.branch !== snapshot.branch;
  advanceRemoteGeneration(session, snapshot);
  if (changedHead) noteRemoteState();
  return snapshot;
}

async function loadRemotePatch(
  session: RemoteRepositorySession,
  path: string,
  view: RemoteDiffView,
  options: RemoteDiffOptions,
): Promise<RemotePatch & { snapshot: string | null; hunksStageableReason: string | null; submodule: SubmoduleDiff | null }> {
  const chunks: Uint8Array[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let total = 0;
  let truncated = false;
  const generation = session.generation;
  const cache = session.diffs;
  const version = session.token;
  const stagedHunks = new Set<number>();
  const connection = session.connection;
  let snapshot: string | null = null;
  let canStage = false;
  let reason: string | null = null;
  while (pages < REMOTE_DIFF_PAGE_LIMIT) {
    let page: RemoteDiffPage;
    try {
      page = await remoteWorktreePort.diff({
        sessionId: session.sessionId,
        generation: version,
        path,
        view,
        ...options,
        ...(cursor ? { cursor } : {}),
      });
    } catch (error) {
      checkRemoteDiffResponse(session, generation, cache);
      const failure = normalizeError(error);
      if (DISCONNECT_CODES.has(failure.code)) markRemoteDisconnected(session, failure.code, connection);
      throw failure;
    }
    checkRemoteDiffResponse(session, generation, cache);
    const token = typeof page.snapshot === "string" && /^[a-f0-9]{64}$/.test(page.snapshot) ? page.snapshot : null;
    if (pages === 0) {
      reason = page.hunksStageableReason ?? null;
      snapshot = token;
      canStage = page.hunksStageable === true;
    } else if (token !== snapshot) {
      throw remoteError("stale_patch", "远端差异在分页期间发生变化，请重新读取。", generation);
    }
    for (const hunk of page.stageableHunks ?? []) stagedHunks.add(hunk);
    truncated ||= page.truncated === true;
    const bytes = decodeBase64(page.data);
    chunks.push(bytes);
    total += bytes.length;
    pages += 1;
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  truncated ||= cursor !== null;
  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.length;
  }
  const text = new TextDecoder().decode(joined);
  const patch = parseRemotePatch(text, {
    hunksStageable: canStage && snapshot !== null && !truncated,
  });
  for (const hunk of patch.hunks) hunk.stageable &&= stagedHunks.has(hunk.index);
  return {
    ...patch,
    snapshot,
    hunksStageableReason: patch.hunks.some((hunk) => hunk.stageable) ? null : reason ?? REMOTE_HUNKS_UNSTAGEABLE_REASON,
    submodule: submoduleDiffFromPatch(text),
    ...(truncated ? { truncated: true } : {}),
  };
}

function checkRemoteDiffResponse(
  session: RemoteRepositorySession, generation: number, cache: RemoteRepositorySession["diffs"],
): void {
  checkRemoteResponse(session, generation);
  if (session.disconnected) throw remoteError("remote_disconnected", "远端连接已断开，这次差异读取已丢弃。");
  if (session.diffs !== cache) throw remoteError("stale", "远端差异已失效，请重新读取。", session.generation);
}

async function loadRemoteDiffPage(
  session: RemoteRepositorySession, path: string, view: RemoteDiffView, options: RemoteDiffOptions,
  offset: number, limit: number,
): Promise<DiffResponse> {
  // 每次会话或代次变化都会换缓存。行窗口只影响本地切页，不参与协议请求。
  const cache = session.diffs;
  const generation = session.generation;
  const key = JSON.stringify([
    view,
    path,
    options.head,
    options.original,
    options.originalKnown,
    options.context,
    options.asText,
    options.diffAlgorithm ?? "myers",
  ]);
  let entry = cache.entries.get(key);
  if (!entry) {
    let pending = cache.pending.get(key);
    if (!pending) {
      pending = loadRemotePatch(session, path, view, options).then((patch) => {
        checkRemoteDiffResponse(session, generation, cache);
        const snapshot = view === "task" ? session.token : patch.snapshot ?? session.token;
        const loaded = {
          document: remoteDiffDocument(patch, generation, path, view === "staged", snapshot),
          hunksStageableReason: patch.hunksStageableReason ?? (view === "task" ? REMOTE_HUNKS_UNSTAGEABLE_REASON : null),
          submodule: patch.submodule,
        };
        if (cache.entries.size >= REMOTE_DIFF_CACHE_LIMIT) cache.entries.clear();
        cache.entries.set(key, loaded);
        return loaded;
      }).finally(() => cache.pending.delete(key));
      cache.pending.set(key, pending);
    }
    entry = await pending;
    checkRemoteDiffResponse(session, generation, cache);
  }
  const page = { ...remoteDiffPage(entry.document, offset, limit), hunksStageableReason: entry.hunksStageableReason };
  return entry.submodule ? { ...page, submodule: entry.submodule } : page;
}

/** 兼容未单独返回审查阶段的提交回执。 */
const REVIEW_OUTCOME_BY_OP: Record<string, RemoteReviewOutcome> = {
  commit: "committed",
  commitAndPush: "committed",
};

/** 这些操作可能更新 HEAD，登记的审查阶段以原生回执为准。 */
const UNRECORDED_HEAD_OPS = new Set(["mergeComplete", "amendCommit", "cherryPick", "revert"]);

const REVIEW_OUTCOME_ORDER: RemoteReviewOutcome[] = ["reviewed", "committed", "merged"];

/** 记录这次会话真正做成的阶段；阶段只前进，回退的写入不会把声明降下来。 */
function noteRemoteOutcome(session: RemoteRepositorySession, op: string, recorded?: RemoteReviewOutcome | null): void {
  if (recorded) session.unrecordedHeadOp = null;
  else if (UNRECORDED_HEAD_OPS.has(op) && session.unrecordedHeadOp === null) session.unrecordedHeadOp = op;
  const reached = recorded ?? REVIEW_OUTCOME_BY_OP[op];
  if (!reached) return;
  if (REVIEW_OUTCOME_ORDER.indexOf(reached) > REVIEW_OUTCOME_ORDER.indexOf(session.outcome)) {
    session.outcome = reached;
  }
}

/** 最近一次获取回执落定时，代次从哪一格推进到哪一格（后台获取据此确认自己是唯一变化）。 */
const remoteFetchAdvances = new WeakMap<RemoteRepositorySession, { before: number; after: number }>();

async function settleRemoteWrite(
  session: RemoteRepositorySession,
  result: RemoteWriteResult,
  op: RemotePendingWrite["op"],
): Promise<RemoteWorktreeSnapshot> {
  checkRemoteResponse(session);
  if (result.state === "completed" && result.snapshot.repo !== session.repo) {
    throw remoteError("target_changed", "远端工作树身份已变化，请重新打开这个远端仓库。", session.generation);
  }
  if (result.pushContinuations !== undefined) session.pushContinuations = result.pushContinuations;
  if (result.state === "completed") {
    session.pending = null;
    session.recoveryNotice = null;
    if ((op === "commit" || op === "commitAndPush") && result.draftCleared !== false) session.draft = "";
    noteRemoteOutcome(session, op, result.reviewOutcome);
    session.diffs = newRemoteDiffCache();
    const before = session.generation;
    advanceRemoteGeneration(session, result.snapshot);
    if (op === "fetch") remoteFetchAdvances.set(session, { before, after: session.generation });
    noteRemoteState();
    return result.snapshot;
  }
  if (result.state === "partial") {
    session.pending = null;
    session.recoveryNotice = result.message;
    await remoteStatusOf(session).catch(() => undefined);
    checkRemoteResponse(session);
    noteRemoteState();
    throw remoteError(result.code, result.message, session.generation);
  }
  if (result.state === "failed") {
    // 远端已核实这次写入没有生效：清掉待确认记录，错误如实上报。
    session.pending = null;
    noteRemoteState();
    const failure = remoteError(result.code ?? "remote_write_failed", result.message || "远端操作失败，工作树没有被改动。", session.generation);
    // HTTP(S) 认证失败：远端 Git 访问的远程需要登录，凭据随重试的写入一次性带给 agent。
    const authTarget = parseAuthTarget((result as { authTarget?: unknown }).authTarget);
    throw authTarget ? { ...failure, authTarget } : failure;
  }
  session.pending = { operationId: result.operationId, op: result.op ?? op };
  noteRemoteState();
  throw remoteError("write_pending", result.message || "远端操作结果待确认，重新连接后会先核对这次操作的结果。", session.generation);
}

async function recoverRemoteWrite(
  session: RemoteRepositorySession,
  onReceipt?: (state: RemoteWriteResult["state"]) => void,
): Promise<RemoteWorktreeSnapshot | null> {
  const pending = session.pending;
  if (!pending) return null;
  let result: RemoteWriteResult;
  try {
    // 只查询原操作 ID 的回执，绝不重发写入。
    result = await remoteWorktreePort.recover(session.sessionId, pending.operationId);
  } catch (error) {
    throw normalizeError(error);
  }
  // 回执状态显式交给调用方，不靠错误文本反推（partial 的消息可能为空或与旧提示重合）。
  onReceipt?.(result.state);
  return settleRemoteWrite(session, result, pending.op);
}

async function remoteWrite(
  session: RemoteRepositorySession,
  action: RemoteWriteAction,
  generation: number,
): Promise<Extract<RemoteWriteResult, { state: "completed" }>> {
  // 后台获取在途时让它先结束（远端写入不能半路撤回，只等待），代次只落后这一轮获取时换成新代次。
  generation = backgroundFetchInFlight(session.key)
    ? await yieldToBackgroundFetch(session.key, generation, true)
    : remapAfterBackgroundFetch(session.key, generation, true);
  if (session.disconnected) {
    throw remoteError("remote_disconnected", "远端连接已断开，本次写入没有发送；重连成功后可以再试。");
  }
  if (generation !== session.generation) {
    throw remoteError("stale", "远端仓库已有变化，请刷新后重试。", session.generation);
  }
  if (session.pending) {
    throw remoteError(
      "write_pending",
      "上一次远端操作的结果还没有核对，重新连接核对后才能再写入。",
      session.generation,
    );
  }
  const operationId = newOperationId();
  const op = action.op === "commit" && action.pushAfter ? "commitAndPush" : action.op;
  session.pending = { operationId, op };
  noteRemoteState();
  let result: RemoteWriteResult;
  try {
    result = await remoteWorktreePort.write({
      ...action,
      sessionId: session.sessionId,
      generation: session.token,
      operationId,
    } as RemoteWriteRequest);
  } catch (error) {
    const failure = normalizeError(error);
    if (DEFINITIVE_WRITE_CODES.has(failure.code)) {
      session.pending = null;
      noteRemoteState();
      throw failure;
    }
    // 未收到回执：按「结果未知」处理，不重发、不冒充失败，写入保持禁用。
    throw remoteError("write_pending", failure.message, session.generation);
  }
  await settleRemoteWrite(session, result, op);
  if (result.state !== "completed") throw remoteError("remote_protocol", "远端写入回执格式无效。");
  return result;
}

async function closeRemoteSession(
  session: RemoteRepositorySession,
  reason: string,
  preserveReview = false,
): Promise<void> {
  if (remoteSessions.get(session.key) === session) {
    remoteSessions.delete(session.key);
    noteRemoteState();
  }
  await session.personalWrites.catch(() => undefined);
  try {
    await remoteWorktreePort.close(session.sessionId);
  } catch {
    // 关闭失败不改变本机会话已结束的事实；下次打开会重新建立连接。
  }
  if (session.reviewId && !preserveReview) {
    try {
      await remoteReviewPort.end(session.reviewId, reason);
    } catch {
      // 来源已失效时不再补发回执。
    }
  }
}

export interface RemoteOpenFeedback {
  onProgress?: (value: RemoteConnectionProgress) => void;
  signal?: AbortSignal;
  onAdopting?: () => void;
}

export interface RemoteOpenOptions extends RemoteOpenFeedback {
  reviewId?: string;
  /** 审查来源带来的任务基线：有基线就必须原样回传，否则后端按 target_changed 拒绝。 */
  baseline?: string | null;
  allowInstall?: boolean;
  installConfirmation?: string | null;
  provision?: RemoteProvision;
  replacePendingProvision?: string;
  checkPendingProvision?: string;
  onCloneTask?: (taskId: string) => void;
  projectHostId?: string;
  keepBackground?: () => boolean;
}

export type RemoteOpenOutcome =
  | {
      kind: "opened";
      repository: OpenedRepository;
      key: string;
      host: string;
      path: string;
      pending: RemotePendingWrite | null;
      reviewId: string | null;
      credentialNote?: string | null;
      preferencesWarning?: string | null;
    }
  | {
      kind: "background";
      key: string;
      host: string;
      path: string;
      projectHostId?: string;
      credentialNote?: string | null;
      preferencesWarning?: string | null;
    }
  | { kind: "provision_pending"; operationId: string; message: string }
  | { kind: "install_required"; version: string; size: number; confirmationId: string | null };

/** 远端仓库的当前状态：只给展示层用，不含任何秘密。 */
export interface RemoteRepositoryState {
  key: string;
  host: string;
  path: string;
  /** 有待核对的写入：写入保持禁用，直到重新打开并核对。 */
  pending: boolean;
  reviewId: string | null;
  connected: boolean;
  /** 断线原因码（已连接时为 null）。 */
  disconnectCode: string | null;
  /** 正在原地重连并核对待确认写入。 */
  reconnecting: boolean;
  connectionId: string;
  pushContinuation: RemotePushContinuation | null;
  recoveryNotice: string | null;
  /** 远端组件在握手时声明的能力列表。 */
  capabilities: string[];
  /** 远端组件在握手时声明的细粒度特性列表。 */
  features: string[];
}

async function openRemote(
  location: Extract<RepositoryLocation, { kind: "ssh" }>,
  options: RemoteOpenOptions = {},
): Promise<RemoteOpenOutcome> {
  const cancelled = () => remoteError("cancelled", "已取消这次远端连接。");
  if (options.signal?.aborted) throw cancelled();
  const epoch = options.checkPendingProvision ? remoteOpenEpoch : ++remoteOpenEpoch;
  const requestId = newOperationId();
  if (options.provision?.kind === "clone") options.onCloneTask?.(`remote:${requestId}`);
  const abort = () => { void remoteWorktreePort.cancelOpen(requestId).catch(() => undefined); };
  options.signal?.addEventListener("abort", abort, { once: true });
  let opened: RemoteOpenResult;
  try {
    opened = await remoteWorktreePort.open(
      {
        requestId,
        targetId: location.hostId,
        targetRevision: location.hostRevision,
        path: location.path,
        allowInstall: options.allowInstall ?? false,
        ...(options.installConfirmation ? { installConfirmation: options.installConfirmation } : {}),
        ...(options.reviewId ? { reviewId: options.reviewId } : {}),
        // 基线一起带着走：后端按 baseline 相等判定这次打开是不是那条审查。
        ...(options.baseline ? { baseline: options.baseline } : {}),
        ...(options.provision ? { provision: options.provision } : {}),
        ...(options.checkPendingProvision ? { checkPendingProvision: options.checkPendingProvision } : {}),
        ...(options.replacePendingProvision ? { replacePendingProvision: options.replacePendingProvision } : {}),
        ...(options.projectHostId ? { projectHostId: options.projectHostId } : {}),
      } as RemoteOpenRequest,
      (value) => {
        if (epoch === remoteOpenEpoch && !options.signal?.aborted) options.onProgress?.(value);
      },
    );
  } catch (error) {
    const failure = normalizeError(error);
    if (options.signal?.aborted && (options.provision?.kind !== "clone" || failure.code === "remote_cancelled")) {
      throw cancelled();
    }
    throw failure;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
  // 取消连接与远端开始写入可能同时发生，保留已有克隆的真实回执。
  if (options.signal?.aborted && (options.provision?.kind !== "clone" || opened.kind === "install_required")) {
    if (opened.kind === "open") await remoteWorktreePort.close(opened.sessionId).catch(() => undefined);
    throw cancelled();
  }
  if (opened.kind === "provision_pending") {
    if (epoch !== remoteOpenEpoch && !options.keepBackground?.()) throw remoteError("cancelled", "已取消这次远端连接。");
    return opened;
  }
  if (opened.kind === "install_required") {
    if (epoch !== remoteOpenEpoch) throw remoteError("cancelled", "已取消这次远端连接。");
    return {
      kind: "install_required",
      version: opened.version,
      size: opened.size,
      confirmationId: opened.confirmationId ?? null,
    };
  }
  const root = opened.snapshot.root;
  const host = opened.hostName || opened.snapshot.host || location.hostId;
  const key = remoteRepositoryKey(location.hostId, root);
  if (options.provision?.kind === "clone" && (options.signal?.aborted || options.keepBackground?.())) {
    await remoteWorktreePort.close(opened.sessionId).catch(() => undefined);
    return {
      kind: "background",
      key,
      host,
      path: root,
      projectHostId: opened.projectHostId,
      credentialNote: opened.snapshot.credentialNote,
      preferencesWarning: opened.preferencesWarning,
    };
  }
  const keepCurrent = () => {
    if (epoch === remoteOpenEpoch) return;
    void remoteWorktreePort.close(opened.sessionId).catch(() => undefined);
    throw remoteError("cancelled", "已取消这次远端连接。");
  };
  if (options.signal?.aborted) {
    await remoteWorktreePort.close(opened.sessionId).catch(() => undefined);
    throw cancelled();
  }
  keepCurrent();
  // 接受审查及替换旧会话后无法回到旧会话。从这里起，外壳等待本次交接结束。
  options.onAdopting?.();
  const session: RemoteRepositorySession = {
    key,
    hostId: location.hostId,
    hostRevision: location.hostRevision,
    host,
    repo: opened.snapshot.repo,
    root,
    sessionId: opened.sessionId,
    token: opened.snapshot.generation,
    generation: (remoteGeneration += 1),
    latest: opened.snapshot,
    reviewId: options.reviewId ?? null,
    baseline: options.baseline ?? null,
    statusRequest: 0,
    pending: opened.pendingWrite ?? null,
    pushContinuations: opened.pushContinuations ?? [],
    recoveryNotice: null,
    draft: opened.preferences?.draft ?? "",
    reviewProgress: opened.preferences?.reviewProgress,
    projectHostId: opened.projectHostId,
    personalWrites: Promise.resolve(),
    outcome: opened.reviewOutcome ?? "reviewed",
    unrecordedHeadOp: null,
    returnedOutcome: null,
    disconnected: false,
    disconnectCode: null,
    reconnecting: false,
    reconnectOutcome: null,
    connection: 0,
    capabilities: opened.capabilities ?? [],
    features: opened.features ?? [],
    diffs: newRemoteDiffCache(),
    terminals: new Set(),
  };
  if (session.reviewId) {
    try {
      await remoteReviewPort.accept(session.reviewId, session.sessionId);
    } catch (error) {
      const bound = [...remoteSessions.values()].some((previous) => previous.reviewId === session.reviewId);
      await closeRemoteSession(session, "open_failed", bound || epoch !== remoteOpenEpoch);
      throw normalizeError(error);
    }
  }
  keepCurrent();
  for (const previous of [...remoteSessions.values()]) {
    await closeRemoteSession(previous, "cancelled", previous.reviewId === options.reviewId);
    keepCurrent();
  }
  remoteSessions.set(key, session);
  noteRemoteState();
  if (opened.events) void readRemoteEvents(session);
  if (session.pending) {
    // 打开时后端已经带回持久记录：只核对回执，不重发写入。
    await recoverRemoteWrite(session).catch(() => undefined);
  }
  keepCurrent();
  return {
    kind: "opened",
    repository: openedRemote(session),
    key,
    host,
    path: root,
    pending: session.pending,
    reviewId: session.reviewId,
    credentialNote: opened.snapshot.credentialNote,
    preferencesWarning: opened.preferencesWarning,
  };
}

/** 打开远端仓库：主机、路径与可选审查来源都在这里绑定，安装需要显式确认。 */
export async function openRemoteRepository(
  location: Extract<RepositoryLocation, { kind: "ssh" }>,
  options: RemoteOpenOptions = {},
): Promise<RemoteOpenOutcome> {
  return openRemote(location, options);
}

export interface RemoteReconnectFeedback {
  onProgress?: (value: RemoteConnectionProgress) => void;
}

/**
 * 重连后核对待确认写入的实际结果（只查回执、不重发）：
 * - completed：已完成；not_executed：远端核实没有执行（附原因）；
 * - partial：只完成了一部分；unknown：仍无法确认，写入保持禁用。
 */
export interface RemoteReconnectWriteOutcome {
  op: RemotePendingWrite["op"];
  state: "completed" | "not_executed" | "partial" | "unknown";
  /** 可以直接展示给用户的一句话。 */
  message: string;
  /** not_executed / partial / unknown 时远端给出的原因。 */
  reason: string | null;
}

export interface RemoteReconnectResult {
  /** 重连前没有待确认写入时为 null。 */
  write: RemoteReconnectWriteOutcome | null;
}

const REMOTE_WRITE_OP_LABELS: Partial<Record<string, string>> = {
  commit: "提交",
  commitAndPush: "提交并推送",
  stage: "暂存",
  unstage: "取消暂存",
  push: "推送",
  pull: "拉取",
  fetch: "获取",
  checkout: "切换分支",
  merge: "合并",
  amend: "修订提交",
  resetBranch: "重置分支",
  stashBranch: "从临时保存新建分支",
  deleteRemoteTag: "删除远程标签",
  worktreePrune: "清理失效工作区",
  lockWorktree: "锁定工作区",
  unlockWorktree: "解锁工作区",
  applyPatch: "应用补丁",
  gitConfigSet: "保存 Git 配置",
  gitConfigUnset: "清除 Git 配置",
  branchSwitchWithStash: "临时保存并切换分支",
  restoreCommitFile: "恢复历史文件到工作区",
  stashRestoreFile: "恢复临时保存中的文件到工作区",
  bisectStart: "开始二分排查",
  bisectMark: "标记二分排查结果",
  bisectReset: "结束并重置二分排查",
  cleanUntracked: "清理未跟踪文件",
  tagMove: "移动标签",
  tagPushForce: "强制推送标签",
  tagFetch: "拉取远程标签",
  ignoreFileWrite: "保存忽略规则",
  untrackPaths: "取消跟踪文件",
  discardBackupRestore: "恢复放弃的改动",
};

function reconnectWriteOutcome(
  op: RemotePendingWrite["op"],
  state: RemoteReconnectWriteOutcome["state"],
  reason: string | null,
): RemoteReconnectWriteOutcome {
  const label = REMOTE_WRITE_OP_LABELS[op];
  const subject = label ? `上一次远端操作（${label}）` : "上一次远端操作";
  const detail = reason ? `：${reason}${/[。！？.!?]$/.test(reason) ? "" : "。"}` : "。";
  const message =
    state === "completed" ? `${subject}已完成。`
    : state === "not_executed" ? `${subject}没有执行${detail}`
    : state === "partial" ? `${subject}只完成了一部分${detail}`
    : `${subject}的结果仍无法确认，写入保持禁用${detail}`;
  return { op, state, message, reason };
}

/**
 * 断线后原地重连当前远端仓库（会话 ID 与仓库键不变）。
 *
 * 顺序固定：后端重建传输并核对身份 → 先按持久记录核对待确认写入（只查回执、不重发），
 * 核对完成前会话保持断线只读、写入禁用 → 再恢复连接并刷新状态。旧终端随旧传输结束，
 * 连接身份换新值，界面可以新建终端。不可重试的错误码原样抛出，由调用方决定是否再试。
 */
export async function reconnectRemoteRepository(
  key: string,
  feedback: RemoteReconnectFeedback = {},
): Promise<RemoteReconnectResult> {
  const session = remoteSessions.get(key);
  if (!session) throw remoteError("remote_session_closed", "这个远端仓库已关闭，请重新打开。");
  if (!session.disconnected) return { write: null };
  if (session.reconnecting) throw remoteError("remote_busy", "正在重连这个远端仓库。");
  const live = () => remoteSessions.get(key) === session;
  const gone = () => remoteError("cancelled", "远端仓库已切换，这次重连已丢弃。");
  session.reconnecting = true;
  noteRemoteState();
  try {
    let opened: RemoteOpenResult;
    try {
      opened = await remoteWorktreePort.reconnect(session.sessionId, (value) => {
        if (live()) feedback.onProgress?.(value);
      });
    } catch (error) {
      const failure = normalizeError(error);
      if (live()) session.disconnectCode = failure.code;
      throw failure;
    }
    if (!live()) throw gone();
    if (opened.kind !== "open" || opened.sessionId !== session.sessionId) {
      throw remoteError("remote_protocol", "远端重连返回了另一条会话。");
    }
    if (opened.snapshot.root !== session.root) {
      session.disconnectCode = "target_changed";
      throw remoteError("target_changed", "远端工作树路径已变化，请重新打开这个远端仓库。");
    }
    // 新传输：仓库句柄以新会话为准，旧终端全部作废，缓存的差异与代次一并失效。
    session.connection += 1;
    session.repo = opened.snapshot.repo;
    session.terminals.clear();
    session.diffs = newRemoteDiffCache();
    session.pending = opened.pendingWrite ?? null;
    if (opened.pushContinuations) session.pushContinuations = opened.pushContinuations;
    session.token = opened.snapshot.generation;
    session.generation = remoteGeneration += 1;
    session.latest = opened.snapshot;
    if (opened.capabilities) session.capabilities = opened.capabilities;
    if (opened.features) session.features = opened.features;
    noteRemoteState();
    // 上一次重连已经落定、却因刷新断线没能交出去的结果，这次继续交。
    let write: RemoteReconnectWriteOutcome | null = session.reconnectOutcome;
    const pending = session.pending;
    if (pending?.operationId) {
      // 只按原操作 ID 查回执，结果如实返回给外壳展示；仍未知时保留待确认，写入继续禁用。
      let receipt = null as RemoteWriteResult["state"] | null;
      try {
        await recoverRemoteWrite(session, (state) => { receipt = state; });
        write = reconnectWriteOutcome(pending.op, "completed", null);
      } catch (error) {
        if (!live()) throw gone();
        const failure = normalizeError(error);
        // 回执已落定（pending 已清）：按回执状态归类，而不是按错误文本。
        const settled = session.pending ? null : receipt;
        if (settled === "partial") {
          write = reconnectWriteOutcome(pending.op, "partial", failure.message || null);
        } else if (settled === "failed") {
          write = reconnectWriteOutcome(pending.op, "not_executed", failure.message || null);
        } else if (failure.code === "write_pending") {
          write = reconnectWriteOutcome(session.pending?.op ?? pending.op, "unknown", failure.message || null);
        } else {
          // 回执没有查到（回执本身没有落定）：传输问题算这次重连失败，其余保留待确认。
          if (DISCONNECT_CODES.has(failure.code)) {
            session.disconnectCode = failure.code;
            throw failure;
          }
          write = reconnectWriteOutcome(pending.op, "unknown", failure.message || null);
        }
      }
      // 已落定的结果先记在会话上：后面刷新再断线、下一次重连成功时仍要交给用户。
      if (write.state !== "unknown") session.reconnectOutcome = write;
    }
    if (!live()) throw gone();
    session.disconnected = false;
    session.disconnectCode = null;
    session.reconnecting = false;
    noteRemoteState();
    if (opened.events) void readRemoteEvents(session);
    try {
      await remoteStatusOf(session);
    } catch (error) {
      // 刷新时又断开：这次重连算失败，由调用方按重试计数继续，而不是当成已连接。
      if (live() && session.disconnected) throw normalizeError(error);
    }
    if (!live()) throw gone();
    session.reconnectOutcome = null;
    publishRemoteEvent("repo-changed", { path: key, generation: session.generation, degraded: false });
    return { write };
  } finally {
    if (session.reconnecting) {
      session.reconnecting = false;
      noteRemoteState();
    }
  }
}

/** 取消在途的重连：会话保持断线只读，可以稍后再试。 */
export async function cancelRemoteReconnect(key: string): Promise<void> {
  const session = remoteSessions.get(key);
  if (!session?.reconnecting) return;
  await remoteWorktreePort.cancelReconnect(session.sessionId).catch(() => undefined);
}

/** 远端主机列表（只读）：主机簿里的显示名与默认目录，不含秘密。 */
/*
 * 打开远端仓库前的目录浏览（R10）：建立只有传输、没有仓库的会话，只读列目录。
 * 首次需要安装组件时返回 install_required，确认沿用打开仓库的同一套 confirmationId。
 * 关闭选择器（或浏览面板）时调用 closeRemoteBrowse 结束会话。
 */
export async function openRemoteBrowse(
  target: { hostId: string; hostRevision: string },
  options: { allowInstall?: boolean; installConfirmation?: string | null; signal?: AbortSignal } = {},
): Promise<RemoteBrowseOpenOutcome> {
  const cancelled = () => remoteError("cancelled", "已取消远端目录浏览。");
  if (options.signal?.aborted) throw cancelled();
  const requestId = newOperationId();
  const abort = () => { void invoke<void>("remote_worktree_cancel_open", { requestId }).catch(() => undefined); };
  options.signal?.addEventListener("abort", abort, { once: true });
  let outcome: RemoteBrowseOpenOutcome;
  try {
    outcome = await invoke<RemoteBrowseOpenOutcome>("remote_ssh_browse_open", {
      request: {
        requestId,
        targetId: target.hostId,
        targetRevision: target.hostRevision,
        // 安装始终显式：只有用户确认后的那一次才是 true。
        allowInstall: options.allowInstall === true,
        ...(options.installConfirmation ? { installConfirmation: options.installConfirmation } : {}),
      },
    });
  } catch (error) {
    if (options.signal?.aborted) throw cancelled();
    throw normalizeError(error);
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
  if (options.signal?.aborted) {
    if (outcome.kind === "browse") await closeRemoteBrowse(outcome.browseId);
    throw cancelled();
  }
  return outcome;
}

/** 列出一个远端目录；path 为空时列远端用户的主目录。 */
export async function listRemoteDirectory(
  browseId: string,
  path: string | null,
  showHidden = false,
): Promise<RemoteDirectoryListing> {
  try {
    return await invoke<RemoteDirectoryListing>("remote_ssh_browse_list", {
      browseId,
      ...(path ? { path } : {}),
      showHidden,
    });
  } catch (error) {
    throw normalizeError(error);
  }
}

/** 结束浏览会话；会话已关闭或连接已断开时静默成功。 */
export async function closeRemoteBrowse(browseId: string): Promise<void> {
  await invoke<void>("remote_ssh_browse_close", { browseId }).catch(() => undefined);
}

export async function remoteTargets(): Promise<RemoteTarget[]> {
  try {
    return await remoteWorktreePort.targets();
  } catch (error) {
    throw normalizeError(error);
  }
}

export function remoteRepositoryState(key: string): RemoteRepositoryState | null {
  const session = remoteSessions.get(key);
  if (!session) return null;
  return {
    key: session.key,
    host: session.host,
    path: session.root,
    // 在途的后台获取也占着 pending，但它结束前手动写入会等它，不是「待核对」。
    pending: session.pending !== null && !(backgroundFetchInFlight(session.key) && session.pending.op === "fetch"),
    reviewId: session.reviewId,
    connected: !session.disconnected,
    disconnectCode: session.disconnected ? session.disconnectCode : null,
    reconnecting: session.reconnecting,
    connectionId: remoteConnectionKey(session),
    pushContinuation: currentPushContinuation(session),
    recoveryNotice: session.recoveryNotice,
    capabilities: [...session.capabilities],
    features: [...session.features],
  };
}

/** 远端仓库是否声明了某项 op 能力（非远端仓库恒为 true）。 */
export function remoteHasCapability(key: string, capability: string): boolean {
  if (!isRemoteRepositoryKey(key)) return true;
  const session = remoteSessions.get(key);
  return session ? session.capabilities.includes(capability) : false;
}

/** 远端仓库是否声明了某项细粒度 feature（非远端仓库恒为 true）。 */
export function remoteHasFeature(key: string, feature: RemoteAgentFeature | (string & {})): boolean {
  if (!isRemoteRepositoryKey(key)) return true;
  const session = remoteSessions.get(key);
  return session ? session.features.includes(feature) : false;
}

function recentWithRemote(recent: RecentRepo[], remotes: RemoteRecentRepo[] = []): RecentRepo[] {
  return [
    ...recent,
    ...remotes.map((repo) => ({
      name: repo.name,
      path: remoteRepositoryKey(repo.targetId, repo.path),
      ...(repo.projectHostId ? { projectHostId: repo.projectHostId } : {}),
      host: repo.host,
      remotePath: repo.path,
      openedAtMs: repo.openedAtMs,
    })),
  ].sort((a, b) => b.openedAtMs - a.openedAtMs);
}

async function saveRemotePreference(
  session: RemoteRepositorySession,
  op: "desktopSaveRemoteDraft" | "desktopSaveReviewProgress",
  fields: BridgePayload,
): Promise<void> {
  const write = session.personalWrites.catch(() => undefined).then(() => remoteWorktreePort.call({
    sessionId: session.sessionId, op, fields,
  }));
  session.personalWrites = write;
  await write;
}

async function saveRemoteReviewProgress(path: string, progress: StoredReviewProgress): Promise<void> {
  const session = remoteSession(path);
  await saveRemotePreference(session, "desktopSaveReviewProgress", { progress });
  session.reviewProgress = progress;
}

function currentPushContinuation(session: RemoteRepositorySession): RemotePushContinuation | null {
  return session.pushContinuations.find((intent) =>
    intent.commitOperationId && intent.head === session.latest.head && intent.branch === session.latest.branch,
  ) ?? null;
}

async function retryRemotePush(path: string, generation: number): Promise<{ snapshot: StatusSnapshot; warning: string | null }> {
  const session = remoteBridgeSession(path, generation);
  const commitOperationId = currentPushContinuation(session)?.commitOperationId;
  if (!commitOperationId) {
    throw remoteError("push_intent_changed", "当前分支和提交没有可核对的待推送记录。", generation);
  }
  try {
    const snapshot = await remoteBridgeWrite(session, generation, "resumePush", { commitOperationId });
    return { snapshot: remoteStatus(snapshot, session.generation), warning: null };
  } catch (error) {
    const failure = normalizeError(error);
    if (failure.code !== "push_tracking_unfinished" || failure.message !== session.recoveryNotice) throw error;
    return { snapshot: remoteStatus(session.latest, session.generation), warning: failure.message };
  }
}

/**
 * 一次「返回 Cliora」的结果：sent 是这次真的送出了新阶段，message 是给用户的一句话；
 * duplicate 只表示这次会话自己已经送过同一阶段，本次没有发送任何内容。
 */
export type RemoteReturnOutcome =
  | {
      state: "sent";
      outcome: RemoteReviewOutcome;
      message: string;
      /** 实际阶段没能如实送回（新提交或合入未登记）：完成栏不含这条说明，message 必须另行提示。 */
      caveat?: true;
    }
  | { state: "duplicate"; message: string };

/**
 * 返回前给用户的一句话：声明的是哪个阶段，以及为什么没能声明更高的阶段。
 *
 * 合入与修订经桥接执行，原生审查账本里没有对应的合入提交，所以这两类只能在 reviewed
 * 上停留；这里把真实原因说出来，不把「送不上去」写成「已经合入」。
 */
function remoteReturnMessage(session: RemoteRepositorySession): string {
  if (session.outcome === "merged") {
    return "已向原 Cliora 会话返回远端审查结果（merged）。";
  }
  const merged = session.unrecordedHeadOp === "mergeComplete";
  if (session.outcome === "reviewed") {
    if (merged) {
      return "已返回 cliora：远端合入未记录提交，无法作为 merged 送回 Cliora，本次按 reviewed 声明。";
    }
    if (session.unrecordedHeadOp) {
      return "已返回 cliora：远端这次的新提交没有登记进审查记录，无法作为 committed 送回 Cliora，本次按 reviewed 声明。";
    }
    return "已向原 Cliora 会话返回远端审查结果（reviewed）。";
  }
  return merged
    ? "已向原 Cliora 会话返回远端审查结果（committed）；远端这次合入仍未记录提交，没有作为 merged 声明。"
    : "已向原 Cliora 会话返回远端审查结果（committed）。";
}

/** 向原 Cliora 会话返回审查结果：只发送真实 Git 结果，不推进任何本地仓库状态。 */
export async function remoteReturnReview(key: string): Promise<RemoteReturnOutcome> {
  const session = remoteSession(key);
  if (!session.reviewId) throw remoteError("remote_review", "这次打开不是 Cliora 远端审查，没有可返回的来源。");
  if (session.pending) {
    throw remoteError("write_pending", "请先核对远端操作结果，再返回 Cliora。", session.generation);
  }
  const declared = session.outcome;
  let confirmed: RemoteReviewOutcome | void;
  try {
    // 阶段由这次会话里真正被审查账本登记的提交决定。什么都没有就是 reviewed，而这个
    // 阶段沿旧调用方的语义省略 outcome：端口与后端都把它当缺省值处理，协议保持向后兼容。
    if (declared === "reviewed") {
      confirmed = await remoteReviewPort.returnReview(session.reviewId, session.sessionId);
    } else {
      confirmed = await remoteReviewPort.returnReview(session.reviewId, session.sessionId, declared);
    }
  } catch (error) {
    const failure = normalizeError(error);
    // conflict 有两种来源：同一阶段已经送回，或这次声明的证据不足（阶段被别处推进、
    // 审查账本里没有记录提交）。只有前一种能说成「已经送回」——判据是这次会话自己
    // 成功送过不早于它的阶段；其余一律把后端原因原样抛给用户。
    const sent = session.returnedOutcome;
    if (
      failure.code === "conflict" &&
      sent !== null &&
      REVIEW_OUTCOME_ORDER.indexOf(sent) >= REVIEW_OUTCOME_ORDER.indexOf(declared)
    ) {
      return { state: "duplicate", message: "这一阶段已经送回 Cliora，本次没有重复发送。" };
    }
    throw failure;
  }
  checkRemoteResponse(session);
  const outcome = confirmed ?? declared;
  session.returnedOutcome = outcome;
  const caveat = outcome !== "merged" && session.unrecordedHeadOp !== null;
  return { state: "sent", outcome, message: remoteReturnMessage({ ...session, outcome }), ...(caveat && { caveat }) };
}


const apiBase = {
  cloneTaskProgress: (taskId: string) =>
    invoke<import("./clone-task.svelte").CloneProgress | null>("clone_task_progress", { taskId }),
  cancelCloneTask: (taskId: string) => invoke<boolean>("cancel_clone_task", { taskId }),
  workspaceList: () => invoke<Projects>("workspace_list"),
  workspaceCreate: (name: string) => invoke<Projects>("workspace_create", { name }),
  workspacePreview: (path: string) => invoke<WorkspacePreview>("workspace_preview", { path }),
  workspaceAttach: (preview: WorkspacePreview, adopt: boolean) => invoke<Projects>("workspace_attach", { preview, adopt }),
  workspaceUpdate: (manifest: WorkspaceManifest, expectedRevision: number) => invoke<Projects>("workspace_update", { manifest, expectedRevision }),
  workspaceRefresh: (id: string) => invoke<Projects>("workspace_refresh", { id }),
  workspacePublish: (id: string, expectedRevision: number, path: string) => invoke<Projects>("workspace_publish", { id, expectedRevision, path }),
  workspaceFavorite: (id: string, repositoryId: string, enabled: boolean) => invoke<Projects>("workspace_favorite", { id, repositoryId, enabled }),
  workspaceCandidates: (paths: string[], requestId: number) => invoke<WorkspaceCandidate[]>("workspace_candidates", { paths, requestId }),
  workspaceDiscover: (root: string, requestId: number) => invoke<WorkspaceDiscovery>("workspace_discover", { root, requestId }),
  workspaceCancelDiscovery: () => invoke<void>("workspace_cancel_discovery"),
  workspaceDelete: (id: string) => invoke<Projects>("workspace_delete", { id }),
  workspacePreviewLink: (url: string) => invoke<WorkspacePreview>("workspace_preview_link", { url }),
  workspaceOpenInCliora: (path: string, repositoryId: string) => invoke<void>("workspace_open_in_cliora", { path, repositoryId }),
  detectGit: () => invoke<GitInfo>("detect_git"),
  setGitExecutable: (path: string) => invoke<GitInfo>("set_git_executable", { path }),
  clearGitExecutable: () => invoke<GitInfo>("clear_git_executable"),
  getSettings: () => invoke<SettingsDto>("get_settings"),
  addRepository: (path: string, requestId: number) =>
    invoke<OpenedRepository>("add_repository", { path, requestId }),
  createRepository: (path: string, requestId: number) =>
    invoke<OpenedRepository>("create_repository", { path, requestId }),
  openRepository: (path: string, requestId: number, _feedback?: RemoteOpenFeedback) =>
    invoke<OpenedRepository>("open_repository", { path, requestId }),
  closeRepository: () => invoke<void>("close_repository"),
  forgetRecent: (path: string) => invoke<RecentRepo[]>("forget_recent", { path }),
  /** 直接读各仓库 HEAD 文件得到当前检出的分支，不启动 Git。 */
  repoHeads: (paths: string[]) => invoke<RepoHead[]>("repo_heads", { paths }),
  /**
   * worktree 总览：从最近仓库解析主仓库、枚举附属工作区，再逐项读取真实状态。
   * 只读、不 fetch；单项失败只影响该项，结果自带 checkedAtMs。
   */
  worktreeOverview: (paths: string[], requestId: number) =>
    invoke<WorktreeOverview>("worktree_overview", { paths, requestId }),
  /**
   * 后台标签轻量状态轮询：仅探测传入路径本身的真实状态，跳过 `git worktree list --porcelain` 枚举。
   * 只读、不 fetch；单项失败只影响该项，结果与 WorktreeOverview 同构。
   */
  tabStatusPoll: (paths: string[], requestId?: number) =>
    invoke<WorktreeOverview>(
      "tab_status_poll",
      requestId !== undefined ? { paths, requestId } : { paths },
    ),
  /** 删除附属工作区（git worktree remove），成功后返回移出该项的最近列表；分支保留。目录缺失时可传 mainPath 按主仓库单独清理。 */
  removeWorktree: (path: string, force: boolean, requestId: number, mainPath?: string | null) =>
    invoke<RecentRepo[]>(
      "remove_worktree",
      mainPath ? { path, force, requestId, mainPath } : { path, force, requestId },
    ),
  /** 删除工作区前的只读预览：它检出的本地分支、同名远程分支，以及各自是否已合入主干。 */
  worktreeBranchPlan: (path: string) =>
    invoke<WorktreeBranchPlan>("worktree_branch_plan", { path }),
  /**
   * 删除工作区，并按选择删除它的远程分支与本地分支（本地只用 git branch -d，未合入时保留）。
   * 工作区删掉后分支处理的失败不回滚，各自在结果里说明。
   */
  removeWorktreeWithBranches: (path: string, force: boolean, deleteBranch: boolean, deleteRemote: boolean, requestId: number) =>
    invoke<WorktreeRemoval>("remove_worktree_with_branches", { path, force, deleteBranch, deleteRemote, requestId }),
  refreshStatus: (path: string, generation: number, requestId: number) =>
    invoke<StatusSnapshot>("refresh_status", { path, generation, requestId }),
  loadDiff: (
    path: string,
    relative: string,
    staged: boolean,
    generation: number,
    requestId: number,
    original: string | null = null,
    offset = 0,
    limit = 0,
    /** 上下文行数；不传时后端用 3 行。「查看完整文件」传 FULL_FILE_CONTEXT。 */
    context?: number,
    /** 「按文本查看」：Git 判成二进制的文件也按文本读出，只读、不能按块暂存。 */
    asText?: boolean,
    /** R2：受控 Diff 算法（缺省或 myers 使用 Git 默认算法）。 */
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<DiffResponse>("load_diff", {
      path,
      relative,
      original,
      staged,
      generation,
      requestId,
      offset,
      limit,
      ...(context === undefined ? {} : { context }),
      ...(asText ? { asText } : {}),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  diffContextLines: (
    path: string,
    relative: string,
    staged: boolean,
    startLine: number,
    count: number,
    generation: number,
    requestId: number,
    original: string | null = null,
  ) =>
    invoke<DiffContextSlice>("diff_context_lines", {
      path,
      relative,
      original,
      staged,
      startLine,
      count,
      generation,
      requestId,
    }),
  stageFiles: (path: string, paths: string[], generation: number, requestId: number) =>
    invoke<StatusSnapshot>("stage_files", { path, paths, generation, requestId }),
  unstageFiles: (path: string, paths: string[], generation: number, requestId: number) =>
    invoke<StatusSnapshot>("unstage_files", { path, paths, generation, requestId }),
  stageHunks: (
    path: string,
    relative: string,
    staged: boolean,
    hunks: number[],
    snapshot: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    context?: number,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<StatusSnapshot>("stage_hunks", {
      path,
      relative,
      original,
      staged,
      hunks,
      snapshot,
      generation,
      requestId,
      ...(context === undefined ? {} : { context }),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  /** 逐行暂存 / 取消暂存：参数保持 camelCase，与 Rust 侧 stage_lines 一致。 */
  stageLines: (
    path: string,
    relative: string,
    staged: boolean,
    lines: DiffLineSelection[],
    snapshot: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    context?: number,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<StatusSnapshot>("stage_lines", {
      path,
      relative,
      original,
      staged,
      lines,
      snapshot,
      generation,
      requestId,
      ...(context === undefined ? {} : { context }),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  discardHunks: (
    path: string,
    relative: string,
    staged: boolean,
    hunks: number[],
    snapshot: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    context?: number,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<StatusSnapshot>("discard_hunks", {
      path,
      relative,
      original,
      staged,
      hunks,
      snapshot,
      generation,
      requestId,
      ...(context === undefined ? {} : { context }),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  discardLines: (
    path: string,
    relative: string,
    staged: boolean,
    lines: DiffLineSelection[],
    snapshot: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    context?: number,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<StatusSnapshot>("discard_lines", {
      path,
      relative,
      original,
      staged,
      lines,
      snapshot,
      generation,
      requestId,
      ...(context === undefined ? {} : { context }),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  /**
   * 提交成功后记录 cliora 审查结果：只有当前来源就是这条路径的工作树时才记录，
   * 独立仓库与失败、取消都不写结果。记录只是待复核声明，cliora 会重新读取 HEAD。
   */
  commitChanges: async (
    path: string,
    message: string,
    generation: number,
    requestId: number,
    options?: CommitOptions,
  ) => {
    const reviewId = captureClioraReview(path);
    const result = await invoke<CommitResult>("commit_changes", {
      path,
      message,
      generation,
      requestId,
      ...(reviewId ? { reviewId } : {}),
      ...(!isDefaultCommitOptions(options) ? { options } : {}),
    });
    recordClioraCommit(path, result.oid, reviewId);
    return result;
  },
  /**
   * 克隆。HTTP(S) 地址认证失败后可带上用户名和密码（或访问令牌）重试：
   * 后端只把它作为这一次 Git 进程的认证头，remember 为真时成功后交给系统凭据助手保存。
   */
  cloneRepository: (
    url: string,
    parent: string,
    name: string,
    requestId: number,
    credential: HttpCredential | null = null,
    recurseSubmodules = false,
  ) =>
    // 只在需要时附上 recurseSubmodules：普通克隆的请求形状与以前一致。
    invoke<CloneResult>("clone_repository", recurseSubmodules
      ? { url, parent, name, credential, requestId, recurseSubmodules: true }
      : { url, parent, name, credential, requestId }),
  /** 只读：顶层子模块与状态（未初始化、已检出、指针不同、冲突）。 */
  submoduleList: (path: string, generation: number, requestId: number) =>
    invoke<SubmoduleList>("submodule_list", { path, generation, requestId }),
  /**
   * 初始化并更新所选子模块（检出超级仓库记录的提交）：可用 cancelRemote 取消；
   * HTTP(S) 认证失败后可带一次性凭据重试。子模块内有未提交修改时后端拒绝，不覆盖。
   */
  submoduleUpdate: (path: string, paths: string[], generation: number, requestId: number, credential: HttpCredential | null = null) =>
    invoke<StatusSnapshot>("submodule_update", withCredential({ path, paths, generation, requestId }, credential)),
  remoteState: (path: string, generation: number, requestId: number) =>
    invoke<RemoteState>("remote_state", { path, generation, requestId }),
  addRemote: (path: string, name: string, url: string, generation: number, requestId: number) =>
    invoke<RemoteState>("add_remote", { path, name, url, generation, requestId }),
  setRemoteUrl: (path: string, name: string, url: string, generation: number, requestId: number) =>
    invoke<RemoteState>("set_remote_url", { path, name, url, generation, requestId }),
  /** 重命名远程：以它为上游的分支随之改到新名字。 */
  renameRemote: (path: string, oldName: string, newName: string, generation: number, requestId: number) =>
    invoke<RemoteState>("rename_remote", { path, oldName, newName, generation, requestId }),
  /** 删除远程前的只读预览：列出将失去上游的本地分支。 */
  removeRemotePreview: (path: string, name: string, generation: number, requestId: number) =>
    invoke<RemoteRemovePreview>("remove_remote_preview", { path, name, generation, requestId }),
  /** 删除远程；expectedBranches 原样带回预览清单，后端核对不一致时不删。 */
  removeRemote: (path: string, name: string, expectedBranches: string[], generation: number, requestId: number) =>
    invoke<RemoteState>("remove_remote", { path, name, expectedBranches, generation, requestId }),
  /** 设置推送地址；url 为 null 时清除，推送回到获取地址。 */
  setRemotePushUrl: (path: string, name: string, url: string | null, generation: number, requestId: number) =>
    invoke<RemoteState>("set_remote_push_url", { path, name, url, generation, requestId }),
  /*
   * 同步类命令的 credential：HTTP(S) 认证失败后就地登录的一次性凭据（带 authTarget）。
   * 只作为这一次 Git 进程的认证头，不进参数、配置或应用数据；没有时不传这个字段。
   */
  /**
   * background：后台自动获取。永不携带凭据（认证失败不进入登录流程）；
   * 同步操作在途时后端以 busy_skipped 跳过本轮。
   */
  fetchRemote: (
    path: string,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
    options: FetchOptions = {},
  ) =>
    options.background
      ? runBackgroundFetch(
        path,
        generation,
        () => invoke<StatusSnapshot & { fetchedGeneration?: number | null }>(
          "fetch_remote",
          { path, generation, requestId, background: true },
        ),
        // 后端只在获取是唯一变化时给 fetchedGeneration；这里再核对一遍，不信任缺字段或对不上的值。
        ({ fetchedGeneration, generation: settled }) =>
          fetchedGeneration === generation + 1 && settled === fetchedGeneration ? fetchedGeneration : null,
        (failure) => (failure.generation === generation + 1 ? failure.generation : null),
      ).then(({ fetchedGeneration: _own, ...snapshot }) => snapshot as StatusSnapshot)
      : invoke<StatusSnapshot>("fetch_remote", withCredential({ path, generation, requestId }, credential)),
  pullFastForward: (path: string, generation: number, requestId: number, credential: HttpCredential | null = null) =>
    invoke<StatusSnapshot>("pull_fast_forward", withCredential({ path, generation, requestId }, credential)),
  pushBranch: (path: string, generation: number, requestId: number, credential: HttpCredential | null = null) =>
    invoke<StatusSnapshot>("push_branch", withCredential({ path, generation, requestId }, credential)),
  /** 推送当前分支到指定远程的同名分支：不强推，不改上游。 */
  pushToRemote: (path: string, remote: string, generation: number, requestId: number, credential: HttpCredential | null = null) =>
    invoke<StatusSnapshot>("push_to_remote", withCredential({ path, remote, generation, requestId }, credential)),
  /** 安全强推预览：只读，列出将被覆盖与将推送的提交，以及确认时使用的期望值。 */
  forcePushPreview: (path: string, generation: number, requestId: number) =>
    invoke<ForcePushPreview>("force_push_preview", { path, generation, requestId }),
  /**
   * 确认后的安全强推：只带 `--force-with-lease=<引用>:<expectedOid>`，远程已变化时由 Git 拒绝覆盖；
   * `expectedHead` 是预览时的本地 HEAD，本地 HEAD 已变化时返回 `stale_preview`，不推送。
   */
  forcePushWithLease: (
    path: string,
    expectedOid: string,
    expectedHead: string,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ) => invoke<StatusSnapshot>("force_push_with_lease", withCredential({ path, expectedOid, expectedHead, generation, requestId }, credential)),
  /** 只读 `pull.rebase`：分叉拉取时标注与仓库配置一致的方式。 */
  pullConfigHint: (path: string, generation: number, requestId: number) =>
    invoke<PullConfigHint>("pull_config_hint", { path, generation, requestId }),
  /** 停止这个仓库正在进行的远程操作（推送、获取、删除远程分支）。 */
  cancelRemote: (path: string) => invoke<void>("cancel_remote", { path }),
  publishBranch: (path: string, remote: string, generation: number, requestId: number, credential: HttpCredential | null = null) =>
    invoke<StatusSnapshot>("publish_branch", withCredential({ path, remote, generation, requestId }, credential)),
  associateUpstream: (path: string, remote: string, generation: number, requestId: number) =>
    invoke<StatusSnapshot>("associate_upstream", { path, remote, generation, requestId }),
  /**
   * 把当前分支的上游改成任意远程跟踪分支（可以不同名）。只改配置，不推送。
   * `create` 为 true 且远程还没有这个分支时，先把当前分支推送成它（不强推）再设为上游。
   */
  setUpstream: (path: string, upstream: string, generation: number, requestId: number, create = false) =>
    invoke<BranchState>("set_upstream", create ? { path, upstream, create, generation, requestId } : { path, upstream, generation, requestId }),
  /**
   * 提交并推送：只在 committed 为真时记录提交阶段的结果。推送失败不抹掉已完成的提交，
   * 也不声称推送成功。
   */
  commitAndPush: async (
    path: string,
    message: string,
    generation: number,
    requestId: number,
    options?: CommitOptions,
  ) => {
    const reviewId = captureClioraReview(path);
    const report = await invoke<CommitPushReport>("commit_and_push", {
      path,
      message,
      generation,
      requestId,
      ...(reviewId ? { reviewId } : {}),
      ...(!isDefaultCommitOptions(options) ? { options } : {}),
    });
    if (report.committed && report.oid) recordClioraCommit(path, report.oid, reviewId);
    return report;
  },
  filePreview: (path: string, source: PreviewSource, generation: number, download = false) =>
    invoke<FilePreview>("file_preview", { path, source, generation, download }),
  /** 只读文档正文：`source.repository` 必须与 `path` 指向同一个仓库，否则后端返回
   * `document_repository`，不会把新仓库里的同名文件按旧来源标注版本。首次读取时后端会把
   * 仓库根写回 `source.repository`，后续分页/资源读取应原样复用返回的来源。 */
  repositoryDocument: (
    path: string, source: DocumentSource, generation: number, requestId: number,
    mode: "document" | "source" = "document", offset = 0, limit?: number, expectedVersion: string | null = null,
  ) => invoke<RepositoryDocument>("repository_document", { path, source, generation, requestId, mode, offset, limit, expectedVersion }),
  /** 只读资源：与 `repositoryDocument` 相同的来源仓库校验，越仓来源返回 `document_repository`。 */
  documentResource: (path: string, source: DocumentSource, generation: number, requestId: number) =>
    invoke<FilePreview>("document_resource", { path, source, generation, requestId }),
  openDocumentUrl: (url: string) => invoke<void>("open_document_url", { url }),
  /** Explicit opt-in only; callers own requestId and cancel only their own image.
   * Remote images are not repository versions: the returned FilePreview.generation is
   * always 0, so accept/drop these results by requestId instead of generation. */
  documentRemoteImage: (url: string, requestId: number, _repository?: string) => invoke<FilePreview>("document_remote_image", { url, requestId }),
  cancelDocumentResources: (requestId: number) => invoke<void>("cancel_document_resources", { requestId }),
  repositoryDirectory: (
    path: string,
    relative: string,
    includeIgnored: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<RepositoryDirectory>("repository_directory", {
      path,
      relative,
      includeIgnored,
      generation,
      requestId,
    }),
  repositoryFileContent: (
    path: string,
    relative: string,
    offset: number,
    limit: number | undefined,
    generation: number,
    requestId: number,
  ) =>
    invoke<RepositoryFileContent>("repository_file_content", {
      path,
      relative,
      offset,
      limit,
      generation,
      requestId,
    }),
  /**
   * 轻量编辑读取：当前工作区普通文件的完整文本快照（内容摘要、BOM、统一行尾）。
   * 不适用时返回只读原因，不改变分页只读合同。
   */
  repositoryEditSnapshot: (path: string, relative: string, generation: number, requestId: number) =>
    invoke<RepositoryEditSnapshot>("repository_edit_snapshot", {
      path,
      relative,
      generation,
      requestId,
    }),
  /**
   * 轻量编辑保存：后端在写锁内复核 expectedDigest 与可编辑能力后原子替换目标文件。
   * 只改这一个工作区文件，不暂存、不提交；摘要不符返回 edit_conflict 且不写入。
   */
  repositoryEditSave: (
    path: string,
    relative: string,
    expectedDigest: string,
    content: string,
    generation: number,
    requestId: number,
  ) =>
    invoke<RepositoryEditSnapshot>("repository_edit_save", {
      path,
      relative,
      expectedDigest,
      content,
      generation,
      requestId,
    }),
  /**
   * 新建普通文件或空目录：目标必须不存在，只接受仓库相对路径。
   * 只写工作区，不暂存、不提交；成功后返回同一新代次的 StatusSnapshot。
   */
  repositoryCreateEntry: (
    path: string,
    relative: string,
    kind: "file" | "directory",
    generation: number,
    requestId: number,
  ) =>
    invoke<StatusSnapshot>("repository_create_entry", { path, relative, kind, generation, requestId }),
  /** 复制单个普通文件或目录到仓库内的新路径：不覆盖已有目标。 */
  repositoryCopyEntry: (path: string, source: string, target: string, generation: number, requestId: number) =>
    invoke<StatusSnapshot>("repository_copy_entry", { path, source, target, generation, requestId }),
  /** 移动或重命名普通文件与目录：目标必须不存在，也不能是自身的后代。 */
  repositoryMoveEntry: (path: string, source: string, target: string, generation: number, requestId: number) =>
    invoke<StatusSnapshot>("repository_move_entry", { path, source, target, generation, requestId }),
  /** 把普通文件或空/非空目录移入系统回收站；失败不降级为永久删除。只有本应用脚本仍用它。 */
  repositoryDeleteEntry: (path: string, relative: string, generation: number, requestId: number) =>
    invoke<StatusSnapshot>("repository_delete_entry", { path, relative, generation, requestId }),
  /**
   * 文件视图唯一的删除命令（单选与多选共用）：一次请求、一次写锁、一次状态刷新。
   * permanent 必须显式传入——为真才是跳过回收站的永久删除，不会隐式降级。
   */
  repositoryDeleteEntries: (path: string, relatives: string[], permanent: boolean, generation: number, requestId: number) =>
    invoke<BatchDeleteResult>("repository_delete_entries", { path, relatives, permanent, generation, requestId }),
  /** 按仓库相对路径查找文件与派生目录；directory 限定目录范围，includeIgnored 只影响本次请求。 */
  repositoryPathSearch: (
    path: string,
    query: string,
    directory: string | null,
    includeIgnored: boolean,
    limit: number | undefined,
    generation: number,
    requestId: number,
  ) =>
    invoke<RepositoryPathSearch>("repository_path_search", {
      path,
      query,
      directory,
      includeIgnored,
      limit,
      generation,
      requestId,
    }),
  /**
   * 只读任务范围：显式起点经完整 OID 与 ancestry 校验后，返回起点..HEAD、索引、工作区
   * 与未跟踪文件合并后的最终净结果，以及提交数、HEAD、统计与范围版本。提交详情从历史读取。
   * 起点缺失、非祖先、worktree 缺失与读取失败各自是不同的错误，不返回空任务。
   */
  taskReview: (path: string, baseline: string, generation: number, requestId: number) =>
    invoke<TaskReview>("task_review", { path, baseline, generation, requestId, includeCommits: false }),
  /**
   * 单文件任务净差异：baseline 与 head 必须是任务快照返回的完整 OID，
   * 因此旧响应不会被贴到新仓库、新起点或新 HEAD 上。
   */
  loadTaskDiff: (
    path: string,
    baseline: string,
    head: string,
    relative: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    offset = 0,
    limit = 0,
    /** 上下文行数；不传时后端用 3 行。 */
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<DiffResponse>("load_task_diff", {
      path,
      baseline,
      head,
      relative,
      original,
      generation,
      requestId,
      offset,
      limit,
      ...(context === undefined ? {} : { context }),
      ...(asText ? { asText } : {}),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  /**
   * 单条任务路径的整文件快照确认：token 绑定 worktree、起点与这条路径的最终净内容。
   * 差异被截断或内容无法确认时后端不给 token，前端保持未审阅。
   */
  taskReviewToken: (
    path: string,
    baseline: string,
    head: string,
    relative: string,
    generation: number,
    requestId: number,
  ) =>
    invoke<TaskReviewToken>("task_review_token", {
      path,
      baseline,
      head,
      relative,
      generation,
      requestId,
    }),
  /** 在工作区文本里逐行搜索固定字符串；范围由 scope 决定，changed 使用当前状态路径。 */
  repositoryContentSearch: (
    path: string,
    query: string,
    scope: RepositorySearchScope,
    includeIgnored: boolean,
    limit: number | undefined,
    generation: number,
    requestId: number,
  ) =>
    invoke<RepositoryContentSearch>("repository_content_search", {
      path,
      query,
      scope,
      includeIgnored,
      limit,
      generation,
      requestId,
    }),
  branchList: (path: string, generation: number, requestId: number) =>
    invoke<BranchListing>("branch_list", { path, generation, requestId }),
  /** 全部本地分支相对上游的领先/落后：只读、不访问远程，一次 for-each-ref。 */
  branchTracking: (path: string, generation: number, requestId: number) =>
    invoke<BranchTracking>("branch_tracking", { path, generation, requestId }),
  /** 不切换分支地快进一个非当前本地分支（git fetch <remote> <src>:<dst>）；分叉时拒绝。 */
  updateBranch: (path: string, name: string, generation: number, requestId: number) =>
    invoke<BranchState>("update_branch", { path, name, generation, requestId }),
  /** 不切换分支地推送一个本地分支；没有上游时发布并建立跟踪。不强推。 */
  pushLocalBranch: (path: string, name: string, generation: number, requestId: number) =>
    invoke<BranchState>("push_local_branch", { path, name, generation, requestId }),
  branchState: (path: string, generation: number, requestId: number) =>
    invoke<BranchState>("branch_state", { path, generation, requestId }),
  fetchBranches: (path: string, generation: number, requestId: number, credential: HttpCredential | null = null) =>
    invoke<BranchState>("fetch_branches", withCredential({ path, generation, requestId }, credential)),
  createBranch: (path: string, name: string, generation: number, requestId: number) =>
    invoke<BranchState>("create_branch", { path, name, generation, requestId }),
  /** 从指定起点（分支名或提交标识）创建分支，checkout 为 true 时创建后立即切换。 */
  createBranchFrom: (
    path: string,
    name: string,
    start: string,
    checkout: boolean,
    generation: number,
    requestId: number,
  ) => invoke<BranchState>("create_branch_from", { path, name, start, checkout, generation, requestId }),
  /**
   * 新建分支并放进新的附属工作区（git worktree add -b）：目标是 parent/directory，必须不存在。
   * 当前工作区不切换；返回新工作区路径，由界面按普通打开仓库切过去。只支持本机仓库。
   */
  createWorktree: (
    path: string,
    name: string | null,
    start: string,
    parent: string,
    directory: string,
    generation: number,
    requestId: number,
    mode?: WorktreeCreateMode,
  ) =>
    invoke<CreatedWorktree>("create_worktree", {
      path,
      name,
      start,
      parent,
      directory,
      generation,
      requestId,
      ...(mode && mode !== "new-branch" ? { mode } : {}),
    }),
  renameBranch: (path: string, oldName: string, newName: string, generation: number, requestId: number) =>
    invoke<BranchState>("rename_branch", { path, old: oldName, new: newName, generation, requestId }),
  /** 在系统文件管理器里显示仓库内的文件（relative 为空时显示仓库根目录）。 */
  revealPath: (path: string, relative: string) => invoke<void>("reveal_path", { path, relative }),
  /** 用系统默认程序打开仓库内的文件。 */
  openPath: (path: string, relative: string) => invoke<void>("open_path", { path, relative }),
  /** 把一条规则追加到 .gitignore，或只写入本地 info/exclude。local 为 true 时不进入提交。 */
  ignorePath: (path: string, pattern: string, local: boolean, generation: number, requestId: number) =>
    invoke<IgnoreOutcome>("ignore_path", { path, pattern, local, generation, requestId }),
  switchBranch: (path: string, name: string, generation: number, requestId: number) =>
    invoke<BranchState>("switch_branch", { path, name, generation, requestId }),
  /** 远程分支的短名已被占用时，以新名称检出并跟踪它。 */
  trackRemoteAs: (path: string, remoteBranch: string, local: string, generation: number, requestId: number) =>
    invoke<BranchState>("track_remote_as", { path, remoteBranch, local, generation, requestId }),
  deleteBranch: (
    path: string,
    name: string,
    confirmUnmerged: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<BranchState>("delete_branch", {
      path,
      name,
      confirmUnmerged,
      generation,
      requestId,
    }),
  deleteRemoteBranch: (
    path: string,
    remote: string,
    name: string,
    confirm: boolean,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ) =>
    invoke<BranchState>("delete_remote_branch", withCredential({
      path,
      remote,
      name,
      confirm,
      generation,
      requestId,
    }, credential)),
  tagState: (path: string, generation: number, requestId: number) =>
    invoke<TagState>("tag_state", { path, generation, requestId }),
  /** 只读查询远程标签：不校验也不推进 generation，过期响应由调用方丢弃。 */
  tagRemoteState: (path: string, remote: string) => invoke<RemoteTag[]>("tag_remote_state", { path, remote }),
  /** 标签区间：baseOid..headOid 的提交分页；baseOid 为 null 时自仓库起点。 */
  tagRange: (
    path: string,
    headOid: string,
    baseOid: string | null,
    offset: number,
    generation: number,
    requestId: number,
  ) => invoke<TagRange>("tag_range", { path, headOid, baseOid, offset, generation, requestId }),
  createTag: (
    path: string,
    name: string,
    target: string,
    message: string,
    generation: number,
    requestId: number,
    sign?: boolean,
  ) =>
    invoke<TagState>("create_tag", {
      path,
      name,
      target,
      message,
      generation,
      requestId,
      ...(sign ? { sign: true } : {}),
    }),
  deleteTag: (path: string, name: string, confirm: boolean, generation: number, requestId: number) =>
    invoke<TagState>("delete_tag", { path, name, confirm, generation, requestId }),
  pushTag: (
    path: string,
    remote: string,
    name: string,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ) => invoke<TagState>("push_tag", withCredential({ path, remote, name, generation, requestId }, credential)),
  historyPage: (
    path: string,
    query: string,
    offset: number,
    generation: number,
    requestId: number,
    filters?: HistoryFilters,
  ) =>
    invoke<HistoryPage>("history_page", {
      path,
      query,
      offset,
      generation,
      requestId,
      ...historyFilterPayload(filters, false),
    }),
  commitDetail: (
    path: string,
    oid: string,
    parent: string | null,
    generation: number,
    requestId: number,
  ) => invoke<CommitDetail>("commit_detail", { path, oid, parent, generation, requestId }),
  commitFileDiff: (
    path: string,
    oid: string,
    parent: string | null,
    relative: string,
    generation: number,
    requestId: number,
    offset = 0,
    limit = 0,
    /** 上下文行数；不传时后端用 3 行。「查看完整文件」传 FULL_FILE_CONTEXT。 */
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<DiffResponse>("commit_file_diff", {
      path,
      oid,
      parent,
      relative,
      generation,
      requestId,
      offset,
      limit,
      ...(context === undefined ? {} : { context }),
      ...(asText ? { asText } : {}),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  /**
   * 任意两个提交之间某个文件的差异（合并预览：共同祖先 → 来源顶端；历史多选：最早所选之前 → 最新所选）。
   * base 为空字符串时与空树比较。
   */
  compareFileDiff: (
    path: string,
    base: string,
    head: string,
    relative: string,
    generation: number,
    requestId: number,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<DiffResponse>("compare_file_diff", {
      path,
      base,
      head,
      relative,
      generation,
      requestId,
      offset,
      limit,
      ...(context === undefined ? {} : { context }),
      ...(asText ? { asText } : {}),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  /**
   * 两点之间的净文件清单：历史多选时只看这批提交合起来的最终结果。
   * base 为 null 时与空树比较（最早所选是首个提交）。
   */
  compareFiles: (path: string, base: string | null, head: string, generation: number, requestId: number) =>
    invoke<CompareFiles>("compare_files", { path, base, head, generation, requestId }),
  /** 包含这个提交的本地与远程分支。 */
  commitBranches: (path: string, oid: string, generation: number, requestId: number) =>
    invoke<CommitBranches>("commit_branches", { path, oid, generation, requestId }),
  fileHistory: (
    path: string,
    relative: string,
    offset: number,
    generation: number,
    requestId: number,
    filters?: HistoryFilters,
  ) =>
    invoke<FileHistoryPage>("file_history", {
      path,
      relative,
      offset,
      generation,
      requestId,
      ...historyFilterPayload(filters, true),
    }),
  /** 逐行追溯：只读，追溯当前工作区里这个文件的每一行最后由哪个提交写入。 */
  fileBlame: (path: string, relative: string, generation: number, requestId: number) =>
    invoke<FileBlame>("file_blame", { path, relative, generation, requestId }),
  /** 逐行追溯窗口：同一次 blame 带回每行内容；revision 为完整提交号时追溯那个版本。 */
  blameView: (path: string, relative: string, revision: string | null, generation: number, requestId: number, options?: BlameOptions) =>
    invoke<BlameView>("blame_view", { path, relative, revision, generation, requestId, ...(options ? { options } : {}) }),
  cherryPickCommits: async (path: string, oids: string[], generation: number, requestId: number) => {
    const reviewId = captureClioraReview(path);
    const result = await invoke<CherryPickOutcome>("cherry_pick_commits", { path, oids, generation, requestId, ...(reviewId ? { reviewId } : {}) });
    // 本机后端总会给出 created；缺省只可能来自远端的原生桥接，那种情况不登记（不知道就不声明）。
    if ((result.created ?? 0) > 0 && result.headOid) recordClioraCommit(path, result.headOid, reviewId);
    return result;
  },
  /**
   * 还原一组普通提交：先以 confirm=false 预览由新到旧的目标，确认后在本地创建逆向提交，不推送。
   * 只有真正创建了提交才记录 cliora committed；预览、取消、失败和未创建任何提交的冲突都不记录。
   */
  revertCommits: async (
    path: string,
    oids: string[],
    expectedHead: string,
    confirm: boolean,
    generation: number,
    requestId: number,
  ) => {
    const reviewId = captureClioraReview(path);
    const result = await invoke<RevertOutcome>("revert_commits", {
      path,
      oids,
      expectedHead,
      confirm,
      generation,
      requestId,
      ...(reviewId ? { reviewId } : {}),
    });
    // 同上：created 缺省表示原生桥接没回传，不能据此登记「已提交」。
    if (result.wrote && (result.created ?? 0) > 0 && result.headOid) {
      recordClioraCommit(path, result.headOid, reviewId);
    }
    return result;
  },
  /**
   * 修订最近提交：先以 confirm=false 预览完整原说明、原提交文件、暂存路径与快照令牌，
   * 确认后在写锁内复核并改写 HEAD。只有实际写入成功才记录 cliora committed；
   * 预览、取消、无实际变化和失败都不记录。
   */
  amendCommit: async (
    path: string,
    expectedHead: string,
    message: string | null,
    includeStaged: boolean,
    stagedToken: string | null,
    confirm: boolean,
    generation: number,
    requestId: number,
  ) => {
    const reviewId = captureClioraReview(path);
    const result = await invoke<AmendOutcome>("amend_commit", {
      path,
      expectedHead,
      message,
      includeStaged,
      stagedToken,
      confirm,
      generation,
      requestId,
      ...(reviewId ? { reviewId } : {}),
    });
    if (result.wrote && result.headOid) {
      recordClioraCommit(path, result.headOid, reviewId);
    }
    return result;
  },
  checkoutCommit: (path: string, oid: string, generation: number, requestId: number) =>
    invoke<StatusSnapshot>("checkout_commit", { path, oid, generation, requestId }),
  stashState: (
    path: string,
    includeUntracked: boolean,
    generation: number,
    requestId: number,
    options?: StashExtraOptions,
  ) =>
    invoke<StashState>("stash_state", {
      path,
      includeUntracked,
      generation,
      requestId,
      ...stashOptionsPayload(options),
    }),
  saveStash: (
    path: string,
    includeUntracked: boolean,
    message: string,
    generation: number,
    requestId: number,
    options?: StashExtraOptions,
  ) =>
    invoke<StashSaveResult>("save_stash", {
      path,
      includeUntracked,
      message,
      generation,
      requestId,
      ...stashOptionsPayload(options),
    }),
  applyStash: (path: string, oid: string, generation: number, requestId: number) =>
    invoke<StashApplyResult>("apply_stash", { path, oid, generation, requestId }),
  popStash: (path: string, oid: string, generation: number, requestId: number) =>
    invoke<StashApplyResult>("pop_stash", { path, oid, generation, requestId }),
  stashDetail: (path: string, oid: string, generation: number, requestId: number) =>
    invoke<StashDetail>("stash_detail", { path, oid, generation, requestId }),
  stashFileDiff: (
    path: string,
    oid: string,
    relative: string,
    untracked: boolean,
    generation: number,
    requestId: number,
    original: string | null = null,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<DiffResponse>("stash_file_diff", {
      path,
      oid,
      relative,
      original,
      untracked,
      generation,
      requestId,
      offset,
      limit,
      ...(context === undefined ? {} : { context }),
      ...(asText ? { asText } : {}),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  /** R4：工作台轻量储藏计数（只执行 `git stash list`，不扫描工作区）。 */
  stashCount: (path: string, generation: number, requestId: number) =>
    invoke<StashCountResult>("stash_count", { path, generation, requestId }),
  /** R4：储藏单文件恢复到工作区的只读预览（不写磁盘、索引或 HEAD，不删除原储藏）。 */
  stashRestoreFilePreview: (
    path: string,
    oid: string,
    relative: string,
    untracked: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<StashRestoreFilePreview>("stash_restore_file_preview", {
      path,
      oid,
      relative,
      untracked,
      generation,
      requestId,
    }),
  /** R4：储藏单文件恢复到工作区（写锁内核验进行中操作与冲突，保留原储藏，不修改索引与 HEAD）。 */
  stashRestoreFile: (
    path: string,
    oid: string,
    relative: string,
    untracked: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<StashRestoreFileResult>("stash_restore_file", {
      path,
      oid,
      relative,
      untracked,
      generation,
      requestId,
    }),
  deleteStash: (path: string, oid: string, confirm: boolean, generation: number, requestId: number) =>
    invoke<StashState>("delete_stash", { path, oid, confirm, generation, requestId }),
  /** 只读预览：target 为空时合并到当前分支。 */
  mergePreview: (path: string, source: string, target: string | null, generation: number, requestId: number) =>
    invoke<MergePreview>("merge_preview", { path, source, target, generation, requestId }),
  /**
   * target 不是当前分支时，合并会先切换过去。
   * mode 为 merge（创建合并提交）、ff-only（快进）或 rebase（把当前分支接到基底上，不推送）。
   */
  startMerge: async (
    path: string,
    source: string,
    target: string | null,
    mode: MergeMode,
    generation: number,
    requestId: number,
  ) => {
    const reviewId = captureClioraReview(path);
    const session = await invoke<MergeSession>("start_merge", { path, source, target, mode, generation, requestId, ...(reviewId ? { reviewId } : {}) });
    // 只有快进或变基真正完成才算合入；压缩合并（Squash）与冲突状态都不推进 HEAD，不记录。
    if ((session.fastForwarded || session.rebased) && session.headOid) {
      recordClioraMerge(path, session.headOid, reviewId);
    }
    return session;
  },
  mergeSession: (path: string, generation: number, requestId: number) =>
    invoke<MergeSession>("merge_session", { path, generation, requestId }),
  conflictView: (path: string, relative: string, generation: number, requestId: number) =>
    invoke<ConflictView>("conflict_view", { path, relative, generation, requestId }),
  resolveConflict: (
    path: string,
    relative: string,
    choice: string,
    content: string | null,
    generation: number,
    requestId: number,
  ) =>
    invoke<MergeSession>("resolve_conflict", {
      path,
      relative,
      choice,
      content,
      generation,
      requestId,
    }),
  /**
   * Classify the actual operation returned by the native write guard: cherry-pick/revert
   * create commits; completed merge/rebase records an integration. The active UI is not evidence.
   */
  completeMerge: async (
    path: string,
    message: string,
    generation: number,
    requestId: number,
    _operation: string | null = null,
  ) => {
    const reviewId = captureClioraReview(path);
    const done = await invoke<MergeComplete>("complete_merge", { path, message, generation, requestId, ...(reviewId ? { reviewId } : {}) });
    if (done.operation === "revert" || done.operation === "cherry-pick") recordClioraCommit(path, done.oid, reviewId);
    else if (done.operation === "merge" || done.operation === "rebase") recordClioraMerge(path, done.oid, reviewId);
    return done;
  },
  abortMerge: (path: string, confirm: boolean, generation: number, requestId: number) =>
    invoke<AbortImpact>("abort_merge", { path, confirm, generation, requestId }),
  undoCommit: (path: string, expectedHead: string, confirm: boolean, generation: number, requestId: number) =>
    invoke<UndoResult>("undo_commit", { path, expectedHead, confirm, generation, requestId }),
  /** HEAD 操作记录：只读，最近 100 条。 */
  reflogList: (path: string, generation: number, requestId: number) =>
    invoke<ReflogList>("reflog_list", { path, generation, requestId }),
  /** 恢复预览：只读，列出恢复后不再包含与重新找回的提交，以及能否恢复。 */
  reflogRestorePreview: (path: string, target: string, generation: number, requestId: number) =>
    invoke<ReflogRestorePreview>("reflog_restore_preview", { path, target, generation, requestId }),
  /** 确认后的恢复：写锁内复查后 `reset --keep <target>`，不推送。 */
  reflogRestore: (path: string, target: string, expectedHead: string, generation: number, requestId: number) =>
    invoke<ReflogRestoreResult>("reflog_restore", { path, target, expectedHead, generation, requestId }),
  /** 交互式变基计划：只读，base..HEAD 的提交与是否已推送。 */
  interactiveRebasePlan: (path: string, base: string, generation: number, requestId: number) =>
    invoke<InteractiveRebasePlan>("interactive_rebase_plan", { path, base, generation, requestId }),
  /** 确认后的交互式变基：写锁内复查后经编辑器助手执行；不推送。 */
  interactiveRebaseStart: (
    path: string,
    base: string,
    expectedHead: string,
    steps: RebaseStep[],
    allowPublished: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<InteractiveRebaseResult>("interactive_rebase_start", {
      path, base, expectedHead, steps, allowPublished, generation, requestId,
    }),
  discardChanges: (path: string, paths: string[], confirm: boolean, generation: number, requestId: number) =>
    invoke<DiscardResult>("discard_changes", { path, paths, confirm, generation, requestId }),
  setTheme: (theme: Theme) => invoke<void>("set_theme", { theme }),
  setPullIntegration: (pullIntegration: PullIntegration) =>
    invoke<void>("set_pull_integration", { pullIntegration }),
  /** 后台自动获取间隔（分钟）：0（关闭）、5、10、15、30、60。 */
  setAutoFetch: (minutes: number) => invoke<void>("set_auto_fetch", { minutes }),
  setBranchGroups: (branchGroups: boolean) => invoke<void>("set_branch_groups", { branchGroups }),
  setFilesView: (filesView: boolean) => invoke<void>("set_files_view", { filesView }),
  setTagsView: (tagsView: boolean) => invoke<void>("set_tags_view", { tagsView }),
  setTitlebarNavigation: (titlebarNavigation: boolean) =>
    invoke<void>("set_titlebar_navigation", { titlebarNavigation }),
  setTagSort: (tagSort: TagSortOrder) => invoke<void>("set_tag_sort", { tagSort }),
  setHistoryMenuMode: (historyMenuMode: HistoryMenuMode) =>
    invoke<void>("set_history_menu_mode", { historyMenuMode }),
  setChangeRequestsEnabled: (changeRequestsEnabled: boolean) =>
    invoke<void>("set_change_requests_enabled", { changeRequestsEnabled }),
  /**
   * 远程 SSH 设置：只读主机簿与总开关。主机记录不含密码，每台只带 hasPassword。
   * 总开关缺省关闭；关闭时任何连接操作都在原生边界被拒。
   */
  remoteSshSettings: () => invoke<RemoteSshSettings>("remote_ssh_settings"),
  /** 只写开关：不删除主机、不删除密码、不等同于断开活动会话。 */
  setRemoteSshEnabled: (enabled: boolean) => invoke<void>("set_remote_ssh_enabled", { enabled }),
  /** 新建或更新一条主机记录；revision 由存储按连接身份变化推进。 */
  saveRemoteSshTarget: (target: SshTargetInput) =>
    invoke<SshTarget>("remote_ssh_save_target", { target }),
  /** 删除主机记录，并清理该主机在 twiglane.remote-ssh 命名空间里的密码。 */
  deleteRemoteSshTarget: (targetId: string) =>
    invoke<void>("remote_ssh_delete_target", { targetId }),
  /** 密码只经这个参数进入原生并立即写入系统钥匙串，不落 state.json。 */
  setRemoteSshPassword: (targetId: string, password: string) =>
    invoke<void>("remote_ssh_set_password", { targetId, password }),
  deleteRemoteSshPassword: (targetId: string) =>
    invoke<void>("remote_ssh_delete_password", { targetId }),
  /** 可取消的连接测试：只读探测，不创建目录、不写远端文件。 */
  testRemoteSsh: (requestId: string, targetId: string) =>
    invoke<SshProbe>("remote_ssh_test", { requestId, targetId }),
  cancelRemoteSsh: (requestId: string) => invoke<void>("remote_ssh_cancel", { requestId }),
  /**
   * 安装远端组件：不带 confirmationId 只返回待确认信息（size/version/sha256），
   * 传输必须由用户显式确认后进行。
   */
  installRemoteSshAgent: async (
    request: {
      requestId: string;
      targetId: string;
      peerRevision: string;
      confirmationId?: string;
    },
    progress: (value: SshInstallProgress) => void,
  ) => {
    const { Channel, invoke: call } = await import("@tauri-apps/api/core");
    const onProgress = new Channel<SshInstallProgress>(progress);
    return call<SshInstallOutcome>("remote_ssh_install_agent", { request, onProgress });
  },
  /**
   * 「创建 MR / PR」的只读准备：远程解析、平台发现与来源分支都由原生从当前仓库重新推导，
   * 前端不传 owner/repo/API base。remote 为空时按上游或唯一远程推断，多远程返回候选。
   */
  prepareChangeRequest: (path: string, remote: string | null, generation: number, requestId: number, gitlabInstanceUrl?: string) =>
    invoke<ChangeRequestPrepare>("change_request_prepare", { path, remote, generation, requestId, gitlabInstanceUrl }),
  /** 显式创建：成功只接受平台返回且原生已验证的链接；普通/未知错误由调用方分类展示。 */
  createChangeRequest: (
    path: string,
    remote: string,
    targetBranch: string,
    title: string,
    body: string,
    generation: number,
    requestId: number,
    prepared?: ChangeRequestPrepare,
  ) =>
    invoke<ChangeRequestOutcome>("change_request_create", {
      path,
      remote,
      targetBranch,
      title,
      body,
      generation,
      requestId,
      expected: prepared && preparedChangeSource(prepared),
    }),
  /** 当前实例的令牌状态：只有布尔值，不回传令牌。 */
  changeRequestTokenStatus: (path: string, remote: string, generation: number, requestId: number, prepared?: ChangeRequestPrepare) =>
    invoke<ChangeRequestTokenStatus>("change_request_token_status", { path, remote, generation, requestId, expected: prepared && preparedChangeSource(prepared) }),
  /** 保存或替换当前实例的令牌：只经 IPC 参数进入原生，随后直接写入系统钥匙串。 */
  setChangeRequestToken: (
    path: string,
    remote: string,
    token: string,
    generation: number,
    requestId: number,
    prepared?: ChangeRequestPrepare,
  ) =>
    invoke<ChangeRequestTokenStatus>("change_request_set_token", {
      path,
      remote,
      token,
      generation,
      requestId,
      expected: prepared && preparedChangeSource(prepared),
    }),
  /** MR 草稿原料：来源远程跟踪分支相对目标多出的提交，只读。 */
  changeRequestDraft: (path: string, remote: string, sourceBranch: string, targetBranch: string, generation: number, requestId: number) =>
    invoke<ChangeRequestDraft>("change_request_draft", { path, remote, sourceBranch, targetBranch, generation, requestId }),
  /** 不用令牌：原生按已核对的仓库构造预填的新建网页并用系统浏览器打开，需要用户在网页提交。 */
  openChangeRequestWeb: (
    path: string,
    remote: string,
    targetBranch: string,
    title: string,
    body: string,
    generation: number,
    requestId: number,
    prepared?: ChangeRequestPrepare,
  ) =>
    invoke<ChangeRequestOutcome>("change_request_open_web", {
      path,
      remote,
      targetBranch,
      title,
      body,
      generation,
      requestId,
      expected: prepared && preparedChangeSource(prepared),
    }),
  /** 设置里记住的自建 GitLab 实例。 */
  changeRequestInstances: () => invoke<GitLabInstanceEntry[]>("change_request_instances"),
  saveChangeRequestInstance: (host: string, url: string) =>
    invoke<GitLabInstanceEntry[]>("change_request_save_instance", { host, url }),
  deleteChangeRequestInstance: (host: string, deleteToken: boolean) =>
    invoke<GitLabInstanceEntry[]>("change_request_delete_instance", { host, deleteToken }),
  /** 只删除用户显式点选的当前实例令牌；关闭功能开关不会调用它。 */
  deleteChangeRequestToken: (path: string, remote: string, generation: number, requestId: number, prepared?: ChangeRequestPrepare) =>
    invoke<ChangeRequestTokenStatus>("change_request_delete_token", { path, remote, generation, requestId, expected: prepared && preparedChangeSource(prepared) }),
  setPanelWidths: (widths: PanelWidths) => invoke<PanelWidths>("set_panel_widths", { widths }),
  saveDraft: (path: string, message: string) => invoke<void>("save_draft", { path, message }),
  cancelReads: () => invoke<void>("cancel_reads"),
  /** 本机可用的终端类型，第一项是平台默认。 */
  terminalProfiles: (_repository?: string) => invoke<TerminalProfile[]>("terminal_profiles"),
  /** 仓库现有终端会话（按创建顺序，不带输出）；附着时用 terminalAttach 取输出重放。 */
  terminalList: (path: string) => invoke<TerminalSnapshot[]>("terminal_list", { path }),
  /** 在仓库根目录新建会话；profile 为空时用设置里的默认终端类型。 */
  terminalCreate: (path: string, profile: string | null = null) =>
    invoke<TerminalSnapshot>("terminal_create", { path, profile }),
  /** 附着已有会话：返回完整输出与 seq，用于重放并丢弃旧事件。 */
  terminalAttach: (sessionId: string) => invoke<TerminalSnapshot>("terminal_attach", { sessionId }),
  /** 用同一终端类型重启已退出的会话；运行中返回 terminal_running。 */
  terminalRestart: (sessionId: string) => invoke<TerminalSnapshot>("terminal_restart", { sessionId }),
  /** 关闭会话：运行中先终止 shell 及其子进程，确认结束后才移除。 */
  terminalClose: (sessionId: string) => invoke<void>("terminal_close", { sessionId }),
  /** 关闭指定仓库的全部终端会话（含已退出但保留重放缓冲的会话），返回关闭数量。 */
  terminalCloseRepo: (repoPath: string) => invoke<number>("terminal_close_repo", { repoPath }),
  setTerminalPrefs: (prefs: TerminalPrefs) => invoke<TerminalPrefs>("set_terminal_prefs", { prefs }),
  /** 只向已有 sessionId 写入输入；终端已退出时后端返回 terminal_closed。 */
  terminalWrite: (sessionId: string, data: string) =>
    invoke<void>("terminal_write", { sessionId, data }),
  terminalResize: (sessionId: string, rows: number, cols: number) =>
    invoke<void>("terminal_resize", { sessionId, rows, cols }),
  /** 结束所有运行中的终端 shell 与后代进程；失败时返回真实错误。 */
  terminateTerminals: () => invoke<TerminalActivity[]>("terminate_terminals"),
  measureProbe: () =>
    invoke<{ enabled: boolean; elapsedMs: number; script: { steps?: unknown[] } | null }>("measure_probe"),
  measureSample: (name: string, detail: Record<string, unknown>) =>
    invoke<void>("measure_sample", { name, detail }),
  measureFinish: () => invoke<void>("measure_finish"),
  measureWait: (ms: number) => invoke<void>("measure_wait", { ms }),
  /** 当前安装方式是否支持应用内安装（仅 Linux 非 AppImage 为 false）。 */
  updateInstallSupported: () => invoke<boolean>("update_install_supported"),
  /** 解析并校验 cliora 的 v2 审查链接；失败时返回协议错误码，不做任何仓库操作。 */
  clioraReviewSources: (resetPending = false) => invoke<{ sources: ClioraSourceSnapshot[]; expiredPending: number }>("cliora_review_sources", { resetPending }),
  clioraReviewForget: (reviewId: string, sessionId: string) => invoke<void>("cliora_review_forget", { reviewId, sessionId }),
  clioraReviewRequest: (url: string) => invoke<ClioraReviewRequest>("cliora_review_request", { url }),
  /** 回送接收结果。accepted 为假时 reason 必须是协议里的稳定错误码。 */
  clioraReviewReceipt: (
    reviewId: string,
    sessionId: string,
    accepted: boolean,
    reason: string | null = null,
  ) => invoke<void>("cliora_review_receipt", { reviewId, sessionId, accepted, reason }),
  /**
   * 回送 v2 返回事件。committed/merged 必须带完整 headOid；reviewed 不带。
   * worktreeState 由后端按审查来源工作树读取真实 Git 状态填写，结果里告诉前端实际发送的状态。
   * 返回本身不执行任何 Git 写入。
   */
  clioraReviewReturn: (
    reviewId: string,
    sessionId: string,
    outcome: ClioraOutcome,
    headOid: string | null = null,
  ) => invoke<ClioraReturnSent>("cliora_review_return", { reviewId, sessionId, outcome, headOid }),
  /**
   * 准备 feedback-v1 交接：原生核对来源、结果版本、工作树与任务起点，写入私有一次性文件并
   * 回读核对后才打开只带标识与 digest 的深链。失败时不打开 cliora，也不做任何 Agent 操作。
   */
  prepareReviewFeedback: (request: ReviewFeedbackRequest) =>
    invoke<ReviewFeedbackPrepared>("prepare_review_feedback", { request }),
  /** R1：受保护任意提交 Reset 只读预览。 */
  resetPreview: (path: string, target: string, generation: number, requestId: number) =>
    invoke<ResetPreview>("reset_preview", { path, target, generation, requestId }),
  /** R1：受保护任意提交 Reset（写锁内复核分支、HEAD 与脏工作区 `--hard` 二次确认）。 */
  resetBranch: (
    path: string,
    target: string,
    mode: ResetMode,
    expectedBranch: string,
    expectedHead: string,
    confirmDirtyHard: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<ResetResult>("reset_branch", {
      path,
      target,
      mode,
      expectedBranch,
      expectedHead,
      confirmDirtyHard,
      generation,
      requestId,
    }),
  /** R3：从指定 Stash 记录创建新分支并应用（`git stash branch`）。 */
  stashBranch: (path: string, oid: string, branchName: string, generation: number, requestId: number) =>
    invoke<StashBranchResult>("stash_branch", { path, oid, branchName, generation, requestId }),
  /** R4：读取当前仓库生效的 `commit.template` 文件（上限 64 KiB）。 */
  commitTemplate: (path: string, generation: number, requestId: number) =>
    invoke<CommitTemplateResult>("commit_template", { path, generation, requestId }),
  /** R5：选区行历史（`git log -L`）。 */
  lineHistory: (
    path: string,
    filePath: string,
    startLine: number,
    endLine: number,
    rev: string | null,
    limit: number | null,
    generation: number,
    requestId: number,
  ) =>
    invoke<LineHistory>("line_history", {
      path,
      filePath,
      startLine,
      endLine,
      ...(rev ? { rev } : {}),
      ...(limit != null ? { limit } : {}),
      generation,
      requestId,
    }),
  /** R5：将任意短/长 OID 或引用解析为完整提交信息。 */
  resolveRevision: (path: string, rev: string, generation: number, requestId: number) =>
    invoke<ResolvedRevision>("resolve_revision", { path, rev, generation, requestId }),
  /** R6：受保护删除远程标签（可选同步删本地，支持 HTTP(S) 一次性凭据）。 */
  deleteRemoteTag: (
    path: string,
    remote: string,
    name: string,
    deleteLocal: boolean,
    confirm: boolean,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ) =>
    invoke<TagState>(
      "delete_remote_tag",
      withCredential({ path, remote, name, deleteLocal, confirm, generation, requestId }, credential),
    ),
  /** R6：失效附属工作区清理只读预览（`git worktree prune --dry-run`）。 */
  worktreePrunePreview: (path: string, generation: number, requestId: number) =>
    invoke<WorktreePrunePreview>("worktree_prune_preview", { path, generation, requestId }),
  /** R6：清理失效附属工作区记录（`git worktree prune`）。 */
  worktreePrune: (path: string, generation: number, requestId: number) =>
    invoke<WorktreePruneResult>("worktree_prune", { path, generation, requestId }),
  /** R6：锁定附属工作区（可选原因）。 */
  lockWorktree: (
    path: string,
    targetPath: string,
    reason: string | null,
    generation: number,
    requestId: number,
  ) =>
    invoke<WorktreeLockResult>("lock_worktree", {
      path,
      targetPath,
      ...(reason ? { reason } : {}),
      generation,
      requestId,
    }),
  /** R6：解锁附属工作区。 */
  unlockWorktree: (path: string, targetPath: string, generation: number, requestId: number) =>
    invoke<WorktreeLockResult>("unlock_worktree", { path, targetPath, generation, requestId }),
  /** R7：从工作区改动或提交列表导出 `.patch`，可选原子落盘至 `destPath`。 */
  exportPatch: (
    path: string,
    source: PatchExportSource,
    destPath: string | null,
    generation: number,
    requestId: number,
  ) =>
    invoke<PatchExportResult>("export_patch", {
      path,
      source,
      ...(destPath ? { destPath } : {}),
      generation,
      requestId,
    }),
  /** R7：桌面端受控只读读取本机 `.patch`/`.diff` 文件（上限 4 MiB，不开启 `fs:*`）。 */
  readPatchFile: (filePath: string) => invoke<ReadPatchFileResult>("read_patch_file", { filePath }),
  /** R7：应用补丁前的只读预检（含 4 MiB 与路径穿越拦截）。 */
  applyPatchPreview: (path: string, patchText: string, generation: number, requestId: number) =>
    invoke<PatchApplyPreview>("apply_patch_preview", { path, patchText, generation, requestId }),
  /** R7：应用补丁到工作区、暂存区（`--index`）或三方合并（`--3way`）。 */
  applyPatch: (
    path: string,
    patchText: string,
    mode: PatchApplyMode,
    generation: number,
    requestId: number,
  ) => invoke<PatchApplyResult>("apply_patch", { path, patchText, mode, generation, requestId }),
  /** R8：读取严格白名单内的 Git 配置项（无仓库时仅读本机 `--global`）。 */
  gitConfigList: (path: string | null, generation: number | null, requestId: number) =>
    invoke<GitConfigSnapshot>("git_config_list", {
      ...(path ? { path } : {}),
      ...(generation != null ? { generation } : {}),
      requestId,
    }),
  /**
   * R8：写入严格白名单内的 Git 配置项。Path 类值指向不存在的路径时后端返回 `config_path_missing`；
   * 用户确认「仍然保存」后以 `allowMissingPath = true` 重试。
   */
  gitConfigSet: (
    path: string | null,
    scope: GitConfigScope,
    key: string,
    value: string,
    generation: number | null,
    requestId: number,
    allowMissingPath = false,
  ) =>
    invoke<GitConfigSnapshot>("git_config_set", {
      ...(path ? { path } : {}),
      scope,
      key,
      value,
      ...(allowMissingPath ? { allowMissingPath: true } : {}),
      ...(generation != null ? { generation } : {}),
      requestId,
    }),
  /** R8：清除指定作用域下白名单内的 Git 配置项。 */
  gitConfigUnset: (
    path: string | null,
    scope: GitConfigScope,
    key: string,
    generation: number | null,
    requestId: number,
  ) =>
    invoke<GitConfigSnapshot>("git_config_unset", {
      ...(path ? { path } : {}),
      scope,
      key,
      ...(generation != null ? { generation } : {}),
      requestId,
    }),
  /** R9：只读探测本机常见外部工具（编辑器、终端、Diff、Merge）。 */
  detectExternalTools: () => invoke<DetectedExternalTool[]>("detect_external_tools"),
  /** R9：校验并持久化外部工具配置到 `state.json`。 */
  setExternalTools: (config: ExternalToolsConfig) =>
    invoke<ExternalToolsConfig>("set_external_tools", { config }),
  /** R9：在本地仓库以纯参数数组安全启动外部工具（对 `ssh://` 严格 fail-closed）。 */
  openExternalTool: (request: ExternalToolLaunchRequest) => {
    if (isRemoteRepositoryKey(request.repoPath)) {
      return Promise.reject(
        remoteError("remote_unsupported", "外部本机工具仅支持本地仓库，SSH 远端仓库无法启动本机外部工具。"),
      );
    }
    return invoke<ExternalToolLaunchResult>("open_external_tool", { request });
  },
  /** R11：受控原子写出本地审阅 Markdown 文件（上限 4 MiB，不开启 `fs:*`）。 */
  saveReviewMarkdown: (filePath: string, content: string) =>
    invoke<SaveReviewMarkdownResult>("save_review_markdown", { filePath, content }),
  /** R12：读取当前仓库的内存态脱敏 Git 活动日志。 */
  gitActivityLog: (path: string) => invoke<GitActivityEntry[]>("git_activity_log", { path }),
  /** R12：清空当前仓库的内存态 Git 活动日志。 */
  clearGitActivityLog: (path: string) => invoke<void>("clear_git_activity_log", { path }),
  /** R1：脏工作区「暂存并切换（Stash & Switch）」（单写锁内暂存、切换与可选带回）。 */
  switchBranchWithStash: (
    path: string,
    name: string,
    trackAsName: string | null,
    mode: SwitchWithStashMode,
    includeUntracked: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<SwitchWithStashResult>("switch_branch_with_stash", {
      path,
      name,
      trackAsName,
      mode,
      includeUntracked,
      generation,
      requestId,
    }),
  /** R2：历史单文件恢复到工作区的只读预览（不写磁盘与索引）。 */
  restoreCommitFilePreview: (
    path: string,
    commitOid: string,
    parentOid: string | null,
    mode: RestoreCommitFileMode,
    relative: string,
    generation: number,
    requestId: number,
  ) =>
    invoke<RestoreCommitFilePreview>("restore_commit_file_preview", {
      path,
      commitOid,
      parentOid,
      mode,
      relative,
      generation,
      requestId,
    }),
  /** R2：历史单文件恢复到工作区（仅写工作区，不写索引与 HEAD）。 */
  restoreCommitFile: (
    path: string,
    commitOid: string,
    parentOid: string | null,
    mode: RestoreCommitFileMode,
    relative: string,
    generation: number,
    requestId: number,
  ) =>
    invoke<RestoreCommitFileResult>("restore_commit_file", {
      path,
      commitOid,
      parentOid,
      mode,
      relative,
      generation,
      requestId,
    }),
  /** R2：只读对比历史提交中的指定文件与当前工作区。 */
  commitWorktreeFileDiff: (
    path: string,
    commitOid: string,
    relative: string,
    generation: number,
    requestId: number,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ) =>
    invoke<DiffResponse>("commit_worktree_file_diff", {
      path,
      commitOid,
      relative,
      generation,
      requestId,
      offset,
      limit,
      ...(context === undefined ? {} : { context }),
      ...(asText ? { asText } : {}),
      ...diffAlgorithmField(diffAlgorithm),
    }),
  /** R3：只读读取当前仓库 Git Bisect 状态（自动接管外部终端启动的 bisect）。 */
  bisectState: (path: string, generation: number, requestId: number) =>
    invoke<BisectState>("bisect_state", { path, generation, requestId }),
  /** R3：启动可视化 Git Bisect。 */
  bisectStart: (
    path: string,
    badRev: string,
    goodRev: string,
    generation: number,
    requestId: number,
  ) =>
    invoke<BisectActionResult>("bisect_start", { path, badRev, goodRev, generation, requestId }),
  /** R3：标记当前或指定提交为 good / bad / skip。 */
  bisectMark: (
    path: string,
    verdict: BisectVerdict,
    oid: string | null,
    generation: number,
    requestId: number,
  ) =>
    invoke<BisectActionResult>("bisect_mark", { path, verdict, oid, generation, requestId }),
  /** R3：结束并重置当前 Git Bisect 回到原分支/位置。 */
  bisectReset: (
    path: string,
    confirmDirty: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<BisectActionResult>("bisect_reset", { path, confirmDirty, generation, requestId }),
  /** R4：只读 dry-run 预览待清理的未跟踪文件/目录。 */
  cleanPreview: (
    path: string,
    includeDirectories: boolean,
    includeIgnored: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<CleanPreview>("clean_preview", {
      path,
      includeDirectories,
      includeIgnored,
      generation,
      requestId,
    }),
  /** R4：精确清理已勾选的未跟踪路径（跳过嵌套 Git 仓库，不触碰已跟踪文件）。 */
  cleanUntracked: (
    path: string,
    paths: string[],
    includeDirectories: boolean,
    includeIgnored: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<CleanResult>("clean_untracked", {
      path,
      paths,
      includeDirectories,
      includeIgnored,
      generation,
      requestId,
    }),
  /** R2：移动 / 重打标签；expectedOid 为 TagRecord.objectOid，外部已改动时返回 tag_changed。 */
  tagMove: (
    path: string,
    name: string,
    expectedOid: string,
    target: string,
    message: string | null,
    sign: boolean,
    generation: number,
    requestId: number,
  ) =>
    invoke<TagState>("tag_move", {
      path,
      name,
      expectedOid,
      target,
      ...(message ? { message } : {}),
      ...(sign ? { sign } : {}),
      generation,
      requestId,
    }),
  /** R2：以 lease 保护强制推送标签；expectedRemoteOid 取 RemoteTag.objectOid，null 表示要求远程不存在。 */
  tagPushForce: (
    path: string,
    remote: string,
    name: string,
    expectedRemoteOid: string | null,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ) =>
    invoke<TagState>("tag_push_force", withCredential(
      { path, remote, name, expectedRemoteOid, generation, requestId },
      credential,
    )),
  /** R3：从远程拉取标签；names 为 null 表示全部。不覆盖本地同名不同指向的标签。 */
  tagFetch: (
    path: string,
    remote: string,
    names: string[] | null,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ) =>
    invoke<TagFetchResult>("tag_fetch", withCredential(
      { path, remote, ...(names ? { names } : {}), generation, requestId },
      credential,
    )),
  /** R5：验证标签签名（只读）。 */
  tagVerify: (path: string, names: string[], generation: number, requestId: number) =>
    invoke<TagVerifyReport>("tag_verify", { path, names, generation, requestId }),
  /**
   * R6：导出完整变更日志，进度经 onProgress 回报，可用 cancelJob(jobId) 取消。
   * remoteSessionId 只由远端分派传入：桌面端循环拉取 agent 的 changelogChunk 并在本机写出。
   */
  tagChangelogExport: async (
    path: string,
    base: string | null,
    head: string,
    options: ChangelogOptions,
    target: ChangelogTarget,
    jobId: string,
    onProgress: (progress: ChangelogProgress) => void,
    generation: number,
    requestId: number,
    remoteSessionId?: string,
  ) => {
    const { Channel } = await import("@tauri-apps/api/core");
    const channel = new Channel<ChangelogProgress>(onProgress);
    return invoke<ChangelogExportResult>("tag_changelog_export", {
      path,
      base,
      head,
      options,
      target,
      jobId,
      onProgress: channel,
      generation,
      requestId,
      ...(remoteSessionId ? { remoteSessionId } : {}),
    });
  },
  /** R6：取消在途的长任务（变更日志导出、区间文件分页）；任务已结束时返回 false。 */
  cancelJob: (jobId: string) => invoke<boolean>("cancel_job", { jobId }),
  /** R6/R7：区间文件列表分页（统计只覆盖当前页）。 */
  compareFilesPage: (
    path: string,
    base: string | null,
    head: string,
    offset: number,
    limit: number | null,
    jobId: string | null,
    generation: number,
    requestId: number,
  ) =>
    invoke<CompareFilesPage>("compare_files_page", {
      path,
      base,
      head,
      offset,
      ...(limit != null ? { limit } : {}),
      ...(jobId ? { jobId } : {}),
      generation,
      requestId,
    }),
  /** R8：只读、脱敏的全部 Git 配置视图。 */
  gitConfigListAll: (path: string | null, generation: number | null, requestId: number) =>
    invoke<GitConfigListAll>("git_config_list_all", {
      ...(path ? { path } : {}),
      ...(generation != null ? { generation } : {}),
      requestId,
    }),
  /** R9：读取应用内身份档案。 */
  identityProfilesGet: () => invoke<IdentityProfilesState>("identity_profiles_get"),
  /** R9：校验并保存身份档案与「不再提示」仓库列表。 */
  identityProfilesSet: (config: IdentityProfilesState) =>
    invoke<IdentityProfilesState>("identity_profiles_set", { config }),
  /** R9：把身份档案写入当前仓库的 local 配置（部分失败时报告已写项与失败项）。 */
  identityProfileApply: (path: string, profileId: string, generation: number, requestId: number) =>
    invoke<IdentityApplyResult>("identity_profile_apply", { path, profileId, generation, requestId }),
  /** R10：读取 .gitignore 或 .git/info/exclude。 */
  ignoreFileRead: (path: string, kind: IgnoreFileKind, generation: number, requestId: number) =>
    invoke<IgnoreFileContent>("ignore_file_read", { path, kind, generation, requestId }),
  /** R10：保存忽略规则；expectedHash 与当前内容不一致时返回 file_changed。 */
  ignoreFileWrite: (
    path: string,
    kind: IgnoreFileKind,
    content: string,
    expectedHash: string | null,
    generation: number,
    requestId: number,
  ) =>
    invoke<IgnoreFileWriteResult>("ignore_file_write", {
      path,
      kind,
      content,
      expectedHash,
      generation,
      requestId,
    }),
  /** R10：列出被忽略规则命中但仍被跟踪的文件。 */
  ignoredTrackedFiles: (path: string, generation: number, requestId: number) =>
    invoke<IgnoredTrackedFiles>("ignored_tracked_files", { path, generation, requestId }),
  /** R10：取消跟踪所选路径（git rm --cached，不删除工作区文件）。 */
  untrackPaths: (path: string, paths: string[], generation: number, requestId: number) =>
    invoke<UntrackResult>("untrack_paths", { path, paths, generation, requestId }),
  /** R17：列出最近的放弃备份。 */
  discardBackupsList: (path: string, generation: number, requestId: number) =>
    invoke<DiscardBackupList>("discard_backups_list", { path, generation, requestId }),
  /** R17：从放弃备份恢复；paths 为 null 表示全部，overwrite 为已确认覆盖的冲突路径。 */
  discardBackupRestore: (
    path: string,
    id: string,
    paths: string[] | null,
    overwrite: string[],
    generation: number,
    requestId: number,
  ) =>
    invoke<DiscardRestoreResult>("discard_backup_restore", {
      path,
      id,
      ...(paths ? { paths } : {}),
      ...(overwrite.length > 0 ? { overwrite } : {}),
      generation,
      requestId,
    }),
  /** R7：校验并持久化本机自定义全局快捷键映射。 */
  setKeybindings: (keybindings: KeybindingOverrides) =>
    invoke<KeybindingOverrides>("set_keybindings", { keybindings }),
  /** R2：持久化全局 Diff 算法偏好到 `state.json`。 */
  setDiffAlgorithm: (diffAlgorithm: DiffAlgorithm) =>
    invoke<void>("set_diff_algorithm", { diffAlgorithm }),
  /** R5：按仓库键保存提交说明自动链接规则到 `state.json`（不触碰 `.git/config`）。 */
  setRepoAutolinks: (repoKey: string, rules: AutolinkRule[]) =>
    invoke<AutolinkRule[]>("set_repo_autolinks", { repoKey, rules }),
  /** R2：持久化实验性新工作台架构开关到 `state.json`（默认关闭）。 */
  setExperimentalWorkbench: (enabled: boolean) =>
    invoke<void>("set_experimental_workbench", { enabled }),
  /** R8：消费并清空待处理的本机 CLI 唤起请求（冷启动或早到热唤起）。 */
  takeCliLaunch: () => invoke<CliLaunchRequest | null>("take_cli_launch"),
};

/* ------------------------------------------------------------------ *
 * 分派：同一个方法名按仓库键落到本机或远端；远端仓库绝不落回本机 Git。
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 远端桥接（B2）：历史、分支标签、同步、stash、合并与 worktree
 *
 * 这些能力全部经 remote_worktree_call 走 op 白名单：未列入白名单的 op 由后端直接拒绝
 * （remote_unsupported），这里既不回退本机 Git，也不假装成功。只读 op 直接返回 agent v2
 * 的同名 DTO；写入 op 只回一次新状态与回执，因此 DTO 由「回执 + 重新读取一次只读 op」组成，
 * 由重新读取得到的字段都在 note 里注明来源，绝不把没读到的证据写成成功。
 * ------------------------------------------------------------------ */

type BridgePayload = Record<string, unknown>;

/** 明确「远端这次什么都没写」的桥接错误：可以放心把结果说成失败，也不需要核对。 */
const BRIDGE_DEFINITIVE_CODES = new Set([
  ...DEFINITIVE_WRITE_CODES,
  "remote_unsupported",
  "invalid_request",
  "unsupported_operation",
  "unsupported_capability",
  "state_mismatch",
  "operation_conflict",
  "invalid_operation",
  "invalid_patch",
  "push_intent_changed",
  "write_locked",
]);

/** 桥接方法共用的前置检查：断线只读、迟到的代次不发送。 */
function remoteBridgeSession(path: string, generation: number): RemoteRepositorySession {
  const session = remoteSession(path);
  if (session.disconnected) {
    throw remoteError("remote_disconnected", "远端连接已断开，这次操作没有发送；重连成功后可以再试。");
  }
  // 代次只落后一轮后台获取时放行：写入在 remoteWrite/remoteBridgeWriteResult 里先等它结束再换代次。
  if (generation !== session.generation && !behindBackgroundFetch(session.key, generation)) {
    throw remoteError("stale", "远端仓库已有变化，请刷新后重试。", session.generation);
  }
  return session;
}

function bridgePayload(value: unknown, op: string): BridgePayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw remoteError("remote_protocol", "远端返回的数据无效（" + op + "）。");
  }
  return value as BridgePayload;
}

/** 取结果里的那个 DTO 字段；缺字段说明协议不对，不能当成空结果。 */
function bridgeField<T>(result: BridgePayload, name: string): T {
  const value = result[name];
  if (value === undefined || value === null) {
    throw remoteError("remote_protocol", "远端返回的数据缺少 " + name + " 字段。");
  }
  return value as T;
}

async function remoteFileRead<T extends { generation: number }>(
  session: RemoteRepositorySession,
  op: RemoteCallOp,
  field: string,
  fields: BridgePayload,
  requestId?: number,
): Promise<T> {
  const result = await remoteBridgeRead(session, op, fields, requestId);
  if (result.repo !== session.repo) {
    throw remoteError("remote_protocol", "远端文件响应缺少当前工作树标识。");
  }
  return { ...bridgeField<T>(result, field), generation: session.generation };
}

function remoteDocumentSource(session: RemoteRepositorySession, source: DocumentSource): DocumentSource {
  if (source.repository && source.repository !== session.key) {
    throw remoteError("document_repository", "文档来源属于另一棵工作树。");
  }
  return { ...source, repository: session.repo };
}

const REMOTE_TERMINAL_PREFIX = "ssh-terminal:";
const rawTerminalId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value);

function remoteTerminalId(session: RemoteRepositorySession, id: string): string {
  return `${REMOTE_TERMINAL_PREFIX}${remoteConnectionKey(session)}:${id}`;
}

function terminalRoute(id: string): { session: RemoteRepositorySession; raw: string } | null {
  if (!id.startsWith(REMOTE_TERMINAL_PREFIX)) return null;
  const [connection, raw, ...rest] = id.slice(REMOTE_TERMINAL_PREFIX.length).split(":");
  const session = [...remoteSessions.values()].find((current) => remoteConnectionKey(current) === connection);
  if (!session || session.disconnected || !rawTerminalId(raw) || rest.length || !session.terminals.has(raw)) {
    throw remoteError("terminal_closed", "远端终端已失效；请重新连接仓库后新建终端。");
  }
  return { session, raw };
}

function bindRemoteTerminal(session: RemoteRepositorySession, snapshot: TerminalSnapshot): TerminalSnapshot {
  if (!snapshot || !rawTerminalId(snapshot.sessionId) || snapshot.repoPath !== session.repo) {
    throw remoteError("remote_protocol", "远端终端归属无法核对。");
  }
  session.terminals.add(snapshot.sessionId);
  return { ...snapshot, sessionId: remoteTerminalId(session, snapshot.sessionId), repoPath: session.key };
}

async function remoteTerminalCall(
  session: RemoteRepositorySession,
  op: RemoteTerminalOp,
  fields: BridgePayload = {},
): Promise<BridgePayload> {
  if (session.disconnected) throw remoteError("remote_disconnected", "远端终端连接已断开。请重新连接后新建终端。");
  const connection = session.connection;
  try {
    const payload = bridgePayload(await remoteWorktreePort.call({ sessionId: session.sessionId, op, fields }), op);
    checkRemoteResponse(session);
    if (payload.repo !== session.repo) {
      throw remoteError("target_changed", "远端终端不属于已打开的工作树。");
    }
    return payload;
  } catch (error) {
    const failure = normalizeError(error);
    if (DISCONNECT_CODES.has(failure.code) && remoteSessions.get(session.key) === session) {
      markRemoteDisconnected(session, failure.code, connection);
    }
    throw failure;
  }
}

function publishRemoteEvent(name: string, detail: object): void {
  if (name === "repo-changed") {
    const change = detail as { path?: unknown; generation?: unknown; degraded?: unknown };
    if (typeof change.path === "string" && typeof change.generation === "number") {
      noteRepoChangedForBackgroundFetch(change.path, change.generation, change.degraded === true);
    }
  }
  remoteEvents.dispatchEvent(new CustomEvent(name, { detail }));
}

async function readRemoteEvents(session: RemoteRepositorySession): Promise<void> {
  const connection = session.connection;
  const current = () => remoteSessions.get(session.key) === session && session.connection === connection;
  const chunks = new Map<string, { seq: number; parts: number; chunks: string[] }>();
  let changeSeq = 0;
  const resync = (raw: string) => publishRemoteEvent(TERMINAL_OUTPUT_EVENT, {
    sessionId: remoteTerminalId(session, raw), seq: 0, data: "", replay: true,
  });
  try {
    while (current() && !session.disconnected) {
      const batch = await remoteWorktreePort.events(session.sessionId);
      if (!current() || session.disconnected || batch.replaced) return;
      let changed = batch.overflow;
      if (batch.overflow) {
        chunks.clear();
        session.terminals.forEach(resync);
      }
      for (const event of batch.events) {
        if (event.repo !== session.repo || typeof event.seq !== "number" || !Number.isSafeInteger(event.seq)) continue;
        const seq = event.seq;
        if (event.event === "change" && seq > changeSeq) {
          changeSeq = seq;
          // 后台获取自己写入的远程跟踪引用：不推进会话代次，也不发 repo-changed。
          if (!remoteChangeOwnedByBackgroundFetch(session.key, event)) changed = true;
        }
        const raw = event.sessionId;
        if (!rawTerminalId(raw) || !session.terminals.has(raw)) continue;
        const sessionId = remoteTerminalId(session, raw);
        if (event.event === "terminalExit" && typeof event.exitCode === "number") {
          chunks.delete(raw);
          publishRemoteEvent(TERMINAL_EXIT_EVENT, {
            sessionId, seq, exitCode: event.exitCode,
            signal: typeof event.signal === "string" ? event.signal : null,
          });
        } else if (event.event === "terminalOutput") {
          const { part, parts, data } = event;
          if (typeof part !== "number" || typeof parts !== "number" || typeof data !== "string"
              || !Number.isInteger(part) || !Number.isInteger(parts) || parts < 1 || parts > 32
              || part < 0 || part >= parts || data.length > 64 * 1024) continue;
          if (part === 0) chunks.set(raw, { seq, parts, chunks: [] });
          const frame = chunks.get(raw);
          if (!frame || frame.seq !== seq || frame.parts !== parts || frame.chunks.length !== part) {
            chunks.delete(raw);
            resync(raw);
            continue;
          }
          frame.chunks.push(data);
          if (frame.chunks.length === parts) {
            chunks.delete(raw);
            publishRemoteEvent(TERMINAL_OUTPUT_EVENT, { sessionId, seq, data: frame.chunks.join("") });
          }
        }
      }
      if (batch.disconnected) {
        markRemoteDisconnected(session, "remote_disconnected", connection);
        return;
      }
      if (changed) {
        session.generation = ++remoteGeneration;
        session.diffs = newRemoteDiffCache();
        publishRemoteEvent("repo-changed", { path: session.key, generation: session.generation, degraded: false });
      }
    }
  } catch (error) {
    if (!current() || session.disconnected) return;
    const code = normalizeError(error).code;
    if (DISCONNECT_CODES.has(code)) {
      markRemoteDisconnected(session, code, connection);
      return;
    }
    session.latest = { ...session.latest, watchDegraded: true };
    publishRemoteEvent("repo-changed", { path: session.key, generation: session.generation, degraded: true });
  }
}

/**
 * 只读 op：字段直通，结果原样带回。
 *
 * 不带 generation：代次只用于写入的新旧核对，只读入口按 v2 的字段表也不收它；
 * 多带一个字段会让远端把整条请求判成无效，读不到东西。
 */
async function remoteBridgeRead(
  session: RemoteRepositorySession,
  op: RemoteCallOp,
  fields: BridgePayload = {},
  readId?: number,
): Promise<BridgePayload> {
  const generation = session.generation;
  const connection = session.connection;
  let result: unknown;
  try {
    result = await remoteWorktreePort.call({
      sessionId: session.sessionId,
      op,
      fields,
      ...(readId === undefined ? {} : { readId }),
    });
  } catch (error) {
    checkRemoteResponse(session, generation);
    const failure = normalizeError(error);
    if (DISCONNECT_CODES.has(failure.code)) markRemoteDisconnected(session, failure.code, connection);
    throw failure;
  }
  checkRemoteResponse(session, generation);
  const payload = bridgePayload(result, op);
  if (payload.repo !== undefined && payload.repo !== session.repo) {
    throw remoteError("target_changed", "远端返回了另一棵工作树的数据。");
  }
  return payload;
}

/**
 * 写入 op：与 write 共用同一套待确认语义。
 *
 * 远端只回「有没有生效」与新状态，具体 DTO 由调用方再读一次；没有回执时按结果未知处理，
 * 记一条待确认把写入关掉（operationId 只有远端有，重新打开时由持久记录带回）。
 */
async function remoteBridgeWrite(
  session: RemoteRepositorySession,
  generation: number,
  op: RemoteWriteOp,
  fields: BridgePayload = {},
  options: { background?: boolean } = {},
): Promise<RemoteWorktreeSnapshot> {
  return (await remoteBridgeWriteResult(session, generation, op, fields, options)).snapshot;
}

async function remoteBridgeWriteResult(
  session: RemoteRepositorySession,
  generation: number,
  op: RemoteWriteOp,
  fields: BridgePayload,
  options: { background?: boolean } = {},
): Promise<Extract<RemoteWriteResult, { state: "completed" }>> {
  // 没有在途的后台获取时不让出事件循环：pending 与原来一样同步占上，后台获取据此跳过。
  if (!options.background) {
    const remap = !BACKGROUND_FETCH_NO_REMAP_REMOTE.has(op) && !(op === "branchCreate" && fields.start != null);
    generation = backgroundFetchInFlight(session.key)
      ? await yieldToBackgroundFetch(session.key, generation, remap)
      : remapAfterBackgroundFetch(session.key, generation, remap);
  }
  if (session.disconnected) {
    throw remoteError("remote_disconnected", "远端连接已断开，本次写入没有发送。");
  }
  if (generation !== session.generation) {
    throw remoteError("stale", "远端仓库已有变化，请刷新后重试。", session.generation);
  }
  if (session.pending) {
    throw remoteError(
      "write_pending",
      "上一次远端操作的结果还没有核对，重新连接核对后才能再写入。",
      session.generation,
    );
  }
  session.pending = { operationId: "", op };
  noteRemoteState();
  let result: RemoteWriteResult;
  try {
    // 状态令牌由原生桥接从最近一次 status/diff 刷新里带上；这里给的是同一个数值代次，
    // 后端只在能解析成 u64 时才把它转成数字 generation 发给 v2 远端。
    result = (await remoteWorktreePort.call({
      sessionId: session.sessionId,
      op,
      fields,
      generation: session.token,
    })) as RemoteWriteResult;
  } catch (error) {
    checkRemoteResponse(session);
    const failure = normalizeError(error);
    if (BRIDGE_DEFINITIVE_CODES.has(failure.code)) {
      session.pending = null;
      noteRemoteState();
      throw failure;
    }
    throw remoteError(
      "write_pending",
      failure.message || "远端操作结果待确认，重新连接后会先核对这次操作的结果。",
      session.generation,
    );
  }
  await settleRemoteWrite(session, result, op);
  if (result.state !== "completed") {
    throw remoteError("remote_protocol", "远端写入回执格式无效。");
  }
  return result;
}

/**
 * 后台获取（SSH 远端）：走 agent 的 fetch 写入，核对时间与过期标记由状态快照带回
 * （remoteCheckedAtMs/remoteCheckStale），remoteStatus 原样透传。
 *
 * 结果落定规则：agent 明确失败时 settleRemoteWrite 已清掉 pending；agent 回「未知」但给了
 * 操作 ID 时立即按 ID 查一次回执，回执说已完成或未生效都就此落定。只有连回执也拿不到
 * （传输中断、没有操作 ID）时才保留 pending，等重新打开或重连核对；错误码 write_pending
 * 不是跳过码，调度器会把它标在同步按钮上，而不是静默挡住后面的写入。
 */
async function remoteBackgroundFetch(session: RemoteRepositorySession, generation: number): Promise<StatusSnapshot> {
  try {
    const snapshot = await remoteBridgeWrite(session, generation, "fetch", { background: true }, { background: true });
    return remoteStatus(snapshot, session.generation);
  } catch (error) {
    const failure = normalizeError(error);
    if (failure.code !== "write_pending" || !session.pending) throw failure;
    if (session.pending.operationId && !session.disconnected && remoteSessions.get(session.key) === session) {
      let recovered: RemoteWorktreeSnapshot | null = null;
      try {
        recovered = await recoverRemoteWrite(session);
      } catch (recoverError) {
        // 回执确认未生效：pending 已清，如实报失败；仍是未知则落到下面的说明。
        const recoverFailure = normalizeError(recoverError);
        if (recoverFailure.code !== "write_pending" || !session.pending) throw recoverFailure;
      }
      if (recovered) return remoteStatus(recovered, session.generation);
    }
    throw remoteError(
      "write_pending",
      "后台获取的结果没有确认（连接中断或没有回执）。远端写入已暂停，重新连接后会先核对结果。",
      session.generation,
    );
  }
}

/**
 * 带一次性凭据的远端同步写入：完成时把远端凭据助手的保存说明（credentialNote）一并带回，
 * 界面据此如实说明是否已保存。没有凭据时与 remoteBridgeWrite 相同。
 */
async function remoteSyncWrite(
  session: RemoteRepositorySession,
  generation: number,
  op: RemoteWriteOp,
  fields: BridgePayload,
): Promise<{ snapshot: RemoteWorktreeSnapshot; credentialNote?: string }> {
  const result = await remoteBridgeWriteResult(session, generation, op, fields);
  const note = (result as { credentialNote?: unknown }).credentialNote;
  return typeof note === "string" && note ? { snapshot: result.snapshot, credentialNote: note } : { snapshot: result.snapshot };
}

function withCredentialNote(status: StatusSnapshot, note: string | undefined): StatusSnapshot {
  return note ? { ...status, credentialNote: note } : status;
}

async function remoteGitPreview<T extends { generation: number; snapshot: StatusSnapshot }>(
  session: RemoteRepositorySession,
  op: RemoteCallOp,
  field: string,
  args: BridgePayload,
): Promise<T> {
  const value = bridgeField<T>(await remoteBridgeRead(session, op, args), field);
  const generation = session.generation;
  return { ...value, generation, snapshot: { ...value.snapshot, generation } };
}

async function remoteGitResult<T extends { generation: number; snapshot: StatusSnapshot }>(
  session: RemoteRepositorySession,
  generation: number,
  op: RemoteWriteOp,
  field: string,
  args: BridgePayload,
): Promise<T> {
  const result = await remoteBridgeWriteResult(session, generation, op, args);
  const value = bridgeField<T>(result, field);
  return { ...value, generation: session.generation, snapshot: remoteStatus(result.snapshot, session.generation) };
}

async function remoteDeleteEntries(path: string, relatives: string[], permanent: boolean, generation: number): Promise<BatchDeleteResult> {
  const session = remoteBridgeSession(path, generation);
  const result = await remoteBridgeWriteResult(session, generation, "deleteEntries", { relatives, permanent });
  const deletion = result.delete;
  if (!deletion || !Array.isArray(deletion.deleted) || !Array.isArray(deletion.skipped) || !Array.isArray(deletion.failures)) {
    throw remoteError("remote_protocol", "已核对远端操作，未收到删除明细。请刷新工作树查看结果。");
  }
  return { ...deletion, snapshot: remoteStatus(result.snapshot, session.generation) };
}

/**
 * 写入之后的分支状态：远端回执只有新状态，分支列表要再读一次。
 * 代次换成本会话的数值代次，旧响应比较与其它仓库一致。
 */
async function remoteBranchStateOf(
  session: RemoteRepositorySession,
  snapshot: RemoteWorktreeSnapshot,
): Promise<BranchState> {
  const result = await remoteBridgeRead(session, "branchState");
  const state = bridgeField<BranchState>(result, "branchState");
  return { ...state, generation: session.generation, snapshot: remoteStatus(snapshot, session.generation) };
}

async function remoteTagStateOf(
  session: RemoteRepositorySession,
  snapshot: RemoteWorktreeSnapshot,
): Promise<TagState> {
  const result = await remoteBridgeRead(session, "tagState");
  const state = bridgeField<TagState>(result, "tags");
  return { ...state, generation: session.generation, snapshot: remoteStatus(snapshot, session.generation) };
}

async function remoteRemoteStateOf(
  session: RemoteRepositorySession,
  snapshot: RemoteWorktreeSnapshot,
): Promise<RemoteState> {
  const result = await remoteBridgeRead(session, "remoteState");
  const state = bridgeField<RemoteState>(result, "remote");
  return { ...state, generation: session.generation, snapshot: remoteStatus(snapshot, session.generation) };
}

async function remoteStashStateOf(
  session: RemoteRepositorySession,
  snapshot: RemoteWorktreeSnapshot,
  includeUntracked: boolean,
  options?: StashExtraOptions,
): Promise<StashState> {
  const result = await remoteBridgeRead(session, "stashState", {
    includeUntracked,
    ...stashOptionsPayload(options),
  });
  const state = bridgeField<StashState>(result, "stash");
  return { ...state, generation: session.generation, snapshot: remoteStatus(snapshot, session.generation) };
}

async function remoteMergeSessionOf(
  session: RemoteRepositorySession,
  snapshot: RemoteWorktreeSnapshot,
): Promise<MergeSession> {
  const result = await remoteBridgeRead(session, "mergeSession");
  const state = bridgeField<MergeSession>(result, "merge");
  return { ...state, generation: session.generation, snapshot: remoteStatus(snapshot, session.generation) };
}


async function remoteStageMany(
  path: string,
  paths: string[],
  generation: number,
  op: "stage" | "unstage",
): Promise<StatusSnapshot> {
  const session = remoteBridgeSession(path, generation);
  const snapshot = paths.length === 0 ? session.latest : await remoteBridgeWrite(session, generation, op, { paths });
  return remoteStatus(snapshot, session.generation);
}

async function closeAllRemoteSessions(): Promise<void> {
  remoteOpenEpoch += 1;
  for (const session of [...remoteSessions.values()]) {
    await closeRemoteSession(session, "cancelled");
  }
}

export async function closeRemoteRepository(key: string): Promise<void> {
  const session = remoteSessions.get(key);
  if (!session) return;
  await closeRemoteSession(session, "cancelled");
}

/** 按路径调用附属工作区删除时的说明：SSH 工作区要由所属仓库的会话核对删除预览。 */
const LINKED_WORKTREE_ANCHOR_REASON = "请在所属 SSH 仓库核对这棵工作区的删除预览。";

export interface LinkedWorktreeRemoval {
  target: string;
  token: string;
  branch: string | null;
  head: string | null;
}

function sameRemoteWorktreePath(left: string, right: string): boolean {
  const normalizeDrive = (path: string) => /^[a-z]:[\\/]/i.test(path)
    ? path[0].toUpperCase() + path.slice(1).replace(/\\/g, "/")
    : path;
  return normalizeDrive(left) === normalizeDrive(right);
}

async function linkedWorktreeHeads(anchor: string, paths: string[]): Promise<RepoHead[]> {
  const session = remoteSession(anchor);
  const overview = bridgeField<WorktreeOverview>(await remoteBridgeRead(session, "worktrees"), "worktrees");
  return paths.flatMap((path) => {
    const item = overview.items.find((row) => sameRemoteWorktreePath(row.path, path));
    return item ? [{ path, branch: item.branch, detached: item.detached, missing: item.missing,
      worktree: item.linked, mainPath: item.mainPath }] : [];
  });
}

async function linkedWorktreeOverview(anchor: string): Promise<WorktreeOverview> {
  const session = remoteSession(anchor);
  const overview = bridgeField<WorktreeOverview>(await remoteBridgeRead(session, "worktrees"), "worktrees");
  return { ...overview, items: overview.items.map((item) => ({
    ...item,
    path: remoteRepositoryKey(session.hostId, item.path),
    mainPath: item.mainPath === null ? null : remoteRepositoryKey(session.hostId, item.mainPath),
  })) };
}

async function previewLinkedWorktreeRemoval(anchor: string, target: string, generation: number): Promise<LinkedWorktreeRemoval> {
  const session = remoteBridgeSession(anchor, generation);
  const read = () => remoteBridgeRead(session, "worktreeRemovalPreview", { target });
  let result;
  try {
    result = await read();
  } catch (error) {
    // A watcher refresh can advance the anchor while the peer reads the sibling.
    if (normalizeError(error).code !== "stale") throw error;
    checkRemoteResponse(session);
    result = await read();
  }
  const preview = bridgeField<LinkedWorktreeRemoval>(result, "preview");
  if (!sameRemoteWorktreePath(preview.target, target) || !/^[a-f0-9]{64}$/.test(preview.token)) {
    throw remoteError("remote_protocol", "远端返回了另一棵工作区的删除预览。");
  }
  return preview;
}

async function removeLinkedWorktree(anchor: string, preview: LinkedWorktreeRemoval, force: boolean, generation: number): Promise<StatusSnapshot> {
  const session = remoteBridgeSession(anchor, generation);
  const snapshot = await remoteBridgeWrite(session, generation, "worktreeRemoveTarget", {
    target: preview.target, targetToken: preview.token, force,
  });
  return remoteStatus(snapshot, session.generation);
}

/** 删除前的分支预览：由所属仓库的会话读取同一仓库另一棵附属工作区检出的分支与同名远程分支。 */
async function linkedWorktreeBranchPlan(anchor: string, target: string): Promise<WorktreeBranchPlan> {
  const session = remoteSession(anchor);
  const result = await remoteBridgeRead(session, "worktreeBranchPlan", { target });
  if (typeof result.target !== "string" || !sameRemoteWorktreePath(result.target, target)) {
    throw remoteError("remote_protocol", "远端返回了另一棵工作区的分支预览。");
  }
  return bridgeField<WorktreeBranchPlan>(result, "plan");
}

/** 远端「删除工作区并删分支」的结果：分支各步骤的成败与删除后的状态。最近列表由后端同步移除。 */
export interface LinkedWorktreeRemovalOutcome {
  removal: Omit<WorktreeRemoval, "recent">;
  snapshot: StatusSnapshot;
}

async function removeLinkedWorktreeWithBranches(
  anchor: string,
  preview: LinkedWorktreeRemoval,
  force: boolean,
  deleteBranch: boolean,
  deleteRemote: boolean,
  generation: number,
): Promise<LinkedWorktreeRemovalOutcome> {
  const session = remoteBridgeSession(anchor, generation);
  const result = await remoteBridgeWriteResult(session, generation, "worktreeRemoveWithBranches", {
    target: preview.target, targetToken: preview.token, force, deleteBranch, deleteRemote,
  });
  const removal = bridgeField<Omit<WorktreeRemoval, "recent">>(result, "removal");
  return { removal, snapshot: remoteStatus(result.snapshot, session.generation) };
}

async function openLinkedWorktree(anchor: string, target: string, feedback?: RemoteOpenFeedback): Promise<OpenedRepository> {
  const session = remoteSession(anchor);
  const overview = bridgeField<WorktreeOverview>(await remoteBridgeRead(session, "worktrees"), "worktrees");
  const worktree = overview.items.find((item) => !item.missing && sameRemoteWorktreePath(item.path, target));
  if (!worktree) throw remoteError("target_changed", "选中的路径已不在远端仓库的工作区列表中。");
  const result = await openRemote(
    { kind: "ssh", hostId: session.hostId, hostRevision: session.hostRevision, path: worktree.path },
    { ...feedback, projectHostId: session.projectHostId },
  );
  if (result.kind !== "opened") throw remoteError("remote_install_required", "请在打开远端仓库时确认升级组件。");
  return result.repository;
}

async function openRemoteProjectRepository(key: string, workspaceHostId: string, feedback?: RemoteOpenFeedback): Promise<OpenedRepository> {
  const location = parseRemoteRepositoryKey(key);
  if (!location) throw remoteError("invalid_path", "项目里的 SSH 仓库位置无效。");
  const target = (await remoteTargets()).find((host) => host.targetId === location.hostId && !host.unavailableReason);
  if (!target) throw remoteError("target_unavailable", "项目绑定的 SSH 主机不可用。");
  const result = await openRemote(
    { kind: "ssh", hostId: location.hostId, hostRevision: target.targetRevision, path: location.path },
    { ...feedback, projectHostId: workspaceHostId },
  );
  if (result.kind !== "opened") throw remoteError("remote_install_required", "请确认安装或升级 SSH 主机的组件。");
  return result.repository;
}

async function openRemoteFileCopy(path: string, relative: string, generation: number, reveal: boolean) {
  const session = remoteBridgeSession(path, generation);
  await invoke<void>("remote_worktree_file_copy", {
    request: { sessionId: session.sessionId, generation: session.token, relative, reveal },
  });
}

async function remoteProjectCandidates(path: string, selection: { root: string } | { paths: string[] }, requestId: number) {
  const session = remoteSession(path);
  const result = await remoteBridgeRead(session, "projectCandidates", selection, requestId);
  if (result.repo !== session.repo) throw remoteError("remote_protocol", "远端仓库候选属于另一工作区会话。");
  return bridgeField<WorkspaceDiscovery>(result, "discovery");
}

async function cancelRemoteProjectCandidates(path: string, requestId: number) {
  const session = remoteSession(path);
  await remoteWorktreePort.cancelReads(session.sessionId, requestId);
}

/**
 * 项目同步不接管当前仓库、审查来源、终端或草稿。已打开的位置复用原会话的
 * 写入保护；其他位置仅在显式请求时开启短期连接，仍经原生 journal 核对写入。
 */
async function projectBatchSession(path: string, projectHostId?: string): Promise<BatchSyncSession> {
  if (!isRemoteRepositoryKey(path)) {
    return {
      overview: (id) => apiBase.worktreeOverview([path], id),
      preview: (fetch, requestId) => invoke<BatchSyncPreview>("batch_sync_preview", { path, fetch, requestId }),
      apply: async (fetch, { generation, token }, requestId) => {
        await invoke<StatusSnapshot>("batch_sync_apply", { path, fetch, token, generation, requestId });
      },
      close: async () => {},
    };
  }
  const location = parseRemoteRepositoryKey(path);
  if (!location || !projectHostId) throw remoteError("invalid_path", "SSH 位置没有绑定项目主机。");
  const current = remoteSessions.get(path);
  const unsupported = () => remoteError("remote_unsupported", "SSH 组件不支持批量同步，请升级或进入单仓处理。");
  const check = (caps: string[] | undefined) => {
    if (!caps?.includes("batchSyncPreview") || !caps.includes("batchSyncApply")) throw unsupported();
  };
  const verify = (fetch: boolean, plan: BatchSyncPreview, after: RemoteWorktreeSnapshot) => {
    if (!fetch && (after?.head !== plan.targetOid || after?.branch !== plan.branch)) {
      throw remoteError("batch_unverified", "快进后仓库又有变化，请进入单仓确认。");
    }
  };
  if (current) {
    if (current.disconnected) throw remoteError("remote_disconnected", "SSH 连接已断开，请重新连接。");
    if (current.projectHostId !== projectHostId) throw remoteError("target_changed", "SSH 主机绑定已经变化。");
    const generation = current.generation;
    return {
      overview: () => linkedWorktreeOverview(path),
      preview: async (fetch) => {
        check(current.capabilities);
        if (current.pending) throw remoteError("write_pending", "上一次 SSH 写入待核对，请先打开该仓库。");
        checkRemoteResponse(current, generation);
        const result = await remoteBridgeRead(current, "batchSyncPreview", { fetch });
        return bridgeField<BatchSyncPreview>(result, "batchSyncPreview");
      },
      apply: async (fetch, plan) => {
        checkRemoteResponse(current, generation);
        verify(fetch, plan, await remoteBridgeWrite(current, generation, "batchSyncApply", { fetch, previewToken: plan.token }));
      },
      close: async () => {},
    };
  }
  const target = (await remoteTargets()).find((item) => item.targetId === location.hostId && !item.unavailableReason);
  if (!target) throw remoteError("target_unavailable", "项目绑定的 SSH 主机不可用。");
  const opened = await remoteWorktreePort.open({
    requestId: newOperationId(), targetId: target.targetId, targetRevision: target.targetRevision,
    path: location.path, allowInstall: false, projectHostId, projectBatch: true,
  }, () => {});
  if (opened.kind !== "open") throw unsupported();
  const { sessionId, snapshot, pendingWrite } = opened;
  let closed = false;
  let submitted = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await remoteWorktreePort.close(sessionId).catch(() => undefined);
  };
  const mismatched = () => remoteError("target_changed", "SSH 连接与项目记录的主机或工作树不符，请重新关联。");
  if (opened.projectHostId !== projectHostId || !sameRemoteWorktreePath(snapshot.root, location.path)) {
    await close();
    throw mismatched();
  }
  async function read<T>(op: "worktrees" | "batchSyncPreview", fields: BridgePayload = {}) {
    if (closed) throw mismatched();
    const result = bridgePayload(await remoteWorktreePort.call({ sessionId, op, fields }), op);
    if (result.repo !== snapshot.repo) throw mismatched();
    return bridgeField<T>(result, op);
  }
  return {
    close,
    overview: async () => {
      const overview = await read<WorktreeOverview>("worktrees");
      return { ...overview, items: overview.items.map((item) => ({
        ...item,
        path: remoteRepositoryKey(location.hostId, item.path),
        mainPath: item.mainPath && remoteRepositoryKey(location.hostId, item.mainPath),
      })) };
    },
    preview: (fetch) => {
      check(opened.capabilities);
      if (pendingWrite) throw remoteError("write_pending", "上一次 SSH 写入待核对，请先打开该仓库。");
      return read<BatchSyncPreview>("batchSyncPreview", { fetch });
    },
    apply: async (fetch, plan) => {
      check(opened.capabilities);
      if (closed || remoteSessions.has(path) || pendingWrite) throw mismatched();
      if (submitted) throw remoteError("write_pending", "写入已经发送，请先核对结果。");
      submitted = true;
      let response: RemoteWriteResult;
      try {
        response = await remoteWorktreePort.call({
          sessionId, op: "batchSyncApply", generation: snapshot.generation,
          fields: { fetch, previewToken: plan.token },
        }) as RemoteWriteResult;
      } catch (error) {
        const failure = normalizeError(error);
        if (BRIDGE_DEFINITIVE_CODES.has(failure.code)) throw failure;
        throw remoteError("write_pending", "SSH 写入回执中断，请先进入单仓核对。");
      }
      if (response.state === "completed") return verify(fetch, plan, response.snapshot);
      if (response.state === "failed") throw remoteError(response.code ?? "remote_failed", response.message);
      throw remoteError("write_pending", "远端写入结果待核对，请先进入单仓确认。");
    },
  };
}

const apiExtras = {
  projectBatchSession,
  openRemoteBrowse,
  listRemoteDirectory,
  closeRemoteBrowse,
  openRemoteFileCopy,
  remoteProjectCandidates,
  cancelRemoteProjectCandidates,
  remoteTargets,
  openRemoteRepository,
  reconnectRemoteRepository,
  cancelRemoteReconnect,
  remoteReturnReview,
  remoteRepositoryState,
  saveRemoteReviewProgress,
  retryRemotePush,
  onRemoteStateChange,
  closeRemoteRepository,
  linkedWorktreeHeads,
  linkedWorktreeOverview,
  previewLinkedWorktreeRemoval,
  removeLinkedWorktree,
  linkedWorktreeBranchPlan,
  removeLinkedWorktreeWithBranches,
  openLinkedWorktree,
  openRemoteProjectRepository,
};

function preparedChangeSource(prepared?: ChangeRequestPrepare) {
  if (!prepared || prepared.status !== "ready") {
    throw remoteError("change_request_stale", "请重新打开创建 MR/PR 的页面并核对远程仓库。");
  }
  const { provider, host, repository, repositoryWeb, sourceBranch, gitlabInstance } = prepared;
  return { provider, host, repository, repositoryWeb, sourceBranch, ...(gitlabInstance && { gitlabInstance }) };
}

async function remoteChangeRequest<T>(session: RemoteRepositorySession, fields: BridgePayload): Promise<T> {
  return invoke<T>("remote_change_request", {
    request: { sessionId: session.sessionId, generation: session.token, ...fields },
  });
}

const remoteOverrides: Record<string, unknown> = {
  async getSettings(): Promise<SettingsDto> {
    const settings = await apiBase.getSettings();
    return { ...settings, recent: recentWithRemote(settings.recent, settings.remoteRecent) };
  },
  /** R5：自动链接规则仅存本机 `state.json`（按仓库键分区，含 `ssh://` 远端键），绝不走远端 Git。 */
  setRepoAutolinks(repoKey: string, rules: AutolinkRule[]): Promise<AutolinkRule[]> {
    return apiBase.setRepoAutolinks(repoKey, rules);
  },
  async ignorePath(path: string, pattern: string, local: boolean, generation: number, requestId: number): Promise<IgnoreOutcome> {
    if (!isRemoteRepositoryKey(path)) return apiBase.ignorePath(path, pattern, local, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeWriteResult(session, generation, "ignorePath", { pattern, local });
    if (typeof result.ignore?.note !== "string") {
      throw remoteError("remote_protocol", "已写入忽略规则，但远端未返回操作说明。");
    }
    return { snapshot: remoteStatus(result.snapshot, session.generation), note: result.ignore.note };
  },

  async prepareChangeRequest(path: string, remote: string | null, generation: number, requestId: number, gitlabInstanceUrl?: string) {
    if (!isRemoteRepositoryKey(path)) return apiBase.prepareChangeRequest(path, remote, generation, requestId, gitlabInstanceUrl);
    const session = remoteBridgeSession(path, generation);
    const prepared = await remoteChangeRequest<ChangeRequestPrepare>(session, { action: "prepare", remote, ...(gitlabInstanceUrl && { gitlabInstanceUrl }) });
    checkRemoteResponse(session, generation);
    return { ...prepared, generation };
  },

  async createChangeRequest(path: string, remote: string, targetBranch: string, title: string, body: string,
    generation: number, requestId: number, prepared?: ChangeRequestPrepare) {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.createChangeRequest(path, remote, targetBranch, title, body, generation, requestId, prepared);
    }
    return remoteChangeRequest<ChangeRequestOutcome>(remoteBridgeSession(path, generation), {
      action: "create", remote, targetBranch, title, body, expected: preparedChangeSource(prepared),
    });
  },

  async changeRequestDraft(path: string, remote: string, sourceBranch: string, targetBranch: string, generation: number, requestId: number) {
    // 远端组件还没有这项只读能力：远端仓库按「没有提交原料」处理，界面退回按分支名生成。
    if (isRemoteRepositoryKey(path)) return { commits: [], truncated: false } satisfies ChangeRequestDraft;
    return apiBase.changeRequestDraft(path, remote, sourceBranch, targetBranch, generation, requestId);
  },

  async openChangeRequestWeb(path: string, remote: string, targetBranch: string, title: string, body: string,
    generation: number, requestId: number, prepared?: ChangeRequestPrepare) {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.openChangeRequestWeb(path, remote, targetBranch, title, body, generation, requestId, prepared);
    }
    return remoteChangeRequest<ChangeRequestOutcome>(remoteBridgeSession(path, generation), {
      action: "openWeb", remote, targetBranch, title, body, expected: preparedChangeSource(prepared),
    });
  },

  async changeRequestTokenStatus(path: string, remote: string, generation: number, requestId: number, prepared?: ChangeRequestPrepare) {
    if (!isRemoteRepositoryKey(path)) return apiBase.changeRequestTokenStatus(path, remote, generation, requestId, prepared);
    return remoteChangeRequest<ChangeRequestTokenStatus>(remoteBridgeSession(path, generation), {
      action: "token", remote, expected: preparedChangeSource(prepared), credential: { operation: "status" },
    });
  },

  async setChangeRequestToken(path: string, remote: string, token: string, generation: number, requestId: number, prepared?: ChangeRequestPrepare) {
    if (!isRemoteRepositoryKey(path)) return apiBase.setChangeRequestToken(path, remote, token, generation, requestId, prepared);
    return remoteChangeRequest<ChangeRequestTokenStatus>(remoteBridgeSession(path, generation), {
      action: "token", remote, expected: preparedChangeSource(prepared), credential: { operation: "set", token },
    });
  },

  async deleteChangeRequestToken(path: string, remote: string, generation: number, requestId: number, prepared?: ChangeRequestPrepare) {
    if (!isRemoteRepositoryKey(path)) return apiBase.deleteChangeRequestToken(path, remote, generation, requestId, prepared);
    return remoteChangeRequest<ChangeRequestTokenStatus>(remoteBridgeSession(path, generation), {
      action: "token", remote, expected: preparedChangeSource(prepared), credential: { operation: "delete" },
    });
  },

  async openRepository(path: string, requestId: number, feedback?: RemoteOpenFeedback): Promise<OpenedRepository> {
    if (!isRemoteRepositoryKey(path)) {
      const repository = await apiBase.openRepository(path, requestId);
      // 确认切到本机仓库之后才结束远端会话：一条连接只服务一个当前仓库，
      // 但打开失败时当前远端仓库必须原样留着，不能替用户把它结束掉。
      await closeAllRemoteSessions();
      return repository;
    }
    const parsed = parseRemoteRepositoryKey(path);
    if (!parsed) throw remoteError("invalid_path", "远端仓库地址无效。");
    const targets = await remoteTargets();
    const target = targets.find((item) => item.targetId === parsed.hostId);
    if (!target) throw remoteError("target_changed", "这台 SSH 主机已不在主机簿里，请重新选择主机。");
    if (target.unavailableReason) throw remoteError("target_unavailable", target.unavailableReason);
    const previous = remoteSessions.get(path);
    const outcome = await openRemote({
      kind: "ssh",
      hostId: target.targetId,
      hostRevision: target.targetRevision,
      path: parsed.path,
    }, { ...feedback, ...(previous?.reviewId ? { reviewId: previous.reviewId, baseline: previous.baseline } : {}) });
    if (outcome.kind !== "opened") {
      throw remoteError(
        "remote_install_required",
        "这台主机还没有可用的 Twiglane 远端组件，请在“打开远端仓库”里确认安装后再打开。",
      );
    }
    return outcome.repository;
  },

  async addRepository(path: string, requestId: number): Promise<OpenedRepository> {
    // 和 openRepository 一样：加成功就是要切换，成功后再结束远端会话；失败不动它。
    const repository = await apiBase.addRepository(path, requestId);
    await closeAllRemoteSessions();
    return repository;
  },

  async refreshStatus(path: string, generation: number, requestId: number): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.refreshStatus(path, generation, requestId);
    const session = remoteSession(path);
    const snapshot = await remoteStatusOf(session);
    return remoteStatus(snapshot, session.generation);
  },

  async repositoryDirectory(path: string, relative: string, includeIgnored: boolean, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryDirectory(path, relative, includeIgnored, generation, requestId);
    return remoteFileRead<RepositoryDirectory>(remoteBridgeSession(path, generation), "directory", "directory", { relative, includeIgnored }, requestId);
  },

  async repositoryFileContent(path: string, relative: string, offset: number, limit: number | undefined, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryFileContent(path, relative, offset, limit, generation, requestId);
    return remoteFileRead<RepositoryFileContent>(remoteBridgeSession(path, generation), "fileContent", "content", { relative, offset, limit }, requestId);
  },

  async repositoryPathSearch(path: string, query: string, directory: string | null, includeIgnored: boolean, limit: number | undefined, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryPathSearch(path, query, directory, includeIgnored, limit, generation, requestId);
    return remoteFileRead<RepositoryPathSearch>(remoteBridgeSession(path, generation), "pathSearch", "search", { query, directory, includeIgnored, limit }, requestId);
  },

  async repositoryContentSearch(path: string, query: string, scope: RepositorySearchScope, includeIgnored: boolean, limit: number | undefined, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryContentSearch(path, query, scope, includeIgnored, limit, generation, requestId);
    return remoteFileRead<RepositoryContentSearch>(remoteBridgeSession(path, generation), "contentSearch", "search", { query, scope, includeIgnored, limit }, requestId);
  },

  async filePreview(path: string, source: PreviewSource, generation: number, download = false) {
    if (!isRemoteRepositoryKey(path)) return apiBase.filePreview(path, source, generation, download);
    return remoteFileRead<FilePreview>(remoteBridgeSession(path, generation), "filePreview", "preview", { source, download });
  },

  async repositoryDocument(path: string, source: DocumentSource, generation: number, requestId: number, mode: "document" | "source" = "document", offset = 0, limit?: number, expectedVersion: string | null = null) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryDocument(path, source, generation, requestId, mode, offset, limit, expectedVersion);
    const session = remoteBridgeSession(path, generation);
    const document = await remoteFileRead<RepositoryDocument>(session, "document", "document", {
      source: remoteDocumentSource(session, source), mode, offset, limit, expectedVersion,
    }, requestId);
    if (document.source.repository !== session.repo) {
      throw remoteError("document_repository", "远端文档来源与当前工作树不符。");
    }
    return { ...document, source: { ...document.source, repository: session.key } };
  },

  async documentResource(path: string, source: DocumentSource, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.documentResource(path, source, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteFileRead<FilePreview>(session, "documentResource", "resource", {
      source: remoteDocumentSource(session, source),
    }, requestId);
  },

  async documentRemoteImage(url: string, requestId: number, repository?: string) {
    if (!repository || !isRemoteRepositoryKey(repository)) return apiBase.documentRemoteImage(url, requestId);
    const session = remoteSession(repository);
    if (session.disconnected) throw remoteError("remote_disconnected", "远端仓库已断开，无法读取图片。");
    return bridgeField<FilePreview>(await remoteBridgeRead(session, "documentRemoteImage", { url }, requestId), "image");
  },

  async cancelDocumentResources(requestId: number) {
    await Promise.allSettled([
      apiBase.cancelDocumentResources(requestId),
      ...[...remoteSessions.values()].map((session) => remoteWorktreePort.cancelReads(session.sessionId, requestId)),
    ]);
  },

  async cancelReads() {
    await Promise.all([
      apiBase.cancelReads(),
      ...[...remoteSessions.values()].map((session) => remoteWorktreePort.cancelReads(session.sessionId).catch(() => {})),
    ]);
  },

  async repositoryEditSnapshot(path: string, relative: string, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryEditSnapshot(path, relative, generation, requestId);
    return remoteFileRead<RepositoryEditSnapshot>(remoteBridgeSession(path, generation), "editSnapshot", "edit", { relative }, requestId);
  },

  async repositoryEditSave(path: string, relative: string, expectedDigest: string, content: string, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryEditSave(path, relative, expectedDigest, content, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    let result: Extract<RemoteWriteResult, { state: "completed" }>;
    try {
      result = await remoteBridgeWriteResult(session, generation, "editSave", { path: relative, expectedDigest, content });
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "state_mismatch" && failure.code !== "stale_state") throw error;
      await remoteStatusOf(session);
      throw remoteError("stale", failure.message, session.generation);
    }
    if (!result.edit || result.edit.path !== relative) {
      throw remoteError("remote_protocol", "已确认保存，远端未返回文件版本。请重新读取文件。");
    }
    return { ...result.edit, generation: session.generation };
  },

  async repositoryCreateEntry(path: string, relative: string, kind: "file" | "directory", generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryCreateEntry(path, relative, kind, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteStatus(await remoteBridgeWrite(session, generation, "createEntry", { path: relative, kind }), session.generation);
  },

  async repositoryCopyEntry(path: string, source: string, target: string, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryCopyEntry(path, source, target, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteStatus(await remoteBridgeWrite(session, generation, "copyEntry", { source, target }), session.generation);
  },

  async repositoryMoveEntry(path: string, source: string, target: string, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryMoveEntry(path, source, target, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteStatus(await remoteBridgeWrite(session, generation, "moveEntry", { source, target }), session.generation);
  },

  async repositoryDeleteEntry(path: string, relative: string, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryDeleteEntry(path, relative, generation, requestId);
    const result = await remoteDeleteEntries(path, [relative], false, generation);
    const failed = result.failures[0];
    if (failed) throw remoteError(failed.code, failed.message);
    return result.snapshot;
  },

  async repositoryDeleteEntries(path: string, relatives: string[], permanent: boolean, generation: number, requestId: number) {
    if (!isRemoteRepositoryKey(path)) return apiBase.repositoryDeleteEntries(path, relatives, permanent, generation, requestId);
    return remoteDeleteEntries(path, relatives, permanent, generation);
  },

  async terminalProfiles(path?: string) {
    if (!path || !isRemoteRepositoryKey(path)) return apiBase.terminalProfiles();
    return bridgeField<TerminalProfile[]>(await remoteTerminalCall(remoteSession(path), "terminalProfiles"), "profiles");
  },

  async terminalList(path: string) {
    if (!isRemoteRepositoryKey(path)) return apiBase.terminalList(path);
    const session = remoteSession(path);
    return bridgeField<TerminalSnapshot[]>(await remoteTerminalCall(session, "terminalList"), "sessions")
      .map((snapshot) => bindRemoteTerminal(session, snapshot));
  },

  async terminalCreate(path: string, profile: string | null = null) {
    if (!isRemoteRepositoryKey(path)) return apiBase.terminalCreate(path, profile);
    const session = remoteSession(path);
    return bindRemoteTerminal(session, bridgeField(await remoteTerminalCall(session, "terminalCreate", { profile }), "terminal"));
  },

  async terminalAttach(sessionId: string) {
    const route = terminalRoute(sessionId);
    if (!route) return apiBase.terminalAttach(sessionId);
    return bindRemoteTerminal(route.session, bridgeField(await remoteTerminalCall(route.session, "terminalAttach", { sessionId: route.raw }), "terminal"));
  },

  async terminalRestart(sessionId: string) {
    const route = terminalRoute(sessionId);
    if (!route) return apiBase.terminalRestart(sessionId);
    const data = await remoteTerminalCall(route.session, "terminalRestart", { sessionId: route.raw });
    route.session.terminals.delete(route.raw);
    return bindRemoteTerminal(route.session, bridgeField(data, "terminal"));
  },

  async terminalClose(sessionId: string) {
    const route = terminalRoute(sessionId);
    if (!route) return apiBase.terminalClose(sessionId);
    await remoteTerminalCall(route.session, "terminalClose", { sessionId: route.raw });
    route.session.terminals.delete(route.raw);
  },

  async terminalCloseRepo(repoPath: string) {
    if (!isRemoteRepositoryKey(repoPath)) return apiBase.terminalCloseRepo(repoPath);
    const session = remoteSessions.get(repoPath);
    if (!session) return 0;
    const ids = Array.from(session.terminals);
    let closed = 0;
    for (const raw of ids) {
      await remoteTerminalCall(session, "terminalClose", { sessionId: raw });
      session.terminals.delete(raw);
      closed += 1;
    }
    return closed;
  },

  async terminalWrite(sessionId: string, data: string) {
    const route = terminalRoute(sessionId);
    if (!route) return apiBase.terminalWrite(sessionId, data);
    await remoteTerminalCall(route.session, "terminalInput", { sessionId: route.raw, data });
  },

  async terminalResize(sessionId: string, rows: number, cols: number) {
    const route = terminalRoute(sessionId);
    if (!route) return apiBase.terminalResize(sessionId, rows, cols);
    await remoteTerminalCall(route.session, "terminalResize", { sessionId: route.raw, rows, cols });
  },

  async taskReview(path: string, baseline: string, generation: number, requestId: number): Promise<TaskReview> {
    if (!isRemoteRepositoryKey(path)) return apiBase.taskReview(path, baseline, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "taskReview", { baseline, includeCommits: false });
    const review = bridgeField<TaskReview>(result, "review");
    if (typeof review !== "object" || typeof review.baselineOid !== "string" ||
        typeof review.headOid !== "string" || typeof review.rangeVersion !== "string" ||
        !review.branch || !Array.isArray(review.commits) || !Array.isArray(review.files)) {
      throw remoteError("remote_protocol", "远端任务范围响应格式无效，请重新读取。");
    }
    if (review.baselineOid !== session.baseline || review.baselineOid !== baseline) {
      throw remoteError("invalid_baseline", "这次审查的任务起点已变化。");
    }
    return { ...review, worktree: session.key, generation: session.generation };
  },

  async loadTaskDiff(
    path: string,
    baseline: string,
    head: string,
    relative: string,
    generation: number,
    requestId: number,
    original?: string | null,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<DiffResponse> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.loadTaskDiff, path, baseline, head, relative, generation, requestId, original ?? null, offset, limit, context, asText, diffAlgorithm);
    }
    const session = remoteBridgeSession(path, generation);
    if (baseline !== session.baseline) throw remoteError("invalid_baseline", "这次审查的任务起点已变化。");
    return loadRemoteDiffPage(session, relative, "task", {
      head, original: original || undefined, originalKnown: original === undefined || original === "" ? undefined : true,
      context, asText, ...diffAlgorithmField(diffAlgorithm),
    }, offset, limit);
  },

  async taskReviewToken(
    path: string, baseline: string, head: string, relative: string, generation: number, requestId: number,
  ): Promise<TaskReviewToken> {
    if (!isRemoteRepositoryKey(path)) return apiBase.taskReviewToken(path, baseline, head, relative, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    if (baseline !== session.baseline) throw remoteError("invalid_baseline", "这次审查的任务起点已变化。");
    const result = await remoteBridgeRead(session, "taskReviewToken", { baseline, head, path: relative });
    const token = bridgeField<TaskReviewToken>(result, "token");
    return { ...token, generation: session.generation };
  },

  async loadDiff(
    path: string,
    relative: string,
    staged: boolean,
    generation: number,
    requestId: number,
    original: string | null = null,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<DiffResponse> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.loadDiff, path, relative, staged, generation, requestId, original, offset, limit, context, asText, diffAlgorithm);
    }
    const session = remoteSession(path);
    if (session.disconnected) {
      throw remoteError("remote_disconnected", "远端连接已断开：已读内容保留，新的差异读取不再发送。");
    }
    if (generation !== session.generation) {
      throw remoteError("stale", "远端仓库已有变化，请刷新后重试。", session.generation);
    }
    return loadRemoteDiffPage(session, relative, staged ? "staged" : "unstaged", {
      original: original || undefined, context, asText, ...diffAlgorithmField(diffAlgorithm),
    }, offset, limit);
  },

  async stageFiles(path: string, paths: string[], generation: number, requestId: number): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.stageFiles(path, paths, generation, requestId);
    return remoteStageMany(path, paths, generation, "stage");
  },

  async unstageFiles(path: string, paths: string[], generation: number, requestId: number): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.unstageFiles(path, paths, generation, requestId);
    return remoteStageMany(path, paths, generation, "unstage");
  },

  async commitChanges(
    path: string,
    message: string,
    generation: number,
    requestId: number,
    options?: CommitOptions,
  ): Promise<CommitResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.commitChanges(path, message, generation, requestId, options);
    }
    const session = remoteSession(path);
    const staged = remoteChanges(session.latest.files)
      .filter((file) => file.staged !== "none")
      .map((file) => file.path);
    const action: RemoteWriteAction = isDefaultCommitOptions(options)
      ? { op: "commit", message }
      : { op: "commit", message, options };
    const { snapshot } = await remoteWrite(session, action, generation);
    return {
      oid: snapshot.head ?? "",
      generation: session.generation,
      branch: snapshot.branch ?? "",
      summary: message.split("\n")[0] ?? "",
      files: staged,
      pushed: false,
      snapshot: remoteStatus(snapshot, session.generation),
    };
  },

  async closeRepository(): Promise<void> {
    await closeAllRemoteSessions();
    return apiBase.closeRepository();
  },

  async saveDraft(path: string, message: string): Promise<void> {
    if (!isRemoteRepositoryKey(path)) return apiBase.saveDraft(path, message);
    // 本机草稿库只按本机仓库规范路径保存；远端仓库的草稿留在会话内存里，
    // 换仓库再回来仍然可用，但不会写进本机 state.json。
    const session = remoteSession(path);
    await saveRemotePreference(session, "desktopSaveRemoteDraft", { message });
    session.draft = message;
  },

  /**
   * 新建仓库一定紧接着切换过去：基础命令成功后（确认要切换）才结束远端会话，
   * 否则失败时界面上那个远端仓库会变成一个永远 cancelled 的壳，Cliora 侧还会收到 cancelled。
   */
  async createRepository(path: string, requestId: number): Promise<OpenedRepository> {
    const repository = await apiBase.createRepository(path, requestId);
    await closeAllRemoteSessions();
    return repository;
  },

  /**
   * 克隆**不**在这里结束远端会话：克隆落盘后是否切换由外壳决定（可以点「在后台继续」），
   * 失败更不会切换。真正的关闭发生在外壳确认切换时（App.svelte 的 cloneFinished / cloneRepo
   * 调 closeRemoteRepository），此前当前远端仓库必须保持可用。
   */
  async cloneRepository(
    url: string,
    parent: string,
    name: string,
    requestId: number,
    credential: HttpCredential | null = null,
    recurseSubmodules = false,
  ): Promise<CloneResult> {
    return recurseSubmodules
      ? apiBase.cloneRepository(url, parent, name, requestId, credential, true)
      : apiBase.cloneRepository(url, parent, name, requestId, credential);
  },

  async forgetRecent(path: string): Promise<RecentRepo[]> {
    if (!isRemoteRepositoryKey(path)) return apiBase.forgetRecent(path);
    const location = parseRemoteRepositoryKey(path);
    if (!location) throw remoteError("invalid_path", "远端仓库位置无效。");
    await closeRemoteRepository(path);
    const result = await remoteWorktreePort.call({
      sessionId: "", op: "desktopForgetRemoteRecent", fields: { targetId: location.hostId, path: location.path },
    }) as { recent: RecentRepo[]; remoteRecent: RemoteRecentRepo[] };
    return recentWithRemote(result.recent, result.remoteRecent);
  },

  /* ---------------------------------------------------------------- *
   * 远端桥接：历史
   * ---------------------------------------------------------------- */

  async historyPage(
    path: string,
    query: string,
    offset: number,
    generation: number,
    requestId: number,
    filters?: HistoryFilters,
  ): Promise<HistoryPage> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.historyPage(path, query, offset, generation, requestId, filters);
    }
    const session = remoteBridgeSession(path, generation);
    let result: BridgePayload;
    try {
      result = await remoteBridgeRead(
        session,
        "history",
        {
          query,
          offset,
          ...historyFilterPayload(filters, false),
        },
        requestId,
      );
    } catch (error) {
      // 旧组件不认识 incoming 范围，会把它当成分支名并回 branch_missing；
      // 新组件读 incoming 不校验分支，不会回这个码。翻成「请更新远端组件」，不显示原始错误。
      if (filters?.scope === "incoming" && normalizeError(error).code === "branch_missing") {
        throw remoteError("remote_unsupported", "当前远端组件不能列出将带入的上游提交。请更新远端组件后重试。", session.generation);
      }
      throw error;
    }
    const page = bridgeField<HistoryPage>(result, "page");
    return { ...page, generation: session.generation };
  },

  async fileHistory(
    path: string,
    relative: string,
    offset: number,
    generation: number,
    requestId: number,
    filters?: HistoryFilters,
  ): Promise<FileHistoryPage> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.fileHistory(path, relative, offset, generation, requestId, filters);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "fileHistory", {
      path: relative,
      offset,
      ...historyFilterPayload(filters, true),
    });
    const page = bridgeField<FileHistoryPage>(result, "page");
    return { ...page, generation: session.generation };
  },

  /** 逐行追溯（可选能力）：旧组件没有时后端翻成 remote_unsupported，提示更新远端组件。 */
  async fileBlame(path: string, relative: string, generation: number, requestId: number): Promise<FileBlame> {
    if (!isRemoteRepositoryKey(path)) return apiBase.fileBlame(path, relative, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "fileBlame", { path: relative });
    return { ...bridgeField<FileBlame>(result, "blame"), generation: session.generation };
  },

  async blameView(path: string, relative: string, revision: string | null, generation: number, requestId: number, options?: BlameOptions): Promise<BlameView> {
    if (!isRemoteRepositoryKey(path)) return apiBase.blameView(path, relative, revision, generation, requestId, options);
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { path: relative };
    if (revision) fields.revision = revision;
    if (options) fields.options = { ...options };
    const result = await remoteBridgeRead(session, "blameView", fields);
    const view = bridgeField<BlameView>(result, "blame");
    // 代次在内层 blame 上：换成本会话的数值代次，旧响应比较与其它仓库一致。
    return { ...view, blame: { ...view.blame, generation: session.generation } };
  },

  async commitDetail(
    path: string,
    oid: string,
    parent: string | null,
    generation: number,
    requestId: number,
  ): Promise<CommitDetail> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.commitDetail(path, oid, parent, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "commitDetail", { oid, parent });
    return { ...bridgeField<CommitDetail>(result, "commit"), generation: session.generation };
  },

  async commitFileDiff(
    path: string,
    oid: string,
    parent: string | null,
    relative: string,
    generation: number,
    requestId: number,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<DiffResponse> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.commitFileDiff, path, oid, parent, relative, generation, requestId, offset, limit, context, asText, diffAlgorithm);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "commitDiff", {
      oid,
      parent,
      path: relative,
      offset,
      ...(limit > 0 ? { limit } : {}),
      ...(context === undefined ? {} : { context }),
      ...(asText ? { asText } : {}),
      ...diffAlgorithmField(diffAlgorithm),
    });
    return { ...bridgeField<DiffResponse>(result, "diff"), generation: session.generation };
  },

  async compareFiles(
    path: string,
    base: string | null,
    head: string,
    generation: number,
    requestId: number,
  ): Promise<CompareFiles> {
    if (!isRemoteRepositoryKey(path)) return apiBase.compareFiles(path, base, head, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "compare", { base, head });
    return { ...bridgeField<CompareFiles>(result, "compare"), generation: session.generation };
  },

  async compareFileDiff(
    path: string,
    base: string,
    head: string,
    relative: string,
    generation: number,
    requestId: number,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<DiffResponse> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.compareFileDiff, path, base, head, relative, generation, requestId, offset, limit, context, asText, diffAlgorithm);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "compareFileDiff", {
      base,
      head,
      path: relative,
      offset,
      ...(limit > 0 ? { limit } : {}),
      ...(context === undefined ? {} : { context }),
      ...(asText ? { asText } : {}),
      ...diffAlgorithmField(diffAlgorithm),
    });
    return { ...bridgeField<DiffResponse>(result, "compareFileDiff"), generation: session.generation };
  },

  async commitBranches(
    path: string,
    oid: string,
    generation: number,
    requestId: number,
  ): Promise<CommitBranches> {
    if (!isRemoteRepositoryKey(path)) return apiBase.commitBranches(path, oid, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "commitBranches", { oid });
    return { ...bridgeField<CommitBranches>(result, "commitBranches"), generation: session.generation };
  },

  /* ---------------------------------------------------------------- *
   * 远端桥接：分支、标签与远程
   * ---------------------------------------------------------------- */

  async branchList(path: string, generation: number, requestId: number): Promise<BranchListing> {
    if (!isRemoteRepositoryKey(path)) return apiBase.branchList(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "branchList");
    return { ...bridgeField<BranchListing>(result, "branches"), generation: session.generation };
  },

  async branchState(path: string, generation: number, requestId: number): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.branchState(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return await remoteBranchStateOf(session, session.latest);
  },

  async branchTracking(path: string, generation: number, requestId: number): Promise<BranchTracking> {
    if (!isRemoteRepositoryKey(path)) return apiBase.branchTracking(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "branchTracking");
    return { ...bridgeField<BranchTracking>(result, "branchTracking"), generation: session.generation };
  },

  async tagState(path: string, generation: number, requestId: number): Promise<TagState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.tagState(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return await remoteTagStateOf(session, session.latest);
  },

  async tagRemoteState(path: string, remote: string): Promise<RemoteTag[]> {
    if (!isRemoteRepositoryKey(path)) return apiBase.tagRemoteState(path, remote);
    // 只读查询：不校验也不推进代次，过期响应由调用方按仓库键丢弃（与本机一致）。
    const session = remoteSession(path);
    if (session.disconnected) {
      throw remoteError("remote_disconnected", "远端连接已断开，这次远程标签读取没有发送。");
    }
    const result = await remoteBridgeRead(session, "tagRemoteState", { remote });
    return bridgeField<RemoteTag[]>(result, "tagRemoteState");
  },

  /** 标签区间（可选能力）：旧组件没有时后端翻成 remote_unsupported，提示更新远端组件。 */
  async tagRange(
    path: string,
    headOid: string,
    baseOid: string | null,
    offset: number,
    generation: number,
    requestId: number,
  ): Promise<TagRange> {
    if (!isRemoteRepositoryKey(path)) return apiBase.tagRange(path, headOid, baseOid, offset, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "tagRange", { headOid, baseOid, offset });
    return { ...bridgeField<TagRange>(result, "tagRange"), generation: session.generation };
  },

  async remoteState(path: string, generation: number, requestId: number): Promise<RemoteState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.remoteState(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return await remoteRemoteStateOf(session, session.latest);
  },

  async createBranch(path: string, name: string, generation: number, requestId: number): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.createBranch(path, name, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "branchCreate", { name });
    return await remoteBranchStateOf(session, snapshot);
  },

  async createBranchFrom(
    path: string,
    name: string,
    start: string,
    checkout: boolean,
    generation: number,
    requestId: number,
  ): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.createBranchFrom(path, name, start, checkout, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "branchCreate", { name, start, checkout });
    return await remoteBranchStateOf(session, snapshot);
  },

  async switchBranch(path: string, name: string, generation: number, requestId: number): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.switchBranch(path, name, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "branchSwitch", { name });
    return await remoteBranchStateOf(session, snapshot);
  },

  async renameBranch(
    path: string,
    oldName: string,
    newName: string,
    generation: number,
    requestId: number,
  ): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.renameBranch(path, oldName, newName, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "branchRename", { old: oldName, new: newName });
    return await remoteBranchStateOf(session, snapshot);
  },

  async deleteBranch(
    path: string,
    name: string,
    confirmUnmerged: boolean,
    generation: number,
    requestId: number,
  ): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.deleteBranch(path, name, confirmUnmerged, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "branchDelete", { name, confirmUnmerged });
    return await remoteBranchStateOf(session, snapshot);
  },

  async trackRemoteAs(
    path: string,
    remoteBranch: string,
    local: string,
    generation: number,
    requestId: number,
  ): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.trackRemoteAs(path, remoteBranch, local, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "branchTrack", { remoteBranch, name: local });
    return await remoteBranchStateOf(session, snapshot);
  },

  async updateBranch(path: string, name: string, generation: number, requestId: number): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.updateBranch(path, name, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "branchUpdate", { name });
    return await remoteBranchStateOf(session, snapshot);
  },

  async pushLocalBranch(path: string, name: string, generation: number, requestId: number): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.pushLocalBranch(path, name, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "branchPublish", { name });
    return await remoteBranchStateOf(session, snapshot);
  },

  async createTag(
    path: string,
    name: string,
    target: string,
    message: string,
    generation: number,
    requestId: number,
    sign?: boolean,
  ): Promise<TagState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.createTag(path, name, target, message, generation, requestId, sign);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { name, target };
    if (message) fields.message = message;
    if (sign) fields.sign = true;
    const snapshot = await remoteBridgeWrite(session, generation, "tagCreate", fields);
    return await remoteTagStateOf(session, snapshot);
  },

  async deleteTag(
    path: string,
    name: string,
    confirm: boolean,
    generation: number,
    requestId: number,
  ): Promise<TagState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.deleteTag(path, name, confirm, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "tagDelete", { name, confirm });
    return await remoteTagStateOf(session, snapshot);
  },

  async pushTag(
    path: string,
    remote: string,
    name: string,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ): Promise<TagState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.pushTag(path, remote, name, generation, requestId, credential);
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(
      session,
      generation,
      "tagPush",
      withCredential({ remote, name }, credential),
    );
    const state = await remoteTagStateOf(session, snapshot);
    return { ...state, snapshot: withCredentialNote(state.snapshot, credentialNote) };
  },

  async deleteRemoteTag(
    path: string,
    remote: string,
    name: string,
    deleteLocal: boolean,
    confirm: boolean,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ): Promise<TagState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.deleteRemoteTag(path, remote, name, deleteLocal, confirm, generation, requestId, credential);
    }
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(
      session,
      generation,
      "deleteRemoteTag",
      withCredential({ remote, name, deleteLocal, confirm }, credential),
    );
    const state = await remoteTagStateOf(session, snapshot);
    return { ...state, snapshot: withCredentialNote(state.snapshot, credentialNote) };
  },

  async addRemote(
    path: string,
    name: string,
    url: string,
    generation: number,
    requestId: number,
  ): Promise<RemoteState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.addRemote(path, name, url, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "remoteAdd", { name, url });
    return await remoteRemoteStateOf(session, snapshot);
  },

  async setRemoteUrl(
    path: string,
    name: string,
    url: string,
    generation: number,
    requestId: number,
  ): Promise<RemoteState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.setRemoteUrl(path, name, url, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "remoteSetUrl", { name, url });
    return await remoteRemoteStateOf(session, snapshot);
  },

  async renameRemote(path: string, oldName: string, newName: string, generation: number, requestId: number): Promise<RemoteState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.renameRemote(path, oldName, newName, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "remoteRename", { old: oldName, new: newName });
    return await remoteRemoteStateOf(session, snapshot);
  },

  async removeRemotePreview(path: string, name: string, generation: number, requestId: number): Promise<RemoteRemovePreview> {
    if (!isRemoteRepositoryKey(path)) return apiBase.removeRemotePreview(path, name, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "remoteRemovePreview", { name });
    return { ...bridgeField<RemoteRemovePreview>(result, "preview"), generation: session.generation };
  },

  async removeRemote(
    path: string,
    name: string,
    expectedBranches: string[],
    generation: number,
    requestId: number,
  ): Promise<RemoteState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.removeRemote(path, name, expectedBranches, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "remoteRemove", { name, expectedBranches });
    return await remoteRemoteStateOf(session, snapshot);
  },

  async setRemotePushUrl(path: string, name: string, url: string | null, generation: number, requestId: number): Promise<RemoteState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.setRemotePushUrl(path, name, url, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { name };
    if (url) fields.url = url;
    const snapshot = await remoteBridgeWrite(session, generation, "remoteSetPushUrl", fields);
    return await remoteRemoteStateOf(session, snapshot);
  },

  /* ---------------------------------------------------------------- *
   * 远端桥接：同步
   * ---------------------------------------------------------------- */

  async fetchRemote(
    path: string,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
    options: FetchOptions = {},
  ): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.fetchRemote(path, generation, requestId, credential, options);
    const session = remoteBridgeSession(path, generation);
    if (options.background) {
      // 后台获取不排队：上一条远端写入还没核对完时直接跳过本轮，不留下待核对的写入。
      if (session.pending || generation !== session.generation) {
        throw remoteError("busy_skipped", "另一项远端操作正在进行，这一轮自动获取已跳过。", session.generation);
      }
      // 手动写入在 remoteWrite/remoteBridgeWriteResult 入口等这一轮结束，不会撞上它留下的 pending。
      remoteFetchAdvances.delete(session);
      return runBackgroundFetch(
        session.key,
        generation,
        () => remoteBackgroundFetch(session, generation),
        () => {
          // 获取回执推进代次之前会话代次必须仍是获取前的值（期间没有外部变更），且确实推进了。
          const advance = remoteFetchAdvances.get(session);
          return advance && advance.before === generation && advance.after !== advance.before ? advance.after : null;
        },
        () => null,
        () => session.generation,
      );
    }
    const { snapshot, credentialNote } = await remoteSyncWrite(session, generation, "fetch", withCredential({}, credential));
    return withCredentialNote(remoteStatus(snapshot, session.generation), credentialNote);
  },

  async submoduleList(path: string, generation: number, requestId: number): Promise<SubmoduleList> {
    if (!isRemoteRepositoryKey(path)) return apiBase.submoduleList(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "submoduleList");
    return { ...bridgeField<SubmoduleList>(result, "submodules"), generation: session.generation };
  },

  async submoduleUpdate(
    path: string,
    paths: string[],
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.submoduleUpdate(path, paths, generation, requestId, credential);
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(session, generation, "submoduleUpdate", withCredential({ paths }, credential));
    return withCredentialNote(remoteStatus(snapshot, session.generation), credentialNote);
  },

  async pullFastForward(path: string, generation: number, requestId: number, credential: HttpCredential | null = null): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.pullFastForward(path, generation, requestId, credential);
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(session, generation, "pull", withCredential({}, credential));
    return withCredentialNote(remoteStatus(snapshot, session.generation), credentialNote);
  },

  async pushBranch(path: string, generation: number, requestId: number, credential: HttpCredential | null = null): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.pushBranch(path, generation, requestId, credential);
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(session, generation, "push", withCredential({}, credential));
    return withCredentialNote(remoteStatus(snapshot, session.generation), credentialNote);
  },

  async forcePushPreview(path: string, generation: number, requestId: number): Promise<ForcePushPreview> {
    if (!isRemoteRepositoryKey(path)) return apiBase.forcePushPreview(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "forcePushPreview");
    return { ...bridgeField<ForcePushPreview>(result, "preview"), generation: session.generation };
  },

  async forcePushWithLease(
    path: string,
    expectedOid: string,
    expectedHead: string,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.forcePushWithLease(path, expectedOid, expectedHead, generation, requestId, credential);
    }
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(
      session, generation, "forcePushWithLease", withCredential({ expectedOid, expectedHead }, credential),
    );
    return withCredentialNote(remoteStatus(snapshot, session.generation), credentialNote);
  },

  /**
   * 远端仓库经 agent 只读 `pull.rebase`。旧组件没有这项能力（remote_unsupported）时
   * 只是少一个标注，不影响分叉拉取本身，降级为空。
   */
  async pullConfigHint(path: string, generation: number, requestId: number): Promise<PullConfigHint> {
    if (!isRemoteRepositoryKey(path)) return apiBase.pullConfigHint(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    let result: BridgePayload;
    try {
      result = await remoteBridgeRead(session, "pullConfigHint");
    } catch (error) {
      if (normalizeError(error).code === "remote_unsupported") return { generation: session.generation, integration: null };
      throw error;
    }
    const integration = result.integration === "rebase" || result.integration === "merge" ? result.integration : null;
    return { generation: session.generation, integration };
  },

  async cancelRemote(path: string): Promise<void> {
    if (!isRemoteRepositoryKey(path)) return apiBase.cancelRemote(path);
    await remoteBridgeRead(remoteSession(path), "cancelRemote");
  },

  async pushToRemote(path: string, remote: string, generation: number, requestId: number, credential: HttpCredential | null = null): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.pushToRemote(path, remote, generation, requestId, credential);
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(session, generation, "pushToRemote", withCredential({ remote }, credential));
    return withCredentialNote(remoteStatus(snapshot, session.generation), credentialNote);
  },

  async publishBranch(path: string, remote: string, generation: number, requestId: number, credential: HttpCredential | null = null): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.publishBranch(path, remote, generation, requestId, credential);
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(session, generation, "publishBranch", withCredential({ remote }, credential));
    return withCredentialNote(remoteStatus(snapshot, session.generation), credentialNote);
  },

  async setUpstream(
    path: string,
    upstream: string,
    generation: number,
    requestId: number,
    create = false,
  ): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.setUpstream(path, upstream, generation, requestId, create);
    const session = remoteBridgeSession(path, generation);
    return remoteBranchStateOf(session, await remoteBridgeWrite(session, generation, "setUpstream", create ? { upstream, create } : { upstream }));
  },

  async associateUpstream(path: string, remote: string, generation: number, requestId: number): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.associateUpstream(path, remote, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteStatus(await remoteBridgeWrite(session, generation, "associateUpstream", { remote }), session.generation);
  },

  async fetchBranches(path: string, generation: number, requestId: number, credential: HttpCredential | null = null): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.fetchBranches(path, generation, requestId, credential);
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(session, generation, "fetchBranches", withCredential({}, credential));
    const state = await remoteBranchStateOf(session, snapshot);
    return { ...state, snapshot: withCredentialNote(state.snapshot, credentialNote) };
  },

  async deleteRemoteBranch(
    path: string,
    remote: string,
    name: string,
    confirm: boolean,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ): Promise<BranchState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.deleteRemoteBranch(path, remote, name, confirm, generation, requestId, credential);
    }
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(
      session,
      generation,
      "deleteRemoteBranch",
      withCredential({ remote, name, confirm }, credential),
    );
    const state = await remoteBranchStateOf(session, snapshot);
    return { ...state, snapshot: withCredentialNote(state.snapshot, credentialNote) };
  },

  /* ---------------------------------------------------------------- *
   * 远端桥接：stash
   * ---------------------------------------------------------------- */

  async stashState(
    path: string,
    includeUntracked: boolean,
    generation: number,
    requestId: number,
    options?: StashExtraOptions,
  ): Promise<StashState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.stashState(path, includeUntracked, generation, requestId, options);
    }
    const session = remoteBridgeSession(path, generation);
    return await remoteStashStateOf(session, session.latest, includeUntracked, options);
  },

  async saveStash(
    path: string,
    includeUntracked: boolean,
    message: string,
    generation: number,
    requestId: number,
    options?: StashExtraOptions,
  ): Promise<StashSaveResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.saveStash(path, includeUntracked, message, generation, requestId, options);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { includeUntracked, ...stashOptionsPayload(options) };
    if (message) fields.message = message;
    const result = await remoteBridgeWriteResult(session, generation, "stashSave", fields);
    const stash = bridgeField<StashSaveResult>(result, "stash");
    return { ...stash, state: {
      ...stash.state, generation: session.generation, snapshot: remoteStatus(result.snapshot, session.generation),
    } };
  },

  async stashBranch(
    path: string,
    oid: string,
    branchName: string,
    generation: number,
    requestId: number,
  ): Promise<StashBranchResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.stashBranch(path, oid, branchName, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "stashBranch", "stash", { oid, branchName });
  },

  async applyStash(path: string, oid: string, generation: number, requestId: number): Promise<StashApplyResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.applyStash(path, oid, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "stashApply", "stash", { oid });
  },

  /** 恢复并删除（可选能力）：无冲突时删除记录，有冲突时保留记录，与本机同一份实现。 */
  async popStash(path: string, oid: string, generation: number, requestId: number): Promise<StashApplyResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.popStash(path, oid, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "stashPop", "stash", { oid });
  },

  async stashDetail(path: string, oid: string, generation: number, requestId: number): Promise<StashDetail> {
    if (!isRemoteRepositoryKey(path)) return apiBase.stashDetail(path, oid, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "stashDetail", { oid });
    return { ...bridgeField<StashDetail>(result, "stash"), generation: session.generation };
  },

  async stashFileDiff(
    path: string,
    oid: string,
    relative: string,
    untracked: boolean,
    generation: number,
    requestId: number,
    original: string | null = null,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<DiffResponse> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.stashFileDiff, path, oid, relative, untracked, generation, requestId, original, offset, limit, context, asText, diffAlgorithm);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { oid, path: relative, untracked };
    if (original) fields.original = original;
    if (offset) fields.offset = offset;
    if (limit) fields.limit = limit;
    if (context !== undefined) fields.context = context;
    if (asText) fields.asText = true;
    Object.assign(fields, diffAlgorithmField(diffAlgorithm));
    const result = await remoteBridgeRead(session, "stashFileDiff", fields);
    return { ...bridgeField<DiffResponse>(result, "diff"), generation: session.generation };
  },

  async stashCount(path: string, generation: number, requestId: number): Promise<StashCountResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.stashCount(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "stashCount", {}, requestId);
    return { ...bridgeField<StashCountResult>(result, "stashCount"), generation: session.generation };
  },

  async stashRestoreFilePreview(
    path: string,
    oid: string,
    relative: string,
    untracked: boolean,
    generation: number,
    requestId: number,
  ): Promise<StashRestoreFilePreview> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.stashRestoreFilePreview(path, oid, relative, untracked, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(
      session,
      "stashRestoreFilePreview",
      { oid, path: relative, untracked },
      requestId,
    );
    return { ...bridgeField<StashRestoreFilePreview>(result, "preview"), generation: session.generation };
  },

  async stashRestoreFile(
    path: string,
    oid: string,
    relative: string,
    untracked: boolean,
    generation: number,
    requestId: number,
  ): Promise<StashRestoreFileResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.stashRestoreFile(path, oid, relative, untracked, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "stashRestoreFile", "restore", {
      oid,
      path: relative,
      untracked,
    });
  },

  async deleteStash(
    path: string,
    oid: string,
    confirm: boolean,
    generation: number,
    requestId: number,
  ): Promise<StashState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.deleteStash(path, oid, confirm, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "stashDelete", "stash", { oid, confirm });
  },

  /* ---------------------------------------------------------------- *
   * 远端桥接：合并与冲突
   * ---------------------------------------------------------------- */

  async mergePreview(
    path: string,
    source: string,
    target: string | null,
    generation: number,
    requestId: number,
  ): Promise<MergePreview> {
    if (!isRemoteRepositoryKey(path)) return apiBase.mergePreview(path, source, target, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "mergePreview", { source, target });
    return { ...bridgeField<MergePreview>(result, "preview"), generation: session.generation };
  },

  async mergeSession(path: string, generation: number, requestId: number): Promise<MergeSession> {
    if (!isRemoteRepositoryKey(path)) return apiBase.mergeSession(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteMergeSessionOf(session, session.latest);
  },

  async startMerge(
    path: string,
    source: string,
    target: string | null,
    mode: MergeMode,
    generation: number,
    requestId: number,
  ): Promise<MergeSession> {
    if (!isRemoteRepositoryKey(path)) return apiBase.startMerge(path, source, target, mode, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "mergeStart", "merge", { source, target, mode });
  },

  async completeMerge(
    path: string,
    message: string,
    generation: number,
    requestId: number,
    operation: string | null = null,
  ): Promise<MergeComplete> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.completeMerge(path, message, generation, requestId, operation);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "mergeComplete", "merge", { message });
  },

  async abortMerge(path: string, confirm: boolean, generation: number, requestId: number): Promise<AbortImpact> {
    if (!isRemoteRepositoryKey(path)) return apiBase.abortMerge(path, confirm, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return confirm
      ? remoteGitResult(session, generation, "mergeAbort", "merge", { confirm })
      : remoteGitPreview(session, "mergeAbortPreview", "merge", {});
  },

  async resolveConflict(
    path: string,
    relative: string,
    choice: string,
    content: string | null,
    generation: number,
    requestId: number,
  ): Promise<MergeSession> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.resolveConflict(path, relative, choice, content, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "resolveConflict", "merge", {
      path: relative, choice, ...(content !== null ? { content } : {}),
    });
  },

  async conflictView(path: string, relative: string, generation: number, requestId: number): Promise<ConflictView> {
    if (!isRemoteRepositoryKey(path)) return apiBase.conflictView(path, relative, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const view = bridgeField<ConflictView>(await remoteBridgeRead(session, "conflictView", { path: relative }), "conflict");
    return { ...view, generation: session.generation };
  },

  async checkoutCommit(path: string, oid: string, generation: number, requestId: number): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) return apiBase.checkoutCommit(path, oid, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const snapshot = await remoteBridgeWrite(session, generation, "checkoutCommit", { oid });
    return remoteStatus(snapshot, session.generation);
  },

  /* ---------------------------------------------------------------- *
   * 远端桥接：危险写入
   *
   * 这几条都在桥接白名单里，因此按现有写通道执行：预览（confirm=false）一律不发送任何
   * 写入，确认（confirm=true）只发送一次写入，随后按「回执 + 一次只读 op」组成 DTO。
   * v2 回执本身带 cherryPick/revert/amend/discard 的 DTO，是原生桥接的 finish_write 只回
   * {state, operationId, snapshot, head} 把它们丢了。丢掉的字段留空（undefined），不填
   * 0 / [] 冒充真值，并在 note 里说明「原生桥接暂未回传这些结果」。
   * ---------------------------------------------------------------- */

  async discardChanges(
    path: string,
    paths: string[],
    confirm: boolean,
    generation: number,
    requestId: number,
  ): Promise<DiscardResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.discardChanges(path, paths, confirm, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return confirm
      ? remoteGitResult(session, generation, "discard", "discard", { paths, confirm })
      : remoteGitPreview(session, "discardPreview", "discard", { paths });
  },

  async cherryPickCommits(path: string, oids: string[], generation: number, requestId: number): Promise<CherryPickOutcome> {
    if (!isRemoteRepositoryKey(path)) return apiBase.cherryPickCommits(path, oids, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "cherryPick", "cherryPick", { oids });
  },

  async revertCommits(
    path: string,
    oids: string[],
    expectedHead: string,
    confirm: boolean,
    generation: number,
    requestId: number,
  ): Promise<RevertOutcome> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.revertCommits(path, oids, expectedHead, confirm, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const fields = { oids, expectedHead, confirm };
    return confirm
      ? remoteGitResult(session, generation, "revert", "revert", fields)
      : remoteGitPreview(session, "revertPreview", "revert", fields);
  },

  async undoCommit(
    path: string,
    expectedHead: string,
    confirm: boolean,
    generation: number,
    requestId: number,
  ): Promise<UndoResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.undoCommit(path, expectedHead, confirm, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const fields = { expectedHead, confirm };
    return confirm
      ? remoteGitResult(session, generation, "undoCommit", "undo", fields)
      : remoteGitPreview(session, "undoCommitPreview", "undo", fields);
  },

  async reflogList(path: string, generation: number, requestId: number): Promise<ReflogList> {
    if (!isRemoteRepositoryKey(path)) return apiBase.reflogList(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "reflogList");
    return { ...bridgeField<ReflogList>(result, "reflog"), generation: session.generation };
  },

  async reflogRestorePreview(path: string, target: string, generation: number, requestId: number): Promise<ReflogRestorePreview> {
    if (!isRemoteRepositoryKey(path)) return apiBase.reflogRestorePreview(path, target, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "reflogRestorePreview", { target });
    return { ...bridgeField<ReflogRestorePreview>(result, "preview"), generation: session.generation };
  },

  async reflogRestore(
    path: string,
    target: string,
    expectedHead: string,
    generation: number,
    requestId: number,
  ): Promise<ReflogRestoreResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.reflogRestore(path, target, expectedHead, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "reflogRestore", "reflog", { target, expectedHead });
  },

  async interactiveRebasePlan(path: string, base: string, generation: number, requestId: number): Promise<InteractiveRebasePlan> {
    if (!isRemoteRepositoryKey(path)) return apiBase.interactiveRebasePlan(path, base, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "interactiveRebasePlan", { base });
    return { ...bridgeField<InteractiveRebasePlan>(result, "plan"), generation: session.generation };
  },

  async interactiveRebaseStart(
    path: string,
    base: string,
    expectedHead: string,
    steps: RebaseStep[],
    allowPublished: boolean,
    generation: number,
    requestId: number,
  ): Promise<InteractiveRebaseResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.interactiveRebaseStart(path, base, expectedHead, steps, allowPublished, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "interactiveRebaseStart", "rebase", {
      base, expectedHead, steps, allowPublished,
    });
  },

  async amendCommit(
    path: string,
    expectedHead: string,
    message: string | null,
    includeStaged: boolean,
    stagedToken: string | null,
    confirm: boolean,
    generation: number,
    requestId: number,
  ): Promise<AmendOutcome> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.amendCommit(path, expectedHead, message, includeStaged, stagedToken, confirm, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const fields = { expectedHead, message, includeStaged, stagedToken, confirm };
    return confirm
      ? remoteGitResult(session, generation, "amendCommit", "amend", fields)
      : remoteGitPreview(session, "amendCommitPreview", "amend", fields);
  },

  async removeWorktree(path: string, force: boolean, requestId: number, mainPath?: string | null): Promise<RecentRepo[]> {
    if (!isRemoteRepositoryKey(path)) return apiBase.removeWorktree(path, force, requestId, mainPath);
    throw remoteError("remote_unsupported", LINKED_WORKTREE_ANCHOR_REASON);
  },

  /**
   * SSH 附属工作区的分支预览与「删除并删分支」由所属仓库的会话执行（核对同一 common Git dir 与删除令牌）：
   * 用 linkedWorktreeBranchPlan / removeLinkedWorktreeWithBranches，不按工作区路径另开会话。
   */
  async worktreeBranchPlan(path: string): Promise<WorktreeBranchPlan> {
    if (!isRemoteRepositoryKey(path)) return apiBase.worktreeBranchPlan(path);
    throw remoteError("remote_unsupported", LINKED_WORKTREE_ANCHOR_REASON);
  },

  async removeWorktreeWithBranches(path: string, force: boolean, deleteBranch: boolean, deleteRemote: boolean, requestId: number): Promise<WorktreeRemoval> {
    if (!isRemoteRepositoryKey(path)) return apiBase.removeWorktreeWithBranches(path, force, deleteBranch, deleteRemote, requestId);
    throw remoteError("remote_unsupported", LINKED_WORKTREE_ANCHOR_REASON);
  },

  /**
   * 新建分支并放进新的附属工作区（可选能力）：parent 是远端绝对路径，返回的 path 也是远端路径，
   * 由 openLinkedWorktree 在同一主机上打开。
   */
  async createWorktree(
    path: string,
    name: string | null,
    start: string,
    parent: string,
    directory: string,
    generation: number,
    requestId: number,
    mode?: WorktreeCreateMode,
  ): Promise<CreatedWorktree> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.createWorktree(path, name, start, parent, directory, generation, requestId, mode);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { start, parent, directory };
    if (name) fields.name = name;
    if (mode && mode !== "new-branch") fields.mode = mode;
    const result = await remoteBridgeWriteResult(session, generation, "worktreeCreate", fields);
    const created = bridgeField<CreatedWorktree>(result, "worktree");
    return { ...created, generation: session.generation };
  },

  async stageHunks(
    path: string,
    relative: string,
    staged: boolean,
    hunks: number[],
    snapshot: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    context?: number,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.stageHunks, path, relative, staged, hunks, snapshot, generation, requestId, original, context, diffAlgorithm);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteStatus(await remoteBridgeWrite(session, generation, "patch", {
      path: relative, original, staged, snapshot, hunks,
      ...(context === undefined ? {} : { context }),
      ...diffAlgorithmField(diffAlgorithm),
    }), session.generation);
  },

  async stageLines(
    path: string,
    relative: string,
    staged: boolean,
    lines: DiffLineSelection[],
    snapshot: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    context?: number,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.stageLines, path, relative, staged, lines, snapshot, generation, requestId, original, context, diffAlgorithm);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteStatus(await remoteBridgeWrite(session, generation, "patch", {
      path: relative, original, staged, snapshot, lines,
      ...(context === undefined ? {} : { context }),
      ...diffAlgorithmField(diffAlgorithm),
    }), session.generation);
  },

  async diffContextLines(
    path: string,
    relative: string,
    staged: boolean,
    startLine: number,
    count: number,
    generation: number,
    requestId: number,
    original: string | null = null,
  ): Promise<DiffContextSlice> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.diffContextLines(path, relative, staged, startLine, count, generation, requestId, original);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "diffContextLines", { path: relative, original, staged, startLine, count });
    return { ...bridgeField<DiffContextSlice>(result, "context"), generation: session.generation };
  },

  async discardHunks(
    path: string,
    relative: string,
    staged: boolean,
    hunks: number[],
    snapshot: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    context?: number,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.discardHunks, path, relative, staged, hunks, snapshot, generation, requestId, original, context, diffAlgorithm);
    }
    // 与 patch 同一份快照令牌：差异读取后文件又变了，远端整体拒绝，不放弃任何内容。
    const session = remoteBridgeSession(path, generation);
    return remoteStatus(await remoteBridgeWrite(session, generation, "discardHunks", {
      path: relative, original, staged, snapshot, hunks,
      ...(context === undefined ? {} : { context }),
      ...diffAlgorithmField(diffAlgorithm),
    }), session.generation);
  },

  async discardLines(
    path: string,
    relative: string,
    staged: boolean,
    lines: DiffLineSelection[],
    snapshot: string,
    generation: number,
    requestId: number,
    original: string | null = null,
    context?: number,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<StatusSnapshot> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.discardLines, path, relative, staged, lines, snapshot, generation, requestId, original, context, diffAlgorithm);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteStatus(await remoteBridgeWrite(session, generation, "discardLines", {
      path: relative, original, staged, snapshot, lines,
      ...(context === undefined ? {} : { context }),
      ...diffAlgorithmField(diffAlgorithm),
    }), session.generation);
  },

  async commitAndPush(
    path: string,
    message: string,
    generation: number,
    requestId: number,
    options?: CommitOptions,
  ): Promise<CommitPushReport> {
    if (!isRemoteRepositoryKey(path)) return apiBase.commitAndPush(path, message, generation, requestId, options);
    const session = remoteBridgeSession(path, generation);
    if (currentPushContinuation(session)) {
      throw remoteError("push_pending", "上一条提交已完成，请使用重试推送。", generation);
    }
    const action: RemoteWriteAction = isDefaultCommitOptions(options)
      ? { op: "commit", message, pushAfter: true }
      : { op: "commit", message, pushAfter: true, options };
    const result = await remoteWrite(session, action, generation);
    const committed = result.snapshot;
    const oid = committed.head;
    if (!oid) throw remoteError("remote_protocol", "远端提交回执缺少提交身份。", session.generation);
    let pushError: string | null = null;
    let trackingWarning: string | null = null;
    try {
      if (result.pushTargetError) {
        throw remoteError(result.pushTargetError, "提交时无法确定推送目标。请核对远程和分支后单独推送。", session.generation);
      }
      if (currentPushContinuation(session)?.head !== oid) {
        throw remoteError("stale", "当前分支或提交与待推送记录不同，请先切回相应提交。", session.generation);
      }
      trackingWarning = (await retryRemotePush(path, session.generation)).warning;
    } catch (error) {
      checkRemoteResponse(session);
      pushError = normalizeError(error).message;
      if (!session.pending) await remoteStatusOf(session).catch(() => undefined);
      checkRemoteResponse(session);
    }
    const short = oid.slice(0, 7);
    return {
      committed: true, pushed: pushError === null, retryPush: pushError !== null && currentPushContinuation(session) !== null,
      pushUnconfirmed: session.pending !== null,
      oid, branch: committed.branch ?? "", pushError,
      summary: trackingWarning ?? (pushError === null ? `已创建远端提交 ${short}，推送已完成。` : `已创建远端提交 ${short}。`),
      generation: session.generation,
      snapshot: remoteStatus(session.latest, session.generation),
    };
  },

  /* ---------------------------------------------------------------- *
   * 远端桥接：R1 Reset、R4 模板、R5 行历史/引用解析、R6 Worktree 补齐、
   * R7 补丁导出/应用、R8 Git 配置、R12 活动日志
   * ---------------------------------------------------------------- */

  async resetPreview(path: string, target: string, generation: number, requestId: number): Promise<ResetPreview> {
    if (!isRemoteRepositoryKey(path)) return apiBase.resetPreview(path, target, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "resetPreview", { target });
    return { ...bridgeField<ResetPreview>(result, "preview"), generation: session.generation };
  },

  async resetBranch(
    path: string,
    target: string,
    mode: ResetMode,
    expectedBranch: string,
    expectedHead: string,
    confirmDirtyHard: boolean,
    generation: number,
    requestId: number,
  ): Promise<ResetResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.resetBranch(
        path,
        target,
        mode,
        expectedBranch,
        expectedHead,
        confirmDirtyHard,
        generation,
        requestId,
      );
    }
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "resetBranch", "reset", {
      target,
      mode,
      expectedBranch,
      expectedHead,
      confirmDirtyHard,
    });
  },

  async commitTemplate(path: string, generation: number, requestId: number): Promise<CommitTemplateResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.commitTemplate(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "commitTemplate");
    return bridgeField<CommitTemplateResult>(result, "template");
  },

  async lineHistory(
    path: string,
    filePath: string,
    startLine: number,
    endLine: number,
    rev: string | null,
    limit: number | null,
    generation: number,
    requestId: number,
  ): Promise<LineHistory> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.lineHistory(path, filePath, startLine, endLine, rev, limit, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { path: filePath, startLine, endLine };
    if (rev) fields.rev = rev;
    if (limit != null) fields.limit = limit;
    const result = await remoteBridgeRead(session, "lineHistory", fields, requestId);
    return { ...bridgeField<LineHistory>(result, "lineHistory"), generation: session.generation };
  },

  async resolveRevision(path: string, rev: string, generation: number, requestId: number): Promise<ResolvedRevision> {
    if (!isRemoteRepositoryKey(path)) return apiBase.resolveRevision(path, rev, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "resolveRevision", { rev });
    return { ...bridgeField<ResolvedRevision>(result, "revision"), generation: session.generation };
  },

  async worktreePrunePreview(path: string, generation: number, requestId: number): Promise<WorktreePrunePreview> {
    if (!isRemoteRepositoryKey(path)) return apiBase.worktreePrunePreview(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "worktreePrunePreview");
    return { ...bridgeField<WorktreePrunePreview>(result, "preview"), generation: session.generation };
  },

  async worktreePrune(path: string, generation: number, requestId: number): Promise<WorktreePruneResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.worktreePrune(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeWriteResult(session, generation, "worktreePrune", {});
    return { ...bridgeField<WorktreePruneResult>(result, "prune"), generation: session.generation };
  },

  async lockWorktree(
    path: string,
    targetPath: string,
    reason: string | null,
    generation: number,
    requestId: number,
  ): Promise<WorktreeLockResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.lockWorktree(path, targetPath, reason, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { targetPath };
    if (reason) fields.reason = reason;
    const result = await remoteBridgeWriteResult(session, generation, "lockWorktree", fields);
    return { ...bridgeField<WorktreeLockResult>(result, "lock"), generation: session.generation };
  },

  async unlockWorktree(
    path: string,
    targetPath: string,
    generation: number,
    requestId: number,
  ): Promise<WorktreeLockResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.unlockWorktree(path, targetPath, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeWriteResult(session, generation, "unlockWorktree", { targetPath });
    return { ...bridgeField<WorktreeLockResult>(result, "lock"), generation: session.generation };
  },

  async exportPatch(
    path: string,
    source: PatchExportSource,
    destPath: string | null,
    generation: number,
    requestId: number,
  ): Promise<PatchExportResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.exportPatch(path, source, destPath, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { source };
    if (destPath) fields.destPath = destPath;
    const result = await remoteBridgeRead(session, "exportPatch", fields);
    return { ...bridgeField<PatchExportResult>(result, "patch"), generation: session.generation };
  },

  async applyPatchPreview(
    path: string,
    patchText: string,
    generation: number,
    requestId: number,
  ): Promise<PatchApplyPreview> {
    if (!isRemoteRepositoryKey(path)) return apiBase.applyPatchPreview(path, patchText, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "applyPatchPreview", { patchText });
    return { ...bridgeField<PatchApplyPreview>(result, "preview"), generation: session.generation };
  },

  async applyPatch(
    path: string,
    patchText: string,
    mode: PatchApplyMode,
    generation: number,
    requestId: number,
  ): Promise<PatchApplyResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.applyPatch(path, patchText, mode, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "applyPatch", "patch", { patchText, mode });
  },

  async gitConfigList(
    path: string | null,
    generation: number | null,
    requestId: number,
  ): Promise<GitConfigSnapshot> {
    if (!path || !isRemoteRepositoryKey(path)) return apiBase.gitConfigList(path, generation, requestId);
    const session = generation != null ? remoteBridgeSession(path, generation) : remoteSession(path);
    if (session.disconnected) {
      throw remoteError("remote_disconnected", "远端连接已断开，这次 Git 配置读取没有发送。");
    }
    const result = await remoteBridgeRead(session, "gitConfigList");
    return { ...bridgeField<GitConfigSnapshot>(result, "config"), generation: session.generation };
  },

  async gitConfigSet(
    path: string | null,
    scope: GitConfigScope,
    key: string,
    value: string,
    generation: number | null,
    requestId: number,
    allowMissingPath = false,
  ): Promise<GitConfigSnapshot> {
    if (!path || !isRemoteRepositoryKey(path)) {
      return apiBase.gitConfigSet(path, scope, key, value, generation, requestId, allowMissingPath);
    }
    const activeGen = generation ?? remoteSession(path).generation;
    const session = remoteBridgeSession(path, activeGen);
    const result = await remoteBridgeWriteResult(session, activeGen, "gitConfigSet", {
      scope, key, value, ...(allowMissingPath ? { allowMissingPath: true } : {}),
    });
    return { ...bridgeField<GitConfigSnapshot>(result, "config"), generation: session.generation };
  },

  async gitConfigUnset(
    path: string | null,
    scope: GitConfigScope,
    key: string,
    generation: number | null,
    requestId: number,
  ): Promise<GitConfigSnapshot> {
    if (!path || !isRemoteRepositoryKey(path)) {
      return apiBase.gitConfigUnset(path, scope, key, generation, requestId);
    }
    const activeGen = generation ?? remoteSession(path).generation;
    const session = remoteBridgeSession(path, activeGen);
    const result = await remoteBridgeWriteResult(session, activeGen, "gitConfigUnset", { scope, key });
    return { ...bridgeField<GitConfigSnapshot>(result, "config"), generation: session.generation };
  },

  async gitActivityLog(path: string): Promise<GitActivityEntry[]> {
    if (!isRemoteRepositoryKey(path)) return apiBase.gitActivityLog(path);
    const session = remoteSession(path);
    if (session.disconnected) {
      throw remoteError("remote_disconnected", "远端连接已断开，无法读取远端活动日志。");
    }
    const result = await remoteBridgeRead(session, "gitActivityLog");
    return bridgeField<GitActivityEntry[]>(result, "entries");
  },

  async clearGitActivityLog(path: string): Promise<void> {
    if (!isRemoteRepositoryKey(path)) return apiBase.clearGitActivityLog(path);
    const session = remoteSession(path);
    if (session.disconnected) {
      throw remoteError("remote_disconnected", "远端连接已断开，无法清空远端活动日志。");
    }
    await remoteBridgeRead(session, "clearGitActivityLog");
  },

  /* ---------------------------------------------------------------- *
   * 远端桥接：高频体验打磨与核心短板补齐（R1–R4）
   * ---------------------------------------------------------------- */

  async switchBranchWithStash(
    path: string,
    name: string,
    trackAsName: string | null,
    mode: SwitchWithStashMode,
    includeUntracked: boolean,
    generation: number,
    requestId: number,
  ): Promise<SwitchWithStashResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.switchBranchWithStash(path, name, trackAsName, mode, includeUntracked, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { name, mode, includeUntracked };
    if (trackAsName) fields.trackAsName = trackAsName;
    const result = await remoteBridgeWriteResult(session, generation, "branchSwitchWithStash", fields);
    const value = bridgeField<SwitchWithStashResult>(result, "switchWithStash");
    const snapshot = remoteStatus(result.snapshot, session.generation);
    return {
      ...value,
      generation: session.generation,
      snapshot,
      branchState: {
        ...value.branchState,
        generation: session.generation,
        snapshot,
      },
    };
  },

  async restoreCommitFilePreview(
    path: string,
    commitOid: string,
    parentOid: string | null,
    mode: RestoreCommitFileMode,
    relative: string,
    generation: number,
    requestId: number,
  ): Promise<RestoreCommitFilePreview> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.restoreCommitFilePreview(path, commitOid, parentOid, mode, relative, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { commitOid, mode, path: relative };
    if (parentOid) fields.parentOid = parentOid;
    const result = await remoteBridgeRead(session, "restoreCommitFilePreview", fields, requestId);
    return { ...bridgeField<RestoreCommitFilePreview>(result, "preview"), generation: session.generation };
  },

  async restoreCommitFile(
    path: string,
    commitOid: string,
    parentOid: string | null,
    mode: RestoreCommitFileMode,
    relative: string,
    generation: number,
    requestId: number,
  ): Promise<RestoreCommitFileResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.restoreCommitFile(path, commitOid, parentOid, mode, relative, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { commitOid, mode, path: relative };
    if (parentOid) fields.parentOid = parentOid;
    return remoteGitResult(session, generation, "restoreCommitFile", "restore", fields);
  },

  async commitWorktreeFileDiff(
    path: string,
    commitOid: string,
    relative: string,
    generation: number,
    requestId: number,
    offset = 0,
    limit = 0,
    context?: number,
    asText?: boolean,
    diffAlgorithm?: DiffAlgorithm,
  ): Promise<DiffResponse> {
    if (!isRemoteRepositoryKey(path)) {
      return forwardLocal(apiBase.commitWorktreeFileDiff, path, commitOid, relative, generation, requestId, offset, limit, context, asText, diffAlgorithm);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(
      session,
      "commitWorktreeFileDiff",
      {
        commitOid,
        path: relative,
        offset,
        ...(limit > 0 ? { limit } : {}),
        ...(context === undefined ? {} : { context }),
        ...(asText ? { asText } : {}),
        ...diffAlgorithmField(diffAlgorithm),
      },
      requestId,
    );
    return { ...bridgeField<DiffResponse>(result, "diff"), generation: session.generation };
  },

  async bisectState(path: string, generation: number, requestId: number): Promise<BisectState> {
    if (!isRemoteRepositoryKey(path)) return apiBase.bisectState(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "bisectState", {}, requestId);
    return { ...bridgeField<BisectState>(result, "bisect"), generation: session.generation };
  },

  async bisectStart(
    path: string,
    badRev: string,
    goodRev: string,
    generation: number,
    requestId: number,
  ): Promise<BisectActionResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.bisectStart(path, badRev, goodRev, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const value = await remoteGitResult<BisectActionResult>(session, generation, "bisectStart", "bisect", { badRev, goodRev });
    return { ...value, bisectState: { ...value.bisectState, generation: session.generation } };
  },

  async bisectMark(
    path: string,
    verdict: BisectVerdict,
    oid: string | null,
    generation: number,
    requestId: number,
  ): Promise<BisectActionResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.bisectMark(path, verdict, oid, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { verdict };
    if (oid) fields.oid = oid;
    const value = await remoteGitResult<BisectActionResult>(session, generation, "bisectMark", "bisect", fields);
    return { ...value, bisectState: { ...value.bisectState, generation: session.generation } };
  },

  async bisectReset(
    path: string,
    confirmDirty: boolean,
    generation: number,
    requestId: number,
  ): Promise<BisectActionResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.bisectReset(path, confirmDirty, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const value = await remoteGitResult<BisectActionResult>(session, generation, "bisectReset", "bisect", { confirmDirty });
    return { ...value, bisectState: { ...value.bisectState, generation: session.generation } };
  },

  async cleanPreview(
    path: string,
    includeDirectories: boolean,
    includeIgnored: boolean,
    generation: number,
    requestId: number,
  ): Promise<CleanPreview> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.cleanPreview(path, includeDirectories, includeIgnored, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "cleanPreview", { includeDirectories, includeIgnored }, requestId);
    return { ...bridgeField<CleanPreview>(result, "preview"), generation: session.generation };
  },

  async cleanUntracked(
    path: string,
    paths: string[],
    includeDirectories: boolean,
    includeIgnored: boolean,
    generation: number,
    requestId: number,
  ): Promise<CleanResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.cleanUntracked(path, paths, includeDirectories, includeIgnored, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "cleanUntracked", "clean", {
      paths,
      includeDirectories,
      includeIgnored,
    });
  },

  /* ---------------------------------------------------------------- *
   * 标签、配置、忽略规则与放弃备份补强（可选能力）：旧组件没有时后端翻成
   * remote_unsupported（提示更新远端组件），绝不回退本机 Git。
   * ---------------------------------------------------------------- */

  async tagMove(
    path: string,
    name: string,
    expectedOid: string,
    target: string,
    message: string | null,
    sign: boolean,
    generation: number,
    requestId: number,
  ): Promise<TagState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.tagMove(path, name, expectedOid, target, message, sign, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const fields: BridgePayload = { name, expectedOid, target };
    if (message) fields.message = message;
    if (sign) fields.sign = true;
    const snapshot = await remoteBridgeWrite(session, generation, "tagMove", fields);
    return await remoteTagStateOf(session, snapshot);
  },

  async tagPushForce(
    path: string,
    remote: string,
    name: string,
    expectedRemoteOid: string | null,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ): Promise<TagState> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.tagPushForce(path, remote, name, expectedRemoteOid, generation, requestId, credential);
    }
    const session = remoteBridgeSession(path, generation);
    const { snapshot, credentialNote } = await remoteSyncWrite(
      session,
      generation,
      "tagPushForce",
      withCredential({ remote, name, expectedRemoteOid }, credential),
    );
    const state = await remoteTagStateOf(session, snapshot);
    return { ...state, snapshot: withCredentialNote(state.snapshot, credentialNote) };
  },

  async tagFetch(
    path: string,
    remote: string,
    names: string[] | null,
    generation: number,
    requestId: number,
    credential: HttpCredential | null = null,
  ): Promise<TagFetchResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.tagFetch(path, remote, names, generation, requestId, credential);
    }
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeWriteResult(
      session,
      generation,
      "tagFetch",
      withCredential({ remote, ...(names ? { names } : {}) }, credential),
    );
    const value = bridgeField<TagFetchResult>(result, "tagFetch");
    const note = (result as { credentialNote?: unknown }).credentialNote;
    const snapshot = withCredentialNote(
      remoteStatus(result.snapshot, session.generation),
      typeof note === "string" && note ? note : undefined,
    );
    return {
      ...value,
      generation: session.generation,
      state: { ...value.state, generation: session.generation, snapshot },
    };
  },

  async tagVerify(path: string, names: string[], generation: number, requestId: number): Promise<TagVerifyReport> {
    if (!isRemoteRepositoryKey(path)) return apiBase.tagVerify(path, names, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "tagVerify", { names });
    return { ...bridgeField<TagVerifyReport>(result, "tagVerify"), generation: session.generation };
  },

  /** 远端仓库：由桌面端按会话循环拉取 agent 的 changelogChunk 并在本机写出目标文件或正文。 */
  async tagChangelogExport(
    path: string,
    base: string | null,
    head: string,
    options: ChangelogOptions,
    target: ChangelogTarget,
    jobId: string,
    onProgress: (progress: ChangelogProgress) => void,
    generation: number,
    requestId: number,
  ): Promise<ChangelogExportResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.tagChangelogExport(path, base, head, options, target, jobId, onProgress, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    return apiBase.tagChangelogExport(
      path, base, head, options, target, jobId, onProgress, session.generation, requestId, session.sessionId,
    );
  },

  async compareFilesPage(
    path: string,
    base: string | null,
    head: string,
    offset: number,
    limit: number | null,
    jobId: string | null,
    generation: number,
    requestId: number,
  ): Promise<CompareFilesPage> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.compareFilesPage(path, base, head, offset, limit, jobId, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    // 分页读取可按 readId（即 requestId）取消，与文件读取同一条取消通道。
    const result = await remoteBridgeRead(
      session,
      "compareFilesPage",
      { base, head, offset, ...(limit != null ? { limit } : {}) },
      requestId,
    );
    return { ...bridgeField<CompareFilesPage>(result, "compareFilesPage"), generation: session.generation };
  },

  async gitConfigListAll(path: string | null, generation: number | null, requestId: number): Promise<GitConfigListAll> {
    if (!path || !isRemoteRepositoryKey(path)) return apiBase.gitConfigListAll(path, generation, requestId);
    const session = generation != null ? remoteBridgeSession(path, generation) : remoteSession(path);
    if (session.disconnected) {
      throw remoteError("remote_disconnected", "远端连接已断开，这次 Git 配置读取没有发送。");
    }
    const result = await remoteBridgeRead(session, "gitConfigListAll");
    return { ...bridgeField<GitConfigListAll>(result, "configAll"), generation: session.generation };
  },

  /**
   * 远端仓库没有专门的 op：按档案逐项调用 agent 现有的 gitConfigSet（local 作用域）。
   * 与本机一致，某一项失败不回滚已写项，结果里分别列出已写与失败。
   */
  async identityProfileApply(
    path: string,
    profileId: string,
    generation: number,
    requestId: number,
  ): Promise<IdentityApplyResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.identityProfileApply(path, profileId, generation, requestId);
    remoteBridgeSession(path, generation);
    const { profiles } = await apiBase.identityProfilesGet();
    const profile = profiles.find((item) => item.id === profileId);
    if (!profile) throw remoteError("identity_profile_missing", "找不到这个身份档案，可能已被删除。", generation);
    const setConfig = remoteOverrides.gitConfigSet as typeof apiBase.gitConfigSet;
    const written: string[] = [];
    const failed: IdentityApplyFailure[] = [];
    let config: GitConfigSnapshot | null = null;
    let current = generation;
    for (const [key, value] of identityConfigEntries(profile)) {
      try {
        config = await setConfig(path, "local", key, value, current, requestId);
        current = config.generation ?? remoteSession(path).generation;
        written.push(key);
      } catch (error) {
        const failure = normalizeError(error);
        failed.push({ key, code: failure.code, message: failure.message });
        // 继续尝试其余项：结果待确认或连接断开时它们在发送前就会以同一原因失败，不会写入。
        current = remoteSession(path).generation;
      }
    }
    if (!config) {
      config = await (remoteOverrides.gitConfigList as typeof apiBase.gitConfigList)(path, null, requestId);
    }
    return { generation: remoteSession(path).generation, profileId, written, failed, config };
  },

  async ignoreFileRead(path: string, kind: IgnoreFileKind, generation: number, requestId: number): Promise<IgnoreFileContent> {
    if (!isRemoteRepositoryKey(path)) return apiBase.ignoreFileRead(path, kind, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "ignoreFileRead", { kind });
    return { ...bridgeField<IgnoreFileContent>(result, "ignoreFile"), generation: session.generation };
  },

  async ignoreFileWrite(
    path: string,
    kind: IgnoreFileKind,
    content: string,
    expectedHash: string | null,
    generation: number,
    requestId: number,
  ): Promise<IgnoreFileWriteResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.ignoreFileWrite(path, kind, content, expectedHash, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    const value = await remoteGitResult<IgnoreFileWriteResult>(session, generation, "ignoreFileWrite", "ignoreFile", {
      kind,
      content,
      expectedHash,
    });
    return { ...value, file: { ...value.file, generation: value.generation } };
  },

  async ignoredTrackedFiles(path: string, generation: number, requestId: number): Promise<IgnoredTrackedFiles> {
    if (!isRemoteRepositoryKey(path)) return apiBase.ignoredTrackedFiles(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "ignoredTrackedFiles");
    return { ...bridgeField<IgnoredTrackedFiles>(result, "ignoredTracked"), generation: session.generation };
  },

  async untrackPaths(path: string, paths: string[], generation: number, requestId: number): Promise<UntrackResult> {
    if (!isRemoteRepositoryKey(path)) return apiBase.untrackPaths(path, paths, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    return remoteGitResult(session, generation, "untrackPaths", "untrack", { paths });
  },

  async discardBackupsList(path: string, generation: number, requestId: number): Promise<DiscardBackupList> {
    if (!isRemoteRepositoryKey(path)) return apiBase.discardBackupsList(path, generation, requestId);
    const session = remoteBridgeSession(path, generation);
    const result = await remoteBridgeRead(session, "discardBackupsList");
    return { ...bridgeField<DiscardBackupList>(result, "discardBackups"), generation: session.generation };
  },

  async discardBackupRestore(
    path: string,
    id: string,
    paths: string[] | null,
    overwrite: string[],
    generation: number,
    requestId: number,
  ): Promise<DiscardRestoreResult> {
    if (!isRemoteRepositoryKey(path)) {
      return apiBase.discardBackupRestore(path, id, paths, overwrite, generation, requestId);
    }
    const session = remoteBridgeSession(path, generation);
    // `id` 是远端协议帧的保留字段，备份清单 ID 以 backupId 发送。
    return remoteGitResult(session, generation, "discardBackupRestore", "discardRestore", {
      backupId: id,
      ...(paths ? { paths } : {}),
      ...(overwrite.length > 0 ? { overwrite } : {}),
    });
  },
};

/** R9：身份档案要写入的 local 配置项（按写入顺序）；空值不写。 */
function identityConfigEntries(profile: IdentityProfile): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  if (profile.userName.trim()) entries.push(["user.name", profile.userName.trim()]);
  if (profile.userEmail.trim()) entries.push(["user.email", profile.userEmail.trim()]);
  if (profile.signingFormat) entries.push(["gpg.format", profile.signingFormat]);
  if (profile.signingKey) entries.push(["user.signingkey", profile.signingKey]);
  if (profile.signCommits != null) entries.push(["commit.gpgsign", profile.signCommits ? "true" : "false"]);
  return entries;
}

/**
 * 同一个 api 对象：未覆盖的方法遇到远端仓库键时明确失败，
 * 不会把 ssh 仓库键当成路径交给本机 Git。
 */
function withRemoteDispatch(base: typeof apiBase): typeof apiBase & typeof apiExtras {
  return new Proxy(base as typeof apiBase & typeof apiExtras, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in apiExtras) {
        return (apiExtras as Record<string, unknown>)[prop];
      }
      if (typeof prop === "string" && prop in remoteOverrides) {
        return remoteOverrides[prop];
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function" || typeof prop !== "string") return value;
      return (...args: unknown[]) => {
        const first = args[0];
        if (typeof first === "string" && isRemoteRepositoryKey(first)) {
          return Promise.reject(
            remoteError("remote_unsupported", "远端仓库暂不支持这个操作（" + prop + "）。"),
          );
        }
        return (value as (...inner: unknown[]) => unknown)(...args);
      };
    },
  });
}

export const api = withRemoteDispatch(apiBase);

