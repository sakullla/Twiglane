<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import * as apiModule from "./lib/api";
  import { api, listenEvent, pickDirectory, pickFile, remoteHasCapability, type ClioraReviewRequest, type LinkedWorktreeRemoval } from "./lib/api";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "./lib/diff-prefs.svelte";
  import {
    commandAvailable,
    commandById,
    commandReason,
    OVERFLOW_COMMAND_ICONS,
    OVERFLOW_COMMAND_IDS,
    paletteItems,
    suggestedCommands,
    REPO_SWITCH_PREFIX,
    switchBlocked,
    switchBlockedReason,
    writesDirectly,
    type CommandState,
  } from "./lib/commands";
  import type { SettingsEntry } from "./lib/settings-navigation";
  import { hasInteractionLayer } from "./lib/interaction-layers";
  import { emptyTrail, leavePoint, travel, type BlamePosition, type FilePosition, type NavigationControls } from "./lib/navigation";
  import { createWorkbenchObjects, type ReadPhase, type SidebarSource } from "./lib/workbench-objects.svelte";
  import { LatestReadQueue } from "./lib/latest-read";
  import { findSeed, focusFindTarget, seedInput, selectedText } from "./lib/find-seed";
  import { createDocumentSession } from "./lib/document-session.svelte";
  import { shortOid } from "./lib/history";
  import { FULL_FILE_CONTEXT, diffToolsKey, finishDiffAttempt, reuseDiffContent, type DiffToolId, type HunkNavReport } from "./lib/diff";
  import { DraftBuffer } from "./lib/draft";
  import {
    beginClioraReview,
    clioraBaseline,
    clioraReview,
    clioraReturnOutcome,
    clioraSourceAcceptedAt,
    forgetClioraSourceUnless,
    hydrateClioraReviews,
    clioraSourceEpoch,
    sameWorktreePath,
    watchClioraReviewLinks,
  } from "./lib/cliora-review.svelte";
  import {
    commentDraftCount,
    commentLines,
    commentScopeKey,
    commentsIn,
    staleBatches as staleCommentBatches,
    unsentCommentCount,
    type CommentScope,
    type ReviewCommentAnchor,
  } from "./lib/review-comments.svelte";
  import {
    createReviewActions,
    reviewSourceEntries,
    shownOnBar,
    worktreeFallbackToken,
    type CommentDraftPurpose,
    type ReviewCloseImpact,
    type TaskScopeSnapshot,
  } from "./lib/review-actions.svelte";
  import {
    exportLocalReviewMarkdownFile,
    formatLocalReviewMarkdown,
    localReview,
    localReviewMatches,
    selectLocalReviewRepo,
    startLocalCompareReview,
    startLocalWorktreeReview,
  } from "./lib/local-review.svelte";
  import { failureReason, reviewCompletion, type ReviewCompletionModel, type ReviewWorktreeState } from "./lib/review-completion";
  import { BUSY_REASON, displayPath, relativeTime } from "./lib/ui";
  import type { ReviewQueueControl, ReviewWorkbenchBlock } from "./lib/components/review/ReviewWorkbench.svelte";
  import { recordRevocations } from "./lib/review-workbench.svelte";
  import { fileEditor, type DirtyEditorEntry, type EditContext } from "./lib/file-editor.svelte";
  import { evictFilesReading } from "./lib/files.svelte";
  import { BackgroundTabs } from "./lib/background-tabs";
  import { createRepoTabsStore, isTabClean, tabKeyFor, type RepoTab } from "./lib/repo-tabs.svelte";
  import { projectLocations, type ProjectLocation } from "./lib/batch-sync";
  import { exitGuard, type ExitRequest } from "./lib/exit-guard";
  import { normalizeError } from "./lib/errors";
  import { clioraLinkFailureNotice } from "./lib/cliora-link-errors";
  import { showMergeAbort } from "./lib/resolve";
  import { clampWidth, FALLBACK_POLL_MS, shouldPoll, WORKBENCH_INSET } from "./lib/layout";
  import { createWorkbenchLayout } from "./lib/workbench-layout.svelte";
  import {
    beginReviewProgress,
    isReviewedIn,
    localReviewScope,
    markReviewedIn,
    hydrateStoredReviewProgress,
    onStoredReviewProgressChanged,
    reviewTokens,
    taskReviewScope,
    unmarkReviewedIn,
    type ReviewTarget,
  } from "./lib/review-progress.svelte";
  import { branchLabel, commitScope, createSelectionResolver, dependencyNote, fileStageSide, filterRows, forcePushOffered, groupFiles, hasSide, retainSelection, selectionAfterEdit } from "./lib/labels";
  import { startDesktopMeasure } from "./lib/measure";
  import { updateState, watchUpdateAvailable } from "./lib/update.svelte";
  import { isImeComposing, isTextEntry, shortcutCommand } from "./lib/shortcuts";
  import { effectiveShortcutLabel, loadShortcutOverrides } from "./lib/shortcut-bindings.svelte";
  import { getRecentBranches, previousRecentBranch, recordRecentBranch, removeRecentBranch } from "./lib/recent-branches";
  import { SUBMODULE_STATE_LABEL, submoduleCommitDetail, submoduleRepositoryPath } from "./lib/submodule";
  import type {
    AppFailure,
    AuthTarget,
    AutolinkRule,
    BisectActionResult,
    BisectState,
    BisectVerdict,
    CleanResult,
    CliLaunchRequest,
    CommitFileChange,
    CommitOptions,
    ExternalToolKind,
    ExternalToolLaunchRequest,
    ExternalToolsConfig,
    IdentityApplyResult,
    IdentityProfile,
    IdentityProfilesState,
    PatchExportSource,
    ResetResult,
    RestoreCommitFileMode,
    RestoreCommitFilePreview,
    BranchRecord,
    BranchTrack,
    SubmoduleEntry,
    SwitchWithStashResult,
    ReflogRestoreResult,
    InteractiveRebaseResult,
    BatchDeleteResult,
    CompareRef,
    DiffAlgorithm,
    DiffContextSlice,
    DiffHunk,
    DiffSide,
    DiffLineSelection,
    DiffResponse,
    FileEntryAction,
    FileEntryRequest,
    FileEntryResult,
    FileRow,
    FileSelection,
    GitInfo,
    FileChange,
    HttpCredential,
    OpenedRepository,
    PanelWidths,
    PreviewSources,
    RecentRepo,
    WorktreeBranchPlan,
    WorktreeItem,
    WorktreePrunePreview,
    WorktreeRemoval,
    RepoChanged,
    RepoHead,
    RemoteProjectHost,
    StashRecord,
    StatusSnapshot,
    HistoryCommit,
    HistoryMenuMode,
    PullIntegration,
    TagRecord,
    TagSortOrder,
    RepositoryEditSnapshot,
    TaskFileChange,
    TaskModal,
    TaskRequest,
    TaskSummary,
    TerminalPrefs,
    TerminalProfile,
    Theme,
    WorkspaceView,
  } from "./lib/types";
  import { TERMINAL_FONT_DEFAULT, clampFontSize } from "./lib/terminal";
  import {
    batchSummary,
    batchTargets,
    fileNavState,
    formatBytes,
    commitBlocker,
    hasCommitSummary,
    hueOf,
    orderedRows,
    rowsInSelection,
    sameSelection,
    type FileNavState,
    type ReviewQueueState,
  } from "./lib/ui";
  import { pendingPanel, projectPanel, taskPanels } from "./lib/task-panels.svelte";
  import PendingTask from "./lib/components/PendingTask.svelte";
  import RemoteOpenStatus from "./lib/components/RemoteOpenStatus.svelte";
  import RemoteDirectoryBrowser, { remoteChildPath, remoteCreatePathReason } from "./lib/components/RemoteDirectoryBrowser.svelte";
  import RemoteOpenProgress, { remoteOpenNextStep, remoteOpenPhases } from "./lib/components/RemoteOpenProgress.svelte";
  import type { RemoteOpenFeedback, RemoteReconnectResult } from "./lib/api";
  import type { MergeMode } from "./lib/components/MergeSetup.svelte";
  import BranchSwitcher from "./lib/components/BranchSwitcher.svelte";
  import CommandPalette from "./lib/components/CommandPalette.svelte";
  import ConfirmDialog from "./lib/components/ConfirmDialog.svelte";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "./lib/components/ContextMenu.svelte";
  import {
    copyPathEntries,
    ignoreSubmenu,
    joinMenuGroups,
    openTargetsMenuEntries,
    revealInSystemLabel,
  } from "./lib/menu-helpers";
  import {
    externalToolLabel,
    unconfiguredReason,
    withRepoDefault,
    type ExternalToolContext,
    type ExternalToolRequest,
  } from "./lib/external-tools";
  import Toasts from "./lib/components/Toasts.svelte";
  import { toasts, type ToastAction, type ToastTone } from "./lib/toasts.svelte";
  import { StageQueue } from "./lib/stage-queue.svelte";
  import { effectiveIdentity, matchProfile, dismissIdentityPrompt } from "./lib/identity";
  import DiscardBackups from "./lib/components/DiscardBackups.svelte";
  import IgnoreRulesDialog, { ignoreRulesUnavailableReason } from "./lib/components/IgnoreRulesDialog.svelte";
  import Modal, { openModalCount } from "./lib/components/Modal.svelte";
  import CommitDraft, {
    applyFixupPrefix,
    countActiveCommitOptions,
    DEFAULT_COMMIT_OPTIONS,
    type CommitAuthorSuggestion,
    type RecentCommitMessage,
  } from "./lib/components/CommitDraft.svelte";
  import DetailDialog from "./lib/components/DetailDialog.svelte";
  import DiffView from "./lib/components/DiffView.svelte";
  import DocumentDialog from "./lib/components/DocumentDialog.svelte";
  import FileList from "./lib/components/FileList.svelte";
  import Icon from "./lib/components/Icon.svelte";
  import MergeBanner from "./lib/components/MergeBanner.svelte";
  import BisectBanner from "./lib/components/BisectBanner.svelte";
  import {
    type QuickRewriteCommit,
    type QuickRewriteMode,
    type QuickRewriteOutcome,
  } from "./lib/components/QuickCommitRewriteModal.svelte";
  import MultiFileDiff from "./lib/components/MultiFileDiff.svelte";
  import BlamePane from "./lib/components/BlamePane.svelte";
  import PaneResizer from "./lib/components/PaneResizer.svelte";
  import PublishModal from "./lib/components/PublishModal.svelte";
  import ActivityLogPanel from "./lib/components/ActivityLogPanel.svelte";
  import RepositoryFiles from "./lib/components/RepositoryFiles.svelte";
  import RecoveryActions from "./lib/components/RecoveryActions.svelte";
  import RepoDialogs from "./lib/components/RepoDialogs.svelte";
  import SyncAuthDialog from "./lib/components/SyncAuthDialog.svelte";
  import { AUTO_FETCH_CHOICES, AutoFetchScheduler } from "./lib/auto-fetch.svelte";
  import { RemoteConnectionMonitor } from "./lib/remote-connection.svelte";
  import ShortcutHelpModal from "./lib/components/ShortcutHelpModal.svelte";
  import { scopedSelectAll } from "./lib/select-scope";
  import OverviewNavigation from "./lib/components/OverviewNavigation.svelte";
  import { favoriteLocations, overviewIdentity, OverviewHistory, OverviewVerification } from "./lib/overview";
  import ProjectOverview from "./lib/components/ProjectOverview.svelte";
  import RepoTabBar from "./lib/components/RepoTabBar.svelte";
  import StashInlineView from "./lib/components/StashInlineView.svelte";
  import WorkbenchSidebar, { type SidebarReading, type SidebarRefTarget } from "./lib/components/WorkbenchSidebar.svelte";
  import type { HistoryExternalRefFilter } from "./lib/components/HistoryPanel.svelte";
  import SelectMenu, { type SelectMenuOption } from "./lib/components/SelectMenu.svelte";
  import { projectInitial } from "./lib/workspaces";
  import { checkoutKey, projectLocationRepo, projectMemberForCheckout, projectRepos, withoutProjectLocation, type Projects, type WorkspaceCheckout, type WorkspacePreview, type WorkspaceRepository } from "./lib/workspaces";
  import { CheckoutContexts } from "./lib/checkout-context";
  import { baseName, normalizeRepoPath } from "./lib/recent";
  import RepoSwitcher, {
    evictWorktreeCache,
    isSameOpenedRemoteRepo,
    refreshWorktreeOverviewCache,
  } from "./lib/components/RepoSwitcher.svelte";
  import { pruneStagedMarks } from "./lib/staged-review";
  import ReviewWorkbench from "./lib/components/review/ReviewWorkbench.svelte";
  import ReviewSourceCard, { type StandaloneReviewSummary } from "./lib/components/review/ReviewSourceCard.svelte";
  import ReviewCompletionBar from "./lib/components/review/ReviewCompletionBar.svelte";
  import TerminalPanel, { TERMINAL_CLOSE_REQUESTED_EVENT } from "./lib/components/TerminalPanel.svelte";
  import ExitGuard from "./lib/components/ExitGuard.svelte";
  import { CloneTasks, type CloneTask } from "./lib/clone-task.svelte";
  import CloneProgress from "./lib/components/CloneProgress.svelte";
  import StatusBar from "./lib/components/StatusBar.svelte";
  import WorkbenchToolbar from "./lib/components/WorkbenchToolbar.svelte";
  import TitleBar from "./lib/components/TitleBar.svelte";
  import ViewSwitcher from "./lib/components/ViewSwitcher.svelte";
  import type { TagReading } from "./lib/tags";
  import TagManager, { evictTagVerifyCache, type TagBranchRequest } from "./lib/components/TagManager.svelte";
  import { changelogJobs, runningChangelogJobs } from "./lib/components/tags/changelog-jobs.svelte";
  import {
    isRemoteRepositoryKey,
    parseRemoteRepositoryKey,
    remoteRepositoryKey,
    normalizeRemotePath,
    remoteReviewPort,
    repositoryBaseName,
    type RemoteConnectionProgress,
    type RemoteOpenPhase,
    type RemoteProvision,
    type RemoteReviewSource,
    type RemoteTarget,
  } from "./lib/remote-worktree";
  import Welcome from "./lib/components/Welcome.svelte";
  import { createQuietActivity } from "./lib/quiet-activity";
  import { setAbbrevLength } from "./lib/abbrev.svelte";
  import { trackingSummary } from "./lib/branches";
  import { codePrefs, syncCodePrefsCss } from "./lib/code-prefs.svelte";

  /* 外观：三态选择 + 系统解析。documentElement 上只写 light / dark，
     "system" 由 matchMedia 解析，并跟随系统变化（R14/T2 的 Theme 收口在这里）。 */
  const selectedReads = new LatestReadQueue();
  const stashReads = new LatestReadQueue();
  const objects = createWorkbenchObjects();
  onDestroy(() => {
    selectedReads.close();
    stashReads.close();
    objects.reset();
  });
  const DARK_QUERY = "(prefers-color-scheme: dark)";

  function systemPrefersDark(): boolean {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    return window.matchMedia(DARK_QUERY).matches;
  }

  /** 原生侧首帧脚本注入的已保存主题；不在 Tauri 中（测试、预览）时回落到默认深色。 */
  function initialTheme(): Theme {
    const injected = (globalThis as { __TWIGLANE_INITIAL_THEME__?: unknown }).__TWIGLANE_INITIAL_THEME__;
    return injected === "light" || injected === "dark" || injected === "system" ? injected : "dark";
  }

  function resolveTheme(choice: Theme, systemDark: boolean): "light" | "dark" {
    if (choice === "system") return systemDark ? "dark" : "light";
    return choice;
  }

  let systemDark = $state(systemPrefersDark());
  let theme = $state<Theme>(initialTheme());
  let pullIntegration = $state<PullIntegration>("merge");
  /** 后台自动获取间隔（分钟），0 为关闭（默认）。 */
  let autoFetchMinutes = $state(0);
  let branchGroups = $state(true);
  /** 设置里的「显示文件视图」：关闭后左栏只有改动与历史，文件视图不挂载。 */
  let filesViewEnabled = $state(true);
  /** 左栏「标签」视图：新用户默认开启（由后端设置默认值决定），已有的显式设置保持；读到设置前不显示。 */
  let tagsViewEnabled = $state(false);
  /** 标题栏后退 / 前进箭头导航按钮：默认关闭，可在设置 → 外观中开启。 */
  let titlebarNavigation = $state(false);
  /** R2：实验性新工作台架构开关（默认关闭；持久化至 state.json，支持无损双向切换）。 */
  let experimentalWorkbench = $state(false);
  let experimentalSwitching = $state(false);
  /** 实验性多仓标签状态：每实例独立，持久化标签清单至 localStorage。 */
  const workbenchTabs = createRepoTabsStore();
  let repoTabBar = $state<ReturnType<typeof RepoTabBar>>();
  let overviewWritingKey = $state<string | null>(null);
  let managerWriting = $state(false);
  const workbenchOverviewWriting = $derived(overviewWritingKey !== null || managerWriting);
  let overviewPanel = $state<ReturnType<typeof ProjectOverview>>();
  let stashPanel = $state<ReturnType<typeof StashInlineView>>();
  let stashWriting = $state(false);
  let inlineStash = $state.raw<StashRecord | null>(null);
  let inlineStashBranchPromptSeq = 0;
  let inlineStashBranchPrompt = $state.raw<{ oid: string; serial: number } | null>(null);
  function clearInlineStash() {
    inlineStash = null;
    inlineStashBranchPrompt = null;
  }
  function openInlineStash(record: StashRecord, promptBranch = false) {
    if (stashWriting) return;
    inlineStash = record;
    if (promptBranch) {
      inlineStashBranchPromptSeq += 1;
      inlineStashBranchPrompt = { oid: record.oid, serial: inlineStashBranchPromptSeq };
    } else {
      inlineStashBranchPrompt = null;
    }
  }
  let historyExternalRefFilter = $state.raw<HistoryExternalRefFilter | null>(null);
  let historyExternalRefSerial = 0;
  let workbenchTracking = $state.raw<{ repo: string; tracks: BranchTrack[] } | null>(null);
  const OVERVIEW_STATUS_CACHE_LIMIT = 256;
  const overviewStatusCache = new SvelteMap<string, WorktreeItem>();

  function recordOverviewStatuses(items: readonly WorktreeItem[]) {
    for (const item of items) {
      const key = tabKeyFor(item.path);
      overviewStatusCache.delete(key);
      overviewStatusCache.set(key, item);
    }
    while (overviewStatusCache.size > OVERVIEW_STATUS_CACHE_LIMIT) {
      const oldest = overviewStatusCache.keys().next().value;
      if (oldest === undefined) break;
      overviewStatusCache.delete(oldest);
    }
  }

  /** 总览角标只提示冲突、缺失和未知。改动与待同步由列表筛选给出数量。 */
  function overviewItemNeedsAttention(item: WorktreeItem): boolean {
    return item.missing || item.status === "unknown" || (item.conflicted ?? 0) > 0 || item.dirty === null;
  }

  const backgroundTabs = new BackgroundTabs(
    workbenchTabs,
    async (paths, id) => {
      const overview = typeof api.tabStatusPoll === "function"
        ? await api.tabStatusPoll(paths, id)
        : await api.worktreeOverview(paths, id);
      if (overview?.items?.length) recordOverviewStatuses(overview.items);
      return overview;
    },
  );
  let repoTerminalCounts = $state<Record<string, number>>({});
  type TabCloseTerminalChoice = "cancel" | "keep" | "terminate";
  let tabCloseTerminalConfirm = $state<{
    title: string;
    message: string;
    targets: { name: string; detail: string }[];
    resolve: (choice: TabCloseTerminalChoice) => void;
  } | null>(null);
  let sidebarStashDeleteConfirm = $state<StashRecord | null>(null);
  let sidebarStashDeleteBusy = $state(false);
  /** 标签视图与标签弹窗共享的排序偏好：默认按时间倒序。 */
  let tagSort = $state<TagSortOrder>("time");
  /** 提交历史单提交右键菜单模式：默认折叠二级子菜单，可切换为全展开平铺。 */
  let historyMenuMode = $state<HistoryMenuMode>("nested");
  /** R2：全局差异计算算法（设置 → 仓库）；默认 myers。 */
  let diffAlgorithm = $state<DiffAlgorithm>("myers");
  /** R5：按仓库键存储的提交说明自动链接规则表（仅存于 state.json）。 */
  let autolinks = $state<Record<string, AutolinkRule[]>>({});
  /** 设置里的「创建 MR / PR」：默认关闭；关闭时不做平台探测、不读令牌、不展示创建入口。 */
  let changeRequestsEnabled = $state(false);
  let resolvedTheme = $derived(resolveTheme(theme, systemDark));

  $effect(() => {
    if (typeof document !== "undefined") document.documentElement.dataset.theme = resolvedTheme;
  });

  syncCodePrefsCss(codePrefs.fontSize);
  $effect(() => {
    syncCodePrefsCss(codePrefs.fontSize);
  });

  let widths = $state<PanelWidths>({ sidebar: 256, files: 360 });
  let opened = $state.raw<OpenedRepository | null>(null);
  let recent = $state.raw<RecentRepo[]>([]);
  let projects = $state.raw<Projects>({ hostId: "", projects: [] });
  let remoteProjectHosts = $state.raw<RemoteProjectHost[]>([]);
  /** 标题栏所选业务项目跨启动保留；存储不可用时退回「全部仓库」，项目已不存在时由 loadProjects 清掉。 */
  const SELECTED_PROJECT_KEY = "twiglane.selectedProject";
  function readSelectedProject(): string | null {
    try { return globalThis.localStorage?.getItem(SELECTED_PROJECT_KEY) || null; } catch { return null; }
  }
  let selectedProjectId = $state<string | null>(readSelectedProject());
  $effect(() => {
    const id = selectedProjectId;
    try {
      if (id) globalThis.localStorage?.setItem(SELECTED_PROJECT_KEY, id);
      else globalThis.localStorage?.removeItem(SELECTED_PROJECT_KEY);
    } catch { /* 存储不可用时只在本次会话内记住 */ }
  });
  let projectManagerOpen = $state(false);
  let projectManagerSuspended = $state(false);

  async function openManagedRepo(path: string, projectHostId?: string) {
    if (projectManagerSuspended) return;
    // 只卸载模态层，让切仓和草稿确认可以执行。失败或取消时复用管理页及总览现场。
    projectManagerSuspended = true;
    try {
      await tick();
      if (await openRecent(path, undefined, undefined, projectHostId)) projectManagerOpen = false;
    } finally {
      projectManagerSuspended = false;
    }
  }
  let projectInitialPreview = $state<WorkspacePreview | null>(null);
  let projectFailure = $state<string | null>(null);
  let projectsSerial = 0;
  let lastProjectsLoadAt = 0;
  const PROJECT_FOCUS_THROTTLE_MS = 3_000;
  const selectedProject = $derived(projects.projects.find((p) => p.manifest.workspaceId === selectedProjectId) ?? null);
  /** 标题栏项目下拉：「全部仓库」在前，项目带首字徽章、仓库数与来源。 */
  const projectMenuOptions = $derived<SelectMenuOption[]>([
    { value: "", label: "全部仓库", detail: "不按项目筛选，列出最近使用的仓库", icon: "history" },
    ...projects.projects.map((project) => ({
      value: project.manifest.workspaceId,
      label: project.manifest.name,
      detail: `${project.manifest.repositories.length} 个仓库${project.error ? " · 名单待处理" : ""}`,
      badge: projectInitial(project.manifest.name),
      hue: hueOf(project.manifest.workspaceId),
      tag: project.sourcePath ? "共享" : undefined,
    })),
  ]);
  const projectCheckout = $derived.by((): WorkspaceCheckout | null => {
    if (!opened) return null;
    const { path: key, name, remotePath } = opened.summary;
    if (!isRemoteRepositoryKey(key)) return { hostId: projects.hostId, path: key, key, name };
    const hostId = opened.remoteProjectHostId;
    return hostId && remotePath ? { hostId, path: remotePath, key, name } : null;
  });
  const switcherRepos = $derived(projectRepos(selectedProject, projects.hostId, recent, opened?.summary.path, remoteProjectHosts, projectCheckout));
  const directMember = $derived(selectedProject && projectCheckout ? projectMemberForCheckout(selectedProject, projectCheckout.hostId, projectCheckout.path, []) : null);
  let linkedMember = $state.raw<WorkspaceRepository | null>(null);
  const currentProjectRepository = $derived(directMember ?? linkedMember);
  const currentProjectMember = $derived(currentProjectRepository !== null);
  /** 名单本身的问题：读取失败或留存的是待处理快照。两者都让「属于哪个项目」不可信，必须说出区别。 */
  const projectProblem = $derived(projectFailure ?? selectedProject?.error ?? null);
  /** 当前仓库不在所选项目里（含附属 worktree 也没归属到成员）；归属仍由 projectMemberForCheckout 判断。 */
  const projectOutside = $derived(selectedProject !== null && opened !== null && !currentProjectMember);
  /** 项目标签上的可见状态字：项目外、名单待处理都要有文字，不能只留提示点与悬浮说明（R2）。 */
  const projectScopeTag = $derived(projectProblem ? "名单待处理" : projectOutside ? "项目外" : "");

  /** 标签配色与文字同序判定：名单问题优先。两种异常同时成立时，配色不能反过来指向「项目外」。 */
  const projectScopeTone = $derived(projectProblem ? "broken" : projectOutside ? "outside" : undefined);
  /**
   * 仓库弹层顶部的范围说明：当前仓库不属于所选项目、或名单读不到时，说清实际关系并给出下一步。
   * 只描述已有事实，不因为「看起来该属于」去改写范围或换个仓库顶替。
   */
  const projectScopeHint = $derived.by((): { kind: "outside" | "broken"; text: string; action: "all" | "refresh"; label: string } | null => {
    if (projectFailure) return { kind: "broken", text: `项目名单读取失败（${projectFailure}）`, action: "refresh", label: "重试读取" };
    if (selectedProject?.error) return { kind: "broken", text: `项目名单待处理（${selectedProject.error}）`, action: "refresh", label: "刷新清单" };
    if (projectOutside && selectedProject) {
      return {
        kind: "outside",
        text: `当前仓库 ${opened?.summary.name ?? ""} 不在「${selectedProject.manifest.name}」中：下面只列出该项目的仓库。`,
        action: "all",
        label: "改看全部仓库",
      };
    }
    return null;
  });
  const projectAvailableCount = $derived(
    selectedProject
      ? selectedProject.manifest.repositories.filter((repo) => repo.locations.some((location) => projectLocationRepo(location, repo.name, projects.hostId, remoteProjectHosts))).length
      : 0,
  );
  $effect(() => {
    const current = projectCheckout;
    const project = selectedProject;
    linkedMember = null;
    if (!current || !project || directMember) return;
    const memberPaths = project.manifest.repositories.flatMap((repo) => repo.locations
      .filter((location) => location.hostId === current.hostId).map((location) => location.path));
    const paths = [...new Set([current.path, ...memberPaths])];
    let alive = true;
    if (paths.length === 1) return;
    const read = isRemoteRepositoryKey(current.key) ? api.linkedWorktreeHeads(current.key, paths) : api.repoHeads(paths);
    void read.then((heads) => {
      if (alive) linkedMember = projectMemberForCheckout(project, current.hostId, current.path, heads ?? []);
    }).catch(() => {});
    return () => { alive = false; };
  });
  async function loadProjects(refresh = false) {
    const serial = ++projectsSerial;
    lastProjectsLoadAt = Date.now();
    try {
      let next = await api.workspaceList();
      if (refresh) for (const project of next.projects.filter((p) => p.sourcePath)) {
        if (serial !== projectsSerial) return;
        next = await api.workspaceRefresh(project.manifest.workspaceId);
      }
      if (serial !== projectsSerial) return;
      projects = next;
      lastProjectsLoadAt = Date.now();
      if (selectedProjectId !== null && !next.projects.some((p) => p.manifest.workspaceId === selectedProjectId)) {
        selectedProjectId = null;
      }
      projectFailure = null;
    } catch (error) { if (serial === projectsSerial) projectFailure = normalizeError(error).message; }
  }
  function acceptProjects(next: Projects) {
    projectsSerial += 1;
    lastProjectsLoadAt = Date.now();
    projects = next;
    if (selectedProjectId !== null && !next.projects.some((p) => p.manifest.workspaceId === selectedProjectId)) {
      selectedProjectId = null;
    }
    projectFailure = null;
  }
  function refreshProjectsOnFocus() {
    if (writeLocked || !projects.projects.some((p) => p.sourcePath)) return;
    if (Date.now() - lastProjectsLoadAt < PROJECT_FOCUS_THROTTLE_MS) return;
    void loadProjects(true);
  }
  function selectProject(id: string | null) {
    if (workbenchWriting) return;
    overviewView = "recent";
    selectedProjectId = id;
    if (id) void loadProjects(true);
  }
  function closeProjectManager() {
    projectInitialPreview = null;
    projectManagerFocus = null;
    projectManagerOpen = false;
  }

  function manageProjects() { closeSwitcher(); projectManagerFocus = null; projectManagerOpen = true; void loadProjects(); }
  /** 管理页直接定位到某个项目并展开动作（标题栏项目菜单右键）。 */
  let projectManagerFocus = $state<{ id: string; repositoryId?: string; action: "rename" | "members" | "delete" | null } | null>(null);
  function manageProject(id: string, action: "rename" | "members" | "delete" | null, repositoryId?: string) {
    closeSwitcher();
    projectManagerFocus = { id, action, repositoryId };
    projectManagerOpen = true;
    void loadProjects();
  }
  /** 标题栏项目下拉的选项右键：应用自己的菜单代替 WebView 原生菜单。 */
  function projectOptionMenu(option: SelectMenuOption): ContextMenuEntry[] {
    const blocked = writeLocked ? switchBlockedReason(commandState) : undefined;
    if (!option.value) {
      return [
        { id: "select", label: "按最近使用列出仓库", icon: "history", disabledReason: selectedProjectId === null ? "已经是全部仓库" : undefined, run: () => selectProject(null) },
        { separator: true },
        { id: "manage", label: "管理项目…", icon: "settings", disabledReason: blocked, run: manageProjects },
      ];
    }
    const project = projects.projects.find((p) => p.manifest.workspaceId === option.value);
    const id = option.value;
    return [
      { id: "select", label: "切换到此项目", icon: "check-circle", disabledReason: selectedProjectId === id ? "已经是当前项目" : undefined, run: () => selectProject(id) },
      { id: "refresh", label: "刷新清单", icon: "refresh", run: () => void api.workspaceRefresh(id).then(acceptProjects, (error: unknown) => showError(error)) },
      { separator: true },
      { id: "rename", label: "重命名…", icon: "pencil", disabledReason: blocked ?? (project?.error ? "名单待处理，请先在管理项目中刷新或重新预览" : undefined), run: () => manageProject(id, "rename") },
      { id: "members", label: "编辑成员…", icon: "folder-plus", disabledReason: blocked, run: () => manageProject(id, "members") },
      { id: "manage", label: "在管理项目中打开…", icon: "settings", disabledReason: blocked, run: () => manageProject(id, null) },
      { separator: true },
      { id: "delete", label: project?.sourcePath ? "取消关联清单…" : "删除项目…", icon: "trash", danger: true, disabledReason: blocked, run: () => manageProject(id, "delete") },
    ];
  }
  /** 项目下拉里「管理项目…」的哨兵值：选中它只打开管理弹窗，不改变当前项目。 */

  // TaskScopeSnapshot（任务页报告的已解析范围）定义在 review-actions。
  interface ReadingContext {
    view: WorkspaceView; selected: FileSelection | null; selectedSet: FileSelection[]; query: string;
    historyPath: string | null; historyQuery: string; taskRequest: TaskRequest | null;
    taskSelectedPath: string | null;
    taskScope: TaskScopeSnapshot | null;
  }
  const readingContexts = new CheckoutContexts<ReadingContext>();
  const sidebarContexts = new CheckoutContexts<SidebarReading>();
  const tagContexts = new CheckoutContexts<TagReading>();
  let git = $state<GitInfo | null>(null);
  /** 关闭了常驻的 Git 诊断通知条；起始页的空状态入口不受影响（R13 仍要能诊断）。 */
  let gitDismissed = $state(false);
  let warning = $state<string | null>(null);
  /** 同一条提示条既显示失败也显示"部分完成"：只有前者是错误色。 */
  let bannerTone = $state<"error" | "warn">("error");
  let banner = $state<string | null>(null);
  /** 错误提示的原始诊断：只挂在产生它的那条提示上，提示被换掉后不再显示。 */
  let bannerDetail = $state<{ banner: string; text: string } | null>(null);
  let live = $state("正在准备 Twiglane");
  let badgeNames = $derived.by(() => {
    const names = recent.map((item) => item.name);
    const current = opened?.summary.name;
    if (current !== undefined && !names.includes(current)) names.push(current);
    return names;
  });
  let repositoryEpoch = 0;
  const objectScope = $derived(opened ? { repo: opened.summary.path, epoch: repositoryEpoch, generation: opened.generation } : null);
  const sidebarBranches = $derived(objects.branches.view(objectScope));
  const sidebarTags = $derived(objects.tags.view(objectScope));
  const sidebarTrees = $derived(objects.worktrees.view(objectScope));
  const sidebarLegacyStashes = $derived(objects.legacyStashes.view(objectScope));
  let refreshTask: { epoch: number; again: boolean; promise: Promise<boolean> } | null = null;
  /**
   * 状态栏右下角的「刷新中」：工作区重新验证与历史面板的后台重读合并成一条安静的指示。
   * 与写入、首次读取分开；很快结束的不闪，出现后至少停留一小段，连续的监听刷新不会让它一闪一闪。
   */
  let refreshActive = $state(false);
  let refreshSerial = 0;
  let workspaceRefreshing = false;
  let historyRefreshing = false;
  const refreshIndicator = createQuietActivity((visible) => (refreshActive = visible));
  onDestroy(() => refreshIndicator.reset());

  function syncRefreshIndicator() {
    refreshIndicator.set(workspaceRefreshing || historyRefreshing);
  }

  function reportHistoryActivity(active: boolean) {
    historyRefreshing = active;
    syncRefreshIndicator();
  }
  let draggingRepository = $state(false);
  let draft = $state("");
  /**
   * R5：上一次提交失败的原因。它只在提交区就地显示（CommitDraft 的 data-commit-error），
   * 与右下角通知条并行而不是替代——通知条会自己消失，提交区这份留到下次尝试或说明改动为止。
   */
  let commitError = $state<string | null>(null);
  /** 焦点文件：单选时就是选中文件，多选时是当前定位到的文件块。 */
  let selected = $state<FileSelection | null>(null);
  /** 多选集合：不足两项时为空，主内容区走单文件差异（R19）。 */
  let selectedSet = $state.raw<FileSelection[]>([]);
  let fileList = $state<ReturnType<typeof FileList> | null>(null);
  /** 文件视图的对外入口：展开祖先定位路径、聚焦两种搜索、操作成功后的选择维护。 */
  let filesView = $state<{
    location: () => FilePosition | null;
    readingPath: () => string | null;
    restore: (target: FilePosition) => Promise<boolean>;
    reveal: (path: string, line?: number | null) => Promise<boolean>;
    focusSearch: (mode: "path" | "content", seed?: string) => Promise<void>;
    afterEntry: (action: FileEntryAction, path: string, target: string) => Promise<boolean>;
    openBlame: (path: string) => Promise<boolean>;
    toggleBlame: () => boolean;
    blameState: () => { open: boolean; reason: string | null };
  } | null>(null);
  /** 批量写入里单个文件遇到 stale 的重试上限，与后端 settle_read 一致。 */
  const BATCH_STALE_RETRIES = 6;
  /** 这次按键发生时是否有弹层打开：在捕获阶段记下，弹层自己处理 Esc 关闭后这里不会误判。 */
  let layerAtKey = false;
  /** 批量写入进行中：期间的刷新要跟着文件换分组，不能把正在移动的条目当成消失。 */
  let batchRunning = false;
  /** 历史视图的上一个/下一个状态，由 HistoryPanel 上报。 */
  let historyNav = $state.raw<FileNavState | null>(null);
  /** 文件视图自己的上一个/下一个文件：目录树里可见的文件行顺序。 */
  let filesNav = $state.raw<FileNavState | null>(null);
  let diff = $state.raw<DiffResponse | null>(null);
  let diffError = $state<string | null>(null);
  let diffLoading = $state(false);
  let pending = $state<string | null>(null);
  let reading = $state(false);
  let openingPath = $state<string | null>(null);
  let readSerial = 0;
  let remoteRead = $state.raw<{ controller: AbortController; started: number } | null>(null);
  let remoteReadLabel = $state("");
  let adoptingRemoteRead = $state(false);
  onDestroy(() => remoteRead?.controller.abort());
  let dependencyOpen = $state(false);
  let shortcutsOpen = $state(false);
  let shortcutsReturnFocus = $state<HTMLElement | null>(null);
  let recentBranchVersion = $state(0);
  let historyPanel = $state<Promise<typeof import("./lib/components/HistoryPanel.svelte")> | null>(null);
  /**
   * 轻量编辑：从差异或任务净差异进入文件视图编辑的请求，以及编辑器里「返回差异」要回到哪里。
   * 草稿本身在 fileEditor 里，按「仓库 + 路径 + baseDigest」保留，只在内存中。
   */
  let editRequest = $state<{ path: string; line: number | null; serial: number } | null>(null);
  let editOrigin = $state<{ path: string; view: "changes" | "task"; side: DiffSide } | null>(null);
  let editSerial = 0;
  /** 换仓库、关闭脏标签、切回旧架构或返回来源前的「保存 / 放弃 / 取消」；一次只有一个。 */
  let editLeave = $state<{
    purpose: string;
    entries: DirtyEditorEntry[];
    busy: boolean;
    error: string | null;
    resolve: (proceed: boolean) => void;
  } | null>(null);
  const workbenchWriting = $derived(workbenchOverviewWriting || stashWriting);
  let writeLocked = $derived(pending !== null || reading || workbenchWriting);
  let experimentalWorkbenchBlockedReason = $derived.by((): string | null => {
    if (experimentalSwitching) return "正在切换工作台架构，请稍候。";
    if (workbenchOverviewWriting) return "批量同步操作正在进行，请等待完成后再切换工作台架构。";
    if (writeLocked) return "当前有写入操作正在进行，请等待完成后再切换工作台架构。";
    if (remoteRepoState?.pending) return "远端操作结果待确认，请先核对后再切换工作台架构。";
    return null;
  });
  let amendDisabledReason = $derived.by((): string | null => {
    if (!opened) return "请先打开一个仓库";
    if (writeLocked) return BUSY_REASON;
    if (remoteRepoState?.pending) return "远端操作结果待确认，请先核对后再修订提交";
    if (remoteRepoState?.connected === false) return "远端连接已断开，请先重新连接";
    if (mergeInProgress || conflictCount > 0) return "合并或冲突处理进行中，不能修订最近提交";
    if (opened.snapshot.branch.detached) return "当前处于游离 HEAD，请先切换到本地分支";
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) return "当前分支还没有可修订的提交";
    return null;
  });
  let experimentalOverviewActive = $derived(experimentalWorkbench && workbenchTabs.overviewActive);
  let inWorkbenchRepo = $derived(experimentalWorkbench && opened !== null && !workbenchTabs.overviewActive);
  const FALLBACK_WINDOW_WIDTH = 1280;
  let windowWidth = $state(currentWindowWidth());
  const layout = createWorkbenchLayout(() => ({ experimental: experimentalWorkbench, windowWidth, widths }));
  const sidebarHidden = $derived(layout.hidden);
  const paneWidth = $derived(layout.files);
  const workbenchSidebarWidth = $derived(layout.sidebar);
  let sidebarFocusedRef = $derived<SidebarRefTarget | null>(
    historyExternalRefFilter
      ? {
          kind: historyExternalRefFilter.kind === "branch" ? "local" : historyExternalRefFilter.kind,
          name: historyExternalRefFilter.name,
          oid: historyExternalRefFilter.oid ?? null,
        }
      : null,
  );
  let overviewView = $state<"recent" | "open" | "favorites">("recent");
  const overviewScope = $derived(selectedProject?.manifest.workspaceId ?? overviewView);
  const overviewHistory = new OverviewHistory();
  const overviewVerification = new OverviewVerification();
  const overviewMemory = $derived(overviewHistory.enter(overviewScope));
  $effect(() => {
    // 仅当用户真正进入了可用的单仓界面，才允许回到总览手动确认。
    if (repositoryVisible && opened && !projectManagerOpen && !remoteRepoState?.pending && remoteRepoState?.connected !== false) {
      overviewVerification.visit(opened.summary.path);
    }
  });
  const overviewAllProjectLocations = $derived(projects.projects.flatMap((project) =>
    projectLocations(project, projects.hostId, remoteProjectHosts, projectCheckout)));
  const overviewFavorites = $derived(favoriteLocations(overviewAllProjectLocations));
  let savingFavorite = $state(false);

  async function toggleOverviewFavorite(row: ProjectLocation) {
    if (!row.workspaceId || !row.repositoryId || savingFavorite || writeLocked) return;
    savingFavorite = true;
    const serial = ++projectsSerial;
    try {
      const next = await api.workspaceFavorite(row.workspaceId, row.repositoryId, !row.favorite);
      if (serial === projectsSerial) acceptProjects(next);
      else await loadProjects();
    } catch (error) {
      notice(normalizeError(error).message, "warn");
    } finally {
      savingFavorite = false;
    }
  }

  function changeOverviewScope(scope: string) {
    if (writeLocked) return;
    if (scope === "recent" || scope === "open" || scope === "favorites") {
      selectedProjectId = null;
      overviewView = scope;
    } else selectProject(scope);
  }

  function openOverviewLocation(path: string, projectHostId?: string) {
    if (writeLocked) return;
    if (opened && samePath(opened.summary.path, path)) {
      workbenchTabs.activateTab(path);
    } else {
      // rememberOpened 在打开成功后才激活标签。取消或读取失败时保持总览现场。
      void openRecent(path, undefined, undefined, projectHostId);
    }
  }

  function manageOverviewLocation(row?: ProjectLocation) {
    const id = row?.workspaceId ?? selectedProject?.manifest.workspaceId;
    if (id) manageProject(id, "members", row?.repositoryId);
    else manageProjects();
  }

  let workbenchOverviewLocations = $derived.by((): ProjectLocation[] => {
    if (selectedProject) {
      return projectLocations(selectedProject, projects.hostId, remoteProjectHosts, projectCheckout);
    }
    if (overviewView === "favorites") return overviewFavorites;
    const resolveOverviewLocation = (
      rawPath: string,
      knownHostId?: string,
      knownHostLabel?: string | null,
    ): { path: string | undefined; projectHostId: string | undefined; host: string; displayPath: string } => {
      if (!isRemoteRepositoryKey(rawPath)) {
        return {
          path: rawPath,
          projectHostId: undefined,
          host: "本机",
          displayPath: rawPath,
        };
      }
      const parsed = parseRemoteRepositoryKey(rawPath);
      const matchedHost = parsed
        ? remoteProjectHosts.find((host) => host.targetId === parsed.hostId)
        : undefined;
      const projectHostId = knownHostId ?? matchedHost?.workspaceHostId;
      const hostLabel = knownHostLabel || matchedHost?.host;
      return {
        path: projectHostId ? rawPath : undefined,
        projectHostId,
        host: hostLabel ? `SSH · ${hostLabel}` : "SSH",
        displayPath: parsed?.path ?? rawPath,
      };
    };
    const items = new Map<string, ProjectLocation>();
    for (const tab of overviewView === "open" ? workbenchTabs.tabs : []) {
      const key = tab.key;
      if (items.has(key)) continue;
      const known = recent.find((item) => tabKeyFor(item.path) === key);
      const resolved = resolveOverviewLocation(
        tab.path,
        known?.projectHostId,
        tab.host ?? known?.host,
      );
      items.set(key, {
        key,
        name: tab.name,
        host: resolved.host,
        displayPath: tab.remotePath ?? resolved.displayPath,
        path: resolved.path,
        projectHostId: resolved.projectHostId,
      });
    }
    for (const repo of overviewView === "recent" ? recent : []) {
      const key = tabKeyFor(repo.path);
      if (items.has(key)) continue;
      const resolved = resolveOverviewLocation(
        repo.path,
        repo.projectHostId,
        repo.host,
      );
      items.set(key, {
        key,
        name: repo.name,
        host: resolved.host,
        displayPath: repo.remotePath ?? resolved.displayPath,
        path: resolved.path,
        projectHostId: resolved.projectHostId,
      });
    }
    return [...items.values()];
  });
  const overviewMembership = $derived(JSON.stringify([overviewScope, workbenchOverviewLocations.map(overviewIdentity).sort()]));
  const overviewAllLocations = $derived.by((): ProjectLocation[] => {
    const byKey = new Map<string, ProjectLocation>();
    for (const row of overviewAllProjectLocations) {
      if (!byKey.has(row.key)) byKey.set(row.key, row);
    }
    for (const row of workbenchOverviewLocations) {
      if (!byKey.has(row.key)) byKey.set(row.key, row);
    }
    return [...byKey.values()];
  });
  let workbenchOverviewTitle = $derived(
    selectedProject?.manifest.name ?? ({ recent: "最近访问", open: "已打开", favorites: "我的收藏" })[overviewView],
  );
  const workbenchOverviewBadge = $derived.by(() => {
    if (!experimentalWorkbench) return 0;
    const attentionKeys = new Set<string>();
    const checkedOpenTabKeys = new Set<string>();
    for (const tab of workbenchTabs.tabs) {
      const hasCheckedStatus =
        tab.checkedAtMs !== null ||
        tab.dirtyCount !== null ||
        tab.conflictCount !== null ||
        tab.behind !== null ||
        tab.missing ||
        Boolean(tab.note);
      if (hasCheckedStatus) checkedOpenTabKeys.add(tab.key);
      if (
        (tab.conflictCount ?? 0) > 0 ||
        tab.missing ||
        Boolean(tab.note && tab.checkedAtMs === null) ||
        overviewVerification.needed(tab.path)
      ) {
        attentionKeys.add(tab.key);
      }
    }
    for (const location of workbenchOverviewLocations) {
      if (!location.path) continue;
      const key = tabKeyFor(location.path);
      if (overviewVerification.needed(location.path)) {
        attentionKeys.add(key);
        continue;
      }
      if (checkedOpenTabKeys.has(key)) continue;
      const cached = overviewStatusCache.get(key);
      if (cached && overviewItemNeedsAttention(cached)) {
        attentionKeys.add(key);
      }
    }
    return attentionKeys.size;
  });
  /** 设置 modal 打开时要定位的分区；由 Git 诊断入口置为 runtime、更新入口置为 update、Git 配置置为 gitConfig、外部工具置为 externalTools、快捷键置为 shortcuts。 */
  let settingsSection = $state<SettingsEntry | null>(null);
  /** R9 持久化的本机外部工具配置（仅本地仓库可用）。 */
  let externalTools = $state<ExternalToolsConfig | null>(null);
  const EXTERNAL_TOOL_REMOTE_REASON = "外部本机工具仅支持本地仓库";
  /** R4 提交选项、commit.template 配置态/警告与近期作者补全候选。 */
  let commitOptions = $state<CommitOptions>({ ...DEFAULT_COMMIT_OPTIONS });
  let commitTemplateWarning = $state<string | null>(null);
  let commitTemplateConfigured = $state(false);
  let recentAuthors = $state<CommitAuthorSuggestion[]>([]);
  let commitTemplateSerial = 0;
  let recentAuthorsSerial = 0;
  /** R1/R3/R5/R6/R7 新增任务弹窗的上下文参数。 */
  let resetTarget = $state<string | null>(null);
  let lineHistoryTarget = $state<{ filePath: string; startLine: number; endLine: number; rev: string | null } | null>(null);
  type PatchModalExportSource = PatchExportSource | { kind: "stash"; oid: string; message?: string };
  let patchTab = $state<"export" | "apply">("apply");
  let patchExportSource = $state<PatchModalExportSource | null>(null);
  let stashPaths = $state<string[] | null>(null);
  let stashInitialOid = $state<string | null>(null);
  /** R4：当前仓库的轻量储藏计数与记录列表（按仓库键隔离；读取失败或旧版远端不支持时为 null，绝不展示伪造的 0）。 */
  let stashSummary = $state.raw<{ repo: string; generation: number; count: number; records: StashRecord[] } | null>(null);
  let stashCountToken = 0;
  let stashPhase = $state<ReadPhase>("idle");
  let activeStashSummary = $derived(stashSummary && opened && stashSummary.repo === opened.summary.path ? stashSummary : null);
  let visibleStashCount = $derived(activeStashSummary && activeStashSummary.count > 0 ? activeStashSummary.count : 0);
  const workbenchStashes = $derived(activeStashSummary?.records ?? sidebarLegacyStashes?.value ?? []);
  const sidebarPhases = $derived({
    branches: sidebarBranches?.phase ?? "idle",
    tags: sidebarTags?.phase ?? "idle",
    worktrees: sidebarTrees?.phase ?? "idle",
    stashes: stashPhase === "idle" ? sidebarLegacyStashes?.phase ?? "idle" : stashPhase,
  });
  /** R5：当前仓库的提交说明自动链接规则与已缓存远程 URL 列表（供推荐预设推导）。 */
  let currentAutolinkRules = $derived<AutolinkRule[]>(opened ? (autolinks[opened.summary.path] ?? []) : []);
  let currentRemoteUrls = $state<string[]>([]);
  let currentRemoteUrlsFor: string | null = null;
  let currentRemoteUrlsSerial = 0;
  /** R6：外壳命令/快捷键触发历史视图「定位到 HEAD」时递增该序号。 */
  let historyJumpHeadRequest = $state(0);
  let branchTagTarget = $state<{ oid: string; summary: string } | null>(null);
  /** 「标签」视图首次进入后才挂载（读取标签和 ls-remote 只在用户真正要看时发生），之后常驻保留搜索与选中。 */
  let tagsVisited = $state(false);
  /** 从提交历史「在此提交新建标签…」进入标签视图时预填的目标；表单展开后由 TagManager 清掉。 */
  let tagCreateTarget = $state<{ oid: string; summary: string } | null>(null);
  $effect(() => {
    if (workspaceView === "tags") tagsVisited = true;
  });
  /** R2：历史单文件与当前工作区只读对比目标，以及恢复历史单文件前的预览确认状态。 */
  let commitWorktreeDiffTarget = $state<{ commitOid: string; commitSummary: string; relativePath: string } | null>(null);
  let restoreFilePrompt = $state<{
    repoPath: string;
    commitOid: string;
    commitSummary: string;
    parentOid: string | null;
    mode: RestoreCommitFileMode;
    path: string;
    loading: boolean;
    working: boolean;
    preview: RestoreCommitFilePreview | null;
    draftBlocked: string[];
    error: string | null;
    notice: string | null;
  } | null>(null);
  let restorePreviewSerial = 0;
  /** R3：可视化 Git Bisect 状态与启动向导预填参数。 */
  let bisectState = $state.raw<BisectState | null>(null);
  let bisectBusyAction = $state<"good" | "bad" | "skip" | "reset" | null>(null);
  let bisectDirtyResetConfirm = $state(false);
  let bisectError = $state<string | null>(null);
  let bisectInitialBad = $state<string | null>(null);
  let bisectInitialGood = $state<string | null>(null);
  let bisectProbeSerial = 0;
  /** R5：单提交快捷 Reword / Drop 目标。 */
  let quickRewriteTarget = $state<{ commit: QuickRewriteCommit; mode: QuickRewriteMode } | null>(null);
  /** R8：本机 CLI 命令行唤起串行消费队列。 */
  let cliLaunchQueue = Promise.resolve();
  /** 当前打开的标题栏弹层；anchor 是触发按钮，关闭后焦点回到这里。 */
  let switcher = $state.raw<{ kind: "repo" | "branch"; anchor: HTMLElement } | null>(null);
  let confirmPath = $state<string | null>(null);
  let cloneOpen = $state(false);
  const cloneTasks = new CloneTasks();
  let cloneListOpen = $state(false);
  onDestroy(() => cloneTasks.dispose());
  let pushRetry = $state(false);
  let remotePushFailure = $state<{ branch: string | null; head: string | null } | null>(null);
  /** 本地提交成功后推送失败的原因：提交区把两个阶段分开显示，并提供只重试推送的入口。 */
  let pushFailure = $state<string | null>(null);
  /** pushFailure 对应的 Git 原始输出，只在提交区的「原始输出」详情里展示；主文不再拼接原始输出。 */
  let pushFailureDetail = $state<string | null>(null);
  $effect(() => {
    if (pushFailure === null) pushFailureDetail = null;
  });
  let phaseNote = $state<string | null>(null);
  let degraded = $state(false);
  let windowFocused = $state(true);
  let requestSerial = 1;
  let diffToken = 0;
  let fileQuery = $state("");
  let workspaceView = $state<WorkspaceView>("changes");
  // 总览保留上次打开的仓库和阅读现场。只有可见的工作区才接收键盘、终端或仓库写入。
  const repositoryVisible = $derived(opened !== null && !experimentalOverviewActive);
  const stashVisible = $derived(inWorkbenchRepo && inlineStash !== null);
  const stashNavigation = $derived(stashVisible ? stashPanel?.navigation() : null);
  const overviewCommands = $derived(experimentalOverviewActive ? overviewPanel?.commandStatus() : null);
  const visibleView = $derived(repositoryVisible && !stashVisible ? workspaceView : null);
  const canFocusReading = $derived(inWorkbenchRepo && (visibleView === "changes" && !!selected ||
    visibleView === "files" && !!filesView?.readingPath()));
  const focusedReading = $derived(layout.focused && canFocusReading);
  const filesHidden = $derived(focusedReading || (!experimentalWorkbench && sidebarHidden));
  let readingSurface = "";
  $effect(() => {
    const scope = canFocusReading ? JSON.stringify([opened?.summary.path, visibleView]) : "";
    if (scope !== readingSurface) {
      readingSurface = scope;
      layout.setReading(false);
    }
  });

  function toggleReading() {
    if (!canFocusReading) return;
    const focus = !focusedReading;
    const origin = document.activeElement;
    layout.setReading(focus);
    // 通过快捷键进入时，文件列表和 Git 栏会变成 inert，交给当前正文继续滚动。
    if (focus && origin instanceof HTMLElement && origin.closest(".pane, .workbench-sidebar-slot, .resizer")) {
      void tick().then(() => {
        if (!focusedReading || hasInteractionLayer()) return;
        const target = document.querySelector<HTMLElement>(
          '.workbench-view[data-active="true"] :is(.file-code, .file-code-wrap, .diff-scroll, .multi-stack)[tabindex], [data-reading-toggle]',
        );
        target?.focus({ preventScroll: true });
      });
    }
  }

  /** 状态栏的退出按钮随专注结束消失，焦点交回打开专注的菜单按钮。WebKit 点击按钮不移入焦点，因此只看结束后的落点。 */
  function exitReadingFromStatus() {
    runCommand("view.focus");
    void tick().then(() => {
      if (document.activeElement !== document.body || hasInteractionLayer()) return;
      document.querySelector<HTMLElement>("[data-workbench-toolbar] [data-pane-tools]")?.focus({ preventScroll: true });
    });
  }

  /** 专注阅读的菜单入口。各阅读区的「更多」菜单共用这一项，勾选状态与快捷键保持一致。 */
  function readingFocusEntries(): ContextMenuEntry[] {
    if (!canFocusReading) return [];
    return [{
      id: "reading-focus",
      label: "专注阅读",
      icon: "maximize",
      checked: focusedReading,
      shortcut: effectiveShortcutLabel("view.focus") || undefined,
      title: focusedReading ? "恢复 Git 侧栏与文件列表" : "临时收起 Git 侧栏与文件列表，按 Esc 恢复",
      run: () => runCommand("view.focus"),
    }];
  }
  /** 底部终端与 Git 活动日志抽屉互斥协调；展开状态只在内存里，实测高度统一驱动 Toast 避让偏移。 */
  let terminalOpen = $state(false);
  let activityLogOpen = $state(false);
  let terminalMaximized = $state(false);
  let activityMaximized = $state(false);
  const drawerSurface = $derived(!repositoryVisible ? undefined :
    terminalOpen && terminalMaximized ? "terminal" : activityLogOpen && activityMaximized ? "activity" : undefined);

  function restoreDrawers() {
    terminalMaximized = false;
    activityMaximized = false;
  }
  let activityLogHeight = $state(0);
  let activityErrorCount = $state(0);
  let activityErrorSerial = 0;

  /**
   * 轻量同步当前仓库的 Git 活动日志失败计数（即使底部活动日志抽屉关闭）：
   * 带跨仓与序号守卫，防止迟到响应回填旧仓库或覆盖用户在抽屉内清空后的归零状态。
   */
  async function refreshActivityErrorCount(repoPath: string): Promise<void> {
    if (!repoPath || typeof api.gitActivityLog !== "function") return;
    const serial = ++activityErrorSerial;
    try {
      const list = await api.gitActivityLog(repoPath);
      if (serial !== activityErrorSerial || opened?.summary.path !== repoPath) return;
      activityErrorCount = Array.isArray(list)
        ? list.filter((entry) => entry.status === "error").length
        : 0;
    } catch {
      // 计数探测失败时静默忽略，避免在错误处理链路上引发新一轮报错循环。
    }
  }
  function setTerminalDrawer(open: boolean) {
    if (open !== terminalOpen) restoreDrawers();
    if (open) activityLogOpen = false;
    terminalOpen = open;
  }
  function setActivityLogDrawer(open: boolean) {
    if (open !== activityLogOpen) restoreDrawers();
    if (open) terminalOpen = false;
    activityLogOpen = open;
  }
  /** 终端偏好（设置里保存）与本机探测到的终端类型（设置打开时才探测）。 */
  let terminalPrefs = $state<TerminalPrefs>({ profile: null, fontSize: TERMINAL_FONT_DEFAULT });
  let terminalProfiles = $state<TerminalProfile[]>([]);
  /** 当前仓库的终端数量；状态栏在多于一个时显示数量。 */
  let terminalCount = $state(0);
  /** 底部终端展开时的实测高度（px）；收起或卸载时清零，驱动 Toast 避让偏移。 */
  let terminalHeight = $state(0);
  $effect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const termActive = Boolean(repositoryVisible && terminalOpen);
    const logActive = Boolean(repositoryVisible && !terminalOpen && activityLogOpen);
    const drawerHeight = termActive ? terminalHeight : logActive ? activityLogHeight : 0;
    if (termActive) root.setAttribute("data-terminal-open", "true");
    else root.removeAttribute("data-terminal-open");
    if (logActive) root.setAttribute("data-activity-log-open", "true");
    else root.removeAttribute("data-activity-log-open");
    if ((termActive || logActive) && drawerHeight > 0) {
      root.style.setProperty("--terminal-toast-offset", `${drawerHeight}px`);
    } else {
      root.style.removeProperty("--terminal-toast-offset");
    }
    return () => {
      root.removeAttribute("data-terminal-open");
      root.removeAttribute("data-activity-log-open");
      root.style.removeProperty("--terminal-toast-offset");
    };
  });
  let terminalPanel = $state<{
    openFind: () => Promise<void>;
    newTerminal: (profile?: string | null) => Promise<void>;
    dragOver: (x: number, y: number) => boolean;
    dragEnd: () => void;
    dropPaths: (paths: string[], x: number, y: number) => boolean;
    insertPaths: (paths: string[]) => Promise<boolean>;
    cleanupRepo?: (repoPath: string) => void;
  } | null>(null);
  let exitRequest = $state.raw<ExitRequest | null>(null);
  let conflictFocus = $state<string | null>(null);
  /** 从分支菜单「合并到当前分支」进入时预选的来源分支。 */
  let mergeSource = $state<string | null>(null);
  let mergeTarget = $state<string | null>(null);
  /** 分叉拉取用设置里的预选；从其他分支变基时固定为 rebase。普通合并不预选。 */
  let mergeMode = $state<MergeMode | null>(null);
  /** 分叉拉取（R2）：合并窗口据此显示两侧提交与仓库配置提示，按设置预选、仍需确认。 */
  let divergedPull = $state<{ upstream: string; branch: string; preferred: PullIntegration } | null>(null);
  /** 最近一次普通推送被拒绝（push_rejected）的仓库：安全强推入口只在这时或分叉时出现（R3）。 */
  let pushRejectedFor = $state<string | null>(null);
  /** 带「强制推送（安全）…」动作的那条错误提示。 */
  let forceBanner = $state<string | null>(null);
  /** 带「外部工具设置…」引导动作的那条错误提示（R9）。 */
  let externalToolBanner = $state<string | null>(null);
  /** 同步菜单里展开的待推送提交（R4）：按仓库与代次缓存，代次变化后重新读取。 */
  let pendingPush = $state<{ repo: string; generation: number; commits: HistoryCommit[]; truncated: boolean; loading: boolean; error: string | null } | null>(null);
  /** 安全强推入口：推送刚被拒绝或本地与上游分叉时才有。 */
  let forcePushAvailable = $derived(
    opened !== null &&
      forcePushOffered({
        failureCode: pushRejectedFor === opened.summary.path ? "push_rejected" : null,
        ahead: opened.snapshot.branch.ahead ?? 0,
        behind: opened.snapshot.branch.behind ?? 0,
        upstream: opened.snapshot.branch.upstream,
        detached: opened.snapshot.branch.detached,
      }),
  );

  /** 独立对比弹窗的预选基线与目标；由分支/标签入口传入，命令面板打开时为空。 */
  let compareBase = $state<CompareRef | null>(null);
  /** 交互式变基的起点（所选提交的父提交）；只在 interactiveRebase 任务窗口打开期间有值。 */
  let rebaseBase = $state<string | null>(null);
  let compareHead = $state<CompareRef | null>(null);
  let historyPath = $state<string | null>(null);
  let historyQuery = $state("");
  /**
   * 任务视图的起点请求。null 表示还没有明确起点：任务页停在选择状态，
   * 不会退回当前 HEAD、默认分支或上一次用过的起点（R1）。
   */
  let taskRequest = $state.raw<TaskRequest | null>(null);
  let taskRequestNonce = 0;
  /** 任务视图自己的文件导航与差异块导航，与改动、历史各留一份。 */
  let taskNav = $state.raw<FileNavState | null>(null);
  let taskHunk = $state<HunkNavReport | null>(null);
  let taskModal = $state<TaskModal | null>(null);
  let waitingPanel = $derived(pendingPanel(taskModal));
  /*
   * 远端仓库在主窗口打开：这里只留主机/路径选择与连接状态，不再有独立的远端工作台。
   * 主机簿来自只读的主机列表，路径由用户显式给出；仓库键与 DTO 分派都在 api 边界完成。
   */
  let remotePickerOpen = $state(false);
  let remotePickerBusy = $state(false);
  let remotePickerError = $state<string | null>(null);
  let remotePickerTargets = $state.raw<RemoteTarget[]>([]);
  let remoteTargetId = $state("");
  let remotePath = $state("");
  let remotePickerAction = $state<"open" | "create" | "clone">("open");
  let remotePickerProjectHostId = $state<string | null>(null);
  /** 选择器里的远端目录浏览面板：关闭选择器或换主机即卸载，面板随之关闭浏览会话。 */
  let remoteBrowsing = $state(false);
  let remoteCloneUrl = $state("");
  let remoteCloneName = $state("");
  let remoteCloneAuth = $state(false);
  let remoteCloneUser = $state("");
  let remoteClonePassword = $state("");
  let remoteCloneRemember = $state(false);
  let remoteCloneCanDetach = $state(false);
  let remoteOpenAttempt = $state.raw<{ background: boolean; started: number; clone?: CloneTask } | null>(null);
  let remoteInstall = $state<{ version: string; size: number; confirmationId: string | null; replacePendingProvision?: string } | null>(null);
  let remoteProvisionPending = $state<{ key: string; operationId: string } | null>(null);
  let remoteProgress = $state<string | null>(null);
  /** 选择层这次连接的阶段：当前阶段、要经过的阶段，以及失败时停在哪一阶段（R9）。 */
  let remotePhase = $state<RemoteOpenPhase | null>(null);
  let remotePhaseList = $state<RemoteOpenPhase[]>([]);
  let remoteFailure = $state<{ phases: RemoteOpenPhase[]; phase: RemoteOpenPhase; next: string } | null>(null);
  /** 这次连接的取消开关；交接旧会话开始后不再可取消。 */
  let remoteOpenController = $state.raw<AbortController | null>(null);
  let remoteAdopting = $state(false);
  let remoteReviewSource = $state<RemoteReviewSource | null>(null);
  let remoteReviewHostName = $state("");
  let remoteReturning = $state(false);
  /** 当前打开的远端仓库键；本机仓库为 null。 */
  const remoteKey = $derived(opened && isRemoteRepositoryKey(opened.summary.path) ? opened.summary.path : null);
  /**
   * 远端会话状态的版本号：api 在待确认写入、断线与会话增删时自增。
   * 这里订阅它并落进 $state，下面的 $derived 才会重新读取状态。
   */
  let remoteStateNonce = $state(0);
  $effect(() =>
    // 订阅可能缺省（测试夹具里的 api 只有用到的那些方法）：没有订阅就退回打开时读到的值。
    api.onRemoteStateChange?.(() => {
      remoteStateNonce += 1;
    }),
  );
  const remoteRepoState = $derived.by(() => {
    void remoteStateNonce;
    return remoteKey ? api.remoteRepositoryState(remoteKey) : null;
  });
  let externalToolDisabledReason = $derived(remoteKey ? EXTERNAL_TOOL_REMOTE_REASON : null);
  let commitOptionsDisabledReason = $derived(
    remoteKey && remoteRepoState && Array.isArray(remoteRepoState.features) && !remoteRepoState.features.includes("commitOptions")
      ? "当前远端组件版本不支持高级提交选项，请升级 remote-agent 后使用"
      : null,
  );
  /*
   * SSH 断线自动重连（R7）：断线且可重试时按 1/2/5/10/30 秒重试 5 次，之后停在“重新连接”。
   * 实际重连由 api 完成：先核对待确认写入、核对前写入禁用，再刷新；旧终端随连接身份更换而失效。
   */
  const remoteConnection = new RemoteConnectionMonitor<RemoteReconnectResult | void>({
    reconnect: async (key) => {
      if (!api.reconnectRemoteRepository) throw { code: "remote_session_closed", message: "当前版本无法重连。" };
      return api.reconnectRemoteRepository(key);
    },
    onReconnected: (key, result) => {
      if (remoteKey !== key) return;
      // 断线时在途的写入：如实展示核对结果（已完成 / 未执行及原因 / 部分完成 / 仍未知）。
      const write = result ? result.write : null;
      const pending = !write && api.remoteRepositoryState(key)?.pending;
      const detail = write?.message
        ?? (pending ? "上一次远端操作的结果仍待确认，写入保持禁用。" : null);
      const ok = write ? write.state === "completed" : !pending;
      notice(
        `已重新连接 SSH 主机。${detail ?? ""}旧终端已结束，可以新建终端。`,
        ok ? "ok" : "warn",
      );
    },
  });
  onDestroy(() => remoteConnection.dispose());
  $effect(() => {
    const key = remoteKey;
    const state = remoteRepoState;
    untrack(() => remoteConnection.update(key, state ? {
      connected: state.connected,
      disconnectCode: state.disconnectCode ?? null,
      reconnecting: state.reconnecting ?? false,
    } : null));
  });
  const remoteConnectionStatus = $derived(remoteKey ? {
    status: remoteConnection.status,
    label: remoteConnection.label,
  } : null);
  /** 断线原因只在信息条给出，自动重连期间同样可见。 */
  const remoteFailureText = $derived(
    remoteConnection.failure && remoteConnection.failure.message !== "远端连接已断开。" ? `：${remoteConnection.failure.message}` : "。",
  );
  function reconnectRemoteNow() {
    void remoteConnection.reconnectNow();
  }
  const visiblePushFailure = $derived(!remoteKey || (
    opened && remotePushFailure?.branch === opened.snapshot.branch.name &&
    remotePushFailure?.head === opened.snapshot.branch.headOid
  ) ? pushFailure : null);
  $effect(() => {
    if (remoteKey && remotePushFailure && pushFailure && !visiblePushFailure && banner === pushFailure) {
      banner = null;
    }
  });
  /**
   * 只读文档阅读窗口的请求。
   *
   * 它和任务弹窗共用同一个单槽：任一时刻只有一个任务级 modal，打开阅读窗口会收起任务弹窗，
   * 打开任务弹窗也会收起阅读窗口；底下的差异/历史视图不卸载，选择与位置因此保持原样。
   * trigger 是打开它的控件（差异工具条按钮、块标题按钮或溢出入口），关闭后焦点回到那里。
   */
  let documentRequest = $state<{ sources: PreviewSources; side: "old" | "new"; trigger: HTMLElement | null } | null>(null);
  /** 逐行追溯窗口：与阅读窗口同一个单槽。revision 为 null 时追溯工作区当前内容。 */
  let blameRequest = $state<{ path: string; revision: string | null; line: number | null; label: string | null; trigger: HTMLElement | null; view: string } | null>(null);
  /**
   * 任务级 modal 层是否占着单槽：任务弹窗与只读阅读窗口二选一。
   *
   * 阅读窗口和八个任务弹窗一样由 Modal 占层并把背景设为 inert，所以外壳也要把它当成一层：
   * 键盘、命令分发与写入入口都用这一份判定，不逐个列举 documentRequest（漏一处就会让
   * Ctrl+Enter 真的提交、Alt+箭头改掉底下的差异选择）。
   */
  function hasRemoteCapability(key: string, cap: string): boolean {
    // 能力查询是纯查表；测试替身可能没有导出这一项，读取时抛错按「未声明限制」处理。
    try {
      return typeof remoteHasCapability === "function" ? remoteHasCapability(key, cap) : true;
    } catch {
      return true;
    }
  }
  function hasRemoteFeature(key: string, feature: string): boolean {
    try {
      const check = (apiModule as { remoteHasFeature?: (repo: string, feat: string) => boolean }).remoteHasFeature;
      return typeof check === "function" ? check(key, feature) : true;
    } catch {
      return true;
    }
  }
  let canWriteBisect = $derived(
    !remoteKey || (hasRemoteCapability(remoteKey, "bisectMark") && hasRemoteCapability(remoteKey, "bisectReset")),
  );
  let taskLayerOpen = $derived(
    taskModal !== null || documentRequest !== null || remotePickerOpen || shortcutsOpen || restoreFilePrompt !== null,
  );
  /** 阅读位置按「仓库 + 版本 + 路径」保存在这里，关闭再打开仍能接着读。 */
  const documentSession = createDocumentSession({ repository: () => opened?.summary.path ?? null });
  /** 从哪个任务 modal 跳过来的：例如从「分支与标签」打开合并，关闭合并时回到那里。 */
  let taskReturn = $state<TaskModal | null>(null);
  /** 本次打开分支 modal 是为了新建：直接展开表单。每次 openTask 都先清空。 */
  let branchCreateIntent = $state(false);
  /** 从分支弹层右键「从此分支新建」带来的起点；空串表示当前分支。 */
  let branchCreateBase = $state("");
  /** 起点不是分支名（标签的目标提交）时的显示名，例如「标签 v1.2.0」。 */
  let branchCreateBaseLabel = $state("");
  /** 从分支搜索无结果直接新建带来的预设名称。 */
  let branchCreateName = $state("");
  /** 「新建工作区」入口：新建表单直接打开「放到新工作区」。 */
  let branchCreateWorktree = $state(false);
  /** 分支弹层右键「删除」：打开分支管理并直接弹出统一的删除确认。 */
  let branchDeleteIntent = $state<{ name: string; remote: boolean } | null>(null);
  let branchInitialTab = $state<"branches" | "local" | "remote" | "tags" | null>(null);
  let branchRenameIntent = $state<string | null>(null);
  let branchTagNameIntent = $state<string | null>(null);
  let branchTagActionIntent = $state<"create" | "checkout" | "push" | "delete" | null>(null);
  let paletteOpen = $state(false);
  /**
   * 命令面板打开前的有效焦点。
   *
   * 面板里执行任务命令时，面板与任务弹窗在同一批更新里换位：弹窗挂载那刻面板的搜索框已经
   * 卸载，Modal 自己抓不到真正的触发点，关闭后焦点就落到 body。所以这里先记下打开面板前
   * 的控件，再由 Modal 的 returnFocus 用它收尾。
   */
  let paletteFocusOrigin: HTMLElement | null = null;
  /** 当前任务弹窗关闭后的焦点去处；为空表示按 Modal 原有语义（打开瞬间的 activeElement）。 */
  let taskReturnFocus = $state<HTMLElement | null>(null);
  /**
   * 克隆弹窗关闭后的焦点去处。
   *
   * 克隆不占任务槽位（在后台继续时窗口收起、写入仍在跑），所以和任务弹窗分开记；
   * 远程弹窗本来就走 openTask，用 taskReturnFocus 就够了。
   */
  let repoReturnFocus = $state<HTMLElement | null>(null);
  /** 当前打开的右键菜单（文件列表、最近仓库）；任务 modal 里的右键菜单由各自组件承载。 */
  let contextMenu = $state<ContextMenuRequest | null>(null);
  /**
   * 删除附属工作区的确认：第一次不带 force；Git 因未提交改动拒绝时升级成强制删除确认，
   * 用户再点一次才丢弃改动。当前打开的工作区不在这里删（入口直接禁用）。
   */
  let worktreeRemoval = $state<{
    repo: RecentRepo; head: RepoHead; force: boolean; busy: boolean; error: string | null;
    anchor?: string; checking?: boolean; preview?: LinkedWorktreeRemoval;
    /** 本机工作区的分支预览：给出「同时删除本地/远程分支」的选项。 */
    plan?: WorktreeBranchPlan | null;
    dropBranch?: boolean; dropRemote?: boolean;
  } | null>(null);
  let worktreeRemovalRequest = 0;
  let worktreePrune = $state<{
    mainPath: string;
    repoName: string;
    loading: boolean;
    busy: boolean;
    preview: WorktreePrunePreview | null;
    error: string | null;
  } | null>(null);
  let worktreePruneRequest = 0;
  let recovery = $state<{
    discard: (paths?: string[]) => Promise<void>;
    amendLatest: (expectedHead?: string) => Promise<void>;
    undoLatest: (expectedHead?: string) => Promise<void>;
  } | null>(null);
  /**
   * 差异是否展开为完整文件（记在本机）：开启时按整份文件加上下文读取，暂存代码块暂不可用。
   * 改动与历史提交共用这一个偏好。
   */
  let diffFullFile = $state(readFullFilePreference());
  /** R2/R7：旧版 SSH 远端缺少 `diff_options` 特性时降级为默认 3 行上下文与 myers 算法。 */
  let remoteDiffOptionsUnsupported = $derived.by(() => {
    void remoteStateNonce;
    return Boolean(opened && isRemoteRepositoryKey(opened.summary.path) && !hasRemoteFeature(opened.summary.path, "diff_options"));
  });
  let diffContextDisabledReason = $derived(remoteDiffOptionsUnsupported ? "远端组件版本过旧，请升级后使用" : null);
  let effectiveDiffAlgorithm = $derived<DiffAlgorithm>(remoteDiffOptionsUnsupported ? "myers" : diffAlgorithm);
  let effectiveDiffContext = $derived<number | undefined>(
    diffFullFile
      ? FULL_FILE_CONTEXT
      : remoteDiffOptionsUnsupported
        ? undefined
        : diffPrefs.contextLines !== DEFAULT_CONTEXT_LINES
          ? diffPrefs.contextLines
          : undefined,
  );
  /** 按文本查看的那个文件（侧别:路径）。只对当前选中的文件生效，换文件后自动回到默认读取。 */
  let diffAsText = $state<string | null>(null);
  function asTextKey(choice: { side: string; path: string } | null): string | null {
    return choice ? `${choice.side}:${choice.path}` : null;
  }
  function setDiffAsText(next: boolean) {
    diffAsText = next ? asTextKey(selected) : null;
    void loadSelectedDiff();
  }
  let mergeInProgress = $state(false);
  /** 进行中的合并、变基、拣选或还原可以中止：左栏提示和命令面板据此给出「中止」。 */
  let mergeAbortable = $state(false);
  /** 左栏提示按实际操作说“合并/还原”，不把还原伪装成分支合并。 */
  let mergeOperation = $state("none");
  /** 还原序列停在后续目标时 canContinue 为 false：横幅只说可以中止，不说可以继续。 */
  let mergeCanContinue = $state(false);
  /** 从主界面「中止合并」打开分支合并：面板读到会话后直接弹出中止确认。 */
  let mergeAbortIntent = $state(false);
  let mergeProbeSerial = 0;
  let remoteName = $state<string | null>(null);
  /** 仓库配置的全部远程名（同步菜单用）。 */
  let remoteNames = $state<string[]>([]);
  /** remoteNames 属于哪个仓库：同一仓库只读一次，远程弹窗读到或改动时直接更新。 */
  let remoteNamesFor: string | null = null;
  /** 全部本地分支相对上游的汇总（同步完成或分支弹层读到后更新），只属于读到它的仓库。 */
  let branchSyncFor = $state<{ path: string; pull: number; push: number } | null>(null);
  const branchSync = $derived(branchSyncFor && opened && branchSyncFor.path === opened.summary.path ? branchSyncFor : null);
  let trackingSerial = 0;
  function acceptBranchTracking(path: string, tracks: BranchTrack[]) {
    trackingSerial += 1;
    const summary = trackingSummary(tracks);
    branchSyncFor = { path, pull: summary.pull, push: summary.push };
    workbenchTracking = { repo: path, tracks };
  }
  /** 一次 for-each-ref 读全部本地分支的领先/落后；只是提示，失败不打扰。 */
  async function refreshBranchTracking() {
    const current = opened;
    if (!current || typeof api.branchTracking !== "function") return;
    const epoch = repositoryEpoch;
    const serial = ++trackingSerial;
    try {
      const result = await api.branchTracking(current.summary.path, current.generation, nextId());
      if (serial !== trackingSerial || epoch !== repositoryEpoch || opened?.summary.path !== current.summary.path ||
          opened.generation !== current.generation || !result || result.generation < current.generation) return;
      acceptBranchTracking(current.summary.path, result.branches ?? []);
    } catch {
      // 只是少了汇总提醒。
    }
  }
  let syncCancelling = $state(false);
  /** 会访问远程、可以取消的同步动作。 */
  const REMOTE_PENDING = new Set(["fetch", "pull", "push", "publish", "associate", "submodule"]);

  /**
   * 切换仓库时可以让路的动作：只等网络的远程操作。
   * 断网或远程卡住时，切换会先停下当前仓库的远程命令（本地提交不受影响），而不是把用户锁在这个仓库里。
   */
  const SWITCH_INTERRUPTIBLE = new Set([...REMOTE_PENDING, "commit-push"]);
  /**
   * 同步失败的阶段与重试范围。远程未知不能与成功共用一句话；
   * 推送失败时本地提交已经落地，重试只重试推送。
   */
  const SYNC_FAILURE: Record<string, { stage: string; next: string }> = {
    fetch: { stage: "获取更新", next: "本地文件和当前分支都没有变化；可以重试获取更新。" },
    pull: { stage: "快进拉取", next: "当前分支没有前进，工作区保持原样；可以重试拉取。" },
    push: { stage: "推送", next: "本地提交已保留；重试只推送，不会再次提交。" },
    publish: { stage: "发布分支", next: "本地提交已保留；重试只推送，不会再次提交。" },
    associate: { stage: "关联上游", next: "这次没有推送；可以重试关联。" },
    submodule: { stage: "初始化或更新子模块", next: "子模块内未提交的修改不会被覆盖；可以重试，已检出的部分以刷新后的状态为准。" },
  };
  const drafts = new DraftBuffer();
  let draftTimer: ReturnType<typeof setTimeout> | undefined;

  /** 窗口宽度：只读来源，resize 时更新，左栏渲染宽度由它收紧。 */
  function currentWindowWidth(): number {
    if (typeof window === "undefined") return FALLBACK_WINDOW_WIDTH;
    return window.innerWidth || FALLBACK_WINDOW_WIDTH;
  }

  /** Git 不可用时的诊断结论：一句，长安装说明只在设置/运行依赖里展开（R12、R13）。 */
  let gitDiagnostic = $derived(git !== null && !git.available ? git.message || "Git 不可用" : null);

  let branchText = $derived(opened ? branchLabel(opened.snapshot.branch) : "未打开仓库");
  $effect(() => { if (opened) pruneStagedMarks(opened); });
  let scope = $derived(opened ? commitScope(branchText, opened.snapshot.files) : { label: "", paths: [] as string[] });
  let ahead = $derived(opened?.snapshot.branch.ahead ?? 0);
  let behind = $derived(opened?.snapshot.branch.behind ?? 0);
  /*
   * 审阅进度（R2）：会话内本地人工记录，只属于审查视图的任务范围，按 canonical worktree 隔离，
   * 不写 state.json，也不参与提交范围与 Cliora 结果。改动视图不再有审阅标记。
   */
  let reviewBusy = $state<string | null>(null);
  let taskReviewNote = $state<string | null>(null);
  /** 任务页报告的已解析范围：只有后端校验过的起点与 HEAD 才能作为任务快照 token 的依据。 */
  let taskScope = $state.raw<TaskScopeSnapshot | null>(null);
  /** R11 本地独立审阅与 Cliora 来源共存隔离：按用户当前选中的来源模式切换，互不写回。 */
  let reviewSourceMode = $state<"cliora" | "standalone">("cliora");
  let localReviewFiles = $state.raw<readonly TaskFileChange[]>([]);
  let localReviewExportBusy = $state(false);
  let repoLocalSession = $derived(opened && localReviewMatches(opened.summary.path) ? localReview.session : null);
  let activeLocalSession = $derived(reviewSourceMode === "standalone" ? repoLocalSession : null);
  /**
   * 任务审阅意见（R5 / R11）：只在当前来源的当前任务范围里成立。范围一变就整批失效，
   * 本地独立审阅使用 `local:` 前缀 reviewId，与 Cliora 来源完全隔离，绝不触发交接或回执。
   */
  let commentScope = $derived.by<CommentScope | null>(() => {
    const scope = taskScope;
    if (!scope) return null;
    if (activeLocalSession) {
      if (!sameWorktreePath(scope.worktree, activeLocalSession.repoPath)) return null;
      return {
        reviewId: activeLocalSession.reviewId,
        sessionId: "local",
        worktree: scope.worktree,
        baselineOid: scope.baselineOid,
        headOid: scope.headOid,
        rangeVersion: scope.rangeVersion,
        generation: scope.generation,
      };
    }
    const source = clioraReview.source;
    if (!source) return null;
    // 意见只属于同一条来源工作树：别的仓库里打开的同名任务不会借用这次审查的身份。
    if (!sameWorktreePath(scope.worktree, source.worktreePath)) return null;
    return {
      reviewId: source.reviewId,
      sessionId: source.sessionId,
      worktree: scope.worktree,
      baselineOid: scope.baselineOid,
      headOid: scope.headOid,
      rangeVersion: scope.rangeVersion,
      // 读取代次进身份：「状态形状没变、内容被改写」只有代次能说明。
      generation: scope.generation,
    };
  });
  /**
   * 任务读取代次已经落后于仓库代次：读完之后工作区又变了，而任务页还没重读完。
   * 不可变的 compare: 提交范围不受工作区代次推进影响。
   */
  let commentScopeOutdated = $derived(
    Boolean(
      commentScope &&
        taskScope &&
        !taskScope.rangeVersion.startsWith("compare:") &&
        opened &&
        sameWorktreePath(taskScope.worktree, opened.summary.path) &&
        taskScope.generation !== opened.generation,
    ),
  );
  let taskComments = $derived(commentScope ? commentsIn(commentScope) : []);
  let taskCommentKeys = $derived(commentScope ? commentLines(commentScope) : new Set<string>());
  let activeCommentReviewId = $derived(activeLocalSession?.reviewId ?? clioraReview.source?.reviewId ?? null);
  /** 上一条失效说明：只有来源还在时才成立，用户换会话后不冒充新意见的结论。 */
  let staleCommentNotice = $derived(
    activeCommentReviewId ? staleCommentBatches(activeCommentReviewId)[0]?.reason ?? null : null,
  );
  /** 读取代次落后于仓库代次时的就地说明：只有真的还有意见会被误送出时才提示。 */
  let commentScopeOutdatedNotice = $derived(
    commentScopeOutdated && taskComments.length > 0
      ? "工作区在这次读取之后又变化了，这批意见挂的行可能已经不是原来那一行；先重新读取任务，再写或送回意见。"
      : null,
  );
  /** 审查处理函数（意见、送回、重验、来源选择/关闭/返回）：App 只提供当前值与界面能力。 */
  const reviewActions = createReviewActions({
    opened: () => opened,
    taskScope: () => taskScope,
    taskTarget: () => taskTarget,
    commentScope: () => commentScope,
    commentScopeOutdated: () => commentScopeOutdated,
    nextId: () => nextId(),
    notice: (message, tone) => notice(message, tone),
    showError: (error) => showError(error),
    setTaskReviewNote: (message) => (taskReviewNote = message),
    // 逐文件撤销原因记到当前来源的工作台状态里：队列行上说明「内容变化 / 路径消失 / 无法确认」。
    setTaskReviewInvalidations: (items) => {
      if (workbenchId) recordRevocations(workbenchId, items);
    },
    confirmEditorLeave: (purpose) => confirmEditorLeave(purpose),
    confirmCommentDraft: (purpose) => confirmCommentDraft(purpose),
    refresh: () => refresh(),
    switchBlocked: () => switchBlocked(commandState),
    openRecent: (path) => openRecent(path),
    openTaskReview: (baseline) => openTaskReview(baseline),
    closeTask: () => closeTask(),
    closeReviewManager: () => {},
    clearSourcesNotice: () => (clioraSourcesNotice = ""),
    clearTaskReview: () => clearTaskReview(),
  });
  // 记住每个来源最近一次生效的意见范围：关闭非当前来源时据此计算未送回的意见。
  $effect(() => {
    reviewActions.rememberScope(commentScope);
  });
  let taskSelectedPath = $state<string | null>(null);
  let taskReviewNav = $state.raw<ReviewQueueState | null>(null);
  /** 审查进度控制面：已看计数与切换（Alt+M 走这里，勾选后折叠并跳到下一个未看）。 */
  let taskQueue = $state.raw<ReviewQueueControl | null>(null);
  let taskTarget = $derived<ReviewTarget | null>(
    taskScope
      ? {
          worktree: taskScope.worktree,
          scope: activeLocalSession ? localReviewScope(activeLocalSession.reviewId) : taskReviewScope(taskScope.baselineOid),
        }
      : null,
  );
  let taskReviewedSet = $derived(new Set(taskTarget ? Object.keys(reviewTokens(taskTarget)) : []));
  /** 任务净差异或本地独立审阅是否就是当前审阅对象：审查视图里有任务范围或本地审阅会话时成立。 */
  let inTask = $derived(workspaceView === "review" && (taskRequest !== null || activeLocalSession !== null));
  /** 命令与按钮作用的文件：任务视图用任务页自己的选择，改动视图用改动列表的选择。 */
  let activeSelectedPath = $derived(inTask ? taskSelectedPath : (selected?.path ?? null));
  /** 未审阅导航与已看标记只在审查视图里成立：改动视图没有审阅队列。 */
  let activeReviewNav = $derived(inTask ? taskReviewNav : null);

  /*
   * 审查工作台（R1、R6、R7、R11）：审查目标、来源菜单、完成栏模型与关闭确认都从这里派生。
   * 审查目标 = 本地已接受 Cliora 来源、远程审查来源或当前仓库的本地独立审阅会话；彼此严格隔离。
   */
  let remoteReviewId = $derived(remoteRepoState?.reviewId ?? null);
  let hasReviewTarget = $derived(clioraReview.sources.length > 0 || remoteReviewId !== null || repoLocalSession !== null);
  /** 当前工作台的来源身份：本地独立审阅用 local: id，远程来源用其 reviewId，本地 Cliora 用当前选中的来源。 */
  let workbenchId = $derived(activeLocalSession?.reviewId ?? remoteReviewId ?? clioraReview.source?.reviewId ?? null);
  let reviewSourceKind = $derived<"local" | "remote" | "standalone" | "none">(
    activeLocalSession
      ? "standalone"
      : remoteReviewId
        ? "remote"
        : clioraReview.source && opened && sameWorktreePath(clioraReview.source.worktreePath, opened.summary.path)
          ? "local"
          : "none",
  );
  let staleCommentCount = $derived(
    activeCommentReviewId ? staleCommentBatches(activeCommentReviewId).reduce((sum, batch) => sum + batch.comments.length, 0) : 0,
  );
  let standaloneSourceSummary = $derived.by<StandaloneReviewSummary | null>(() => {
    const session = repoLocalSession;
    if (!session || !opened) return null;
    const isCurrent = activeLocalSession?.reviewId === session.reviewId;
    const reviewed = Object.keys(reviewTokens({ worktree: session.repoPath, scope: localReviewScope(session.reviewId) })).length;
    const total = isCurrent && taskQueue ? taskQueue.total : isCurrent ? localReviewFiles.length : null;
    const comments = isCurrent ? taskComments.length : reviewActions.commentCounts(session.reviewId).comments;
    return {
      reviewId: session.reviewId,
      kind: session.kind,
      label: session.label,
      repoName: opened.summary.name,
      detail:
        session.kind === "compare"
          ? `${session.baseLabel ?? shortOid(session.baseOid ?? "")}..${session.headLabel ?? shortOid(session.headOid ?? "")}`
          : branchText,
      reviewed,
      total,
      comments,
      active: isCurrent,
    };
  });
  /** 当前来源工作树的真实状态：只用来源工作树自己的快照，别的仓库或没读到时按未知处理。 */
  let reviewWorktree = $derived.by<ReviewWorktreeState>(() => {
    const source = clioraReview.source;
    if (!source || !opened || !sameWorktreePath(source.worktreePath, opened.summary.path)) return { state: "unknown" };
    const count = opened.snapshot.files.length;
    return count > 0 ? { state: "dirty", count } : { state: "clean" };
  });
  let remoteReturnState = $state<{ reviewId: string; state: "returned" | "failed"; message: string; count: number } | null>(null);
  const BUSY_COMPLETION_REASON = "正在读取或写入，完成后再试。";
  let completionModel = $derived.by<ReviewCompletionModel>(() => {
    const kind = reviewSourceKind;
    if (kind === "standalone" && activeLocalSession) {
      return reviewCompletion({
        source: "standalone",
        commentCount: taskComments.length,
        draftCount: commentDraftCount(activeLocalSession.reviewId),
        staleCount: staleCommentCount,
        handoff: { state: "idle" },
        gitResult: { kind: "none" },
        worktree: { state: "unknown" },
        returnState: { state: "idle" },
        writeLocked: false,
        canFeedback: false,
        reviewLabel: activeLocalSession.label,
        reviewedCount: taskQueue?.reviewed ?? taskReviewedSet.size,
        totalFiles: taskQueue?.total ?? localReviewFiles.length,
        exportBusy: localReviewExportBusy,
      });
    }
    if (kind === "remote") {
      const returned = remoteReturnState?.reviewId === remoteReviewId ? remoteReturnState : null;
      return reviewCompletion({
        source: "remote",
        commentCount: 0,
        draftCount: 0,
        staleCount: 0,
        handoff: { state: "idle" },
        gitResult: { kind: "none" },
        worktree: { state: "unknown" },
        returnState: remoteReturning
          ? { state: "returning" }
          : returned?.state === "returned"
            ? { state: "returned", revision: returned.count }
            : returned?.state === "failed"
              ? { state: "failed", message: returned.message }
              : { state: "idle" },
        writeLocked: writeLocked || remoteRepoState?.pending === true,
        writeLockedReason: remoteRepoState?.pending ? "远端操作结果待确认，重新打开这个远端仓库核对后再返回。" : BUSY_COMPLETION_REASON,
        canFeedback: false,
      });
    }
    const source = clioraReview.source;
    const reviewId = kind === "local" && source ? source.reviewId : null;
    const result = clioraReview.result;
    return reviewCompletion({
      source: kind,
      commentCount: taskComments.length,
      unsentCount: unsentCommentCount(commentScope),
      draftCount: reviewId ? commentDraftCount(reviewId) : 0,
      staleCount: staleCommentCount,
      handoff: reviewActions.feedbackPreparing && reviewId ? { state: "preparing" } : reviewActions.handoffIn(reviewId, commentScope),
      earlierFeedbackId: reviewActions.earlierHandoff(reviewId, commentScope),
      gitResult: result ? { kind: result.outcome, oid: result.headOid } : { kind: "none" },
      // 始终显示实时工作区：返回后再提交或改动，计数随之更新；返回时的快照只进详情。
      worktree: reviewWorktree,
      returnedWorktree: reviewId ? (reviewActions.returnedWorktree[reviewId] ?? null) : null,
      returnState: reviewActions.returning && reviewId ? { state: "returning" } : reviewActions.returnOf(reviewId),
      writeLocked,
      writeLockedReason: BUSY_COMPLETION_REASON,
      canFeedback: commentScope !== null && !commentScopeOutdated,
      feedbackBlockedReason: commentScopeOutdated
        ? "工作区在这次读取之后又变化了，先重新读取任务再准备送回。"
        : "任务范围还没有读取完成，先等读取结束。",
    });
  });
  /** 命令面板里两个完成动作的禁用原因：与完成栏按钮同源；本地独立审阅严格禁止向 Cliora 发送回执。 */
  function completionReason(model: ReviewCompletionModel, id: "feedback" | "return"): string | null {
    if (reviewSourceKind === "standalone") {
      return "本地独立审阅不向 Cliora 发送意见或回执，请使用复制或导出 Markdown";
    }
    const action = model.primary?.id === id ? model.primary : model.secondary?.id === id ? model.secondary : null;
    if (!action) {
      if (id === "feedback") return reviewSourceKind === "none" ? "当前仓库没有选中的审查来源" : "先写一条意见，再送回原任务";
      return "当前仓库没有选中的审查来源";
    }
    return action.disabled ? (action.reason ?? "当前不可用") : null;
  }

  /** 来源菜单：人类可读信息在前，ID、路径与协议版本在详情里。 */
  let reviewSources = $derived(
    reviewSourceEntries(clioraReview.sources, clioraReview.source?.reviewId ?? null, opened?.summary.path ?? null, projects, {
      acceptedAt: (reviewId) => clioraSourceAcceptedAt(reviewId),
      comments: (reviewId) => ({ ...reviewActions.commentCounts(reviewId), drafts: commentDraftCount(reviewId) }),
      progress: (source) => {
        if (source.reviewId === clioraReview.source?.reviewId && taskQueue) {
          return { reviewed: taskQueue.reviewed, total: taskQueue.total };
        }
        const baseline = source.baseline?.trim();
        if (!baseline) return { reviewed: 0, total: null };
        return { reviewed: Object.keys(reviewTokens({ worktree: source.worktreePath, scope: taskReviewScope(baseline) })).length, total: null };
      },
      relative: (ms) => relativeTime(ms / 1000),
    }),
  );

  /** 工作台的整页状态（外壳层面）：没有来源、未选择来源、来源失效、版本不兼容。 */
  let reviewBlock = $derived.by<ReviewWorkbenchBlock | null>(() => {
    if (reviewSourceKind === "standalone" || reviewSourceKind === "remote") return null;
    const source = clioraReview.source;
    if (!source || reviewSourceKind === "none") {
      const some = clioraReview.sources.length > 0;
      return {
        kind: "no-source",
        title: some ? "未选择审查来源" : "没有审查来源",
        message: some
          ? "当前仓库没有选中的审查来源。用头部的来源切换选择一个来源，或回到改动、历史继续普通操作。"
          : "审查来源已关闭或尚未发起。仓库与阅读记录都保留；需要审查时从 Cliora 重新发起。",
        actions: [
          { id: "changes", label: "回到改动", icon: "file-diff", primary: true, run: () => runCommand("view.changes") },
          { id: "history", label: "查看历史", icon: "history", run: () => runCommand("view.history") },
        ],
      };
    }
    const issue = reviewActions.issueOf(source.reviewId);
    if (issue?.kind === "expired") {
      return {
        kind: "source-expired",
        title: "审查来源已失效",
        message: "这个来源已经不被 Twiglane 认可（应用重启或来源已关闭）。关闭它，再从原 Cliora 会话重新发起审查；仓库没有改动。",
        detail: issue.message,
        actions: [
          { id: "close", label: "关闭此来源", icon: "x", primary: true, disabledReason: writeLocked ? BUSY_COMPLETION_REASON : null, run: () => requestCloseSources([source.reviewId], "current") },
          { id: "changes", label: "回到改动", icon: "file-diff", run: () => runCommand("view.changes") },
        ],
      };
    }
    if (issue?.kind === "version") {
      return {
        kind: "version-incompatible",
        title: "审查协议版本不兼容",
        message: "这个来源使用的协议版本与当前 Twiglane 不兼容，无法送回意见或返回结果。请升级后从 Cliora 重新发起审查。",
        detail: `${issue.message}（来源协议 v${source.protocolVersion}）`,
        actions: [
          { id: "close", label: "关闭此来源", icon: "x", primary: true, disabledReason: writeLocked ? BUSY_COMPLETION_REASON : null, run: () => requestCloseSources([source.reviewId], "current") },
        ],
      };
    }
    return null;
  });

  /** 审查视图在切换条上的标记：意见数、状态点与本地/Cliora 模式。审查视图本身打开着时也保留这一项。 */
  let reviewSwitch = $derived(
    hasReviewTarget || workspaceView === "review"
      ? {
          comments: taskComments.length,
          tone: (reviewBlock && reviewBlock.kind !== "no-source") || reviewActions.issueOf(workbenchId) ? "warn" as const : "ok" as const,
          mode: reviewSourceKind === "standalone" ? "local" as const : "cliora" as const,
        }
      : null,
  );

  /*
   * 关闭来源（当前 / 单个 / 全部）：有未送回意见或草稿时先确认，取消后一切原样；
   * 没有会丢的内容时直接关闭。关闭从不自动选择其他来源。
   */
  let reviewClose = $state<{ ids: string[]; scope: "current" | "single" | "all"; impacts: ReviewCloseImpact[] } | null>(null);

  /*
   * 意见草稿关卡（R5）：切换来源、返回 Cliora、准备送回之前，当前来源有写了内容的意见草稿时先确认。
   * 草稿不会随送回或返回发出，也不会被这些动作删除；取消就停下，一切原样。
   */
  let draftConfirm = $state<{ purpose: CommentDraftPurpose; resolve: (ok: boolean) => void } | null>(null);
  const DRAFT_CONFIRM: Record<CommentDraftPurpose, { title: string; message: string; confirm: string }> = {
    switch: {
      title: "切换审查来源？",
      message: "当前来源有 1 条意见草稿还没保存。切换后草稿留在原来源，切回来可以继续编辑；它不会进入另一个来源的意见。",
      confirm: "仍然切换",
    },
    return: {
      title: "返回 Cliora？",
      message: "当前来源有 1 条意见草稿还没保存，它不会随返回发出。返回后草稿仍保留在这里。",
      confirm: "仍然返回",
    },
    feedback: {
      title: "送回意见？",
      message: "当前来源有 1 条意见草稿还没保存，它不会包含在这批送回的意见里。可以先保存草稿再送回。",
      confirm: "不含草稿送回",
    },
  };

  function confirmCommentDraft(purpose: CommentDraftPurpose): Promise<boolean> {
    // 已经有一个关卡在等回答：新的请求按取消处理，不叠两层对话框。
    if (draftConfirm) return Promise.resolve(false);
    return new Promise((resolve) => {
      draftConfirm = { purpose, resolve };
    });
  }

  function settleDraftConfirm(ok: boolean): void {
    const pending = draftConfirm;
    draftConfirm = null;
    pending?.resolve(ok);
  }

  function requestCloseSources(ids: string[], scope: "current" | "single" | "all") {
    if (switchBlocked(commandState)) {
      notice(switchBlockedReason(commandState));
      return;
    }
    const impacts = ids.map((id) => reviewActions.closeImpact(id)).filter((impact) => impact.unsent > 0 || impact.drafts > 0);
    if (impacts.length === 0) {
      void performCloseSources(ids, scope);
      return;
    }
    reviewClose = { ids, scope, impacts };
  }

  async function performCloseSources(ids: string[], scope: "current" | "single" | "all") {
    reviewClose = null;
    if (scope === "all") {
      await closeAllClioraReviews();
      return;
    }
    for (const id of ids) await closeClioraReview(id);
  }

  function copyCloseImpacts() {
    const pending = reviewClose;
    if (!pending) return;
    void copyText(pending.impacts.map((impact) => impact.text).filter(Boolean).join("\n\n"), "未送回的意见");
  }

  /** 完成栏的「返回 Cliora」：本地来源走原生返回，远程来源走远端返回。 */
  async function returnFromReview(): Promise<void> {
    if (reviewSourceKind === "remote") {
      await returnRemoteReview();
      return;
    }
    await returnToCliora();
  }

  let snapshotFiles = $derived(opened?.snapshot.files);
  let filesByPath = $derived.by(() => {
    const index = new Map<string, FileChange>();
    for (const file of snapshotFiles ?? []) {
      if (!index.has(file.path)) index.set(file.path, file);
    }
    return index;
  });
  let changeCount = $derived(opened?.snapshot.files.length ?? 0);
  let conflictCount = $derived(opened?.snapshot.files.filter((file) => file.unmerged).length ?? 0);
  let upstreamMissing = $derived(opened ? !opened.snapshot.branch.upstream : false);
  let syncPending = $derived<"fetch" | "pull" | "push" | null>(
    pending === "fetch" || pending === "pull" || pending === "push" ? pending : null,
  );
  let remoteState = $derived<"live" | "stale" | "off">(
    !opened
      ? "off"
      : opened.snapshot.branch.liveRemoteChecked
        ? "live"
        : opened.snapshot.branch.remoteCheckStale
          ? "stale"
          : "off",
  );

  /* 「全部暂存 / 全部取消暂存」的目标路径：与 FileList 分组头用的是同一套 groupFiles + filterRows，
     所以命令面板与分组头按钮作用在同一批文件上（冲突文件两边都排除）。 */
  let fileGroups = $derived(groupFiles(opened?.snapshot.files ?? []));
  let stageTargets = $derived(
    filterRows(fileGroups.unstaged, fileQuery)
      .filter((row) => !row.unmerged)
      .map((row) => row.path),
  );
  let unstageTargets = $derived(
    filterRows(fileGroups.staged, fileQuery)
      .filter((row) => !row.unmerged)
      .map((row) => row.path),
  );

  /* 上一个/下一个文件：单选走当前列表（含筛选）的顺序，跨分组；多选只在选中文件之间走（R20）。 */
  let multiActive = $derived(selectedSet.length > 1);
  let selectedRows = $derived(rowsInSelection(orderedRows(opened?.snapshot.files ?? []), selectedSet));
  let batch = $derived(batchTargets(selectedRows));
  let changesNav = $derived.by(() => {
    if (!opened) return fileNavState<FileRow>([], -1, goToFile);
    const items = multiActive ? selectedRows : fileList?.navigationRows() ?? orderedRows(opened.snapshot.files, fileQuery);
    const index = items.findIndex((row) => sameSelection(row, selected));
    return fileNavState(items, index, goToFile, multiActive ? "选中文件" : "文件");
  });
  /* 四个视图各有自己的文件顺序：改动列表、文件树、提交内的文件、任务净改动。 */
  let activeNav = $derived(
    stashVisible ? (stashNavigation?.files ?? null) : workspaceView === "changes"
      ? changesNav
      : workspaceView === "files"
        ? filesNav
        : workspaceView === "tags"
          ? null
          : inTask
          ? taskNav
          : historyNav,
  );
  const DIFF_TOOL_COMMANDS = {
    "diff.layout.unified": "unified",
    "diff.layout.split": "split",
    "diff.wrap": "wrap",
    "diff.pickLines": "pick",
    "diff.edit": "edit",
    "diff.readDocument": "read",
  } as const satisfies Record<string, DiffToolId>;
  /** 两份差异都可能挂着：只采用当前视图那一份，多选时单文件差异已经卸掉。 */
  let changesHunk = $state<HunkNavReport | null>(null);
  let multiHunk = $state<HunkNavReport | null>(null);
  let historyHunk = $state<HunkNavReport | null>(null);
  let activeHunk = $derived<HunkNavReport | null>(
    stashVisible ? (stashNavigation?.hunks ?? null) : workspaceView === "changes"
      ? multiActive
        ? multiHunk
        : changesHunk
      : inTask
        ? taskHunk
        : workspaceView === "history"
          ? historyHunk
          : null,
  );
  /** 回调身份必须稳定：内联函数每次渲染都是新的，差异视图会在上报和清空之间打转。 */
  function assignHunk(current: HunkNavReport | null, nav: HunkNavReport | null): HunkNavReport | null {
    if (nav === null) return current === null ? current : null;
    if (current && current.jump === nav.jump && current.prevReason === nav.prevReason && current.nextReason === nav.nextReason && diffToolsKey(current.tools) === diffToolsKey(nav.tools)) return current;
    return nav;
  }
  function reportChangesHunk(nav: HunkNavReport | null) {
    changesHunk = assignHunk(changesHunk, nav);
  }
  function reportMultiHunk(nav: HunkNavReport | null) {
    multiHunk = assignHunk(multiHunk, nav);
  }
  function reportHistoryHunk(nav: HunkNavReport | null) {
    historyHunk = assignHunk(historyHunk, nav);
  }
  function reportTaskHunk(nav: HunkNavReport | null) {
    taskHunk = assignHunk(taskHunk, nav);
  }

  /**
   * 当前文件在真实 Git 状态里属于哪一侧：整文件暂存/取消暂存都以它为唯一依据。
   * 任务净差异来自提交时（真实状态里没有未提交改动）这里是 none，命令就地说明原因。
   */
  let activeFileStage = $derived.by<{ path: string | null; side: "staged" | "unstaged" | "none"; otherSide: boolean }>(() => {
    // 只有改动视图把选择作用在真实 Git 状态上；审查是只读的，文件/历史视图没有可写的这一侧。
    const path = workspaceView === "changes" ? activeSelectedPath : null;
    const file = path ? filesByPath.get(path) : undefined;
    // 改动视图按用户选中的那一侧判定：同一路径同时有已暂存与未暂存时，选中已暂存就必须能取消暂存。
    // 任务行的侧别只是净结果（不等于真实索引状态），所以任务视图只按真实文件状态判定。
    const chosen = selected?.side ?? null;
    const side = path ? fileStageSide(file, chosen) : "none";
    // 同一路径另一侧是否也有改动：命令面板的禁用原因据此指向用户选中的那一侧。
    const otherSide = file != null && side !== "none" && hasSide(file, side === "staged" ? "unstaged" : "staged");
    return { path: path ?? null, side, otherSide };
  });

  let previousBranch = $derived.by(() => {
    void recentBranchVersion;
    if (!opened) return null;
    return previousRecentBranch(
      opened.summary.path,
      opened.snapshot.branch.detached ? null : opened.snapshot.branch.name,
    );
  });

  /* 命令注册表的唯一状态输入：标题栏、左栏、溢出菜单与命令面板都读这一份。 */
  /** Alt+B 与命令面板：当前视图里正在看的文件。审查与改动看选中文件，文件视图交给内容区自己开关。 */
  let blameCommandState = $derived.by<{ open: boolean; reason: string | null } | null>(() => {
    if (!opened) return null;
    if (blameRequest) return { open: true, reason: null };
    if (workspaceView === "files") return filesView?.blameState() ?? null;
    if (workspaceView === "review") return { open: false, reason: taskSelectedPath ? null : "先在审查目录里选中一个文件" };
    if (workspaceView === "changes") {
      if (!selected) return { open: false, reason: "先在改动列表里选中一个文件" };
      const file = filesByPath.get(selected.path);
      const gone = selected.side === "staged" ? file?.staged === "deleted" : file?.unstaged === "deleted";
      return { open: false, reason: gone ? "文件已删除，右键删除的行可以追溯旧版本" : null };
    }
    return { open: false, reason: "在差异里右键一行，或从差异的「更多」菜单打开" };
  });

  /** 「最近放弃」与「忽略规则」入口的不可用原因：远端组件缺少对应能力时提示升级。 */
  let discardBackupsUnavailable = $derived(
    remoteKey && !hasRemoteCapability(remoteKey, "discardBackupsList") ? "远端组件版本过旧，升级远端组件后才能恢复放弃的改动" : null,
  );
  let ignoreRulesReason = $derived(
    opened ? ignoreRulesUnavailableReason(opened.summary.path, remoteKey ? hasRemoteCapability : undefined) : "先打开一个仓库",
  );
  type BrowsePoint = {
    repo: string;
    view: WorkspaceView;
    selection: FileSelection | null;
    selections: FileSelection[];
    query: string;
    file: FilePosition | null;
    blame: BlamePosition | null;
    historyPath: string | null;
    historyQuery: string;
    restore?: () => void;
  };
  let historyView = $state<{
    bookmark: () => () => void;
    jumpToHead: () => void;
    showList: () => boolean;
    onReadingKey: (event: KeyboardEvent) => void;
    evictReading?: (repoPath: string) => boolean;
  } | null>(null);
  let blameView = $state<{ location: () => NonNullable<BrowsePoint["blame"]> } | null>(null);
  let trail = $state.raw(emptyTrail<BrowsePoint>());
  let navigating = $state(false);
  let syncIssue = $state<string | null>(null);
  const canBrowse = $derived(workspaceView === "changes" || workspaceView === "files" || workspaceView === "history");
  const navigationState = $derived.by<NavigationControls | null>(() => {
    if (!opened || !canBrowse) return null;
    return {
      backReason: navigating ? "正在定位" : trail.back.length ? null : "没有更早的浏览位置",
      forwardReason: navigating ? "正在定位" : trail.forward.length ? null : "没有更晚的浏览位置",
      run: (direction) => runCommand("file." + direction),
    };
  });

  function currentPoint(): BrowsePoint | null {
    if (!opened || !canBrowse) return null;
    return {
      repo: opened.summary.path, view: workspaceView,
      selection: workspaceView === "changes" && selected ? { ...selected } : null,
      selections: workspaceView === "changes" ? [...selectedSet] : [],
      query: fileQuery,
      file: workspaceView === "files" ? filesView?.location() ?? null : null,
      historyPath, historyQuery, restore: workspaceView === "history" ? historyView?.bookmark() : undefined,
      blame: blameRequest ? blameView?.location() ?? {
        path: blameRequest.path, revision: blameRequest.revision, line: blameRequest.line, label: blameRequest.label,
      } : null,
    };
  }

  function rememberLocation() {
    if (navigating) return;
    const point = currentPoint();
    if (point) trail = leavePoint(trail, point);
  }

  function forgetForward() {
    if (!navigating && trail.forward.length) trail = { ...trail, forward: [] };
  }

  function rememberFileJump() {
    if (filesView?.location()) rememberLocation();
    else forgetForward();
  }

  async function navigate(direction: "back" | "forward") {
    const current = currentPoint();
    if (!current || !opened || navigating) return;
    const epoch = repositoryEpoch;
    navigating = true;
    try {
      if (workspaceView === "files" && hasLeaveDrafts() && !(await confirmEditorLeave("切换浏览位置"))) return;
      if (!opened || repositoryEpoch !== epoch) return;
      const resolve = createSelectionResolver(opened.snapshot.files, false);
      let candidates = trail;
      let target: BrowsePoint | undefined;
      while (candidates[direction].length) {
        const result = travel(candidates, direction, current, (entry) =>
          entry.repo === current.repo &&
          (entry.view !== "files" || filesViewEnabled) &&
          (entry.view !== "changes" || !entry.selection || Boolean(resolve(entry.selection))),
        );
        if (result.skipped) notice("已跳过不再可用的浏览位置。", "warn");
        target = result.point;
        if (!target) {
          trail = result.trail;
          break;
        }
        if (target.view === "files" && target.file) {
          if (workspaceView !== "files") useView("files", false);
          await tick();
          if (repositoryEpoch !== epoch || workspaceView !== "files") return;
          const found = await filesView?.restore(target.file);
          if (repositoryEpoch !== epoch || workspaceView !== "files") return;
          if (!found) {
            notice("原文件已不可用，已跳过此浏览位置。", "warn");
            candidates = { ...candidates, [direction]: result.trail[direction] };
            trail = candidates;
            target = undefined;
            continue;
          }
        }
        trail = result.trail;
        break;
      }
      if (!target) {
        if (workspaceView !== current.view) useView(current.view, false);
        return;
      }
      closeBlame(false);
      if (target.view === "changes") {
        fileQuery = target.query;
        selected = target.selection;
        selectedSet = target.selections;
        settleSelection(resolve);
      }
      if (target.view === "history") {
        historyPath = target.historyPath;
        historyQuery = target.historyQuery;
        historyReveal = null;
        target.restore?.();
      }
      useView(target.view, false);
      await tick();
      if (repositoryEpoch !== epoch || workspaceView !== target.view) return;
      if (target.view === "changes" && selected) fileList?.revealRow(selected);
      if (target.blame) {
        const { path, revision, line, label } = target.blame;
        openBlameView(path, revision, line, label);
      }
    } finally {
      navigating = false;
    }
  }

  let commandState = $derived<CommandState>({
    hasRepo: repositoryVisible,
    workbench: experimentalWorkbench ? {
      tabs: workbenchTabs.tabs.length,
      closed: workbenchTabs.closedStack.length,
      canReturn: !!opened,
      activeTabPinned: opened && !experimentalOverviewActive
        ? Boolean(workbenchTabs.findTab(opened.summary.path)?.pinned)
        : undefined,
      cleanTabs: workbenchTabs.tabs.reduce((count, tab) => count + (isTabClean(tab) ? 1 : 0), 0),
    } : undefined,
    surface: experimentalOverviewActive ? "overview" : drawerSurface ?? (stashVisible ? "stash" : undefined),
    surfaceSearchable: experimentalOverviewActive ? !!overviewCommands?.searchable :
      drawerSurface ? drawerSurface === "activity" || terminalCount > 0 : !stashVisible || !!stashNavigation?.searchable,
    refreshBlocked: overviewCommands?.refreshBlocked,
    remoteWriteBlocker: remoteRepoState?.pending
      ? "远端操作结果待确认，请先核对"
      : remoteRepoState?.connected === false ? "远端连接已断开，请先重新连接" : null,
    workspaceView: inTask ? "task" : workspaceView,
    reviewWorkbench: {
      available: hasReviewTarget,
      feedbackReason: completionReason(completionModel, "feedback"),
      returnReason: completionReason(completionModel, "return"),
    },
    taskModal,
    sidebarHidden,
    canFocusReading,
    focusedReading,
    // 任务级 modal 层占着单槽时写动作同样不可用：命令可用性与执行 guard 读同一份判定，
    // 否则面板/菜单里的「可用」会在阅读窗口下面成为一句不成立的话（R11）。
    writeLocked: writeLocked || documentRequest !== null,
    // 只把写动作算作「正在写入」：pending 也承载差异续读（"diff"），
    // 把它算成写入会让读取期间的不可用原因失真（R11）。
    writing: workbenchWriting || (pending !== null && pending !== "diff"),
    reading: reading || pending === "diff",
    // 与 openRecent 的执行 guard 同源：本地写入与差异续读期间不切换仓库（R11）；
    // 远程操作只是在等网络，切换时先停下它，不挡切换。
    switchingBlocked: workbenchWriting || adoptingRemoteRead || (pending !== null && !SWITCH_INTERRUPTIBLE.has(pending)),
    upstreamMissing,
    forcePushAvailable,
    upstreamEditable: opened ? Boolean(opened.snapshot.branch.name) && !opened.snapshot.branch.detached && !opened.snapshot.branch.unborn : false,
    mergeAbortable,
    hasConflicts: conflictCount > 0,
    bisectActive: Boolean(bisectState?.active),
    previousBranch,
    stagedCount: scope.paths.length,
    allowEmptyCommit: commitOptions.allowEmpty,
    isRemoteRepo: remoteKey !== null,
    stageTargets,
    unstageTargets,
    fileNav: activeNav,
    review: activeReviewNav
      ? {
          prevReason: activeReviewNav.prevReason,
          nextReason: activeReviewNav.nextReason,
          toggleReason: activeSelectedPath ? (reviewBusy === activeSelectedPath ? "正在确认这个文件的快照" : null) : "先选择一个文件",
          reviewed: activeSelectedPath ? taskReviewedSet.has(activeSelectedPath) : false,
          remaining: activeReviewNav.remaining,
          total: activeReviewNav.total,
        }
      : null,
    fileStage: { path: activeFileStage.path, side: activeFileStage.side, reason: null, otherSide: activeFileStage.otherSide },
    hunkNav: activeHunk ? { prevReason: activeHunk.prevReason, nextReason: activeHunk.nextReason } : null,
    diffTools: activeHunk?.tools ?? null,
    // 文件树定位以改动视图的选中文件为目标：没有选中就没有可定位的文件。
    currentFilePath: selected?.path ?? null,
    blame: blameCommandState,
    filesViewEnabled,
    tagsViewEnabled,
    externalEditorReason: unconfiguredReason(externalTools, "editor"),
    externalTerminalReason: unconfiguredReason(externalTools, "terminal"),
    ignoreRulesReason: opened ? ignoreRulesReason : null,
    fileHistory: navigationState,
    unbornHead: opened ? Boolean(opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) : false,
    draft,
    theme,
    recentRepos: switcherRepos,
    currentRepoPath: opened?.summary.path ?? null,
  });
  /** 状态栏只给一句正在进行的动作：本地读取、远程网络与写入不共用「加载中」这种笼统说法（R6）。 */
  let pendingLabel = $derived.by(() => {
    if (stashWriting) return "正在处理储藏";
    if (workbenchOverviewWriting) return "正在批量同步";
    switch (pending) {
      case "fetch":
        return "正在检查远程";
      case "pull":
        return "正在拉取";
      case "push":
        return "正在推送";
      case "publish":
        return "正在发布";
      case "associate":
        return "正在关联上游";
      case "add":
      case "open":
        return "正在读取仓库";
      case "clone":
        return "正在克隆";
      case "entry":
        return "正在整理文件";
      case "close-tab":
        return "正在关闭仓库";
      default:
        return commandState.writing ? "写入中" : "读取中";
    }
  });
  let paletteCommands = $derived(
    paletteOpen ? paletteItems(commandState).map((item) => ({
      ...item,
      run: () => runCommand(item.id),
    })) : [],
  );
  /**
   * 运行环境正常（Git 可用且版本不低于基线）时，「运行依赖」说明对用户没有行动价值，
   * 不在提交区菜单里占位；仍可从命令面板与设置 → 运行环境查看。缺失或过低时它才回到菜单里。
   */
  let runtimeHealthy = $derived(git !== null && git.available && !git.belowBaseline);
  let overflowCommands = $derived(
    OVERFLOW_COMMAND_IDS.filter((id) => !(id === "dialog.dependencies" && runtimeHealthy))
      .map((id) => commandById(id))
      .filter((command): command is NonNullable<typeof command> => Boolean(command)),
  );

  /* ---- 通知队列（R16）：外壳的三条旧提示通道统一交给 toast 队列渲染 ----
   *
   * banner（失败 / 部分完成）、phaseNote（成功）与 warning（设置读取告警）仍是外壳里的状态变量，
   * 各写入点的语义不变；这里把每条通道映射成队列里的一条通知：内容变了就换一条（重新计时），
   * 只是动作可用性变了就原地更新；用户关闭或到时收起时把对应状态清空。
   * 队列本身负责最多 3 条、悬停 / 聚焦暂停、error 常驻、离场动效与减少动效。
   */
  type ShellChannel = "banner" | "phase" | "warning";
  interface ShellToast {
    key: string;
    tone: ToastTone;
    message: string;
    detail?: string | null;
    actions?: ToastAction[];
    timeout?: number | null;
  }
  const channelToasts: Record<ShellChannel, { id: number; key: string } | null> = { banner: null, phase: null, warning: null };

  function syncChannel(channel: ShellChannel, next: ShellToast | null) {
    const current = channelToasts[channel];
    if (!next) {
      channelToasts[channel] = null;
      if (current) toasts.dismiss(current.id);
      return;
    }
    if (current && current.key === next.key && toasts.has(current.id)) {
      toasts.update(current.id, { actions: next.actions ?? [] });
      return;
    }
    if (current) toasts.dismiss(current.id);
    const id = toasts.push({
      tone: next.tone,
      message: next.message,
      detail: next.detail ?? null,
      actions: next.actions ?? [],
      ...(next.timeout !== undefined ? { timeout: next.timeout } : {}),
    });
    channelToasts[channel] = { id, key: next.key };
  }

  $effect(() => {
    const message = banner;
    if (!message) {
      untrack(() => syncChannel("banner", null));
      return;
    }
    const tone: ToastTone = bannerTone === "error" ? "error" : "warn";
    const detail = bannerDetail && bannerDetail.banner === message ? bannerDetail.text : null;
    const actions: ToastAction[] = [];
    if (forceBanner === message && forcePushAvailable) {
      actions.push({
        label: "强制推送（安全）…",
        primary: true,
        disabledReason: writeLocked ? "正在执行其他操作" : null,
        run: openForcePush,
      });
    }
    if (externalToolBanner === message) {
      actions.push({
        label: "外部工具设置…",
        run: () => {
          banner = null;
          externalToolBanner = null;
          openSettings("externalTools");
        },
      });
    }
    const key = `${tone}\u0000${message}\u0000${detail ?? ""}`;
    untrack(() => syncChannel("banner", { key, tone, message, detail, actions }));
  });

  $effect(() => {
    const message = phaseNote;
    // 推送还有待续的步骤（重试推送）时，成功提示不自动收起：它说明了为什么还要再点一次。
    const sticky = Boolean(remoteKey ? visiblePushFailure && remoteRepoState?.pushContinuation : pushRetry);
    untrack(() =>
      syncChannel("phase", message ? { key: `${sticky}\u0000${message}`, tone: "success", message, timeout: sticky ? null : undefined } : null),
    );
  });

  $effect(() => {
    const message = warning;
    untrack(() => syncChannel("warning", message ? { key: message, tone: "warn", message } : null));
  });

  /** 通道对应的通知被关闭或到时收起：清掉外壳里的状态，下一次同样的提示仍能再出现。 */
  $effect(() => {
    const items = toasts.items;
    untrack(() => {
      for (const channel of ["banner", "phase", "warning"] as const) {
        const current = channelToasts[channel];
        if (!current || items.some((item) => item.id === current.id)) continue;
        channelToasts[channel] = null;
        if (channel === "banner") {
          banner = null;
          externalToolBanner = null;
        } else if (channel === "phase") {
          phaseNote = null;
        } else {
          warning = null;
        }
      }
    });
  });
  // 新外壳建立时（测试、热更新）先清空队列：上一个外壳留下的常驻错误通知不能带过来。
  // 放在初始化阶段而不是卸载时：卸载时清空会触发离场动画，动画随即被销毁取消。
  toasts.clear();

  /** Git 恢复可用后重新武装诊断入口：下次缺失时它还要再出现一次。 */
  $effect(() => {
    if (git?.available) gitDismissed = false;
  });

  function nextId(): number {
    requestSerial += 1;
    return requestSerial;
  }

  /**
   * 把焦点放进当前视图的搜索框。命令面板关闭时会把焦点还给打开前的控件，
   * 所以从面板执行时要等这一轮收尾后再聚焦。
   */
  function focusFinder() {
    if (drawerSurface) {
      const pick = () => {
        if (drawerSurface === "terminal") void terminalPanel?.openFind();
        else if (drawerSurface === "activity") focusFindTarget(document.querySelector("[data-activity-search]"), null);
      };
      if (paletteOpen) setTimeout(pick, 0);
      else pick();
      return;
    }
    // 有单行选区时作为筛选词带入（与文件内查找一致）；从命令面板执行时选区是面板自己的，不带入。
    // 选区落在差异代码里时不带入：代码片段填进文件/提交筛选框只会把列表筛空。
    const anchor = document.getSelection?.()?.anchorNode ?? null;
    const anchorElement = anchor instanceof Element ? anchor : anchor?.parentElement ?? null;
    const inCode = !!anchorElement?.closest("section.diff, [data-diff-row]");
    const seed = paletteOpen || inCode ? null : findSeed(selectedText());
    const pick = () => {
      if (experimentalOverviewActive) {
        focusFindTarget(document.querySelector<HTMLInputElement>("[data-overview-search]"), seed);
        return;
      }
      if (stashVisible) {
        focusFindTarget(document.querySelector<HTMLInputElement>("[data-stash-search]"), seed);
        return;
      }
      if (visibleView === "files" && !document.getElementById("files-search")) {
        focusFindTarget(document.querySelector<HTMLInputElement>("#file-content-search, #file-quick-open"), seed);
        return;
      }
      const target = inTask
        ? document.getElementById("task-file-search")
        : workspaceView === "history"
          ? document.getElementById("history-search")
          : workspaceView === "files"
            ? document.getElementById("files-search")
            : workspaceView === "tags"
              ? document.getElementById("tags-search")
              : opened
              ? document.getElementById("file-search")
              : document.getElementById("welcome-search") ?? document.querySelector<HTMLElement>(".welcome-actions button");
      focusFindTarget(target, seed);
    };
    const revealingHistory = visibleView === "history" && historyView?.showList();
    const openingPane = opened && filesHidden;
    if (focusedReading) layout.setReading(false);
    else if (openingPane) layout.setHidden(false);
    if (paletteOpen) setTimeout(pick, 0);
    else if (openingPane || revealingHistory) void tick().then(pick);
    else pick();
  }

  /** 运行提示：默认是成功提示；部分条目未完成的结论不能藏在"完成"的绿字里，改走黄色提示条。 */
  function notice(message: string, tone: "ok" | "warn" = "ok") {
    phaseNote = tone === "ok" ? message : null;
    banner = tone === "ok" ? null : message;
    if (tone === "warn") bannerTone = "warn";
    live = message;
  }

  /**
   * 任务读取失败：任务页已经就地给出原因与恢复入口，这里只把同一句原因交给读屏器，
   * 不再额外弹一条通知条——同一件事不该在两处各说一遍。
   */
  function announceTaskFailure(error: unknown) {
    live = normalizeError(error).message;
    if (opened) void refreshActivityErrorCount(opened.summary.path);
  }

  function showError(error: unknown) {
    const failure = error as AppFailure;
    const normalized = failure?.message ? failure : normalizeError(error);
    // 失败结论与上一次的成功提示不能同时挂着：error toast 出现时把旧成功 toast 收起。
    phaseNote = null;
    externalToolBanner = null;
    banner = normalized.message;
    bannerTone = "error";
    live = normalized.message;
    if (opened) void refreshActivityErrorCount(opened.summary.path);
  }

  /**
   * 推送失败平时只在提交区的推送行说明（R16 只展示一处）。但提交区在改动视图里，
   * 从历史、文件、标签或审查视图经命令面板触发「提交并推送」时它是 inert 的：这时改由一条常驻通知说明，
   * 原始输出收进详情，并提供回到改动视图的入口；回到改动视图或失败消失后通知收起，仍只有一处。
   */
  const PUSH_FAILURE_TOAST_KEY = "push-failure";
  function surfacePushFailureOffChanges(message: string, detail: string | null) {
    if (workspaceView === "changes") return;
    toasts.dismissKey(PUSH_FAILURE_TOAST_KEY);
    toasts.push({
      tone: "error",
      message,
      detail,
      dedupeKey: PUSH_FAILURE_TOAST_KEY,
      actions: [{ label: "回到改动", primary: true, run: () => runCommand("view.changes") }],
    });
  }

  $effect(() => {
    if (workspaceView === "changes" || !visiblePushFailure) {
      untrack(() => toasts.dismissKey(PUSH_FAILURE_TOAST_KEY));
    }
  });

  /** 审查链接失败：路径类错误先说原因与恢复动作，原始诊断收进详情；其他错误走通用提示。 */
  function showClioraLinkError(error: unknown) {
    const failure = normalizeError(error);
    const friendly = clioraLinkFailureNotice(failure);
    if (!friendly) {
      showError(error);
      return;
    }
    phaseNote = null;
    banner = friendly.message;
    bannerTone = "error";
    bannerDetail = friendly.detail ? { banner: friendly.message, text: friendly.detail } : null;
    live = friendly.message;
  }

  /* ---- 可操作的成功通知（R16）：撤销提交、撤销批量暂存、恢复放弃 ---- */

  /** 最近一次本地提交的撤销通知：条件不再满足时按钮失效并说明原因，而不是悄悄消失。 */
  let commitUndo = $state<{ id: number; repo: string; oid: string } | null>(null);

  function commitUndoReason(repo: string, oid: string): string | null {
    const current = opened;
    if (!current || current.summary.path !== repo) return "已切换仓库，不能撤销这次提交";
    const branch = current.snapshot.branch;
    if (branch.headOid !== oid) return "当前分支已不在这次提交上，不能撤销";
    if (branch.upstream && branch.ahead === 0) return "这次提交已推送，不能撤销";
    if (writeLocked) return BUSY_REASON;
    return null;
  }

  function commitUndoActions(repo: string, oid: string): ToastAction[] {
    return [
      {
        label: "撤销提交",
        primary: true,
        disabledReason: commitUndoReason(repo, oid),
        // 走「撤销最近提交」的既有预览与确认：只撤销这一次提交（expectedHead），改动回到暂存区。
        run: () => recovery?.undoLatest(oid),
      },
    ];
  }

  function showCommitUndo(repo: string, oid: string, summary: string) {
    // 与 notice() 一致：成功结论出现时收起上一次的失败通知，二者不能同时挂着。
    phaseNote = null;
    banner = null;
    externalToolBanner = null;
    if (commitUndo) toasts.dismiss(commitUndo.id);
    const id = toasts.push({ tone: "success", message: summary, dedupeKey: "commit-undo", actions: commitUndoActions(repo, oid) });
    commitUndo = { id, repo, oid };
  }

  $effect(() => {
    const entry = commitUndo;
    if (!entry) return;
    // 跟踪 HEAD、领先数、仓库与写锁：任一变化都重新计算按钮是否可用。
    void opened?.snapshot.branch.headOid;
    void opened?.snapshot.branch.ahead;
    void writeLocked;
    untrack(() => {
      if (!toasts.has(entry.id)) {
        commitUndo = null;
        return;
      }
      toasts.update(entry.id, { actions: commitUndoActions(entry.repo, entry.oid) });
    });
  });

  /**
   * 批量暂存（多选或「全部暂存」）成功后的撤销：只在这批文件仍然全部处于已暂存时可用。
   * 不按 generation 判定——git add 写索引后监视器会推高 generation，那样撤销几乎总是立刻失效；
   * 这里看的是这批路径在最新快照里的真实暂存状态，任何一个被改动过就不再整批撤销。
   */
  let stageUndo = $state<{ id: number; repo: string; paths: string[] } | null>(null);

  function stageUndoReason(repo: string, paths: readonly string[]): string | null {
    if (opened?.summary.path !== repo) return "已切换仓库，不能撤销这次暂存";
    const files = new Map(opened.snapshot.files.map((file) => [file.path, file]));
    if (paths.some((path) => (files.get(path)?.staged ?? "none") === "none")) {
      return "部分文件的暂存状态已经变化，不能再整批撤销";
    }
    if (writeLocked && !stageQueue.busy) return BUSY_REASON;
    return null;
  }

  function stageUndoActions(repo: string, paths: string[]): ToastAction[] {
    return [
      {
        label: "撤销",
        primary: true,
        disabledReason: stageUndoReason(repo, paths),
        run: () => {
          if (stageUndoReason(repo, paths)) return;
          void unstagePaths(paths);
        },
      },
    ];
  }

  /**
   * before 是入队前的文件快照：原先已经有暂存内容（部分暂存）的文件不进入撤销范围——
   * 整文件取消暂存会把它们原来逐块暂存的选择一并丢掉，撤销就不再是「回到操作前」。
   */
  function showStageUndo(repo: string, paths: string[], before: readonly FileChange[]) {
    if (paths.length < 2) return;
    const prior = new Map(before.map((file) => [file.path, file.staged]));
    const kept = paths.filter((path) => (prior.get(path) ?? "none") !== "none");
    const undoPaths = paths.filter((path) => !kept.includes(path));
    if (stageUndo) toasts.dismiss(stageUndo.id);
    const id = toasts.push({
      tone: "success",
      message: kept.length > 0
        ? `已暂存 ${paths.length} 个文件。其中 ${kept.length} 个原先已有部分暂存，${undoPaths.length > 0 ? "撤销时保持原样" : "无法撤销到操作前的暂存状态"}`
        : `已暂存 ${paths.length} 个文件`,
      dedupeKey: "stage-undo",
      actions: undoPaths.length > 0 ? stageUndoActions(repo, undoPaths) : [],
    });
    stageUndo = undoPaths.length > 0 ? { id, repo, paths: undoPaths } : null;
  }

  $effect(() => {
    const entry = stageUndo;
    if (!entry) return;
    void opened?.snapshot.files;
    void opened?.summary.path;
    void writeLocked;
    untrack(() => {
      if (!toasts.has(entry.id)) {
        stageUndo = null;
        return;
      }
      toasts.update(entry.id, { actions: stageUndoActions(entry.repo, entry.paths) });
    });
  });

  /** 「最近放弃」窗口：focusId 定位到某次放弃，autoRestore 打开后直接恢复它。 */
  let discardBackupsRequest = $state<{ focusId: string | null; autoRestore: boolean } | null>(null);

  function openDiscardBackups(focusId: string | null = null, autoRestore = false) {
    if (!opened) return;
    if (focusId && discardBackupsUnavailable) {
      notice(discardBackupsUnavailable, "warn");
      return;
    }
    discardBackupsRequest = { focusId, autoRestore };
  }

  function reportDiscard(repo: string, message: string, result: { backupId?: string | null; backupSkipped?: string[] }) {
    if (opened?.summary.path !== repo) return;
    const id = result.backupId;
    const epoch = repositoryEpoch;
    phaseNote = null;
    live = message;
    function show(restore: boolean) {
      if (epoch !== repositoryEpoch || opened?.summary.path !== repo || !id) return;
      openDiscardBackups(id, restore);
    }
    const backed = id && !discardBackupsUnavailable;
    toasts.push({
      tone: "success",
      message: message + (result.backupSkipped?.length ? "有 " + result.backupSkipped.length + " 个文件未备份。"
        : !backed ? "没有可核对的备份回执。" : ""),
      dedupeKey: id ? "discard-restore-" + id : "discard-no-backup",
      timeout: 10000,
      actions: backed ? [
        { label: "恢复", primary: true, run: () => show(true) },
        { label: "最近放弃…", run: () => show(false) },
      ] : [],
    });
  }

  function onDiscarded(result: { files: unknown[]; backupId?: string | null; backupSkipped?: string[] }, repo: string) {
    reportDiscard(repo, phaseNote ?? `已放弃 ${result.files.length} 个文件的修改。`, result);
  }

  /** 换仓库时收起只属于原仓库的通知：撤销提交 / 暂存、身份提示。 */
  function dismissRepoToasts() {
    if (commitUndo) toasts.dismiss(commitUndo.id);
    for (const item of toasts.items) {
      if (item.dedupeKey?.startsWith("discard-restore-")) toasts.dismiss(item.id);
    }
    if (stageUndo) toasts.dismiss(stageUndo.id);
    commitUndo = null;
    stageUndo = null;
    toasts.dismissKey("identity-prompt");
    identityPrompt = null;
  }

  /* ---- 身份档案（R9）：标题栏显示当前身份；打开仓库时按规则非阻塞地提示应用，不自动写入 ---- */

  let repoIdentity = $state<{ repo: string; label: string } | null>(null);
  let identityState = $state<IdentityProfilesState | null>(null);
  let identityPrompt = $state<{ repo: string; profileId: string } | null>(null);
  let identitySerial = 0;
  const identitySupported = () => typeof api.identityProfilesGet === "function" && typeof api.gitConfigList === "function";

  /**
   * 读当前仓库生效的提交身份； prompt 为真时再按档案规则判断要不要提示。
   * 读取失败不影响打开仓库，也不弹错误。
   */
  async function loadRepoIdentity(repo: string, generation: number, prompt: boolean) {
    if (!identitySupported()) return;
    const serial = ++identitySerial;
    try {
      const config = await api.gitConfigList(repo, generation, nextId());
      if (serial !== identitySerial || opened?.summary.path !== repo || !config) return;
      if (typeof config.generation === "number") adoptGeneration(config.generation);
      repoIdentity = { repo, label: effectiveIdentity(config).label };
      if (!prompt) return;
      const localEmail = config.entries.find((entry) => entry.key.toLowerCase() === "user.email")?.localValue ?? null;
      if (localEmail && localEmail.trim()) return;
      const state = identityState ?? (await api.identityProfilesGet());
      if (serial !== identitySerial || opened?.summary.path !== repo || !state) return;
      identityState = state;
      if (state.profiles.length === 0) return;
      const remotes = await api
        .remoteState(repo, opened.generation, nextId())
        .then((result) => result.remotes.flatMap((remote) => [remote.fetchUrl, remote.pushUrl ?? ""]).filter(Boolean))
        .catch(() => [] as string[]);
      if (serial !== identitySerial || opened?.summary.path !== repo) return;
      const hit = matchProfile(repo, remotes, localEmail, state.promptDismissed, state.profiles);
      if (hit) showIdentityPrompt(repo, hit.profile, `${hit.rule.kind === "remoteHost" ? "远程主机" : "仓库路径"}命中规则 ${hit.rule.pattern}`);
    } catch {
      // 身份只是辅助信息：读不到时标题栏不显示，也不提示。
    }
  }

  function showIdentityPrompt(repo: string, profile: IdentityProfile, reason: string) {
    identityPrompt = { repo, profileId: profile.id };
    toasts.push({
      tone: "info",
      message: `本仓库还没有设置提交邮箱，要应用身份「${profile.label}」吗？`,
      detail: `${profile.userName} <${profile.userEmail}> · ${reason}。只写入本仓库配置，不改全局。`,
      dedupeKey: "identity-prompt",
      timeout: null,
      actions: [
        { label: "应用", primary: true, run: () => applyIdentity(repo, profile) },
        { label: "忽略", run: () => (identityPrompt = null) },
        { label: "不再提示此仓库", run: () => dismissIdentity(repo) },
      ],
    });
  }

  async function applyIdentity(repo: string, profile: IdentityProfile) {
    identityPrompt = null;
    const current = opened;
    if (!current || current.summary.path !== repo) return;
    if (writeLocked) {
      notice("正在执行其他操作，身份没有应用。可稍后在「设置 → 身份档案」里应用。", "warn");
      return;
    }
    try {
      const result = await api.identityProfileApply(repo, profile.id, current.generation, nextId());
      if (opened?.summary.path !== repo) return;
      identityApplied(result);
    } catch (error) {
      if (opened?.summary.path === repo) handleMutationError(error, "应用身份");
    }
  }

  /** 身份应用结果：已写与失败项分别说明，并刷新标题栏里的当前身份。 */
  function identityApplied(result: IdentityApplyResult, announce = true) {
    if (!opened) return;
    adoptGeneration(result.generation);
    repoIdentity = { repo: opened.summary.path, label: effectiveIdentity(result.config).label };
    // 设置页里应用时那里已就地列出已写与失败项，这里只刷新标题栏。
    if (!announce) return;
    const name = identityState?.profiles.find((profile) => profile.id === result.profileId)?.label ?? result.profileId;
    if (result.failed.length === 0) {
      notice(`已应用身份「${name}」：写入 ${result.written.join("、")}。`);
    } else {
      bannerTone = "warn";
      banner = `身份「${name}」只应用了一部分：${result.written.length > 0 ? `已写入 ${result.written.join("、")}；` : ""}${result.failed.map((item) => item.key).join("、")} 没有写入。`;
      bannerDetail = { banner, text: result.failed.map((item) => `${item.key}：${item.message}`).join("\n") };
      live = banner;
    }
  }

  async function dismissIdentity(repo: string) {
    identityPrompt = null;
    const state = identityState;
    if (!state || typeof api.identityProfilesSet !== "function") return;
    try {
      const next = dismissIdentityPrompt(state, repo);
      const saved = await api.identityProfilesSet(next);
      identityState = saved ?? next;
      notice("本仓库不再提示应用身份，可在「设置 → 身份档案」里恢复。");
    } catch (error) {
      showError(error);
    }
  }

  /* ---- 变更日志后台导出（R6）：离开标签视图后，进度与「取消」改由一条常驻通知承载 ---- */
  let changelogToast: { id: number; jobId: string } | null = null;
  /** 用户手动关掉过进度通知的任务：不再重新弹出（结束时的结果仍由任务自己通知）。 */
  const changelogToastDismissed = new Set<string>();
  $effect(() => {
    const repo = opened?.summary.path ?? null;
    const job = repo && workspaceView !== "tags" ? (runningChangelogJobs(repo).find((item) => !item.attached) ?? null) : null;
    const message = job
      ? `正在导出「${job.tagName}」的变更日志：${job.total !== null ? `${job.done} / ${job.total}` : `${job.done}`} 个提交${job.cancelling ? "（正在取消）" : ""}`
      : null;
    untrack(() => {
      const current = changelogToast;
      if (current && !toasts.has(current.id)) {
        changelogToastDismissed.add(current.jobId);
        changelogToast = null;
      }
      if (!job || !message || changelogToastDismissed.has(job.jobId)) {
        if (changelogToast) toasts.dismiss(changelogToast.id);
        changelogToast = null;
        return;
      }
      const actions: ToastAction[] = [
        {
          label: "取消导出",
          keepOpen: true,
          disabledReason: job.cancelling ? "正在取消" : null,
          run: () => changelogJobs.cancel(job.jobId),
        },
        { label: "查看标签", run: () => runCommand("view.tags") },
      ];
      if (changelogToast?.jobId === job.jobId) {
        toasts.update(changelogToast.id, { message, actions });
        return;
      }
      if (changelogToast) toasts.dismiss(changelogToast.id);
      changelogToast = { id: toasts.push({ tone: "info", message, timeout: null, actions }), jobId: job.jobId };
    });
  });

  /* ---- 忽略规则（R10） ---- */
  let ignoreRulesRequest = $state<{ returnFocus: HTMLElement | null } | null>(null);
  function openIgnoreRules() {
    if (!opened) return;
    if (ignoreRulesReason) {
      notice(ignoreRulesReason, "warn");
      return;
    }
    ignoreRulesRequest = { returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null };
  }

  /* ---- 外部工具（R11/R14）：各入口共用同一份配置、仓库键与设置入口 ---- */
  let externalToolContext = $derived<ExternalToolContext>({
    config: externalTools,
    repoKey: opened?.summary.path ?? null,
    onOpenSettings: () => openSettings("externalTools"),
  });

  /** 组件上报的启动请求不带仓库路径：外壳补上当前仓库后统一启动。 */
  function launchExternalTool(request: ExternalToolRequest): Promise<boolean> {
    if (!opened) return Promise.resolve(false);
    return openExternalTool({ ...request, repoPath: opened.summary.path });
  }

  /** 文件行菜单里的打开入口：默认编辑器高频直达 + 严格单层「打开方式 ▸」（绝不嵌套 3 层）。 */
  function fileOpenEntries(path: string, deleted: boolean): ContextMenuEntry[] {
    return openTargetsMenuEntries({
      context: externalToolContext,
      target: "file",
      remote: Boolean(remoteKey),
      deleted,
      externalEditorDisabledReason: externalToolDisabledReason ?? (deleted ? "文件已删除，工作区里没有它" : null),
      promoteDefaultEditor: true,
      onOpenEditor: (toolId) => void launchExternalTool({ kind: "editor", relativePath: path, toolId }),
      onOpenDefault: () => void openWithDefault(path),
      onReveal: () => void revealInFolder(path),
    });
  }

  /** 仓库级打开入口（标题栏仓库菜单）：默认编辑器/终端直达 + 单层「打开方式 ▸」+ 多工具时才出的「设为本仓库默认 ▸」。 */
  let repoExternalToolEntries = $derived.by<ContextMenuEntry[]>(() => {
    if (!opened) return [];
    const repoPath = opened.summary.path;
    return openTargetsMenuEntries({
      context: externalToolContext,
      target: "repo",
      remote: Boolean(remoteKey),
      externalEditorDisabledReason: externalToolDisabledReason,
      externalTerminalDisabledReason: externalToolDisabledReason,
      promoteDefaultEditor: true,
      promoteDefaultTerminal: true,
      onOpenEditor: (toolId) => void launchExternalTool({ kind: "editor", relativePath: null, toolId }),
      onOpenTerminal: (toolId) => void launchExternalTool({ kind: "terminal", relativePath: null, toolId }),
      onReveal: () => void revealRepoRoot(repoPath),
      revealLabel: remoteKey ? "在远端文件树中显示" : undefined,
      onSetRepoDefault: (kind, toolId) => void setRepoDefaultTool(kind, toolId),
    });
  });

  async function setRepoDefaultTool(kind: ExternalToolKind, toolId: string | null) {
    const repo = opened?.summary.path;
    if (!repo || typeof api.setExternalTools !== "function") return;
    try {
      const saved = await api.setExternalTools(withRepoDefault(externalTools, repo, kind, toolId));
      externalTools = saved;
      notice(toolId ? `已设为本仓库默认：${externalToolLabel(kind, saved, repo, "repo")}` : "本仓库改为跟随全局默认工具。");
    } catch (error) {
      showError(error);
    }
  }

  /**
   * 写操作失败的就地说明：保留归一化后的 code/generation，消息里补上失败阶段与重试范围。
   * 阶段文字只描述本次动作，不把本地已完成的结果说成回退。
   */
  function describeFailure(failure: AppFailure, stage?: string, next?: string): string {
    if (!stage) return failure.message;
    return `${stage}失败：${failure.message}${next ? ` ${next}` : ""}`;
  }

  function applyTheme(next: Theme) {
    theme = next;
    // 首帧与测量钩子都要立即拿到解析结果，因此这里同步写一次；$effect 继续承担系统变化。
    if (typeof document !== "undefined") document.documentElement.dataset.theme = resolveTheme(next, systemDark);
  }

  /** 命令执行的唯一入口：四个入口都调它，结果因此一致（R11）。 */
  function runCommand(id: string) {
    // 任务级 modal 层（任务弹窗或只读阅读窗口）占着单槽时，写入类命令不落到背景：
    // 键盘与 inert 已经挡住主要入口，这里兜住原生菜单与程序化调用（R3/R6）。
    if (taskLayerOpen && writesDirectly(id)) return;
    const command = commandById(id);
    if (command && !commandAvailable(command, commandState)) {
      notice(commandReason(command, commandState), "warn");
      return;
    }
    if (drawerSurface && ((id.startsWith("view.") && id !== "view.find" && id !== "view.refresh") ||
        id.startsWith("files.") || id === "rail.toggle")) restoreDrawers();
    switch (id) {
      case "view.changes":
        showChanges();
        return;
      case "view.files":
        showFiles();
        return;
      case "view.history":
        showHistory();
        return;
      case "history.jumpHead":
        if (!opened || opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) return;
        if (workspaceView === "history" && historyView) historyView.jumpToHead();
        else {
          showHistory();
          historyJumpHeadRequest += 1;
        }
        return;
      case "view.tags":
        showTags();
        return;
      case "view.review":
        showReview();
        return;
      case "review.feedback":
        void prepareTaskFeedback();
        return;
      case "review.return":
        void returnFromReview();
        return;
      case "file.prev":
        activeNav?.onPrev();
        return;
      case "file.next":
        activeNav?.onNext();
        return;
      case "review.prev":
        activeReviewNav?.onPrev();
        return;
      case "review.next":
        activeReviewNav?.onNext();
        return;
      case "review.toggle":
        // 与文件头、目录里的勾选同一条路径：勾上时确认快照、折叠并跳到下一个未看文件。
        if (inTask && activeSelectedPath) {
          if (taskQueue) taskQueue.toggle(activeSelectedPath);
          else void toggleReviewed(activeSelectedPath);
        }
        return;
      case "stage.file":
        if (activeSelectedPath) void stagePath(activeSelectedPath);
        return;
      case "unstage.file":
        if (activeSelectedPath) void unstagePath(activeSelectedPath);
        return;
      case "diff.hunk.prev":
        activeHunk?.jump(-1);
        return;
      case "diff.hunk.next":
        activeHunk?.jump(1);
        return;
      case "diff.layout.unified":
      case "diff.layout.split":
      case "diff.wrap":
      case "diff.pickLines":
      case "diff.edit":
      case "diff.readDocument":
        activeHunk?.tools?.[DIFF_TOOL_COMMANDS[id]]?.run();
        return;
      case "view.find":
        focusFinder();
        return;
      case "files.quickOpen":
        void openFilesSearch("path");
        return;
      case "files.search": {
        // 有单行选区（例如正在读的代码里选中一个函数名）时作为搜索词带入；从命令面板执行时不带。
        const seed = paletteOpen ? null : findSeed(selectedText());
        void openFilesSearch("content", seed ?? undefined);
        return;
      }
      case "file.reveal":
        if (selected) void revealInFiles(selected.path);
        return;
      case "file.blame":
        toggleBlameCommand();
        return;
      case "file.back":
        void navigate("back");
        return;
      case "file.forward":
        void navigate("forward");
        return;
      case "view.refresh":
        backgroundTabs.resetBackoff();
        if (experimentalOverviewActive) overviewPanel?.refreshLocal();
        else {
          if (stashVisible) stashPanel?.refreshDetail();
          void refresh();
        }
        return;
      case "stage.all":
        void stagePaths(commandState.stageTargets);
        return;
      case "unstage.all":
        void unstagePaths(commandState.unstageTargets);
        return;
      case "repo.copyPath":
        void copyPath(absolutePath(""));
        return;
      case "task.stash":
        openStash(null);
        return;
      case "task.merge":
      case "task.branch":
      case "task.remote":
      case "task.scope":
      case "task.publish":
        openTask(id.slice(5) as TaskModal);
        return;
      case "task.compare":
        openCompare();
        return;
      case "task.reflog":
        openTask("reflog");
        return;
      case "task.reset":
        openReset(opened?.snapshot.branch.headOid ?? "HEAD");
        return;
      case "task.patch":
        openPatch("apply", null);
        return;
      case "task.localReview":
        startLocalWorktree();
        return;
      case "task.gitConfig":
        openSettings("gitConfig");
        return;
      case "task.externalTools":
        openSettings("externalTools");
        return;
      case "task.identity":
        openSettings("identity");
        return;
      case "task.ignoreRules":
        openIgnoreRules();
        return;
      case "task.discardBackups":
        openDiscardBackups();
        return;
      case "task.bisect":
        openBisect();
        return;
      case "task.clean":
        openTask("clean");
        return;
      case "task.quickUndo":
        openTask("quickUndo");
        return;
      case "task.shortcuts":
        openSettings("shortcuts");
        return;
      case "external.openEditor":
        if (opened) {
          let targetPath: string | null = null;
          if (workspaceView === "changes" && selected) {
            const entry = filesByPath.get(selected.path);
            const deletedInWorktree =
              entry !== undefined &&
              (entry.unstaged === "deleted" || (entry.staged === "deleted" && entry.unstaged === "none"));
            targetPath = deletedInWorktree ? null : selected.path;
          }
          void openExternalTool({
            kind: "editor",
            repoPath: opened.summary.path,
            relativePath: targetPath,
          });
        }
        return;
      case "external.openTerminal":
        if (opened) {
          void openExternalTool({ kind: "terminal", repoPath: opened.summary.path });
        }
        return;
      case "branch.switch":
        openBranchSwitcher();
        return;
      case "branch.previous":
        void switchToPreviousBranch();
        return;
      case "branch.create":
        openTask("branch");
        if (taskModal === "branch") branchCreateIntent = true;
        return;
      case "branch.worktree":
        openTask("branch");
        if (taskModal === "branch") {
          branchCreateIntent = true;
          branchCreateWorktree = true;
        }
        return;
      case "task.abortMerge":
        abortMergeFromShell();
        return;
      case "sync.upstream":
        openTask("branch");
        return;
      case "task.workbench":
        openSettings("workbench");
        return;
      case "task.settings":
        // 常规入口落在设置首屏；只有 Git 诊断入口才指定运行环境分区。
        openSettings();
        return;
      case "commit.local":
        void commitLocal();
        return;
      case "commit.push":
        void commitAndPush();
        return;
      case "sync.fetch":
        void runSync("fetch", (path, generation, credential) => api.fetchRemote(path, generation, nextId(), ...credentialArgs(credential)));
        return;
      case "sync.pull":
        void runSync("pull", (path, generation, credential) => api.pullFastForward(path, generation, nextId(), ...credentialArgs(credential)));
        return;
      case "sync.push":
        void runSync("push", (path, generation, credential) => api.pushBranch(path, generation, nextId(), ...credentialArgs(credential)));
        return;
      case "sync.forcePush":
        openForcePush();
        return;
      case "view.focus":
        toggleReading();
        return;
      case "rail.toggle":
        // 没有仓库时没有左栏可隐藏，这里记下状态会让下次打开仓库时看不到左栏。
        if (opened && !experimentalOverviewActive) layout.setHidden(!sidebarHidden);
        return;
      case "terminal.toggle":
        // 没有仓库时命令不可用；这里也守住程序化入口，不展开一个没有工作目录的终端。
        if (opened) setTerminalDrawer(!terminalOpen);
        return;
      case "terminal.new":
        if (!opened) return;
        setTerminalDrawer(true);
        void terminalPanel?.newTerminal(null);
        return;
      case "activityLog.toggle":
        if (opened) setActivityLogDrawer(!activityLogOpen);
        return;
      case "palette.open":
        openPalette();
        return;
      case "repo.openRemote":
        void openRemotePicker();
        return;
      case "repo.add":
        void addRepo();
        return;
      case "repo.clone":
        openClone();
        return;
      case "repo.create":
        void chooseCreate();
        return;
      case "workbench.overview":
        if (experimentalOverviewActive) {
          if (reading) void cancelReading();
          workbenchTabs.closeOverview();
          void tick().then(() => {
            if (!experimentalOverviewActive && !hasInteractionLayer()) {
              const target = document.querySelector<HTMLElement>('.repo-tab-main[aria-selected="true"]')
                ?? document.querySelector<HTMLElement>(".welcome-recent button:enabled")
                ?? document.querySelector<HTMLElement>(".welcome-actions button:enabled")
                ?? document.querySelector<HTMLElement>("[data-repo-tab-add]");
              target?.focus({ preventScroll: true });
            }
          });
        } else showOverview();
        return;
      case "workbench.display":
        overviewPanel?.openDisplayMenu();
        return;
      case "workbench.tabs":
        repoTabBar?.openList();
        return;
      case "workbench.reopen":
        void reopenClosedRepoTab();
        return;
      case "workbench.closeTab":
        if (opened) void closeRepoTabs(opened.summary.path);
        return;
      case "workbench.nextTab":
        selectRelativeRepoTab(1);
        return;
      case "workbench.prevTab":
        selectRelativeRepoTab(-1);
        return;
      case "workbench.pinTab":
        if (opened) togglePinRepoTab(opened.summary.path);
        return;
      case "workbench.closeCleanTabs":
        void closeRepoTabsByMode("clean");
        return;
      case "project.manage":
        manageProjects();
        return;
      case "theme.light":
      case "theme.dark":
      case "theme.system":
        void changeTheme(id.slice(6) as Theme);
        return;
      case "dialog.shortcuts":
        openShortcuts();
        return;
      case "dialog.dependencies":
        dependencyOpen = true;
        return;
      default:
        // 切换仓库的命令 id 带仓库路径，与标题栏仓库菜单里的条目共用 openRecent。
        if (id.startsWith(REPO_SWITCH_PREFIX)) {
          const path = id.slice(REPO_SWITCH_PREFIX.length);
          if (experimentalOverviewActive) selectRepoTab(path);
          else void openRecent(path);
        }
        return;
    }
  }

  function toggleSwitcher(kind: "repo" | "branch", anchor: HTMLElement) {
    if (switcher?.kind === kind) closeSwitcher();
    else switcher = { kind, anchor };
  }

  /**
   * 命令面板里的「切换分支」：和点标题栏的分支按钮是同一个弹层，锚点也是那枚按钮。
   * 面板关闭时会把焦点还给打开前的控件，所以等这一轮更新落定再打开弹层，搜索框才留得住焦点。
   * 没有可用的分支按钮（例如还读不到当前分支）时退到「分支与标签」。
   */
  function openBranchSwitcher() {
    if (!opened) return;
    void tick().then(() => {
      const anchor = document.querySelector<HTMLButtonElement>("[data-branch-switch]:not(:disabled)");
      if (!anchor) {
        openTask("branch");
        return;
      }
      if (switcher?.kind !== "branch") switcher = { kind: "branch", anchor };
    });
  }

  function closeSwitcher(refocus = true) {
    const anchor = switcher?.anchor;
    switcher = null;
    if (refocus) anchor?.focus({ preventScroll: true });
  }

  /** 弹层里的入口：先把焦点还给触发按钮，随后打开的 modal 关闭时才回得来。 */
  function runFromSwitcher(id: string) {
    closeSwitcher();
    runCommand(id);
  }

  /** 分支弹层的「新建分支」：和其它入口走同一个命令，只多带一个打开意图。 */
  function runBranchCreate(base?: string, name?: string, inWorktree = false) {
    runFromSwitcher("task.branch");
    if (taskModal === "branch") {
      branchCreateIntent = true;
      branchCreateBase = base ?? "";
      branchCreateName = name ?? "";
      branchCreateWorktree = inWorktree;
    }
  }

  /**
   * 标签视图、历史标签胶囊的「基于标签新建分支 / 新建工作区」（R1）：起点是标签解引用后的提交 oid，
   * 分支弹窗里显示为「标签 vX」。
   */
  function createBranchFromTag(request: TagBranchRequest) {
    openTask("branch");
    if (taskModal !== "branch") return;
    branchCreateIntent = true;
    branchCreateBase = request.oid;
    branchCreateBaseLabel = request.label;
    branchCreateName = "";
    branchCreateWorktree = request.worktree;
  }

  /** 历史里的标签胶囊「在标签视图中查看」：打开标签视图并选中、滚动到该标签。 */
  let revealTagName = $state<string | null>(null);
  function revealTagInView(name: string) {
    if (!tagsViewEnabled) {
      notice("标签视图已在设置里关闭，可在「设置 → 仓库」中开启。", "warn");
      return;
    }
    revealTagName = name;
    runCommand("view.tags");
  }

  function runBranchDelete(branch: { name: string; remote: boolean }) {
    runFromSwitcher("task.branch");
    if (taskModal === "branch") branchDeleteIntent = { name: branch.name, remote: branch.remote };
  }

  /**
   * 分支弹层的「创建 MR / PR」：只在设置开启时才有入口，这里仍按单槽打开。
   * 创建不写 Git，因此不占用外壳的写锁。
   */
  function openChangeRequest() {
    openTask("changeRequest");
  }

  /** 把某个分支合并到当前分支：打开分支合并并预选来源。分支弹层和分支管理共用。 */
  function mergeBranchIntoCurrent(name: string) {
    mergeSource = name;
    mergeTarget = null;
    mergeMode = null;
    openTask("merge");
  }

  /** 把当前分支合并到某个本地分支：打开分支合并并预选目标。 */
  function mergeCurrentInto(name: string) {
    mergeSource = opened?.snapshot.branch.name ?? null;
    mergeTarget = name;
    mergeMode = null;
    openTask("merge");
  }

  /** 把当前分支变基到所点分支：所点分支是基底，当前分支会被改写。 */
  function rebaseCurrentOnto(name: string) {
    mergeSource = name;
    mergeTarget = opened?.snapshot.branch.name ?? null;
    mergeMode = "rebase";
    openTask("merge");
  }

  /** 打开分支/标签只读对比弹窗；从分支或标签入口传入目标引用，缺省由弹窗内选择。 */
  function openCompare(target: CompareRef | null = null, base: CompareRef | null = null) {
    if (!opened) return;
    compareBase = base;
    compareHead = target;
    openTask("compare");
  }

  /** R1 打开受保护任意提交重置弹窗。 */
  function openReset(target: string) {
    if (!opened || !target.trim()) return;
    resetTarget = target.trim();
    openTask("reset");
  }

  function resetDone(result: ResetResult) {
    closeTask();
    mergeSnapshot(result.snapshot);
    void refreshBranchTracking();
    phaseNote = result.note;
    live = result.note;
  }

  /** R5 打开选中行历史弹窗（git log -L）。 */
  function openLineHistory(filePath: string, startLine: number, endLine: number, rev: string | null = null) {
    if (!opened || !filePath) return;
    lineHistoryTarget = { filePath, startLine, endLine, rev };
    openTask("lineHistory");
  }

  /** R7 / R4 打开补丁导出/应用弹窗（兼容工作区、提交与储藏导出源）。 */
  function openPatch(tab: "export" | "apply", source: PatchModalExportSource | null = null) {
    if (!opened) return;
    patchTab = tab;
    patchExportSource = source;
    openTask("patch");
  }

  /** R3/R6 打开临时保存弹窗；传入 paths 时限定为局部暂存范围，传入 initialOid 时自动展开并定位到该储藏记录。 */
  function openStash(paths: string[] | null = null, initialOid: string | null = null) {
    if (!opened) return;
    stashPaths = paths && paths.length > 0 ? [...paths] : null;
    stashInitialOid = initialOid;
    openTask("stash");
  }

  /** R1 脏工作区暂存并切换完成后的外壳联动：刷新分支同步统计、储藏计数并同步合并/冲突横幅状态。 */
  function handleStashSwitchResult(_result: SwitchWithStashResult) {
    void refreshBranchTracking();
    void refreshStashCount();
    void probeMerge();
  }

  /** R2 读取历史单文件恢复预览（先拦截未保存编辑器草稿）。 */
  async function loadRestoreCommitFilePreview(retried = false) {
    const prompt = restoreFilePrompt;
    const current = opened;
    if (!prompt || !current || current.summary.path !== prompt.repoPath) return;
    const conflicts = draftConflicts([prompt.path], entryDrafts);
    if (conflicts.length > 0) {
      restoreFilePrompt = { ...prompt, loading: false, draftBlocked: conflicts, preview: null, error: null };
      return;
    }
    const serial = ++restorePreviewSerial;
    restoreFilePrompt = { ...prompt, loading: true, error: null, draftBlocked: [] };
    try {
      const preview = await api.restoreCommitFilePreview(
        current.summary.path,
        prompt.commitOid,
        prompt.parentOid,
        prompt.mode,
        prompt.path,
        current.generation,
        nextId(),
      );
      if (serial !== restorePreviewSerial || !restoreFilePrompt || opened?.summary.path !== current.summary.path) return;
      adoptGeneration(preview.generation);
      restoreFilePrompt = { ...restoreFilePrompt, loading: false, preview, error: null };
    } catch (error) {
      if (serial !== restorePreviewSerial || !restoreFilePrompt || opened?.summary.path !== current.summary.path) return;
      const failure = normalizeError(error);
      if (failure.generation !== undefined) adoptGeneration(failure.generation);
      if ((failure.code === "stale" || failure.code === "stale_state") && !retried) {
        await loadRestoreCommitFilePreview(true);
        return;
      }
      restoreFilePrompt = { ...restoreFilePrompt, loading: false, preview: null, error: failure.message };
    }
  }

  /** R2 从历史视图打开单文件恢复预览确认弹窗。 */
  function openRestoreCommitFile(request: {
    commit: HistoryCommit;
    parentOid: string | null;
    file: CommitFileChange;
    mode: RestoreCommitFileMode;
  }) {
    const current = opened;
    if (!current) return;
    const conflicts = draftConflicts([request.file.path], entryDrafts);
    restoreFilePrompt = {
      repoPath: current.summary.path,
      commitOid: request.commit.oid,
      commitSummary: request.commit.summary,
      parentOid: request.parentOid,
      mode: request.mode,
      path: request.file.path,
      loading: conflicts.length === 0,
      working: false,
      preview: null,
      draftBlocked: conflicts,
      error: null,
      notice: null,
    };
    if (conflicts.length === 0) {
      void loadRestoreCommitFilePreview();
    }
  }

  /** R2 确认执行历史单文件恢复（仅写工作区，不写索引与 HEAD）。 */
  async function confirmRestoreCommitFile() {
    const prompt = restoreFilePrompt;
    const current = opened;
    if (!prompt || !current || prompt.working || prompt.loading || !prompt.preview || writeLocked) return;
    const conflicts = draftConflicts([prompt.path], entryDrafts);
    if (conflicts.length > 0) {
      restoreFilePrompt = { ...prompt, draftBlocked: conflicts };
      return;
    }
    if (current.generation > prompt.preview.generation) {
      restoreFilePrompt = {
        ...prompt,
        notice: "仓库在预览后已发生变化，本次未恢复文件。已重新读取最新状态，请核对后再确认。",
      };
      await loadRestoreCommitFilePreview();
      return;
    }
    restoreFilePrompt = { ...prompt, working: true, error: null, notice: null };
    pending = "restore-file";
    live = `正在恢复 ${prompt.path}`;
    let shouldReload = false;
    try {
      const result = await api.restoreCommitFile(
        current.summary.path,
        prompt.commitOid,
        prompt.parentOid,
        prompt.mode,
        prompt.path,
        prompt.preview.generation,
        nextId(),
      );
      if (opened?.summary.path !== current.summary.path) return;
      restoreFilePrompt = null;
      mergeSnapshot(result.snapshot);
      notice(result.note || `已将 ${prompt.path} 恢复到工作区（暂存区与 HEAD 不变）。`);
    } catch (error) {
      if (opened?.summary.path !== current.summary.path) return;
      const failure = normalizeError(error);
      if (failure.generation !== undefined) adoptGeneration(failure.generation);
      if (failure.code === "stale" || failure.code === "stale_state") {
        shouldReload = true;
        if (restoreFilePrompt) {
          restoreFilePrompt = {
            ...restoreFilePrompt,
            working: false,
            preview: null,
            notice: "仓库在预览后已发生变化，本次未恢复文件。已重新读取最新状态，请核对后再确认。",
          };
        }
      } else if (restoreFilePrompt) {
        restoreFilePrompt = { ...restoreFilePrompt, working: false, error: failure.message };
      }
    } finally {
      pending = null;
      if (restoreFilePrompt?.working) {
        restoreFilePrompt = { ...restoreFilePrompt, working: false };
      }
    }
    if (shouldReload) {
      await loadRestoreCommitFilePreview();
    }
  }

  /** R2 打开历史提交与当前工作区只读对比弹窗。 */
  function openCommitWorktreeDiff(request: { commit: HistoryCommit; file: CommitFileChange }) {
    if (!opened) return;
    commitWorktreeDiffTarget = {
      commitOid: request.commit.oid,
      commitSummary: request.commit.summary,
      relativePath: request.file.path,
    };
    openTask("commitWorktreeDiff");
  }

  /** R3 探测当前仓库的 Git Bisect 状态（含外部终端启动的 bisect 自动接管）。 */
  async function probeBisect(repoPath: string, generation: number, retried = false) {
    if (typeof api.bisectState !== "function") return;
    const serial = ++bisectProbeSerial;
    try {
      const state = await api.bisectState(repoPath, generation, nextId());
      if (serial !== bisectProbeSerial || opened?.summary.path !== repoPath) return;
      if (state.generation < opened.generation || (bisectState && state.generation < bisectState.generation)) return;
      adoptGeneration(state.generation);
      if (state.active) {
        // 同代次下保留刚刚从 bisectMark stdout 解析出的 culprit 信息，避免被滞后探测冲掉。
        const prevBisect = bisectState;
        bisectState =
          prevBisect && state.generation === prevBisect.generation && prevBisect.culpritOid && !state.culpritOid
            ? { ...state, culpritOid: prevBisect.culpritOid, culpritSummary: prevBisect.culpritSummary }
            : state;
      } else {
        bisectState = null;
        bisectDirtyResetConfirm = false;
        bisectError = null;
      }
    } catch (error) {
      if (serial !== bisectProbeSerial || opened?.summary.path !== repoPath) return;
      const failure = normalizeError(error);
      if (failure.generation !== undefined) adoptGeneration(failure.generation);
      if ((failure.code === "stale" || failure.code === "stale_state") && !retried && failure.generation !== undefined) {
        await probeBisect(repoPath, failure.generation, true);
        return;
      }
      if (failure.code === "remote_unsupported") {
        if (mergeOperation === "bisect") {
          // 旧版 SSH 远端缺少 bisectState 时仍保留只读识别并提示升级。
          bisectState = {
            active: true,
            generation,
            originalRef: null,
            currentOid: opened?.snapshot.branch.headOid ?? null,
            currentSummary: null,
            badOid: null,
            goodOids: [],
            skipOids: [],
            remainingSteps: null,
            remainingCommits: null,
            culpritOid: null,
            culpritSummary: null,
            statusNote: "检测到外部二分排查进行中；当前 SSH 远端组件版本过旧，仅支持只读识别，请升级远端组件。",
          };
        } else {
          bisectState = null;
          bisectDirtyResetConfirm = false;
          bisectError = null;
        }
      }
    }
  }

  /** R3 打开二分排查启动向导；若已在进行中则展开侧栏并切到历史视图查看进度。 */
  function openBisect(commit?: HistoryCommit | null) {
    if (!opened) return;
    if (bisectState?.active) {
      layout.setHidden(false);
      const target = bisectState.culpritOid ?? bisectState.currentOid;
      if (target) revealCommit(target);
      else showHistory();
      return;
    }
    const headOid = opened.snapshot.branch.headOid ?? "HEAD";
    if (commit) {
      if (commit.oid === headOid) {
        bisectInitialBad = commit.oid;
        bisectInitialGood = null;
      } else {
        bisectInitialBad = headOid;
        bisectInitialGood = commit.oid;
      }
    } else {
      bisectInitialBad = headOid;
      bisectInitialGood = null;
    }
    openTask("bisect");
  }

  function bisectStarted(result: BisectActionResult) {
    closeTask();
    bisectProbeSerial += 1;
    bisectState = result.bisectState.active ? result.bisectState : null;
    bisectDirtyResetConfirm = false;
    bisectError = null;
    applySnapshot(result.snapshot);
    mergeOperation = bisectState?.active ? "bisect" : "none";
    notice(result.note || "已开始二分排查。");
    showHistory();
  }

  async function runBisectMark(verdict: BisectVerdict) {
    const current = opened;
    if (!current || writeLocked || bisectBusyAction !== null || !canWriteBisect) return;
    pending = "bisect";
    bisectBusyAction = verdict;
    bisectError = null;
    bisectDirtyResetConfirm = false;
    live = verdict === "good" ? "正在标记当前提交为好" : verdict === "bad" ? "正在标记当前提交为坏" : "正在跳过当前提交";
    try {
      const result = await api.bisectMark(current.summary.path, verdict, null, current.generation, nextId());
      if (opened?.summary.path !== current.summary.path) return;
      bisectProbeSerial += 1;
      bisectState = result.bisectState.active ? result.bisectState : null;
      mergeOperation = bisectState?.active ? "bisect" : "none";
      applySnapshot(result.snapshot);
      notice(result.note || "已更新二分排查进度。");
    } catch (error) {
      if (opened?.summary.path === current.summary.path) {
        bisectError = handleMutationError(error).message;
      }
    } finally {
      pending = null;
      bisectBusyAction = null;
    }
  }

  async function runBisectReset(confirmDirty = false) {
    const current = opened;
    if (!current || writeLocked || bisectBusyAction !== null || !canWriteBisect) return;
    pending = "bisect";
    bisectBusyAction = "reset";
    bisectError = null;
    live = "正在结束二分排查并回到原分支";
    try {
      const result = await api.bisectReset(current.summary.path, confirmDirty, current.generation, nextId());
      if (opened?.summary.path !== current.summary.path) return;
      bisectProbeSerial += 1;
      bisectState = result.bisectState.active ? result.bisectState : null;
      bisectDirtyResetConfirm = false;
      mergeOperation = bisectState?.active ? "bisect" : "none";
      applySnapshot(result.snapshot);
      void probeMerge();
      void refreshBranchTracking();
      notice(result.note || "已结束二分排查并回到原分支。");
    } catch (error) {
      if (opened?.summary.path === current.summary.path) {
        const failure = normalizeError(error);
        if (failure.generation !== undefined) adoptGeneration(failure.generation);
        if (failure.code === "bisect_dirty" && !confirmDirty) {
          bisectDirtyResetConfirm = true;
          bisectError = null;
        } else {
          bisectError = handleMutationError(failure).message;
        }
      }
    } finally {
      pending = null;
      bisectBusyAction = null;
    }
  }

  /** R4 清理未跟踪文件完成。 */
  function cleanDone(result: CleanResult) {
    closeTask();
    mergeSnapshot(result.snapshot);
    notice(result.note || `已清理 ${result.removedPaths.length} 项未跟踪文件。`);
  }

  /** R5 从历史右键打开单提交快捷 Reword / Drop 弹窗。 */
  function openQuickCommitRewrite(commit: HistoryCommit, mode: QuickRewriteMode) {
    if (!opened) return;
    quickRewriteTarget = {
      commit: {
        oid: commit.oid,
        summary: commit.summary,
        parents: [...commit.parents],
        authorName: commit.authorName,
        authoredAt: commit.authoredAt,
      },
      mode,
    };
    openTask("quickCommitRewrite");
  }

  /** R5 单提交快捷 Reword / Drop 完成（变基冲突自动转入既有 MergeModal）。 */
  function quickCommitRewriteDone(outcome: QuickRewriteOutcome) {
    if (outcome.kind === "rebase") {
      interactiveRebaseDone(outcome.result);
      return;
    }
    if (outcome.kind === "dropHead") {
      reflogDone(outcome.result);
      return;
    }
    closeTask();
    mergeSnapshot(outcome.result.snapshot);
    void refreshBranchTracking();
    notice(outcome.result.note || "已更新提交说明，未推送。");
  }

  /**
   * R6 从提交历史右键「在此提交新建标签…」：开启标签视图时进入该视图并在右侧展开新建表单；
   * 未开启时仍进入分支与标签弹窗的标签页。两种入口都锁定目标提交。
   */
  function openCreateTagFromCommit(commit: HistoryCommit) {
    if (!opened) return;
    if (tagsViewEnabled) {
      tagCreateTarget = { oid: commit.oid, summary: commit.summary };
      showTags();
      return;
    }
    branchTagTarget = { oid: commit.oid, summary: commit.summary };
    openTask("branch");
  }

  /** R2 压缩合并（Squash）完成后切回改动视图，并在提交草稿为空时预填默认摘要供用户审核提交。 */
  function handleSquashDone(summary: string | null) {
    closeTask();
    showChanges();
    if (!draft.trim() && summary?.trim()) {
      onDraftInput(summary.trim());
    }
    void refresh();
    notice("压缩合并改动已放入暂存区，请审核后显式提交。");
  }

  const EXTERNAL_TOOL_SETTINGS_ERROR_CODES = new Set([
    "external_tool_unconfigured",
    "external_tool_invalid_executable",
    "external_tool_spawn_failed",
    "external_tool_invalid_placeholder",
  ]);

  /** R9 安全启动本机外部工具（严格限定本地仓库，SSH 远端 fail-closed）。 */
  async function openExternalTool(request: ExternalToolLaunchRequest): Promise<boolean> {
    if (isRemoteRepositoryKey(request.repoPath)) {
      notice(EXTERNAL_TOOL_REMOTE_REASON, "warn");
      return false;
    }
    if (typeof api.openExternalTool !== "function") {
      notice("当前环境不支持启动本机外部工具。", "warn");
      return false;
    }
    // 未指定工具时不带 toolId：后端按「仓库默认 → 全局默认 → 唯一工具」解析。
    const { toolId, ...rest } = request;
    const payload: ExternalToolLaunchRequest = toolId ? { ...rest, toolId } : rest;
    try {
      const result = await api.openExternalTool(payload);
      if (result?.note) notice(result.note);
      return true;
    } catch (error) {
      const failure = normalizeError(error);
      showError(failure);
      if (EXTERNAL_TOOL_SETTINGS_ERROR_CODES.has(failure.code)) {
        externalToolBanner = banner;
        live = `${failure.message} 可前往「设置 → 外部工具」检查配置。`;
      }
      return false;
    }
  }

  /** R4 自动/手动读取 commit.template：打开仓库时只读探测配置态（不覆盖非空草稿），手动重载会更新草稿并反馈。 */
  async function loadCommitTemplate(repoPath: string, generation: number, explicit: boolean): Promise<void> {
    if (typeof api.commitTemplate !== "function") {
      commitTemplateConfigured = false;
      return;
    }
    const serial = ++commitTemplateSerial;
    try {
      const result = await api.commitTemplate(repoPath, generation, nextId());
      if (serial !== commitTemplateSerial || opened?.summary.path !== repoPath) return;
      commitTemplateConfigured = Boolean(result.configured);
      commitTemplateWarning = result.warning ?? null;
      if (!result.configured || !result.content) {
        if (explicit) {
          notice(result.warning ?? "当前仓库未配置 commit.template。", "warn");
        }
        return;
      }
      if (explicit) {
        onDraftInput(result.content);
        notice("已重新载入提交模板。");
      } else if (!draft.trim()) {
        draft = result.content;
      }
    } catch (error) {
      if (serial !== commitTemplateSerial || opened?.summary.path !== repoPath) return;
      const failure = normalizeError(error);
      if (explicit) showError(failure);
      else {
        commitTemplateConfigured = false;
        if (failure.code !== "remote_unsupported") commitTemplateWarning = failure.message;
      }
    }
  }

  /** R11 在当前仓库启动本地独立工作区审阅（与 Cliora 来源完全隔离）。 */
  function startLocalWorktree() {
    if (!opened) return;
    startLocalWorktreeReview(opened.summary.path, "工作区改动");
    reviewSourceMode = "standalone";
    useView("review");
  }

  /** R11 从独立对比或提交历史多选启动本地独立范围审阅。 */
  function startLocalCompare(base: CompareRef, head: CompareRef) {
    if (!opened || !base.oid || !head.oid) return;
    closeTask();
    startLocalCompareReview({
      repoPath: opened.summary.path,
      baseOid: base.oid,
      headOid: head.oid,
      baseLabel: base.name,
      headLabel: head.name,
      label: `${base.name}..${head.name}`,
    });
    reviewSourceMode = "standalone";
    useView("review");
  }

  function buildLocalReviewMarkdownInput() {
    const session = activeLocalSession;
    const current = opened;
    if (!session || !current) return null;
    const target: ReviewTarget = { worktree: session.repoPath, scope: localReviewScope(session.reviewId) };
    const tokens = reviewTokens(target);
    return {
      session,
      repoName: current.summary.name,
      branchLabel: branchText,
      files: localReviewFiles.map((file) => ({
        path: file.path,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        reviewed: typeof tokens[file.path] === "string",
      })),
      comments: taskComments,
      staleComments: staleCommentBatches(session.reviewId),
    };
  }

  function copyLocalReviewMarkdown() {
    const input = buildLocalReviewMarkdownInput();
    if (!input) return;
    const md = formatLocalReviewMarkdown(input);
    void copyText(md, "本地审阅 Markdown 意见");
  }

  async function exportLocalReviewMarkdown() {
    const input = buildLocalReviewMarkdownInput();
    if (!input || localReviewExportBusy) return;
    localReviewExportBusy = true;
    try {
      const outcome = await exportLocalReviewMarkdownFile(input);
      if (outcome.saved) {
        notice(`已导出审阅意见至 ${outcome.path ?? "Markdown 文件"}。`);
      }
    } catch (error) {
      showError(error);
    } finally {
      localReviewExportBusy = false;
    }
  }

  function closeActiveLocalReview() {
    const session = repoLocalSession;
    if (!session) return;
    reviewActions.closeLocalSession(session.reviewId);
    localReviewFiles = [];
    if (activeLocalSession?.reviewId === session.reviewId) {
      adoptTaskScope(null);
      taskNav = null;
      taskHunk = null;
    }
    const hasCliora = clioraReview.sources.length > 0 || remoteReviewId !== null;
    reviewSourceMode = "cliora";
    if (!hasCliora && workspaceView === "review") {
      showChanges();
    }
  }

  /** 主界面的「中止合并」：打开分支合并，由面板读到当前会话后弹出同一份中止确认。 */
  function abortMergeFromShell() {
    if (!opened) return;
    openTask("merge");
    if (taskModal === "merge") mergeAbortIntent = true;
  }

  /** 任务入口共用单槽：任一时刻只有一个任务 modal。 */
  function openTask(task: TaskModal) {
    if (task !== "settings" && !opened) return;
    mergeAbortIntent = false;
    divergedPull = null;
    if (task !== "merge") {
      mergeSource = null;
      mergeTarget = null;
      mergeMode = null;
    }
    if (task !== "compare") {
      compareBase = null;
      compareHead = null;
    }
    if (task !== "interactiveRebase") rebaseBase = null;
    if (task !== "reset") resetTarget = null;
    if (task !== "lineHistory") lineHistoryTarget = null;
    if (task !== "patch") {
      patchTab = "apply";
      patchExportSource = null;
    }
    if (task !== "stash") {
      stashPaths = null;
      stashInitialOid = null;
    }
    if (task !== "branch") branchTagTarget = null;
    if (task !== "bisect") {
      bisectInitialBad = null;
      bisectInitialGood = null;
    }
    if (task !== "quickCommitRewrite") quickRewriteTarget = null;
    if (task !== "commitWorktreeDiff") commitWorktreeDiffTarget = null;
    restoreFilePrompt = null;
    // 单槽：从差异/历史进任务弹窗时先收起阅读窗口，两层任务弹窗不并存。
    // 阅读窗口的触发控件就是这次弹窗的来处：它自己的 Modal 会随单槽一起卸载，
    // 所以先把焦点归还目标定下来，关掉任务弹窗后回到「阅读文档」，而不是落到 body。
    const fromDocument = documentRequest?.trigger ?? blameRequest?.trigger ?? null;
    documentRequest = null;
    blameRequest = null;
    closeSwitcher();
    cloneOpen = false;
    // 面板在批内卸载：先在它关闭前定下关闭弹窗时该回到哪，再交给 Modal。
    taskReturnFocus = paletteOpen ? paletteReturnFocus() : fromDocument;
    paletteOpen = false;
    branchCreateIntent = false;
    branchCreateBase = "";
    branchCreateBaseLabel = "";
    branchCreateName = "";
    branchCreateWorktree = false;
    branchDeleteIntent = null;
    branchInitialTab = null;
    branchRenameIntent = null;
    branchTagNameIntent = null;
    branchTagActionIntent = null;
    taskReturn = null;
    taskModal = task;
    if (task === "merge") void probeMerge();
    if (task === "publish") void loadRemoteName();
  }

  /**
   * 从差异或历史的「阅读文档」入口打开只读阅读窗口。
   * 来源是消费者给的真实前后版本（工作区 / 暂存区 / 父提交 / 提交），阅读窗口自己决定先看哪一侧。
   */
  function openDocument(sources: PreviewSources, side: "old" | "new", trigger: HTMLElement | null) {
    if (!opened) return;
    if (!sources.old && !sources.new) return;
    // 同一个单槽：阅读窗口打开时不再留着任务弹窗，避免两层任务 modal 叠在一起。
    taskModal = null;
    taskReturn = null;
    closeSwitcher();
    paletteOpen = false;
    blameRequest = null;
    documentRequest = { sources, side, trigger };
  }

  function closeDocument() {
    documentRequest = null;
  }

  /**
   * 逐行追溯面板：从差异、审查、历史与改动列表打开，直接盖在当前视图的内容区上（左侧列表保留），
   * 不开弹窗，也不切走当前视图。revision 为 null 追溯工作区当前内容；给提交号时追溯那个版本
   * （历史、删除行看父提交或 HEAD）。Esc 或右上角关闭，焦点回到打开它的地方。
   */
  function openBlameView(path: string, revision: string | null, line: number | null, label: string | null = null) {
    if (!opened) return;
    rememberLocation();
    taskModal = null;
    taskReturn = null;
    closeSwitcher();
    paletteOpen = false;
    documentRequest = null;
    const trigger = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    blameRequest = { path, revision, line, label, trigger: blameRequest?.trigger ?? trigger, view: workspaceView };
    measureBlameLeft();
  }

  function toggleBlameCommand() {
    if (blameRequest) {
      closeBlame();
      return;
    }
    if (blameCommandState?.reason) {
      notice(blameCommandState.reason, "warn");
      return;
    }
    if (workspaceView === "files") {
      if (!filesView?.toggleBlame()) notice("先在文件树里打开一个文本文件", "warn");
      return;
    }
    if (workspaceView === "review" && taskSelectedPath) openBlameView(taskSelectedPath, null, null);
    else if (workspaceView === "changes" && selected) openBlameView(selected.path, null, null);
  }

  function closeBlame(refocus = true) {
    const back = blameRequest?.trigger ?? null;
    if (refocus && blameRequest && !navigating) {
      const point = currentPoint();
      const origin = trail.back.at(-1);
      if (point && origin?.view === point.view && !origin.blame) {
        trail = travel(trail, "back", point, () => true).trail;
      }
    }
    blameRequest = null;
    if (refocus && back?.isConnected) back.focus({ preventScroll: true });
  }

  /* 追溯面板盖住的是「当前视图里列表右边的那一块」：左缘对齐当前视图第一根分栏线。
     侧栏收起、窄窗口没有分栏线时盖满整个视图。 */
  let blameViews = $state<HTMLDivElement | null>(null);
  let blameLeft = $state(0);
  function measureBlameLeft() {
    const host = blameViews;
    if (!host) return;
    const view = host.querySelector<HTMLElement>('.workbench-view[data-active="true"]');
    const bar = view
      ? [...view.querySelectorAll<HTMLElement>(".resizer")].find((node) => {
          const rect = node.getBoundingClientRect();
          return rect.height > 0 && getComputedStyle(node).visibility !== "hidden";
        })
      : undefined;
    const base = host.getBoundingClientRect().left;
    const edge = bar ? Math.round(bar.getBoundingClientRect().right - base) : 0;
    // 列表太宽、留给追溯的地方太窄时盖满：读代码比看列表重要。
    blameLeft = edge > 0 && host.clientWidth - edge >= 560 ? edge : 0;
  }
  $effect(() => {
    const host = blameViews;
    if (!host || !blameRequest) return;
    untrack(measureBlameLeft);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measureBlameLeft());
    observer?.observe(host);
    for (const bar of host.querySelectorAll(".resizer")) observer?.observe(bar.parentElement ?? bar);
    return () => observer?.disconnect();
  });
  // 换了视图就收起：追溯属于打开它的那个视图里的那个文件。
  $effect(() => {
    const view = workspaceView;
    untrack(() => {
      if (blameRequest && blameRequest.view !== view) closeBlame(false);
    });
  });
  /** 在左侧列表里点了另一项（文件、提交、目录）：用户要看别的东西了，追溯面板让开。 */
  function onViewsClick(event: MouseEvent) {
    if (!blameRequest) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest(".blame-layer, .blame-card, .context-menu, [data-view]")) return;
    if (!target.closest('.workbench-view[data-active="true"]')) return;
    if (target.closest('button, a, [role="option"], [role="treeitem"], [role="row"], [role="tab"], .list-row, input[type="checkbox"]')) closeBlame(false);
  }

  // 换仓库时追溯窗口属于上一个仓库：直接收起。
  let blameRepo: string | null = null;
  $effect(() => {
    const repo = opened?.summary.path ?? null;
    untrack(() => {
      if (repo !== blameRepo) {
        blameRepo = repo;
        blameRequest = null;
      }
    });
  });

  /** 差异里的追溯目标：删除行追溯 HEAD（旧侧），其余追溯工作区。 */
  function blameWorktreeLine(path: string, target: { side: "old" | "new"; no: number } | null | undefined) {
    if (target?.side === "old") {
      const head = opened?.snapshot.branch.headOid ?? null;
      if (!head) {
        notice("当前分支还没有提交，删除的行没有可追溯的版本。", "warn");
        return;
      }
      openBlameView(path, head, target.no, `HEAD ${head.slice(0, 7)}`);
      return;
    }
    openBlameView(path, null, target?.no ?? null, null);
  }

  /** 设置 modal：默认落在外观首屏，Git 诊断/更新/Git 配置/外部工具/快捷键入口另行指定分区。 */
  function openSettings(section: SettingsEntry | null = null) {
    settingsSection = section;
    openTask("settings");
    if (opened) void loadCurrentRemoteUrls();
  }

  /** R10/R13 的诊断入口：可关闭，动作直接进入设置里的运行环境分区。 */
  function openGitDiagnostics() {
    openSettings("runtime");
  }

  function extractRemoteUrls(remotes: readonly { fetchUrl?: string; pushUrl?: string | null }[]): string[] {
    const urls = new Set<string>();
    for (const remote of remotes) {
      if (remote.fetchUrl) urls.add(remote.fetchUrl);
      if (remote.pushUrl) urls.add(remote.pushUrl);
    }
    return [...urls];
  }

  /** R5：按需读取当前仓库远程 URL（不阻塞外壳启动），用于设置页推导推荐自动链接预设。 */
  async function loadCurrentRemoteUrls() {
    const current = opened;
    if (!current || currentRemoteUrlsFor === current.summary.path || typeof api.remoteState !== "function") return;
    const repo = current.summary.path;
    const serial = ++currentRemoteUrlsSerial;
    try {
      const result = await api.remoteState(repo, current.generation, nextId());
      if (serial !== currentRemoteUrlsSerial || opened?.summary.path !== repo) return;
      currentRemoteUrls = extractRemoteUrls(result.remotes ?? []);
      currentRemoteUrlsFor = repo;
    } catch {
      // 远程 URL 仅用于推导推荐预设，读取失败不影响自定义规则配置。
    }
  }

  /** 发布目标取仓库实际配置的第一个远程，而不是写死 origin。 */
  async function loadRemoteName() {
    const current = opened;
    if (!current) return;
    try {
      const result = await api.remoteState(current.summary.path, current.generation, nextId());
      if (opened?.summary.path !== current.summary.path) return;
      remoteName = result.remotes[0]?.name ?? null;
      currentRemoteUrls = extractRemoteUrls(result.remotes ?? []);
      currentRemoteUrlsFor = current.summary.path;
    } catch {
      if (opened?.summary.path === current.summary.path) remoteName = null;
    }
  }

  /** back：用户自己关闭（关闭按钮、右上角、Esc）时回到来源 modal；跳去别的视图时不回。 */
  type BranchDialogView = {
    repo: string;
    tab: "local" | "remote" | "tags";
    query: string;
    groupOverrides: Record<string, boolean>;
    scrollTop: number;
  };
  let branchDialog = $state<{ captureView?: () => Omit<BranchDialogView, "repo"> } | null>(null);
  let branchDialogSaved = $state<BranchDialogView | null>(null);

  function closeTask(back = false) {
    const closed = taskModal;
    const origin = back === true ? taskReturn : null;
    taskReturn = null;
    taskModal = null;
    settingsSection = null;
    if (closed === "branch") {
      branchDialogSaved = null;
      branchTagTarget = null;
      branchInitialTab = null;
      branchRenameIntent = null;
      branchTagNameIntent = null;
      branchTagActionIntent = null;
    }
    if (closed === "reset") resetTarget = null;
    if (closed === "lineHistory") lineHistoryTarget = null;
    if (closed === "patch") {
      patchTab = "apply";
      patchExportSource = null;
    }
    if (closed === "stash") {
      stashPaths = null;
      stashInitialOid = null;
    }
    if (closed === "bisect") {
      bisectInitialBad = null;
      bisectInitialGood = null;
    }
    if (closed === "quickCommitRewrite") quickRewriteTarget = null;
    if (closed === "commitWorktreeDiff") commitWorktreeDiffTarget = null;
    if (closed === "merge") {
      conflictFocus = null;
      mergeAbortIntent = false;
      mergeSource = null;
      mergeTarget = null;
      mergeMode = null;
      divergedPull = null;
      if (origin !== "branch") branchDialogSaved = null;
      void probeMerge();
    }
    if (closed === "compare") {
      compareBase = null;
      compareHead = null;
      if (origin !== "branch") branchDialogSaved = null;
    }
    if (origin && origin !== closed) openTask(origin);
  }

  /** 从「分支与标签」进入合并或对比：关闭后回到分支与标签，并恢复进入前的分区、搜索词与滚动位置。 */
  function mergeFromBranches(start: () => void) {
    const captured = branchDialog?.captureView?.();
    const repoPath = opened?.summary.path ?? null;
    closeTask();
    if (captured && repoPath) {
      branchDialogSaved = { repo: repoPath, ...captured };
    }
    start();
    taskReturn = "branch";
  }

  function openClone() {
    if (writeLocked) return;
    // 从命令面板执行时，面板与弹窗在同一批更新里换位：先定下关闭后该回到的控件，再关面板。
    repoReturnFocus = paletteOpen ? paletteReturnFocus() : null;
    taskModal = null;
    paletteOpen = false;
    cloneOpen = true;
  }

  function openPalette() {
    // 任何 modal（含放弃/撤销确认层）打开时都不能从快捷键再叠一层；阅读窗口也算一层。
    if (taskLayerOpen || cloneOpen || openModalCount() > 0) return;
    closeSwitcher();
    paletteFocusOrigin = focusableOrigin();
    paletteOpen = true;
  }

  /** 能把焦点交回的元素：有焦点、仍在文档里，且不是 body（body 没有位置，读屏会从头再来）。 */
  function focusableOrigin(): HTMLElement | null {
    const active = document.activeElement;
    return active instanceof HTMLElement && active !== document.body && active.isConnected ? active : null;
  }

  /**
   * 命令面板打开后焦点去处：优先回到打开面板前的控件；面板是刚进界面按 ⌘K 打开的
   * （那时焦点还在 body）才落到主内容区这个明确后备，而不是任由焦点留在 body。
   */
  function paletteReturnFocus(): HTMLElement | null {
    const origin = paletteFocusOrigin;
    if (origin?.isConnected) return origin;
    const main = document.querySelector<HTMLElement>("[data-app-main]");
    return main instanceof HTMLElement ? main : null;
  }

  /**
   * 等 Modal 卸完再交回焦点。
   *
   * RepoDialogs 的 Modal 在 onDestroy 里会把焦点还给「打开瞬间的 activeElement」；从命令面板
   * 打开时那已经是卸载中的搜索框，于是焦点落到 body。这里先让 Svelte 完成这一批更新与销毁，
   * 再把焦点交给真正该回的控件（都不在时退回主内容区）。
   */
  function restoreRepoFocus(target: HTMLElement) {
    const apply = () => {
      const next = target.isConnected ? target : document.querySelector<HTMLElement>("[data-app-main]");
      if (next instanceof HTMLElement) next.focus({ preventScroll: true });
    };
    // 定时器而不是 requestAnimationFrame：窗口收起到后台时 rAF 不排帧，焦点会一直留在 body。
    queueMicrotask(() => setTimeout(apply, 0));
  }

  /**
   * RepoDialogs 的关闭收尾：远程与克隆共用，先把回来的目标定下来再关。
   *
   * 目标在清空之前取，且两个槽位一起看：克隆成功自动关窗时 `rememberOpened()` 已经先把
   * `cloneOpen` 置假，只看 `cloneOpen` 会取到远程槽位里的 `null`，焦点就落回 body。
   */
  function closeRepoDialogs() {
    const target = repoReturnFocus ?? taskReturnFocus;
    cloneOpen = false;
    if (taskModal === "remote") taskModal = null;
    repoReturnFocus = null;
    taskReturnFocus = null;
    if (target) restoreRepoFocus(target);
  }

  async function loadSettings() {
    try {
      const settings = await api.getSettings();
      applyTheme(settings.theme);
      pullIntegration = settings.pullIntegration === "rebase" ? "rebase" : "merge";
      autoFetchMinutes = AUTO_FETCH_CHOICES.includes(settings.autoFetchMinutes ?? 0) ? (settings.autoFetchMinutes ?? 0) : 0;
      branchGroups = settings.branchGroups !== false;
      filesViewEnabled = settings.filesView !== false;
      tagsViewEnabled = settings.tagsView === true;
      titlebarNavigation = settings.titlebarNavigation === true;
      experimentalWorkbench = settings.experimentalWorkbench === true;
      tagSort = settings.tagSort === "version" ? "version" : "time";
      historyMenuMode = settings.historyMenuMode === "flat" ? "flat" : "nested";
      diffAlgorithm =
        settings.diffAlgorithm === "histogram" ||
        settings.diffAlgorithm === "patience" ||
        settings.diffAlgorithm === "minimal"
          ? settings.diffAlgorithm
          : "myers";
      autolinks = settings.autolinks && typeof settings.autolinks === "object" ? { ...settings.autolinks } : {};
      changeRequestsEnabled = settings.changeRequestsEnabled === true;
      terminalPrefs = {
        profile: settings.terminal?.profile ?? null,
        fontSize: clampFontSize(settings.terminal?.fontSize ?? TERMINAL_FONT_DEFAULT),
      };
      if (!filesViewEnabled && workspaceView === "files") showChanges();
      if (!tagsViewEnabled && workspaceView === "tags") showChanges();
      widths = {
        sidebar: clampWidth(settings.panelWidths.sidebar),
        files: clampWidth(settings.panelWidths.files),
      };
      recent = settings.recent;
      if (experimentalWorkbench) {
        workbenchTabs.hydrateFromStorage(settings.recent);
        if (opened) {
          syncOpenedToTab(opened, !workbenchTabs.overviewActive);
        }
      }
      remoteProjectHosts = settings.remoteProjectHosts ?? [];
      externalTools = settings.externalTools ?? null;
      loadShortcutOverrides(settings.keybindings ?? {});
      git = settings.git;
      warning = settings.settingsWarning;
      live = settings.git.available ? "已准备就绪" : settings.git.message;
    } catch (error) {
      showError(error);
    }
  }

  /** 左栏合并提示的唯一来源。序号防止较早发出的探测晚到时盖掉新结果。 */
  async function probeMerge() {
    const serial = ++mergeProbeSerial;
    const current = opened;
    if (!current) {
      mergeInProgress = false;
      mergeAbortable = false;
      mergeOperation = "none";
      mergeCanContinue = false;
      bisectState = null;
      return;
    }
    try {
      const session = await api.mergeSession(current.summary.path, current.generation, nextId());
      if (serial !== mergeProbeSerial || opened?.summary.path !== current.summary.path) return;
      mergeInProgress = session.operation === "merge" || session.canAbort;
      mergeAbortable = showMergeAbort(session.operation, session.canAbort);
      mergeOperation = session.operation;
      mergeCanContinue = session.canContinue;
      if (session.operation === "bisect" || bisectState?.active) {
        void probeBisect(current.summary.path, current.generation);
      }
    } catch (error) {
      if (serial !== mergeProbeSerial || opened?.summary.path !== current.summary.path) return;
      // stale 只说明这次探测用了旧 generation，不代表合并结束，提示不能因此消失。
      if (normalizeError(error).code !== "stale") {
        mergeInProgress = false;
        mergeAbortable = false;
        mergeOperation = "none";
        mergeCanContinue = false;
      }
    }
  }

  function saveReadingContext() {
    if (opened) {
      readingContexts.save(opened.summary.path, {
        view: workspaceView, selected, selectedSet, query: fileQuery, historyPath, historyQuery,
        taskRequest, taskSelectedPath, taskScope,
      });
    }
  }

  function rememberOpened(next: OpenedRepository) {
    /**
     * 克隆成功时窗口还开着，用户在看结果：外壳在这里就把窗口关掉。
     *
     * 这条路径不走 RepoDialogs 的 onClose——`startClone()` 回到自己那行时 `mode` 已经是
     * null（`cloneOpen` 被下面置假），`if (mode === "clone") onClose()` 不再成立。
     * 所以先记下「窗口还开着」，等状态改完再由同一个关闭收尾交回焦点，否则焦点留在 body。
     */
    const closingClone = cloneOpen;
    saveReadingContext();
    const context = readingContexts.restore(next.summary.path);
    // 切仓只切换活动审查来源，保留各来源的结果和基线；本地独立审阅按仓库隔离。
    forgetClioraSourceUnless(next.summary.path);
    selectLocalReviewRepo(next.summary.path);
    reviewSourceMode = clioraReview.source && sameWorktreePath(clioraReview.source.worktreePath, next.summary.path)
      ? "cliora"
      : localReviewMatches(next.summary.path)
        ? "standalone"
        : "cliora";
    localReviewFiles = [];
    // 编辑会话按仓库归属：别的仓库里干净的会话结束。用户发起的换仓库入口都先过草稿关卡；
    // 关卡之外仍残留的未保存草稿（例如测量钩子直接克隆打开）也不丢，回到那个仓库后仍可保存或放弃。
    const keptDrafts = fileEditor.retainRepository(next.summary.path);
    if (opened?.summary.path !== next.summary.path) {
      restoreDrawers();
      terminalCount = repoTerminalCounts[tabKeyFor(next.summary.path)] ?? 0;
      editOrigin = null;
      editRequest = null;
      clearInlineStash();
      tagCreateTarget = null;
      revealTagName = null;
      historyExternalRefFilter = null;
      // 暂存队列与乐观勾选只属于原仓库；只与原仓库有关的撤销 / 身份提示一并收起。
      stageQueue.reset();
      dismissRepoToasts();
      trail = emptyTrail();
      syncIssue = null;
      ignoreRulesRequest = null;
      discardBackupsRequest = null;
    }
    repositoryEpoch += 1;
    branchSyncFor = null;
    workbenchTracking = null;
    if (draftTimer) clearTimeout(draftTimer);
    drafts.load(next.summary.path);
    // Reading snapshots never override a newer native draft. Only unacknowledged
    // local edits (including an in-flight save) may overlay the native value.
    draft = drafts.peek(next.summary.path) ?? next.draft;
    if (drafts.peek(next.summary.path) !== null) scheduleDraftSave();
    opened = next;
    if (experimentalWorkbench) {
      syncOpenedToTab(next, true);
    }
    const remoteLocation = parseRemoteRepositoryKey(next.summary.path);
    if (remoteLocation && next.remoteProjectHostId && next.summary.host) {
      remoteProjectHosts = [
        { workspaceHostId: next.remoteProjectHostId, targetId: remoteLocation.hostId, host: next.summary.host },
        ...remoteProjectHosts.filter((host) => host.targetId !== remoteLocation.hostId),
      ];
    }
    setAbbrevLength(next.abbrevLength);
    beginReviewProgress(next.summary.path);
    if (next.remoteReviewProgress) hydrateStoredReviewProgress(next.summary.path, next.remoteReviewProgress);
    degraded = next.watchDegraded;
    const groups = groupFiles(next.snapshot.files);
    const first = groups.unstaged[0] ?? groups.staged[0] ?? groups.conflicted[0];
    const restoredSelection = retainSelection(next.snapshot.files, context?.selected ?? null);
    const lostSelection = context?.view === "changes" && context.selected && !restoredSelection ? context.selected.path : null;
    selected = restoredSelection;
    selectedSet = context?.selectedSet ?? [];
    if (selectedSet.length) settleSelection(createSelectionResolver(next.snapshot.files, false));
    if (!selected && first) selected = { path: first.path, side: first.side };
    diff = null;
    diffError = null;
    commitError = null;
    commitOptions = { ...DEFAULT_COMMIT_OPTIONS };
    commitTemplateWarning = null;
    commitTemplateConfigured = false;
    recentAuthors = [];
    recentAuthorsSerial += 1;
    activityErrorCount = 0;
    activityErrorSerial += 1;
    pushRetry = false;
    pushFailure = null;
    pushRejectedFor = null;
    forceBanner = null;
    externalToolBanner = null;
    pendingPush = null;
    stopRefreshIndicator();
    phaseNote = null;
    workspaceView = context?.view ?? "changes";
    if (workspaceView === "tags" && !tagsViewEnabled) workspaceView = "changes";
    if (workspaceView === "files" && !filesViewEnabled) workspaceView = "changes";
    fileQuery = context?.query ?? "";
    historyPath = context?.historyPath ?? null;
    historyQuery = context?.historyQuery ?? "";
    // 定位请求只属于发起它的仓库。
    historyReveal = null;
    if (workspaceView === "history") historyPanel ??= import("./lib/components/HistoryPanel.svelte");
    filesNav = null;
    // 换仓库清掉任务起点、导航与已解析范围：旧仓库的起点对新仓库不成立。
    taskRequest = context?.taskRequest ?? null;
    taskRequestNonce += 1;
    taskNav = null;
    taskHunk = null;
    taskScope = context?.taskScope ?? null;
    taskSelectedPath = context?.taskSelectedPath ?? null;
    taskReviewNav = null;
    taskReviewNote = null;
    taskModal = null;
    compareBase = null;
    compareHead = null;
    paletteOpen = false;
    cloneOpen = false;
    closeSwitcher(false);
    conflictFocus = null;
    remoteName = null;
    remoteNames = [];
    remoteNamesFor = null;
    currentRemoteUrls = [];
    currentRemoteUrlsFor = null;
    currentRemoteUrlsSerial += 1;
    stashSummary = null;
    stashCountToken += 1;
    historyJumpHeadRequest = 0;
    loadedDiffOptionsKey = "";
    mergeInProgress = false;
    mergeAbortable = false;
    mergeOperation = "none";
    mergeCanContinue = false;
    bisectState = null;
    bisectBusyAction = null;
    bisectDirtyResetConfirm = false;
    bisectError = null;
    bisectInitialBad = null;
    bisectInitialGood = null;
    restoreFilePrompt = null;
    commitWorktreeDiffTarget = null;
    quickRewriteTarget = null;
    stashInitialOid = null;
    // 远端仓库的最近记录要带上主机与远端路径：只留 {name,path} 会让重开后的标题显示内部仓库键。
    recent = [
      {
        name: next.summary.name,
        path: next.summary.path,
        openedAtMs: Date.now(),
        ...(next.summary.host ? { host: next.summary.host } : {}),
        ...(next.summary.remotePath ? { remotePath: next.summary.remotePath } : {}),
        ...(next.remoteProjectHostId ? { projectHostId: next.remoteProjectHostId } : {}),
      },
      ...recent.filter((repo) => repo.path !== next.summary.path),
    ];
    live = `已打开 ${next.summary.name}`;
    void probeMerge();
    void refreshStashCount();
    void loadSelectedDiff();
    void loadCommitTemplate(next.summary.path, next.generation, false);
    void refreshActivityErrorCount(next.summary.path);
    void loadRepoIdentity(next.summary.path, next.generation, true);
    if (!next.snapshot.branch.unborn) void warmRecentAuthors(next.summary.path, next.generation);
    if (closingClone) closeRepoDialogs();
    if (lostSelection) notice(`上次选中的 ${lostSelection} 已不在当前改动列表中，已保留仓库入口和提交草稿。`);
    if (keptDrafts.length > 0) {
      notice(`另有 ${keptDrafts.length} 个文件的未保存草稿留在原仓库，回到那个仓库后可以保存或放弃。`);
    }
  }

  onDestroy(onStoredReviewProgressChanged((worktree, progress) => {
    if (!isRemoteRepositoryKey(worktree)) return;
    void api.saveRemoteReviewProgress(worktree, progress).catch((error) => {
      if (opened?.summary.path === worktree) taskReviewNote = `审阅进度未保存。${normalizeError(error).message}`;
    });
  }));

  /**
   * 只有真的要切到别的仓库了才结束当前远端会话：克隆失败、或点过「在后台继续」时当前仓库不变，
   * 那条远端连接必须留着，否则界面会变成 remote_disconnected 的空壳，Cliora 侧还会收到 cancelled。
   */
  async function closeCurrentRemoteSession(): Promise<void> {
    const current = opened?.summary.path ?? "";
    if (!isRemoteRepositoryKey(current)) return;
    try {
      await api.closeRemoteRepository(current);
    } catch {
      // 连接可能已经断开：结束不了也要把切换做完。
    }
  }

  /**
   * 克隆窗口还开着时用户在等结果，完成后照常打开。点过“在后台继续”就不再打断：
   * 不切换仓库、不关任何窗口，只加入最近仓库并通知。
   */
  async function cloneFinished(next: OpenedRepository, background = false) {
    const { name, path } = next.summary;
    if (cloneOpen && !background) {
      banner = null;
      // 窗口还开着就会切到新仓库：当前仓库的未保存草稿先保存、放弃或取消。
      // 取消只是不切换：克隆已经完成，按「在后台继续」的收尾记入最近仓库并把监听接回当前仓库。
      const proceed = await confirmEditorLeave("打开克隆好的仓库");
      if (proceed && cloneOpen) {
        // 这里是「确认要切换」的那一刻：结束当前远端会话，再切到克隆好的本机仓库。
        await closeCurrentRemoteSession();
        rememberOpened(next);
        notice(`已克隆并打开 ${name}`);
        return;
      }
      if (!proceed) {
        recent = [{ name, path, openedAtMs: Date.now() }, ...recent.filter((repo) => repo.path !== path)];
        notice(`克隆完成：${name}。未保存的编辑草稿已保留，没有切换仓库；可以从标题栏的仓库弹层打开。`);
        if (opened) void rewatchCurrent(opened.summary.path);
        return;
      }
    }
    recent = [{ name, path, openedAtMs: Date.now() }, ...recent.filter((repo) => repo.path !== path)];
    notice(`克隆完成：${name}。可以从标题栏的仓库弹层打开。`);
    if (opened) void rewatchCurrent(opened.summary.path);
  }

  /**
   * 克隆命令结束时后端总会启动新仓库的监听，而监听只有一路，当前仓库因此被顶掉。
   * 重新打开只为把监听接回来，返回的快照不用：等待期间可能已有写入，直接应用会回退。
   * 空窗内的外部改动由 refresh 补上，它自带 epoch、generation 保护和合并探测。
   */
  async function rewatchCurrent(path: string) {
    // 远端仓库没有本机监听可接：重新 openRepository 会以 cancelled 结束现有远端会话，
    // 还会丢掉审查来源，所以远端键直接不动。
    if (isRemoteRepositoryKey(path)) return;
    try {
      let current: OpenedRepository;
      try {
        current = await api.openRepository(path, nextId());
      } catch (error) {
        if (normalizeError(error).code !== "stale") throw error;
        current = await api.openRepository(path, nextId());
      }
      if (opened?.summary.path !== path) {
        // 等待期间切了仓库：这次打开可能抢走了新仓库的监听，再接一次。
        if (opened) void rewatchCurrent(opened.summary.path);
        return;
      }
      degraded = current.watchDegraded;
      void refresh();
    } catch {
      if (opened?.summary.path === path) degraded = true;
    }
  }

  function stopRefreshIndicator() {
    workspaceRefreshing = false;
    historyRefreshing = false;
    refreshIndicator.reset();
  }

  function refresh(): Promise<boolean> {
    if (!opened) return Promise.resolve(false);
    if (refreshTask?.epoch === repositoryEpoch) {
      refreshTask.again = true;
      return refreshTask.promise;
    }
    const serial = ++refreshSerial;
    const task = { epoch: repositoryEpoch, again: false, promise: Promise.resolve(false) };
    refreshTask = task;
    workspaceRefreshing = true;
    syncRefreshIndicator();
    task.promise = (async () => {
      let ok = false;
      do {
        task.again = false;
        ok = await refreshOnce(task.epoch);
      } while (task.again && task.epoch === repositoryEpoch && opened);
      return ok;
    })().finally(() => {
      if (refreshTask === task) refreshTask = null;
      // 仓库切换后可能已经开始了新一轮刷新：旧一轮收尾不能把新一轮的进行中状态提前关掉。
      if (refreshSerial === serial) {
        workspaceRefreshing = false;
        syncRefreshIndicator();
      }
    });
    return task.promise;
  }

  async function refreshOnce(epoch: number): Promise<boolean> {
    const current = opened;
    if (!current) return false;
    try {
      let generation = current.generation;
      let snapshot;
      try {
        snapshot = await api.refreshStatus(current.summary.path, generation, nextId());
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code !== "stale" || failure.generation === undefined) throw failure;
        generation = failure.generation;
        snapshot = await api.refreshStatus(current.summary.path, generation, nextId());
      }
      if (epoch !== repositoryEpoch || opened?.summary.path !== current.summary.path) return false;
      if (snapshot.generation < opened.generation) {
        // 更新事件已经排队时会再读一次；旧响应本身不触发无限重试。
        return false;
      }
      opened = { ...opened, snapshot, generation: snapshot.generation };
      settleSelection(createSelectionResolver(snapshot.files, batchRunning));
      // 外部完成或开始合并时只有刷新能发现，提示不能停在旧状态。
      void probeMerge();
      void refreshStashCount();
      await loadSelectedDiff();
      return true;
    } catch (error) {
      if (epoch === repositoryEpoch && opened?.summary.path === current.summary.path) showError(error);
      return false;
    }
  }

  /** R4：轻量读取当前仓库储藏计数与记录摘要，供变动视图徽标与历史面板复用。 */
  async function refreshStashCount(): Promise<void> {
    const current = opened;
    if (!current || typeof api.stashCount !== "function") {
      stashSummary = null;
      stashPhase = "idle";
      return;
    }
    const repo = current.summary.path;
    if (isRemoteRepositoryKey(repo) && !hasRemoteCapability(repo, "stashCount")) {
      stashSummary = null;
      stashPhase = "idle";
      return;
    }
    const token = ++stashCountToken;
    stashPhase = "loading";
    try {
      const result = await stashReads.run(async () => {
        let gen = current.generation;
        try {
          return await api.stashCount(repo, gen, nextId());
        } catch (error) {
          const failure = normalizeError(error);
          if (failure.code === "stale" && failure.generation !== undefined) {
            gen = failure.generation;
            return await api.stashCount(repo, gen, nextId());
          }
          throw error;
        }
      });
      if (token !== stashCountToken || opened?.summary.path !== repo) return;
      if (!result || typeof result.count !== "number" || result.generation < opened.generation) {
        stashPhase = "failed";
        stashSummary = null;
        return;
      }
      stashPhase = "ready";
      stashSummary = {
        repo,
        generation: result.generation,
        count: result.count,
        records: Array.isArray(result.records) ? result.records : [],
      };
    } catch {
      // 读取失败或旧版远端不支持时清空为 null，绝不显示伪造的 0。
      if (token === stashCountToken && opened?.summary.path === repo) {
        stashPhase = "failed";
        stashSummary = null;
      }
    }
  }

  let loadedDiffOptionsKey = "";

  function diffReadTrailingArgs(asText: boolean): [asText?: boolean, diffAlgorithm?: DiffAlgorithm] {
    const algo = effectiveDiffAlgorithm !== "myers" ? effectiveDiffAlgorithm : undefined;
    if (algo !== undefined) return [asText ? true : undefined, algo];
    if (asText) return [true];
    return [];
  }

  function diffWriteExtraArgs(): [context?: number, diffAlgorithm?: DiffAlgorithm] {
    const context = effectiveDiffContext;
    const algo = effectiveDiffAlgorithm !== "myers" ? effectiveDiffAlgorithm : undefined;
    if (algo !== undefined) return [context, algo];
    if (context !== undefined) return [context];
    return [];
  }

  async function loadSelectedDiff() {
    const token = ++diffToken;
    const current = opened;
    const choice = selected;
    if (workspaceView !== "changes") {
      diffLoading = false;
      return;
    }
    // 多选时差异由 MultiFileDiff 逐块读取；序号已经递增，单文件的在途响应随之作废。
    if (!current || !choice || multiActive) {
      diff = null;
      diffError = null;
      diffLoading = false;
      return;
    }
    diffLoading = true;
    diffError = null;
    const file = current.snapshot.files.find((item) => item.path === choice.path);
    const context = effectiveDiffContext;
    const asText = diffAsText !== null && diffAsText === asTextKey(choice);
    const trailingArgs = diffReadTrailingArgs(asText);
    loadedDiffOptionsKey = `${context ?? DEFAULT_CONTEXT_LINES}:${effectiveDiffAlgorithm}`;
    try {
      const outcome = await finishDiffAttempt(
        { token, repo: current.summary.path, path: choice.path, side: choice.side },
        () => ({
          token: diffToken,
          repo: opened?.summary.path ?? null,
          path: selected?.path ?? null,
          side: selected?.side ?? null,
        }),
        () => selectedReads.run(() =>
          api.loadDiff(
            current.summary.path,
            choice.path,
            choice.side === "staged",
            current.generation,
            nextId(),
            file?.originalPath ?? null,
            0,
            0,
            context,
            ...trailingArgs,
          )),
      );
      if (outcome.state === "discarded") return;
      if (outcome.state === "failed") {
        const failure = normalizeError(outcome.error);
        if (failure.code === "stale" && failure.generation !== undefined && opened?.summary.path === current.summary.path) {
          opened = { ...opened, generation: Math.max(opened.generation, failure.generation) };
          void refresh();
          return;
        }
        diffError = failure.message;
        diff = null;
        return;
      }
      diff = reuseDiffContent(diff, outcome.value);
      diffError = null;
    } finally {
      if (token === diffToken && opened?.summary.path === current.summary.path) diffLoading = false;
    }
  }

  /** R2：上下文行数或 Diff 算法变化时，同步重读当前改动视图单文件差异。 */
  $effect(() => {
    const nextKey = `${effectiveDiffContext ?? DEFAULT_CONTEXT_LINES}:${effectiveDiffAlgorithm}`;
    const inChanges = workspaceView === "changes";
    if (!inChanges) return;
    untrack(() => {
      if (!opened || !selected || multiActive) return;
      if (loadedDiffOptionsKey !== "" && loadedDiffOptionsKey !== nextKey) {
        void loadSelectedDiff();
      }
    });
  });

  function selectFile(selection: FileSelection) {
    if (workspaceView === "changes" && (selected?.path !== selection.path || selected.side !== selection.side)) forgetForward();
    selected = selection;
    selectedSet = [];
    void loadSelectedDiff();
  }

  /** 文件列表的多选结果；不足两个文件时就是单选。 */
  function selectMany(set: FileSelection[], focus: FileSelection) {
    if (set.length < 2) {
      selectFile(set[0] ?? focus);
      return;
    }
    forgetForward();
    selected = focus;
    selectedSet = set;
    live = `已选中 ${set.length} 个文件`;
    void loadSelectedDiff();
  }

  /** 上一个/下一个文件：列表选中和滚动同步，焦点留在原处。 */
  function goToFile(row: FileRow) {
    const item = { path: row.path, side: row.side };
    if (multiActive) selected = item;
    else selectFile(item);
    fileList?.revealRow(item);
    live = row.path;
  }

  /** 多文件视图滚到另一块：只移动焦点文件和列表，不重新定位差异。 */
  function focusBlock(item: FileSelection) {
    selected = item;
    fileList?.revealRow(item);
  }

  /* 退出多选时多文件视图随即卸载，焦点在里面就会掉到 body：提前交回文件列表。 */
  $effect.pre(() => {
    if (multiActive) return;
    if (document.activeElement?.closest?.(".multi-stack")) fileList?.focusList();
  });

  /** 文件集合变化后收敛选中：按 path+side 保留，减到一个就回到单选。 */
  function settleSelection(resolve: (item: FileSelection) => FileSelection | null) {
    const focus = selected ? resolve(selected) : null;
    const seen = new Set<string>();
    const set = selectedSet.flatMap((item) => {
      const kept = resolve(item);
      if (!kept || seen.has(`${kept.side}:${kept.path}`)) return [];
      seen.add(`${kept.side}:${kept.path}`);
      return [kept];
    });
    selected = focus ?? set[0] ?? null;
    selectedSet = set.length > 1 ? set : [];
    if (set.length > 1 && !set.some((item) => sameSelection(item, selected))) selected = set[0];
  }

  /** 多文件视图读到旧 generation：与单文件读取同样处理，收下新值并刷新。 */
  function adoptStaleDiff(generation: number) {
    if (!opened) return;
    opened = { ...opened, generation: Math.max(opened.generation, generation) };
    void refresh();
  }

  function adoptGeneration(generation: number) {
    if (!opened || opened.generation >= generation) return;
    opened = { ...opened, generation };
  }

  function showChanges() {
    useView("changes");
    historyPath = null;
  }

  /** 文件视图：只切换视图，不改动工作区、也不重新读取改动差异。 */
  function showFiles() {
    if (!filesViewEnabled) return;
    useView("files");
    historyPath = null;
  }

  /** 打开全局快捷键一览：从命令面板进入时归还到面板打开前的焦点。 */
  function openShortcuts() {
    const origin = paletteOpen
      ? paletteFocusOrigin
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    closeSwitcher();
    paletteOpen = false;
    shortcutsReturnFocus = origin;
    shortcutsOpen = true;
  }

  /** 切回当前仓库最近访问过的上一个本地分支，自动跳过已删除或被其他工作区占用的分支。 */
  async function switchToPreviousBranch() {
    const repo = opened;
    if (!repo) {
      notice("先打开一个仓库");
      return;
    }
    if (writeLocked) {
      notice(switchBlockedReason(commandState));
      return;
    }
    const currentBranch = repo.snapshot.branch.detached ? null : repo.snapshot.branch.name;
    const candidates = getRecentBranches(repo.summary.path, currentBranch);
    if (candidates.length === 0) {
      notice("还没有可切回的上一分支");
      return;
    }
    pending = "branch";
    live = "正在切回上一分支";
    try {
      const listing = await api.branchList(repo.summary.path, repo.generation, nextId());
      if (opened?.summary.path !== repo.summary.path) return;
      if (listing.generation !== repo.generation) adoptGeneration(listing.generation);
      const localMap = new Map(
        (listing.branches ?? [])
          .filter((item) => !item.remote)
          .map((item) => [item.name, item]),
      );
      let target: string | null = null;
      for (const name of candidates) {
        const record = localMap.get(name);
        if (!record) {
          removeRecentBranch(repo.summary.path, name);
          recentBranchVersion += 1;
          continue;
        }
        if (record.worktree && name !== currentBranch) continue;
        target = name;
        break;
      }
      if (!target) {
        notice("没有可切回的上一分支（记录中的分支已删除或被其他工作区占用）");
        return;
      }
      const result = await api.switchBranch(repo.summary.path, target, opened?.generation ?? repo.generation, nextId());
      if (opened?.summary.path !== repo.summary.path) return;
      if (currentBranch && currentBranch !== result.snapshot.branch.name) {
        recordRecentBranch(repo.summary.path, currentBranch);
        recentBranchVersion += 1;
      }
      applySnapshot(result.snapshot);
      notice(`已切回上一分支 ${result.snapshot.branch.name ?? target}`);
    } catch (error) {
      if (opened?.summary.path === repo.summary.path) handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  function extractRecentAuthors(commits: readonly HistoryCommit[]): CommitAuthorSuggestion[] {
    const seen = new Set<string>();
    const authors: CommitAuthorSuggestion[] = [];
    for (const commit of commits) {
      if (!commit.authorName || !commit.authorEmail) continue;
      const key = `${commit.authorName}\0${commit.authorEmail}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      authors.push({ name: commit.authorName, email: commit.authorEmail });
      if (authors.length >= 20) break;
    }
    return authors;
  }

  /** R4 打开/切换仓库或提交成功后后台预热近期提交作者，保证直接点击「+ 共同作者」即可看到候选。 */
  async function warmRecentAuthors(repoPath: string, generation: number): Promise<void> {
    if (typeof api.historyPage !== "function") return;
    const serial = ++recentAuthorsSerial;
    try {
      const result = await api.historyPage(repoPath, "", 0, generation, nextId());
      if (serial !== recentAuthorsSerial || opened?.summary.path !== repoPath) return;
      if (!result || !Array.isArray(result.commits)) return;
      recentAuthors = extractRecentAuthors(result.commits);
    } catch {
      // 仅用于共同作者候选预热：只读失败静默降级，不打断主流程。
    }
  }

  /** 按需加载当前仓库最近 10 条提交说明，供提交区参考、fixup/squash 与 Co-authors 补全。 */
  async function loadRecentCommitMessages(): Promise<RecentCommitMessage[]> {
    const repo = opened;
    if (!repo || typeof api.historyPage !== "function") return [];
    const serial = ++recentAuthorsSerial;
    const result = await api.historyPage(repo.summary.path, "", 0, repo.generation, nextId());
    if (serial !== recentAuthorsSerial || opened?.summary.path !== repo.summary.path || opened.generation !== repo.generation) {
      return [];
    }
    if (result.generation !== repo.generation) adoptGeneration(result.generation);
    const commits = result.commits ?? [];
    recentAuthors = extractRecentAuthors(commits);
    return commits.slice(0, 10).map((commit) => ({
      oid: commit.oid,
      summary: commit.summary,
      authorName: commit.authorName,
      authorEmail: commit.authorEmail,
    }));
  }

  /** 从改动进入文件树：展开必要的祖先、选中并滚到这一行（不读文件内容）。 */
  async function revealInFiles(path: string, line: number | null = null) {
    if (workspaceView === "changes") {
      editOrigin = {
        path,
        view: "changes",
        side: selected?.path === path ? selected.side : "unstaged",
      };
    }
    showFiles();
    // 等文件视图真的成为可见视图再定位：隐藏的视图不发起读取。
    await tick();
    await filesView?.reveal(path, line);
  }

  /** 文件到改动：切回改动视图并定位到这个文件的对应一侧。 */
  function openFileDiff(path: string, side: DiffSide) {
    showChanges();
    selectFile({ path, side });
  }

  /**
   * 从差异（改动或任务净差异）进入编辑：只切到文件视图并定位这个工作区文件，
   * 由内容区读取完整快照。cliora 来源、任务范围与审阅进度都不动。
   */
  async function editInFiles(path: string, line: number | null, view: "changes" | "task", side: DiffSide = "unstaged") {
    if (!filesViewEnabled) {
      notice("文件视图已在设置里关闭，打开后才能编辑工作区文件。");
      return;
    }
    editOrigin = { path, view, side };
    showFiles();
    await tick();
    const revealed = await filesView?.reveal(path, line);
    if (revealed === false) {
      // 文件树里定位不到（例如刚被删除或移动）：不把人放在什么都没选中的文件视图里，回到原来的差异并说明。
      if (editOrigin?.path === path) editOrigin = null;
      if (view === "task") useView("review");
      else showChanges();
      notice(`没能在文件树里定位 ${path}，没有进入编辑。文件可能已被删除或移动，刷新后再试。`);
      return;
    }
    editRequest = { path, line, serial: ++editSerial };
  }

  /** 编辑器里的「返回差异」：这个文件还有未保存修改时先问保存、放弃或取消。 */
  async function returnFromEdit() {
    const origin = editOrigin;
    const current = opened;
    if (!origin || !current) return;
    if (!(await confirmEditorLeave("返回差异", [origin.path]))) return;
    if (opened?.summary.path !== current.summary.path) return;
    editOrigin = null;
    // 已经保存或放弃：干净的会话结束，下次打开这个文件仍是只读查看。
    if (fileEditor.dirty(current.summary.path).every((session) => session.path !== origin.path)) {
      fileEditor.close(current.summary.path, origin.path);
    }
    if (origin.view === "task") {
      useView("review");
      return;
    }
    const file = current.snapshot.files.find((item) => item.path === origin.path);
    if (!file) {
      // 保存后这个文件可能已经没有改动：回到改动视图即可，不硬选一个不存在的差异。
      showChanges();
      return;
    }
    const side: DiffSide = file.untracked || file.unstaged !== "none" ? "unstaged" : "staged";
    openFileDiff(origin.path, side);
  }

  /**
   * 改动差异里可以进入编辑的路径：只有未暂存一侧（新侧就是工作区文件），且不是删除或未解决冲突；
   * 已暂存一侧的新侧是索引，多选是聚合视图，都没有这个入口。
   */
  let changesEditPath = $derived.by(() => {
    if (!filesViewEnabled || !opened || !selected || multiActive || selected.side !== "unstaged") return null;
    const path = selected.path;
    const file = filesByPath.get(path);
    if (!file || file.unmerged || file.unstaged === "deleted") return null;
    return path;
  });

  let editReturn = $derived(
    editOrigin
      ? {
          path: editOrigin.path,
          label: editOrigin.view === "task" ? "返回任务差异" : "返回差异",
          run: () => void returnFromEdit(),
        }
      : null,
  );

  function editContext(): EditContext {
    return { generation: opened?.generation ?? 0, nextId, onGeneration: adoptGeneration };
  }

  /**
   * 保存成功：只改了这一个工作区文件。按新代次刷新状态与当前差异，并重验两种范围的已审阅标记：
   * 内容变了的文件旧 token 不再作证。不暂存、不提交，也不改变 cliora 结果。
   */
  function handleEditSaved(snapshot: RepositoryEditSnapshot) {
    adoptGeneration(snapshot.generation);
    live = `已保存 ${snapshot.path}：只写入工作区，没有暂存或提交。`;
    void refresh();
    void reverifyTaskReviewed();
  }

  /** 保存失败（含冲突）：草稿留在编辑器里，这里只按真实状态重读。 */
  function handleEditFailed(_code: string) {
    void refresh();
  }

  /**
   * 换仓库、关闭脏标签、切回旧架构或返回来源前的关卡：有未保存草稿时，必须选择保存、放弃或取消。
   * 支持单仓或多仓草稿条目；没有草稿直接放行；已经有一个关卡在等回答时，新的请求按取消处理。
   */
  function confirmEditorLeaveEntries(purpose: string, entries: DirtyEditorEntry[]): Promise<boolean> {
    if (exitRequest) return Promise.resolve(false);
    if (entries.length === 0) return Promise.resolve(true);
    if (editLeave) return Promise.resolve(false);
    return new Promise((resolve) => {
      editLeave = { purpose, entries, busy: false, error: null, resolve };
    });
  }

  function confirmEditorLeave(purpose: string, paths: string[] | null = null): Promise<boolean> {
    const repo = opened?.summary.path;
    if (!repo) return Promise.resolve(true);
    const dirty = fileEditor
      .dirty(repo)
      .filter((session) => !paths || paths.includes(session.path))
      .map((session) => ({ repository: session.repository, path: session.path }));
    return confirmEditorLeaveEntries(purpose, dirty);
  }

  /** 当前仓库是否还有没处理的未保存草稿。 */
  function hasLeaveDrafts(): boolean {
    const repo = opened?.summary.path;
    return repo ? fileEditor.dirty(repo).length > 0 : false;
  }

  /** 分支对话框「打开此工作区」：确认框叠在对话框上，取消后对话框与仓库都保持原样。 */
  function worktreeLeaveGate(path: string): Promise<boolean> {
    if (opened && samePath(opened.summary.path, path)) return Promise.resolve(true);
    return confirmEditorLeave("打开另一个工作区");
  }

  async function branchWorktreeGate(path: string): Promise<boolean> {
    const anchor = opened?.summary.path;
    const endpoint = anchor && parseRemoteRepositoryKey(anchor);
    if (!endpoint) return worktreeLeaveGate(path);
    const target = remoteRepositoryKey(endpoint.hostId, path);
    if (await worktreeLeaveGate(target) && opened?.summary.path === anchor) {
      closeTask();
      void tick().then(() => openRecent(target, undefined, anchor));
    }
    return false;
  }

  /**
   * 分支弹层「打开此工作区」：弹层挡不住叠在上面的确认框（点确认框就算点在外面，弹层会收起），
   * 所以有草稿时先收起弹层，交给切换仓库同一条带关卡的打开路径；没有草稿照常由弹层自己打开。
   */
  function switcherWorktreeGate(path: string, anchor?: string): Promise<boolean> {
    if (!anchor && (!hasLeaveDrafts() || (opened && samePath(opened.summary.path, path)))) return Promise.resolve(true);
    closeSwitcher();
    void tick().then(() => openRecent(path, undefined, anchor));
    return Promise.resolve(false);
  }

  function settleEditLeave(proceed: boolean) {
    const pending = editLeave;
    if (!pending || pending.busy) return;
    editLeave = null;
    pending.resolve(proceed);
  }

  /** 逐个保存；任何一个失败（含冲突）就停在对话框里说明，草稿不丢，可以放弃或取消。 */
  async function saveEditLeave() {
    const pending = editLeave;
    if (!pending || pending.busy) return;
    pending.busy = true;
    pending.error = null;
    let savedActiveRepo = false;
    for (const entry of pending.entries) {
      const session = fileEditor.session(entry.repository, entry.path);
      if (!session || !fileEditor.dirty(entry.repository).some((item) => item.path === entry.path)) continue;
      const isCurrent = Boolean(opened && samePath(opened.summary.path, entry.repository));
      const ctx: EditContext = isCurrent
        ? editContext()
        : {
            generation: session.snapshot?.generation ?? 0,
            nextId,
            onGeneration: (gen) => {
              if (opened && samePath(opened.summary.path, entry.repository)) adoptGeneration(gen);
            },
          };
      const outcome = await fileEditor.save(entry.repository, entry.path, ctx);
      if (!outcome.ok) {
        pending.busy = false;
        pending.error = `${entry.path} 没有保存：${outcome.message || "保存失败"}。草稿仍保留。`;
        if (isCurrent) handleEditFailed(outcome.code);
        return;
      }
      if (isCurrent) {
        savedActiveRepo = true;
        handleEditSaved(outcome.snapshot);
      }
    }
    // 继续之前等状态按保存后的真实快照落定：随后的动作（例如返回 cliora 时统计未提交改动）
    // 不能还用保存之前的快照。
    if (savedActiveRepo) await refresh().catch(() => false);
    pending.busy = false;
    settleEditLeave(true);
  }

  /** 明确放弃：只丢掉这几个文件的内存草稿，工作区文件保持读取时的样子。 */
  function discardEditLeave() {
    const pending = editLeave;
    if (!pending || pending.busy) return;
    for (const entry of pending.entries) fileEditor.close(entry.repository, entry.path);
    settleEditLeave(true);
  }

  /** 打开文件视图里的某一种搜索（路径 / 全文），并把焦点交给它自己的输入框。 */
  async function openFilesSearch(mode: "path" | "content", seed?: string) {
    if (!repositoryVisible || !filesViewEnabled || workbenchWriting) return;
    // 面板里的“在文件内容中搜索”带有文本参数，和常规命令共用前台切换规则。
    if (drawerSurface) restoreDrawers();
    if (focusedReading) layout.setReading(false);
    else if (!experimentalWorkbench && sidebarHidden) layout.setHidden(false);
    showFiles();
    await tick();
    if (visibleView === "files") await filesView?.focusSearch(mode, seed);
  }

  /**
   * 切视图后把焦点从离开的视图救回来（R4）：三个视图同时保活，离开的那个会被设成 inert，
   * 浏览器会把 inert 子树里的焦点弹出去——键盘按 ⌘1/2/3 或点视图切换按钮时，焦点原本就在
   * 离开视图的 paneHead 上，不接住就会掉到页面根部（document.body）。接住的落点是新激活视图里
   * 同一个「当前视图」切换按钮：视觉顺序没变，键盘流继续停在视图切换上；兜底退到可编程聚焦的主内容区。
   */
  function focusActiveViewSwitch(): boolean {
    const active = document.activeElement as HTMLElement | null;
    // 焦点已经落在新激活视图里的可聚焦元素：浏览器或组件已自行安置，不覆盖。
    if (active && active !== document.body && active.closest('.workbench-view[data-active="true"]')) return true;
    const target =
      document.querySelector<HTMLElement>(
        `.workbench-view[data-active="true"] nav[aria-label="视图"] [aria-current="page"]`,
      ) ??
      document.querySelector<HTMLElement>(`[data-workbench-toolbar] [aria-current="page"]`) ??
      document.querySelector<HTMLElement>("[data-app-main]");
    target?.focus();
    return target !== null && target !== undefined;
  }

  async function keepViewFocus(previous: WorkspaceView) {
    if (previous === workspaceView) return;
    const before = document.activeElement as HTMLElement | null;
    const leaving = before?.closest<HTMLElement>(`.workbench-view[data-view-scope="${previous}"]`);
    // 焦点不在离开的视图里（例如停在标题栏或弹层触发点），说明不会被 inert 弹出，不去抢它。
    if (!leaving) return;
    await tick();
    focusActiveViewSwitch();
    // 历史视图首次进入会异步加载面板并重挂 paneHead，接住的那个按钮可能被替换导致焦点再次掉到
    // body；再等一帧用同一判据补接一次，稳态后不再改动已经落在当前视图里的焦点。
    await tick();
    focusActiveViewSwitch();
  }

  function useView(view: WorkspaceView, record = true) {
    if (workbenchWriting) return;
    clearInlineStash();
    if (experimentalWorkbench && workbenchTabs.overviewActive) {
      workbenchTabs.closeOverview();
    }
    const previous = workspaceView;
    if (record && view !== previous && (view === "history" || view === "files" || view === "changes")) rememberLocation();
    workspaceView = view;
    void keepViewFocus(previous);
    if (view === "history") {
      diffToken += 1;
      diffLoading = false;
      diff = null;
      historyPanel ??= import("./lib/components/HistoryPanel.svelte");
      return;
    }
    if (view === "files" || view === "tags" || view === "review") {
      // 文件与审查视图不画改动差异：在途响应作废，回到改动视图时再按当前选择重读。
      diffToken += 1;
      diffLoading = false;
      if (view === "review") diff = null;
      return;
    }
    void loadSelectedDiff();
  }

  /**
   * 普通进入历史（导航、命令、快捷键）保留上一次有效筛选与阅读位置：
   * 从文件历史或提交搜索进入时才换成新的显式条件。
   */
  function showHistory() {
    useView("history");
  }

  /** 「标签」视图：左栏列出全部标签，替代在弹窗里翻标签列表；设置里未开启时不进入。 */
  function showTags() {
    if (!opened || !tagsViewEnabled) return;
    useView("tags");
  }

  /**
   * cliora 审查链接带着起点进来：直接进入审查工作台并读取任务净差异。
   * 链接没有起点时不建立任务范围（不拿 HEAD 或默认分支补），工作台停在「无起点」状态，
   * 给出「查看普通历史」与「返回 Cliora」两个动作。
   */
  function openTaskReview(baseline: string | null) {
    const value = baseline?.trim() ?? "";
    reviewSourceMode = "cliora";
    taskRequestNonce += 1;
    taskRequest = value === "" ? null : { baseline: value, origin: "cliora", nonce: taskRequestNonce };
    useView("review");
  }

  /** 进入审查视图：只有存在审查目标（或已经在审查视图里）时才切换。 */
  function showReview() {
    if (!hasReviewTarget && workspaceView !== "review") return;
    useView("review");
  }

  /** 当前来源被关闭：撤下任务范围请求；不自动选择其他来源。 */
  function clearTaskReview() {
    taskRequest = null;
    adoptTaskScope(null);
    taskNav = null;
    taskHunk = null;
  }

  function openFileHistory(path: string) {
    rememberLocation();
    historyPath = path;
    historyQuery = "";
    useView("history", false);
  }

  function openCommitSearch(query: string) {
    rememberLocation();
    historyPath = null;
    historyQuery = query;
    useView("history", false);
  }

  /** 精确定位一个提交：交给历史面板按完整 oid 选中，不经搜索框。 */
  let historyReveal = $state<{ oid: string; serial: number } | null>(null);
  let historyRevealSerial = 0;
  function revealCommit(oid: string) {
    rememberLocation();
    historyPath = null;
    historyQuery = "";
    historyReveal = { oid, serial: ++historyRevealSerial };
    useView("history", false);
  }

  function openConflict(path: string) {
    conflictFocus = path;
    openTask("merge");
  }

  function applySnapshot(snapshot: StatusSnapshot) {
    if (!opened) return;
    // 迟到的旧快照不能把 generation 退回去，也不能覆盖较新的文件与选中状态。
    if (snapshot.generation < opened.generation) return;
    const prevBranch = opened.snapshot.branch;
    if (prevBranch.name !== snapshot.branch.name || prevBranch.upstream !== snapshot.branch.upstream) syncIssue = null;
    if (!prevBranch.detached && prevBranch.name && prevBranch.name !== snapshot.branch.name) {
      recordRecentBranch(opened.summary.path, prevBranch.name);
      recentBranchVersion += 1;
    }
    opened = { ...opened, snapshot, generation: snapshot.generation };
    settleSelection(createSelectionResolver(snapshot.files, true));
    void loadSelectedDiff();
  }

  /**
   * 任务页每次成功读取后报告它解析出的范围。任务快照 token 绑定这个范围，
   * 所以范围一变，进度立刻按新身份显示，旧标记不会被当成这次任务的结果。
   */
  function adoptTaskScope(scope: TaskScopeSnapshot | null): void {
    taskScope = scope;
    taskSelectedPath = scope ? taskSelectedPath : null;
    // 意见批次失效、交接结论收起与任务范围重验都在 review-actions 里按原顺序完成。
    reviewActions.afterTaskScope(scope);
    if (!scope) taskReviewNav = null;
  }

  function reverifyTaskReviewed(): Promise<void> {
    return reviewActions.reverifyTaskReviewed();
  }

  /* 行意见增删改与准备送回：只写当前运行期内存；送回由原生核对后才唤起 Cliora。 */
  function addReviewComment(anchor: ReviewCommentAnchor, body: string): void {
    reviewActions.addComment(anchor, body);
  }

  function editReviewComment(id: string, body: string): void {
    reviewActions.editComment(id, body);
  }

  function deleteReviewComment(id: string): void {
    reviewActions.deleteComment(id);
  }

  function prepareTaskFeedback(): Promise<void> {
    return reviewActions.prepareFeedback();
  }

  /** 「标记并继续」的标记步骤：已标记的不再切换；返回当前范围里这条路径是否已审阅。 */
  async function markTaskReviewed(path: string): Promise<boolean> {
    const target = taskTarget;
    if (!target) return false;
    if (!isReviewedIn(target, path)) await toggleReviewed(path);
    const after = taskTarget;
    return Boolean(after && after.worktree === target.worktree && after.scope === target.scope && isReviewedIn(after, path));
  }

  /**
   * 标记 / 撤销整文件已审阅：只属于审查视图的任务范围，只读确认快照，不暂存、不提交、不写 state.json。
   * token 来自 task_review_token（绑定 worktree、起点与这条路径的最终净内容）。
   */
  async function toggleReviewed(path: string): Promise<void> {
    const current = opened;
    const target = taskTarget;
    const scope = taskScope;
    if (!current || !target || !scope) return;
    const note = (message: string | null) => {
      taskReviewNote = message;
    };
    if (isReviewedIn(target, path)) {
      unmarkReviewedIn(target, path);
      note(null);
      return;
    }
    reviewBusy = path;
    note(null);
    try {
      let token: string | null = null;
      if (scope.rangeVersion.startsWith("compare:")) {
        token = `${scope.rangeVersion}:${path}`;
      } else if (scope.rangeVersion.startsWith("worktree:") || scope.baselineOid === "unborn" || scope.headOid === "unborn") {
        const file = current.snapshot.files.find((entry) => entry.path === path);
        if (!file) {
          note("工作区中不再存在该改动文件，无法标记已审阅。");
          return;
        }
        token = await worktreeFallbackToken(scope.worktree, file, current.generation, nextId);
        if (!token) {
          note("无法确认当前文件的改动快照。");
          return;
        }
      } else {
        const result = await api.taskReviewToken(scope.worktree, scope.baselineOid, scope.headOid, path, current.generation, nextId());
        if (result.state !== "current" || !result.token) {
          const afterCheck = taskTarget;
          if (!afterCheck || afterCheck.worktree !== target.worktree || afterCheck.scope !== target.scope) return;
          if (opened?.summary.path !== current.summary.path) return;
          note(result.message);
          return;
        }
        token = result.token;
      }
      // 确认期间换了范围或仓库：这次结果不属于当前范围，不能拿来标记。
      const after = taskTarget;
      if (!after || after.worktree !== target.worktree || after.scope !== target.scope) return;
      if (opened?.summary.path !== current.summary.path) return;
      markReviewedIn(target, path, token);
    } catch (error) {
      note(`无法标记已审阅：${normalizeError(error).message}`);
    } finally {
      if (reviewBusy === path) reviewBusy = null;
    }
  }

  function mergeSnapshot(snapshot: StatusSnapshot) {
    applySnapshot(snapshot);
    if (syncIssue === "diverged" || syncIssue === "conflict" || syncIssue === "unmerged") syncIssue = null;
    void probeMerge();
  }

  /** 写操作的失败出口：通知条统一在这里落，调用方还能拿到归一化后的失败去就地说明。 */
  function handleMutationError(error: unknown, stage?: string, next?: string, options: { quiet?: boolean } = {}): AppFailure {
    const failure = normalizeError(error);
    if (failure.generation !== undefined && opened && failure.generation > opened.generation) {
      opened = { ...opened, generation: failure.generation };
    }
    if ((failure.code === "stale" || failure.code === "stale_patch") && opened) void refresh();
    const described: AppFailure = { ...failure, message: describeFailure(failure, stage, next) };
    if (options.quiet) {
      // 失败已在就地位置（例如提交区的推送失败行）完整说明：只交给读屏器，不再弹一条通知。
      live = described.message;
      if (opened) void refreshActivityErrorCount(opened.summary.path);
      return described;
    }
    // 通知里的主文只留分类后的可读说明与下一步，Git 的原始输出收进「详情」。
    const split = splitFailureDetail(failure);
    if (split.detail) {
      const message = describeFailure({ ...failure, message: split.message }, stage, next);
      showError({ ...described, message });
      bannerDetail = { banner: message, text: split.detail };
    } else {
      showError(described);
    }
    return described;
  }

  /**
   * 后端对认证、网络、推送被拒等分类失败的消息形如「分类说明。 原始输出」（git/advice.rs problem_error）：
   * 分类说明由若干中文句子紧排而成，句号后的第一个空格就是它与原始输出的分界。其他失败原样保留。
   */
  const CLASSIFIED_FAILURE_CODES = new Set([
    "auth",
    "permission",
    "remote_missing",
    "network",
    "diverged",
    "push_rejected",
    "lease_rejected",
    "local_changes",
    "branch_unmerged",
  ]);
  function splitFailureDetail(failure: AppFailure): { message: string; detail: string | null } {
    if (!CLASSIFIED_FAILURE_CODES.has(failure.code)) return { message: failure.message, detail: null };
    const at = failure.message.indexOf("。 ");
    if (at < 0) return { message: failure.message, detail: null };
    const detail = failure.message.slice(at + 2).trim();
    return detail ? { message: failure.message.slice(0, at + 1), detail } : { message: failure.message, detail: null };
  }

  /* 当前仓库里存在未保存草稿的路径：表单提前提示，删除确认据此禁用。 */
  let entryDrafts = $derived.by(() => {
    const repo = opened?.summary.path;
    return repo ? fileEditor.dirty(repo).map((session) => session.path) : [];
  });

  /** 目标路径本身或它的目录后代有草稿：改名、移动或删除都会改写它们依赖的路径。 */
  function draftConflicts(paths: string[], drafts: string[]): string[] {
    return drafts.filter((draft) => paths.some((path) => draft === path || draft.startsWith(`${path}/`)));
  }

  function entryActionLabel(action: FileEntryAction, request?: FileEntryRequest): string {
    switch (action) {
      case "createFile":
        return "新建文件";
      case "createDirectory":
        return "新建目录";
      case "copy":
        return "复制";
      case "move":
        return "移动或重命名";
      default:
        return request?.permanent ? "永久删除" : "移到回收站";
    }
  }

  /**
   * 多选删除一次交给后端一批处理：它只取一次写锁、只刷新一次状态。
   * 逐个调用在几百个文件时会反复取锁并让后续请求带着旧代次被拒。
   */
  async function runBatchDelete(
    repo: string,
    paths: string[],
    permanent: boolean,
    generation: number,
    requestId: number,
  ): Promise<BatchDeleteResult> {
    const result = await api.repositoryDeleteEntries(repo, paths, permanent, generation, requestId);
    applySnapshot(result.snapshot);
    const failed = result.failures.slice(0, 3).map((item) => `${item.path}（${item.message}）`).join("、");
    const operated = result.deleted.length + result.skipped.length;
    void (await filesView?.afterEntry("delete", paths[0] ?? "", ""));
    const done = permanent ? "已永久删除" : "已移到系统回收站";
    if (result.failures.length === 0) {
      // 单项说清楚是哪一项；多项只说数量（列表已经在界面上更新）。
      notice(paths.length === 1 ? `${done}：${paths[0]}` : `${done} ${operated} 项`);
    } else {
      notice(`${done} ${operated} 项，${result.failures.length} 项未完成${failed ? `：${failed}` : ""}`, "warn");
    }
    return result;
  }

  /**
   * 文件视图的四个结构操作：草稿关卡、重复提交保护、命令调用与快照接纳都在这里。
   * 复制不删改来源，因此不受草稿关卡约束；名称与目标路径由视图里的表单校验。
   */
  async function runEntryAction(request: FileEntryRequest, batchDelete?: string[]): Promise<FileEntryResult> {
    const target = request.target.trim();
    const failed = (code: string, message: string): FileEntryResult => ({
      ok: false,
      code,
      message,
      path: target || request.source,
    });
    const current = opened;
    if (!current) return failed("no_repository", "还没有打开仓库");
    if (pending === "entry") return failed("busy", "上一次文件操作还没有结束");
    if (writeLocked) return failed("busy", "正在读写仓库，完成后再试");
    const deleting = request.action === "delete";
    const permanent = deleting && request.permanent === true;
    if (!deleting && !target) return failed("empty_target", "请填写目标路径");
    if (deleting && !request.source) return failed("empty_source", "没有要删除的目标");

    if (request.action === "move" || deleting) {
      const conflicts = draftConflicts([request.source], entryDrafts);
      if (conflicts.length > 0) {
        const shown = conflicts.slice(0, 3).join("、");
        return failed(
          "draft",
          `${entryActionLabel(request.action, request)}被阻止：${shown}${conflicts.length > 3 ? ` 等 ${conflicts.length} 个路径` : ""}还有未保存的草稿。先保存或放弃草稿，草稿与磁盘都没有被改动。`,
        );
      }
    }

    const repo = current.summary.path;
    const generation = current.generation;
    const requestId = nextId();
    pending = "entry";
    try {
      // 删除不分单选多选：一次命令、一次写锁、一次刷新；几千个文件也不会逐个抢锁。
      // 单选也走批量结果，提示里的计数与失败明细和面板"批量操作"完全一致。
      if (deleting) {
        const result = await runBatchDelete(repo, batchDelete ?? [request.source], permanent, generation, requestId);
        if (opened?.summary.path !== repo) {
          const message = `已${entryActionLabel(request.action, request)}，但当前已切换到另一个仓库；请回到原仓库查看结果。`;
          live = message;
          return { ok: true, code: "other_repository", message, path: request.source };
        }
        const items = batchDelete ?? [request.source];
        const done = permanent ? `已永久删除：${request.source}` : `已移到系统回收站：${request.source}`;
        const placed = (await filesView?.afterEntry(request.action, request.source, "")) ?? false;
        if (items.length === 1) {
          const message = result.failures.length === 0 ? (placed ? done : `${done}；文件视图已刷新，目标不在列表里就是它已离开工作区。`) : "";
          if (!message) {
            return {
              ok: false,
              code: "partial",
              message: `未完成：${result.failures[0]?.message ?? "目标可能仍在原处"}`,
              path: request.source,
            };
          }
          return { ok: true, code: "ok", message, path: request.source };
        }
        return result.failures.length === 0
          ? { ok: true, code: "ok", message: "", path: request.source }
          : {
              ok: false,
              code: "partial",
              message: `未完成 ${result.failures.length} 项：${result.failures
                .slice(0, 3)
                .map((item) => `${item.path}（${item.message}）`)
                .join("、")}`,
              path: result.failures[0]?.path ?? request.source,
            };
      }
      let snapshot: StatusSnapshot;
      switch (request.action) {
        case "createFile":
          snapshot = await api.repositoryCreateEntry(repo, target, "file", generation, requestId);
          break;
        case "createDirectory":
          snapshot = await api.repositoryCreateEntry(repo, target, "directory", generation, requestId);
          break;
        case "copy":
          snapshot = await api.repositoryCopyEntry(repo, request.source, target, generation, requestId);
          break;
        default:
          snapshot = await api.repositoryMoveEntry(repo, request.source, target, generation, requestId);
      }
      // 迟到结果只属于发起它的仓库：期间切换了仓库就不改写当前状态，也不假装目标已可见。
      if (opened?.summary.path !== repo) {
        const message = `${entryActionLabel(request.action, request)}已完成，但当前已切换到另一个仓库；请回到原仓库查看结果。`;
        live = message;
        return { ok: true, code: "other_repository", message, path: target || request.source };
      }
      applySnapshot(snapshot);
      const placed = (await filesView?.afterEntry(request.action, request.source, target)) ?? false;
      const done = `${entryActionLabel(request.action)}完成：${target}`;
      /* 定位会先清空树筛选再展开目标；仍没就位时只有两种真实原因，不能都算到筛选或排序头上。 */
      const message = placed
        ? done
        : workspaceView === "files"
          ? `${done}；目标还没能定位，可能是读取所在目录失败，或它已不在工作区里。`
          : `${done}；文件视图当前不在前台，切过去就能看到目标。`;
      notice(message);
      return { ok: true, code: "ok", message, path: target || request.source };
    } catch (error) {
      if (opened?.summary.path !== repo) {
        const failure = normalizeError(error);
        const message = `${entryActionLabel(request.action, request)}失败：${failure.message}`;
        live = message;
        return { ok: false, code: failure.code, message, path: target || request.source };
      }
      const failure = handleMutationError(error);
      return { ok: false, code: failure.code, message: failure.message, path: target || request.source };
    } finally {
      if (pending === "entry") pending = null;
    }
  }

  async function stagePath(relative: string) {
    await stagePaths([relative]);
  }

  /**
   * 暂存队列（R15）：勾选、取消勾选与「全部暂存 / 取消暂存」按点击顺序入队串行执行，
   * 执行中再点的文件不会被丢弃；队列忙时写锁标为 stage，其他写操作仍被挡在后面。
   * 乐观勾选由 FileList 读队列显示，失败项回滚并以通知提供「重试」。
   */
  const stageQueue = new StageQueue({
    run: (kind, paths, generation) => {
      const repo = opened?.summary.path;
      if (!repo) return Promise.reject({ code: "no_repository", message: "没有打开的仓库。" });
      live = kind === "stage" ? "正在暂存文件" : "正在取消暂存";
      return kind === "stage"
        ? api.stageFiles(repo, paths, generation, nextId())
        : api.unstageFiles(repo, paths, generation, nextId());
    },
    generation: () => opened?.generation ?? 0,
    onSnapshot: (snapshot) => {
      banner = null;
      applySnapshot(snapshot);
    },
    onGeneration: adoptGeneration,
    scope: () => opened?.summary.path ?? null,
    onBusyChange: (busy) => {
      if (busy) {
        if (pending === null) pending = "stage";
      } else if (pending === "stage") {
        pending = null;
      }
    },
    onSettled: (round) => {
      if (round.failed.length > 0) {
        live = `${round.failed.length} 个文件没有写入，已恢复原来的勾选状态`;
        if (opened) void refreshActivityErrorCount(opened.summary.path);
      } else if (round.done.length > 0) {
        live = round.done.length === 1 ? `已更新 ${round.done[0]} 的暂存状态` : `已更新 ${round.done.length} 个文件的暂存状态`;
      }
    },
  });

  /** 暂存类写入能否入队：队列自己在忙时可以继续排，其他写操作或读取进行中时不接。 */
  function stageAccepting(): boolean {
    if (pending === null && !reading) return true;
    return pending === "stage" && stageQueue.busy;
  }

  async function stagePaths(paths: string[]) {
    const current = opened;
    if (!current || paths.length === 0) return;
    if (!stageAccepting()) return;
    const before = opened?.snapshot.files ?? current.snapshot.files;
    const result = await stageQueue.stage(paths);
    if (result.ok && result.snapshot && opened?.summary.path === current.summary.path) {
      live = paths.length === 1 ? `已暂存 ${paths[0]}` : `已暂存 ${paths.length} 个文件`;
      showStageUndo(current.summary.path, result.paths, before);
    }
  }

  async function unstagePath(relative: string) {
    await unstagePaths([relative]);
  }

  async function unstagePaths(paths: string[]) {
    const current = opened;
    if (!current || paths.length === 0) return;
    if (!stageAccepting()) return;
    const result = await stageQueue.unstage(paths);
    if (result.ok && opened?.summary.path === current.summary.path) {
      live = paths.length === 1 ? `已取消暂存 ${paths[0]}` : `已取消暂存 ${paths.length} 个文件`;
    }
  }

  /**
   * 多选批量暂存或取消暂存：沿用单文件 api 逐个串行，全程占着写锁。一个文件失败不影响其它文件。
   * stale 表示这次什么都没写（见 src-tauri/crates/twiglane-git/src/lib.rs），而且常常是批量自己引发的：
   * git add 写 .git/index，监视器防抖后推高 generation。所以收下新 generation 重试当前文件，
   * 与后端 settle_read 同样最多 6 次；还不行才说明仓库在持续变化，停下来，其余算未处理。
   */
  async function runBatch(kind: "stage" | "unstage", paths: string[]) {
    // 排在暂存队列之后：队列里还有未完成的勾选时先等它清空，再按原来的逐文件串行执行。
    if (stageQueue.busy) await stageQueue.whenIdle();
    const current = opened;
    if (!current || pending || reading || paths.length === 0) return;
    if (isRemoteRepositoryKey(current.summary.path)) {
      await (kind === "stage" ? stagePaths(paths) : unstagePaths(paths));
      return;
    }
    const verb = kind === "stage" ? "暂存" : "取消暂存";
    const failed: { path: string; message: string }[] = [];
    let latest: StatusSnapshot | null = null;
    let lastFailure: unknown = null;
    let done = 0;
    let skipped = 0;
    pending = kind;
    batchRunning = true;
    try {
      for (const [index, path] of paths.entries()) {
        if (opened?.summary.path !== current.summary.path) return;
        live = `正在${verb} ${index + 1}/${paths.length}`;
        let retries = 0;
        let halted = false;
        while (true) {
          try {
            const call = kind === "stage" ? api.stageFiles : api.unstageFiles;
            const snapshot: StatusSnapshot = await call(current.summary.path, [path], opened.generation, nextId());
            latest = snapshot;
            if (opened?.summary.path !== current.summary.path) return;
            // 响应在路上时监视器可能已经推高 generation，不能退回去，否则下一个文件必然 stale。
            opened = { ...opened, snapshot, generation: Math.max(opened.generation, snapshot.generation) };
            settleSelection(createSelectionResolver(snapshot.files, true));
            done += 1;
          } catch (error) {
            if (opened?.summary.path !== current.summary.path) return;
            const failure = normalizeError(error);
            const stale = failure.code === "stale" && failure.generation !== undefined;
            if (stale && retries < BATCH_STALE_RETRIES) {
              retries += 1;
              opened = { ...opened, generation: Math.max(opened.generation, failure.generation ?? 0) };
              continue;
            }
            lastFailure = failure;
            failed.push({ path, message: stale ? `仓库状态持续变化，重试 ${retries} 次后停止` : failure.message });
            if (failure.code === "stale" || failure.code === "stale_patch") {
              skipped = paths.length - index - 1;
              halted = true;
            }
          }
          break;
        }
        if (halted) break;
      }
      if (opened?.summary.path !== current.summary.path) return;
      if (latest) applySnapshot({ ...latest, generation: Math.max(opened.generation, latest.generation) });
      const summary = batchSummary(verb, done, failed, skipped);
      if (lastFailure) {
        handleMutationError(lastFailure);
        banner = summary;
      } else {
        banner = null;
        if (kind === "stage" && done > 1) showStageUndo(current.summary.path, [...paths], current.snapshot.files);
      }
      live = summary;
    } finally {
      batchRunning = false;
      pending = null;
    }
  }

  async function stageHunk(hunk: DiffHunk) {
    if (selected && diff) await stageHunkOf(selected, diff, hunk);
  }

  /** 按块暂存：单文件取当前差异，多文件视图传入所在文件块的差异。 */
  async function stageHunkOf(choice: FileSelection, currentDiff: DiffResponse, hunk: DiffHunk) {
    const current = opened;
    if (!current || pending || reading || !hunk.stageable) return;
    pending = "hunk";
    live = choice.side === "staged" ? "正在取消暂存代码块" : "正在暂存代码块";
    try {
      const file = current.snapshot.files.find((item) => item.path === choice.path);
      const snapshot = await api.stageHunks(
        current.summary.path,
        choice.path,
        choice.side === "staged",
        [hunk.index],
        currentDiff.snapshot,
        current.generation,
        nextId(),
        file?.originalPath ?? null,
        ...diffWriteExtraArgs(),
      );
      if (opened?.summary.path !== current.summary.path) return;
      banner = null;
      applySnapshot(snapshot);
      live = choice.side === "staged" ? "已取消暂存所选代码块" : "已暂存所选代码块";
    } catch (error) {
      if (opened?.summary.path === current.summary.path) handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  /**
   * 逐行暂存 / 取消暂存：与按块走同一条写锁与 snapshot 校验，只是补丁由后端按行身份构造。
   * 失败时只说明原因并刷新可见状态，不扩大暂存范围，也不清掉提交说明草稿。
   */
  async function stageLinesOf(choice: FileSelection, currentDiff: DiffResponse, lines: DiffLineSelection[]) {
    const current = opened;
    if (!current || pending || reading || lines.length === 0) return;
    pending = "line";
    live = choice.side === "staged" ? "正在取消暂存选中的行" : "正在暂存选中的行";
    try {
      const file = current.snapshot.files.find((item) => item.path === choice.path);
      const snapshot = await api.stageLines(
        current.summary.path,
        choice.path,
        choice.side === "staged",
        lines,
        currentDiff.snapshot,
        current.generation,
        nextId(),
        file?.originalPath ?? null,
        ...diffWriteExtraArgs(),
      );
      if (opened?.summary.path !== current.summary.path) return;
      banner = null;
      applySnapshot(snapshot);
      live = choice.side === "staged" ? "已取消暂存选中的行" : "已暂存选中的行";
    } catch (error) {
      if (opened?.summary.path === current.summary.path) handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  /**
   * 按块放弃修改（仅未暂存已跟踪文本文件）：走同一写锁与 snapshot 校验。
   * 过期时拒绝写入并刷新差异，不丢弃提交说明草稿。
   */
  async function discardHunkOf(choice: FileSelection, currentDiff: DiffResponse, hunk: DiffHunk) {
    const current = opened;
    const epoch = repositoryEpoch;
    if (!current || pending || reading || choice.side !== "unstaged") return;
    pending = "discard-hunk";
    live = "正在放弃所选代码块修改";
    try {
      const file = current.snapshot.files.find((item) => item.path === choice.path);
      const snapshot = await api.discardHunks(
        current.summary.path,
        choice.path,
        false,
        [hunk.index],
        currentDiff.snapshot,
        current.generation,
        nextId(),
        file?.originalPath ?? null,
        ...diffWriteExtraArgs(),
      );
      if (epoch !== repositoryEpoch || opened?.summary.path !== current.summary.path) return;
      banner = null;
      applySnapshot(snapshot);
      reportDiscard(current.summary.path, "已放弃所选代码块的未暂存修改。", snapshot);
    } catch (error) {
      if (epoch === repositoryEpoch && opened?.summary.path === current.summary.path) handleMutationError(error);
      throw error;
    } finally {
      pending = null;
    }
  }

  /** 按行放弃修改（仅未暂存已跟踪文本文件）：走同一写锁与 snapshot 校验。 */
  async function discardLinesOf(choice: FileSelection, currentDiff: DiffResponse, lines: DiffLineSelection[]) {
    const current = opened;
    const epoch = repositoryEpoch;
    if (!current || pending || reading || choice.side !== "unstaged" || lines.length === 0) return;
    pending = "discard-line";
    live = "正在放弃选中行修改";
    try {
      const file = current.snapshot.files.find((item) => item.path === choice.path);
      const snapshot = await api.discardLines(
        current.summary.path,
        choice.path,
        false,
        lines,
        currentDiff.snapshot,
        current.generation,
        nextId(),
        file?.originalPath ?? null,
        ...diffWriteExtraArgs(),
      );
      if (epoch !== repositoryEpoch || opened?.summary.path !== current.summary.path) return;
      banner = null;
      applySnapshot(snapshot);
      reportDiscard(current.summary.path, `已放弃选中的 ${lines.length} 行未暂存修改。`, snapshot);
    } catch (error) {
      if (epoch === repositoryEpoch && opened?.summary.path === current.summary.path) handleMutationError(error);
      throw error;
    } finally {
      pending = null;
    }
  }

  /** 按段展开单文件差异折叠上下文（只读切片，不改动 diff.hunks 或 snapshot）。 */
  async function expandDiffContext(startLine: number, count: number): Promise<DiffContextSlice> {
    const current = opened;
    const choice = selected;
    if (!current || !choice) {
      throw new Error("当前没有选中的差异文件");
    }
    const file = current.snapshot.files.find((item) => item.path === choice.path);
    const slice = await api.diffContextLines(
      current.summary.path,
      choice.path,
      choice.side === "staged",
      startLine,
      count,
      current.generation,
      nextId(),
      file?.originalPath ?? null,
    );
    if (opened?.summary.path === current.summary.path && slice.generation !== current.generation) {
      adoptGeneration(slice.generation);
    }
    return slice;
  }

  async function loadMoreDiff() {
    const current = opened;
    const choice = selected;
    const currentDiff = diff;
    if (!current || !choice || !currentDiff || pending || reading || diffLoading) return;
    const offset = currentDiff.offset + currentDiff.lines.length;
    if (offset >= currentDiff.totalLines) return;
    const token = diffToken;
    const stillCurrent = () =>
      diffToken === token && diff === currentDiff && workspaceView === "changes" &&
      opened?.summary.path === current.summary.path && opened.generation === current.generation &&
      selected?.path === choice.path && selected.side === choice.side;
    pending = "diff";
    try {
      const file = current.snapshot.files.find((item) => item.path === choice.path);
      const asText = diffAsText !== null && diffAsText === asTextKey(choice);
      const result = await api.loadDiff(
        current.summary.path,
        choice.path,
        choice.side === "staged",
        current.generation,
        nextId(),
        file?.originalPath ?? null,
        offset,
        400,
        effectiveDiffContext,
        ...diffReadTrailingArgs(asText),
      );
      if (!stillCurrent()) return;
      if (
        result.generation !== current.generation || result.path !== choice.path ||
        result.staged !== currentDiff.staged || result.binary ||
        !result.snapshot || result.snapshot !== currentDiff.snapshot ||
        result.offset !== offset || result.totalLines !== currentDiff.totalLines ||
        !result.lines.length || offset + result.lines.length > result.totalLines
      ) {
        notice("差异内容或分页位置已变化，请刷新后继续阅读。", "warn");
        return;
      }
      const base = currentDiff.lines.length;
      diff = {
        ...result,
        offset: currentDiff.offset,
        lines: [...currentDiff.lines, ...result.lines],
        hunks: mergeHunks(currentDiff.hunks, result.hunks, base),
        totalLines: result.totalLines,
      };
    } catch (error) {
      if (stillCurrent()) handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  function mergeHunks(current: DiffHunk[], extra: DiffHunk[], base: number): DiffHunk[] {
    const merged = new Map(current.map((hunk) => [hunk.index, hunk]));
    for (const hunk of extra) {
      if (!merged.has(hunk.index)) {
        merged.set(hunk.index, { ...hunk, startLine: hunk.startLine + base });
      }
    }
    return [...merged.values()];
  }

  /** 原生菜单也走同一份预检，不提交总览后面或只读弹窗后面的仓库。 */
  function prepareCommit() {
    if (taskLayerOpen || drawerSurface || !visibleView || !opened) return null;
    if (writeLocked || focusedReading || commandState.remoteWriteBlocker) {
      notice(commandReason(commandById("commit.local")!, commandState), "warn");
      return null;
    }
    const reason = commitBlocker(draft, scope.paths.length, commitOptions.allowEmpty, conflictCount > 0);
    if (reason) {
      bannerTone = "error";
      banner = conflictCount ? reason + "。" : !hasCommitSummary(draft)
        ? "请先填写提交摘要。"
        : "暂存区是空的，没有可以提交的内容。";
      live = banner;
      return null;
    }
    return { current: opened, message: draft };
  }

  async function commitLocal() {
    const prepared = prepareCommit();
    if (!prepared) return;
    const { current, message } = prepared;
    pending = "commit";
    live = "正在创建本地提交";
    // 新一次尝试开始：上一次失败的原因不再代表当前状态。
    commitError = null;
    pushFailure = null;
    pushRetry = false;
    try {
      await flushDraft(current.summary.path);
      const optionsArgs: [] | [CommitOptions] = countActiveCommitOptions(commitOptions) > 0 ? [{ ...commitOptions }] : [];
      const result = await api.commitChanges(current.summary.path, message, current.generation, nextId(), ...optionsArgs);
      if (opened?.summary.path !== current.summary.path) return;
      if (result.pushed) {
        banner = "本地提交不应触发推送，请刷新后确认远程没有变化。";
        live = banner;
      }
      // R4：--no-verify 仅对本次提交生效，提交成功后自动复位为关闭。
      if (commitOptions.noVerify || commitOptions.allowEmpty) {
        commitOptions = { ...commitOptions, noVerify: false, allowEmpty: false };
      }
      draft = "";
      drafts.clear(current.summary.path);
      drafts.load(current.summary.path);
      opened = { ...opened, snapshot: result.snapshot, generation: result.generation, draft: "" };
      selected = selectionAfterEdit(result.snapshot.files, selected);
      selectedSet = [];
      banner = result.pushed ? banner : null;
      // 成功要看得见：提交后暂存区清空、说明框收起，界面上只剩「领先」数字悄悄加一。
      // 用通知报出提交了什么，并给出「撤销提交」（R16）；几秒后自动收起。
      if (!result.pushed) showCommitUndo(current.summary.path, result.oid, result.summary);
      live = result.summary;
      void probeMerge();
      void warmRecentAuthors(current.summary.path, result.generation);
      await loadSelectedDiff();
    } catch (error) {
      if (opened?.summary.path === current.summary.path) {
        // R5：失败原因要留在提交区里（缺身份、钩子拒绝、索引锁、过期各自可辨），
        // 草稿与仍然有效的暂存都不动，通知条只是第二条渠道。
        commitError = handleMutationError(
          error,
          "本地提交",
          "草稿和已暂存内容都已保留，可以修改后重试。",
        ).message;
      }
    } finally {
      pending = null;
    }
  }

  async function commitAndPush() {
    const prepared = prepareCommit();
    if (!prepared) return;
    const { current, message } = prepared;
    const remote = isRemoteRepositoryKey(current.summary.path);
    const commitLabel = remote ? "远端提交" : "本地提交";
    pending = "commit-push";
    phaseNote = `正在创建${commitLabel}`;
    live = phaseNote;
    // 与「提交到本地」同源：新一次尝试开始就清掉上一次的行内原因。
    commitError = null;
    pushFailure = null;
    try {
      await flushDraft(current.summary.path);
      const optionsArgs: [] | [CommitOptions] = countActiveCommitOptions(commitOptions) > 0 ? [{ ...commitOptions }] : [];
      const result = await api.commitAndPush(current.summary.path, message, current.generation, nextId(), ...optionsArgs);
      if (opened?.summary.path !== current.summary.path) return;
      if (commitOptions.noVerify || commitOptions.allowEmpty) {
        commitOptions = { ...commitOptions, noVerify: false, allowEmpty: false };
      }
      draft = "";
      drafts.clear(current.summary.path);
      drafts.load(current.summary.path);
      opened = { ...opened, snapshot: result.snapshot, generation: result.generation, draft: "" };
      selected = selectionAfterEdit(result.snapshot.files, selected);
      selectedSet = [];
      syncIssue = result.pushUnconfirmed ? "write_pending" : null;
      pushRetry = result.retryPush;
      remotePushFailure = remote && !result.pushed ? { head: result.oid, branch: result.branch || null } : null;
      if (result.pushed) {
        pushFailure = null;
        phaseNote = result.summary;
        banner = null;
        live = result.summary;
      } else {
        const pushNext = result.pushUnconfirmed
          ? `${commitLabel} ${shortOid(result.oid)} 已完成。推送结果待确认，请重连核对。`
          : result.retryPush
            ? `${commitLabel} ${shortOid(result.oid)} 已完成，重试只推送，不会再次提交。`
            : `${commitLabel} ${shortOid(result.oid)} 已完成。`;
        pushFailureDetail = null;
        pushFailure = describeFailure(
          { code: "push_failed", message: result.pushError ?? "推送没有完成。" },
          "推送",
          pushNext,
        );
        // 推送失败只在提交区的推送行里说明一次（带「重试推送」与展开全文），不再同时弹一条通知。
        // 提交区不可见（从历史、文件等视图经命令面板触发）时改由一条通知说明，回到改动视图后收起。
        phaseNote = null;
        banner = null;
        live = pushFailure;
        surfacePushFailureOffChanges(
          describeFailure({ code: "push_failed", message: "推送没有完成。" }, "推送", pushNext),
          result.pushError ?? null,
        );
        void refreshActivityErrorCount(current.summary.path);
      }
      void probeMerge();
      void warmRecentAuthors(current.summary.path, result.generation);
      await loadSelectedDiff();
    } catch (error) {
      if (opened?.summary.path === current.summary.path) {
        const code = normalizeError(error).code;
        commitError = handleMutationError(
          error,
          commitLabel,
          code === "write_pending"
            ? "请重连核对当前提交回执。"
            : code === "push_pending"
              ? "请使用重试推送。"
              : "推送还没有开始；草稿和已暂存内容都已保留，可以重试。",
        ).message;
      }
    } finally {
      pending = null;
    }
  }

  async function retryPush() {
    const current = opened;
    if (!current || pending || reading) return;
    const remote = isRemoteRepositoryKey(current.summary.path);
    pending = "push";
    phaseNote = "正在重试推送，不会再次提交";
    live = phaseNote;
    try {
      if (remote && !api.remoteRepositoryState(current.summary.path)?.pushContinuation) {
        throw { code: "stale", message: "当前分支或提交与待推送记录不同，请先切回相应提交。" };
      }
      const outcome = remote
        ? await api.retryRemotePush(current.summary.path, current.generation)
        : {
            snapshot: current.snapshot.branch.upstream
              ? await api.pushBranch(current.summary.path, current.generation, nextId())
              : await api.publishBranch(current.summary.path, "", current.generation, nextId()),
            warning: null,
          };
      if (opened?.summary.path !== current.summary.path) return;
      applySnapshot(outcome.snapshot);
      syncIssue = null;
      pushRetry = false;
      pushFailure = null;
      phaseNote = outcome.warning ?? "推送已完成。没有再次创建提交。";
      banner = null;
      live = phaseNote;
    } catch (error) {
      if (opened?.summary.path === current.summary.path) {
        syncIssue = normalizeError(error).code;
        pushRetry = true;
        if (remote) {
          remotePushFailure = { head: current.snapshot.branch.headOid, branch: current.snapshot.branch.name };
        }
        phaseNote = null;
        const retryNext = normalizeError(error).code === "write_pending"
          ? "请重连核对当前推送回执。"
          : `${remote ? "远端提交" : "本地提交"}已保留；可以继续重试推送，不会再次提交。`;
        handleMutationError(error, "推送", retryNext, { quiet: true });
        const split = splitFailureDetail(normalizeError(error));
        pushFailure = describeFailure({ ...normalizeError(error), message: split.message }, "推送", retryNext);
        pushFailureDetail = split.detail;
        live = pushFailure;
        if (workspaceView !== "changes") {
          surfacePushFailureOffChanges(
            describeFailure({ ...normalizeError(error), message: split.message }, "推送", retryNext),
            split.detail,
          );
        }
      }
    } finally {
      pending = null;
    }
  }

  /** 有凭据时才多传一个参数：没有凭据的调用形状与以前完全一致。 */
  function credentialArgs(credential: HttpCredential | null | undefined): [] | [HttpCredential] {
    return credential ? [credential] : [];
  }

  /**
   * 同步时的就地登录（R5）：HTTP(S) 认证失败且带 authTarget 时弹出登录窗。
   * `retry` 用同一参数带凭据重试一次：再次被拒绝时返回那次失败（窗口保留并说明），
   * 成功或其他失败（已由原入口处理）返回 null，窗口关闭。SSH 失败没有 authTarget，不弹。
   */
  type SyncLoginRetry = (credential: HttpCredential) => Promise<AppFailure | null | undefined>;
  let syncLogin = $state<{
    target: AuthTarget;
    action: string;
    message: string;
    rejections: number;
    submitting: boolean;
    retry: SyncLoginRetry;
    /** 用户关闭登录窗、放弃重试时通知发起方（例如批量推送据此汇报已完成的部分）。 */
    onCancel?: () => void;
  } | null>(null);

  function offerSyncLogin(failure: AppFailure, action: string, retry: SyncLoginRetry, onCancel?: () => void): boolean {
    const target = failure.authTarget;
    if (failure.code !== "auth" || !target || syncLogin) return false;
    syncLogin = {
      target,
      action,
      message: `${target.scheme}://${target.host} 需要登录。输入用户名和密码（或访问令牌）后重试${action}。`,
      rejections: 0,
      submitting: false,
      retry,
      onCancel,
    };
    live = `${action}需要登录 ${target.host}`;
    return true;
  }

  async function submitSyncLogin(credential: HttpCredential) {
    const current = syncLogin;
    if (!current || current.submitting) return;
    syncLogin = { ...current, submitting: true };
    let rejected: AppFailure | null | undefined;
    try {
      rejected = await current.retry(credential);
    } catch (error) {
      rejected = normalizeError(error);
      if (rejected.code !== "auth") {
        syncLogin = null;
        showError(error);
        return;
      }
    }
    if (syncLogin?.retry !== current.retry) return;
    if (rejected?.code === "busy") {
      syncLogin = { ...current, message: rejected.message, submitting: false };
      return;
    }
    if (rejected && rejected.code === "auth") {
      const target = rejected.authTarget ?? current.target;
      const otherHost = target.scheme !== current.target.scheme || target.host !== current.target.host;
      syncLogin = {
        ...current,
        target,
        // 另一台主机（例如推送到多个远程）也要登录：已完成的部分不会重做，登录这台后继续。
        message: otherHost
          ? `${target.scheme}://${target.host} 也需要登录。输入这台主机的用户名和密码（或访问令牌）后继续${current.action}。`
          : rejected.message,
        rejections: current.rejections + 1,
        submitting: false,
      };
      return;
    }
    syncLogin = null;
  }

  /** 就地登录成功且选择保存时，如实转述凭据助手的保存结果（后端没给说明时不猜测）。 */
  function noteCredentialSaved(credential: HttpCredential | null | undefined, note: string | null | undefined) {
    if (!credential?.remember) return;
    notice(note || "没有拿到凭据助手的保存结果，无法确认凭据是否已保存；之后如仍需输入请检查 Git 凭据助手配置。");
  }

  const SYNC_LOGIN_ACTION: Record<string, string> = {
    fetch: "获取更新",
    pull: "快进拉取",
    push: "推送",
    publish: "发布分支",
    submodule: "初始化子模块",
  };

  /*
   * 子模块（R13）：监听正常时每个仓库代次只读一次，已知为空则等 HEAD 变化或出现子模块改动行。
   * 监听降级时，即使代次没有推进，工作区刷新也会重新读取。
   */
  let submodules = $state.raw<SubmoduleEntry[]>([]);
  let submoduleRead: { path: string; generation: number; headOid: string | null; empty: boolean; pending: boolean } | null = null;
  let submoduleConfirm = $state<{ paths: string[] } | null>(null);

  async function loadSubmodules(path: string, generation: number, headOid: string | null, watchDegraded: boolean) {
    const previous = submoduleRead;
    if (previous?.path === path && previous.generation === generation && previous.headOid === headOid && (previous.pending || !watchDegraded)) return;
    const read = { path, generation, headOid, empty: false, pending: true };
    submoduleRead = read;
    const isCurrent = () => submoduleRead === read && opened?.summary.path === path &&
      opened.generation === generation && opened.snapshot.branch.headOid === headOid;
    try {
      const list = await api.submoduleList(path, generation, nextId());
      if (!isCurrent()) return;
      submodules = list.entries;
      read.empty = list.entries.length === 0;
    } catch {
      // 读不到（旧远端组件、.gitmodules 配置不全、代次已变）：不显示子模块入口，不打断其他操作。
      if (!isCurrent()) return;
      submodules = [];
    } finally {
      read.pending = false;
    }
  }

  $effect(() => {
    const current = opened;
    if (!current) {
      submodules = [];
      submoduleRead = null;
      return;
    }
    const path = current.summary.path;
    const generation = current.generation;
    const headOid = current.snapshot.branch.headOid;
    const hasRow = current.snapshot.files.some((file) => file.submodule);
    const watchDegraded = degraded;
    untrack(() => {
      const read = submoduleRead;
      if (read?.path !== path) submodules = [];
      if (watchDegraded || !read?.empty || read.path !== path || read.headOid !== headOid || hasRow) {
        void loadSubmodules(path, generation, headOid, watchDegraded);
      }
    });
  });

  /** 初始化/更新前先说明影响：确认窗口列出子模块，并写明不会覆盖子模块内的未提交修改。 */
  function requestSubmoduleUpdate(paths: string[]) {
    if (!opened || paths.length === 0) return;
    if (pending !== null || reading) {
      notice(BUSY_REASON);
      return;
    }
    submoduleConfirm = { paths: [...paths] };
  }

  async function confirmSubmoduleUpdate() {
    const request = submoduleConfirm;
    submoduleConfirm = null;
    if (!request) return;
    const paths = request.paths;
    await runSync(
      "submodule",
      (path, generation, credential) => api.submoduleUpdate(path, paths, generation, nextId(), ...credentialArgs(credential)),
      { live: `正在初始化或更新 ${paths.length} 个子模块`, done: "子模块已检出仓库记录的提交。" },
    );
  }

  /** 把子模块作为独立仓库打开：本机拼出子目录，SSH 远端保持同一台主机。 */
  function openSubmodule(relative: string) {
    const current = opened;
    if (!current) return;
    const target = submoduleRepositoryPath(current.summary.path, relative);
    if (!target) {
      notice("无法确定子模块的位置，没有打开。");
      return;
    }
    void openRecent(target);
  }

  /**
   * 后台自动获取（R1）：不占用 pending、不显示进行中，结果只用来刷新状态；
   * 失败由调度器记在同步按钮上，不弹通知、不弹登录（background 获取不带凭据）。
   */
  const autoFetch = new AutoFetchScheduler({
    // SSH 远端断线或重连期间跳过本轮：获取注定失败，只会在同步按钮上留下噪声。
    canRun: () =>
      opened !== null && pending === null && !reading && !syncLogin && !(remoteKey !== null && remoteRepoState?.connected === false),
    run: backgroundFetch,
  });

  async function backgroundFetch(): Promise<"fetched" | "skipped"> {
    const current = opened;
    if (!current) return "skipped";
    const path = current.summary.path;
    const snapshot = await api.fetchRemote(path, current.generation, nextId(), null, { background: true });
    if (opened?.summary.path === path && snapshot.generation >= opened.generation) {
      applySnapshot(snapshot);
      if (syncIssue !== "write_pending" && syncIssue !== "pull_unverified") syncIssue = null;
      void refreshBranchTracking();
    }
    return "fetched";
  }

  $effect(() => {
    const minutes = autoFetchMinutes;
    untrack(() => autoFetch.configure(minutes));
  });

  $effect(() => {
    const repo = opened?.summary.path ?? null;
    untrack(() => autoFetch.setRepo(repo));
  });

  async function runSync(
    name: string,
    action: (path: string, generation: number, credential: HttpCredential | null) => Promise<StatusSnapshot>,
    labels?: { live: string; done: string },
    credential: HttpCredential | null = null,
  ): Promise<AppFailure | null> {
    // 后台获取在途时的让行由 api 层统一处理（本地取消后等待、远端等待，代次随之更新）。
    const current = opened;
    if (!current || pending || reading) {
      // 登录窗的重试撞上其他操作：没有发出请求，窗口保留让用户稍后再提交。
      return credential ? { code: "busy", message: "另一项操作正在进行，这次没有重试。请稍后再提交。" } : null;
    }
    pending = name;
    syncCancelling = false;
    live = labels?.live ?? (
      name === "fetch"
        ? "正在检查远程"
        : name === "pull"
          ? "正在快进拉取"
          : name === "publish"
            ? "正在发布分支"
            : name === "associate"
              ? "正在关联上游，不会推送"
                : "正在推送");
    try {
      const snapshot = await action(current.summary.path, current.generation, credential);
      if (opened?.summary.path !== current.summary.path) return null;
      applySnapshot(snapshot);
      void refreshBranchTracking();
      banner = null;
      if (name === "push" || name === "publish") {
        pushRetry = false;
        pushFailure = null;
        pushRejectedFor = null;
        forceBanner = null;
      }
      syncIssue = null;
      autoFetch.noteSuccess(name === "fetch" || name === "pull");
      phaseNote = labels?.done ?? (
        name === "fetch"
          ? "远程检查已完成，工作区文件没有因为检查而改变。"
          : name === "pull"
            ? "快进拉取已完成，文件和同步状态已刷新。"
            : name === "publish"
              ? "分支已发布并关联上游。"
              : name === "associate"
                ? "已关联上游。这一步没有推送。"
                : "推送已完成，没有强行推送。");
      live = phaseNote;
      noteCredentialSaved(credential, snapshot.credentialNote);
    } catch (error) {
      if (opened?.summary.path === current.summary.path) {
        if (name === "pull" && openDivergedPull(current, error)) return null;
        const failure = normalizeError(error);
        if (failure.code === "cancelled" && syncCancelling) {
          if (failure.generation !== undefined) adoptGeneration(failure.generation);
          notice(failure.message);
          void refresh();
          return null;
        }
        syncIssue = failure.code;
        const loginAction = SYNC_LOGIN_ACTION[name];
        if (loginAction && failure.code === "auth" && failure.authTarget) {
          if (failure.generation !== undefined) adoptGeneration(failure.generation);
          // 带着凭据仍被拒绝：交回登录窗就地说明，表单保留。
          if (credential) return failure;
          if (offerSyncLogin(failure, loginAction, (next) => runSync(name, action, labels, next))) return null;
        }
        const context = SYNC_FAILURE[name];
        const next = remoteKey && failure.code === "write_pending"
          ? "重新连接或重新打开仓库后会核对远端回执。"
          : remoteKey && name === "associate" && failure.message === remoteRepoState?.recoveryNotice
            ? "可在分支列表选择已获取的上游，或发布尚不存在的远程分支。"
            : remoteKey && failure.message === remoteRepoState?.recoveryNotice
              ? "请核对 Git 状态后再处理剩余操作。"
              : context?.next;
        const described = handleMutationError(failure, context?.stage, next);
        if (name === "push" && failure.code === "push_rejected") {
          // 推送被拒：提示里给出「强制推送（安全）…」，同步菜单与命令面板同时出现这一入口。
          pushRejectedFor = current.summary.path;
          forceBanner = described.message;
        }
      }
    } finally {
      pending = null;
      syncCancelling = false;
    }
    return null;
  }

  /** 远程操作卡在网络或凭据上时由用户停下：只停这个仓库的远程命令，结果按刷新后的实际状态显示。 */
  function cancelSync() {
    const current = opened;
    if (!current || !pending || !REMOTE_PENDING.has(pending) || syncCancelling) return;
    syncCancelling = true;
    live = "正在取消远程操作";
    void api.cancelRemote(current.summary.path).catch((error: unknown) => {
      syncCancelling = false;
      showError(error);
    });
  }

  /** 同步菜单打开时读一次远程列表：有多个远程时提供「推送到其他远程」。 */
  async function loadRemoteNames() {
    const current = opened;
    // 写入或读取进行中不额外发读取：菜单此时也不可操作，锁释放后再打开会读到最新列表。
    if (!current || pending || reading || remoteNamesFor === current.summary.path) return;
    try {
      const result = await api.remoteState(current.summary.path, current.generation, nextId());
      if (opened?.summary.path !== current.summary.path) return;
      remoteNames = result.remotes.map((remote) => remote.name);
      remoteNamesFor = current.summary.path;
      currentRemoteUrls = extractRemoteUrls(result.remotes ?? []);
      currentRemoteUrlsFor = current.summary.path;
    } catch {
      // 读不到远程不影响常规推送；菜单只是不显示额外的远程。
    }
  }

  /** 推送到指定远程的同名分支；不改上游。 */
  function pushTo(remote: string) {
    void runSync("push", (path, generation, credential) => api.pushToRemote(path, remote, generation, nextId(), ...credentialArgs(credential)), {
      live: `正在推送到 ${remote}`,
      done: `已推送到 ${remote}，没有强行推送，上游保持不变。`,
    });
  }

  /** 依次推送到全部远程：先推上游（没有上游时发布到默认远程），再推其他远程；任一失败即停下并说明。 */
  function pushToAll() {
    const names = [...remoteNames];
    const upstreamRemote = opened?.snapshot.branch.upstream?.split("/")[0] ?? null;
    const order = upstreamRemote ? [upstreamRemote, ...names.filter((name) => name !== upstreamRemote)] : names;
    // 已推送成功的远程：登录后重试只继续剩下的远程，不同主机分别登录也不会来回循环。
    const pushed = new Set<string>();
    void runSync(
      "push",
      async (path, generation, credential) => {
        let snapshot: StatusSnapshot | null = null;
        let current = generation;
        for (const remote of order) {
          if (pushed.has(remote)) continue;
          if (snapshot) live = `正在推送到 ${remote}`;
          snapshot = remote === upstreamRemote
            ? await api.pushBranch(path, current, nextId(), ...credentialArgs(credential))
            : await api.pushToRemote(path, remote, current, nextId(), ...credentialArgs(credential));
          current = snapshot.generation;
          pushed.add(remote);
        }
        if (!snapshot) throw { code: "nothing_to_push", message: "全部远程都已推送。" };
        return snapshot;
      },
      { live: `正在推送到全部 ${names.length} 个远程`, done: `已推送到 ${names.join("、")}，没有强行推送。` },
    );
  }

  /** 分叉时不把快进失败当成终点：打开现有合并界面选择方式，当前分支先不动。 */
  function openDivergedPull(current: OpenedRepository, error: unknown): boolean {
    const failure = normalizeError(error);
    const branch = current.snapshot.branch;
    if (failure.code !== "diverged" || branch.detached || branch.unborn || !branch.name || !branch.upstream) return false;
    if (failure.generation !== undefined) adoptGeneration(failure.generation);
    syncIssue = "diverged";
    mergeSource = branch.upstream;
    mergeTarget = branch.name;
    mergeMode = pullIntegration;
    banner = null;
    phaseNote = "本地和上游都有新提交，当前分支还没有移动。请选择合并或变基。";
    live = phaseNote;
    openTask("merge");
    divergedPull = { upstream: branch.upstream, branch: branch.name, preferred: pullIntegration };
    return true;
  }

  function openForcePush() {
    if (!opened || !forcePushAvailable || pending) return;
    banner = null;
    forceBanner = null;
    openTask("forcePush");
  }

  function forcePushDone(snapshot: StatusSnapshot) {
    closeTask();
    applySnapshot(snapshot);
    syncIssue = null;
    void refreshBranchTracking();
    if (snapshot.credentialNote) notice(snapshot.credentialNote);
    pushRejectedFor = null;
    forceBanner = null;
    pushRetry = false;
    pushFailure = null;
    banner = null;
    phaseNote = "已安全强制推送：远程已更新为本地提交。";
    live = phaseNote;
  }

  /** 操作记录恢复完成：只移动了当前分支（reset --keep），没有推送。 */
  function reflogDone(result: ReflogRestoreResult) {
    closeTask();
    mergeSnapshot(result.snapshot);
    void refreshBranchTracking();
    phaseNote = `已把 ${result.branch} 恢复到 ${shortOid(result.headOid)}，没有推送。可在操作记录里再恢复回 ${shortOid(result.previousHead)}。`;
    live = phaseNote;
  }

  /** 历史右键「从这里交互式变基…」：所选提交是第一行，起点是它的父提交。 */
  function openInteractiveRebase(commit: HistoryCommit) {
    const base = commit.parents[0];
    if (!opened || !base) return;
    openTask("interactiveRebase");
    if (taskModal === "interactiveRebase") rebaseBase = base;
  }

  /** 交互式变基结束：完成时提示；停在冲突上时交给现有合并界面继续或中止。不推送。 */
  function interactiveRebaseDone(result: InteractiveRebaseResult) {
    closeTask();
    mergeSnapshot(result.snapshot);
    void refreshBranchTracking();
    phaseNote = result.note;
    live = phaseNote;
    if (result.completed) {
      void probeMerge();
    } else {
      openTask("merge");
    }
  }

  /** 同步菜单展开待推送列表时读一次「未推送」范围；同一代次不重复读。 */
  async function loadPendingPush() {
    const current = opened;
    if (!current) return;
    const repo = current.summary.path;
    if (pendingPush && pendingPush.repo === repo && pendingPush.generation === current.generation && !pendingPush.error) return;
    pendingPush = { repo, generation: current.generation, commits: [], truncated: false, loading: true, error: null };
    try {
      const page = await api.historyPage(repo, "", 0, current.generation, nextId(), { scope: "unpushed" });
      if (opened?.summary.path !== repo || pendingPush?.repo !== repo) return;
      pendingPush = { repo, generation: current.generation, commits: page.commits, truncated: page.hasMore, loading: false, error: null };
    } catch (error) {
      if (opened?.summary.path !== repo) return;
      pendingPush = { repo, generation: current.generation, commits: [], truncated: false, loading: false, error: normalizeError(error).message };
    }
  }

  async function addRepo() {
    await addExistingRepository();
  }

  /** Tauri 的拖放坐标是相对 webview 的物理像素，换成 CSS 像素才能和元素位置比较。 */
  function dropPoint(position: { x: number; y: number } | undefined): { x: number; y: number } | null {
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
    const ratio = window.devicePixelRatio || 1;
    return { x: position.x / ratio, y: position.y / ratio };
  }

  /** 有对话框或命令面板盖着时终端不可见也不可操作，不接收拖入。 */
  function terminalDropAllowed(): boolean {
    return repositoryVisible && terminalOpen && !taskModal && !cloneOpen && !dependencyOpen && !confirmPath && !paletteOpen && openModalCount() === 0;
  }

  function dragOverTerminal(position: { x: number; y: number } | undefined): boolean {
    const point = dropPoint(position);
    if (!point || !terminalDropAllowed()) {
      terminalPanel?.dragEnd();
      return false;
    }
    return terminalPanel?.dragOver(point.x, point.y) ?? false;
  }

  async function dropRepository(paths: string[]) {
    draggingRepository = false;
    if (writeLocked) {
      notice(switchBlockedReason(commandState));
      return;
    }
    if (taskModal || cloneOpen || dependencyOpen || confirmPath || paletteOpen || openModalCount() > 0) {
      notice("请先关闭当前对话框，再拖入仓库文件夹。");
      return;
    }
    if (paths.length !== 1) {
      notice("请一次拖入一个仓库文件夹。");
      return;
    }
    await addExistingRepository(paths[0]);
  }

  async function addExistingRepository(droppedPath?: string) {
    if (pending || reading) return;
    pending = "add";
    live = droppedPath ? "正在读取仓库状态" : "正在选择目录";
    try {
      const path = droppedPath ?? await pickDirectory("添加已有仓库");
      if (!path) return;
      if (!(await confirmEditorLeave("打开另一个仓库"))) return;
      if ((await flushDraft(drafts.path)) === false) return;
      live = "正在读取仓库状态";
      // 和切换最近仓库同一条路径：先停掉当前仓库还在排队的只读请求（历史分页、文件树、
      // 大小统计……）。读取并发有上限，不停掉的话新仓库的状态读取要排在它们后面，打开会很慢。
      await api.cancelReads().catch(() => undefined);
      const openedRepo = await api.addRepository(path, nextId());
      banner = null;
      rememberOpened(openedRepo);
    } catch (error) {
      showError(error);
    } finally {
      pending = null;
    }
  }

  async function chooseCreate() {
    if (pending || reading) return;
    if (!(await confirmEditorLeave("新建并打开仓库"))) return;
    const path = await pickDirectory("选择要新建仓库的目录");
    if (!path) return;
    confirmPath = path;
  }

  async function confirmCreate() {
    const path = confirmPath;
    if (!path || pending || reading) return;
    confirmPath = null;
    pending = "create";
    live = "正在初始化仓库";
    try {
      const openedRepo = await api.createRepository(path, nextId());
      banner = null;
      rememberOpened(openedRepo);
    } catch (error) {
      showError(error);
    } finally {
      pending = null;
    }
  }

  /** 审查链接的到达序号：后到的新链接优先，旧的打开结果不再抢来源。 */
  let clioraLinkSerial = 0;
  let clioraLinkQueue = Promise.resolve();
  let clioraSourcesNotice = $state("");

  /**
   * 入站 `twiglane://workspace?v=2&file=<abs-path>&repository=<member-uuid>`（更新版本沿用同一契约）：只请求预览并带上
   * 来源仓库，绝不自动关联或执行 Git。交给 ProjectManager 后立即清除父层意图，
   * 关闭或关联后再重开不会复现旧预览；已关联的项目由它直接续接来源仓库。
   */
  async function handleWorkspaceLink(url: string) {
    try {
      const observed = await api.workspacePreviewLink(url);
      closeSwitcher(false);
      projectInitialPreview = observed;
      projectManagerOpen = true;
      void loadProjects();
      live = observed.attached
        ? `已定位项目 ${observed.manifest.name} 的来源仓库`
        : `已预览项目清单 ${observed.manifest.name}`;
    } catch (error) {
      live = "项目清单链接无效，未修改任何项目或仓库。";
      showError(error);
    }
  }

  /**
   * 跳转附带的当前主机同步：本版本只有 helper 级入口（--host-sync-v1），应用内接收
   * 接线延后到 T6。会话引用仍然解析并保留，但必须如实说明本版本不会改动本机配置或密码，
   * 也不能假称已经同步。
   */
  function announceHostSyncHint(hasSession: boolean) {
    if (!hasSession) return;
    notice(
      "本次跳转带有主机同步会话；本版本还没有应用内的同步接收，本机主机配置与密码不会被改动。" +
        "需要同步密码时请在终端执行 --host-sync-v1 confirm <sessionRef>，或在 T6 界面确认。",
    );
  }

  /*
   * 远端仓库在主窗口打开（T6）：
   * - 主机列表只读，来自主机簿；路径必须由用户给出或来自已校验的审查来源。
   * - 组件安装需要显式确认，未确认不传输任何字节。
   * - 任何失败都留在当前界面，绝不静默改用本机仓库。
   */
  function remoteProgressLabel(value: RemoteConnectionProgress): string {
    if (value.phase === "connecting") return "正在连接主机…";
    if (value.phase === "verifying") return "正在核对远端组件…";
    if (value.phase === "reading") return "正在读取仓库状态…";
    if (value.phase === "provisioning") return remotePickerAction === "clone" ? "正在 SSH 主机上克隆仓库…" : "正在 SSH 主机上创建仓库…";
    if (value.phase === "opening") return "正在打开远端工作树…";
    if (value.totalBytes && value.sentBytes !== undefined) {
      const size = `${formatBytes(value.sentBytes)} / ${formatBytes(value.totalBytes)}`;
      return value.sentBytes >= value.totalBytes
        ? `已发送 ${size}，等待远端确认安装…`
        : `正在传输远端组件 ${Math.floor(100 * value.sentBytes / value.totalBytes)}% · 已发送 ${size}`;
    }
    return "正在传输并安装远端组件…";
  }

  const remoteTarget = $derived(remotePickerTargets.find((item) => item.targetId === remoteTargetId) ?? null);
  const remoteOpenPath = $derived(normalizeRemotePath(remotePath));
  const remoteOpenReason = $derived(
    remotePickerBusy ? "正在读取主机或连接远端。" :
    remoteReviewSource && !remoteTargetId ? "请从 Cliora 重新发起远端审查。" :
    !remoteReviewSource && !remoteTarget ? "请选择一台 SSH 主机。" :
    !remoteReviewSource && remoteTarget?.unavailableReason ? remoteTarget.unavailableReason :
    remoteOpenPath === null ? "请输入远端绝对路径。" :
    // 新建：以 / 结尾（含远端根目录 /）表示只选了父目录，还要输入新仓库的目录名。
    remotePickerAction === "create" && remoteCreatePathReason(remotePath) ? remoteCreatePathReason(remotePath) :
    remotePickerAction === "clone" && !remoteCloneUrl.trim() ? "请输入克隆地址。" :
    remotePickerAction === "clone" && remoteCloneAuth && (!remoteCloneUser.trim() || !remoteClonePassword)
      ? "请填写 HTTP 用户名和密码或令牌。" : "",
  );

  function clearRemoteCloneFields() {
    remoteCloneUrl = "";
    remoteCloneName = "";
    remoteCloneAuth = false;
    remoteCloneUser = "";
    remoteClonePassword = "";
    remoteCloneRemember = false;
  }

  /** 连接期间可以取消，除非远端创建/克隆已经开始或已在交接会话。 */
  const remoteCancelBlocked = $derived(
    remoteOpenController === null ? "正在准备连接，完成后才能取消" :
    remotePhase === "provisioning" ? (remotePickerAction === "clone" ? "请使用克隆任务的取消按钮" : "远端创建已开始，完成后才能关闭") :
    remoteOpenAttempt?.clone && (remotePhase === "opening" || remotePhase === "reading") ? "克隆已完成，正在打开仓库" :
    remoteAdopting ? "正在切换到这个远端仓库，无法取消" : "",
  );

  function cancelRemoteOpen() {
    if (!remotePickerBusy || remoteCancelBlocked) return;
    remoteOpenController?.abort();
  }

  function continueRemoteCloneInBackground() {
    if (!remoteOpenAttempt || !remoteCloneCanDetach) return;
    remoteOpenAttempt.background = true;
    if (remoteOpenAttempt.clone) remoteOpenAttempt.clone.background = true;
    remoteOpenAttempt = null;
    remoteCloneCanDetach = false;
    remotePickerOpen = false;
    remoteBrowsing = false;
    remotePickerBusy = false;
    remotePickerError = null;
    remoteFailure = null;
    remoteInstall = null;
    remoteProgress = null;
    clearRemoteCloneFields();
  }

  function remoteProvision(): RemoteProvision | undefined {
    if (remotePickerAction === "create") return { kind: "create" };
    if (remotePickerAction !== "clone") return undefined;
    return {
      kind: "clone",
      url: remoteCloneUrl.trim(),
      name: remoteCloneName.trim(),
      ...(remoteCloneAuth ? {
        credential: { username: remoteCloneUser.trim(), password: remoteClonePassword, remember: remoteCloneRemember },
      } : {}),
    };
  }

  function provisionSelection(hostId: string, revision: string, path: string, operation: RemoteProvision): string {
    return JSON.stringify([hostId, revision, path, operation.kind, ...(operation.kind === "clone" ? [operation.url, operation.name] : [])]);
  }

  const currentProvisionPending = $derived.by(() => {
    const operation = remoteProvision();
    const target = remoteTarget;
    const path = remoteOpenPath;
    if (!remoteProvisionPending || !operation || !target || path === null) return null;
    return remoteProvisionPending.key === provisionSelection(target.targetId, target.targetRevision, path, operation)
      ? remoteProvisionPending.operationId : null;
  });

  async function openRemotePicker(prefill?: { hostId: string; path: string; projectHostId: string }) {
    closeSwitcher(false);
    remoteReviewSource = null;
    remotePickerOpen = true;
    remotePickerError = null;
    remoteFailure = null;
    remoteProgress = null;
    remoteInstall = null;
    remoteProvisionPending = null;
    remoteTargetId = prefill?.hostId ?? "";
    remotePath = prefill?.path ?? "";
    remoteBrowsing = false;
    remotePickerAction = "open";
    remotePickerProjectHostId = prefill?.projectHostId ?? null;
    clearRemoteCloneFields();
    await loadRemoteTargets();
  }

  async function loadRemoteTargets() {
    remotePickerBusy = true;
    try {
      const targets = await api.remoteTargets();
      remotePickerTargets = Array.isArray(targets) ? targets : [];
      if (!remoteTargetId) {
        const first = targets.find((item) => !item.unavailableReason);
        remoteTargetId = first?.targetId ?? "";
        if (!remotePath) remotePath = first?.defaultPath ?? "";
      }
    } catch (error) {
      remoteFailure = null;
      remotePickerError = normalizeError(error).message;
    } finally {
      remotePickerBusy = false;
    }
  }

  interface RemoteOpenSpec {
    hostId: string;
    hostRevision: string;
    path: string;
    reviewId: string | null;
    source: RemoteReviewSource | null;
    provision?: RemoteProvision;
    replacePendingProvision?: string;
    checkPendingProvision?: string;
    projectHostId?: string;
  }

  // 同一克隆的回执只能结算一次。匹配键仅在内存中使用，不包含 HTTP 凭据。
  const remoteCloneSelections = new WeakMap<CloneTask, string>();
  const remoteCloneOperations = new WeakMap<CloneTask, string>();

  function startRemoteCloneTask(id: string, host: string, spec: RemoteOpenSpec) {
    const task = cloneTasks.start(id, host, spec.path, api);
    if (spec.provision?.kind === "clone") {
      remoteCloneSelections.set(task, provisionSelection(spec.hostId, spec.hostRevision, spec.path, spec.provision));
      if (spec.checkPendingProvision) remoteCloneOperations.set(task, spec.checkPendingProvision);
    }
    return task;
  }

  function showExistingClone(spec: RemoteOpenSpec) {
    if (spec.provision?.kind !== "clone") return false;
    const key = provisionSelection(spec.hostId, spec.hostRevision, spec.path, spec.provision);
    const existing = cloneTasks.visible.find((task) =>
      (!task.outcome || task.outcome === "pending") && remoteCloneSelections.get(task) === key);
    if (!existing) return false;
    void closeRemotePicker();
    cloneListOpen = true;
    notice(existing.outcome === "pending" ? "已有同一克隆任务，请重连核对原任务。" : "这个克隆任务正在运行。");
    return true;
  }

  /** 重连仅查询原操作，不接管当前仓库。保留可重试的入口直到得到明确结果。 */
  function checkRemoteClone(previous: CloneTask, spec: RemoteOpenSpec) {
    return async () => {
      if (!previous.check || !spec.checkPendingProvision || spec.provision?.kind !== "clone") return;
      previous.check = null;
      let current = previous;
      try {
        const result = await api.openRemoteRepository(
          { kind: "ssh", hostId: spec.hostId, hostRevision: spec.hostRevision, path: spec.path },
          {
            provision: spec.provision,
            checkPendingProvision: spec.checkPendingProvision,
            projectHostId: spec.projectHostId,
            keepBackground: () => true,
            onCloneTask: (taskId) => {
              current = startRemoteCloneTask(taskId, previous.host, spec);
              current.background = true;
              cloneTasks.remove(previous);
            },
          },
        );
        if (result.kind === "background") {
          recent = [{
            name: repositoryBaseName(result.path), path: result.key, openedAtMs: Date.now(),
            host: result.host, remotePath: result.path, projectHostId: result.projectHostId,
          }, ...recent.filter((repo) => repo.path !== result.key)];
          current.finish("completed", result.preferencesWarning ?? "", result.key);
          return;
        }
        current.finish("pending", result.kind === "provision_pending" ? result.message : "请先核对远端组件，再重试。");
      } catch (error) {
        const { code, message } = normalizeError(error);
        if (code === "clone_confirmed_cancelled" || code === "clone_confirmed_failed" || code === "clone_open") {
          current.fail(code === "clone_confirmed_cancelled" ? "cancelled" : code, message);
          return;
        }
        current.finish("pending", message);
      }
      current.check = checkRemoteClone(current, spec);
    };
  }

  /** 打开远端仓库并把结果交给主窗口；安装待确认时停在选择层，不假装已打开。 */
  async function attemptRemoteOpen(
    spec: RemoteOpenSpec,
    options: { allowInstall?: boolean; installConfirmation?: string | null; prepare?: () => Promise<boolean> } = {},
  ): Promise<boolean> {
    if (adoptingRemoteRead || (options.allowInstall && showExistingClone(spec))) return false;
    if (remoteRead) {
      readSerial += 1;
      remoteRead.controller.abort();
      remoteRead = null;
      openingPath = null;
      reading = false;
    }
    const attempt: NonNullable<typeof remoteOpenAttempt> = { background: false, started: performance.now() };
    const controller = new AbortController();
    remoteOpenAttempt = attempt;
    remotePickerBusy = true;
    remotePickerError = null;
    remoteFailure = null;
    remoteAdopting = false;
    remoteOpenController = null;
    remotePhase = null;
    remotePhaseList = remoteOpenPhases({ install: options.allowInstall === true, provision: Boolean(spec.provision) });
    remoteProgress = options.prepare ? "正在准备连接…" : "正在连接主机…";
    remoteCloneCanDetach = false;
    try {
      if (options.prepare && !(await options.prepare())) return false;
      remoteProgress = "正在连接主机…";
      remotePhase = "connecting";
      remoteOpenController = controller;
      const outcome = await api.openRemoteRepository(
        { kind: "ssh", hostId: spec.hostId, hostRevision: spec.hostRevision, path: spec.path },
        {
          ...(spec.reviewId ? { reviewId: spec.reviewId } : {}),
          // 审查来源带基线时一起发送：后端按 baseline 相等判定这次打开是不是那条审查。
          ...(spec.source?.baseline ? { baseline: spec.source.baseline } : {}),
          ...(spec.provision ? { provision: spec.provision } : {}),
          ...(spec.replacePendingProvision ? { replacePendingProvision: spec.replacePendingProvision } : {}),
          ...(spec.checkPendingProvision ? { checkPendingProvision: spec.checkPendingProvision } : {}),
          ...(spec.provision?.kind === "clone" ? {
            onCloneTask: (taskId: string) => {
              attempt.clone = startRemoteCloneTask(taskId, remoteTarget?.name || spec.hostId, spec);
            },
            keepBackground: () => {
              if (remoteOpenAttempt === attempt) remoteCloneCanDetach = false;
              return attempt.background || Boolean(attempt.clone?.cancelRequested);
            },
          } : {}),
          ...(spec.projectHostId ? { projectHostId: spec.projectHostId } : {}),
          // 安装始终显式：缺省为 false，只有用户确认后的那一次请求才是 true。
          allowInstall: options.allowInstall === true,
          ...(options.installConfirmation ? { installConfirmation: options.installConfirmation } : {}),
          signal: controller.signal,
          onAdopting: () => {
            if (remoteOpenAttempt === attempt) remoteAdopting = true;
          },
          onProgress: (value) => {
            if (remoteOpenAttempt !== attempt) return;
            // 各阶段的 UI 仍由原请求决定，进度轮询只更新克隆细节。
            if (spec.source && value.hostName) remoteReviewHostName = value.hostName;
            remoteProgress = remoteProgressLabel(value);
            remotePhase = value.phase;
            if (value.phase === "installing" && !remotePhaseList.includes("installing")) {
              remotePhaseList = remoteOpenPhases({ install: true, provision: Boolean(spec.provision) });
            }
            remoteCloneCanDetach = spec.provision?.kind === "clone" && value.phase === "provisioning";
          },
        },
      );
      if (outcome.kind === "install_required") {
        remoteInstall = {
          version: outcome.version, size: outcome.size, confirmationId: outcome.confirmationId,
          replacePendingProvision: spec.replacePendingProvision,
        };
        return false;
      }
      if (outcome.kind === "provision_pending") {
        if (attempt.clone && spec.provision?.kind === "clone") {
          const task = attempt.clone;
          // 配置版本改变后只能由后端核实账号和目标。使用新连接的信息接续同一操作。
          const previous = cloneTasks.visible.find((item) =>
            item !== task && remoteCloneOperations.get(item) === outcome.operationId);
          // 另一连接可能还在握手，或已在这份回执到达前完成。保留原核对请求及其结果。
          if (previous && (previous.outcome !== "pending" || !previous.check)) {
            cloneTasks.remove(task);
            if (remoteOpenAttempt === attempt) {
              remotePickerOpen = false;
              clearRemoteCloneFields();
              cloneListOpen = true;
            }
            return false;
          }
          if (previous) cloneTasks.remove(previous);
          remoteCloneOperations.set(task, outcome.operationId);
          task.finish("pending", outcome.message);
          task.background = true;
          // 只保留核对需要的原始目标和操作号。重连不保存、不重发认证信息。
          const { url, name } = spec.provision;
          task.check = checkRemoteClone(task, {
            hostId: spec.hostId, hostRevision: spec.hostRevision, path: spec.path,
            projectHostId: spec.projectHostId, reviewId: null, source: null,
            provision: { kind: "clone", url, name }, checkPendingProvision: outcome.operationId,
          });
          if (remoteOpenAttempt === attempt) {
            remotePickerOpen = false;
            clearRemoteCloneFields();
            if (previous) cloneListOpen = true;
          }
          notice("克隆结果待核对，可从状态栏的克隆任务重连。", "warn");
        } else if (attempt.background) notice(outcome.message, "warn");
        else if (remoteOpenAttempt === attempt && spec.provision) {
          remoteInstall = null;
          remotePickerError = outcome.message;
          remoteProvisionPending = {
            key: provisionSelection(spec.hostId, spec.hostRevision, spec.path, spec.provision),
            operationId: outcome.operationId,
          };
        }
        return false;
      }
      if (outcome.kind === "background") {
        if (attempt.clone) {
          attempt.clone.background = true;
          attempt.clone.finish("completed", attempt.clone.cancelRequested ? "取消前已克隆完成，仓库未自动切换。" : "", outcome.key);
          if (remoteOpenAttempt === attempt) {
            remotePickerOpen = false;
            clearRemoteCloneFields();
          }
        }
        recent = [
          {
            name: repositoryBaseName(outcome.path),
            path: outcome.key,
            openedAtMs: Date.now(),
            host: outcome.host,
            remotePath: outcome.path,
            projectHostId: outcome.projectHostId,
          },
          ...recent.filter((repo) => repo.path !== outcome.key),
        ];
        const warning = outcome.credentialNote || outcome.preferencesWarning;
        const message = "已克隆 " + outcome.host + "：" + outcome.path;
        notice(warning ? message + "。" + warning : message, warning ? "warn" : "ok");
        return true;
      }
      remoteInstall = null;
      remoteProvisionPending = null;
      remotePickerOpen = false;
      remoteBrowsing = false;
      remotePickerError = null;
      clearRemoteCloneFields();
      remoteReviewSource = spec.source;
      banner = null;
      rememberOpened(outcome.repository);
      projectManagerOpen = false;
      if (spec.source) openTaskReview(spec.source.baseline);
      live = "已打开远端仓库 " + outcome.host + "：" + outcome.path;
      if (outcome.pending) {
        notice("上一次远端操作的结果还没有核对：写入保持禁用，重新打开这个远端仓库可核对原操作。");
      } else if (outcome.credentialNote) {
        notice(outcome.credentialNote);
      } else if (outcome.preferencesWarning) {
        notice(outcome.preferencesWarning);
      }
      return true;
    } catch (error) {
      const { code, message } = normalizeError(error);
      attempt.clone?.fail(code, message);
      if (attempt.background) notice(message, "warn");
      else if (remoteOpenAttempt === attempt && controller.signal.aborted && code === "cancelled" && spec.provision?.kind !== "clone") {
        // 用户取消：后端已终止这次连接并关闭未完成的会话，当前仓库保持不变。
        remotePickerError = "已取消连接，当前仓库保持不变。";
      } else if (remoteOpenAttempt === attempt) {
        remotePickerError = message;
        const phase = remotePhase ?? "connecting";
        remoteFailure = { phases: remotePhaseList, phase, next: remoteOpenNextStep(phase, code) };
        if (spec.source && (code === "target_changed" || code === "target_unavailable")) {
          remoteTargetId = "";
          remoteInstall = null;
          await remoteReviewPort.end(spec.source.reviewId, "target_changed");
        }
      }
      return false;
    } finally {
      if (attempt.clone && !attempt.clone.background) cloneTasks.remove(attempt.clone);
      if (remoteOpenAttempt === attempt) {
        remoteProgress = null;
        remoteOpenAttempt = null;
        remotePickerBusy = false;
        remoteCloneCanDetach = false;
        remotePhase = null;
        remoteOpenController = null;
        remoteAdopting = false;
      }
    }
  }

  /** 从选择层打开：先处理未保存草稿与在途写入，再建立远端连接。 */
  async function openRemoteFromPicker(replacePendingProvision?: string) {
    const target = remoteReviewSource ?? remoteTarget;
    const path = remoteOpenPath;
    if (!target || path === null || remoteOpenReason) return;
    if (replacePendingProvision && replacePendingProvision !== currentProvisionPending) return;
    const provision = remoteProvision();
    const source = remoteReviewSource;
    const spec: RemoteOpenSpec = {
      hostId: target.targetId,
      hostRevision: target.targetRevision,
      path: source?.worktreePath ?? path,
      reviewId: source?.reviewId ?? null,
      source,
      ...(source ? {} : { provision, replacePendingProvision, projectHostId: remotePickerProjectHostId ?? undefined }),
    };
    if (showExistingClone(spec) || !(await confirmEditorLeave("打开远端仓库"))) return;
    if (remotePickerBusy || !remotePickerOpen) return;
    await attemptRemoteOpen(spec, {
      prepare: async () => {
        if ((await flushDraft(drafts.path)) === false) return false;
        if (switchBlocked(commandState)) {
          notice(switchBlockedReason(commandState));
          return false;
        }
        try {
          await api.cancelReads();
        } catch {
          // 取消失败不影响打开：远端打开自己不排队本机只读请求。
        }
        return true;
      },
    });
  }

  /** 用户确认后的安装：只带待确认层给出的 confirmationId，不自行重放旧请求。 */
  async function confirmRemoteInstall() {
    const offer = remoteInstall;
    if (!offer) return;
    const source = remoteReviewSource;
    if (source) {
      await attemptRemoteOpen(
        {
          hostId: source.targetId,
          hostRevision: source.targetRevision,
          path: source.worktreePath,
          reviewId: source.reviewId,
          source,
        },
        { allowInstall: true, installConfirmation: offer.confirmationId },
      );
      return;
    }
    const target = remoteTarget;
    const path = remoteOpenPath;
    if (!target || path === null || remoteOpenReason) return;
    await attemptRemoteOpen(
      {
        hostId: target.targetId, hostRevision: target.targetRevision, path, reviewId: null, source: null,
        provision: remoteProvision(), projectHostId: remotePickerProjectHostId ?? undefined,
        replacePendingProvision: offer.replacePendingProvision,
      },
      { allowInstall: true, installConfirmation: offer.confirmationId },
    );
  }

  /** 浏览面板选中路径：打开模式可直接打开；新建时填入父目录并等待输入目录名。 */
  function pickRemoteBrowsePath(path: string, open: boolean) {
    if (remotePickerBusy) return;
    remoteInstall = null;
    remotePath = remotePickerAction === "create" ? remoteChildPath(path, "") : path;
    remoteBrowsing = false;
    if (open && remotePickerAction === "open") void openRemoteFromPicker();
  }

  /** 关闭选择层：正在连接时不关闭；审查来源尚未打开则如实回送取消。 */
  async function closeRemotePicker() {
    if (remotePickerBusy) return;
    remotePickerOpen = false;
    remoteBrowsing = false;
    remotePickerError = null;
    remoteFailure = null;
    remoteInstall = null;
    remoteProvisionPending = null;
    remoteProgress = null;
    clearRemoteCloneFields();
    const source = remoteReviewSource;
    remoteReviewSource = null;
    if (source) {
      try {
        await remoteReviewPort.end(source.reviewId, "cancelled");
      } catch {
        // 来源已失效时不再补发回执。
      }
    }
  }

  /** 把当前远端审查结果返回原 Cliora 会话：只发送真实结果，不改本机仓库。 */
  async function returnRemoteReview() {
    const key = remoteKey;
    const epoch = repositoryEpoch;
    const reviewId = remoteReviewId;
    if (!key || remoteReturning) return;
    let sent: { message: string; count: number; extra: boolean } | null = null;
    let failed: { error: unknown; message: string } | null = null;
    remoteReturning = true;
    try {
      const returned = await api.remoteReturnReview(key);
      const count = (remoteReturnState?.reviewId === reviewId ? remoteReturnState.count : 0) + 1;
      if (reviewId) remoteReturnState = { reviewId, state: "returned", message: returned.message, count };
      // 重复送回、未登记的提交或合入只有这条消息说明，完成栏里没有，必须提示。
      const extra = returned.state === "duplicate" || returned.caveat === true;
      sent = { message: returned.message, count, extra };
    } catch (error) {
      if (reviewId) {
        const count = remoteReturnState?.reviewId === reviewId ? remoteReturnState.count : 0;
        remoteReturnState = { reviewId, state: "failed", message: normalizeError(error).message, count };
      }
      failed = { error, message: normalizeError(error).message };
    } finally {
      remoteReturning = false;
    }
    const current = () => epoch === repositoryEpoch && remoteKey === key;
    if (!current()) return;
    // 与本地返回同一规则：完成栏已写明结果就不再弹出；不在眼前时，工作区未知用警告、失败用错误提示。
    if (sent) {
      const shown = await shownOnBar("return", "warn", `第 ${sent.count} 次`);
      if (!current()) return;
      if (!shown) notice(`${sent.message}没有读到远端工作区状态，请在 Cliora 复核工作区。`, "warn");
      else if (sent.extra) notice(sent.message, "warn");
    }
    if (failed) {
      const shown = await shownOnBar("return", "error", failureReason(failed.message));
      if (!shown && current()) showError(failed.error);
    }
  }

  async function handleRemoteReviewLink(url: string) {
    const source = await remoteReviewPort.begin(url);
    if (!source) return;
    if (remotePickerOpen || openModalCount() > 0 || switchBlocked(commandState)) {
      await remoteReviewPort.end(source.reviewId, "busy");
      notice("请先完成当前操作，再从 Cliora 重新发起远端审查。");
      return;
    }
    // 只有真正要打开这条审查时才提示：被 busy 拒绝的跳转什么都不说。
    announceHostSyncHint(Boolean(source.hostSync));
    if (!(await confirmEditorLeave("打开远端审查"))) {
      await remoteReviewPort.end(source.reviewId, "cancelled");
      return;
    }
    if ((await flushDraft(drafts.path)) === false) {
      await remoteReviewPort.end(source.reviewId, "cancelled");
      return;
    }
    try {
      await api.cancelReads();
    } catch {
      // 取消失败不影响打开远端审查。
    }
    // 主窗口直接打开这条审查：主机、工作树与基线都绑在来源上，安装需要再确认一次。
    remoteReviewSource = source;
    remotePickerAction = "open";
    remotePickerProjectHostId = null;
    clearRemoteCloneFields();
    remotePickerOpen = true;
    remotePickerError = null;
    remoteFailure = null;
    remoteProgress = null;
    remoteInstall = null;
    remoteTargetId = source.targetId;
    remoteBrowsing = false;
    remoteReviewHostName = "";
    remotePath = source.worktreePath;
    await attemptRemoteOpen({
      hostId: source.targetId,
      hostRevision: source.targetRevision,
      path: source.worktreePath,
      reviewId: source.reviewId,
      source,
    });
  }

  /**
   * 本实例已处理过的 reviewId。冷启动的 getCurrent 与运行中的 onOpenUrl 可能对同一条
   * 链接各派发一次，协议要求同一 reviewId 只处理一次。Set 是组件实例变量，不跨实例保留。
   */
  const handledReviews = new Set<string>();

  /**
   * 打开失败时回执里的稳定错误码。只做码的映射：不回传原始 Git 文本，未知错误统一
   * open_failed，避免把内部细节带进链接。
   */
  function clioraRejectReason(code: string): string {
    if (code === "not_repository" || code === "not_worktree") return "not_a_worktree";
    // 协议里 invalid_path 覆盖“相对、越界或无法 canonicalize”，所以路径不存在与
    // 无法解析也归到这一类，而不是笼统的 open_failed。
    if (code === "invalid_path" || code === "not_directory" || code === "path_missing" || code === "path_unreadable") {
      return "invalid_path";
    }
    if (code === "unsupported_version" || code === "malformed_request") return code;
    return "open_failed";
  }

  /** 回送拒绝。回执自身失败只写 live，不再抛出：本地错误才是用户要看的原因。 */
  async function rejectCliora(request: ClioraReviewRequest, reason: string) {
    try {
      await api.clioraReviewReceipt(request.reviewId, request.sessionId, false, reason);
    } catch (error) {
      live = normalizeError(error).message + "（" + reason + "）";
    }
  }

  /**
   * 处理 v2/v3 审查链接（冷启动与运行中都走这里）。
   *
   * 解析在 Rust 侧完成；这里只按解析出的 worktreePath 调既有 openRepository：打开的是
   * 链接指定的那个工作树，子目录/父仓库都不会被替代，失败也不回退主检出。成功后建立
   * 来源上下文并回送 accepted，失败回送 rejected 并显示本地错误。整个过程不写 Git。
   */
  async function handleClioraLink(url: string) {
    const serial = ++clioraLinkSerial;
    let request: ClioraReviewRequest;
    try {
      request = await api.clioraReviewRequest(url);
    } catch (error) {
      // 解析失败时没有可信的 reviewId/sessionId，不能伪造回执，只能在本地说明。
      const failure = normalizeError(error);
      live = failure.code === "source_capacity" ? "审查来源已满，已保留的来源未被移除。请明确关闭一项后重新发起。"
        : failure.code === "source_expired" ? "此审查来源已失效，请从原 Cliora 会话重新发起。"
        : "cliora 审查链接无效，未打开任何仓库，仓库没有改动。";
      showClioraLinkError(error);
      return;
    }
    if (serial !== clioraLinkSerial) return;
    // 同一条链接被冷启动与热启动各派发一次时，第二次在打开之前就结束：不重复打开、不重复回执。
    if (handledReviews.has(request.reviewId)) return;
    handledReviews.add(request.reviewId);
    if (openModalCount() > 0 || switchBlocked(commandState)) {
      await rejectCliora(request, "open_failed");
      notice("请先关闭当前对话框并等待操作完成，再从 cliora 重新发起审查。");
      return;
    }
    // 链接要打开另一个工作区：当前仓库的未保存草稿先保存、放弃或取消；取消就拒绝这条链接。
    if (opened && !samePath(opened.summary.path, request.worktreePath)) {
      const proceed = await confirmEditorLeave("按 cliora 审查链接打开另一个工作区");
      if (!proceed || serial !== clioraLinkSerial) {
        await rejectCliora(request, "open_failed");
        if (!proceed) notice("已保留未保存的编辑草稿，没有打开 cliora 审查链接。");
        return;
      }
    }
    try {
      await api.cancelReads();
      if (serial !== clioraLinkSerial) return;
      const openedRepo = await api.openRepository(request.worktreePath, nextId());
      if (serial !== clioraLinkSerial) return;
      rememberOpened(openedRepo);
      const acceptedEpoch = repositoryEpoch;
      const acceptedSourceEpoch = clioraSourceEpoch();
      let receiptFailure: unknown = null;
      try { await api.clioraReviewReceipt(request.reviewId, request.sessionId, true, null); }
      catch (error) {
        // Native registration precedes transport; only this transport error leaves an accepted source.
        if (normalizeError(error).code !== "cliora_unavailable") throw error;
        receiptFailure = error;
      }
      const activate = repositoryEpoch === acceptedEpoch && clioraSourceEpoch() === acceptedSourceEpoch
        && opened !== null && samePath(opened.summary.path, openedRepo.summary.path);
      beginClioraReview({
        protocolVersion: request.protocolVersion,
        workspaceId: request.workspaceId,
        repositoryId: request.repositoryId,
        workspaceName: request.workspaceName,
        reviewId: request.reviewId,
        sessionId: request.sessionId,
        worktreePath: openedRepo.summary.path,
        baseline: request.baseline,
      }, activate);
      if (!activate) return;
      // 链接自带已校验起点：历史按任务范围过滤并选中「任务净差异」。没有起点时只打开普通历史，
      // 不用当前 HEAD 或默认分支补一个（R1）。
      openTaskReview(clioraBaseline());
      live = "已按 cliora 审查链接打开 " + openedRepo.summary.name;
      if (receiptFailure) { live = "工作树已打开，但接收确认未送达 Cliora。来源与草稿已保留，请确认 Cliora 可用后返回。"; showError(receiptFailure); }
    } catch (error) {
      const failure = normalizeError(error);
      const reason = clioraRejectReason(failure.code);
      await rejectCliora(request, reason);
      // 这条链接已经被更晚的链接取代：回执仍按它自己的 reviewId 回送，但不再改写界面
      // 提示，免得旧链接的失败盖住新链接刚打开的结果。
      if (serial !== clioraLinkSerial) return;
      if (failure.code === "cancelled") {
        live = "已取消读取，没有写入仓库。";
        return;
      }
      showClioraLinkError(error);
    }
  }

  /* 来源刷新、返回、选择与关闭：实现见 review-actions，这里只做接线。 */
  function refreshClioraSources(): Promise<void> {
    return reviewActions.refreshClioraSources();
  }

  function returnToCliora(): Promise<void> {
    return reviewActions.returnToCliora();
  }

  function chooseClioraReview(reviewId: string): Promise<void> {
    return reviewActions.chooseClioraReview(reviewId);
  }

  function closeClioraReview(reviewId?: string): Promise<void> {
    return reviewActions.closeClioraReview(reviewId);
  }

  function closeAllClioraReviews(): Promise<void> {
    return reviewActions.closeAllClioraReviews();
  }

  /** 两个仓库路径是否指向同一处：只抹平分隔符与尾部斜杠，Windows 下不区分大小写。 */
  function samePath(a: string, b: string): boolean {
    return checkoutKey(a) === checkoutKey(b);
  }

  /**
   * 切换前停下当前仓库的远程操作：断网时 push/pull 可能要等到超时，不能因此不让切换。
   * 「提交并推送」可能还在本地提交阶段，所以按间隔重发取消，直到这次动作真正结束；
   * 本地提交本身不会被打断，推送失败的说明随旧仓库一起留下，回来后可以只重试推送。
   */
  async function stopRemoteForSwitch(fromPath: string): Promise<boolean> {
    const name = pending;
    live = "正在停止当前仓库的远程操作，然后切换";
    syncCancelling = true;
    const deadline = Date.now() + 15_000;
    while (pending !== null && SWITCH_INTERRUPTIBLE.has(pending) && Date.now() < deadline) {
      await api.cancelRemote(fromPath).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    syncCancelling = false;
    if (pending !== null) {
      notice(switchBlockedReason(commandState));
      return false;
    }
    notice(isRemoteRepositoryKey(fromPath)
      ? "已停止等待远端操作并切换。重新打开原仓库可以核对结果。"
      : name === "commit-push"
        ? "已停止推送并切换；本地提交已保留，回到原仓库可以只重试推送。"
        : "已停止远程操作并切换；原仓库没有被改动。");
    return true;
  }

  async function openRecent(path: string, onRequest?: (serial: number, request: Promise<OpenedRepository>) => void, anchor?: string, projectHostId?: string) {
    const expectedProjectHost = projectHostId
      ?? switcherRepos.find((repo) => repo.path === path)?.projectHostId
      ?? recent.find((repo) => repo.path === path)?.projectHostId;
    // 最近列表与快捷入口打开的都不是审查来源：旧来源不能跟到新仓库上。
    remoteReviewSource = null;
    // 任何确认层/任务弹窗打开时都不切换仓库：旧确认层不能留在新仓库上继续生效。
    if (openModalCount() > 0) {
      notice("请先关闭当前对话框，再切换仓库。");
      return;
    }
    // 切到另一个仓库前：旧架构下要求先处理未保存编辑草稿；
    // 实验性多标签模式下在标签间切换保留内存编辑草稿，仅在关闭脏标签、切回旧架构或退出应用时拦截确认（R2/R3）。
    if (!experimentalWorkbench && opened && !samePath(opened.summary.path, path) && !(await confirmEditorLeave("切换仓库"))) return;
    if (switchBlocked(commandState)) {
      // R11：仓库弹层与命令面板已按同一条判定禁用，但快捷入口和测量钩子仍会走到这里，
      // 所以不能静默返回——把同一个原因说出来，各入口的结论才一致。
      notice(switchBlockedReason(commandState));
      return;
    }
    if (pending !== null && SWITCH_INTERRUPTIBLE.has(pending) && opened && !samePath(opened.summary.path, path)) {
      if (!(await stopRemoteForSwitch(opened.summary.path))) return;
    }
    const serial = ++readSerial;
    remoteRead?.controller.abort();
    remoteRead = isRemoteRepositoryKey(path) ? { controller: new AbortController(), started: performance.now() } : null;
    remoteReadLabel = "正在准备连接…";
    openingPath = path;
    reading = true;
    stopRefreshIndicator();
    live = "正在读取仓库状态";
    try {
      if ((await flushDraft(drafts.path)) === false) return;
      if (serial !== readSerial) return;
      await api.cancelReads();
      if (serial !== readSerial) return;
      const target = anchor ? parseRemoteRepositoryKey(path) : null;
      const feedback: RemoteOpenFeedback | undefined = remoteRead ? {
        signal: remoteRead.controller.signal,
        onProgress: (value) => {
          if (serial === readSerial && !adoptingRemoteRead) remoteReadLabel = remoteProgressLabel(value);
        },
        onAdopting: () => {
          if (serial !== readSerial) return;
          adoptingRemoteRead = true;
          remoteReadLabel = "正在切换到远端工作树…";
        },
      } : undefined;
      remoteReadLabel = "正在连接主机…";
      const request = anchor && target
        ? api.openLinkedWorktree(anchor, target.path, feedback)
        : expectedProjectHost
          ? api.openRemoteProjectRepository(path, expectedProjectHost, feedback)
          : feedback ? api.openRepository(path, nextId(), feedback) : api.openRepository(path, nextId());
      onRequest?.(serial, request);
      const openedRepo = await request;
      if (serial !== readSerial) return;
      banner = null;
      rememberOpened(openedRepo);
      live = `已打开 ${openedRepo.summary.name}`;
      return true;
    } catch (error) {
      if (serial !== readSerial) return;
      const failure = normalizeError(error);
      if (failure.code === "remote_install_required" && expectedProjectHost) {
        const target = parseRemoteRepositoryKey(path);
        if (target) {
          await openRemotePicker({ ...target, projectHostId: expectedProjectHost });
          return; // 选主机尚未打开仓库，管理页继续挂起到连接完成或取消。
        }
      }
      if (failure.code === "cancelled") {
        live = "已取消读取，没有写入仓库。";
        return;
      }
      showError(error);
    } finally {
      if (serial === readSerial) {
        remoteRead = null;
        adoptingRemoteRead = false;
        openingPath = null;
        reading = false;
      }
    }
  }

  async function cancelReading() {
    if (!reading || adoptingRemoteRead) return;
    readSerial += 1;
    remoteRead?.controller.abort();
    remoteRead = null;
    openingPath = null;
    reading = false;
    live = "已取消读取，没有写入仓库。";
    try {
      await api.cancelReads();
    } catch (error) {
      showError(error);
    }
  }

  function replaceLocalRecents(list: RecentRepo[]) {
    recent = [...list, ...recent.filter((repo) => isRemoteRepositoryKey(repo.path))]
      .sort((a, b) => b.openedAtMs - a.openedAtMs);
  }

  async function forget(path: string) {
    if (
      opened?.summary.path === path &&
      !(await confirmEditorLeave(isRemoteRepositoryKey(path) ? "关闭并移除这个远端仓库" : "关闭并移除这个仓库"))
    ) return;
    try {
      if (opened?.summary.path === path) {
        if (switchBlocked(commandState)) { notice(switchBlockedReason(commandState)); return; }
        if ((await flushDraft(path)) === false) return;
      }
      // 选中项目时切换器列的是项目名单：只删最近记录那一行会原样留在列表里。
      // 先改名单（目录不存在也能移除），再顺手清掉最近记录。
      const project = selectedProject;
      const nextManifest = project
        ? withoutProjectLocation(project.manifest, path, projects.hostId, remoteProjectHosts, projectCheckout)
        : null;
      if (project && nextManifest) {
        if (project.error) {
          notice("项目清单需要先刷新或重新预览，确认来源后才能修改名单。", "warn");
          return;
        }
        acceptProjects(await api.workspaceUpdate(nextManifest, nextManifest.revision));
      }
      if (recent.some((item) => item.path === path)) {
        if (isRemoteRepositoryKey(path)) {
          recent = await api.forgetRecent(path);
        } else {
          replaceLocalRecents(await api.forgetRecent(path));
        }
      }
      if (project && nextManifest && opened?.summary.path !== path) {
        notice(`已从项目移除 ${parseRemoteRepositoryKey(path)?.path.split("/").pop() ?? path.split(/[\\/]/).pop()}，磁盘上的目录未改动。`);
      }
      if (opened?.summary.path === path) {
        if (!isRemoteRepositoryKey(path)) await api.closeRepository();
        if (opened?.summary.path === path) clearActiveRepository();
      }
      workbenchTabs.forgetTab(path);
      evictRepositoryCaches(path);
    } catch (error) {
      showError(error);
    }
  }

  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(parseRemoteRepositoryKey(path)?.path ?? path);
      notice("已复制仓库完整路径。");
    } catch {
      showError(new Error("无法写入剪贴板，请手动复制仓库路径。"));
    }
  }

  function readFullFilePreference(): boolean {
    try {
      return globalThis.localStorage?.getItem("twiglane.diffFullFile") === "1";
    } catch {
      return false;
    }
  }

  function setFullFile(next: boolean) {
    diffFullFile = next;
    try {
      globalThis.localStorage?.setItem("twiglane.diffFullFile", next ? "1" : "0");
    } catch {
      // 存储不可用时只在本次会话里生效。
    }
    void loadSelectedDiff();
  }

  async function copyText(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      notice(`已复制${what}。`);
    } catch {
      showError(new Error(`无法写入剪贴板，请手动复制${what}。`));
    }
  }

  function absolutePath(relative: string): string {
    const raw = opened?.summary.remotePath ?? opened?.summary.path ?? "";
    if (!relative) return raw;
    const cleanRoot = raw.replace(/[\\/]+$/, "") || (raw.startsWith("/") ? "/" : raw);
    const separator = raw.includes("\\") && !raw.includes("/") ? "\\" : "/";
    // 仓库路径是 Windows 风格（只含反斜杠）时用反斜杠拼接，否则用斜杠；去掉末尾多余的分隔符。
    return `${cleanRoot === "/" ? "" : cleanRoot}${separator}${relative.split("/").join(separator)}`;
  }

  /** 文件树「插入到终端」：展开终端，按终端类型加引号插入完整路径，不回车。 */
  async function insertIntoTerminal(relatives: string[]) {
    if (!opened || relatives.length === 0) return;
    const repo = opened.summary.path;
    const connection = remoteRepoState?.connectionId;
    const paths = relatives.map(absolutePath);
    if (remoteKey && paths.some((path) => /[\u0000-\u001f\u007f]/.test(path))) {
      notice("路径包含终端控制字符，无法安全插入。");
      return;
    }
    setTerminalDrawer(true);
    await tick();
    if (opened?.summary.path !== repo || remoteRepoState?.connectionId !== connection) return;
    await terminalPanel?.insertPaths(paths);
  }

  async function revealInFolder(relative: string, directory = false) {
    const current = opened;
    if (!current) return;
    try {
      if (isRemoteRepositoryKey(current.summary.path)) {
        if (directory || !relative) {
          if (relative) await revealInFiles(relative);
          else showFiles();
          return;
        }
        await api.openRemoteFileCopy(current.summary.path, relative, current.generation, true);
        return;
      }
      await api.revealPath(current.summary.path, relative);
    } catch (error) {
      const failure = normalizeError(error);
      if (opened?.summary.path !== current.summary.path) return;
      if (isRemoteRepositoryKey(current.summary.path) && failure.code === "path_missing") {
        const parent = relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
        await revealInFolder(parent, true);
      } else showError(failure);
    }
  }

  async function openWithDefault(relative: string) {
    const current = opened;
    if (!current) return;
    try {
      if (isRemoteRepositoryKey(current.summary.path)) {
        await api.openRemoteFileCopy(current.summary.path, relative, current.generation, false);
      } else await api.openPath(current.summary.path, relative);
    } catch (error) {
      if (opened?.summary.path === current.summary.path) showError(normalizeError(error));
    }
  }

  async function revealRepoRoot(path: string) {
    try {
      if (isRemoteRepositoryKey(path)) {
        if (opened?.summary.path === path) showFiles();
        return;
      }
      await api.revealPath(path, "");
    } catch (error) {
      showError(normalizeError(error));
    }
  }

  function openWorkspaceToolsMenu(anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const busy = writeLocked ? switchBlockedReason(commandState) : undefined;
    const entries = joinMenuGroups(
      experimentalWorkbench ? readingFocusEntries() : [{
        id: "tools-sidebar",
        label: "隐藏侧栏",
        icon: "sidebar",
        shortcut: effectiveShortcutLabel("rail.toggle") || undefined,
        run: () => runCommand("rail.toggle"),
      }],
      [
        {
          id: "tools-local-review",
          label: "本地审阅工作区改动",
          icon: "eye",
          run: () => runCommand("task.localReview"),
        },
        {
          id: "tools-patch",
          label: "补丁导出与应用…",
          icon: "file-diff",
          run: () => runCommand("task.patch"),
        },
      ],
      [
        {
          id: "tools-clean",
          label: "清理未跟踪文件…",
          icon: "eraser",
          disabledReason: busy,
          run: () => runCommand("task.clean"),
        },
        {
          id: "tools-reflog",
          label: "操作记录…",
          icon: "history",
          run: () => runCommand("task.reflog"),
        },
      ],
      [
        {
          id: "tools-activity-log",
          label: "Git 活动日志",
          icon: "list",
          checked: activityLogOpen,
          run: () => runCommand("activityLog.toggle"),
        },
      ],
    );
    contextMenu = { x: rect.left, y: rect.bottom + 4, entries, label: "更多工作区工具" };
  }

  async function ignore(relative: string, local: boolean) {
    const current = opened;
    if (!current || pending || reading) return;
    pending = "ignore";
    try {
      const outcome = await api.ignorePath(current.summary.path, `/${relative}`, local, current.generation, nextId());
      if (opened?.summary.path !== current.summary.path) return;
      applySnapshot(outcome.snapshot);
      notice(outcome.note);
    } catch (error) {
      handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  /** 右键已选文件：动作作用于全部选中，冲突文件排除并说明，危险操作独立沉底（R19）。 */
  function batchContextMenu(point: { x: number; y: number }) {
    const busy = writeLocked ? switchBlockedReason(commandState) : undefined;
    const { stage, unstage, discard, conflicts } = batch;
    const primary: ContextMenuEntry[] = [{ heading: `已选 ${selectedRows.length} 个文件` }];
    if (stage.length > 0) primary.push({ id: "stage", label: `暂存 ${stage.length} 个文件`, icon: "plus", shortcut: "空格", disabledReason: busy, run: () => void runBatch("stage", stage) });
    if (unstage.length > 0) primary.push({ id: "unstage", label: `取消暂存 ${unstage.length} 个文件`, icon: "minus", disabledReason: busy, run: () => void runBatch("unstage", unstage) });
    const stashablePaths = [...new Set(selectedRows.filter((item) => !item.unmerged).map((item) => item.path))];
    if (stashablePaths.length > 0) {
      primary.push(
        {
          id: "stash-selected",
          label: `临时保存所选 ${stashablePaths.length} 个文件…`,
          title: "仅储藏所选文件（部分储藏），其余未选改动保持不变",
          icon: "archive",
          disabledReason: busy,
          run: () => openStash(stashablePaths),
        },
        {
          id: "export-patch-selected",
          label: `导出所选 ${stashablePaths.length} 个文件的补丁…`,
          icon: "download",
          run: () => openPatch("export", { kind: "worktree", paths: stashablePaths }),
        },
      );
    }
    if (conflicts > 0) primary.push({ heading: `已排除 ${conflicts} 个冲突文件，请到分支合并里处理` });
    const secondary = copyPathEntries({
      onCopyRelative: () => void copyText(selectedRows.map((item) => item.path).join("\n"), "相对路径"),
      onCopyAbsolute: () => void copyText(selectedRows.map((item) => absolutePath(item.path)).join("\n"), "完整路径"),
      onCopyName: () => void copyText(selectedRows.map((item) => item.path.split("/").pop() ?? item.path).join("\n"), "文件名"),
    });
    const danger: ContextMenuEntry[] =
      discard.length > 0
        ? [{ id: "discard", label: `放弃 ${discard.length} 个文件的更改…`, icon: "trash", danger: true, disabledReason: busy, run: () => void recovery?.discard(discard) }]
        : [];
    contextMenu = { x: point.x, y: point.y, entries: joinMenuGroups(primary, secondary, danger), label: `${selectedRows.length} 个文件的操作` };
  }

  function fileContextMenu(row: FileRow, point: { x: number; y: number }) {
    if (multiActive && selectedRows.some((item) => sameSelection(item, row))) {
      batchContextMenu(point);
      return;
    }
    const busy = writeLocked ? switchBlockedReason(commandState) : undefined;
    const deleted = row.side === "unstaged" ? row.unstaged === "deleted" : row.staged === "deleted";
    const gone = row.unstaged === "deleted" || (row.unstaged === "none" && row.staged === "deleted");
    const primary: ContextMenuEntry[] = [];
    if (row.unmerged) {
      primary.push({ id: "resolve", label: "处理冲突…", icon: "merge", run: () => openConflict(row.path) });
    } else if (row.side === "unstaged") {
      primary.push({ id: "stage", label: "暂存", icon: "plus", shortcut: "空格", disabledReason: busy, run: () => void stagePath(row.path) });
    } else {
      primary.push({ id: "unstage", label: "取消暂存", icon: "minus", shortcut: "空格", disabledReason: busy, run: () => void unstagePath(row.path) });
    }
    if (!row.unmerged) {
      primary.push(
        {
          id: "stash-file",
          label: "临时保存此文件…",
          title: "仅储藏此文件（部分储藏），其余未选改动保持不变",
          icon: "archive",
          disabledReason: busy,
          run: () => openStash([row.path]),
        },
        {
          id: "export-patch-file",
          label: "导出补丁文件…",
          icon: "download",
          run: () => openPatch("export", { kind: "worktree", paths: [row.path] }),
        },
      );
    }
    const inspect: ContextMenuEntry[] = [
      { id: "history", label: "查看文件历史", icon: "history", run: () => openFileHistory(row.path) },
    ];
    if (filesViewEnabled) {
      inspect.push({ id: "blame", label: "逐行追溯（Blame）", icon: "user", disabledReason: gone ? "文件已删除，工作区里没有它" : undefined, run: () => openBlameView(row.path, null, null) });
      inspect.push({ id: "files", label: "在文件树中显示", icon: "folder", run: () => void revealInFiles(row.path) });
    }
    inspect.push({
      id: "full",
      label: diffFullFile ? "只看改动部分" : "查看完整文件",
      icon: "rows",
      run: () => {
        if (selected?.path !== row.path || selected.side !== row.side) selectFile({ path: row.path, side: row.side });
        setFullFile(!diffFullFile);
      },
    });
    const openAndCopy: (ContextMenuEntry | null)[] = [
      ...fileOpenEntries(row.path, deleted),
      ...copyPathEntries({
        onCopyRelative: () => void copyText(row.path, "相对路径"),
        onCopyAbsolute: () => void copyText(absolutePath(row.path), "完整路径"),
        onCopyName: () => void copyText(row.path.split("/").pop() ?? row.path, "文件名"),
      }),
      // 已跟踪文件忽略规则不生效，仅未跟踪文件提供忽略子菜单。
      row.untracked
        ? ignoreSubmenu({
            disabledReason: busy,
            onIgnoreGitignore: () => void ignore(row.path, false),
            onIgnoreLocal: () => void ignore(row.path, true),
          })
        : null,
    ];
    const danger: ContextMenuEntry[] = !row.unmerged
      ? [
          {
            id: "discard",
            label: row.untracked ? "删除未跟踪文件…" : "放弃更改…",
            icon: "trash",
            danger: true,
            disabledReason: busy,
            run: () => void recovery?.discard([row.path]),
          },
        ]
      : [];
    contextMenu = { x: point.x, y: point.y, entries: joinMenuGroups(primary, inspect, openAndCopy, danger), label: `${row.path} 的操作` };
  }

  /**
   * 临时保存清单里的文件：查看改动、定位、复制；未跟踪文件还能直接加入忽略，
   * 写入后临时保存的范围随状态刷新，这些文件就从「未跟踪」移到「忽略」。
   * 已跟踪文件不提供忽略：规则对已跟踪的文件不起作用，放在这里只会误导。
   */
  function stashFileMenu(path: string, kind: "tracked" | "untracked" | "ignored", point: { x: number; y: number }) {
    const busy = writeLocked ? switchBlockedReason(commandState) : undefined;
    const row = filesByPath.get(path) ?? null;
    const deleted = row ? row.unstaged === "deleted" || (row.unstaged === "none" && row.staged === "deleted") : false;
    const name = path.split("/").pop() ?? path;
    const viewGroup: ContextMenuEntry[] = [];
    if (row && kind !== "ignored") {
      viewGroup.push({
        id: "changes",
        label: "查看改动",
        icon: "file-diff",
        run: () => {
          closeTask();
          showChanges();
          selectFile({ path, side: row.untracked || row.unstaged !== "none" ? "unstaged" : "staged" });
        },
      });
      if (kind === "tracked") {
        viewGroup.push({
          id: "history",
          label: "查看文件历史",
          icon: "history",
          run: () => {
            closeTask();
            openFileHistory(path);
          },
        });
      }
    }
    const openAndCopy: (ContextMenuEntry | null)[] = [
      ...fileOpenEntries(path, deleted),
      ...copyPathEntries({
        onCopyRelative: () => void copyText(path, "相对路径"),
        onCopyAbsolute: () => void copyText(absolutePath(path), "完整路径"),
        onCopyName: () => void copyText(name, "文件名"),
      }),
      kind === "untracked"
        ? ignoreSubmenu({
            disabledReason: busy,
            onIgnoreGitignore: () => void ignore(path, false),
            onIgnoreLocal: () => void ignore(path, true),
          })
        : null,
    ];
    contextMenu = { x: point.x, y: point.y, entries: joinMenuGroups(viewGroup, openAndCopy), label: `${path} 的操作` };
  }

  function finishOverviewBatch(items: WorktreeItem[]) {
    // 丢弃写入前已开始的轮询响应。只转发本批次读回的目标，不发起新的后台 SSH 连接。
    backgroundTabs.invalidate();
    backgroundTabs.resetBackoff();
    recordOverviewStatuses(items);
    workbenchTabs.updateFromWorktreeItems(items, { verifiedBatch: true });
    refreshSwitcherOverview();
    if (opened) void refresh().then(() => refreshBranchTracking());
  }

  function refreshSwitcherOverview() {
    const paths = switcherRepos.map((item) => item.path);
    const remoteAnchor = opened && isRemoteRepositoryKey(opened.summary.path) ? opened.summary.path : null;
    void refreshWorktreeOverviewCache(paths, remoteAnchor);
  }

  async function loadPrunePreview(targetPath: string, initialGeneration: number): Promise<WorktreePrunePreview> {
    try {
      return await api.worktreePrunePreview(targetPath, initialGeneration, nextId());
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "stale" && typeof failure.generation === "number") {
        return await api.worktreePrunePreview(targetPath, failure.generation, nextId());
      }
      throw error;
    }
  }

  function askPruneWorktrees(mainPath: string, repoName: string) {
    closeSwitcher();
    let targetPath = mainPath;
    let initialGeneration = 0;
    if (isRemoteRepositoryKey(mainPath)) {
      const current = opened;
      const anchor = current?.summary.path;
      if (!current || !anchor || !isSameOpenedRemoteRepo(anchor, mainPath, mainPath)) {
        worktreePrune = {
          mainPath,
          repoName,
          loading: false,
          busy: false,
          preview: null,
          error: "请先打开这台 SSH 主机上的同一仓库后再清理失效工作区。",
        };
        return;
      }
      targetPath = anchor;
      initialGeneration = current.generation;
    } else if (opened && normalizeRepoPath(opened.summary.path) === normalizeRepoPath(mainPath)) {
      initialGeneration = opened.generation;
    }
    const request = ++worktreePruneRequest;
    worktreePrune = { mainPath: targetPath, repoName, loading: true, busy: false, preview: null, error: null };
    void loadPrunePreview(targetPath, initialGeneration).then((preview) => {
      if (request === worktreePruneRequest && worktreePrune?.mainPath === targetPath) {
        worktreePrune = { ...worktreePrune, loading: false, preview, error: null };
      }
    }).catch((error) => {
      if (request === worktreePruneRequest && worktreePrune?.mainPath === targetPath) {
        worktreePrune = { ...worktreePrune, loading: false, preview: null, error: normalizeError(error).message };
      }
    });
  }

  async function confirmPruneWorktrees() {
    const current = worktreePrune;
    if (!current || current.busy || current.loading || !current.preview || current.preview.entries.length === 0) return;
    if (
      isRemoteRepositoryKey(current.mainPath)
      && (!opened || normalizeRepoPath(opened.summary.path) !== normalizeRepoPath(current.mainPath))
    ) {
      worktreePrune = { ...current, busy: false, error: "当前打开的远端仓库已切换，请重新预览后再清理。" };
      return;
    }
    worktreePrune = { ...current, busy: true, error: null };
    try {
      const result = await api.worktreePrune(current.mainPath, current.preview.generation, nextId());
      if (opened && normalizeRepoPath(opened.summary.path) === normalizeRepoPath(current.mainPath)) {
        adoptGeneration(result.generation);
      }
      const remoteAnchor = parseRemoteRepositoryKey(current.mainPath);
      const prunedPaths = result.pruned.map((entry) =>
        remoteAnchor && !isRemoteRepositoryKey(entry.path)
          ? remoteRepositoryKey(remoteAnchor.hostId, entry.path)
          : entry.path,
      );
      const prunedKeys = new Set(prunedPaths.map((path) => normalizeRepoPath(path)));
      const staleRecents = recent
        .filter((item) =>
          prunedKeys.has(normalizeRepoPath(item.path))
          && (!opened || normalizeRepoPath(item.path) !== normalizeRepoPath(opened.summary.path)),
        )
        .map((item) => item.path);
      for (const path of staleRecents) {
        if (isRemoteRepositoryKey(path)) {
          try {
            const updated = await api.forgetRecent(path);
            if (Array.isArray(updated)) {
              recent = updated;
            } else {
              recent = recent.filter((item) => item.path !== path);
            }
          } catch {
            recent = recent.filter((item) => item.path !== path);
          }
        } else {
          try {
            replaceLocalRecents(await api.forgetRecent(path));
          } catch {
            // ignore best-effort recent cleanup
          }
        }
      }
      worktreePrune = null;
      for (const path of prunedPaths) evictRepositoryCaches(path);
      evictWorktreeCache(prunedPaths);
      refreshSwitcherOverview();
      if (inWorkbenchRepo) void refreshWorkbenchSidebar("worktrees");
      notice(result.note || `已清理 ${result.pruned.length} 条失效工作区记录，分支和提交保留在主仓库。`);
    } catch (error) {
      const failure = normalizeError(error);
      if (worktreePrune?.mainPath !== current.mainPath) return;
      if (failure.code === "stale") {
        const nextGen = failure.generation ?? opened?.generation ?? 0;
        if (failure.generation !== undefined && opened && normalizeRepoPath(opened.summary.path) === normalizeRepoPath(current.mainPath)) {
          adoptGeneration(failure.generation);
        }
        const request = ++worktreePruneRequest;
        worktreePrune = { ...current, loading: true, busy: false, error: null };
        void loadPrunePreview(current.mainPath, nextGen).then((preview) => {
          if (request === worktreePruneRequest && worktreePrune?.mainPath === current.mainPath) {
            worktreePrune = {
              ...worktreePrune,
              loading: false,
              preview,
              error: "仓库状态刚刚变化，已重新核对失效工作区，请确认后再清理。",
            };
          }
        }).catch((reloadError) => {
          if (request === worktreePruneRequest && worktreePrune?.mainPath === current.mainPath) {
            worktreePrune = { ...worktreePrune, loading: false, preview: null, error: normalizeError(reloadError).message };
          }
        });
        return;
      }
      worktreePrune = { ...current, busy: false, error: failure.message };
    }
  }

  function askRemoveWorktree(repo: RecentRepo, head: RepoHead) {
    if (repo.path === opened?.summary.path) return;
    closeSwitcher();
    const target = parseRemoteRepositoryKey(repo.path);
    if (!target) {
      worktreeRemoval = { repo, head, force: false, busy: false, error: null, plan: null, dropBranch: false, dropRemote: false };
      // 目录已不存在的空 worktree 不再请求分支预览，只清理 Git 管理记录。
      if (head.missing) return;
      // 分支预览只是附加选项：读不到时仍可以只删工作区。
      const request = ++worktreeRemovalRequest;
      void Promise.resolve()
        .then(() => api.worktreeBranchPlan(repo.path))
        .then((plan) => {
          if (request === worktreeRemovalRequest && worktreeRemoval?.repo.path === repo.path && plan) {
            worktreeRemoval = { ...worktreeRemoval, plan };
          }
        })
        .catch(() => {});
      return;
    }
    const current = opened;
    const anchor = current?.summary.path;
    const sameHost = Boolean(current && anchor && parseRemoteRepositoryKey(anchor)?.hostId === target.hostId);
    const sameRepo = Boolean(
      current && anchor && (
        head.missing || head.mainPath
          ? isSameOpenedRemoteRepo(anchor, repo.path, head.mainPath)
          : sameHost
      ),
    );
    if (!current || !anchor || !sameRepo) {
      worktreeRemoval = {
        repo,
        head,
        force: false,
        busy: false,
        error: "请先打开这台 SSH 主机上的同一仓库。",
        plan: null,
        dropBranch: false,
        dropRemote: false,
      };
      return;
    }
    if (head.missing) {
      askPruneWorktrees(head.mainPath ?? anchor, head.mainPath ? baseName(head.mainPath) : repo.name);
      return;
    }
    worktreeRemoval = { repo, head, force: false, busy: false, error: null, plan: null, dropBranch: false, dropRemote: false };
    const request = ++worktreeRemovalRequest;
    worktreeRemoval = { ...worktreeRemoval, anchor, checking: true };
    void api.previewLinkedWorktreeRemoval(anchor, target.path, current.generation).then((preview) => {
      if (request === worktreeRemovalRequest && worktreeRemoval?.repo.path === repo.path) {
        worktreeRemoval = { ...worktreeRemoval, checking: false, preview };
        // 分支预览只是附加选项：旧远端组件没有这项能力或读不到时，仍可以只删工作区。
        void api.linkedWorktreeBranchPlan(anchor, preview.target).then((plan) => {
          if (request === worktreeRemovalRequest && worktreeRemoval?.repo.path === repo.path && plan) {
            worktreeRemoval = { ...worktreeRemoval, plan };
          }
        }).catch(() => {});
      }
    }).catch((error) => {
      if (request === worktreeRemovalRequest && worktreeRemoval?.repo.path === repo.path) {
        worktreeRemoval = { ...worktreeRemoval, checking: false, error: normalizeError(error).message };
      }
    });
  }

  async function confirmRemoveWorktree() {
    const pending = worktreeRemoval;
    if (!pending || pending.busy) return;
    if (isRemoteRepositoryKey(pending.repo.path) && (!pending.preview || !pending.anchor || opened?.summary.path !== pending.anchor)) return;
    worktreeRemoval = { ...pending, busy: true, error: null };
    try {
      const dropBranch = Boolean(pending.plan?.branch && pending.dropBranch);
      const dropRemote = Boolean(pending.plan?.remoteBranch && pending.dropRemote);
      if (pending.preview && pending.anchor && opened && (dropBranch || dropRemote)) {
        const outcome = await api.removeLinkedWorktreeWithBranches(
          pending.anchor, pending.preview, pending.force, dropBranch, dropRemote, opened.generation,
        );
        applySnapshot(outcome.snapshot);
        recent = recent.filter((repo) => repo.path !== pending.repo.path);
        worktreeRemoval = null;
        evictRepositoryCaches(pending.repo.path);
        evictWorktreeCache([pending.repo.path]);
        refreshSwitcherOverview();
        if (inWorkbenchRepo) void refreshWorkbenchSidebar("worktrees");
        notice(...worktreeRemovalNotice(pending.repo.name, outcome.removal, dropBranch, dropRemote));
        return;
      } else if (pending.preview && pending.anchor && opened) {
        applySnapshot(await api.removeLinkedWorktree(pending.anchor, pending.preview, pending.force, opened.generation));
        recent = recent.filter((repo) => repo.path !== pending.repo.path);
      } else if (dropBranch || dropRemote) {
        const outcome = await api.removeWorktreeWithBranches(pending.repo.path, pending.force, dropBranch, dropRemote, nextId());
        replaceLocalRecents(outcome.recent);
        worktreeRemoval = null;
        evictRepositoryCaches(pending.repo.path);
        evictWorktreeCache([pending.repo.path]);
        refreshSwitcherOverview();
        if (inWorkbenchRepo) void refreshWorkbenchSidebar("worktrees");
        notice(...worktreeRemovalNotice(pending.repo.name, outcome, dropBranch, dropRemote));
        return;
      } else {
        replaceLocalRecents(
          pending.head.mainPath
            ? await api.removeWorktree(pending.repo.path, pending.force, nextId(), pending.head.mainPath)
            : await api.removeWorktree(pending.repo.path, pending.force, nextId()),
        );
      }
      worktreeRemoval = null;
      evictRepositoryCaches(pending.repo.path);
      evictWorktreeCache([pending.repo.path]);
      refreshSwitcherOverview();
      if (inWorkbenchRepo) void refreshWorkbenchSidebar("worktrees");
      const branch = pending.preview ? pending.preview.branch : pending.head.branch;
      notice(
        pending.head.missing
          ? `已清理空工作区 ${pending.repo.name} 的 Git 管理记录，分支${branch ? ` ${branch} ` : ""}和提交都保留在主仓库。`
          : `已删除工作区 ${pending.repo.name}，分支${branch ? ` ${branch} ` : ""}和提交都保留在主仓库。`,
      );
    } catch (error) {
      const failure = normalizeError(error);
      if (worktreeRemoval?.repo.path !== pending.repo.path) return;
      if (failure.code === "worktree_dirty" && !pending.force) {
        worktreeRemoval = { ...pending, force: true, busy: false, error: null };
      } else {
        worktreeRemoval = { ...pending, busy: false, error: failure.message };
      }
    }
  }

  /** 删除工作区并处理分支后的说明：成功的部分一句话，没完成的部分如实说原因。 */
  function worktreeRemovalNotice(name: string, outcome: Omit<WorktreeRemoval, "recent">, dropBranch: boolean, dropRemote: boolean): [string, "warn"?] {
    const done: string[] = [`已删除工作区 ${name}`];
    const problems: string[] = [];
    if (dropRemote && outcome.remoteBranch) {
      if (outcome.remoteDeleted) done.push(`远程分支 ${outcome.remoteBranch}`);
      else problems.push(`远程分支 ${outcome.remoteBranch} 没有删除：${outcome.remoteError?.message ?? "原因未知"}`);
    }
    if (dropBranch && outcome.branch) {
      if (outcome.branchDeleted) done.push(`本地分支 ${outcome.branch}`);
      else if (outcome.branchError?.code === "branch_unmerged") problems.push(`本地分支 ${outcome.branch} 还有未合入的提交，已保留；确认不再需要时可在分支管理里删除。`);
      else problems.push(`本地分支 ${outcome.branch} 没有删除：${outcome.branchError?.message ?? "原因未知"}`);
    }
    const head = done.length > 1 ? `${done[0]}，以及${done.slice(1).join("、")}。` : `${done[0]}。`;
    return problems.length > 0 ? [`${head}${problems.join(" ")}`, "warn"] : [head];
  }

  function repoContextMenu(repo: RecentRepo, point: { x: number; y: number }, head: RepoHead | null = null, probe = false, locked = false) {
    const current = repo.path === opened?.summary.path;
    const openGroup: ContextMenuEntry[] = [
      {
        id: "open",
        label: current ? "当前仓库" : "打开",
        icon: "folder-open",
        disabledReason: current ? "已经是当前仓库" : switchBlocked(commandState) ? switchBlockedReason(commandState) : undefined,
        run: () => {
          closeSwitcher();
          void openRecent(repo.path);
        },
      },
      {
        id: "reveal",
        label: isRemoteRepositoryKey(repo.path) ? "在远端文件树中显示" : revealInSystemLabel(false),
        icon: "folder-open",
        run: async () => {
          try {
            if (isRemoteRepositoryKey(repo.path)) {
              closeSwitcher();
              if (!current) await openRecent(repo.path);
              if (opened?.summary.path === repo.path) showFiles();
              return;
            }
            await api.revealPath(repo.path, "");
          } catch (error) {
            showError(normalizeError(error));
          }
        },
      },
      { id: "copy", label: "复制完整路径", icon: "copy", run: () => void copyPath(repo.path) },
    ];
    // 直接看这个仓库的 Git 状态：切过去（当前仓库就地）并落到对应视图。
    const blocked = !current && switchBlocked(commandState) ? switchBlockedReason(commandState) : undefined;
    const openThen = (show: () => void) => async () => {
      closeSwitcher();
      if (!current) await openRecent(repo.path);
      if (opened?.summary.path === repo.path) show();
    };
    const inspectGroup: ContextMenuEntry[] = [
      { id: "git-changes", label: "查看改动", icon: "file-diff", disabledReason: blocked, run: openThen(() => { closeTask(); showChanges(); }) },
      { id: "git-history", label: "查看提交历史", icon: "history", disabledReason: blocked, run: openThen(() => { closeTask(); showHistory(); }) },
    ];
    // 「从列表移除」只对最近列表里的仓库有意义：总览也会列出枚举出来的附属工作区。
    const inProject = selectedProject
      ? withoutProjectLocation(selectedProject.manifest, repo.path, projects.hostId, remoteProjectHosts, projectCheckout) !== null
      : false;
    const dangerGroup: ContextMenuEntry[] = [];
    if (inProject || recent.some((item) => item.path === repo.path)) {
      dangerGroup.push({ id: "forget", label: inProject ? "从项目移除" : "从最近列表移除", icon: "x", danger: true, run: () => void forget(repo.path) });
    }
    if (head?.worktree) {
      dangerGroup.push({
        id: "remove-worktree",
        label: head.missing ? "删除空工作区…" : "删除工作区…",
        icon: "trash",
        danger: true,
        disabledReason: current
          ? "当前打开的工作区不能删除，先切到其他仓库"
          : locked
            ? "该工作区已锁定（git worktree lock），请先解锁后再删除"
            : undefined,
        run: () => askRemoveWorktree(repo, head),
      });
    } else if (probe && !head && !isRemoteRepositoryKey(repo.path)) {
      // 状态还没读到（行上显示「?」）：先把入口给出来，点击时再确认它是不是附属工作区。
      dangerGroup.push({
        id: "remove-worktree",
        label: "删除工作区…",
        icon: "trash",
        danger: true,
        disabledReason: current ? "当前打开的工作区不能删除，先切到其他仓库" : undefined,
        run: async () => {
          try {
            const [probed] = await api.repoHeads([repo.path]);
            if (!probed || probed.missing) {
              notice(`${repo.name} 的目录已不存在或不再是 Git 仓库，可以直接从最近列表移除。`, "warn");
              return;
            }
            if (!probed.worktree) {
              notice(`${repo.name} 是主仓库，不是 git worktree 建出的工作区，不能在这里删除。`, "warn");
              return;
            }
            askRemoveWorktree(repo, probed);
          } catch (error) {
            showError(normalizeError(error));
          }
        },
      });
    }
    contextMenu = { x: point.x, y: point.y, entries: joinMenuGroups(openGroup, inspectGroup, dangerGroup), label: `${repo.name} 的操作` };
  }

  function scheduleDraftSave() {
    if (draftTimer) clearTimeout(draftTimer);
    const path = drafts.path;
    draftTimer = setTimeout(() => {
      void flushDraft(path);
    }, 400);
  }

  // Serialize writes for the same checkout, including a debounce already in flight.
  const draftSaves = new Map<string, Promise<void | false>>();
  async function flushDraft(path: string | null): Promise<void | false> {
    if (!path) return;
    const key = checkoutKey(path);
    const prior = draftSaves.get(key) ?? Promise.resolve();
    const saving = prior.then(async (): Promise<void | false> => {
      const message = drafts.takePending(path);
      if (message === null) return;
      try {
        await api.saveDraft(path, message);
        drafts.saved(path, message);
      } catch (error) {
        drafts.failed(path, message);
        showError(error);
        return false;
      }
    });
    draftSaves.set(key, saving);
    try { return await saving; }
    finally { if (draftSaves.get(key) === saving) draftSaves.delete(key); }
  }

  function onDraftInput(value: string) {
    draft = value;
    // 说明一改，上一次失败的原因就不再对应现在这条说明；重试前先收起来。
    commitError = null;
    drafts.edit(value);
    scheduleDraftSave();
  }

  async function chooseGit() {
    const path = await pickFile("选择 Git 可执行文件");
    if (!path) return;
    try {
      git = await api.setGitExecutable(path);
      banner = null;
      live = git.message;
    } catch (error) {
      showError(error);
    }
  }

  async function redetectGit() {
    try {
      git = await api.detectGit();
      live = git.message;
    } catch (error) {
      showError(error);
    }
  }

  async function clearGit() {
    try {
      git = await api.clearGitExecutable();
      live = git.message;
    } catch (error) {
      showError(error);
    }
  }

  async function changeTheme(next: Theme) {
    applyTheme(next);
    try {
      await api.setTheme(next);
    } catch (error) {
      showError(error);
    }
  }

  async function changeAutoFetch(next: number) {
    const previous = autoFetchMinutes;
    autoFetchMinutes = next;
    try {
      await api.setAutoFetch(next);
    } catch (error) {
      autoFetchMinutes = previous;
      showError(error);
    }
  }

  async function changePullIntegration(next: PullIntegration) {
    pullIntegration = next;
    try {
      await api.setPullIntegration(next);
    } catch (error) {
      showError(error);
    }
  }

  /**
   * 终端偏好（默认终端类型与字号）：先更新界面再保存；保存失败只提示，已经生效的字号保留。
   * 缩放快捷键连续触发时合并到最后一次再保存。
   */
  let terminalPrefsTimer: ReturnType<typeof setTimeout> | null = null;
  function changeTerminalPrefs(next: TerminalPrefs) {
    terminalPrefs = { profile: next.profile ?? null, fontSize: clampFontSize(next.fontSize) };
    if (terminalPrefsTimer) clearTimeout(terminalPrefsTimer);
    terminalPrefsTimer = setTimeout(() => {
      terminalPrefsTimer = null;
      void api.setTerminalPrefs(terminalPrefs).catch(showError);
    }, 250);
  }

  function openTerminalSettings() {
    openSettings("terminal");
  }

  /** 设置里的「默认终端」下拉：打开时探测一次本机终端类型。 */
  async function loadTerminalProfiles() {
    if (terminalProfiles.length > 0) return;
    try {
      terminalProfiles = await api.terminalProfiles();
    } catch (error) {
      showError(error);
    }
  }

  async function changeFilesView(next: boolean) {
    filesViewEnabled = next;
    // 正在看文件时关掉：回到改动视图，不留一个看不见的当前视图。
    if (!next && workspaceView === "files") showChanges();
    try {
      await api.setFilesView(next);
    } catch (error) {
      showError(error);
    }
  }

  async function changeTagsView(next: boolean) {
    tagsViewEnabled = next;
    // 正在看标签时关掉：回到改动视图，不留一个看不见的当前视图。
    if (!next && workspaceView === "tags") showChanges();
    try {
      await api.setTagsView(next);
    } catch (error) {
      showError(error);
    }
  }

  let titlebarNavigationSerial = 0;
  async function changeTitlebarNavigation(next: boolean) {
    const previous = titlebarNavigation;
    const serial = ++titlebarNavigationSerial;
    titlebarNavigation = next;
    try {
      await api.setTitlebarNavigation(next);
    } catch (error) {
      if (serial === titlebarNavigationSerial) titlebarNavigation = previous;
      showError(error);
    }
  }

  /** 将当前已打开仓库同步至实验性多仓标签状态，不触发额外 I/O。 */
  function syncOpenedToTab(repo: OpenedRepository, activate: boolean) {
    const key = tabKeyFor(repo.summary.path);
    const knownWorktree = sidebarTrees?.value?.find((item) => tabKeyFor(item.path) === key);
    workbenchTabs.openTab(
      {
        path: repo.summary.path,
        name: repo.summary.name,
        host: repo.summary.host ?? null,
        remotePath: repo.summary.remotePath ?? null,
        linked: knownWorktree?.linked,
        mainPath: knownWorktree?.mainPath,
      },
      { activate },
    );
    workbenchTabs.updateFromSnapshot(repo.summary.path, repo.snapshot, {
      name: repo.summary.name,
      host: repo.summary.host ?? null,
      remotePath: repo.summary.remotePath ?? null,
      linked: knownWorktree?.linked,
      mainPath: knownWorktree?.mainPath,
    });
    const dirty = fileEditor.dirty(repo.summary.path).length > 0;
    const activeTerm = (repoTerminalCounts[key] ?? terminalCount) > 0;
    workbenchTabs.updateTabFlags(repo.summary.path, {
      hasUnsavedEdits: dirty,
      hasActiveTerminal: activeTerm,
    });
  }

  /**
   * R2：实验性新工作台架构无损双向切换。
   * - 写入在途（writeLocked / 远端待确认）禁止切换；
   * - 切回旧架构前先核查非活动标签的未保存文件编辑草稿并弹窗确认（保存 / 放弃 / 取消）；
   * - 仅在持久化成功后切换界面，双向切换完整保留当前仓库、提交草稿、审阅进度与终端会话。
   */
  async function changeExperimentalWorkbench(next: boolean) {
    if (next === experimentalWorkbench) return;
    if (experimentalWorkbenchBlockedReason) {
      notice(experimentalWorkbenchBlockedReason, "warn");
      return;
    }
    experimentalSwitching = true;
    try {
      if (!next) {
        const backgroundDirty = fileEditor.dirtyPathsExcluding(opened?.summary.path ?? null);
        if (backgroundDirty.length > 0) {
          const proceed = await confirmEditorLeaveEntries("切回经典单仓工作台架构", backgroundDirty);
          if (!proceed) return;
        }
      }
      if (typeof api.setExperimentalWorkbench === "function") {
        await api.setExperimentalWorkbench(next);
      }
      if (next) {
        if (workbenchTabs.tabs.length === 0) {
          workbenchTabs.hydrateFromStorage(recent);
        }
        if (opened) {
          syncOpenedToTab(opened, true);
        }
        clearInlineStash();
        experimentalWorkbench = true;
        live = "已开启实验性新工作台架构";
      } else {
        clearInlineStash();
        historyExternalRefFilter = null;
        workbenchTabs.closeOverview();
        experimentalWorkbench = false;
        live = "已切回经典单仓工作台架构";
      }
    } catch (error) {
      showError(error);
    } finally {
      experimentalSwitching = false;
    }
  }

  /** 对象分组独立读取。只取清单，完整快照仍由工作区刷新管理。 */
  function refreshWorkbenchSidebar(only?: SidebarSource) {
    const scope = objectScope;
    if (!inWorkbenchRepo || !scope) return;
    const { repo, generation } = scope;
    const current = () => inWorkbenchRepo && repositoryEpoch === scope.epoch &&
      opened?.summary.path === repo && opened.generation === generation;

    if (!only || only === "branches") {
      void objects.branches.load(scope, async () => {
        const result = typeof api.branchList === "function"
          ? await api.branchList(repo, generation, nextId())
          : await api.branchState(repo, generation, nextId());
        if (!Array.isArray(result?.branches) || result.generation < generation) throw new Error("分支清单不可用");
        return {
          generation: result.generation,
          branches: result.branches,
          defaultBranch: result.defaultBranch,
          mergeBases: result.mergeBases,
        };
      }, current);
    }
    if (!only || only === "tags") {
      void objects.tags.load(scope, async () => {
        const result = await api.tagState(repo, generation, nextId());
        if (!Array.isArray(result?.tags) || result.generation < generation) throw new Error("标签清单不可用");
        return result.tags;
      }, current);
    }
    if (!only || only === "worktrees") {
      void objects.worktrees.load(scope, async () => {
        const result = isRemoteRepositoryKey(repo)
          ? await api.linkedWorktreeOverview(repo)
          : await api.worktreeOverview([repo], nextId());
        if (!Array.isArray(result?.items)) throw new Error("工作树清单不可用");
        return result.items;
      }, current).then((items) => {
        if (!items || !current()) return;
        for (const item of items) {
          workbenchTabs.updateTabFlags(item.path, { linked: item.linked, mainPath: item.mainPath });
        }
      });
    }
    // 新端的 stashCount 已含完整记录；仅在缺失能力时才读旧版状态。
    if (!only || only === "stashes") {
      if (typeof api.stashCount !== "function" || (isRemoteRepositoryKey(repo) && !hasRemoteCapability(repo, "stashCount"))) {
        void objects.legacyStashes.load(scope, async () => {
          const state = await api.stashState(repo, false, generation, nextId());
          if (!Array.isArray(state?.records) || state.generation < generation) throw new Error("储藏清单不可用");
          return state.records;
        }, current);
      } else if (only === "stashes") void refreshStashCount();
    }
  }

  function evictRepositoryCaches(path: string) {
    if (!path) return;
    overviewStatusCache.delete(tabKeyFor(path));
    readingContexts.evict(path);
    sidebarContexts.evict(path);
    tagContexts.evict(path);
    evictFilesReading(path);
    historyView?.evictReading?.(path);
    if (historyPanel) {
      void historyPanel.then((mod) => mod.evictHistoryReading?.(path)).catch(() => {});
    }
    evictTagVerifyCache(path);
  }

  function confirmTerminalTabClose(
    title: string,
    message: string,
    targets: { name: string; detail: string }[],
  ): Promise<TabCloseTerminalChoice> {
    if (targets.length === 0) return Promise.resolve("keep");
    if (tabCloseTerminalConfirm) return Promise.resolve("cancel");
    return new Promise((resolve) => {
      tabCloseTerminalConfirm = { title, message, targets, resolve };
    });
  }

  function settleTabCloseTerminal(choice: TabCloseTerminalChoice) {
    const current = tabCloseTerminalConfirm;
    if (!current) return;
    tabCloseTerminalConfirm = null;
    current.resolve(choice);
  }

  function clearActiveRepository() {
    saveReadingContext();
    tagCreateTarget = null;
    revealTagName = null;
    if (draftTimer) clearTimeout(draftTimer);
    drafts.unload();
    repositoryEpoch += 1;
    fileEditor.retainRepository("");
    editOrigin = null;
    editRequest = null;
    dismissRepoToasts();
    discardBackupsRequest = null;
    opened = null;
    trail = emptyTrail();
    syncIssue = null;
    stashSummary = null;
    stashCountToken += 1;
    currentRemoteUrls = [];
    currentRemoteUrlsFor = null;
    currentRemoteUrlsSerial += 1;
    historyJumpHeadRequest = 0;
    loadedDiffOptionsKey = "";
    selectLocalReviewRepo(null);
    localReviewFiles = [];
    reviewSourceMode = "cliora";
    commitOptions = { ...DEFAULT_COMMIT_OPTIONS };
    commitTemplateWarning = null;
    commitTemplateConfigured = false;
    recentAuthors = [];
    activityLogOpen = false;
    activityErrorCount = 0;
    activityErrorSerial += 1;
    selected = null;
    selectedSet = [];
    diff = null;
    draft = "";
    commitError = null;
    pushFailure = null;
    pushRetry = false;
    stopRefreshIndicator();
    degraded = false;
    workspaceView = "changes";
    historyPath = null;
    filesNav = null;
    taskRequest = null;
    taskNav = null;
    taskHunk = null;
    taskScope = null;
    taskSelectedPath = null;
    taskReviewNav = null;
    taskReviewNote = null;
    taskModal = null;
    compareBase = null;
    compareHead = null;
    cloneOpen = false;
    paletteOpen = false;
    mergeInProgress = false;
    mergeAbortable = false;
    mergeOperation = "none";
    mergeCanContinue = false;
    bisectState = null;
    bisectBusyAction = null;
    bisectDirtyResetConfirm = false;
    bisectError = null;
    bisectInitialBad = null;
    bisectInitialGood = null;
    restoreFilePrompt = null;
    commitWorktreeDiffTarget = null;
    quickRewriteTarget = null;
    stashInitialOid = null;
    restoreDrawers();
    terminalOpen = false;
    terminalCount = 0;
    clearInlineStash();
    historyExternalRefFilter = null;
    workbenchTracking = null;
    branchSyncFor = null;
    workbenchTabs.deactivate();
  }

  function showOverview() {
    if (!experimentalWorkbench || switchBlocked(commandState)) return;
    if (reading) void cancelReading();
    inlineStashBranchPrompt = null;
    workbenchTabs.openOverview();
  }

  async function selectRepoTab(path: string) {
    if (switchBlocked(commandState)) {
      notice(switchBlockedReason(commandState));
      return;
    }
    backgroundTabs.resetBackoff();
    if (opened && samePath(opened.summary.path, path)) {
      if (reading) void cancelReading();
      workbenchTabs.activateTab(path);
      return;
    }
    if (!openingPath || !samePath(openingPath, path)) await openRecent(path);
  }

  function selectRelativeRepoTab(delta: 1 | -1) {
    const tabs = workbenchTabs.tabs;
    if (tabs.length < 2) return;
    const currentKey = opened ? tabKeyFor(opened.summary.path) : workbenchTabs.activeKey;
    const currentIndex = currentKey ? tabs.findIndex((tab) => tab.key === currentKey) : -1;
    const nextIndex =
      currentIndex < 0
        ? delta === 1 ? 0 : tabs.length - 1
        : (currentIndex + delta + tabs.length) % tabs.length;
    const target = tabs[nextIndex];
    if (target) void selectRepoTab(target.path);
  }

  function togglePinRepoTab(path: string) {
    if (switchBlocked(commandState)) {
      notice(switchBlockedReason(commandState));
      return;
    }
    const updated = workbenchTabs.togglePinTab(path);
    if (updated) {
      live = updated.pinned ? `已固定标签 ${updated.name}` : `已取消固定标签 ${updated.name}`;
    }
  }

  async function refreshRepoTab(path: string) {
    backgroundTabs.resetBackoff();
    if (opened && samePath(opened.summary.path, path)) {
      await refresh();
      return;
    }
    if (isRemoteRepositoryKey(path)) {
      notice("远端仓库需要先切换到该标签后再刷新状态。");
      return;
    }
    try {
      await backgroundTabs.readLocal([path], nextId());
      const tab = workbenchTabs.findTab(path);
      if (tab) live = `已刷新标签 ${tab.name} 的本地状态`;
    } catch (error) {
      showError(error);
    }
  }

  async function openTabExternalEditor(path: string) {
    await openExternalTool({ kind: "editor", repoPath: path, relativePath: null });
  }

  async function openTabTerminal(path: string, projectHostId?: string) {
    if (switchBlocked(commandState)) {
      notice(switchBlockedReason(commandState));
      return;
    }
    if (opened && samePath(opened.summary.path, path)) {
      if (workbenchTabs.overviewActive) workbenchTabs.activateTab(path);
      setTerminalDrawer(true);
      return;
    }
    await openRecent(path, undefined, undefined, projectHostId);
    if (opened && samePath(opened.summary.path, path)) {
      setTerminalDrawer(true);
    }
  }

  async function openOverviewSelectedTabs(rows: ProjectLocation[]) {
    const valid = rows.filter((row): row is ProjectLocation & { path: string } => Boolean(row.path));
    if (valid.length === 0) {
      notice("没有可打开的有效仓库位置。", "warn");
      return;
    }
    if (switchBlocked(commandState)) {
      notice(switchBlockedReason(commandState));
      return;
    }
    for (const row of valid) {
      workbenchTabs.openTab(
        {
          path: row.path,
          name: row.name,
          host: isRemoteRepositoryKey(row.path) ? row.host.replace(/^SSH\s*·\s*/, "") || null : null,
          remotePath: isRemoteRepositoryKey(row.path) ? row.displayPath : null,
        },
        { activate: false },
      );
    }
    backgroundTabs.resetBackoff();
    const first = valid[0];
    openOverviewLocation(first.path, first.projectHostId);
    if (valid.length > 1) {
      notice(`已在标签页中打开 ${valid.length} 个仓库。`);
    }
  }

  async function removeOverviewLocation(row: ProjectLocation) {
    if (row.path) {
      await forget(row.path);
      return;
    }
    manageOverviewLocation(row);
  }

  async function openOverviewFile(row: ProjectLocation, filePath: string) {
    if (!row.path || !filePath) return;
    if (switchBlocked(commandState)) {
      notice(switchBlockedReason(commandState));
      return;
    }
    if (opened && samePath(opened.summary.path, row.path)) {
      workbenchTabs.activateTab(row.path);
    } else {
      await openRecent(row.path, undefined, undefined, row.projectHostId);
      if (!opened || !samePath(opened.summary.path, row.path)) return;
    }
    clearInlineStash();
    showChanges();
    const matched = opened.snapshot.files.find((entry) => entry.path === filePath);
    if (matched) {
      const side: DiffSide = matched.unmerged || matched.unstaged || matched.untracked ? "unstaged" : "staged";
      if (fileQuery && !matched.path.toLowerCase().includes(fileQuery.trim().toLowerCase())) {
        fileQuery = "";
      }
      selectFile({ path: matched.path, side });
    }
  }

  type CloseTabMode = "single" | "others" | "right" | "clean";

  async function confirmClosingTabs(
    tabs: RepoTab[],
    mode: CloseTabMode,
  ): Promise<{ proceed: boolean; terminateTerminals: RepoTab[] }> {
    const terminals = tabs.filter((tab) => tab.hasActiveTerminal || (repoTerminalCounts[tab.key] ?? 0) > 0 ||
      (opened && samePath(opened.summary.path, tab.path) && terminalCount > 0));
    const batchLabel =
      mode === "others" ? "关闭其他仓库标签" :
      mode === "right" ? "关闭右侧仓库标签" :
      mode === "clean" ? "关闭干净仓库标签" :
      `关闭仓库标签 ${tabs[0].name}`;
    let terminateTerminals: RepoTab[] = [];
    // 先确认终端，再处理草稿，取消关闭不会提前丢弃编辑。
    if (terminals.length) {
      const choice = await confirmTerminalTabClose(
        mode === "single" ? "关闭包含活跃终端的标签" : "关闭包含活跃终端的多个标签",
        mode === "single"
          ? `仓库「${terminals[0].name}」仍有终端会话。可选择保留后台终端，或一并结束终端以释放内存。`
          : `以下 ${terminals.length} 个仓库仍有终端会话。可选择保留后台终端，或一并结束终端以释放内存。`,
        terminals.map((tab) => ({
          name: tab.name,
          detail: tab.remote && tab.host ? `${tab.host}:${tab.remotePath ?? tab.path}` : displayPath(tab.path),
        })),
      );
      if (choice === "cancel") return { proceed: false, terminateTerminals: [] };
      if (choice === "terminate") terminateTerminals = terminals;
    }
    const entries = tabs.flatMap((tab) => fileEditor.dirty(tab.path)
      .map(({ repository, path }) => ({ repository, path })));
    const draftOk = await confirmEditorLeaveEntries(batchLabel, entries);
    return { proceed: draftOk, terminateTerminals: draftOk ? terminateTerminals : [] };
  }

  async function teardownClosedTabTerminals(tabs: RepoTab[]) {
    for (const tab of tabs) {
      try {
        if (typeof api.terminalCloseRepo === "function") {
          await api.terminalCloseRepo(tab.path);
        }
      } catch (error) {
        notice(`结束仓库「${tab.name}」的终端失败：${normalizeError(error).message}`, "warn");
      }
      terminalPanel?.cleanupRepo?.(tab.path);
      recordTerminalCount(0, tab.path);
    }
  }

  let closingTabs = false;
  /** 先确认并打开接替仓库，成功后才改标签和恢复栈。总览中关闭标签不进入其他仓库。 */
  function closeRepoTabs(path: string, others = false) {
    return closeRepoTabsByMode(others ? "others" : "single", path);
  }

  async function closeRepoTabsByMode(mode: CloseTabMode, path?: string) {
    if (closingTabs || switchBlocked(commandState)) {
      notice(closingTabs ? "正在关闭仓库标签" : switchBlockedReason(commandState));
      return;
    }
    const target = path ? workbenchTabs.findTab(path) : null;
    if (mode !== "clean" && !target) return;
    let toClose: RepoTab[] = [];
    if (mode === "single" && target) {
      toClose = [target];
    } else if (mode === "others" && target) {
      toClose = workbenchTabs.tabs.filter((item) => item.key !== target.key && !item.pinned);
    } else if (mode === "right" && target) {
      const anchorIndex = workbenchTabs.tabs.findIndex((item) => item.key === target.key);
      if (anchorIndex >= 0) {
        toClose = workbenchTabs.tabs.filter((item, index) => index > anchorIndex && !item.pinned);
      }
    } else if (mode === "clean") {
      toClose = workbenchTabs.tabs.filter((item) => isTabClean(item));
      if (!toClose.length) {
        notice("没有可关闭的干净标签。");
        return;
      }
    }
    if (!toClose.length) return;
    const toCloseKeys = new Set(toClose.map((item) => item.key));
    const keptTabs = workbenchTabs.tabs.filter((item) => !toCloseKeys.has(item.key));
    const activePath = opened?.summary.path;
    const closesActive = Boolean(activePath && toClose.some((item) => samePath(item.path, activePath)));
    const epoch = repositoryEpoch;
    closingTabs = true;
    try {
      const opening = openingPath;
      if (reading && (closesActive || (opening && toClose.some((item) => samePath(item.path, opening))))) {
        await cancelReading();
      }
      const serial = readSerial;
      const { proceed, terminateTerminals } = await confirmClosingTabs(toClose, mode);
      if (!proceed) return;
      await tick();
      if (repositoryEpoch !== epoch || serial !== readSerial || !experimentalWorkbench ||
          switchBlocked(commandState) || (mode !== "clean" && path && !workbenchTabs.findTab(path))) return;
      if (toClose.some((tab) => fileEditor.dirty(tab.path).length)) {
        notice("编辑内容已变化，请重新确认关闭。", "warn");
        return;
      }

      if (closesActive && opened) {
        const candidate =
          mode === "others" && target
            ? target
            : mode === "single" && path
              ? workbenchTabs.localReplacement(path)
              : mode === "right"
                ? [...keptTabs].reverse().find((item) => !item.remote && !item.missing) ?? null
                : keptTabs.find((item) => !item.remote && !item.missing) ?? null;
        if (!workbenchTabs.overviewActive && candidate && !candidate.remote && !candidate.missing) {
          const switched = await openRecent(candidate.path);
          if (!switched || !opened || !samePath(opened.summary.path, candidate.path)) return;
        } else {
          if (pending && !await stopRemoteForSwitch(opened.summary.path)) return;
          if (repositoryEpoch !== epoch || serial !== readSerial || switchBlocked(commandState)) return;
          pending = "close-tab";
          try {
            if ((await flushDraft(drafts.path)) === false) return;
            if (!isRemoteRepositoryKey(opened.summary.path)) await api.closeRepository();
            if (repositoryEpoch !== epoch) return;
            clearActiveRepository();
          } catch (error) {
            showError(error);
            return;
          } finally {
            pending = null;
          }
        }
      }

      if (mode === "others" && path) workbenchTabs.closeOtherTabs(path);
      else if (mode === "right" && path) workbenchTabs.closeTabsToRight(path);
      else if (mode === "clean") workbenchTabs.closeCleanTabs();
      else if (path) workbenchTabs.closeTab(path);

      if (terminateTerminals.length > 0) {
        await teardownClosedTabTerminals(terminateTerminals);
      }
      for (const closedTab of toClose) {
        evictRepositoryCaches(closedTab.path);
      }
      if (closesActive && !opened && workbenchTabs.tabs.length) workbenchTabs.openOverview();
    } finally {
      closingTabs = false;
    }
  }

  async function reopenClosedRepoTab() {
    if (switchBlocked(commandState)) {
      notice(switchBlockedReason(commandState));
      return;
    }
    // openTab 只在原生打开成功后消费记录，失败和取消时可再次尝试。
    const restored = workbenchTabs.closedStack[0];
    if (!restored) return;
    const origin = document.activeElement;
    await selectRepoTab(restored.path);
    await tick();
    if (!opened || !samePath(opened.summary.path, restored.path) || !inWorkbenchRepo || hasInteractionLayer()) return;
    // 最后一条关闭记录恢复后，按钮会卸载。焦点仍在原处时交给恢复的标签。
    if (document.activeElement === document.body ||
        (document.activeElement === origin && origin?.closest("[data-repo-tabbar]"))) {
      document.querySelector<HTMLElement>('.repo-tab-main[aria-selected="true"]')?.focus({ preventScroll: true });
    }
  }

  function focusSidebarRefInHistory(target: SidebarRefTarget) {
    if (workbenchWriting) return;
    clearInlineStash();
    historyExternalRefSerial += 1;
    historyExternalRefFilter = {
      kind: target.kind === "local" ? "branch" : target.kind,
      name: target.name,
      oid: target.oid,
      serial: historyExternalRefSerial,
    };
    showHistory();
  }

  // 仅删除已明确确认的同一个储藏 OID。改变工作区的检出、应用、弹出都要求重新核对。
  async function deleteConfirmedStash(
    repo: string,
    generation: number,
    oid: string,
  ) {
    const epoch = repositoryEpoch;
    try {
      return await api.deleteStash(repo, oid, true, generation, nextId());
    } catch (error) {
      const failure = normalizeError(error);
      if (
        (failure.code === "stale" || failure.code === "stale_state") &&
        failure.generation !== undefined &&
        failure.generation > generation &&
        repositoryEpoch === epoch && opened?.summary.path === repo &&
        sidebarStashDeleteConfirm?.oid === oid && !commandState.remoteWriteBlocker
      ) {
        adoptGeneration(failure.generation);
        return await api.deleteStash(repo, oid, true, failure.generation, nextId());
      }
      throw error;
    }
  }

  async function switchBranchFromSidebar(name: string) {
    const current = opened;
    if (!current || writeLocked || !name.trim()) return;
    const repo = current.summary.path;
    pending = "switch";
    try {
      const nextState = await api.switchBranch(repo, name, current.generation, nextId());
      if (opened?.summary.path !== repo) return;
      applySnapshot(nextState.snapshot);
      recordRecentBranch(repo, name);
      recentBranchVersion += 1;
      void refreshBranchTracking();
      void refreshWorkbenchSidebar();
      notice(`已切换到分支 ${name}`);
    } catch (error) {
      handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  async function pushBranchFromSidebar(targetBranch: BranchRecord) {
    if (targetBranch.current) {
      runCommand("sync.push");
      return;
    }
    const current = opened;
    if (!current || writeLocked || targetBranch.remote) return;
    const repo = current.summary.path;
    pending = "push";
    try {
      const nextState = await api.pushLocalBranch(repo, targetBranch.name, current.generation, nextId());
      if (opened?.summary.path !== repo) return;
      if (nextState?.snapshot) applySnapshot(nextState.snapshot);
      void refreshBranchTracking();
      void refreshWorkbenchSidebar("branches");
      notice(`已推送分支 ${targetBranch.name}`);
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "no_remote" || failure.code === "auth_required") {
        openTask("branch");
        if (taskModal === "branch") branchInitialTab = "local";
      }
      handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  function openSidebarTagAction(tag: TagRecord, action: "checkout" | "push" | "delete") {
    clearInlineStash();
    if (tagsViewEnabled) {
      revealTagInView(tag.name);
      return;
    }
    openTask("branch");
    if (taskModal === "branch") {
      branchInitialTab = "tags";
      branchTagNameIntent = tag.name;
      branchTagActionIntent = action;
    }
  }

  async function toggleWorktreeLockFromSidebar(item: WorktreeItem) {
    const current = opened;
    if (!current || writeLocked || !item.linked || item.missing) return;
    const anchor = current.summary.path;
    const targetPath = isRemoteRepositoryKey(anchor)
      ? (parseRemoteRepositoryKey(item.path)?.path ?? item.path)
      : item.path;
    pending = item.locked ? "unlock-worktree" : "lock-worktree";
    try {
      const result = item.locked
        ? await api.unlockWorktree(anchor, targetPath, current.generation, nextId())
        : await api.lockWorktree(anchor, targetPath, null, current.generation, nextId());
      if (opened?.summary.path !== anchor) return;
      if (typeof result?.generation === "number") adoptGeneration(result.generation);
      void refreshWorkbenchSidebar("worktrees");
      refreshSwitcherOverview();
      const label = repositoryBaseName(item.path);
      notice(result?.note || (item.locked ? `已解锁工作区 ${label}。` : `已锁定工作区 ${label}。`));
    } catch (error) {
      handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  function removeWorktreeFromSidebar(item: WorktreeItem) {
    if (!opened || samePath(opened.summary.path, item.path)) return;
    const existing = recent.find((entry) => samePath(entry.path, item.path));
    const parsedRemote = parseRemoteRepositoryKey(item.path);
    const repo: RecentRepo = existing ?? {
      path: item.path,
      name: repositoryBaseName(item.path),
      openedAtMs: Date.now(),
      host: parsedRemote?.hostId ?? null,
      remotePath: parsedRemote?.path ?? null,
    };
    const head: RepoHead = {
      path: item.path,
      branch: item.branch,
      detached: item.detached,
      missing: item.missing,
      worktree: item.linked,
      mainPath: item.mainPath ?? opened.summary.path,
    };
    askRemoveWorktree(repo, head);
  }

  function pruneWorktreesFromSidebar() {
    if (!opened) return;
    const mainPath = sidebarTrees?.value?.find((entry) => !entry.linked)?.path ?? opened.summary.path;
    askPruneWorktrees(mainPath, repositoryBaseName(mainPath));
  }

  async function applyStashFromSidebar(record: StashRecord) {
    const current = opened;
    if (!current || writeLocked) return;
    const repo = current.summary.path;
    pending = "stash";
    try {
      const result = await api.applyStash(repo, record.oid, current.generation, nextId());
      if (opened?.summary.path !== repo) return;
      mergeSnapshot(result.snapshot);
      notice(result.note);
      if (result.conflicted) openConflict(result.conflictPaths[0] ?? "");
    } catch (error) {
      handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  async function popStashFromSidebar(record: StashRecord) {
    const current = opened;
    if (!current || writeLocked) return;
    const repo = current.summary.path;
    pending = "stash";
    try {
      const result = await api.popStash(repo, record.oid, current.generation, nextId());
      if (opened?.summary.path !== repo) return;
      mergeSnapshot(result.snapshot);
      notice(result.note);
      if (!result.kept && inlineStash?.oid === record.oid) {
        clearInlineStash();
      }
      void refreshStashCount();
      void refreshWorkbenchSidebar();
      if (result.conflicted) openConflict(result.conflictPaths[0] ?? "");
    } catch (error) {
      handleMutationError(error);
    } finally {
      pending = null;
    }
  }

  async function confirmDeleteSidebarStash() {
    const record = sidebarStashDeleteConfirm;
    const current = opened;
    if (!record || !current || sidebarStashDeleteBusy || writeLocked) return;
    const repo = current.summary.path;
    pending = "stash";
    sidebarStashDeleteBusy = true;
    try {
      const result = await deleteConfirmedStash(repo, current.generation, record.oid);
      if (opened?.summary.path !== repo) return;
      if (result?.snapshot) mergeSnapshot(result.snapshot);
      if (inlineStash?.oid === record.oid) {
        clearInlineStash();
      }
      sidebarStashDeleteConfirm = null;
      notice("已删除该储藏记录");
      void refreshStashCount();
      void refreshWorkbenchSidebar();
    } catch (error) {
      handleMutationError(error);
    } finally {
      pending = null;
      sidebarStashDeleteBusy = false;
    }
  }

  // 实验性模式下持续同步当前活动仓库快照到标签摘要。
  $effect(() => {
    if (!experimentalWorkbench || !opened) return;
    const current = opened;
    untrack(() => {
      syncOpenedToTab(current, !workbenchTabs.overviewActive);
    });
  });

  // 实验性模式下同步各标签的未保存编辑标记（响应式追踪 fileEditor 变更）。
  $effect(() => {
    if (!experimentalWorkbench) return;
    const dirtyKeys = new Set(fileEditor.dirtyRepositories().map((repo) => tabKeyFor(repo)));
    untrack(() => {
      for (const tab of workbenchTabs.tabs) {
        const dirty = dirtyKeys.has(tab.key);
        if (tab.hasUnsavedEdits !== dirty) {
          workbenchTabs.updateTabFlags(tab.path, { hasUnsavedEdits: dirty });
        }
      }
    });
  });

  // 终端的启动或关闭可能晚于换仓完成，数量始终回填到所属工作树。
  function recordTerminalCount(count: number, path: string) {
    const key = tabKeyFor(path);
    if (opened && samePath(opened.summary.path, path)) terminalCount = count;
    if ((repoTerminalCounts[key] ?? 0) !== count) {
      repoTerminalCounts = { ...repoTerminalCounts, [key]: count };
    }
    if (experimentalWorkbench) workbenchTabs.updateTabFlags(path, { hasActiveTerminal: count > 0 });
  }

  // 实验性模式开启或活动仓库/代次变化时按需加载统一侧栏对象清单。
  $effect(() => {
    const enabled = experimentalWorkbench;
    const repo = opened?.summary.path;
    const generation = opened?.generation;
    const overview = workbenchTabs.overviewActive;
    if (!enabled || !repo) {
      objects.reset();
      return;
    }
    if (overview) return;
    generation;
    untrack(() => {
      void refreshWorkbenchSidebar();
    });
  });

  // 实验性多标签模式下低频更新后台本机标签状态，不占用活动仓库写锁或污染 generation。
  $effect(() => {
    if (!experimentalWorkbench || !windowFocused || writeLocked) return;
    const active = workbenchTabs.activeKey;
    const count = workbenchTabs.tabs.length;
    if (count <= (active ? 1 : 0)) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleNext = (delay: number) => {
      if (disposed) return;
      timer = setTimeout(() => {
        if (disposed) return;
        const hasReader = typeof api.tabStatusPoll === "function" || typeof api.worktreeOverview === "function";
        const run = hasReader ? backgroundTabs.poll(nextId) : Promise.resolve();
        void run.finally(() => {
          scheduleNext(backgroundTabs.intervalMs);
        });
      }, delay);
    };
    scheduleNext(300);
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      backgroundTabs.invalidate();
    };
  });

  let tagSortSerial = 0;
  async function changeTagSort(next: TagSortOrder) {
    const previous = tagSort;
    const serial = ++tagSortSerial;
    tagSort = next;
    try {
      await api.setTagSort(next);
    } catch (error) {
      if (serial === tagSortSerial) tagSort = previous;
      showError(error);
    }
  }

  let historyMenuModeSerial = 0;
  async function changeHistoryMenuMode(next: HistoryMenuMode) {
    const previous = historyMenuMode;
    const serial = ++historyMenuModeSerial;
    historyMenuMode = next;
    try {
      await api.setHistoryMenuMode(next);
    } catch (error) {
      if (serial === historyMenuModeSerial) historyMenuMode = previous;
      showError(error);
    }
  }

  let diffAlgorithmSerial = 0;
  async function changeDiffAlgorithm(next: DiffAlgorithm) {
    const previous = diffAlgorithm;
    const serial = ++diffAlgorithmSerial;
    diffAlgorithm = next;
    try {
      await api.setDiffAlgorithm(next);
    } catch (error) {
      if (serial === diffAlgorithmSerial) diffAlgorithm = previous;
      showError(error);
    }
  }

  async function saveRepoAutolinks(rules: AutolinkRule[]) {
    const repo = opened?.summary.path;
    if (!repo) return;
    const saved = await api.setRepoAutolinks(repo, rules);
    const nextRules = Array.isArray(saved) ? saved : rules;
    autolinks = { ...autolinks, [repo]: nextRules };
  }

  async function changeBranchGroups(next: boolean) {
    branchGroups = next;
    try {
      await api.setBranchGroups(next);
    } catch (error) {
      showError(error);
    }
  }

  /**
   * 「创建 MR / PR」开关：setter 成功后才提交界面状态。
   * 与其它布尔设置不同，这里不先改后报错：写盘失败时开关必须停在旧值，
   * 不能让未保存的状态看起来已经持久化（R1）。
   */
  async function applyChangeRequests(next: boolean) {
    try {
      await api.setChangeRequestsEnabled(next);
      changeRequestsEnabled = next;
    } catch (error) {
      showError(error);
    }
  }

  async function persistWidths() {
    const submitted = widths;
    try {
      const saved = await api.setPanelWidths({
        sidebar: clampWidth(submitted.sidebar),
        files: clampWidth(submitted.files),
      });
      // 拖动另一个分隔条时，旧保存回执不能把新宽度覆盖回去。
      if (widths === submitted) widths = saved;
    } catch (error) {
      showError(error);
    }
  }

  /** 菜单事件没有按键目标，只看当前焦点是不是文本框。 */
  function textFocused(): boolean {
    return isTextEntry(document.activeElement);
  }

  /**
   * 当前视图的主列表：没有仓库时是最近仓库的第一行，改动视图是文件列表，
   * 历史是提交列表，文件视图是目录树。都已经在 Tab 序列里，这里只是给方向键一个入口。
   */
  function primaryList(): HTMLElement | null {
    const view = document.querySelector<HTMLElement>('.workbench-view[data-active="true"]') ?? document;
    if (experimentalOverviewActive) return document.querySelector<HTMLElement>('[data-workbench-overview] .inspect[tabindex="0"]');
    if (!opened) return document.querySelector<HTMLElement>(".welcome-recent > button");
    if (stashVisible) {
      return document.querySelector<HTMLElement>('[data-stash-inline-file][aria-current="true"]')
        ?? document.querySelector<HTMLElement>("[data-stash-inline-file]");
    }
    if (!visibleView || filesHidden) return null;
    if (workspaceView === "history") return view.querySelector<HTMLElement>("[data-history-back]") ?? view.querySelector<HTMLElement>(".history-list");
    if (workspaceView === "files") return view.querySelector<HTMLElement>('[role="tree"]');
    if (workspaceView === "tags") return view.querySelector<HTMLElement>('.tag-pane-row[tabindex="0"]');
    return view.querySelector<HTMLElement>('.file-list[role="listbox"]');
  }

  /**
   * 焦点不在任何控件上时（刚打开仓库、用 ⌘/Ctrl+数字切了视图、点过空白处），↑/↓ 直接进入主列表：
   * 不必先按几次 Tab 才能用键盘浏览。列表拿到焦点后把同一次按键转交给它，第一下就能移动选择。
   * 已经有焦点的控件、文本框和任何弹层都不受影响。
   */
  function enterPrimaryList(event: KeyboardEvent): boolean {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return false;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return false;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== document.documentElement) return false;
    if (layerAtKey) return false;
    const list = primaryList();
    if (!list) return false;
    event.preventDefault();
    list.focus({ preventScroll: true });
    // 最近仓库的行本身就是目标：聚焦第一行即可；列表容器则需要这次按键来移动选择。
    if (visibleView) list.dispatchEvent(new KeyboardEvent("keydown", { key: event.key, bubbles: true, cancelable: true }));
    return true;
  }

  /**
   * R8：消费本机 CLI 命令行唤起请求（冷启动与单实例热唤起共走同一串行队列）。
   * - 非法参数 / 非本地路径由 Rust 侧返回 error，仅展示明确提示，不改动当前仓库；
   * - 有活动对话框、写入锁或未保存编辑器草稿时严格遵守保护关卡，绝不静默打断或丢失草稿；
   * - 非 Git 目录由 addRepository 返回 not_repository，不执行 git init，原仓库保持不变。
   */
  async function handleCliLaunch(request: CliLaunchRequest) {
    if (request.kind === "error") {
      showError({ code: "cli_launch", message: request.message });
      return;
    }
    const targetPath = request.path?.trim();
    if (!targetPath) {
      showError({ code: "cli_launch", message: "命令行参数缺少有效的本地仓库路径。" });
      return;
    }
    if (
      openModalCount() > 0 ||
      taskModal !== null ||
      cloneOpen ||
      remotePickerOpen ||
      dependencyOpen ||
      confirmPath !== null ||
      restoreFilePrompt !== null
    ) {
      notice("请先关闭当前对话框，再从命令行打开其他仓库。", "warn");
      return;
    }
    if (switchBlocked(commandState)) {
      notice(switchBlockedReason(commandState), "warn");
      return;
    }
    if (opened && !samePath(opened.summary.path, targetPath)) {
      if (!(await confirmEditorLeave("按命令行参数打开仓库"))) return;
      if (switchBlocked(commandState)) {
        notice(switchBlockedReason(commandState), "warn");
        return;
      }
      if (pending !== null && SWITCH_INTERRUPTIBLE.has(pending)) {
        if (!(await stopRemoteForSwitch(opened.summary.path))) return;
      }
    }
    if (pending || reading) {
      notice(switchBlockedReason(commandState), "warn");
      return;
    }
    pending = "add";
    live = "正在打开命令行指定的仓库";
    try {
      if ((await flushDraft(drafts.path)) === false) return;
      await api.cancelReads().catch(() => undefined);
      const openedRepo = await api.addRepository(targetPath, nextId());
      if (opened && !samePath(opened.summary.path, openedRepo.summary.path)) {
        await closeCurrentRemoteSession();
      }
      banner = null;
      rememberOpened(openedRepo);
    } catch (error) {
      showError(error);
    } finally {
      pending = null;
    }
  }

  /** 键盘层：把按键翻成命令 id，再走与四个入口相同的 runCommand。 */
  function onWindowKeydown(event: KeyboardEvent) {
    if (workbenchWriting) return;
    // R7：输入法（IME）组字期间一律放行，不拦截任何全局按键。
    if (isImeComposing(event)) return;
    if (paletteOpen || remotePickerOpen) return;
    // 任务级 modal 层占着单槽（任务弹窗或只读阅读窗口）时按键全部让位：
    // 阅读窗口同样由 Modal 占层并让背景 inert，外壳键盘不能落到 inert 底下（R3/R6）。
    if (taskLayerOpen || cloneOpen || dependencyOpen || confirmPath !== null) return;
    // 「最近放弃」与「忽略规则」同样由 Modal 占层：外壳快捷键不落到它们底下。
    if (discardBackupsRequest !== null || ignoreRulesRequest !== null) return;
    if (!drawerSurface && enterPrimaryList(event)) return;
    if (event.key === "Escape") {
      if (drawerSurface) return;
      // 上面还有弹层时 Esc 只关那一层；输入框里的 Esc 归输入框。
      if (focusedReading && !layerAtKey && !event.defaultPrevented && !isTextEntry(event.target) &&
          !event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
        if (document.querySelector('.workbench-view[data-active="true"] [data-picking="true"]')) return;
        if ((event.target as Element | null)?.closest?.(".terminal-panel, .activity-log-panel, .blame-pane")) return;
        event.preventDefault();
        layout.setReading(false);
        return;
      }
      if (visibleView === "history" && !layerAtKey && (event.target === document.body || event.target === window)) {
        historyView?.onReadingKey(event);
      }
      if (multiActive && visibleView === "changes" && selected && !layerAtKey && !event.defaultPrevented && !isTextEntry(event.target)) {
        selectFile(selected);
      }
      return;
    }
    const id = shortcutCommand(event);
    if (!id) return;
    if (id.startsWith("workbench.") && (!experimentalWorkbench || event.defaultPrevented || event.repeat)) return;
    // 只看这次按键的目标。文本框里的组合键留给光标；文件切换、改动块和聚焦搜索在弹层打开时也让路。
    // 同步与分支切换会写远程或换工作区：弹层（仓库/分支切换器、右键菜单）开着时不让它们在背后发生。
    const editing = isTextEntry(event.target);
    const yieldsToLayer =
      id.startsWith("file.") ||
      id.startsWith("files.") ||
      id.startsWith("diff.hunk.") ||
      id.startsWith("review.") ||
      id.startsWith("sync.") ||
      id.startsWith("branch.") ||
      id === "view.find" ||
      id === "view.focus" ||
      id.startsWith("workbench.") ||
      (id === "dialog.shortcuts" && !event.metaKey && !event.ctrlKey);
    if (layerAtKey && (yieldsToLayer || writesDirectly(id))) return;
    if (yieldsToLayer && editing) return;
    // 焦点在逐行追溯面板里：换文件、跳改动块属于被盖住的视图，不能在看不见的地方生效；
    // 面板自己用 Alt ↑/↓ 换段，Alt B 仍可关闭面板。
    if (yieldsToLayer && id !== "file.blame" && id !== "file.back" && id !== "file.forward" && (event.target as HTMLElement | null)?.closest?.(".blame-pane")) return;
    if (editing) return;
    event.preventDefault();
    const command = commandById(id);
    if (!command) return;
    if (!commandAvailable(command, commandState)) {
      const reason = commandReason(command, commandState);
      if (reason) notice(reason);
      return;
    }
    runCommand(id);
  }

  /**
   * 鼠标侧键（后退 / 前进）：文件视图里走打开历史，差异类视图里走上一个 / 下一个文件。
   * 侧键的默认行为是让 WebView 整页后退，单页应用会因此丢掉状态，所以无论是否执行都拦下。
   * 弹层、对话框打开时让路：侧键不该在用户看不到的背景里换文件。
   */
  function onMouseSideButton(event: MouseEvent) {
    if (event.button !== 3 && event.button !== 4) return;
    event.preventDefault();
    if (event.type !== "mouseup") return;
    if (paletteOpen || remotePickerOpen || taskLayerOpen || cloneOpen || dependencyOpen || confirmPath !== null || hasInteractionLayer()) return;
    const back = event.button === 3;
    const ids = (workspaceView === "files" || trail[back ? "back" : "forward"].length)
      ? [back ? "file.back" : "file.forward"]
      : [back ? "file.prev" : "file.next"];
    for (const id of ids) {
      const command = commandById(id);
      if (command && commandAvailable(command, commandState)) {
        runCommand(id);
        return;
      }
    }
  }

  function sleep(ms: number) {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  function nextPaint(): Promise<{ elapsed: number; painted: boolean }> {
    const started = performance.now();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (painted: boolean) => {
        if (settled) return;
        settled = true;
        resolve({ elapsed: performance.now() - started, painted });
      };
      const timer = setTimeout(() => finish(false), 48);
      requestAnimationFrame(() => {
        clearTimeout(timer);
        finish(true);
      });
    });
  }

  async function waitForDiff(path: string) {
    const started = performance.now();
    while (performance.now() - started < 30000) {
      if (diff && diff.path === path && !diffLoading) return diff;
      if (diffError && !diffLoading) throw new Error(diffError);
      await sleep(16);
    }
    throw new Error("差异未在时限内显示");
  }

  async function refreshTimes(count: number) {
    const samples: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const started = performance.now();
      if ((await refresh()) !== true) throw new Error("仓库状态刷新失败");
      await nextPaint();
      samples.push(performance.now() - started);
    }
    return samples;
  }

  async function diffCycle(paths: string[], count: number) {
    const cached: number[] = [];
    const uncached: number[] = [];
    const truncated: boolean[] = [];
    const samplesMs: number[] = [];
    const seen = new Set<string>();
    if (paths.length === 0 || count <= 0) return { cached, uncached, truncated, samplesMs };
    for (let index = 0; index < count; index += 1) {
      const path = paths[index % paths.length];
      const started = performance.now();
      selectFile({ path, side: "unstaged" });
      const result = await waitForDiff(path);
      const elapsed = performance.now() - started;
      samplesMs.push(elapsed);
      truncated.push(result.truncated || result.summary.includes("预览上限"));
      if (seen.has(path)) cached.push(elapsed);
      else {
        seen.add(path);
        uncached.push(elapsed);
      }
    }
    return { cached, uncached, truncated, samplesMs };
  }

  async function scrollFrames(frames: number) {
    const list = document.querySelector<HTMLElement>(".file-list");
    if (!list) return { samples: [], painted: false };
    const samples: number[] = [];
    let painted = true;
    list.scrollTop = 0;
    for (let index = 0; index < frames; index += 1) {
      list.scrollTop += 48;
      const frame = await nextPaint();
      painted &&= frame.painted;
      if (index > 0) samples.push(frame.elapsed);
    }
    return { samples, painted };
  }

  function selectionKey() {
    return selected ? `${selected.side}:${selected.path}` : "";
  }

  function paletteInput(): HTMLElement | null {
    const input = document.getElementById("palette-input");
    return input instanceof HTMLElement ? input : null;
  }

  async function feedbackSamples(count: number, plan?: { cloneUrl?: string; cloneParent?: string }) {
    const samples: number[] = [];
    const operations: string[] = [];
    let painted = true;
    let started = true;
    const cloneUrl = plan?.cloneUrl ?? "";
    const cloneParent = plan?.cloneParent ?? "";
    for (let index = 0; index < count; index += 1) {
      const kind = (["clone", "sync", "commit"] as const)[index % 3];
      const expected = kind === "clone" ? "正在克隆" : kind === "sync" ? "正在检查远程" : "正在创建本地提交";
      const startedAt = performance.now();
      const task =
        kind === "clone"
          ? cloneUrl && cloneParent
            ? cloneRepo(cloneUrl, cloneParent, `feedback-${index}`)
            : Promise.reject(new Error("没有克隆目标"))
          : kind === "sync"
            ? runSync("fetch", (path, generation, credential) => api.fetchRemote(path, generation, nextId(), ...credentialArgs(credential)))
            : commitMeasured(`测量反馈 ${index}`);
      const guarded = Promise.resolve(task).then(
        () => undefined,
        () => undefined,
      );
      const saw = live === expected;
      const frame = await nextPaint();
      painted &&= frame.painted && saw;
      if (!saw) started = false;
      samples.push(performance.now() - startedAt);
      operations.push(kind);
      await guarded;
    }
    return { samples, painted, operations, started };
  }

  async function measurePaletteFocus() {
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: mac, ctrlKey: !mac, bubbles: true }));
    await tick();
    const input = paletteInput();
    const shortcutFocused = input !== null && document.activeElement === input;
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await tick();
    return shortcutFocused;
  }

  async function keyboardAndTheme() {
    const themes: string[] = [];
    await changeTheme("light");
    themes.push(document.documentElement.dataset.theme ?? "");
    await changeTheme("dark");
    themes.push(document.documentElement.dataset.theme ?? "");
    const shortcutFocused = await measurePaletteFocus();
    const list = document.querySelector<HTMLElement>('[data-view-scope="changes"][data-active="true"] .file-list');
    list?.focus();
    const press = (key: string) => list?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    press("Home");
    await tick();
    const before = selectionKey();
    press("ArrowDown");
    await tick();
    const moved = selectionKey();
    press("ArrowUp");
    await tick();
    const after = selectionKey();
    const selectionChanged = moved.length > 0 && after.length > 0 && moved !== before && after !== moved;
    return {
      theme: themes,
      shortcutFocused,
      selectionChanged,
      selectionBefore: before,
      selectionMoved: moved,
      selectionAfter: after,
      keyboard: shortcutFocused && selectionChanged,
    };
  }

  function startMeasuredRead(path: string) {
    let observe!: (read: { serial: number; cancelled: Promise<boolean> }) => void;
    const issued = new Promise<{ serial: number; cancelled: Promise<boolean> }>((resolve) => { observe = resolve; });
    const opening = openRecent(path, (serial, request) => {
      const cancelled = request.then(() => false, (error: unknown) => normalizeError(error).code === "cancelled");
      observe({ serial, cancelled });
    });
    return { opening, issued: Promise.race([issued, opening.then(() => null)]) };
  }

  async function cancelDuringOpen(slowRepo: string, nextRepo: string) {
    const normalizePath = (value: string) => value.replace(/\/+$/, "").replace(/^\/private/, "");
    const first = startMeasuredRead(slowRepo);
    const firstRead = await first.issued;
    let keyboard = false;
    let clickedCancel = false;
    if (firstRead && (await nextPaint()).painted && reading && firstRead.serial === readSerial) {
      keyboard = (await measurePaletteFocus()) && reading && firstRead.serial === readSerial;
      const cancelButton = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("取消读取"));
      if (cancelButton && !cancelButton.disabled && reading && firstRead.serial === readSerial) {
        clickedCancel = true;
        cancelButton.click();
      }
    }
    await first.opening;
    // 忽略迟到的成功响应能保护界面，原生返回 cancelled 才证明该次读取确实被打断。
    const firstCancelled = (await firstRead?.cancelled) === true;
    const cancelled =
      clickedCancel && firstCancelled &&
      live.includes("已取消读取") &&
      normalizePath(opened?.summary.path ?? "") !== normalizePath(slowRepo);
    const second = startMeasuredRead(slowRepo);
    const secondRead = await second.issued;
    const switchedDuringRead =
      secondRead !== null && (await nextPaint()).painted && reading && secondRead.serial === readSerial;
    if (switchedDuringRead) await openRecent(nextRepo);
    await second.opening;
    const secondCancelled = (await secondRead?.cancelled) === true;
    const switched =
      switchedDuringRead && secondCancelled && Boolean(opened && normalizePath(opened.summary.path) === normalizePath(nextRepo));
    return {
      cancelled,
      switched,
      keyboard,
      readStarted: firstCancelled && secondCancelled,
    };
  }

  async function cloneRepo(url: string, parent: string, name: string) {
    pending = "clone";
    live = "正在克隆";
    try {
      const result = await api.cloneRepository(url, parent, name, nextId());
      banner = null;
      // 这条路径一定切换到克隆好的仓库：切换前结束当前远端会话。
      await closeCurrentRemoteSession();
      rememberOpened(result.opened);
      live = `已克隆 ${result.path}`;
      return result.path;
    } finally {
      pending = null;
    }
  }

  async function stageFirstMeasured() {
    const current = opened;
    if (!current) throw new Error("没有打开的仓库");
    const file = current.snapshot.files.find((item) => item.unstaged !== "none" || item.untracked);
    if (!file) throw new Error("没有可暂存的改动");
    selectFile({ path: file.path, side: "unstaged" });
    const currentDiff = await waitForDiff(file.path);
    const hunk = currentDiff.hunks.find((item) => item.stageable);
    if (!hunk) throw new Error("没有可暂存的完整代码块");
    await stageHunk(hunk);
    return { path: file.path, hunks: currentDiff.hunks.length };
  }

  async function commitMeasured(message: string) {
    const current = opened;
    if (!current) throw new Error("没有打开的仓库");
    onDraftInput(message);
    live = "正在创建本地提交";
    const result = await api.commitChanges(current.summary.path, message, current.generation, nextId());
    if (opened?.summary.path !== current.summary.path) return;
    draft = "";
    applySnapshot(result.snapshot);
    live = `已提交 ${shortOid(result.oid)}`;
  }

  async function pushMeasured() {
    const current = opened;
    if (!current) throw new Error("没有打开的仓库");
    live = "正在推送";
    const snapshot = await api.pushBranch(current.summary.path, current.generation, nextId());
    if (opened?.summary.path !== current.summary.path) return;
    applySnapshot(snapshot);
    live = "推送已完成，没有强行推送。";
  }

  async function mergeMeasured(source: string, content: string) {
    const current = opened;
    if (!current) throw new Error("没有打开的仓库");
    const epoch = repositoryEpoch;
    live = "正在合并";
    const session = await api.startMerge(current.summary.path, source, null, "merge", current.generation, nextId());
    applySnapshot(session.snapshot);
    openTask("merge");
    const conflict = session.conflicts[0];
    if (!conflict) throw new Error("没有出现冲突");
    const path = current.summary.path;
    let view;
    try {
      view = await api.conflictView(path, conflict.path, session.generation, nextId());
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined || repositoryEpoch !== epoch) throw error;
      // The watcher can advance generation for the merge's own writes. Refresh
      // the read once, with the same conflict set and merge still in progress.
      const latest = await api.mergeSession(path, failure.generation, nextId());
      if (repositoryEpoch !== epoch ||
          latest.operation !== session.operation || latest.headOid !== session.headOid ||
          latest.source !== session.source || latest.target !== session.target ||
          latest.conflicts.length !== session.conflicts.length ||
          !session.conflicts.every((entry, index) =>
            entry.path === latest.conflicts[index].path && entry.kind === latest.conflicts[index].kind)) throw error;
      view = await api.conflictView(path, conflict.path, latest.generation, nextId());
    }
    if (repositoryEpoch !== epoch) throw new Error("合并测量的仓库已切换");
    const resolved = await api.resolveConflict(
      current.summary.path,
      conflict.path,
      "text",
      content,
      view.generation,
      nextId(),
    );
    const done = await api.completeMerge(current.summary.path, "合并分支", resolved.generation, nextId());
    applySnapshot(done.snapshot);
    live = `已完成合并 ${shortOid(done.oid)}`;
    return done.oid;
  }

  onMount(() => {
    void loadProjects(true);
    let disposed = false;
    const stopDrag: (() => void)[] = [];
    const registerDrag = async <T,>(name: string, handler: (payload: T) => void) => {
      const stop = await listenEvent<T>(name, (payload) => {
        if (!disposed) handler(payload);
      });
      if (disposed) stop();
      else stopDrag.push(stop);
    };
    void Promise.all([
      registerDrag<{ position?: { x: number; y: number } }>("tauri://drag-enter", (event) => {
        draggingRepository = !dragOverTerminal(event.position);
      }),
      registerDrag<{ position?: { x: number; y: number } }>("tauri://drag-over", (event) => {
        // 拖进终端时收起「拖入仓库」的整窗提示，只高亮那一格终端；移出终端再显示回来。
        draggingRepository = !dragOverTerminal(event.position);
      }),
      registerDrag("tauri://drag-leave", () => {
        draggingRepository = false;
        terminalPanel?.dragEnd();
      }),
      registerDrag<{ paths: string[]; position?: { x: number; y: number } }>("tauri://drag-drop", (event) => {
        const point = dropPoint(event.position);
        if (point && remoteKey && terminalDropAllowed() && terminalPanel?.dragOver(point.x, point.y)) {
          draggingRepository = false;
          terminalPanel.dragEnd();
          notice("请从文件树使用「路径 → 插入到终端」，将 SSH 主机上的路径插入终端。");
          return;
        }
        if (point && terminalDropAllowed() && terminalPanel?.dropPaths(event.paths, point.x, point.y)) {
          draggingRepository = false;
          return;
        }
        terminalPanel?.dragEnd();
        void dropRepository(event.paths);
      }),
    ]).catch((error) => { if (!disposed) showError(error); });
    let stopFocus = () => {};
    let stopBlur = () => {};
    let stopRepo = () => {};
    let stopCommit = () => {};
    let stopSearch = () => {};
    let stopMedia = () => {};
    let stopUpdate = () => {};
    let stopClioraLink = () => {};
    let stopExit = () => {};
    // 关窗监听独立于仓库、Cliora 与更新初始化，注册完成后才通知原生端接管退出。
    void Promise.resolve(listenEvent<ExitRequest>(TERMINAL_CLOSE_REQUESTED_EVENT, (payload) => {
      if (disposed || !payload || (exitRequest && exitRequest.requestId === payload.requestId)) return;
      if (editLeave) {
        void exitGuard("cancel", payload.requestId).catch(showError);
        return;
      }
      exitRequest = payload;
    })).then(async (stop) => {
      if (typeof stop !== "function") return;
      if (disposed) return stop();
      stopExit = stop;
      await exitGuard("ready");
    }).catch((error) => { if (!disposed) showError(error); });
    let stopCliOpenRepo = () => {};
    let cliEventReceived = false;
    const keyListener = (event: KeyboardEvent) => onWindowKeydown(event);
    const layerListener = () => {
      layerAtKey = hasInteractionLayer();
    };
    window.addEventListener("keydown", layerListener, true);
    window.addEventListener("keydown", keyListener);
    // ⌘/Ctrl A 收窄到焦点所在的阅读区域，不再把整个窗口的界面文字一起选中。
    window.addEventListener("keydown", scopedSelectAll);
    // 窗口宽度决定左栏的渲染上限（fitPaneWidth）。
    const onResize = () => {
      windowWidth = currentWindowWidth();
    };
    const onWindowFocus = () => {
      refreshProjectsOnFocus();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("focus", onWindowFocus);
    const stopAutoFetch = autoFetch.start();
    window.addEventListener("mousedown", onMouseSideButton);
    window.addEventListener("mouseup", onMouseSideButton);
    if (typeof window.matchMedia === "function") {
      const media = window.matchMedia(DARK_QUERY);
      const onChange = (event: MediaQueryListEvent) => {
        systemDark = event.matches;
      };
      media.addEventListener("change", onChange);
      stopMedia = () => media.removeEventListener("change", onChange);
    }
    const settingsReady = loadSettings();
    // 让所有 CLI 唤起（含早于 settings 返回的热唤起）都排在 loadSettings() 之后执行，避免覆盖 recent。
    cliLaunchQueue = settingsReady.then(() => undefined, () => undefined);
    // R8：单实例热唤起事件优先注册，确保在 takeCliLaunch 消费冷启动之前就已就位，不遗漏热唤起；
    // 收到事件后同时消费一次 takeCliLaunch 清空后端 PendingCliLaunch 槽位，防止 WebView 重载回放。
    const cliListenerReady = Promise.resolve(
      listenEvent<CliLaunchRequest>("cli-open-repo", (payload) => {
        if (!payload || disposed) return;
        cliEventReceived = true;
        if (typeof api.takeCliLaunch === "function") {
          void Promise.resolve(api.takeCliLaunch()).catch(() => null);
        }
        cliLaunchQueue = cliLaunchQueue.then(() => handleCliLaunch(payload)).catch(showError);
      }),
    ).then((stop) => {
      if (typeof stop !== "function") return;
      if (disposed) stop();
      else stopCliOpenRepo = stop;
    });
    void (async () => {
      stopFocus = await listenEvent("window-focused", () => {
        windowFocused = true;
        void refresh();
        refreshProjectsOnFocus();
      });
      stopBlur = await listenEvent("window-blurred", () => {
        windowFocused = false;
      });
      stopSearch = await listenEvent("menu-search", () => {
        if (textFocused()) return;
        openPalette();
      });
      stopCommit = await listenEvent("menu-commit", () => {
        if (textFocused() || hasInteractionLayer() || !visibleView || paletteOpen) return;
        // 原生菜单没有禁用原因的展示位，保留空摘要、未暂存和冲突的就地提示。
        void commitLocal();
      });
      stopRepo = await listenEvent<RepoChanged>("repo-changed", (event) => {
        if (!opened || event.path !== opened.summary.path) return;
        opened = { ...opened, generation: Math.max(opened.generation, event.generation) };
        degraded = degraded || event.degraded;
        void refresh();
      });
      // 启动自动检查发现新版本时后端 emit twiglane:update-available；非原生环境内部不注册。
      // 一次性提醒只挂在事件路径（手动检查写 offer 不经过这里），同版本重复到达也不会再打扰（T3）。
      stopUpdate = await watchUpdateAvailable((offer) => {
        notice(`发现新版本 ${offer.version}，可从状态栏入口或设置安装。`);
      });
      // Subscribe while restoring, but serialize every native prepare AFTER old pending opens expire.
      // A hot/cold link arriving during bootstrap cannot be cleared by a late resetPending RPC.
      const epoch = clioraSourceEpoch();
      const restoreSources = (async () => {
        try {
          const restored = await api.clioraReviewSources(true);
          if (restored && Array.isArray(restored.sources) && hydrateClioraReviews(restored.sources, epoch)) {
            if (restored.sources.length) clioraSourcesNotice = "已恢复本次运行的审查来源与各仓库结果；返回时仍会复核真实 Git 状态。";
            if (restored.expiredPending) clioraSourcesNotice += ` ${restored.expiredPending} 条尚未接受的来源已失效，请从原 Cliora 会话重新发起。`;
          }
        } catch {
          clioraSourcesNotice = "未能恢复本次运行的来源，请重试打开窗口；应用进程重启后需从原 Cliora 会话重新发起。";
        }
      })();
      clioraLinkQueue = restoreSources;
      stopClioraLink = await watchClioraReviewLinks((url) => {
        if (url.startsWith("twiglane://remote-review")) {
          clioraLinkQueue = clioraLinkQueue.then(() => handleRemoteReviewLink(url)).catch(showError);
          return;
        }
        if (url.startsWith("twiglane://workspace")) {
          clioraLinkQueue = clioraLinkQueue.then(() => handleWorkspaceLink(url)).catch(showError);
          return;
        }
        clioraLinkQueue = clioraLinkQueue.then(() => handleClioraLink(url)).catch(showError);
      });
      await restoreSources;
    })();
    const poll = window.setInterval(() => {
      if (shouldPoll(degraded, windowFocused, opened !== null)) void refresh();
    }, FALLBACK_POLL_MS);
    void Promise.all([settingsReady, cliListenerReady]).then(async () => {
      if (!disposed && typeof api.takeCliLaunch === "function" && !cliEventReceived) {
        const initialCli = await Promise.resolve(api.takeCliLaunch()).catch(() => null);
        if (!disposed && initialCli && !cliEventReceived) {
          cliLaunchQueue = cliLaunchQueue.then(() => handleCliLaunch(initialCli)).catch(showError);
        }
      }
      if (disposed) return;
      startDesktopMeasure({
        openRepo: async (path) => { await openRecent(path); },
        cloneRepo,
        stageFirstHunk: stageFirstMeasured,
        commit: commitMeasured,
        push: pushMeasured,
        merge: mergeMeasured,
        refreshTimes,
        diffCycle,
        scrollFrames,
        feedbackSamples,
        keyboardAndTheme,
        cancelDuringOpen,
        sleep,
        getOpened: () =>
          opened
            ? {
                path: opened.summary.path,
                head: opened.snapshot.branch.headOid,
                changes: opened.snapshot.files.length,
                generation: opened.generation,
              }
            : null,
      });
    });
    return () => {
      disposed = true;
      stopDrag.forEach((stop) => stop());
      window.removeEventListener("keydown", layerListener, true);
      window.removeEventListener("keydown", keyListener);
      window.removeEventListener("keydown", scopedSelectAll);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("focus", onWindowFocus);
      stopAutoFetch();
      window.removeEventListener("mousedown", onMouseSideButton);
      window.removeEventListener("mouseup", onMouseSideButton);
      window.clearInterval(poll);
      if (draftTimer) clearTimeout(draftTimer);
      stopFocus();
      stopBlur();
      stopRepo();
      stopCommit();
      stopSearch();
      stopMedia();
      stopUpdate();
      stopClioraLink();
      stopExit();
      stopCliOpenRepo();
    };
  });
  /** 同步状态与动作：标题栏和工作台工具栏用同一份。 */
  let syncProps = $derived({
    upstreamMissing,
    ahead,
    behind,
    remoteState,
    remoteCheckedAtMs: opened?.snapshot.branch.remoteCheckedAtMs ?? null,
    autoFetchFailure: autoFetch.failure,
    lastSyncFailure: remoteKey && remoteRepoState?.connected === false ? "offline" : syncIssue ?? (visiblePushFailure ? "push" : null),
    onResolveConflicts: conflictCount ? () => runCommand("task.merge") : undefined,
    pending: syncPending,
    remoteBusy: pending !== null && REMOTE_PENDING.has(pending),
    remotes: remoteNames,
    upstream: opened?.snapshot.branch.upstream ?? null,
    cancelling: syncCancelling,
    pendingCommits: pendingPush && opened && pendingPush.repo === opened.summary.path ? pendingPush : null,
    forcePushAvailable,
    onFetch: () => runCommand("sync.fetch"),
    onPull: () => runCommand("sync.pull"),
    onPush: () => runCommand("sync.push"),
    onSyncOpen: () => void loadRemoteNames(),
    onLoadPending: () => void loadPendingPush(),
    onRevealCommit: revealCommit,
    onForcePush: () => runCommand("sync.forcePush"),
    onPushTo: pushTo,
    onPushAll: pushToAll,
    onCancelSync: cancelSync,
    onRemote: () => runCommand("task.remote"),
  });
</script>

<div class="sr-only" aria-live="polite">{live}</div>
<div class="shell" class:shell-workbench={experimentalWorkbench} style:--wb-inset={WORKBENCH_INSET + "px"}>
  {#if draggingRepository}
    <div class="repository-drop-hint" role="status">
      <Icon name="folder-open" size={32} />
      <strong>松开以打开仓库文件夹</strong>
      <span>一次拖入一个文件夹</span>
    </div>
  {/if}
  <TitleBar
    repo={experimentalOverviewActive ? null : (opened?.summary ?? null)}
    branch={opened && !experimentalOverviewActive ? branchText : null}
    detached={opened?.snapshot.branch.detached ?? false}
    hideRepoSwitch={experimentalWorkbench}
    tabs={experimentalWorkbench ? workbenchTabBar : undefined}
    navigation={titlebarNavigation && !experimentalOverviewActive ? navigationState : null}
    {...syncProps}
    {theme}
    disabled={writeLocked}
    onPalette={() => runCommand("palette.open")}
    openSwitcher={switcher?.kind ?? null}
    onRepo={(anchor) => toggleSwitcher("repo", anchor)}
    onBranch={(anchor) => toggleSwitcher("branch", anchor)}
    {branchSync}
    onTheme={(next) => runCommand(`theme.${next}`)}
    onSettings={() => runCommand("task.settings")}
    repoNames={badgeNames}
    onOpenExternalEditor={opened
      ? () => {
          if (opened) void openExternalTool({ kind: "editor", repoPath: opened.summary.path, relativePath: null });
        }
      : undefined}
    onOpenExternalTerminal={opened ? () => runCommand("external.openTerminal") : undefined}
    externalToolsDisabledReason={externalToolDisabledReason}
    externalToolEntries={opened ? repoExternalToolEntries : null}
    identityLabel={opened && repoIdentity?.repo === opened.summary.path ? repoIdentity.label : null}
    onIdentity={opened ? () => runCommand("task.identity") : undefined}
    onIgnoreRules={opened ? openIgnoreRules : undefined}
    ignoreRulesDisabledReason={ignoreRulesReason}
    onDiscardBackups={opened ? () => openDiscardBackups() : undefined}
    onRevealRepo={opened ? () => { if (opened) void revealRepoRoot(opened.summary.path); } : undefined}
    onCopyRepoPath={opened ? () => runCommand("repo.copyPath") : undefined}
  >
    {#snippet context()}
      <!-- 业务项目只在建过项目后出现：没有项目的用户不必看到这个概念，管理入口留在仓库弹层与命令面板里。
           可见的是一枚短标签：项目名 + 必要时的「项目外 / 名单待处理」字样，读屏仍读到完整的项目说明。 -->
      {#if projects.projects.length > 0 || selectedProject}
        <SelectMenu
          class={`project-chip${selectedProject ? " selected" : ""}${projectProblem ? " problem" : ""}${projectOutside ? " outside" : ""}`}
          variant="chip"
          titlebarControl
          label="业务项目"
          disabled={workbenchWriting}
          value={selectedProjectId ?? ""}
          title={projectProblem ? `名单快照待处理：${projectProblem}` : projectOutside ? `当前仓库不在此项目中：${selectedProject?.manifest.name ?? ""}` : selectedProject ? `${selectedProject.manifest.name} · ${selectedProject.manifest.repositories.length} 个仓库` : "未选择项目：仓库列表显示最近使用"}
          options={projectMenuOptions}
          actions={[{ id: "manage", label: "管理项目…", icon: "settings", disabledReason: writeLocked ? switchBlockedReason(commandState) : null, run: manageProjects }]}
          optionMenu={projectOptionMenu}
          searchPlaceholder="搜索项目"
          width={320}
          trigger={projectChipContent}
          onChange={(value) => selectProject(value || null)}
        />
        {#if projectProblem}<span class="sr-only project-context-error" role="status">名单快照待处理：{projectProblem}</span>{/if}
      {/if}
      {#if opened}<span class="sr-only project-context-path">{selectedProject ? currentProjectMember ? selectedProject.manifest.name : "当前仓库不在此项目中" : "独立打开"} / {currentProjectRepository?.name ?? opened.summary.name} · {opened.summary.path}</span>{/if}
    {/snippet}
  </TitleBar>
  {#snippet workbenchTabBar()}
    <RepoTabBar
      bind:this={repoTabBar}
      tabs={workbenchTabs.tabs}
      {openingPath}
      activePath={opened?.summary.path ?? null}
      overviewActive={workbenchTabs.overviewActive}
      overviewBadge={workbenchOverviewBadge}
      closedCount={workbenchTabs.closedStack.length}
      disabled={switchBlocked(commandState)}
      disabledReason={switchBlocked(commandState) ? switchBlockedReason(commandState) : null}
      reserveWindowControls={false}
      embedded
      onSelectTab={selectRepoTab}
      onMoveTab={(path, index) => workbenchTabs.moveTab(path, index)}
      onTogglePinTab={togglePinRepoTab}
      onCloseTab={(path) => closeRepoTabs(path)}
      onCloseOtherTabs={(path) => void closeRepoTabs(path, true)}
      onCloseTabsToRight={(path) => void closeRepoTabsByMode("right", path)}
      onCloseCleanTabs={() => void closeRepoTabsByMode("clean")}
      onRefreshTab={(path) => void refreshRepoTab(path)}
      onOpenExternalEditor={(path) => void openTabExternalEditor(path)}
      onOpenTabTerminal={(path) => void openTabTerminal(path)}
      onRevealTab={(path) => void revealRepoRoot(path)}
      onCopyTabPath={(path) => void copyPath(path)}
      onReopenClosed={() => void reopenClosedRepoTab()}
      onAddRepo={(anchor) => toggleSwitcher("repo", anchor)}
      onOpenOverview={showOverview}
    />
  {/snippet}


  <!-- 标题栏项目标签的可见内容：图标 + 项目名 +「项目外 / 名单待处理」。名称可省略，状态字不参与省略。 -->
  {#snippet projectChipContent()}
    <Icon name="layers" size={14} />
    <span class="select-menu-text" class:is-placeholder={!selectedProject}>{selectedProject?.manifest.name ?? "全部仓库"}</span>
    {#if projectScopeTag}<span class="project-chip-tag" data-project-scope-tag={projectScopeTone}>{projectScopeTag}</span>{/if}
  {/snippet}
  {#snippet projectSwitcherNote()}
    <div class="project-switcher-note">
      <span>{selectedProject ? `${selectedProject.manifest.name} · ${selectedProject.manifest.repositories.length} 个仓库${projectAvailableCount < selectedProject.manifest.repositories.length ? ` · 可用 ${projectAvailableCount} 个` : ""}` : "最近使用 · 独立仓库"}</span>
      <button class="btn btn-ghost btn-sm" onclick={manageProjects}><Icon name="settings" size={13} />管理项目</button>
    </div>
    <!-- 范围说明与恢复入口：说清当前仓库与项目的关系，并给一条不改身份的下一步（切到全部仓库 / 重读名单）。 -->
    {#if projectScopeHint}
      <p class="project-switcher-hint" data-project-scope={projectScopeHint.kind} role="status">
        <Icon name={projectScopeHint.kind === "outside" ? "info" : "alert-circle"} size={13} />
        <span class="project-switcher-hint-text">{projectScopeHint.text}</span>
        <button type="button" class="btn btn-secondary btn-sm" data-project-scope-action={projectScopeHint.action} onclick={() => (projectScopeHint.action === "all" ? selectProject(null) : void loadProjects(true))}>
          {projectScopeHint.label}
        </button>
      </p>
    {/if}
  {/snippet}
  {#if projectManagerOpen && !projectPanel.ready}
    <PendingTask panel={projectPanel} returnFocus={null} onClose={closeProjectManager} />
  {:else if projectManagerOpen}
    {@const ProjectManager = projectPanel.component}
    <ProjectManager
      data={projects}
      selectedId={selectedProjectId}
      focus={projectManagerFocus}
      currentPath={opened?.summary.path ?? null}
      currentCheckout={projectCheckout}
      {overviewVerification}
      onBatchWriting={(value) => (managerWriting = value)}
      batchBlockedReason={writeLocked && !managerWriting ? switchBlockedReason(commandState) : hasLeaveDrafts() ? "请先保存编辑草稿" : null}
      onBatchEnd={finishOverviewBatch}
      {remoteProjectHosts}
      initialPreview={projectInitialPreview}
      {nextId}
      onData={acceptProjects}
      onSelect={selectProject}
      suspended={projectManagerSuspended || remotePickerOpen}
      onOpenRepo={openManagedRepo}
      onConsumeInitialPreview={() => {
        projectInitialPreview = null;
      }}
      onClose={closeProjectManager}
    />
  {/if}
  {#if switcher?.kind === "repo"}
    {#key `${selectedProjectId ?? "recent"}:${selectedProject?.manifest.revision ?? 0}`}
    <RepoSwitcher
      anchor={switcher.anchor}
      repos={switcherRepos}
      projectBar={projectSwitcherNote}
      currentPath={opened?.summary.path ?? null}
      blockedReason={switchBlocked(commandState) ? switchBlockedReason(commandState) : null}
      switchNote={pending !== null && SWITCH_INTERRUPTIBLE.has(pending) ? "正在进行远程操作；切到其他仓库会先停止它，本地提交不受影响。" : null}
      actionReason={writeLocked ? switchBlockedReason(commandState) : null}
      worktreeReason={commandAvailable(commandById("branch.worktree")!, commandState) ? null : commandReason(commandById("branch.worktree")!, commandState)}
      onSelect={(path, anchor) => {
        closeSwitcher();
        void openRecent(path, undefined, anchor);
      }}
      onForget={forget}
      forgetLabel={selectedProject ? "从项目移除" : "从列表移除"}
      onCopyPath={copyPath}
      onRemoveWorktree={askRemoveWorktree}
      onPruneWorktrees={askPruneWorktrees}
      onContextMenu={(repo, point, head, locked) => repoContextMenu(repo, point, head, true, locked)}
      onCommand={runFromSwitcher}
      onClose={closeSwitcher}
    />
    {/key}
  {:else if switcher?.kind === "branch" && opened}
    <BranchSwitcher
      anchor={switcher.anchor}
      {opened}
      blockedReason={writeLocked ? switchBlockedReason(commandState) : null}
      operation={mergeOperation}
      {branchGroups}
      {nextId}
      onBusy={(name) => (pending = name)}
      onGeneration={adoptGeneration}
      onSnapshot={applySnapshot}
      onFailure={handleMutationError}
      onNotice={notice}
      onCommand={runFromSwitcher}
      onCreateBranch={runBranchCreate}
      onCreateWorktree={(name) => runBranchCreate(undefined, name, true)}
      onDeleteBranch={runBranchDelete}
      onMergeBranch={(name) => {
        closeSwitcher();
        mergeBranchIntoCurrent(name);
      }}
      onMergeInto={(name) => {
        closeSwitcher();
        mergeCurrentInto(name);
      }}
      onRebaseBranch={(name) => {
        closeSwitcher();
        rebaseCurrentOnto(name);
      }}
      onCompare={(target) => {
        closeSwitcher();
        openCompare(target);
      }}
      onOpened={rememberOpened}
      beforeOpen={switcherWorktreeGate}
      onTracking={(tracks) => acceptBranchTracking(opened!.summary.path, tracks)}
      beforeStashSwitch={() => confirmEditorLeave("临时保存改动并切换分支")}
      onStashSwitchResult={handleStashSwitchResult}
      onOpenMerge={() => runCommand("task.merge")}
      {changeRequestsEnabled}
      onCreateChangeRequest={openChangeRequest}
      onClose={(refocus) => {
        if (editLeave) return;
        closeSwitcher(refocus);
      }}
    />
  {/if}

  {#if reading}
    <div class="progress-line" aria-hidden="true"></div>
    <div class="infobar info">
      <span class="spinner"></span>
      <span class="infobar-text">
        {#if remoteRead}
          <RemoteOpenStatus label={remoteReadLabel} started={remoteRead.started} />
        {:else}
          <span role="status">正在读取仓库…</span>
        {/if}
      </span>
      <button type="button" class="btn btn-secondary btn-sm" disabled={adoptingRemoteRead} title={adoptingRemoteRead ? "正在完成远端会话切换" : undefined} onclick={cancelReading}>取消读取</button>
    </div>
  {/if}
  {#if gitDiagnostic && !gitDismissed && opened}
    <!-- R10：一句结论 + 一个可关闭入口；安装说明留在设置/运行依赖里，不堆在首屏（R12）。
         起始页有自己的诊断入口，这里不再重复同一句话。 -->
    <div class="infobar error" role="status">
      <Icon name="alert-circle" size={16} />
      <span class="infobar-text">{gitDiagnostic}</span>
      <button type="button" class="btn btn-secondary btn-sm" onclick={openGitDiagnostics}>运行环境诊断</button>
      <button
        type="button"
        class="icon-btn sm"
        aria-label="关闭 Git 诊断入口"
        title="关闭这条通知；设置里的运行环境仍可随时查看"
        onclick={() => (gitDismissed = true)}
      >
        <Icon name="x" size={14} />
      </button>
    </div>
  {:else if git?.available && git.belowBaseline}
    <div class="infobar warn" role="status">
      <Icon name="alert" size={15} />
      <span class="infobar-text">{git.message}</span>
    </div>
  {/if}

  {#if remoteKey}
    <!-- 远端仓库的常驻状态：真实主机与远端路径，不把内部仓库键当成用户路径。 -->
    <div class="infobar info" role="status" data-remote-repository={remoteKey}>
      <Icon name="cloud" size={15} />
      <span class="infobar-text">
        {#if remoteRepoState?.pending}
          远端操作结果待确认：写入已禁用，重新打开这个远端仓库可核对原操作。
        {:else if remoteRepoState?.connected === false}
          {#if remoteConnection.status === "reconnecting"}
            远端连接已断开{remoteFailureText}{remoteConnection.label}写入已暂停，重连成功后先核对未确认的写入。
          {:else}
            远端连接已断开{remoteFailureText}当前内容只读，旧终端已失效。
          {/if}
        {:else if remoteRepoState?.recoveryNotice}
          {remoteRepoState.recoveryNotice}
        {:else}
          远端仓库 {remoteRepoState?.host ?? opened?.summary.host ?? ""} · {remoteRepoState?.path ?? opened?.summary.remotePath ?? ""}
        {/if}
      </span>
      {#if remoteRepoState?.connected === false}
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-remote-reconnect
          disabled={remoteConnection.running}
          title={remoteConnection.running ? "正在重连" : "立即重新连接这台 SSH 主机"}
          onclick={reconnectRemoteNow}
        >{remoteConnection.running ? "正在重连…" : "重新连接"}</button>
      {/if}
    </div>
  {/if}

  {#if inWorkbenchRepo && opened && !drawerSurface}
    <WorkbenchToolbar
      {sidebarHidden}
      sidebarWidth={workbenchSidebarWidth}
      onToggleSidebar={() => runCommand("rail.toggle")}
      branch={{
        branch: branchText,
        detached: opened.snapshot.branch.detached,
        upstreamMissing,
        branchSync,
        open: switcher?.kind === "branch",
        onBranch: (anchor) => toggleSwitcher("branch", anchor),
      }}
      views={{
        view: inlineStash ? null : workspaceView,
        changeCount,
        showFiles: filesViewEnabled,
        showTags: tagsViewEnabled,
        review: reviewSwitch,
        onView: (view) => runCommand(`view.${view}`),
      }}
      sync={{ ...syncProps, branch: branchText, detached: opened.snapshot.branch.detached, disabled: writeLocked }}
      tools={workspaceTools}
      notice={operationNotice}
    />
  {/if}

  {#snippet operationNotice()}
    <MergeBanner {conflictCount} {mergeInProgress} operation={mergeOperation} canContinue={mergeCanContinue} canAbort={mergeAbortable} abortBlocked={writeLocked} onOpen={() => runCommand("task.merge")} onAbort={() => runCommand("task.abortMerge")} />
  {/snippet}

  {#snippet workspaceTools()}
    <button
      type="button"
      class="icon-btn sm pane-stash-btn"
      class:has-stash={visibleStashCount > 0}
      data-pane-stash
      aria-label={visibleStashCount > 0 ? `临时保存（${visibleStashCount} 条）` : "临时保存"}
      title={visibleStashCount > 0 ? `临时保存：已有 ${visibleStashCount} 条记录` : "临时保存：收起未完成的工作"}
      onclick={() => runCommand("task.stash")}
    >
      <Icon name="archive" size={15} />
      {#if visibleStashCount > 0}
        <span class="stash-count-badge" data-stash-count={visibleStashCount} aria-hidden="true">
          {visibleStashCount > 99 ? "99+" : visibleStashCount}
        </span>
      {/if}
    </button>
    <button
      type="button"
      class="icon-btn sm"
      data-pane-tools
      aria-label="更多工作区工具"
      aria-haspopup="menu"
      title="更多工作区工具：布局、本地审阅、补丁、清理、操作记录与活动日志"
      onclick={(event) => openWorkspaceToolsMenu(event.currentTarget)}
    >
      <Icon name="more" size={15} />
    </button>
  {/snippet}

  <div
    class="workspace"
    inert={!!drawerSurface}
    aria-hidden={drawerSurface ? "true" : undefined}
    class:workbench-experimental={inWorkbenchRepo}
    data-sidebar={filesHidden ? "hidden" : "visible"}
    data-reading-focus={focusedReading ? visibleView : undefined}
    data-objects={inWorkbenchRepo ? sidebarHidden ? "hidden" : "visible" : undefined}
    data-experimental-workbench={experimentalWorkbench ? "true" : undefined}
    style:--files={paneWidth + "px"}
    style:--wb-sidebar={inWorkbenchRepo ? workbenchSidebarWidth + "px" : undefined}
  >
    {#if inWorkbenchRepo && opened}
      <aside id="workbench-objects" class="workbench-sidebar-slot" aria-label="工作台侧栏" inert={sidebarHidden}>
        {#if bisectState?.active}
          <BisectBanner
            state={bisectState}
            compact
            disabled={writeLocked}
            busyAction={bisectBusyAction}
            canWrite={canWriteBisect}
            dirtyResetConfirm={bisectDirtyResetConfirm}
            errorText={bisectError}
            onMark={(verdict) => void runBisectMark(verdict)}
            onReset={(confirmDirty) => void runBisectReset(confirmDirty)}
            onCancelDirtyReset={() => (bisectDirtyResetConfirm = false)}
            onRevealCommit={revealCommit}
          />
        {/if}
        <WorkbenchSidebar
          readingContexts={sidebarContexts}
          currentBranch={opened.snapshot.branch.name}
          detached={opened.snapshot.branch.detached}
          defaultBranch={sidebarBranches?.value?.defaultBranch}
          mergeBases={sidebarBranches?.value?.mergeBases}
          branches={sidebarBranches?.value?.branches ?? []}
          phases={sidebarPhases}
          onRetry={refreshWorkbenchSidebar}
          tracking={workbenchTracking && workbenchTracking.repo === opened.summary.path ? workbenchTracking.tracks : []}
          {branchGroups}
          stashes={workbenchStashes}
          tags={sidebarTags?.value ?? []}
          worktrees={sidebarTrees?.value ?? []}
          {submodules}
          currentRepoPath={opened.summary.path}
          selectedStashOid={inlineStash?.oid ?? null}
          focusedRef={sidebarFocusedRef}
          disabled={writeLocked || remoteRepoState?.pending === true || remoteRepoState?.connected === false}
          disabledReason={writeLocked ? switchBlockedReason(commandState) : remoteRepoState?.pending ? "远端操作结果待确认" : remoteRepoState?.connected === false ? "远端连接已断开" : null}
          conflicted={conflictCount > 0}
          onFocusRef={focusSidebarRefInHistory}
          onSwitchBranch={(name) => void switchBranchFromSidebar(name)}
          onTrackRemoteBranch={(remoteBranch) => {
            const slash = remoteBranch.indexOf("/");
            const localName = slash >= 0 ? remoteBranch.slice(slash + 1) : remoteBranch;
            runBranchCreate(remoteBranch, localName, false);
          }}
          onMergeBranch={(sourceBranch) => mergeBranchIntoCurrent(sourceBranch)}
          onRebaseBranch={(sourceBranch) => rebaseCurrentOnto(sourceBranch)}
          onCreateBranch={(base) => runBranchCreate(base)}
          onRenameBranch={(targetBranch) => {
            clearInlineStash();
            openTask("branch");
            if (taskModal === "branch") {
              branchInitialTab = "local";
              branchRenameIntent = targetBranch.name;
            }
          }}
          onPushBranch={(targetBranch) => void pushBranchFromSidebar(targetBranch)}
          onDeleteBranch={(targetBranch) => runBranchDelete({ name: targetBranch.name, remote: targetBranch.remote })}
          onSelectStash={(record) => {
            openInlineStash(record, false);
          }}
          onSaveStash={() => openStash(null)}
          onApplyStash={(record) => void applyStashFromSidebar(record)}
          onPopStash={(record) => void popStashFromSidebar(record)}
          onStashBranch={(record) => {
            openInlineStash(record, true);
          }}
          onDeleteStash={(record) => {
            sidebarStashDeleteConfirm = record;
          }}
          onCreateTag={() => {
            clearInlineStash();
            if (tagsViewEnabled) {
              const headOid = opened?.snapshot.branch.headOid;
              tagCreateTarget = headOid ? { oid: headOid, summary: opened?.snapshot.branch.name ?? "HEAD" } : null;
              runCommand("view.tags");
            } else {
              openTask("branch");
              if (taskModal === "branch") {
                branchInitialTab = "tags";
                branchTagActionIntent = "create";
              }
            }
          }}
          onCheckoutTag={(tag) => openSidebarTagAction(tag, "checkout")}
          onPushTag={(tag) => openSidebarTagAction(tag, "push")}
          onDeleteTag={(tag) => openSidebarTagAction(tag, "delete")}
          onOpenWorktree={(path) => {
            if (!opened || !samePath(opened.summary.path, path)) void openRecent(path);
          }}
          onCreateWorktree={() => runBranchCreate(undefined, undefined, true)}
          onToggleWorktreeLock={(item) => void toggleWorktreeLockFromSidebar(item)}
          onRemoveWorktree={removeWorktreeFromSidebar}
          onPruneWorktrees={pruneWorktreesFromSidebar}
          onOpenSubmodule={(entry) => openSubmodule(entry.path)}
          onUpdateSubmodule={(entry) => requestSubmoduleUpdate([entry.path])}
          onCopyText={(text, label) => void copyText(text, label)}
        />
      </aside>
      <PaneResizer
        value={workbenchSidebarWidth}
        saved={widths.sidebar}
        label="调整工作台侧栏宽度"
        fit={layout.fitSidebar}
        onResize={(width) => (widths = { ...widths, sidebar: width })}
        onCommit={persistWidths}
        reset={256}
      />
    {/if}
    <!-- 命令面板从 body 打开时，弹窗关闭后的焦点落到这里：主内容区本身可编程聚焦（不进 Tab 序），
         比回到 body 更接近用户离开的地方。 -->
    <main class="content" data-app-main tabindex="-1">
      {#snippet paneHeadFor(stash: boolean, showBisect = true, showNotice = true)}
        {#if !experimentalWorkbench}
          <div class="pane-head">
            <ViewSwitcher view={workspaceView} {changeCount} showFiles={filesViewEnabled} showTags={tagsViewEnabled} review={reviewSwitch} hasActions={stash} onView={(view) => runCommand(`view.${view}`)} />
            <span class="spacer"></span>
            {#if stash}
              {@render workspaceTools()}
            {/if}
          </div>
          {#if showNotice && workspaceView !== "review"}
            {@render operationNotice()}
          {/if}
          {#if showBisect && bisectState?.active}
            <BisectBanner
              state={bisectState}
              compact
              disabled={writeLocked}
              busyAction={bisectBusyAction}
              canWrite={canWriteBisect}
              dirtyResetConfirm={bisectDirtyResetConfirm}
              errorText={bisectError}
              onMark={(verdict) => void runBisectMark(verdict)}
              onReset={(confirmDirty) => void runBisectReset(confirmDirty)}
              onCancelDirtyReset={() => (bisectDirtyResetConfirm = false)}
              onRevealCommit={revealCommit}
            />
          {/if}
        {/if}
      {/snippet}
      {#snippet paneHead()}
        {@render paneHeadFor(false, true, true)}
      {/snippet}
      {#snippet historyPaneHead()}
        {@render paneHeadFor(false, false, true)}
      {/snippet}
      {#snippet reviewPaneHead()}
        {@render paneHeadFor(false, true, false)}
      {/snippet}
      {#snippet historyBisectBanner()}
        {#if bisectState?.active}
          <BisectBanner
            state={bisectState}
            disabled={writeLocked}
            busyAction={bisectBusyAction}
            canWrite={canWriteBisect}
            dirtyResetConfirm={bisectDirtyResetConfirm}
            errorText={bisectError}
            onMark={(verdict) => void runBisectMark(verdict)}
            onReset={(confirmDirty) => void runBisectReset(confirmDirty)}
            onCancelDirtyReset={() => (bisectDirtyResetConfirm = false)}
            onRevealCommit={revealCommit}
          />
        {/if}
      {/snippet}
      {#snippet reviewSourceCard()}
        <ReviewSourceCard
          entries={reviewSources}
          remote={remoteReviewId && remoteRepoState ? { host: remoteRepoState.host, path: remoteRepoState.path, reviewId: remoteReviewId } : null}
          standalone={standaloneSourceSummary}
          blockedReason={writeLocked ? switchBlockedReason(commandState) : null}
          onChoose={(reviewId) => {
            if (remoteReviewId && reviewId === remoteReviewId) {
              reviewSourceMode = "cliora";
              useView("review");
              return;
            }
            void chooseClioraReview(reviewId);
          }}
          onClose={requestCloseSources}
          onChooseStandalone={() => {
            reviewSourceMode = "standalone";
            useView("review");
          }}
          onCloseStandalone={closeActiveLocalReview}
        />
      {/snippet}
      {#snippet reviewHeadDetails(close: () => void)}
        <!-- 审查头部详情里的来源部分：会话/审查 ID、Git 结果与关闭当前来源（单来源没有来源菜单）。 -->
        {@const current = reviewSources.find((entry) => entry.active) ?? null}
        {@const outcome = clioraReturnOutcome()}
        {#if reviewSourceKind === "standalone" && activeLocalSession}
          <!-- ReviewWorkbench 已渲染本地独立审阅的来源/范围与关闭按钮，这里仅补充仓库路径、提交区间与内存态说明。 -->
          <dl class="review-facts">
            <dt>仓库路径</dt>
            <dd><bdi>{activeLocalSession.repoPath}</bdi></dd>
            {#if activeLocalSession.kind === "compare" && activeLocalSession.baseOid && activeLocalSession.headOid}
              <dt>提交区间</dt>
              <dd><code>{shortOid(activeLocalSession.baseOid)}..{shortOid(activeLocalSession.headOid)}</code></dd>
            {/if}
          </dl>
          <p class="review-facts-note">批注与已审阅进度仅驻留当前应用会话内存，可通过复制或导出 Markdown 留存。</p>
        {:else if reviewSourceKind === "remote" && remoteRepoState}
          <dl class="review-facts">
            <dt>来源</dt>
            <dd>远程审查 · {remoteRepoState.host}</dd>
            <dt>远端路径</dt>
            <dd><bdi>{remoteRepoState.path}</bdi></dd>
            {#if remoteRepoState.reviewId}
              <dt>审查 ID</dt>
              <dd><code>{remoteRepoState.reviewId}</code></dd>
            {/if}
          </dl>
        {:else if current}
          <dl class="review-facts">
            <dt>来源</dt>
            <dd>{current.projectLabel} · {current.repoName}{#if current.acceptedLabel}（{current.acceptedLabel}接受）{/if}</dd>
            {#each current.details as item (item.label)}
              <dt>{item.label}</dt>
              <dd><bdi>{item.value}</bdi></dd>
            {/each}
            <dt>Git 结果</dt>
            <dd>
              {#if outcome.outcome === "committed" || outcome.outcome === "merged"}
                {outcome.outcome === "committed" ? "已提交" : "已合入"} <code>{outcome.headOid ? shortOid(outcome.headOid) : ""}</code>（待 Cliora 复核）
              {:else}
                本次没有提交或合入
              {/if}
            </dd>
          </dl>
          {#if clioraReview.lastReturn !== null}<p class="review-facts-note">已保留上次返回尝试，接收结果以 Cliora 为准</p>{/if}
          <div class="review-facts-actions">
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              disabled={writeLocked}
              title={writeLocked ? switchBlockedReason(commandState) : "关闭当前审查来源；仓库与阅读记录保留，不会自动切到其他来源"}
              onclick={() => {
                close();
                requestCloseSources([current.reviewId], "current");
              }}
            >关闭此审查来源</button>
          </div>
        {/if}
      {/snippet}
      {#snippet reviewCompletionBar()}
        {#if reviewSourceKind === "standalone"}
          <ReviewCompletionBar
            model={completionModel}
            onCopyMarkdown={copyLocalReviewMarkdown}
            onExportMarkdown={() => void exportLocalReviewMarkdown()}
            onCloseLocal={closeActiveLocalReview}
          />
        {:else if reviewSourceKind !== "none"}
          <ReviewCompletionBar model={completionModel} onFeedback={() => void prepareTaskFeedback()} onReturn={() => void returnFromReview()} />
        {/if}
      {/snippet}

      {#snippet paneResizer()}
        <PaneResizer
          value={paneWidth}
          saved={widths.files}
          label="调整侧栏宽度"
          fit={layout.fitFiles}
          onResize={(width) => (widths = { ...widths, files: width })}
          onCommit={persistWidths}
          reset={360}
        />
      {/snippet}
      {#if experimentalOverviewActive}
        <div class="workbench-overview-host" style:flex-direction="row" data-workbench-overview>
          <OverviewNavigation
            projects={projects.projects}
            scope={overviewScope}
            openCount={workbenchTabs.tabs.length}
            recentCount={recent.length}
            favorites={overviewFavorites}
            allLocations={overviewAllLocations}
            disabled={writeLocked || savingFavorite}
            onScope={changeOverviewScope}
            onManage={manageProjects}
            onOpen={(row) => row.path ? openOverviewLocation(row.path, row.projectHostId) : manageOverviewLocation(row)}
          />
          <!-- 写入期间保持批次组件。若项目名单异步变动，执行器逐项校验身份并跳过失效目标。 -->
          {#key overviewWritingKey ?? overviewMembership}
            <ProjectOverview
              bind:this={overviewPanel}
              layout="workbench"
              title={workbenchOverviewTitle}
              locations={workbenchOverviewLocations}
              readLocal={backgroundTabs.readLocal}
              memory={overviewMemory}
              verification={overviewVerification}
              {nextId}
              blockedReason={pending || reading || managerWriting ? switchBlockedReason(commandState) : hasLeaveDrafts() ? "请先保存编辑草稿" : selectedProject?.error || projectFailure}
              currentPath={opened?.summary.path ?? null}
              onOpenRepo={openOverviewLocation}
              onOpenFile={(row, filePath) => void openOverviewFile(row, filePath)}
              onOpenSelectedTabs={(rows) => void openOverviewSelectedTabs(rows)}
              onRefreshSelectedSsh={(rows) => {
                backgroundTabs.resetBackoff();
                void overviewPanel?.refreshLocations(rows);
              }}
              onRemoveLocation={(row) => void removeOverviewLocation(row)}
              onRelocateLocation={manageOverviewLocation}
              onRevealLocation={(row) => {
                if (row.path) void revealRepoRoot(row.path);
              }}
              onOpenTerminalLocation={(row) => {
                if (row.path) void openTabTerminal(row.path, row.projectHostId);
              }}
              onCopyLocationPath={(row) => void copyPath(row.path ?? row.displayPath)}
              onManage={manageOverviewLocation}
              onFavorite={toggleOverviewFavorite}
              favoriteBusy={savingFavorite}
              onWriting={(writing) => (overviewWritingKey = writing ? overviewMembership : null)}
              onEnd={finishOverviewBatch}
            />
          {/key}
        </div>
      {/if}
      {#if opened}
        {#if inWorkbenchRepo && inlineStash}
          <div class="workbench-stash-host" data-workbench-stash-inline>
            <StashInlineView
              bind:this={stashPanel}
              {opened}
              stash={inlineStash}
              onWriting={(value) => (stashWriting = value)}
              disabled={writeLocked || !!commandState.remoteWriteBlocker}
              {nextId}
              onGeneration={adoptGeneration}
              onSnapshot={mergeSnapshot}
              onFailure={handleMutationError}
              onNotice={notice}
              onClose={() => {
                clearInlineStash();
              }}
              onOpenChanges={(path) => {
                clearInlineStash();
                openConflict(path);
              }}
              onStashChanged={() => {
                void refreshStashCount();
                void refreshWorkbenchSidebar();
              }}
              diffAlgorithm={effectiveDiffAlgorithm}
              branchPromptSerial={inlineStashBranchPrompt?.oid === inlineStash.oid ? inlineStashBranchPrompt.serial : 0}
              onExportStashPatch={(record) => openPatch("export", { kind: "stash", oid: record.oid, message: record.message })}
            />
          </div>
        {/if}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="workbench-views"
          style:display={visibleView ? undefined : "none"}
          inert={!visibleView}
          aria-hidden={!visibleView}
          bind:this={blameViews}
          onclickcapture={onViewsClick}
        >
          <div
            class="workbench-view"
            data-view-scope="changes"
            data-active={visibleView === "changes"}
            aria-hidden={visibleView !== "changes"}
            inert={visibleView !== "changes"}
          >
            <div class="changes">
              <section class="pane files" aria-label="改动与提交" inert={filesHidden}>
                {@render paneHeadFor(true)}
                <FileList
                  bind:this={fileList}
                  repository={opened.summary.path}
                  files={opened.snapshot.files}
                  {selected}
                  {selectedSet}
                  query={fileQuery}
                  disabled={writeLocked}
                  {stageQueue}
                  onQuery={(value) => (fileQuery = value)}
                  onSelect={selectFile}
                  onMultiSelect={selectMany}
                  onBatch={(side) => void runBatch(side === "staged" ? "unstage" : "stage", side === "staged" ? batch.unstage : batch.stage)}
                  onBatchStage={(paths) => void runBatch("stage", paths)}
                  onBatchUnstage={(paths) => void runBatch("unstage", paths)}
                  onBatchDiscard={(paths) => void recovery?.discard(paths)}
                  onBatchStash={(paths) => openStash(paths)}
                  onStashFile={(path) => openStash([path])}
                  onBatchExportPatch={(paths) => openPatch("export", { kind: "worktree", paths })}
                  onBatchCopyPaths={(paths) => void copyText(paths.join("\n"), `${paths.length} 个文件路径`)}
                  onClearMultiSelect={() => selected && selectFile(selected)}
                  onStage={stagePath}
                  onUnstage={unstagePath}
                  onStageAll={stagePaths}
                  onUnstageAll={unstagePaths}
                  onResolve={(path) => openConflict(path)}
                  onContextMenu={fileContextMenu}
                  onDiscardDir={(paths) => void recovery?.discard(paths)}
                  {submodules}
                  onSubmoduleUpdate={requestSubmoduleUpdate}
                  onOpenSubmodule={openSubmodule}
                />
                {#key opened.summary.path}
                  <CommitDraft
                    branch={branchText}
                    detached={opened.snapshot.branch.detached}
                    hasUpstream={Boolean(opened.snapshot.branch.upstream)}
                    ahead={opened.snapshot.branch.ahead ?? undefined}
                    scope={scope.label}
                    paths={scope.paths}
                    hiddenStaged={fileList?.hiddenStagedCount() ?? 0}
                    hasConflicts={conflictCount > 0}
                    value={draft}
                    disabled={writeLocked || remoteRepoState?.pending === true || remoteRepoState?.connected === false}
                    busy={pending}
                    error={commitError}
                    pushError={visiblePushFailure ?? (remoteRepoState?.pushContinuation ? "提交已完成，可以继续推送。" : null)}
                    pushErrorDetail={visiblePushFailure ? pushFailureDetail : null}
                    onRetryPush={!remoteKey || remoteRepoState?.pushContinuation ? retryPush : undefined}
                    onInput={onDraftInput}
                    onBlur={() => void flushDraft(drafts.path)}
                    onCommit={commitLocal}
                    onCommitPush={commitAndPush}
                    disabledReason={commandState.remoteWriteBlocker}
                    onScope={() => runCommand("task.scope")}
                    partialScope={opened.snapshot.files.some((file) => !file.unmerged && file.staged !== "none" && file.unstaged !== "none")}
                    onLoadRecentMessages={loadRecentCommitMessages}
                    options={commitOptions}
                    onOptionsChange={(next) => (commitOptions = next)}
                    optionsDisabledReason={commitOptionsDisabledReason}
                    templateWarning={commitTemplateWarning}
                    onReloadTemplate={commitTemplateConfigured
                      ? () => {
                          if (opened) void loadCommitTemplate(opened.summary.path, opened.generation, true);
                        }
                      : undefined}
                    {recentAuthors}
                    onOpenGitConfig={() => openSettings("gitConfig")}
                  >
                    {#snippet overflow(closeMore: () => void)}
                      <div class="menu-label" role="presentation">撤销与恢复</div>
                      {#if opened}
                        <RecoveryActions
                          opened={opened}
                          variant="menu"
                          amendBlockedReason={amendDisabledReason}
                          onSettled={closeMore}
                          disabled={writeLocked}
                          {nextId}
                          onSnapshot={applySnapshot}
                          onFailure={handleMutationError}
                          onNotice={notice}
                          onMerge={() => runCommand("task.merge")}
                          discardBackupReason={discardBackupsUnavailable}
                          {onDiscarded}
                        />
                      {/if}
                      {#if overflowCommands.length > 0}
                        <div class="menu-sep"></div>
                        <div class="menu-label" role="presentation">工作区维护</div>
                        {#each overflowCommands as command (command.id)}
                          {@const blocked = commandAvailable(command, commandState) ? null : commandReason(command, commandState)}
                          <button
                            type="button"
                            class="menu-item"
                            role="menuitem"
                            disabled={blocked !== null}
                            title={blocked ?? command.hint}
                            aria-describedby={blocked ? `overflow-reason-${command.id}` : undefined}
                            onclick={() => {
                              closeMore();
                              runCommand(command.id);
                            }}
                          >
                            <Icon name={OVERFLOW_COMMAND_ICONS[command.id as keyof typeof OVERFLOW_COMMAND_ICONS] ?? "chevron-right"} />
                            <span>{command.title}</span>
                            {#if blocked}
                              <span class="sr-only" id={`overflow-reason-${command.id}`}>{blocked}</span>
                            {/if}
                          </button>
                        {/each}
                      {/if}
                    {/snippet}
                  </CommitDraft>
                {/key}
              </section>
              {@render paneResizer()}
              {#if multiActive}
                <MultiFileDiff
                  active={visibleView === "changes"}
                  {opened}
                  rows={selectedRows}
                  focus={selected}
                  nav={changesNav}
                  disabled={writeLocked}
                  fullFile={diffFullFile}
                  fullContext={FULL_FILE_CONTEXT}
                  diffAlgorithm={effectiveDiffAlgorithm}
                  contextDisabledReason={diffContextDisabledReason}
                  findable
                  onHunkNav={reportMultiHunk}
                  readingEntries={readingFocusEntries}
                  showBatchActions={filesHidden}
                  stageCount={batch.stage.length}
                  unstageCount={batch.unstage.length}
                  discardCount={batch.discard.length}
                  conflictCount={batch.conflicts}
                  {nextId}
                  onFocus={focusBlock}
                  onStale={adoptStaleDiff}
                  onStageHunk={stageHunkOf}
                  onFullFile={setFullFile}
                  onFileHistory={openFileHistory}
                  onBlame={(path, target) => blameWorktreeLine(path, target)}
                  onCopyPath={(path) => void copyText(path, "文件路径")}
                  onCopyText={(text, what) => void copyText(text, what)}
                  onResolve={(path) => openConflict(path)}
                  onReadDocument={openDocument}
                  onStage={() => void runBatch("stage", batch.stage)}
                  onUnstage={() => void runBatch("unstage", batch.unstage)}
                  onDiscard={() => void recovery?.discard(batch.discard)}
                  onClear={filesHidden ? () => selected && selectFile(selected) : undefined}
                />
              {:else}
                <DiffView onGeneration={adoptGeneration}
                  selection={selected}
                  {diff}
                  onOpenSubmodule={openSubmodule}
                  error={diffError}
                  loading={diffLoading}
                  disabled={writeLocked}
                  onStageHunk={stageHunk}
                  onStageLines={(lines) => {
                    if (selected && diff) void stageLinesOf(selected, diff, lines);
                  }}
                  discardBlockedReason={selected && entryDrafts.includes(selected.path) ? "请先保存或放弃当前文件的编辑草稿" : null}
                  discardBackupReason={discardBackupsUnavailable}
                  onDiscardHunk={selected && diff ? (hunk) => discardHunkOf(selected!, diff!, hunk) : undefined}
                  onDiscardLines={selected && diff ? (lines) => discardLinesOf(selected!, diff!, lines) : undefined}
                  untracked={selected ? (filesByPath.get(selected.path)?.untracked ?? false) : false}
                  onExpandContext={selected && !filesByPath.get(selected.path)?.untracked ? expandDiffContext : undefined}
                  hunksStageableReason={diff?.hunksStageableReason ?? null}
                  onLoadMore={loadMoreDiff}
                  onFileHistory={openFileHistory}
                  onBlame={selected && filesByPath.get(selected.path)?.unstaged !== "deleted" && !(selected.side === "staged" && filesByPath.get(selected.path)?.staged === "deleted") ? (path, target) => blameWorktreeLine(path, target) : undefined}
                  onReadDocument={openDocument}
                  fullFile={diffFullFile}
                  onFullFile={setFullFile}
                  contextDisabledReason={diffContextDisabledReason}
                  readingKey={`${opened.summary.path}:changes`}
                  asText={diffAsText !== null && diffAsText === asTextKey(selected)}
                  onViewAsText={setDiffAsText}
                  fileNav={changesNav}
                  fileCount={opened.snapshot.files.length}
                  onRetry={() => void loadSelectedDiff()}
                  onHunkNav={reportChangesHunk}
                  readingEntries={readingFocusEntries}
                  conflicted={selected ? (filesByPath.get(selected.path)?.unmerged ?? false) : false}
                  onResolve={() => {
                    if (selected) openConflict(selected.path);
                  }}
                  onCopyText={(text, what) => void copyText(text, what)}
                  onLineHistory={(path, startLine, endLine, side) =>
                    openLineHistory(path, startLine, endLine, side === "old" ? (opened?.snapshot.branch.headOid ?? null) : null)}
                  onOpenExternalDiff={selected
                    ? (toolId) => {
                        if (!opened || !selected) return;
                        void openExternalTool({
                          kind: "diffTool",
                          repoPath: opened.summary.path,
                          relativePath: selected.path,
                          originalPath: filesByPath.get(selected.path)?.originalPath ?? null,
                          staged: selected.side === "staged",
                          toolId: toolId ?? null,
                        });
                      }
                    : undefined}
                  externalDiffDisabledReason={externalToolDisabledReason}
                  onOpenExternalEditor={selected
                    ? (line, toolId) => {
                        if (!opened || !selected) return;
                        void openExternalTool({
                          kind: "editor",
                          repoPath: opened.summary.path,
                          relativePath: selected.path,
                          line,
                          toolId: toolId ?? null,
                        });
                      }
                    : undefined}
                  externalEditorDisabledReason={externalToolDisabledReason}
                  externalTools={externalToolContext}
                  onEdit={changesEditPath
                    ? (line) => {
                        if (changesEditPath) void editInFiles(changesEditPath, line, "changes", "unstaged");
                      }
                    : undefined}
                />
              {/if}
            </div>
          </div>
          {#if filesViewEnabled}
          <div
            class="workbench-view"
            data-view-scope="files"
            data-active={visibleView === "files"}
            aria-hidden={visibleView !== "files"}
            inert={visibleView !== "files"}
          >
            <RepositoryFiles
              bind:this={filesView}
              navigation={navigationState}
              onBeforeJump={rememberFileJump}
              active={visibleView === "files"}
              collapsed={filesHidden}
              onShowPane={() => { if (experimentalWorkbench) layout.setReading(false); else layout.setHidden(false); }}
              {opened}
              disabled={writeLocked || remoteRepoState?.pending === true || remoteRepoState?.connected === false}
              {nextId}
              {paneWidth}
              {windowWidth}
              savedPaneWidth={widths.files}
              fitPane={layout.fitFiles}
              onResize={(width) => (widths = { ...widths, files: width })}
              onResizeCommit={persistWidths}
              onGeneration={adoptGeneration}
              onFileHistory={openFileHistory}
              onOpenCommit={openCommitSearch}
              onOpenDiff={(path, side) => openFileDiff(path, side)}
              readingEntries={readingFocusEntries}
              remote={remoteKey !== null}
              onReveal={(path, directory) => void revealInFolder(path, directory)}
              onOpenDefault={(path) => void openWithDefault(path)}
              onCopyPath={(text, what) => void copyText(text, what)}
              onRefreshRepo={() => void refresh()}
              onIgnore={(path, local) => void ignore(path, local)}
              onInsertToTerminal={(paths) => void insertIntoTerminal(paths)}
              toAbsolute={absolutePath}
              onNav={(nav) => (filesNav = nav)}
              paneHead={experimentalWorkbench ? undefined : paneHead}
              {editRequest}
              {editReturn}
              onEditSaved={handleEditSaved}
              onEditFailed={handleEditFailed}
              onEntry={runEntryAction}
              draftPaths={entryDrafts}
              {submodules}
              onSubmoduleUpdate={requestSubmoduleUpdate}
              onOpenSubmodule={openSubmodule}
              onLineHistory={(path, startLine, endLine, rev) => openLineHistory(path, startLine, endLine, rev)}
              onOpenExternalEditor={(path, line = null) =>
                opened && void openExternalTool({ kind: "editor", repoPath: opened.summary.path, relativePath: path || null, line })}
              onOpenExternalTerminal={(path) =>
                opened && void openExternalTool({ kind: "terminal", repoPath: opened.summary.path, relativePath: path || null })}
              externalEditorDisabledReason={externalToolDisabledReason}
              externalTerminalDisabledReason={externalToolDisabledReason}
              onExternalTool={(request) => void launchExternalTool(request)}
              externalTools={externalToolContext}
            />
          </div>
          {/if}
          <div
            class="workbench-view"
            data-view-scope="history"
            data-active={visibleView === "history"}
            aria-hidden={visibleView !== "history"}
            inert={visibleView !== "history"}
          >
            {#if historyPanel}
              {#await historyPanel}
                <div class="history-layout">
                  <aside class="pane">{@render historyPaneHead()}</aside>
                  {@render paneResizer()}
                  <div class="view-loading"><span class="spinner"></span></div>
                </div>
              {:then module}
                <module.default
                  bind:this={historyView}
                  onBeforeJump={rememberLocation}
                  onChangeLocation={forgetForward}
                  active={visibleView === "history"}
                  {opened}
                  filePath={historyPath}
                  searchQuery={historyQuery}
                  revealRequest={historyReveal}
                  disabled={writeLocked}
                  {nextId}
                  onGeneration={adoptGeneration}
                  onFailure={handleMutationError}
                  onFilePath={openFileHistory}
                  onRevealFile={(path) => void revealInFolder(path)}
                  onReadDocument={openDocument}
                  onBlame={(path, revision, line, label) => openBlameView(path, revision, line, label)}
                  onOpenReflog={() => runCommand("task.reflog")}
                  onInteractiveRebase={openInteractiveRebase}
                  onResetCommit={(commit) => openReset(commit.oid)}
                  onCreateTag={openCreateTagFromCommit}
                  onRevealTag={revealTagInView}
                  onCreateBranchFrom={createBranchFromTag}
                  onOpenExternalDiff={(request) =>
                    void launchExternalTool({
                      kind: "diffTool",
                      relativePath: request.path,
                      originalPath: request.oldPath,
                      oldRev: request.oldRev,
                      newRev: request.newRev,
                      toolId: request.toolId ?? null,
                    })}
                  externalTools={externalToolContext}
                  onFixupCommit={(commit, kind) => {
                    showChanges();
                    onDraftInput(applyFixupPrefix(draft, kind, commit.summary));
                  }}
                  onExportPatch={(oids) => openPatch("export", { kind: "commits", oids })}
                  onCompareCommits={(base, head) => openCompare(head, base)}
                  onOpenLocalReview={startLocalCompare}
                  onLineHistory={(path, startLine, endLine, rev) => openLineHistory(path, startLine, endLine, rev)}
                  onRestoreCommitFile={openRestoreCommitFile}
                  onCompareCommitWorktree={openCommitWorktreeDiff}
                  {bisectState}
                  bisectBanner={historyBisectBanner}
                  onStartBisect={(commit) => openBisect(commit)}
                  onQuickUndo={() => runCommand("task.quickUndo")}
                  onQuickCommitRewrite={openQuickCommitRewrite}
                  activeOperation={mergeOperation}
                  onOpenStash={(oid) => {
                    if (experimentalWorkbench) {
                      const found = workbenchStashes.find((item) => item.oid === oid);
                      if (found) {
                        openInlineStash(found, false);
                        return;
                      }
                    }
                    openStash(null, oid);
                  }}
                  stashRecords={activeStashSummary?.records}
                  autolinkRules={currentAutolinkRules}
                  diffAlgorithm={effectiveDiffAlgorithm}
                  jumpHeadRequest={historyJumpHeadRequest}
                  wideCanvas={experimentalWorkbench}
                  externalRefFilter={experimentalWorkbench ? historyExternalRefFilter : null}
                  onClearExternalRefFilter={() => (historyExternalRefFilter = null)}
                  onClearFile={() => (historyPath = null)}
                  onSnapshot={mergeSnapshot}
                  onNotice={notice}
                  onMerge={() => runCommand("task.merge")}
                  onFileNav={(nav) => (historyNav = nav)}
                  onHunkNav={reportHistoryHunk}
                  listHidden={filesHidden}
                  onActivity={reportHistoryActivity}
                  fullFile={diffFullFile}
                  onFullFile={setFullFile}
                  {branchGroups}
                  menuMode={historyMenuMode}
                  paneHead={experimentalWorkbench ? undefined : historyPaneHead}
                  {paneResizer}
                />
              {/await}
            {/if}
          </div>
          {#if tagsVisited && tagsViewEnabled && !experimentalOverviewActive}
          <div
            class="workbench-view"
            data-view-scope="tags"
            data-active={visibleView === "tags"}
            aria-hidden={visibleView !== "tags"}
            inert={visibleView !== "tags"}
          >
            {#key opened.summary.path}
              <TagManager
                layout="pane"
                contexts={tagContexts}
                active={visibleView === "tags"}
                {opened}
                disabled={writeLocked || remoteRepoState?.pending === true || remoteRepoState?.connected === false}
                backgroundClone={pending === "clone"}
                onBusy={(name) => (pending = name)}
                onSnapshot={applySnapshot}
                onFailure={handleMutationError}
                onNotice={notice}
                onOpenHistory={openCommitSearch}
                onCompare={(head, base) => openCompare(head, base ?? null)}
                initialTarget={tagCreateTarget?.oid ?? null}
                initialTargetSummary={tagCreateTarget?.summary ?? null}
                onInitialTargetConsumed={() => (tagCreateTarget = null)}
                onAuthRequired={offerSyncLogin}
                sortOrder={tagSort}
                onSortOrder={(next) => void changeTagSort(next)}
                onCreateBranchFrom={createBranchFromTag}
                revealTag={revealTagName}
                onRevealTagConsumed={() => (revealTagName = null)}
                autolinkRules={currentAutolinkRules}
                {nextId}
                paneHead={experimentalWorkbench ? undefined : paneHead}
                {paneResizer}
              />
            {/key}
          </div>
          {/if}
          {#if hasReviewTarget || workspaceView === "review"}
          <div
            class="workbench-view"
            data-view-scope="review"
            data-active={visibleView === "review"}
            aria-hidden={visibleView !== "review"}
            inert={visibleView !== "review"}
          >
            <div class="review-view">
              <ReviewWorkbench
                paneHead={experimentalWorkbench ? undefined : reviewPaneHead}
                {opened}
                active={visibleView === "review"}
                watchDegraded={degraded}
                request={activeLocalSession ? null : taskRequest}
                localSession={activeLocalSession}
                onFilesSnapshot={(files) => (localReviewFiles = files)}
                onCopyMarkdown={activeLocalSession ? copyLocalReviewMarkdown : undefined}
                onExportMarkdown={activeLocalSession ? () => void exportLocalReviewMarkdown() : undefined}
                exportBusy={localReviewExportBusy}
                onCloseLocal={activeLocalSession ? closeActiveLocalReview : undefined}
                {nextId}
                fullFile={diffFullFile}
                onFullFile={setFullFile}
                diffAlgorithm={effectiveDiffAlgorithm}
                onGeneration={adoptGeneration}
                onNotice={notice}
                onFailure={announceTaskFailure}
                onFileHistory={openFileHistory}
                onBlameFile={(path, revision = null, line = null, label = null) => openBlameView(path, revision, line, label)}
                onCopyPath={(path) => void copyText(path, "相对路径")}
                onReadDocument={openDocument}
                onFileNav={(nav) => (taskNav = nav)}
                onHunkNav={reportTaskHunk}
                reviewed={taskReviewedSet}
                {reviewBusy}
                reviewNote={taskReviewNote}
                onToggleReview={(path) => void toggleReviewed(path)}
                onCopyPaths={(paths) => void copyText(paths.join("\n"), paths.length > 1 ? `${paths.length} 个相对路径` : "相对路径")}
                onReveal={(path) => void revealInFolder(path)}
                revealLabel={remoteKey ? "在文件树中显示" : navigator.platform?.toLowerCase().includes("mac") ? "在访达中显示" : "在资源管理器中显示"}
                onSnapshot={adoptTaskScope}
                onSelection={(path) => (taskSelectedPath = path)}
                onReviewNav={(nav) => (taskReviewNav = nav)}
                onQueue={(queue) => (taskQueue = queue)}
                onMarkReviewed={markTaskReviewed}
                comments={taskComments}
                commentKeys={taskCommentKeys}
                commentNotice={commentScope ? reviewActions.feedbackNoticeFor(commentScope) ?? staleCommentNotice ?? commentScopeOutdatedNotice : null}
                commentScopeKey={commentScope ? commentScopeKey(commentScope) : null}
                onAddComment={addReviewComment}
                onEditComment={editReviewComment}
                onDeleteComment={deleteReviewComment}
                staleComments={activeCommentReviewId && (reviewSourceKind === "local" || reviewSourceKind === "standalone") ? staleCommentBatches(activeCommentReviewId) : []}
                onCopyText={(text, label) => void copyText(text, label)}
                {workbenchId}
                sourceCard={reviewSourceCard}
                headDetails={reviewHeadDetails}
                sourceNotice={clioraSourcesNotice ? { text: clioraSourcesNotice, onDismiss: () => (clioraSourcesNotice = "") } : null}
                completion={reviewCompletionBar}
                block={reviewBlock}
                onShowHistory={showHistory}
                onReturnToCliora={() => void returnFromReview()}
              />
            </div>
          </div>
          {/if}
          {#if blameRequest}
            <div class="blame-layer" style={`--blame-left:${blameLeft}px`}>
              <BlamePane
                bind:this={blameView}
                repository={opened.summary.path}
                path={blameRequest.path}
                revision={blameRequest.revision}
                line={blameRequest.line}
                versionLabel={blameRequest.label}
                generation={opened.generation}
                {nextId}
                onGeneration={adoptGeneration}
                onClose={() => closeBlame()}
                onCopy={(text, label) => void copyText(text, label)}
                onFileHistory={(path) => {
                  openFileHistory(path);
                  closeBlame(false);
                }}
                onOpenCommit={(oid) => {
                  openCommitSearch(oid);
                  closeBlame(false);
                }}
                onLineHistory={(path, startLine, endLine, rev) => {
                  closeBlame(false);
                  openLineHistory(path, startLine, endLine, rev);
                }}
                autolinkRules={currentAutolinkRules}
              />
            </div>
          {/if}
        </div>
      {:else if !experimentalOverviewActive}
        <Welcome
          {recent}
          repos={selectedProject ? switcherRepos : undefined}
          projectName={selectedProject?.manifest.name ?? null}
          {experimentalWorkbench}
          onEnableWorkbench={() => void changeExperimentalWorkbench(true)}
          onProjects={manageProjects}
          disabled={writeLocked}
          recentDisabled={switchBlocked(commandState)}
          disabledReason={writeLocked ? switchBlockedReason(commandState) : ""}
          diagnostic={gitDiagnostic}
          onDiagnose={gitDiagnostic ? openGitDiagnostics : undefined}
          onAdd={() => runCommand("repo.add")}
          onClone={() => runCommand("repo.clone")}
          onCreate={() => runCommand("repo.create")}
          onOpenRemote={() => runCommand("repo.openRemote")}
          onOpen={openRecent}
          onContextMenu={repoContextMenu}
        />
      {/if}
    </main>
  </div>

  {#if opened}
    <!-- 终端在三个工作台视图之外：切换视图不重挂；切换仓库时 path 变化，面板附着该仓库的会话。 -->
    <TerminalPanel
      bind:this={terminalPanel}
      path={opened.summary.path}
      remoteConnectionId={remoteRepoState?.connectionId}
      remoteConnected={remoteRepoState?.connected}
      open={repositoryVisible && terminalOpen}
      expanded={terminalOpen}
      bind:maximized={terminalMaximized}
      theme={resolvedTheme}
      fontSize={terminalPrefs.fontSize}
      defaultProfile={terminalPrefs.profile ?? null}
      onClose={() => setTerminalDrawer(false)}
      onFontSize={(size) => changeTerminalPrefs({ ...terminalPrefs, fontSize: size })}
      onOpenSettings={openTerminalSettings}
      onCountChange={recordTerminalCount}
      onHeightChange={(height) => (terminalHeight = height)}
    />
    <ActivityLogPanel
      bind:maximized={activityMaximized}
      path={opened.summary.path}
      open={repositoryVisible && activityLogOpen}
      generation={opened.generation}
      onClose={() => setActivityLogDrawer(false)}
      onCopyText={(text, label) => void copyText(text, label)}
      onHeightChange={(height) => (activityLogHeight = height)}
      onErrorCountChange={(count) => {
        if (activityLogOpen) {
          activityErrorSerial += 1;
          activityErrorCount = count;
        }
      }}
    />
  {/if}

  <StatusBar
    cloneCount={cloneTasks.visible.length}
    onClones={() => cloneListOpen = true}
    hasRepo={repositoryVisible}
    overview={experimentalOverviewActive ? {
      returnName: opened?.summary.name,
      onReturn: () => { if (opened) selectRepoTab(opened.summary.path); },
    } : null}
    onShowShortcuts={() => runCommand("dialog.shortcuts")}
    busy={writeLocked}
    busyLabel={pendingLabel}
    refreshing={refreshActive}
    degraded={repositoryVisible && degraded}
    warning={warning}
    onRefresh={() => runCommand("view.refresh")}
    {sidebarHidden}
    onToggleSidebar={experimentalWorkbench || drawerSurface ? undefined : () => runCommand("rail.toggle")}
    {focusedReading}
    onToggleReading={!drawerSurface && canFocusReading ? exitReadingFromStatus : undefined}
    {conflictCount}
    {mergeInProgress}
    mergeOperation={mergeOperation}
    mergeCanContinue={mergeCanContinue}
    onOpenMerge={experimentalWorkbench ? undefined : () => runCommand("task.merge")}
    {bisectState}
    onOpenBisect={() => {
      layout.setHidden(false);
      showHistory();
    }}
    updateVersion={updateState.offer?.version ?? null}
    onOpenUpdate={() => openSettings("update")}
    terminalOpen={repositoryVisible && terminalOpen}
    {terminalCount}
    onToggleTerminal={repositoryVisible ? () => runCommand("terminal.toggle") : undefined}
    activityLogOpen={repositoryVisible && activityLogOpen}
    {activityErrorCount}
    onToggleActivityLog={repositoryVisible ? () => runCommand("activityLog.toggle") : undefined}
    remoteConnection={remoteConnectionStatus}
    {experimentalWorkbench}
  />
</div>


{#if cloneListOpen}
  <Modal title="克隆任务" titleId="clone-list-title" icon="download" onClose={() => cloneListOpen = false}>
    <div class="form-grid">
      {#each cloneTasks.visible as item (item.id)}
        <CloneProgress task={item}
          onOpen={(key) => {
            cloneListOpen = false;
            void tick().then(() => openRecent(key));
          }}
          onDismiss={() => {
            cloneTasks.remove(item);
            if (!cloneTasks.visible.length) cloneListOpen = false;
          }}
        />
      {/each}
    </div>
  </Modal>
{/if}

{#if remotePickerOpen}
  <!-- 远端仓库在主窗口打开：这里只选主机与路径，不再有独立的远端工作台（T6）。 -->
  <Modal
    title={remoteReviewSource ? "打开 Cliora 远端审查" : "打开远端仓库"}
    titleId="remote-open-title"
    icon="cloud"
    size="md"
    width="min(560px, 100%)"
    description="选择 SSH 主机及其文件系统中的路径。"
    locked={remotePickerBusy}
    lockedAction={remoteOpenAttempt ? "连接" : "读取主机"}
    onClose={() => void closeRemotePicker()}
  >
    <div class="confirm-body" data-modal-impact="remote-open">
      <div>
        <span class="hint">主机</span>
        {#if remoteReviewSource}
          <input class="input" aria-label="SSH 主机" readonly value={remoteReviewHostName || remoteReviewSource.targetId} />
        {:else}
          <select
            class="select"
            aria-label="SSH 主机"
            title={remotePickerBusy ? "正在连接远端，完成后才能换主机" : "选择要连接的 SSH 主机"}
            bind:value={remoteTargetId}
            onchange={() => {
              remoteInstall = null;
              remoteBrowsing = false;
            }}
            disabled={remotePickerBusy}
          >
            {#each remotePickerTargets as target (target.targetId)}
              <option value={target.targetId} disabled={Boolean(target.unavailableReason)}>
                {target.name}{target.unavailableReason ? " · " + target.unavailableReason : ""}
              </option>
            {/each}
          </select>
        {/if}
      </div>
      {#if !remoteReviewSource && !remotePickerProjectHostId}
        <label>
          <span class="hint">仓库操作</span>
          <select
            class="select"
            aria-label="远端仓库操作"
            title={remotePickerBusy ? "正在连接远端，完成后才能更改操作" : "选择仓库操作"}
            value={remotePickerAction}
            onchange={(event) => {
              const action = event.currentTarget.value;
              if (action === "open" || action === "create" || action === "clone") {
                remotePickerAction = action;
                remoteInstall = null;
              }
            }}
            disabled={remotePickerBusy}
          >
            <option value="open">打开已有仓库</option>
            <option value="create">新建仓库</option>
            <option value="clone">克隆仓库</option>
          </select>
        </label>
      {/if}
      <div>
        <span class="hint">{remotePickerAction === "clone" ? "远端父目录" : "远端路径"}</span>
        <div class="remote-path-row">
          <input
            class="input"
            aria-label="远端路径"
            bind:value={remotePath}
            oninput={() => (remoteInstall = null)}
            placeholder="/srv/repo 或 C:/repo"
            title={remotePickerBusy
              ? "正在连接远端，完成后才能修改路径"
              : remoteReviewSource
                ? "审查来源绑定原远端工作树，不能在这里改动"
                : "远端工作树的绝对路径"}
            readonly={remoteReviewSource !== null}
            disabled={remotePickerBusy}
          />
          {#if !remoteReviewSource}
            <button
              type="button"
              class="btn btn-secondary"
              data-remote-browse-toggle
              aria-expanded={remoteBrowsing}
              title={remotePickerBusy ? "正在连接远端" : !remoteTarget ? "请先选择一台 SSH 主机" : remoteTarget.unavailableReason ?? "浏览这台主机上的目录"}
              disabled={remotePickerBusy || !remoteTarget || Boolean(remoteTarget.unavailableReason)}
              onclick={() => (remoteBrowsing = !remoteBrowsing)}
            >{remoteBrowsing ? "收起浏览" : "浏览…"}</button>
          {/if}
        </div>
      </div>
      {#if remoteBrowsing && remoteTarget && !remoteReviewSource}
        {#key remoteTarget.targetId + remoteTarget.targetRevision}
          <RemoteDirectoryBrowser
            hostId={remoteTarget.targetId}
            hostRevision={remoteTarget.targetRevision}
            mode={remotePickerAction === "open" ? "open" : "parent"}
            initialPath={remotePath}
            onSelect={pickRemoteBrowsePath}
            onClose={() => (remoteBrowsing = false)}
          />
        {/key}
      {/if}
      {#if remotePickerAction === "clone" && !remoteReviewSource}
        <label>
          <span class="hint">克隆地址</span>
          <input
            class="input"
            aria-label="克隆地址"
            placeholder="https://git.example/repo.git"
            title={remotePickerBusy ? "连接期间无法修改克隆地址" : "输入 SSH 主机能够访问的 Git 地址"}
            disabled={remotePickerBusy}
            bind:value={remoteCloneUrl}
            oninput={(event) => {
              remoteInstall = null;
              if (!/^https?:\/\//i.test(event.currentTarget.value.trim())) remoteCloneAuth = false;
            }}
          />
        </label>
        <label>
          <span class="hint">目录名（可选）</span>
          <input class="input" aria-label="克隆目录名" title={remotePickerBusy ? "连接期间无法修改克隆目录名" : undefined} disabled={remotePickerBusy} bind:value={remoteCloneName} oninput={() => (remoteInstall = null)} />
        </label>
        {#if /^https?:\/\//i.test(remoteCloneUrl.trim())}
          <label>
            <input type="checkbox" bind:checked={remoteCloneAuth} title={remotePickerBusy ? "连接期间无法更改认证方式" : undefined} disabled={remotePickerBusy} onchange={() => (remoteInstall = null)} />
            <span>为这次克隆提供 HTTP 凭据</span>
          </label>
          {#if remoteCloneAuth}
            <label>
              <span class="hint">HTTP 用户名</span>
              <input class="input" autocomplete="username" title={remotePickerBusy ? "连接期间无法修改 HTTP 用户名" : undefined} disabled={remotePickerBusy} bind:value={remoteCloneUser} oninput={() => (remoteInstall = null)} />
            </label>
            <label>
              <span class="hint">密码或令牌</span>
              <input class="input" type="password" autocomplete="off" title={remotePickerBusy ? "连接期间无法修改凭据" : undefined} disabled={remotePickerBusy} bind:value={remoteClonePassword} oninput={() => (remoteInstall = null)} />
            </label>
            <label>
              <input type="checkbox" bind:checked={remoteCloneRemember} title={remotePickerBusy ? "连接期间无法更改凭据保存选项" : undefined} disabled={remotePickerBusy} onchange={() => (remoteInstall = null)} />
              <span>交给 SSH 主机上已配置的 Git 凭据助手</span>
            </label>
          {/if}
        {/if}
      {/if}
      {#if remoteReviewSource}
        <p class="hint">这条审查绑定原主机与远端工作树；任一项已变化时请从 Cliora 重新发起。</p>
      {/if}
      {#if remoteProgress && remoteOpenAttempt}
        {#if remoteCloneCanDetach && remoteOpenAttempt.clone}
          <CloneProgress task={remoteOpenAttempt.clone} />
        {:else if remotePhase}
          <RemoteOpenProgress phases={remotePhaseList} current={remotePhase} label={remoteProgress} started={remoteOpenAttempt.started} />
        {:else}
          <p class="hint">
            <RemoteOpenStatus label={remoteProgress} started={remoteOpenAttempt.started} />
          </p>
        {/if}
      {:else if remoteFailure && remotePickerError}
        <RemoteOpenProgress phases={remoteFailure.phases} failed={remoteFailure.phase} next={remoteFailure.next} />
      {/if}
      {#if remoteInstall && !remoteProgress}
        <p class="hint" role="status">
          这台主机还没有可用的 Twiglane 远端组件（{remoteInstall.version}，{remoteInstall.size} 字节）。传输需要你确认。
        </p>
      {/if}
      {#if remotePickerError}
        <p class="hint" role="alert" data-remote-error>{remotePickerError}</p>
      {/if}
      {#if currentProvisionPending && !remoteInstall}
        <p class="hint">请先检查远端目标。已有仓库可用「打开已有仓库」进入。确认可以再次创建或克隆后，再开始新操作。</p>
      {/if}
      {#if remoteOpenReason && !remoteProgress}
        <p class="hint">{remoteOpenReason}</p>
      {/if}
    </div>
    {#snippet footer()}
      <span class="spacer"></span>
      {#if remoteCloneCanDetach}
        <button
          type="button"
          class="btn btn-secondary"
          title="远端克隆已开始，可在后台继续；当前仓库保持不变"
          onclick={continueRemoteCloneInBackground}
        >在后台继续</button>
      {:else if remotePickerBusy && remoteOpenAttempt}
        <button
          type="button"
          class="btn btn-secondary"
          data-remote-open-cancel
          title={remoteCancelBlocked || "停止这次连接，当前仓库保持不变"}
          disabled={remoteCancelBlocked !== ""}
          onclick={cancelRemoteOpen}
        >取消连接</button>
      {:else}
        <button
          type="button"
          class="btn btn-secondary"
          title={remotePickerBusy ? "连接进行中，完成后才能取消" : "不打开任何远端仓库"}
          disabled={remotePickerBusy}
          onclick={() => void closeRemotePicker()}
        >取消</button>
        {#if remoteInstall}
          <button
            type="button"
            class="btn btn-primary"
            title={remotePickerBusy ? "正在传输远端组件" : "确认后才会向这台主机传输并安装组件"}
            disabled={remotePickerBusy}
            onclick={() => void confirmRemoteInstall()}
          >确认安装</button>
        {:else}
          {#if currentProvisionPending}
            <button type="button" class="btn btn-secondary" disabled={remoteOpenReason !== ""} title={remoteOpenReason || "以新操作开始，保留上一次的回执"} onclick={() => void openRemoteFromPicker(currentProvisionPending ?? undefined)}>已核对，开始新操作</button>
          {/if}
          <button
            type="button"
            class="btn btn-primary"
            aria-busy={remotePickerBusy}
            title={remoteOpenReason !== "" ? remoteOpenReason : remotePickerBusy ? "正在连接远端" : undefined}
            disabled={remotePickerBusy || remoteOpenReason !== ""}
            onclick={() => void openRemoteFromPicker()}
          >{currentProvisionPending ? "重连核对上次操作" : remotePickerAction === "create" ? "创建并打开" : remotePickerAction === "clone" ? "克隆并打开" : "打开仓库"}</button>
        {/if}
      {/if}
    {/snippet}
  </Modal>
{/if}

<CommandPalette
  open={paletteOpen}
  commands={paletteCommands}
  suggested={paletteOpen ? suggestedCommands(commandState) : []}
  onClose={() => (paletteOpen = false)}
  onSearchText={repositoryVisible && filesViewEnabled ? (text) => void openFilesSearch("content", text) : undefined}
/>

{#if contextMenu}
  <ContextMenu request={contextMenu} onClose={() => (contextMenu = null)} />
{/if}

{#if submoduleConfirm}
  {@const request = submoduleConfirm}
  <ConfirmDialog
    title={request.paths.length > 1 ? `初始化或更新 ${request.paths.length} 个子模块` : "初始化或更新子模块"}
    titleId="submodule-update-title"
    icon="package"
    message="子模块会检出仓库记录的提交；需要时先从子模块的远程获取。"
    targets={request.paths.map((path) => {
      const entry = submodules.find((item) => item.path === path);
      return {
        icon: "package" as const,
        name: path,
        detail: entry ? `${SUBMODULE_STATE_LABEL[entry.state]} · ${submoduleCommitDetail(entry)}` : undefined,
      };
    })}
    targetsLabel="要初始化或更新的子模块"
    notes={[
      { tone: "info", text: "子模块的工作区会切换到记录的提交（游离 HEAD）；子模块里其他本地提交不会删除。" },
      { tone: "ok", text: "子模块内有未提交的修改时整体不更新，不会覆盖任何文件。" },
      { tone: "info", text: "联网获取时可以随时取消；HTTP(S) 认证失败会提示登录。" },
    ]}
    confirmLabel="初始化并更新"
    confirmIcon="download"
    focus="confirm"
    impact="submodule-update"
    onConfirm={() => void confirmSubmoduleUpdate()}
    onCancel={() => (submoduleConfirm = null)}
  />
{/if}
{#if reviewClose}
  {@const pendingClose = reviewClose}
  {@const unsent = pendingClose.impacts.reduce((sum, impact) => sum + impact.unsent, 0)}
  {@const drafts = pendingClose.impacts.reduce((sum, impact) => sum + impact.drafts, 0)}
  <ConfirmDialog
    title={pendingClose.scope === "all" ? "关闭全部审查来源" : "关闭审查来源"}
    titleId="review-close-title"
    icon="alert"
    tone="warning"
    message={`关闭后这些来源里${unsent > 0 ? ` ${unsent} 条未送回的意见` : ""}${unsent > 0 && drafts > 0 ? "和" : ""}${drafts > 0 ? ` ${drafts} 条意见草稿` : ""}会被丢弃，无法找回。仓库与阅读记录保留。`}
    targets={pendingClose.impacts.map((impact) => {
      const entry = reviewSources.find((item) => item.reviewId === impact.reviewId);
      return {
        icon: "sparkle" as const,
        name: entry ? `${entry.projectLabel} · ${entry.repoName}` : impact.reviewId.slice(0, 8),
        detail: [impact.unsent > 0 ? `${impact.unsent} 条未送回的意见` : "", impact.drafts > 0 ? `${impact.drafts} 条草稿` : ""].filter(Boolean).join(" · "),
      };
    })}
    targetsLabel="会丢失内容的来源"
    notes={[{ tone: "info", text: "不会自动切换到其他来源；需要时从来源菜单选择。" }]}
    confirmLabel="仍然关闭"
    confirmIcon="x"
    onConfirm={() => void performCloseSources(pendingClose.ids, pendingClose.scope)}
    onCancel={() => (reviewClose = null)}
  >
    <div class="review-close-copy">
      <button type="button" class="btn btn-secondary btn-sm" onclick={copyCloseImpacts}>
        <Icon name="copy" size={13} />复制意见
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => {
          copyCloseImpacts();
          void performCloseSources(pendingClose.ids, pendingClose.scope);
        }}
      >复制意见后关闭</button>
    </div>
  </ConfirmDialog>
{/if}
{#if draftConfirm}
  {@const copy = DRAFT_CONFIRM[draftConfirm.purpose]}
  <ConfirmDialog
    title={copy.title}
    titleId="review-draft-confirm-title"
    icon="alert"
    tone="warning"
    message={copy.message}
    notes={[{ tone: "info", text: "取消则停在这里，草稿与意见原样保留。" }]}
    confirmLabel={copy.confirm}
    cancelLabel="继续编辑草稿"
    focus="cancel"
    onConfirm={() => settleDraftConfirm(true)}
    onCancel={() => settleDraftConfirm(false)}
  />
{/if}
{#if exitRequest}
  {#key exitRequest.requestId}
    <ExitGuard
      request={exitRequest}
      context={(session) => ({
        generation: opened?.summary.path === session.repository ? opened.generation : session.snapshot?.generation ?? 0,
        nextId,
        onGeneration: (generation) => {
          if (opened?.summary.path === session.repository) adoptGeneration(generation);
        },
      })}
      onSaved={(repo, snapshot) => {
        if (opened?.summary.path === repo) handleEditSaved(snapshot);
      }}
      onError={showError}
      onDone={(id) => { if (exitRequest?.requestId === id) exitRequest = null; }}
    />
  {/key}
{/if}

{#if worktreeRemoval}
  {@const removal = worktreeRemoval}
  <ConfirmDialog
    title={removal.head.missing ? "删除空工作区" : removal.force ? "强制删除工作区" : "删除工作区"}
    titleId="worktree-remove-title"
    message={removal.head.missing
      ? "该工作区目录已不存在，仅从主仓库清理这条 Git worktree 管理记录并移出最近列表？"
      : removal.force
        ? "这个工作区里有未提交的改动或未跟踪文件。强制删除会把它们一起删掉。"
        : "删除这个 worktree 的目录，并从最近列表移除？"}
    targets={[{
      icon: "folder",
      name: removal.repo.name,
      detail: removal.preview?.target ?? removal.repo.remotePath ?? displayPath(removal.repo.path),
      tag: removal.preview
        ? removal.preview.branch ?? (removal.preview.head ? shortOid(removal.preview.head) : undefined)
        : removal.head.branch ?? removal.head.detached ?? (removal.head.missing ? "目录不存在" : undefined),
      tagTone: "info",
    }]}
    targetsLabel={removal.head.missing ? "要清理的空工作区" : "要删除的工作区"}
    notes={[
      ...(removal.head.missing
        ? [{ tone: "info" as const, text: "目录在磁盘上已不存在，此操作仅清理这条工作区的 Git 管理记录，不会删除磁盘文件。" }]
        : []),
      ...(removal.force ? [{ tone: "warn" as const, text: "未提交的改动和未跟踪文件会被永久删除，本应用不能恢复。" }] : []),
      ...(removal.dropRemote && removal.plan?.remoteBranch
        ? [{ tone: "warn" as const, text: `远程分支 ${removal.plan.remoteBranch} 会从远程移除，其他协作者也将看不到它。` }]
        : []),
      removal.dropBranch && removal.plan?.branch
        ? { tone: "info" as const, text: `本地分支 ${removal.plan.branch} 用 git branch -d 删除：还有未合入的提交时会保留它，不会丢提交。` }
        : { tone: "ok" as const, text: "本地分支和已有提交都保留在主仓库里，可以随时重新检出。" },
      ...(removal.head.mainPath ? [{ tone: "info" as const, text: `由主仓库执行 git worktree remove：${displayPath(removal.head.mainPath)}` }] : []),
    ]}
    confirmLabel={removal.head.missing
      ? "删除空工作区"
      : removal.force
        ? "强制删除"
        : (removal.dropBranch && removal.plan?.branch) || (removal.dropRemote && removal.plan?.remoteBranch)
          ? "删除工作区和分支"
          : "删除工作区"}
    confirmIcon="trash"
    busy={removal.busy}
    error={removal.error}
    confirmBlocked={isRemoteRepositoryKey(removal.repo.path) && !removal.preview
      ? (removal.checking ? "正在读取远端工作区预览。" : "请先核对远端工作区预览。")
      : null}
    focusKey={removal.force}
    impact="worktree-remove"
    onConfirm={() => void confirmRemoveWorktree()}
    onCancel={() => (worktreeRemoval = null)}
  >
    {#if removal.plan?.branch}
      {@const plan = removal.plan}
      <label class="confirm-option">
        <input type="checkbox" class="checkbox" checked={removal.dropBranch} disabled={removal.busy} title={removal.busy ? BUSY_REASON : undefined} onchange={(event) => {
          if (worktreeRemoval) worktreeRemoval = { ...worktreeRemoval, dropBranch: event.currentTarget.checked };
        }} />
        <span>
          同时删除本地分支 <code>{plan.branch}</code>{#if plan.branchMerged}<em class="confirm-option-tag ok">已合入主干</em>{:else}<em class="confirm-option-tag">未合入</em>{/if}
          <small>{plan.branchMerged ? "提交已全部在主干里，删除不会丢失提交" : "还有未合入的提交时 Git 会拒绝并保留这个分支"}</small>
        </span>
      </label>
      {#if plan.remoteBranch}
        <label class="confirm-option">
          <input type="checkbox" class="checkbox" checked={removal.dropRemote} disabled={removal.busy} title={removal.busy ? BUSY_REASON : undefined} onchange={(event) => {
            if (worktreeRemoval) worktreeRemoval = { ...worktreeRemoval, dropRemote: event.currentTarget.checked };
          }} />
          <span>
            同时删除远程分支 <code>{plan.remoteBranch}</code>{#if plan.remoteMerged}<em class="confirm-option-tag ok">已合入主干</em>{:else}<em class="confirm-option-tag warn">未合入</em>{/if}
            <small>{plan.remoteMerged ? "MR/PR 合并后清理远程分支；其他协作者将看不到它" : "它还有主干里没有的提交；删除后其他协作者将看不到它"}</small>
          </span>
        </label>
      {/if}
    {/if}
  </ConfirmDialog>
{/if}

{#if worktreePrune}
  {@const prune = worktreePrune}
  <ConfirmDialog
    title="清理失效工作区"
    titleId="worktree-prune-title"
    tone="warning"
    message={prune.loading
      ? `正在检查 ${prune.repoName} 中目录已不存在的失效工作区记录…`
      : prune.preview
        ? prune.preview.entries.length > 0
          ? `在 ${prune.repoName} 中发现 ${prune.preview.entries.length} 条目录已不存在的失效工作区记录，确认后将清理这些 Git 管理记录。`
          : `${prune.repoName} 中没有需要清理的失效工作区记录。`
        : `无法预览 ${prune.repoName} 的失效工作区记录。`}
    targets={(prune.preview?.entries ?? []).map((entry) => ({
      icon: "folder",
      name: baseName(entry.path),
      detail: displayPath(entry.path),
      tag: "目录不存在",
      tagTone: "info",
    }))}
    targetsLabel="将清理的失效工作区"
    notes={[
      { tone: "info", text: "此操作仅清理目录已不存在的 Git worktree 管理记录，不会删除磁盘上的已有文件。" },
      { tone: "ok", text: "本地分支和已有提交都保留在主仓库里，已锁定的工作区不会被清理。" },
      { tone: "info", text: `主仓库：${displayPath(prune.mainPath)}` },
    ]}
    confirmLabel={prune.preview && prune.preview.entries.length > 0 ? `清理 ${prune.preview.entries.length} 条失效记录` : "清理失效记录"}
    confirmIcon="trash"
    busy={prune.busy}
    error={prune.error}
    confirmBlocked={prune.loading
      ? "正在预览可清理的失效工作区记录。"
      : !prune.preview
        ? "预览未完成，无法执行清理。"
        : prune.preview.entries.length === 0
          ? "没有需要清理的失效工作区记录。"
          : null}
    impact="worktree-prune"
    onConfirm={() => void confirmPruneWorktrees()}
    onCancel={() => (worktreePrune = null)}
  />
{/if}

{#if opened}
  <!-- 右键「放弃更改…」的确认层：与溢出菜单同一套影响清单与确认流程，只是入口不同。 -->
  <RecoveryActions
    bind:this={recovery}
    variant="headless"
    {opened}
    disabled={writeLocked}
    {nextId}
    onSnapshot={applySnapshot}
    onFailure={handleMutationError}
    onNotice={notice}
    onMerge={() => runCommand("task.merge")}
    discardBackupReason={discardBackupsUnavailable}
    {onDiscarded}
  />
  {#if discardBackupsRequest}
    <DiscardBackups
      {opened}
      disabled={writeLocked}
      {nextId}
      focusId={discardBackupsRequest.focusId}
      autoRestore={discardBackupsRequest.autoRestore}
      unavailable={discardBackupsUnavailable}
      dirtyPaths={entryDrafts}
      onUndo={(oid) => {
        const repo = opened?.summary.path;
        discardBackupsRequest = null;
        void tick().then(() => {
          if (opened && opened.summary.path === repo && opened.snapshot.branch.headOid === oid) void recovery?.undoLatest(oid);
        });
      }}
      onReflog={() => {
        const repo = opened?.summary.path;
        discardBackupsRequest = null;
        void tick().then(() => {
          if (opened && opened.summary.path === repo) runCommand("task.reflog");
        });
      }}
      onClose={() => (discardBackupsRequest = null)}
      onSnapshot={applySnapshot}
      onNotice={notice}
      onGeneration={adoptGeneration}
    />
  {/if}
  {#if ignoreRulesRequest}
    <IgnoreRulesDialog
      path={opened.summary.path}
      generation={opened.generation}
      disabled={writeLocked}
      {nextId}
      returnFocus={ignoreRulesRequest.returnFocus}
      onClose={() => (ignoreRulesRequest = null)}
      onGeneration={adoptGeneration}
      onSnapshot={applySnapshot}
    />
  {/if}
{/if}

{#if shortcutsOpen}
  <ShortcutHelpModal
    returnFocus={shortcutsReturnFocus}
    workbench={experimentalWorkbench}
    onOpenShortcutSettings={() => {
      shortcutsOpen = false;
      shortcutsReturnFocus = null;
      void tick().then(() => openSettings("shortcuts"));
    }}
    onClose={() => {
      shortcutsOpen = false;
      shortcutsReturnFocus = null;
    }}
  />
{/if}

{#if opened && documentRequest}
  <DocumentDialog
    repository={opened.summary.path}
    old={documentRequest.sources.old}
    new={documentRequest.sources.new}
    side={documentRequest.side}
    generation={opened.generation}
    {nextId}
    onGeneration={adoptGeneration}
    session={documentSession}
    returnFocus={documentRequest.trigger}
    abbrevLength={opened.abbrevLength ?? 0}
    onClose={closeDocument}
  />
{:else if waitingPanel}
  {#key waitingPanel}
    <PendingTask panel={waitingPanel} returnFocus={taskReturnFocus} onClose={() => closeTask(true)} />
  {/key}
{:else if opened && taskModal === "stash"}
  {@const StashModal = taskPanels.stash.component}
  <StashModal
    {opened}
    returnFocus={taskReturnFocus}
    disabled={writeLocked}
    {nextId}
    onClose={closeTask}
    onGeneration={adoptGeneration}
    onSnapshot={mergeSnapshot}
    onFailure={handleMutationError}
    onNotice={notice}
    onOpenChanges={openConflict}
    onFileContextMenu={stashFileMenu}
    initialPaths={stashPaths}
    initialOid={stashInitialOid}
    onOpenExternalDiff={(request) => void launchExternalTool(request)}
    externalTools={externalToolContext}
    externalDiffDisabledReason={externalToolDisabledReason}
    diffAlgorithm={effectiveDiffAlgorithm}
    onStashChanged={() => void refreshStashCount()}
    onExportStashPatch={(record) => openPatch("export", { kind: "stash", oid: record.oid, message: record.message })}
  />
{:else if opened && taskModal === "merge"}
  {@const MergeModal = taskPanels.merge.component}
  <MergeModal
    {opened}
    returnFocus={taskReturnFocus}
    focusPath={conflictFocus}
    initialSource={mergeSource}
    initialTarget={mergeTarget}
    initialMode={mergeMode}
    initialAbort={mergeAbortIntent}
    {divergedPull}
    {branchGroups}
    disabled={writeLocked}
    {nextId}
    onClose={() => closeTask(true)}
    closeLabel={taskReturn === "branch" ? "返回分支与标签" : undefined}
    onSnapshot={mergeSnapshot}
    onGeneration={adoptGeneration}
    onFailure={handleMutationError}
    onNotice={notice}
    onOpenStash={() => runCommand("task.stash")}
    onOpenChanges={() => {
      closeTask();
      showChanges();
    }}
    onOpenHistory={() => {
      closeTask();
      showHistory();
    }}
    onPush={() => void runSync("push", (path, generation, credential) => api.pushBranch(path, generation, nextId(), ...credentialArgs(credential)))}
    onSquashDone={handleSquashDone}
    onOpenExternalMerge={(path, toolId) =>
      opened ? openExternalTool({ kind: "mergeTool", repoPath: opened.summary.path, relativePath: path, toolId: toolId ?? null }) : Promise.resolve(false)}
    externalTools={externalToolContext}
    externalMergeDisabledReason={externalToolDisabledReason}
  />
{:else if opened && taskModal === "compare"}
  {@const CompareModal = taskPanels.compare.component}
  <CompareModal
    {opened}
    initialBase={compareBase}
    initialHead={compareHead}
    disabled={writeLocked}
    {nextId}
    onGeneration={adoptGeneration}
    onFailure={handleMutationError}
    onCopyText={(text, what) => void copyText(text, what)}
    onOpenReview={startLocalCompare}
    onLineHistory={(path, startLine, endLine, rev) => openLineHistory(path, startLine, endLine, rev)}
    onExternalTool={(request) => void launchExternalTool(request)}
    externalTools={externalToolContext}
    externalDiffDisabledReason={externalToolDisabledReason}
    autolinkRules={currentAutolinkRules}
    diffAlgorithm={effectiveDiffAlgorithm}
    closeLabel={taskReturn === "branch" ? "返回分支与标签" : undefined}
    returnFocus={taskReturnFocus}
    onClose={() => closeTask(true)}
  />
{:else if opened && taskModal === "branch"}
  {@const BranchDialog = taskPanels.branch.component}
  <BranchDialog
    bind:this={branchDialog}
    {opened}
    initialView={branchDialogSaved && branchDialogSaved.repo === opened.summary.path ? branchDialogSaved : null}
    returnFocus={taskReturnFocus}
    disabled={writeLocked}
    onClose={closeTask}
    onBusy={(name) => (pending = name)}
    onSnapshot={applySnapshot}
    onFailure={handleMutationError}
    onNotice={notice}
    onOpenHistory={(next) => {
      closeTask();
      openCommitSearch(next);
    }}
    onMergeBranch={(name) => mergeFromBranches(() => mergeBranchIntoCurrent(name))}
    onMergeInto={(name) => mergeFromBranches(() => mergeCurrentInto(name))}
    onRebaseBranch={(name) => mergeFromBranches(() => rebaseCurrentOnto(name))}
    onCompare={(target) => mergeFromBranches(() => openCompare(target))}
    startCreating={branchCreateIntent}
    startBase={branchCreateBase}
    startBaseLabel={branchCreateBaseLabel}
    startName={branchCreateName}
    startInWorktree={branchCreateWorktree}
    startDelete={branchDeleteIntent}
    initialTab={branchInitialTab}
    initialRenameBranch={branchRenameIntent}
    initialTagName={branchTagNameIntent}
    initialTagAction={branchTagActionIntent}
    initialTagTarget={branchTagTarget}
    backgroundClone={pending === "clone"}
    {branchGroups}
    blockedReason={writeLocked ? switchBlockedReason(commandState) : null}
    operation={mergeOperation}
    onOpened={rememberOpened}
    beforeOpen={branchWorktreeGate}
    onRecent={replaceLocalRecents}
    {nextId}
    onGeneration={adoptGeneration}
    beforeStashSwitch={() => confirmEditorLeave("临时保存改动并切换分支")}
    onStashSwitchResult={handleStashSwitchResult}
    onOpenMerge={() => openTask("merge")}
    onAuthRequired={offerSyncLogin}
    sortOrder={tagSort}
    onSortOrder={(next) => void changeTagSort(next)}
    autolinkRules={currentAutolinkRules}
  />
{:else if taskModal === "settings"}
  {@const SettingsModal = taskPanels.settings.component}
  <SettingsModal
    {theme}
    {git}
    returnFocus={taskReturnFocus}
    disabled={writeLocked}
    section={settingsSection}
    onClose={() => {
      closeTask();
      // 设置里可能改了 user.name / user.email：关闭后重读标题栏显示的当前身份（不再弹提示）。
      if (opened) void loadRepoIdentity(opened.summary.path, opened.generation, false);
    }}
    onTheme={(next) => runCommand(`theme.${next}`)}
    {pullIntegration}
    {autoFetchMinutes}
    onAutoFetch={(next) => void changeAutoFetch(next)}
    {branchGroups}
    filesView={filesViewEnabled}
    changeRequestsEnabled={changeRequestsEnabled}
    onPullIntegration={(next) => void changePullIntegration(next)}
    onBranchGroups={(next) => void changeBranchGroups(next)}
    onFilesView={(next) => void changeFilesView(next)}
    tagsView={tagsViewEnabled}
    onTagsView={(next) => void changeTagsView(next)}
    {titlebarNavigation}
    onTitlebarNavigation={(next) => void changeTitlebarNavigation(next)}
    {experimentalWorkbench}
    {experimentalWorkbenchBlockedReason}
    onExperimentalWorkbench={(next) => void changeExperimentalWorkbench(next)}
    {historyMenuMode}
    onHistoryMenuMode={(next) => void changeHistoryMenuMode(next)}
    {diffAlgorithm}
    onDiffAlgorithm={(next) => void changeDiffAlgorithm(next)}
    autolinkRules={currentAutolinkRules}
    remoteUrls={currentRemoteUrls}
    onAutolinkRules={saveRepoAutolinks}
    onChangeRequests={(next) => void applyChangeRequests(next)}
    {terminalPrefs}
    {terminalProfiles}
    onTerminalPrefs={changeTerminalPrefs}
    onLoadTerminalProfiles={loadTerminalProfiles}
    onRedetect={redetectGit}
    onChooseGit={chooseGit}
    onClearGit={clearGit}
    repoPath={opened?.summary.path ?? null}
    repoGeneration={opened?.generation ?? null}
    onRepoGeneration={(nextGen) => {
      adoptGeneration(nextGen);
      if (opened) void loadCommitTemplate(opened.summary.path, nextGen, false);
    }}
    {nextId}
    {externalTools}
    onExternalTools={(next) => (externalTools = next)}
    onIdentityApplied={(result) => identityApplied(result, false)}
    onIdentityProfiles={(next) => (identityState = next)}
    onKeybindings={(overrides) => loadShortcutOverrides(overrides)}
  />
{:else if opened && taskModal === "scope"}
  {@const ScopeModal = taskPanels.scope.component}
  <ScopeModal
    {opened}
    {nextId}
    disconnected={Boolean(remoteKey && !remoteRepoState?.connected)}
    diffAlgorithm={effectiveDiffAlgorithm}
    context={effectiveDiffContext}
    {diffContextDisabledReason}
    scopeLabel={scope.label}
    paths={scope.paths}
    returnFocus={taskReturnFocus}
    onClose={closeTask}
  />
{:else if opened && taskModal === "publish"}
  <PublishModal
    branch={branchText}
    returnFocus={taskReturnFocus}
    upstream={opened.snapshot.branch.upstream}
    remote={remoteName ?? "origin"}
    {ahead}
    disabled={writeLocked}
    busy={pending}
    onClose={closeTask}
    onPublish={() => {
      closeTask();
      runSync("publish", (path, generation, credential) => api.publishBranch(path, "", generation, nextId(), ...credentialArgs(credential)));
    }}
    onAssociate={() => {
      closeTask();
      runSync("associate", (path, generation) => api.associateUpstream(path, "", generation, nextId()));
    }}
  />
{:else if opened && taskModal === "forcePush"}
  {@const ForcePushDialog = taskPanels.forcePush.component}
  <ForcePushDialog
    {opened}
    returnFocus={taskReturnFocus}
    disabled={writeLocked}
    {nextId}
    onClose={closeTask}
    onDone={forcePushDone}
    onGeneration={adoptGeneration}
    onAuthRequired={offerSyncLogin}
  />
{:else if opened && taskModal === "reflog"}
  {@const ReflogModal = taskPanels.reflog.component}
  <ReflogModal
    {opened}
    returnFocus={taskReturnFocus}
    disabled={writeLocked}
    {nextId}
    onClose={closeTask}
    onDone={reflogDone}
    onGeneration={adoptGeneration}
  />
{:else if opened && taskModal === "interactiveRebase" && rebaseBase}
  {@const InteractiveRebaseModal = taskPanels.interactiveRebase.component}
  <InteractiveRebaseModal
    {opened}
    base={rebaseBase}
    returnFocus={taskReturnFocus}
    disabled={writeLocked}
    {nextId}
    onClose={closeTask}
    onDone={interactiveRebaseDone}
    onGeneration={adoptGeneration}
  />
{:else if opened && taskModal === "changeRequest"}
  <!-- 创建 MR/PR：平台、令牌和网页回退都在原生侧；这里只挂对话框并交回通知与关闭。 -->
  {@const ChangeRequestModal = taskPanels.changeRequest.component}
  <ChangeRequestModal
    {opened}
    returnFocus={taskReturnFocus}
    {nextId}
    onClose={closeTask}
    onGeneration={adoptGeneration}
    onNotice={notice}
    onOpenSettings={() => openSettings("changeRequest")}
  />
{:else if opened && taskModal === "reset" && resetTarget}
  {@const ResetModal = taskPanels.reset.component}
  <ResetModal
    {opened}
    target={resetTarget}
    returnFocus={taskReturnFocus}
    disabled={writeLocked}
    {nextId}
    onClose={closeTask}
    onDone={resetDone}
    onGeneration={adoptGeneration}
  />
{:else if opened && taskModal === "lineHistory" && lineHistoryTarget}
  {@const LineHistoryModal = taskPanels.lineHistory.component}
  <LineHistoryModal
    {opened}
    filePath={lineHistoryTarget.filePath}
    startLine={lineHistoryTarget.startLine}
    endLine={lineHistoryTarget.endLine}
    rev={lineHistoryTarget.rev}
    returnFocus={taskReturnFocus}
    {nextId}
    onGeneration={adoptGeneration}
    onOpenCommit={(oid) => {
      closeTask();
      revealCommit(oid);
    }}
    onCopyText={(text, what) => void copyText(text, what)}
    onClose={closeTask}
  />
{:else if opened && taskModal === "patch"}
  {@const PatchModal = taskPanels.patch.component}
  <PatchModal
    {opened}
    initialTab={patchTab}
    initialExportSource={patchExportSource}
    returnFocus={taskReturnFocus}
    disabled={writeLocked}
    {nextId}
    onClose={closeTask}
    onSnapshot={mergeSnapshot}
    onGeneration={adoptGeneration}
    onNotice={notice}
    onFailure={handleMutationError}
    onOpenMerge={() => {
      closeTask();
      openTask("merge");
    }}
  />
{:else if opened && taskModal === "bisect"}
  {@const BisectModal = taskPanels.bisect.component}
  <BisectModal
    {opened}
    initialBad={bisectInitialBad}
    initialGood={bisectInitialGood}
    disabled={writeLocked}
    operation={mergeOperation}
    {nextId}
    returnFocus={taskReturnFocus}
    onClose={closeTask}
    onStarted={bisectStarted}
    onGeneration={adoptGeneration}
  />
{:else if opened && taskModal === "clean"}
  {@const CleanModal = taskPanels.clean.component}
  <CleanModal
    {opened}
    disabled={writeLocked}
    draftPaths={entryDrafts}
    {nextId}
    returnFocus={taskReturnFocus}
    onClose={closeTask}
    onDone={cleanDone}
    onGeneration={adoptGeneration}
  />
{:else if opened && taskModal === "quickUndo"}
  {@const QuickUndoModal = taskPanels.quickUndo.component}
  <QuickUndoModal
    {opened}
    disabled={writeLocked}
    {nextId}
    returnFocus={taskReturnFocus}
    onClose={closeTask}
    onDone={reflogDone}
    onOpenReflog={() => openTask("reflog")}
    onGeneration={adoptGeneration}
  />
{:else if opened && taskModal === "quickCommitRewrite" && quickRewriteTarget}
  {@const QuickCommitRewriteModal = taskPanels.quickCommitRewrite.component}
  <QuickCommitRewriteModal
    {opened}
    commit={quickRewriteTarget.commit}
    mode={quickRewriteTarget.mode}
    disabled={writeLocked}
    operation={mergeOperation}
    {nextId}
    returnFocus={taskReturnFocus}
    onClose={closeTask}
    onDone={quickCommitRewriteDone}
    onOpenInteractiveRebase={(base) => {
      closeTask();
      openTask("interactiveRebase");
      if (taskModal === "interactiveRebase") rebaseBase = base;
    }}
    onGeneration={adoptGeneration}
  />
{:else if opened && taskModal === "commitWorktreeDiff" && commitWorktreeDiffTarget}
  {@const CommitWorktreeDiffModal = taskPanels.commitWorktreeDiff.component}
  <CommitWorktreeDiffModal
    {opened}
    commitOid={commitWorktreeDiffTarget.commitOid}
    commitSummary={commitWorktreeDiffTarget.commitSummary}
    relativePath={commitWorktreeDiffTarget.relativePath}
    disabled={writeLocked}
    {nextId}
    onGeneration={adoptGeneration}
    onFailure={handleMutationError}
    onCopyText={(text, what) => void copyText(text, what)}
    onFileHistory={(path) => {
      closeTask();
      openFileHistory(path);
    }}
    fullFile={diffFullFile}
    onFullFile={setFullFile}
    diffAlgorithm={effectiveDiffAlgorithm}
    onReadDocument={openDocument}
    returnFocus={taskReturnFocus}
    onClose={closeTask}
  />
{/if}

{#if restoreFilePrompt}
  {@const prompt = restoreFilePrompt}
  {@const hasDrafts = prompt.draftBlocked.length > 0}
  {@const isDelete = prompt.preview?.action === "delete"}
  <Modal
    title={prompt.mode === "at" ? "恢复文件到此版本" : "恢复文件到此提交之前"}
    titleId="restore-commit-file-title"
    icon="undo"
    tone={isDelete ? "danger" : "warning"}
    size="md"
    description="仅改写当前工作区文件，不会自动暂存、提交或推送。"
    locked={prompt.working}
    lockedAction="恢复文件"
    onClose={() => {
      if (!prompt.working) restoreFilePrompt = null;
    }}
  >
    <div class="confirm-body" data-modal-impact="restore-commit-file">
      <dl class="restore-preview-facts" aria-label="恢复范围概览">
        <div>
          <dt>目标文件</dt>
          <dd class="truncate" title={prompt.path}><code>{prompt.path}</code></dd>
        </div>
        <div>
          <dt>来源提交</dt>
          <dd class="truncate" title={prompt.preview?.sourceOid ?? prompt.commitOid}>
            <code>{shortOid(prompt.preview?.sourceOid ?? (prompt.mode === "before" && prompt.parentOid ? prompt.parentOid : prompt.commitOid))}</code>
            <span>{prompt.mode === "before" ? "（父提交版本）" : prompt.commitSummary}</span>
          </dd>
        </div>
        {#if prompt.preview}
          <div>
            <dt>写入方式</dt>
            <dd>{isDelete ? "从工作区删除此文件" : "将历史内容写入工作区"}</dd>
          </div>
        {/if}
      </dl>

      {#if hasDrafts}
        <div class="callout error" role="alert" data-restore-draft-blocker>
          <Icon name="alert-circle" size={15} />
          <span>目标文件在编辑器中有未保存草稿，恢复已被拦截。请先保存或放弃草稿后再重试。</span>
        </div>
        <ul class="confirm-targets" aria-label="存在未保存草稿的路径">
          {#each prompt.draftBlocked as draftPath (draftPath)}
            <li title={draftPath}>
              <span class="confirm-target-icon"><Icon name="pencil" size={14} /></span>
              <span class="confirm-target-main"><span class="confirm-target-name">{draftPath}</span></span>
            </li>
          {/each}
        </ul>
      {:else if prompt.loading && !prompt.preview}
        <p class="hint" role="status"><span class="spinner"></span>正在预览恢复影响…</p>
      {:else if prompt.preview}
        <ul class="confirm-notes">
          {#if isDelete}
            <li class="warn"><Icon name="alert" size={14} /><span>该文件在来源提交中不存在，确认后将从工作区删除（暂存区与 HEAD 不变）。</span></li>
          {/if}
          {#if prompt.preview.willOverwriteWorktree || prompt.preview.worktreeDirty}
            <li class="warn"><Icon name="alert" size={14} /><span>当前工作区对该文件有未提交改动，确认恢复将覆盖工作区内容。</span></li>
          {/if}
          {#if prompt.preview.stagedDirty}
            <li class="info"><Icon name="info" size={14} /><span>暂存区存在该文件的已暂存改动，本次恢复不会改动暂存区。</span></li>
          {/if}
          {#if prompt.preview.note}
            <li class="info"><Icon name="info" size={14} /><span>{prompt.preview.note}</span></li>
          {/if}
        </ul>
      {/if}

      {#if prompt.notice && !prompt.error}
        <div class="callout info" role="status" data-restore-notice>
          <Icon name="info" size={15} />
          <span>{prompt.notice}</span>
        </div>
      {/if}
      {#if prompt.error}
        <div class="callout error" role="alert" data-restore-error>
          <Icon name="alert-circle" size={15} />
          <span>{prompt.error}</span>
        </div>
      {/if}
    </div>
    {#snippet footer()}
      <span class="spacer"></span>
      <button
        type="button"
        class="btn btn-secondary"
        disabled={prompt.working}
        title={prompt.working ? BUSY_REASON : "取消恢复，工作区与 Git 状态保持原样"}
        onclick={() => (restoreFilePrompt = null)}
      >取消</button>
      <button
        type="button"
        class={`btn ${isDelete ? "btn-danger" : "btn-primary"}`}
        data-restore-confirm
        disabled={prompt.working || prompt.loading || hasDrafts || !prompt.preview || writeLocked}
        title={hasDrafts
          ? "存在未保存编辑器草稿，请先保存或放弃草稿"
          : writeLocked || prompt.working
            ? BUSY_REASON
            : prompt.loading || !prompt.preview
              ? "请等待恢复预览完成"
              : isDelete
                ? "确认从工作区删除此文件"
                : "确认将历史版本写入当前工作区"}
        onclick={() => void confirmRestoreCommitFile()}
      >
        {#if prompt.working}<span class="spinner"></span>{:else}<Icon name={isDelete ? "trash" : "undo"} size={14} />{/if}
        {isDelete ? "确认从工作区删除" : "确认恢复到工作区"}
      </button>
    {/snippet}
  </Modal>
{/if}

<RepoDialogs
  {cloneTasks}
  mode={cloneOpen ? "clone" : taskModal === "remote" ? "remote" : null}
  {opened}
  disabled={writeLocked}
  onClose={closeRepoDialogs}
  onBusy={(name) => (pending = name)}
  onSnapshot={applySnapshot}
  onOpened={cloneFinished}
  onFailure={handleMutationError}
  onNotice={notice}
  {nextId}
  onPushTo={pushTo}
  onAuthRequired={offerSyncLogin}
  onRemotes={(path, names) => {
    if (opened?.summary.path !== path) return;
    remoteNames = names;
    remoteNamesFor = path;
  }}
/>

{#if syncLogin}
  <SyncAuthDialog
    target={syncLogin.target}
    action={syncLogin.action}
    message={syncLogin.message}
    rejections={syncLogin.rejections}
    submitting={syncLogin.submitting}
    onSubmit={(credential) => void submitSyncLogin(credential)}
    onClose={() => {
      if (!syncLogin || syncLogin.submitting) return;
      const cancelled = syncLogin.onCancel;
      syncLogin = null;
      cancelled?.();
    }}
  />
{/if}

{#if dependencyOpen}
  <DetailDialog
    title="运行依赖"
    icon="package"
    prose
    value={dependencyNote(navigator.platform ?? "")}
    body="这些说明只描述安装和缺失时的行为，不表示已经在所有系统上完成验收。"
    onClose={() => (dependencyOpen = false)}
  />
{/if}
{#if confirmPath}
  <DetailDialog
    title="新建仓库"
    icon="folder-plus"
    value={confirmPath}
    body="可以直接编辑仓库目录。已有文件不会被覆盖或删除，取消则不会做任何修改。"
    confirmLabel="初始化仓库"
    confirmDisabled={confirmPath.trim().length === 0}
    editable
    onInput={(value) => (confirmPath = value)}
    onClose={() => (confirmPath = null)}
    onConfirm={confirmCreate}
  />
{/if}

{#if editLeave}
  <!-- 未保存草稿的关卡：放在所有任务弹窗之后渲染，确保从设置切回旧架构等场景可叠在顶层；三个选择都明确写出后果。 -->
  <Modal
    title="有未保存的编辑"
    titleId="edit-leave-title"
    icon="pencil"
    tone="warning"
    size="sm"
    description={`${editLeave.purpose}之前，先处理这些文件里还没保存的修改。`}
    locked={editLeave.busy}
    onClose={() => settleEditLeave(false)}
  >
    <div class="confirm-body" data-modal-impact="edit-leave">
      <ul class="confirm-targets" aria-label="未保存的文件">
        {#each editLeave.entries as entry (`${entry.repository}\u0000${entry.path}`)}
          {@const showRepo = !opened || !samePath(opened.summary.path, entry.repository)}
          <li title={showRepo ? `${displayPath(entry.repository)} · ${entry.path}` : entry.path}>
            <span class="confirm-target-icon"><Icon name="file" size={14} /></span>
            <span class="confirm-target-main">
              <span class="confirm-target-name">{entry.path}</span>
              {#if showRepo}
                <span class="confirm-target-detail">{baseName(entry.repository)} · {displayPath(entry.repository)}</span>
              {/if}
            </span>
          </li>
        {/each}
      </ul>
      <ul class="confirm-notes">
        <li class="info"><Icon name="info" size={14} /><span>保存只写入工作区文件，不暂存、不提交；文件在编辑期间被外部修改时不会覆盖。</span></li>
        <li class="warn"><Icon name="alert" size={14} /><span>放弃会丢掉这些内存草稿，工作区文件保持原样。</span></li>
      </ul>
      {#if editLeave.error}
        <div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{editLeave.error}</span></div>
      {/if}
    </div>
    {#snippet footer()}
      <span class="spacer"></span>
      <button type="button" class="btn btn-secondary" title={editLeave?.busy ? "正在保存，完成后才能取消" : "保留草稿，不继续这次操作"} disabled={editLeave?.busy} onclick={() => settleEditLeave(false)}>取消</button>
      <button type="button" class="btn btn-secondary btn-danger-soft" title={editLeave?.busy ? "正在保存" : "丢掉这些内存草稿后继续，工作区文件保持原样"} disabled={editLeave?.busy} onclick={discardEditLeave}>放弃修改</button>
      <button type="button" class="btn btn-primary" title={editLeave?.busy ? "正在保存" : "逐个保存到工作区后继续；任何一个失败都会停下说明"} aria-busy={editLeave?.busy} disabled={editLeave?.busy} onclick={() => void saveEditLeave()}>
        {#if editLeave?.busy}<span class="spinner"></span>{/if}保存
      </button>
    {/snippet}
  </Modal>
{/if}

{#if tabCloseTerminalConfirm}
  {@const prompt = tabCloseTerminalConfirm}
  <ConfirmDialog
    title={prompt.title}
    titleId="tab-close-terminal-title"
    icon="terminal"
    tone="warning"
    message={prompt.message}
    targets={prompt.targets.map((target) => ({
      icon: "terminal" as const,
      name: target.name,
      detail: target.detail,
      tag: "运行中",
      tagTone: "info" as const,
    }))}
    targetsLabel="包含活跃终端的仓库标签"
    notes={[
      { tone: "info", text: "取消将保持标签打开，终端会话不受影响。" },
      { tone: "ok", text: "「保留终端并关闭」不会强行杀掉后台终端，后续重新打开该仓库可继续附着。" },
      { tone: "warn", text: "「关闭标签并结束终端」会立即结束对应仓库的终端会话并释放内存。" },
    ]}
    secondaryLabel="保留终端并关闭"
    onSecondary={() => settleTabCloseTerminal("keep")}
    confirmLabel="关闭标签并结束终端"
    confirmIcon="x"
    focus="cancel"
    impact="tab-close-terminal"
    onConfirm={() => settleTabCloseTerminal("terminate")}
    onCancel={() => settleTabCloseTerminal("cancel")}
  />
{/if}

{#if sidebarStashDeleteConfirm}
  {@const target = sidebarStashDeleteConfirm}
  <ConfirmDialog
    title="删除储藏记录"
    titleId="sidebar-stash-delete-title"
    icon="trash"
    tone="danger"
    message="确认永久删除这条储藏记录？删除后其中的暂存与工作区快照将无法从储藏列表恢复。"
    targets={[{
      icon: "archive" as const,
      name: target.message || shortOid(target.oid),
      detail: shortOid(target.oid),
    }]}
    targetsLabel="将删除的储藏"
    notes={[
      { tone: "warn", text: "此操作仅移除该储藏条目，不会修改当前工作区文件。" },
    ]}
    confirmLabel="删除储藏"
    confirmIcon="trash"
    busy={sidebarStashDeleteBusy}
    focus="cancel"
    impact="sidebar-stash-delete"
    onConfirm={() => void confirmDeleteSidebarStash()}
    onCancel={() => {
      if (!sidebarStashDeleteBusy) sidebarStashDeleteConfirm = null;
    }}
  />
{/if}

<Toasts />
