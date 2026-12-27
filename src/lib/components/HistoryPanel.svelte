<script lang="ts" module>
  import { checkoutKey } from "../workspaces";

  /** R5：宽画布提交历史分栏模式（上下分栏 / 左右分栏）。 */
  export type { HistorySplitMode } from "../history-layout.svelte";

  /** 会话内最多保留的仓库历史阅读缓存数量（LRU）。 */
  export const HISTORY_READING_CACHE_LIMIT = 6;

  interface HistoryCacheHandle {
    evict: (key: string) => boolean;
    clear: () => void;
  }
  const historyCacheHandles = new Set<HistoryCacheHandle>();

  /** 释放指定仓库在提交历史面板中的阅读缓存（关闭标签或忘记仓库时调用）。 */
  export function evictHistoryReading(repoPath: string): boolean {
    const key = checkoutKey(repoPath);
    let evicted = false;
    for (const handle of historyCacheHandles) {
      if (handle.evict(key)) evicted = true;
    }
    return evicted;
  }

  /** 清空所有存活提交历史面板的阅读缓存。 */
  export function clearHistoryReadings(): void {
    for (const handle of historyCacheHandles) {
      handle.clear();
    }
  }

  /** R4/R5：来自统一侧栏的外部引用聚焦筛选（本地分支、远程分支或标签）。 */
  export interface HistoryExternalRefFilter {
    kind: "branch" | "remote" | "tag";
    name: string;
    /** 可选目标提交哈希：加载完成后自动高亮并滚入可视区。 */
    oid?: string | null;
    /** 每次点击递增，确保重复点击同一引用也能重新定位。 */
    serial?: number;
  }
</script>

<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from "svelte";
  import { createHistorySplit } from "../history-layout.svelte";
  import { floatingPanel } from "../actions/floatingPanel";
  import { hasInteractionLayer } from "../interaction-layers";
  import { isImeComposing, isTextEntry } from "../shortcuts";
  import { LatestReadQueue } from "../latest-read";
  import * as apiModule from "../api";
  import type { HistoryFilters } from "../api";
  import { bucketBranches, groupIsOpen } from "../branches";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "../diff-prefs.svelte";
  import { buildNestedPathTree, findFirstChildIndex, findParentItemIndex } from "../file-tree-list";
  import { listViewPrefs, setHistoryListMode, type FileListViewMode } from "../list-view-prefs.svelte";
  import { effectiveShortcutLabel, formatShortcutTokens } from "../shortcut-bindings.svelte";
  import { normalizeError } from "../errors";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import {
    commitFileLabel,
    commitPrefix,
    commitLineStat,
    commitLineTotalLabel,
    commitLineTotals,
    commitSelectionRange,
    formatAuthoredAt,
    hashMatchLength,
    HISTORY_SEARCH_DEBOUNCE_MS,
    historyAuthorSuggestions,
    historyConditions,
    historyDayBound,
    historyFilterChips,
    historyStatus,
    matchParts,
    parentCaption,
    commitBodyRest,
    preferredCommitFile,
    refPills,
    shortOid,
    shouldAppendHistory,
    toggleCommitSelection,
  } from "../history";
  import type { CommitLineTotals } from "../history";
  import { filterRows } from "../labels";
  import { clampWidth, MIN_PANEL_WIDTH, nextIndex, scrollIndexIntoView, visibleRange } from "../layout";
  import {
    copyCommitFlatItems,
    copyCommitSubmenu,
    copyPathEntries,
    externalToolMenuEntries,
    joinMenuGroups,
    openTargetsMenuEntries,
    repoAbsolutePath,
  } from "../menu-helpers";
  import { EXTERNAL_TOOL_REMOTE_REASON, type ExternalToolContext } from "../external-tools";
  import { MAX_HISTORY_SCOPE_BRANCHES } from "../types";
  import type {
    AutolinkRule,
    BisectState,
    CommitBranches as CommitBranchesResult,
    CommitDetail,
    CommitFileChange,
    CommitSignature,
    CommitSignatureStatus,
    CompareRef,
    ContainingBranch,
    DiffAlgorithm,
    DiffHunk,
    DiffResponse,
    FileSelection,
    HistoryCommit,
    HistoryMenuMode,
    BranchRecord,
    OpenedRepository,
    PreviewSources,
    RestoreCommitFileMode,
    StashRecord,
    StatusSnapshot,
  } from "../types";
  import { FULL_FILE_CONTEXT, type HunkNavReport } from "../diff";
  import { createQuietActivity } from "../quiet-activity";
  import {
    buildHistoryGraph,
    clipSegments,
    collapseMergeCommits,
    drawableLanes,
    graphRowLabel,
    visibleNodeLane,
    wideGraphMaxLanes,
    GRAPH_LANE_WIDTH,
    GRAPH_MAX_LANES,
    GRAPH_WIDE_MAX_LANES,
    type CollapsedMergeSummary,
    type GraphSegment,
  } from "../history-graph";
  import { BUSY_REASON, fileNavState, hueOf, initialOf, nextRelativeTimeChange, relativeTime, splitPath, statusMark, type FileNavState } from "../ui";
  import AutolinkText from "./AutolinkText.svelte";
  import BranchPicker, { type BranchPickerExtra } from "./BranchPicker.svelte";
  import CommitDiffList from "./CommitDiffList.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import LineCounts from "./LineCounts.svelte";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest, isContextKey, pointFor } from "./ContextMenu.svelte";
  import DiffView from "./DiffView.svelte";
  import FileNav from "./FileNav.svelte";
  import Icon from "./Icon.svelte";
  import Kbd from "./Kbd.svelte";
  import Modal from "./Modal.svelte";
  import PaneResizer from "./PaneResizer.svelte";
  import Popover from "./Popover.svelte";
  import RefPills, { refsComplete, type RefFold } from "./RefPills.svelte";
  import RecoveryActions from "./RecoveryActions.svelte";

  interface Props {
    /** 设置里的分支分组：范围下拉框按第一个 / 收成 <optgroup>，关闭时平铺。缺省开启。 */
    branchGroups?: boolean;
    /** 提交历史单提交右键菜单模式：nested（默认折叠子菜单）或 flat（按功能区平铺展开）。 */
    menuMode?: HistoryMenuMode;
    opened: OpenedRepository;
    active?: boolean;
    filePath: string | null;
    searchQuery?: string;
    /**
     * 外壳请求精确定位某个提交（例如同步菜单里的待推送提交）：清掉搜索与筛选，
     * 按完整 oid 选中那一行，不经消息搜索（否则说明里引用该 oid 的提交可能被选中）。
     * serial 每次请求递增，同一提交可再次定位。
     */
    revealRequest?: { oid: string; serial: number } | null;
    disabled: boolean;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    onFailure: (error: unknown) => void;
    onFilePath: (path: string) => void;
    onRevealFile?: (path: string) => void;
    onClearFile: () => void;
    onBeforeJump?: () => void;
    onChangeLocation?: () => void;
    /** 从某个提交新建分支后回写最新状态（切换时工作区与分支都会变）。 */
    onSnapshot?: (snapshot: StatusSnapshot) => void;
    onNotice?: (message: string) => void;
    /** 打开现有冲突面板（还原冲突后由外壳切到合并任务，继续/中止在那里完成）。 */
    onMerge?: () => void;
    /** 变更文件的上一个/下一个状态：外壳据此响应 file.prev、file.next。 */
    onFileNav?: (nav: FileNavState | null) => void;
    /** 单文件差异的上一处/下一处改动。全部文件视图不报，那里没有一条可滚的差异。 */
    onHunkNav?: (nav: HunkNavReport | null) => void;
    /**
     * 后台重新读取（已有内容保留可读）是否在途：历史列表或提交详情在原内容上重读。
     * 差异自己的标题栏已有轻量的进行中标记，不重复上报。
     * 面板里不再插横条（插横条会把列表和详情上下挤动），由外壳在状态栏右下角安静地显示。
     */
    onActivity?: (active: boolean) => void;
    /** 左栏头部（视图切换与合并提示）和右沿拖动条：由外壳提供，与改动视图是同一份。 */
    paneHead?: Snippet;
    paneResizer?: Snippet;
    /** 提交差异是否展开为完整文件；与改动视图共用同一个偏好，不传时不提供切换。 */
    fullFile?: boolean;
    onFullFile?: (next: boolean) => void;
    /** 从提交差异进入只读文档阅读；不传时不显示入口。 */
    onReadDocument?: (sources: PreviewSources, side: "old" | "new", trigger: HTMLElement | null) => void;
    /** 逐行追溯：revision 为提交号（新侧是这个提交，删除行是父提交），line 是右键命中的行。 */
    onBlame?: (path: string, revision: string | null, line: number | null, label: string) => void;
    /** 历史工具栏菜单「操作记录…」：由外壳打开 HEAD 操作记录；不传时不显示入口。 */
    onOpenReflog?: () => void;
    /** 提交右键「从这里交互式变基…」：由外壳打开编辑窗口（起点为所选提交的父提交）；不传时不显示入口。 */
    onInteractiveRebase?: (commit: HistoryCommit) => void;
    /** R1 提交右键「重置当前分支到此提交…」：打开 ResetModal。 */
    onResetCommit?: (commit: HistoryCommit) => void;
    /** R6 提交右键「在此提交新建标签…」：打开 TagManager 新建表单并锁定该提交。 */
    onCreateTag?: (commit: HistoryCommit) => void;
    /** R1 标签胶囊「在标签视图中查看」：由外壳切到标签视图并选中该标签；不传时不显示入口。 */
    onRevealTag?: (name: string) => void;
    /**
     * R1 标签胶囊「基于此标签新建工作区…」：交给外壳的分支创建流程（起点显示「标签 vX」）。
     * 不传时不显示新建工作区入口；新建分支用面板内的表单。
     */
    onCreateBranchFrom?: (request: { oid: string; label: string; tag: string; worktree: boolean }) => void;
    /**
     * R14 历史详情文件行「用外部对比工具查看」：oldRev 为父提交，newRev 为本提交（都是完整 oid）。
     * 由外壳转给外部对比工具；不传时不显示入口。toolId 为 null 时按「仓库默认 → 全局默认」解析。
     */
    onOpenExternalDiff?: (request: {
      path: string;
      oldPath: string | null;
      oldRev: string;
      newRev: string;
      toolId?: string | null;
    }) => void;
    /** R11 外部工具上下文：菜单显示工具名与「用…对比」子菜单，未配置时置灰并可直达设置。 */
    externalTools?: ExternalToolContext | null;
    /** R4 提交右键「创建 fixup! / squash! 提交」：填入提交草稿首行并切回改动视图。 */
    onFixupCommit?: (commit: HistoryCommit, kind: "fixup!" | "squash!") => void;
    /** R7 提交右键「导出为 .patch 补丁…」。 */
    onExportPatch?: (oids: string[]) => void;
    /** R5 选中两个提交在独立对比弹窗中打开（A..B）。 */
    onCompareCommits?: (base: CompareRef, head: CompareRef) => void;
    /** R11 选中两个提交在本地独立审阅工作台打开。 */
    onOpenLocalReview?: (base: CompareRef, head: CompareRef) => void;
    /** R5 在提交差异中查看选中行历史（git log -L）。 */
    onLineHistory?: (path: string, startLine: number, endLine: number, rev: string | null) => void;
    /** R2 历史单文件恢复到工作区（at = 此版本，before = 此提交之前/父提交）。 */
    onRestoreCommitFile?: (request: {
      commit: HistoryCommit;
      parentOid: string | null;
      file: CommitFileChange;
      mode: RestoreCommitFileMode;
    }) => void;
    /** R2 历史单文件与当前工作区只读对比。 */
    onCompareCommitWorktree?: (request: {
      commit: HistoryCommit;
      file: CommitFileChange;
    }) => void;
    /** R3 可视化 Git Bisect 当前状态（由外壳维护，历史视图据此渲染徽标与菜单门禁）。 */
    bisectState?: BisectState | null;
    /** R3 历史视图顶部的 Bisect 进度横幅插槽（可选，由外壳传入）。 */
    bisectBanner?: Snippet;
    /** R3 从提交右键或工具栏启动二分排查（右键提交时传入该提交）。 */
    onStartBisect?: (commit?: HistoryCommit | null) => void;
    /** R5 历史工具栏「撤销上一步操作…」。 */
    onQuickUndo?: () => void;
    /** R5 单提交右键「修改此提交说明…」与「丢弃此提交…」。 */
    onQuickCommitRewrite?: (commit: HistoryCommit, mode: "reword" | "drop") => void;
    /** R3/R5 仓库当前进行中的操作类型（如 merge/rebase/cherry-pick/revert/bisect），用于菜单级拦截。 */
    activeOperation?: string | null;
    /** R6 点击提交行上的储藏徽标打开储藏弹窗并定位到指定储藏 OID。 */
    onOpenStash?: (oid: string) => void;
    /** R6 储藏记录列表（可选由外壳传入；不传时轻量读取 api.stashState，失败静默降级）。 */
    stashRecords?: StashRecord[] | null;
    /** R5：提交说明自动链接规则（按仓库配置，只读外链渲染）。 */
    autolinkRules?: readonly AutolinkRule[];
    /** R2：受控 Diff 算法（来自设置 → 仓库，默认 myers）。 */
    diffAlgorithm?: DiffAlgorithm;
    /** R6：外壳命令/快捷键触发「定位到 HEAD」时递增该序号。 */
    jumpHeadRequest?: number;
    /** R5：实验性宽画布表格式图谱模式；缺省 false 保持旧架构零回归。 */
    wideCanvas?: boolean;
    /** 外壳收起了提交列表：详情需要自己给出完整引用。 */
    listHidden?: boolean;
    /** R4/R5：来自统一侧栏的外部引用聚焦筛选（本地分支/远程分支/标签）。 */
    externalRefFilter?: HistoryExternalRefFilter | null;
    /** R4/R5：用户清除外部引用聚焦筛选时通知宿主同步清除侧栏聚焦态。 */
    onClearExternalRefFilter?: () => void;
  }

  const { api } = apiModule;
  const REMOTE_UPGRADE_HINT = "远端组件版本过旧，请升级后使用";
  const MULTI_SCOPE = "__multi__";

  function hasRemoteCap(repo: string, cap: string): boolean {
    try {
      return typeof apiModule.remoteHasCapability === "function"
        ? apiModule.remoteHasCapability(repo, cap)
        : true;
    } catch {
      return true;
    }
  }

  function hasRemoteFeature(repo: string, feature: string): boolean {
    try {
      return typeof apiModule.remoteHasFeature === "function"
        ? apiModule.remoteHasFeature(repo, feature)
        : true;
    } catch {
      return true;
    }
  }

  const pageReads = new LatestReadQueue();
  const detailReads = new LatestReadQueue();
  const diffReads = new LatestReadQueue();
  const multiFileReads = new LatestReadQueue();
  const multiDiffReads = new LatestReadQueue();
  onDestroy(() => {
    pageReads.close(); detailReads.close(); diffReads.close();
    multiFileReads.close(); multiDiffReads.close();
  });

  /** 经典模式提交行两行排布 52px，宽画布表格式单行 30px；提交里的文件行同为单行 30px。 */
  const CLASSIC_ROW_HEIGHT = 52;
  const WIDE_ROW_HEIGHT = 30;
  const FILE_ROW_HEIGHT = 30;
  const UNION_ROW_HEIGHT = 30;
  const FILES_WIDTH_KEY = "twiglane.commitFilesWidth";
  /** 提交里的文件少于这个数时一眼就能看完，不显示筛选框。 */
  const FILE_FILTER_THRESHOLD = 8;
  /** 范围下拉框里不是分支名的固定项。 */
  const SCOPE_EXTRAS = new Set(["current", "all", "unpushed", MULTI_SCOPE]);
  const DEFAULT_FILES_WIDTH = 248;
  const MIN_DIFF_WIDTH = 360;
  /** 拓扑的收起状态：本机偏好，读写失败只用默认值，不阻塞历史。 */
  const GRAPH_KEY = "twiglane.historyGraph";
  /** 紧凑宽度内最多画几条 lane，再多只留溢出标记，不挤压提交说明。 */
  const GRAPH_LANES = GRAPH_MAX_LANES;
  /** 线条颜色只按 lane 序号取主题令牌，深浅两套主题都不用字面色。 */
  const LANE_TOKENS = ["--accent", "--info", "--purple", "--success", "--warning", "--danger"];

  function readGraphOn(): boolean {
    try {
      return globalThis.localStorage?.getItem(GRAPH_KEY) !== "0";
    } catch {
      return true;
    }
  }

  function readFilesWidth(): number {
    try {
      const stored = Number(globalThis.localStorage?.getItem(FILES_WIDTH_KEY));
      return stored > 0 ? clampWidth(stored) : DEFAULT_FILES_WIDTH;
    } catch {
      return DEFAULT_FILES_WIDTH;
    }
  }

  function saveFilesWidth() {
    try {
      globalThis.localStorage?.setItem(FILES_WIDTH_KEY, String(filesWidth));
    } catch {
      // 本机偏好写不进去时只影响下次打开的初始宽度。
    }
  }

  /** 渲染宽度：容器窄时收紧，不改写已保存的宽度。 */
  function fitFilesWidth(width: number, total: number): number {
    if (total <= 0) return width;
    return Math.max(MIN_PANEL_WIDTH, Math.min(width, total - MIN_DIFF_WIDTH));
  }

  let {
    opened,
    active = true,
    filePath,
    searchQuery = "",
    revealRequest = null,
    disabled,
    nextId,
    onGeneration,
    onFailure,
    onFilePath,
    onRevealFile,
    onClearFile,
    onBeforeJump,
    onChangeLocation,
    onSnapshot,
    onNotice,
    onMerge,
    onFileNav,
    onHunkNav,
    onActivity,
    onOpenReflog,
    onInteractiveRebase,
    onResetCommit,
    onCreateTag,
    onRevealTag,
    onCreateBranchFrom,
    onOpenExternalDiff,
    externalTools = null,
    onFixupCommit,
    onExportPatch,
    onCompareCommits,
    onOpenLocalReview,
    onLineHistory,
    onRestoreCommitFile,
    onCompareCommitWorktree,
    bisectState = null,
    bisectBanner,
    onStartBisect,
    onQuickUndo,
    onQuickCommitRewrite,
    activeOperation = null,
    onOpenStash,
    stashRecords,
    autolinkRules = [],
    diffAlgorithm = "myers",
    jumpHeadRequest = 0,
    wideCanvas = false,
    listHidden = false,
    externalRefFilter = null,
    onClearExternalRefFilter,
    paneHead,
    paneResizer,
    branchGroups = true,
    menuMode = "nested",
    fullFile = false,
    onFullFile,
    onReadDocument,
    onBlame,
  }: Props = $props();

  let historyNow = $state(Date.now());
  let clockVisible = $state(false);
  $effect(() => {
    if (!active) return;
    function syncVisibility() {
      const visible = !document.hidden;
      clockVisible = visible;
      if (visible) historyNow = Date.now();
    }
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  });
  /** R2/R7：远端 diff_options 能力与生效上下文/算法推导。 */
  let diffOptionsSupported = $derived(hasRemoteFeature(opened.summary.path, "diff_options"));
  let diffContextDisabledReason = $derived(
    isRemoteRepositoryKey(opened.summary.path) && !diffOptionsSupported ? REMOTE_UPGRADE_HINT : null,
  );
  let effectiveContext = $derived<number | undefined>(
    fullFile
      ? FULL_FILE_CONTEXT
      : diffOptionsSupported && diffPrefs.contextLines !== DEFAULT_CONTEXT_LINES
        ? diffPrefs.contextLines
        : undefined,
  );
  let effectiveAlgorithm = $derived<DiffAlgorithm | undefined>(
    diffOptionsSupported && diffAlgorithm !== "myers" ? diffAlgorithm : undefined,
  );
  /**
   * 搜索框里的读取标记：文件监听触发的重读通常很快，直接跟着 loading 画会一闪一闪，
   * 只有读取明显变慢时才出现，出现后至少停留一会儿。
   */
  let searchBusy = $state(false);
  const searchActivity = createQuietActivity((visible) => (searchBusy = visible), { showDelay: 500, minVisible: 600 });
  onDestroy(() => searchActivity.reset());
  $effect(() => {
    searchActivity.set(loading);
  });
  /** 按文本查看的提交文件（提交:路径）；换提交或文件后自动回到默认读取。 */
  let commitAsText = $state<string | null>(null);
  /** 读一个提交文件的差异：只在需要时追加上下文、按文本与算法参数，默认调用保持 8 参原样。 */
  function readCommitDiff(
    repo: string, oid: string, parent: string | null, relative: string, generation: number,
    offset: number, limit: number, context: number | undefined, text: boolean, algorithm: DiffAlgorithm | undefined,
  ) {
    const requestId = nextId();
    if (algorithm !== undefined) {
      return api.commitFileDiff(repo, oid, parent, relative, generation, requestId, offset, limit, context, text ? true : undefined, algorithm);
    }
    if (text) {
      return api.commitFileDiff(repo, oid, parent, relative, generation, requestId, offset, limit, context, true);
    }
    if (context !== undefined) {
      return api.commitFileDiff(repo, oid, parent, relative, generation, requestId, offset, limit, context);
    }
    return api.commitFileDiff(repo, oid, parent, relative, generation, requestId, offset, limit);
  }

  /** 读两点间净差异：只在偏离默认值时追加上下文与算法参数，默认调用保持 8 参原样。 */
  function readCompareDiff(
    repo: string, base: string, head: string, relative: string, generation: number,
    offset: number, limit: number, context: number | undefined, algorithm: DiffAlgorithm | undefined,
  ) {
    const requestId = nextId();
    if (algorithm !== undefined) {
      return api.compareFileDiff(repo, base, head, relative, generation, requestId, offset, limit, context, undefined, algorithm);
    }
    if (context !== undefined) {
      return api.compareFileDiff(repo, base, head, relative, generation, requestId, offset, limit, context);
    }
    return api.compareFileDiff(repo, base, head, relative, generation, requestId, offset, limit);
  }

  let menu = $state<ContextMenuRequest | null>(null);
  let recovery: RecoveryActions;
  /** 「从此提交新建分支」的输入层。 */
  let branchFrom = $state<{ oid: string; summary: string; name: string; checkout: boolean; busy: boolean; error: string | null; label?: string } | null>(null);

  /** 右键菜单里的复制：菜单随点击收起，界面上没有别的变化，所以成功也要说一声复制了什么。 */
  async function copyText(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      onNotice?.(`已复制${what}`);
    } catch {
      onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制。" });
    }
  }

  /** 单提交右键「复制完整提交说明」：已加载详情直接复用，否则按需读取（含 stale 重试）；失败绝不写入残缺摘要。 */
  async function copyFullCommitMessage(commit: HistoryCommit) {
    if (detail?.commit.oid === commit.oid) {
      await copyText(detail.body || commit.summary, "完整提交说明");
      return;
    }
    const repo = opened.summary.path;
    let gen = opened.generation;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fetched = await api.commitDetail(repo, commit.oid, null, gen, nextId());
        await copyText(fetched.body || commit.summary, "完整提交说明");
        return;
      } catch (error) {
        const failure = normalizeError(error);
        if (
          attempt === 0 &&
          failure.code === "stale" &&
          failure.generation !== undefined &&
          failure.generation !== gen
        ) {
          onGeneration(failure.generation);
          gen = failure.generation;
          continue;
        }
        onFailure(failure);
        return;
      }
    }
  }

  function writeReason(): string | undefined {
    return disabled ? "正在读取或写入，稍后再试" : undefined;
  }

  /** 还原只适用于本地分支上的提交；游离/未出生分支在打开预览前就说清原因。 */
  function revertReason(): string | undefined {
    if (opened.snapshot.branch.detached) return "请先切换到本地分支";
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) return "当前分支还没有可还原的提交";
    return writeReason();
  }

  /** 修订只适用于当前本地分支 HEAD 的普通提交；非 HEAD 和合并提交不提供可执行入口。 */
  function amendReason(commit: HistoryCommit): string | undefined {
    const write = writeReason();
    if (write) return write;
    if (opened.snapshot.branch.detached) return "请先切换到本地分支";
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) return "当前分支还没有可修订的提交";
    if (commit.oid !== opened.snapshot.branch.headOid) return "只能修订当前分支的最近一次提交";
    if (commit.parents.length > 1) return "合并提交不能用这个入口修订";
    return undefined;
  }

  /** 交互式变基从所选提交（含）开始改写当前分支；根提交和游离/未出生分支没有可用入口。 */
  function interactiveRebaseReason(commit: HistoryCommit): string | undefined {
    const write = writeReason();
    if (write) return write;
    if (opened.snapshot.branch.detached) return "请先切换到本地分支";
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) return "当前分支还没有提交";
    if (commit.parents.length === 0) return "根提交没有父提交，不能作为交互式变基的起点";
    if (commit.parents.length > 1) return "合并提交不能作为交互式变基的起点";
    return undefined;
  }

  /** 重置只适用于本地分支；游离/空仓给出清晰原因。 */
  function resetReason(): string | undefined {
    const write = writeReason();
    if (write) return write;
    if (opened.snapshot.branch.detached) return "当前处于游离 HEAD，请先切换到本地分支";
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) return "空仓库没有可重置的分支";
    return undefined;
  }

  /** R3：菜单级快速拦截启动二分排查的前置条件。 */
  function bisectStartReason(): string | undefined {
    const write = writeReason();
    if (write) return write;
    if (!hasRemoteCap(repoPath, "bisectStart")) {
      return "当前远端组件版本较旧，不支持可视化二分排查，请升级远端组件";
    }
    if (bisectState?.active) return "二分排查已在进行中，请先完成或重置当前排查";
    if (activeOperation && activeOperation !== "none") {
      return "当前存在进行中的操作，请先完成或中止后再开始二分排查";
    }
    if (opened.snapshot.files.some((item) => !item.untracked)) {
      return "工作区存在未提交改动，请先提交或临时保存后再开始二分排查";
    }
    return undefined;
  }

  /** R5：基于已加载的提交图推导已推送提交集合与当前分支线性未推送链，用于右键菜单级快速拦截。 */
  let quickRewriteGraph = $derived.by(() => {
    const byOid = new Map<string, HistoryCommit>();
    for (const item of commits) byOid.set(item.oid, item);

    const upstream = opened.snapshot.branch.upstream;
    const pushed = new Set<string>();
    if (upstream) {
      const stack: string[] = [];
      for (const item of commits) {
        if (item.labels?.some((label) => label.kind === "remote" && label.name === upstream)) {
          stack.push(item.oid);
        }
      }
      while (stack.length > 0) {
        const oid = stack.pop()!;
        if (pushed.has(oid)) continue;
        pushed.add(oid);
        const node = byOid.get(oid);
        if (!node) continue;
        for (const parent of node.parents) {
          if (byOid.has(parent) && !pushed.has(parent)) stack.push(parent);
        }
      }
    }

    const headOid = opened.snapshot.branch.headOid;
    const unfiltered = !filePath && !hasNarrowing;
    const linearUnpushed = new Set<string>();
    const behindMerge = new Set<string>();
    let linearReachedBoundary = false;

    if (unfiltered && headOid && byOid.has(headOid)) {
      let cursor: string | null = headOid;
      let mergeBoundary: string | null = null;
      const visited = new Set<string>();
      while (cursor) {
        if (visited.has(cursor)) {
          linearReachedBoundary = true;
          break;
        }
        visited.add(cursor);
        if (pushed.has(cursor)) {
          linearReachedBoundary = true;
          break;
        }
        const node = byOid.get(cursor);
        if (!node) break;
        if (node.parents.length > 1) {
          mergeBoundary = node.oid;
          linearReachedBoundary = true;
          break;
        }
        linearUnpushed.add(node.oid);
        if (node.parents.length === 0) {
          linearReachedBoundary = true;
          break;
        }
        const nextParent = node.parents[0];
        if (!byOid.has(nextParent)) {
          if (page?.hasMore === false) linearReachedBoundary = true;
          break;
        }
        cursor = nextParent;
      }

      if (mergeBoundary) {
        const stack = [...(byOid.get(mergeBoundary)?.parents ?? [])];
        while (stack.length > 0) {
          const oid = stack.pop()!;
          if (behindMerge.has(oid)) continue;
          behindMerge.add(oid);
          const node = byOid.get(oid);
          if (!node) continue;
          for (const parent of node.parents) {
            if (byOid.has(parent) && !behindMerge.has(parent)) stack.push(parent);
          }
        }
      }
    }

    return { pushed, linearUnpushed, behindMerge, linearReachedBoundary };
  });

  /** R5：菜单级快速拦截单提交快捷 Reword / Drop。 */
  function quickRewriteReason(commit: HistoryCommit, mode: "reword" | "drop"): string | undefined {
    const write = writeReason();
    if (write) return write;
    if (bisectState?.active || (activeOperation && activeOperation !== "none")) {
      return "当前存在进行中的操作，请先完成或中止";
    }
    if (opened.snapshot.branch.detached) return "当前处于游离 HEAD，请先切换到本地分支";
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) return "当前分支还没有提交";
    if (commit.parents.length > 1) return "合并提交不能使用快捷改写，请改用完整交互式变基";
    if (mode === "drop" && commit.parents.length === 0) return "根提交没有父提交，不能丢弃";
    if (mode === "reword" && commit.parents.length === 0 && commit.oid !== opened.snapshot.branch.headOid) {
      return "非 HEAD 的根提交不能使用快捷修改说明";
    }
    if (opened.snapshot.files.some((item) => !item.untracked)) {
      return "工作区存在未提交的已跟踪改动，请先提交或临时保存";
    }
    const graphInfo = quickRewriteGraph;
    if (graphInfo.pushed.has(commit.oid)) {
      return "该提交已推送至上游，快捷改写仅支持未推送提交（请改用「从这里交互式变基…」）";
    }
    if (graphInfo.behindMerge.has(commit.oid)) {
      return "该提交与 HEAD 之间存在合并提交，不能使用快捷改写（请改用完整交互式变基）";
    }
    if (graphInfo.linearReachedBoundary && !graphInfo.linearUnpushed.has(commit.oid)) {
      return "该提交不在当前分支 HEAD 的可改写线性历史中，无法快捷改写";
    }
    if (opened.snapshot.branch.upstream && opened.snapshot.branch.ahead === 0) {
      return "当前分支没有未推送提交，快捷改写仅支持未推送提交（请改用「从这里交互式变基…」）";
    }
    const isRootHeadReword =
      mode === "reword" && commit.parents.length === 0 && commit.oid === opened.snapshot.branch.headOid;
    const neededCap = isRootHeadReword ? "amendCommit" : "interactiveRebaseStart";
    if (!hasRemoteCap(repoPath, neededCap)) {
      return "当前远端组件版本较旧，不支持该操作，请升级远端组件";
    }
    return undefined;
  }

  interface BisectRowBadge {
    kind: "culprit" | "current" | "bad" | "good" | "skip";
    label: string;
    title: string;
  }

  /** R3：计算某条提交在当前二分排查会话中应展示的徽标。 */
  function bisectBadgesFor(oid: string): BisectRowBadge[] {
    if (!bisectState?.active) return [];
    const badges: BisectRowBadge[] = [];
    if (bisectState.culpritOid === oid) {
      badges.push({
        kind: "culprit",
        label: "首个问题提交",
        title: "二分排查已定位此提交为首个引入问题的提交",
      });
    } else if (bisectState.currentOid === oid) {
      badges.push({
        kind: "current",
        label: "当前排查",
        title: "二分排查当前检出的待测提交",
      });
    }
    if (bisectState.badOid === oid) {
      badges.push({ kind: "bad", label: "有问题", title: "已标记为有问题" });
    }
    if (bisectState.goodOids.includes(oid)) {
      badges.push({ kind: "good", label: "正常", title: "已标记为正常" });
    }
    if (bisectState.skipOids.includes(oid)) {
      badges.push({ kind: "skip", label: "跳过", title: "已跳过测试" });
    }
    return badges;
  }

  function orderedSelection(ids: string[]): string[] {
    const chosen = new Set(ids);
    return commits.filter((commit) => chosen.has(commit.oid)).map((commit) => commit.oid);
  }

  function commitMenu(commit: HistoryCommit, point: { x: number; y: number }) {
    let ids = selectedOids;
    if (!ids.includes(commit.oid)) {
      ids = [commit.oid];
      anchorOid = commit.oid;
      selectedOids = ids;
    }
    const ordered = orderedSelection(ids);
    const twoSelected = ordered.length === 2 ? selectedCommits : [];
    let entries: ContextMenuEntry[];
    if (ordered.length > 1) {
      const compareGroup: ContextMenuEntry[] = twoSelected.length === 2 && (onCompareCommits || onOpenLocalReview)
        ? [
            {
              id: "direct-compare",
              label: "直接对比这两个提交",
              icon: "git-compare",
              run: () => {
                compareTwoMode = "direct";
                directCompareSwapped = false;
              },
            },
            ...(onCompareCommits
              ? [{
                  id: "open-compare-modal",
                  label: "在独立对比弹窗中打开…",
                  icon: "git-compare" as const,
                  run: () => {
                    const base = twoSelected[1];
                    const head = twoSelected[0];
                    onCompareCommits?.(
                      { kind: "commit", name: `${shortOid(base.oid)} ${base.summary}`.trim(), oid: base.oid },
                      { kind: "commit", name: `${shortOid(head.oid)} ${head.summary}`.trim(), oid: head.oid },
                    );
                  },
                } satisfies ContextMenuEntry]
              : []),
            ...(onOpenLocalReview
              ? [{
                  id: "open-local-review",
                  label: "在审阅工作台打开此范围…",
                  icon: "eye" as const,
                  run: () => {
                    const base = twoSelected[1];
                    const head = twoSelected[0];
                    onOpenLocalReview?.(
                      { kind: "commit", name: shortOid(base.oid), oid: base.oid },
                      { kind: "commit", name: shortOid(head.oid), oid: head.oid },
                    );
                  },
                } satisfies ContextMenuEntry]
              : []),
          ]
        : [];
      const applyGroup: ContextMenuEntry[] = [
        {
          id: "pick",
          label: "拣选这些提交",
          icon: "merge",
          disabledReason: writeReason(),
          run: () => void runCherryPick(ordered),
        },
        {
          id: "revert",
          label: "还原这些提交…",
          icon: "undo",
          disabledReason: revertReason(),
          run: () => void recovery.revertCommits(selectedCommits),
        },
      ];
      const exportGroup: ContextMenuEntry[] = [
        ...(onExportPatch
          ? [{
              id: "export-patch",
              label: "导出补丁文件…",
              icon: "download" as const,
              run: () => onExportPatch?.(ordered),
            } satisfies ContextMenuEntry]
          : []),
        { id: "hash", label: "复制提交哈希", icon: "copy", run: () => void copyText(ordered.join("\n"), `${ordered.length} 个提交哈希`) },
      ];
      const multiHeading: ContextMenuEntry = { heading: `已选 ${ordered.length} 个提交` };
      entries = compareGroup.length > 0
        ? joinMenuGroups([multiHeading, ...compareGroup], applyGroup, exportGroup)
        : joinMenuGroups([multiHeading, ...applyGroup], exportGroup);
    } else {
      const isHead = commit.oid === opened.snapshot.branch.headOid;
      const headGroup: ContextMenuEntry[] = isHead
        ? [
            {
              id: "amend",
              label: "修订最近提交…",
              icon: "pencil",
              disabledReason: amendReason(commit),
              run: () => void recovery.amendLatest(commit.oid),
            },
            {
              id: "undo",
              label: "撤销最近提交并保留改动",
              icon: "undo",
              disabledReason: writeReason() ?? (opened.snapshot.branch.detached ? "请先切换到本地分支" : undefined),
              run: () => void recovery.undoLatest(commit.oid),
            },
          ]
        : [];
      const coreGroup: ContextMenuEntry[] = [
        {
          id: "checkout",
          label: "检出此提交",
          icon: "commit",
          disabledReason: writeReason(),
          run: () => {
            checkoutError = null;
            checkoutTarget = commit;
          },
        },
        {
          id: "pick",
          label: "拣选到当前分支",
          icon: "merge",
          disabledReason: writeReason(),
          run: () => void runCherryPick([commit.oid]),
        },
        ...(onResetCommit
          ? [{
              id: "reset",
              label: "重置当前分支到此提交…",
              icon: "undo" as const,
              disabledReason: resetReason(),
              run: () => onResetCommit?.(commit),
            } satisfies ContextMenuEntry]
          : []),
        {
          id: "revert",
          label: "还原此提交…",
          icon: "undo",
          disabledReason: revertReason(),
          run: () => void recovery.revertCommits([commit]),
        },
      ];
      const createGroup: ContextMenuEntry[] = [
        {
          id: "branch",
          label: "从此提交新建分支…",
          icon: "branch",
          disabledReason: writeReason(),
          run: () => (branchFrom = { oid: commit.oid, summary: commit.summary, name: "", checkout: true, busy: false, error: null }),
        },
        ...(onCreateTag
          ? [{
              id: "create-tag",
              label: "在此提交新建标签…",
              icon: "tag" as const,
              disabledReason: writeReason(),
              run: () => onCreateTag?.(commit),
            } satisfies ContextMenuEntry]
          : []),
      ];
      const rewritePrimary: ContextMenuEntry[] = [
        ...(onQuickCommitRewrite && !isHead
          ? [{
              id: "quick-reword",
              label: "修改此提交说明…",
              icon: "pencil" as const,
              disabledReason: quickRewriteReason(commit, "reword"),
              run: () => onQuickCommitRewrite?.(commit, "reword"),
            } satisfies ContextMenuEntry]
          : []),
        ...(onQuickCommitRewrite
          ? [{
              id: "quick-drop",
              label: "丢弃此提交…",
              icon: "trash" as const,
              danger: true,
              disabledReason: quickRewriteReason(commit, "drop"),
              run: () => onQuickCommitRewrite?.(commit, "drop"),
            } satisfies ContextMenuEntry]
          : []),
        ...(onInteractiveRebase
          ? [{
              id: "interactive-rebase",
              label: "从这里交互式变基…",
              icon: "list" as const,
              disabledReason: interactiveRebaseReason(commit),
              run: () => onInteractiveRebase?.(commit),
            } satisfies ContextMenuEntry]
          : []),
      ];
      const rewriteFixup: ContextMenuEntry[] = onFixupCommit
        ? [
            {
              id: "fixup",
              label: "创建修复提交",
              icon: "pencil" as const,
              run: () => onFixupCommit?.(commit, "fixup!"),
            } satisfies ContextMenuEntry,
            {
              id: "squash",
              label: "创建合并修正提交",
              icon: "pencil" as const,
              run: () => onFixupCommit?.(commit, "squash!"),
            } satisfies ContextMenuEntry,
          ]
        : [];
      const rewriteSubmenu = joinMenuGroups(rewritePrimary, rewriteFixup);
      const copyOptions = {
        onCopyHash: () => void copyText(commit.oid, `提交哈希 ${shortOid(commit.oid)}`),
        onCopyShortHash: () => void copyText(shortOid(commit.oid), `短哈希 ${shortOid(commit.oid)}`),
        onCopyShortSummary: () => void copyText(`${shortOid(commit.oid)} ${commit.summary}`, "短哈希与摘要"),
        onCopySummary: () => void copyText(commit.summary, "提交说明"),
        onCopyFullMessage: () => void copyFullCommitMessage(commit),
      };
      const moreItems: ContextMenuEntry[] = [
        ...(onStartBisect
          ? [{
              id: "start-bisect",
              label: "从这里开始二分排查…",
              icon: "bisect" as const,
              disabledReason: bisectStartReason(),
              run: () => onStartBisect?.(commit),
            } satisfies ContextMenuEntry]
          : []),
        ...(onExportPatch
          ? [{
              id: "export-patch",
              label: "导出补丁文件…",
              icon: "download" as const,
              run: () => onExportPatch?.([commit.oid]),
            } satisfies ContextMenuEntry]
          : []),
      ];
      // R1 提交上的标签：行菜单（含菜单键 / Shift+F10）也能到达与标签胶囊相同的操作。
      const tagGroup: ContextMenuEntry[] = commit.labels
        .filter((label) => label.kind === "tag")
        .map((label) => ({ id: `tag-menu:${label.name}`, label: `标签 ${label.name}`, icon: "tag" as const, submenu: tagPillMenu(commit, label.name) }));
      if (menuMode === "flat") {
        entries = joinMenuGroups(
          headGroup,
          coreGroup,
          createGroup,
          tagGroup,
          rewritePrimary,
          rewriteFixup,
          copyCommitFlatItems(copyOptions),
          moreItems,
        );
      } else {
        const submenuGroup: ContextMenuEntry[] = [
          ...(rewriteSubmenu.length > 0
            ? [{
                id: "rewrite-submenu",
                label: "改写历史",
                icon: "pencil" as const,
                submenu: rewriteSubmenu,
              } satisfies ContextMenuEntry]
            : []),
          copyCommitSubmenu(copyOptions),
          ...(moreItems.length > 0
            ? [{
                id: "more-submenu",
                label: "更多",
                icon: "more" as const,
                submenu: moreItems,
              } satisfies ContextMenuEntry]
            : []),
        ];
        entries = joinMenuGroups(headGroup, coreGroup, createGroup, tagGroup, submenuGroup);
      }
    }
    menu = { x: point.x, y: point.y, entries, label: ordered.length > 1 ? `已选 ${ordered.length} 个提交的操作` : `提交 ${shortOid(commit.oid)} 的操作` };
  }

  function fileMenu(
    file: CommitFileChange,
    point: { x: number; y: number },
    context?: { commit: HistoryCommit; parentOid: string | null; root: boolean } | null,
  ) {
    const relative = file.path;
    const remoteRepo = isRemoteRepositoryKey(opened.summary.path);
    const rootPath = opened.summary.remotePath ?? opened.summary.path;
    const restoreGroup: ContextMenuEntry[] = [];
    const inspectGroup: ContextMenuEntry[] = [];
    if (context) {
      const worktreeFile = opened.snapshot.files.find((item) => item.path === relative);
      const hasConflict = opened.snapshot.files.some((item) => item.unmerged);
      const unsupportedEntry = Boolean(
        worktreeFile?.submodule ||
          (commitDiff?.path === relative && commitDiff.submodule) ||
          file.status === "typeChanged",
      );
      const canRestoreCap =
        hasRemoteCap(repoPath, "restoreCommitFilePreview") && hasRemoteCap(repoPath, "restoreCommitFile");
      const restoreReason = (mode: RestoreCommitFileMode): string | undefined => {
        const write = writeReason();
        if (write) return write;
        if (!canRestoreCap) return "当前远端组件版本较旧，不支持历史文件恢复，请升级远端组件";
        if (hasConflict) return "当前存在未解决的冲突，请先解决冲突后再恢复";
        if (unsupportedEntry) return "暂不支持恢复子模块或非普通文件条目";
        if (mode === "before" && (context.root || !context.parentOid)) {
          return "首个提交没有父提交，无法恢复到此提交之前";
        }
        return undefined;
      };
      if (onRestoreCommitFile) {
        restoreGroup.push(
          {
            id: "restore-at",
            label: "恢复此文件到此版本…",
            icon: "rotate-ccw",
            disabledReason: restoreReason("at"),
            run: () =>
              onRestoreCommitFile?.({
                commit: context.commit,
                parentOid: context.parentOid,
                file,
                mode: "at",
              }),
          },
          {
            id: "restore-before",
            label: "恢复到此提交之前…",
            icon: "undo",
            disabledReason: restoreReason("before"),
            run: () =>
              onRestoreCommitFile?.({
                commit: context.commit,
                parentOid: context.parentOid,
                file,
                mode: "before",
              }),
          },
        );
      }
      if (onCompareCommitWorktree) {
        const canCompareCap = hasRemoteCap(repoPath, "commitWorktreeFileDiff");
        inspectGroup.push({
          id: "compare-worktree",
          label: "与当前工作区对比",
          icon: "git-compare",
          disabledReason: !canCompareCap
            ? "当前远端组件版本较旧，不支持与工作区对比，请升级远端组件"
            : undefined,
          run: () => onCompareCommitWorktree?.({ commit: context.commit, file }),
        });
      }
      if (onOpenExternalDiff) {
        inspectGroup.push(
          ...externalToolMenuEntries(externalTools, {
            kind: "diffTool",
            id: "external-diff",
            icon: "git-compare",
            fallbackLabel: "用外部对比工具查看",
            disabledReason: remoteRepo
              ? EXTERNAL_TOOL_REMOTE_REASON
              : context.root || !context.parentOid
                ? "首个提交没有父提交，没有可对比的旧版本"
                : file.status === "added" || file.status === "deleted"
                  ? "新增或删除的文件只有一侧，没有可对比的另一版本"
                  : null,
            run: (toolId) => {
              if (!context.parentOid) return;
              onOpenExternalDiff?.({
                path: relative,
                oldPath: file.originalPath ?? null,
                oldRev: context.parentOid,
                newRev: context.commit.oid,
                toolId,
              });
            },
          }),
        );
      }
    }
    inspectGroup.push({ id: "history", label: "查看文件历史", icon: "history", run: () => onFilePath(relative) });
    const openAndCopyGroup: ContextMenuEntry[] = [
      ...openTargetsMenuEntries({
        context: externalTools,
        target: "file",
        remote: remoteRepo,
        onReveal: () => void revealFile(relative),
      }),
      ...copyPathEntries({
        onCopyRelative: () => void copyText(relative, `相对路径 ${relative}`),
        onCopyAbsolute: () => void copyText(repoAbsolutePath(rootPath, relative), "完整路径"),
        onCopyName: () => void copyText(relative.split("/").pop() ?? relative, "文件名"),
      }),
    ];
    menu = {
      x: point.x,
      y: point.y,
      entries: joinMenuGroups(restoreGroup, inspectGroup, openAndCopyGroup),
      label: `文件 ${relative} 的操作`,
    };
  }

  async function revealFile(relative: string) {
    if (onRevealFile) {
      onRevealFile(relative);
      return;
    }
    try {
      await api.revealPath(opened.summary.path, relative);
    } catch (error) {
      onFailure(normalizeError(error));
    }
  }

  async function runCherryPick(oids: string[]) {
    if (disabled || oids.length === 0) return;
    try {
      const result = await api.cherryPickCommits(opened.summary.path, oids, opened.generation, nextId());
      onGeneration(result.generation);
      onSnapshot?.(result.snapshot);
      onNotice?.(result.note);
    } catch (error) {
      onFailure(normalizeError(error));
    }
  }

  async function confirmCheckout() {
    const target = checkoutTarget;
    if (!target || checkoutBusy) return;
    const tagName = checkoutTag;
    checkoutBusy = true;
    checkoutError = null;
    try {
      const snapshot = await api.checkoutCommit(opened.summary.path, target.oid, opened.generation, nextId());
      onGeneration(snapshot.generation);
      onSnapshot?.(snapshot);
      onNotice?.(tagName ? `已检出标签 ${tagName}（${shortOid(target.oid)}），当前处于游离 HEAD。` : `已检出 ${shortOid(target.oid)}，当前处于游离 HEAD。`);
      checkoutTarget = null;
      checkoutTag = null;
    } catch (error) {
      const failure = normalizeError(error);
      checkoutError = failure.message;
      onFailure(failure);
    } finally {
      checkoutBusy = false;
    }
  }

  async function confirmBranchFrom() {
    const target = branchFrom;
    if (!target || target.busy) return;
    const name = target.name.trim();
    if (!name) return;
    branchFrom = { ...target, busy: true, error: null };
    try {
      const result = await api.createBranchFrom(opened.summary.path, name, target.oid, target.checkout, opened.generation, nextId());
      onGeneration(result.generation);
      onSnapshot?.(result.snapshot);
      const from = target.label ?? shortOid(target.oid);
      onNotice?.(
        target.checkout
          ? `已从 ${from} 创建并切换到 ${name}。`
          : `已从 ${from} 创建分支 ${name}，当前分支没有切换。`,
      );
      branchFrom = null;
    } catch (error) {
      const failure = normalizeError(error);
      onFailure(failure);
      if (branchFrom) branchFrom = { ...target, busy: false, error: failure.message };
    }
  }

  let query = $state("");
  let author = $state("");
  let authorOpen = $state(false);
  let authorActive = $state(0);
  let pathFilter = $state("");
  let sinceDay = $state("");
  let untilDay = $state("");
  /** R5 深度检索：Pickaxe（-S/-G）、说明正则/大小写、拓扑筛选（--first-parent / --no-merges）。 */
  let pickaxe = $state("");
  let pickaxeRegex = $state(false);
  let grepRegex = $state(false);
  let caseSensitive = $state(false);
  let firstParent = $state(false);
  let noMerges = $state(false);
  /** 作者、日期、路径与深度检索这几项筛选默认收起，左栏首屏留给提交列表；有生效条件时由计数提示。 */
  let moreFilters = $state(false);
  let filterAnchor = $state<HTMLButtonElement>();

  function closeFilters(refocus = false) {
    moreFilters = false;
    authorOpen = false;
    if (refocus) filterAnchor?.focus({ preventScroll: true });
  }

  function filterResults() {
    closeFilters();
    void focusCurrent();
  }

  $effect(() => {
    if (!active && moreFilters) closeFilters();
  });
  let advancedCount = $derived(
    [author, pathFilter, sinceDay, untilDay, pickaxe].filter((value) => value.trim() !== "").length +
      Number(grepRegex) +
      Number(caseSensitive) +
      Number(firstParent) +
      Number(noMerges),
  );
  let scope = $state("current");
  let viewMode = $state<"single" | "multi">("single");
  let activeQuery = $state("");
  let activeAuthor = $state("");
  let activePath = $state("");
  let activeSince = $state("");
  let activeUntil = $state("");
  let activePickaxe = $state("");
  let activeScope = $state("current");
  /** R6：多分支叠加范围（已选本地/远程分支名列表，上限 32；切换仓库或清除筛选时重置）。 */
  let selectedBranches = $state.raw<string[]>([]);
  let selectedBranchSet = $derived(new Set(selectedBranches));
  let multiBranchOpen = $state(false);
  let multiBranchQuery = $state("");
  let multiBranchActive = $state(0);
  let scopeRowEl = $state<HTMLDivElement | null>(null);
  let multiBranchAnchor = $derived<HTMLElement | null>(
    scopeRowEl?.querySelector<HTMLElement>(".branch-picker-trigger") ?? scopeRowEl,
  );
  let multiBranchLoading = $state(false);
  let multiBranchError = $state<string | null>(null);
  let multiBranchLimitNotice = $state<string | null>(null);
  let allRepoBranches = $state.raw<BranchRecord[]>([]);
  let multiBranchGroupOverrides = $state<Record<string, boolean>>({});
  let multiBranchFetchToken = 0;
  let multiBranchSupported = $derived(hasRemoteFeature(opened.summary.path, "history_multi_branches"));
  let multiBranchDisabledReason = $derived(
    filePath
      ? "文件历史暂不支持多分支叠加"
      : isRemoteRepositoryKey(opened.summary.path) && !multiBranchSupported
        ? REMOTE_UPGRADE_HINT
        : null,
  );
  /** R5 任意两提交直接对比：range 按所选范围（oldest^..newest），direct 按两提交直接对比（A..B，可互换）。 */
  let compareTwoMode = $state<"range" | "direct">("range");
  let directCompareSwapped = $state(false);
  /** 收起时仍列出已生效的高级条件：不用展开面板也知道列表被什么条件收窄，并能逐项清除。 */
  type ExtraChipKind = "branches" | "author" | "path" | "since" | "until" | "pickaxe" | "grepRegex" | "caseSensitive" | "firstParent" | "noMerges";
  let filterChips = $derived.by<{ kind: ExtraChipKind; label: string; title: string }[]>(() => {
    const base: { kind: ExtraChipKind; label: string; title: string }[] = [];
    const redundantExternalRemote =
      activeExternalRef?.kind === "remote" &&
      selectedBranches.length === 1 &&
      selectedBranches[0] === activeExternalRef.name;
    if (!filePath && selectedBranches.length > 0 && !redundantExternalRemote) {
      base.push({
        kind: "branches",
        label: selectedBranches.length <= 2 ? `分支：${selectedBranches.join(" + ")}` : `分支：${selectedBranches.length} 个`,
        title: `多分支范围（${selectedBranches.length} 个）：${selectedBranches.join("、")}`,
      });
    }
    base.push(
      ...historyFilterChips({
        author: activeAuthor,
        path: filePath ? "" : activePath,
        since: activeSince,
        until: activeUntil,
      }),
    );
    if (!filePath) {
      if (activePickaxe) {
        base.push({
          kind: "pickaxe",
          label: `${pickaxeRegex ? "代码正则" : "代码改动"}：${activePickaxe}`,
          title: `代码改动检索（${pickaxeRegex ? "正则 · git log -G" : "精确文本 · git log -S"}）：${activePickaxe}`,
        });
      }
      if (grepRegex) base.push({ kind: "grepRegex", label: "说明正则", title: "提交说明正则表达式匹配" });
      if (caseSensitive) base.push({ kind: "caseSensitive", label: "区分大小写", title: "区分大小写" });
      if (firstParent) base.push({ kind: "firstParent", label: "仅第一父提交", title: "仅沿主线第一父提交追踪（--first-parent）" });
      if (noMerges) base.push({ kind: "noMerges", label: "隐藏合并提交", title: "隐藏合并提交（--no-merges）" });
    }
    return base;
  });
  let lastSearchSeed = "";
  let page = $state.raw<{
    generation: number;
    state: string;
    hasMore: boolean;
    pageSize: number;
    scope: string;
    branches: string[];
    head: string | null;
  } | null>(null);
  let commits = $state.raw<HistoryCommit[]>([]);
  let authorSuggestions = $derived(historyAuthorSuggestions(commits, author));
  let authorListOpen = $derived(authorOpen && authorSuggestions.length > 0);
  let listError = $state<string | null>(null);
  /** 本地筛选条件问题（例如日期无效）：不是读取失败，不给必然失败的重试。 */
  let listProblem = $state<string | null>(null);
  let appendError = $state<string | null>(null);
  let appendStopped = $state(false);
  let loading = $state(false);
  /** 列表读取中（区别于追加分页）：重新读取时保留旧结果并显示进行中状态。 */
  let refreshing = $state(false);
  /** 详情读取中：首次加载与保留旧详情重新读取都据此显示状态，不落成「未选择」。 */
  let detailLoading = $state(false);
  /** 失败后「重新读取」：条件未变时也强制再读一次。 */
  let retryTick = $state(0);
  /** 详情读取失败后的重读：同一条提交也要能原地重试。 */
  let detailRetryTick = $state(0);
  let selectedOids = $state.raw<string[]>([]);
  let anchorOid = $state<string | null>(null);
  let selectionEdge = $state<string | null>(null);
  let focusMode = $state<"split" | "graph" | "detail">("split");
  let fromGraph = false;
  const graphOnly = $derived(wideCanvas && focusMode === "graph");
  const readingOnly = $derived(focusMode === "detail");
  let backButton = $state<HTMLButtonElement>();
  let checkoutTarget = $state<HistoryCommit | null>(null);
  /** 从标签胶囊检出时记下标签名：确认框与提示按「检出标签」说明。 */
  let checkoutTag = $state<string | null>(null);
  /** 多选提示里的修饰键（Ctrl / ⌘），由快捷键格式化给出，不手拼。 */
  const multiSelectKey = formatShortcutTokens("Mod+A").slice(0, 1);
  // 按详情实际高度适配分栏、窗口缩放和终端。手动选择优先，自动收起不写回偏好。
  let detailHeight = $state(0);
  let detailWidth = $state(0);
  let foldedChoice = $state<boolean | null>(null);
  let filesChoice = $state<boolean | null>(null);
  let selectedListChoice = $state<boolean | null>(null);
  const showSelectedList = $derived(selectedListChoice ?? (detailHeight <= 0 || detailHeight >= 540));
  const shortDetail = $derived(detailHeight > 0 && (detailHeight < 370 || (detailWidth <= 720 && detailHeight < 620)));
  const headFolded = $derived(foldedChoice ?? shortDetail);

  /** R1 标签胶囊菜单：检出、基于标签新建分支 / 工作区、在标签视图中查看、复制名称。 */
  function tagPillMenu(commit: HistoryCommit, tagName: string): ContextMenuEntry[] {
    const reason = writeReason();
    const entries: ContextMenuEntry[] = [];
    if (onRevealTag) entries.push({ id: "reveal-tag", label: "在标签视图中查看", icon: "tag", run: () => onRevealTag?.(tagName) });
    entries.push(
      {
        id: "checkout-tag",
        label: "检出此标签…",
        icon: "commit",
        disabledReason: reason,
        run: () => {
          checkoutError = null;
          checkoutTag = tagName;
          checkoutTarget = commit;
        },
      },
      {
        id: "branch-from-tag",
        label: "基于此标签新建分支…",
        icon: "branch",
        disabledReason: reason,
        run: () => {
          if (onCreateBranchFrom) onCreateBranchFrom({ oid: commit.oid, label: `标签 ${tagName}`, tag: tagName, worktree: false });
          else branchFrom = { oid: commit.oid, summary: commit.summary, name: "", checkout: true, busy: false, error: null, label: `标签 ${tagName}` };
        },
      },
    );
    if (onCreateBranchFrom) {
      entries.push({
        id: "worktree-from-tag",
        label: "基于此标签新建工作区…",
        icon: "folder-plus",
        disabledReason: reason,
        run: () => onCreateBranchFrom?.({ oid: commit.oid, label: `标签 ${tagName}`, tag: tagName, worktree: true }),
      });
    }
    return joinMenuGroups(entries, [{ id: "copy-tag", label: "复制标签名", icon: "copy", run: () => void copyText(tagName, `标签名 ${tagName}`) }]);
  }
  let checkoutBusy = $state(false);
  let checkoutError = $state<string | null>(null);
  /**
   * 多选只看最终结果：「最早所选的父提交 → 最新所选」之间的净文件清单与净差异，
   * 不再把每个提交的改动逐个堆叠——中间改了又改回的内容不会出现。
   */
  let multiFiles = $state.raw<CommitFileChange[]>([]);
  let multiError = $state<string | null>(null);
  /** 净文件清单读取中：读完前不把空清单当成「没有文件变化」。 */
  let multiLoading = $state(false);
  /**
   * 多选读取的请求边界：每次重新选择、换仓库、切视图、重读或取消都换一张票。
   * 只有当前票能改加载状态与结果，旧票的迟到结果既不落地也不把转圈留在屏幕上。
   */
  let multiTicket = 0;
  /** 多选清单原地重读入口：条件没变也重新取一遍，不依赖用户改选择。 */
  let multiRetry = $state(0);
  /** 多选差异读取中：只为真正在途的读取显示转圈。 */
  let multiDiffLoading = $state(false);
  /** 多选差异原地重读入口。 */
  let multiDiffRetry = $state(0);
  let multiDiff = $state.raw<DiffResponse | null>(null);
  let multiDiffError = $state<string | null>(null);
  let parentChoice = $state<string | null>(null);
  let manualPath = $state<string | null>(null);
  let detail = $state.raw<CommitDetail | null>(null);
  let detailError = $state<string | null>(null);
  let commitDiff = $state.raw<DiffResponse | null>(null);
  let diffError = $state<string | null>(null);
  let diffLoading = $state(false);
  let scrollTop = $state(0);
  /** 上一次真正读取用的条件：条件没变（只是从改动切回来）时不再把列表拉回顶部。 */
  let lastReadSignature: string | null = null;
  let viewport = $state(0);
  let list = $state<HTMLDivElement | null>(null);
  let fileScroll = $state(0);
  let fileViewport = $state(0);
  let fileListEl = $state<HTMLDivElement | null>(null);
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  let repoPath = $derived(opened.summary.path);
  let readGeneration = $derived(opened.generation);
  let selectedOid = $derived(selectedOids.length === 1 ? selectedOids[0] : null);

  /** R5：宽画布分栏偏好（上下 / 左右）与尺寸、合并折叠状态、外部引用聚焦状态。 */
  let wideContainerHeight = $state(0);
  let wideContainerWidth = $state(0);
  let listClientWidth = $state(0);
  const historySplit = createHistorySplit(() => ({ height: wideContainerHeight, width: wideContainerWidth }));
  const splitMode = $derived(historySplit.mode);
  let collapsedMerges = $state<Set<string>>(new Set());
  let activeExternalRef = $state<HistoryExternalRefFilter | null>(null);
  let pendingJumpTag = $state<string | null>(null);
  let lastExternalRefKey = "";

  let rowHeight = $derived(wideCanvas ? WIDE_ROW_HEIGHT : CLASSIC_ROW_HEIGHT);

  let collapsedHistory = $derived(wideCanvas ? collapseMergeCommits(commits, collapsedMerges) : null);
  let displayedCommits = $derived(collapsedHistory ? collapsedHistory.commits : commits);
  let graphCommits = $derived(collapsedHistory ? collapsedHistory.graphCommits : commits);
  let collapsibleMergeCounts = $derived<ReadonlyMap<string, number>>(
    collapsedHistory ? collapsedHistory.collapsibleCounts : new Map(),
  );
  let collapsedMergeMap = $derived<ReadonlyMap<string, CollapsedMergeSummary>>(
    collapsedHistory ? collapsedHistory.collapsed : new Map(),
  );
  let hiddenMergeOids = $derived<ReadonlySet<string>>(
    collapsedHistory ? collapsedHistory.hiddenOids : new Set(),
  );
  let effectiveMaxLanes = $derived(
    wideCanvas ? wideGraphMaxLanes(listClientWidth, GRAPH_WIDE_MAX_LANES) : GRAPH_LANES,
  );

  let range = $derived(
    visibleRange(
      displayedCommits.length,
      scrollTop,
      viewport > 0 ? viewport : scrollTop > 0 ? rowHeight : 0,
      rowHeight,
    ),
  );
  let visible = $derived(displayedCommits.slice(range.start, range.end));
  /**
   * 切换 wideCanvas（R2 无损架构切换）会跨分支重挂 .history-list 并切换行高（52px ↔ 34px），
   * 同时折叠合并也可能缩短列表总高；按行号等比换算并夹紧 scrollTop，同步写回当前 DOM 滚动容器，
   * 避免新挂载的 .history-list 与旧像素偏移失步导致列表渲染为空白。
   */
  let lastListEl: HTMLDivElement | null = null;
  let lastListRowHeight = 0;
  let lastListCount = 0;
  let pendingScrollSync = false;
  $effect(() => {
    const host = list;
    const mode = wideCanvas;
    const height = rowHeight;
    const count = displayedCommits.length;
    const isActive = active;
    void mode;
    untrack(() => {
      if (!host) {
        lastListEl = null;
        return;
      }
      const hadPrev = lastListEl !== null || lastListRowHeight > 0;
      const remounted = host !== lastListEl;
      const heightChanged = lastListRowHeight > 0 && height !== lastListRowHeight;
      const shrunk = count < lastListCount;
      const prevHeight = lastListRowHeight;
      lastListEl = host;
      lastListRowHeight = height;
      lastListCount = count;
      if (!hadPrev || count === 0) {
        pendingScrollSync = false;
        return;
      }
      const needsSync = remounted || heightChanged || shrunk;
      if (!needsSync && !(isActive && pendingScrollSync)) return;
      const hostViewport = host.clientHeight > 0 ? host.clientHeight : viewport;
      const totalHeight = count * height;
      const maxScroll = Math.max(0, totalHeight - Math.max(hostViewport, height));
      let nextTop = scrollTop;
      if (heightChanged && prevHeight > 0) {
        nextTop = Math.round((scrollTop / prevHeight) * height);
      }
      if ((needsSync || pendingScrollSync) && nextTop > maxScroll) {
        nextTop = maxScroll;
      }
      if (nextTop < 0) nextTop = 0;
      if (nextTop !== scrollTop) scrollTop = nextTop;
      if (isActive) {
        if (host.scrollTop !== nextTop) host.scrollTop = nextTop;
        pendingScrollSync = false;
      } else {
        pendingScrollSync = true;
      }
    });
  });
  /** 拓扑按已加载的全部提交推导：宽画布下基于合并折叠后的连续拓扑计算并动态限制泳道上限。 */
  let graph = $derived(
    buildHistoryGraph(graphCommits, {
      headOid: opened.snapshot.branch.headOid,
      maxLanes: effectiveMaxLanes,
    }),
  );
  let graphLanes = $derived(drawableLanes(graph.lanes, effectiveMaxLanes));
  /** 每行宽度一致（按整份结果的 lane 数），行与行之间的提交说明不会左右跳。 */
  let graphWidth = $derived(graphLanes * GRAPH_LANE_WIDTH + 3);
  let graphOn = $state(readGraphOn());

  function toggleMergeCollapse(oid: string) {
    const next = new Set(collapsedMerges);
    if (next.has(oid)) {
      next.delete(oid);
      collapsedMerges = next;
      return;
    }
    next.add(oid);
    const preview = collapseMergeCommits(commits, next);
    collapsedMerges = next;
    if (selectedOids.some((id) => preview.hiddenOids.has(id))) {
      const kept = selectedOids.filter((id) => !preview.hiddenOids.has(id));
      if (kept.length === 0) {
        singleSelect(oid);
      } else {
        selectedOids = kept;
        if (anchorOid && preview.hiddenOids.has(anchorOid)) anchorOid = kept[0] ?? oid;
      }
    }
  }

  function expandAllCollapsedMerges() {
    if (collapsedMerges.size === 0) return;
    collapsedMerges = new Set();
  }

  /** 目标提交被折叠在合并支线（含多层嵌套合并）内时逐层展开所有包裹它的合并提交，返回其在可见列表中的索引。 */
  function ensureCommitVisible(oid: string): number {
    if (wideCanvas && collapsedMerges.size > 0 && hiddenMergeOids.has(oid)) {
      const next = new Set(collapsedMerges);
      let changed = false;
      let preview = collapseMergeCommits(commits, next);
      while (preview.hiddenOids.has(oid)) {
        let stepChanged = false;
        for (const [mergeOid, summary] of preview.collapsed) {
          if (summary.hiddenOids.includes(oid) && next.delete(mergeOid)) {
            stepChanged = true;
            changed = true;
          }
        }
        if (!stepChanged) break;
        preview = collapseMergeCommits(commits, next);
      }
      if (changed) {
        collapsedMerges = next;
        return preview.commits.findIndex((commit) => commit.oid === oid);
      }
    }
    return displayedCommits.findIndex((commit) => commit.oid === oid);
  }

  function externalRefKey(ref: HistoryExternalRefFilter | null | undefined): string {
    if (!ref) return "";
    return `${ref.kind}\0${ref.name}\0${ref.oid ?? ""}\0${ref.serial ?? 0}`;
  }

  function externalRefLabel(ref: HistoryExternalRefFilter): string {
    if (ref.kind === "remote") return `远程：${ref.name}`;
    if (ref.kind === "tag") return `标签：${ref.name}`;
    return `分支：${ref.name}`;
  }

  function externalRefIcon(ref: HistoryExternalRefFilter): "branch" | "cloud" | "tag" {
    if (ref.kind === "remote") return "cloud";
    if (ref.kind === "tag") return "tag";
    return "branch";
  }

  function applyExternalRefFilter(ref: HistoryExternalRefFilter) {
    const name = ref.name.trim();
    if (!name) return;
    showList();
    if (filePath) onClearFile();
    activeExternalRef = { kind: ref.kind, name, oid: ref.oid ?? null, serial: ref.serial };
    headJumpNotice = null;
    parentJumpNotice = null;
    multiBranchLimitNotice = null;
    pendingJumpTag = null;
    if (ref.kind === "branch") {
      selectedBranches = [];
      scope = name;
      activeScope = name;
      if (ref.oid) {
        pendingJumpOid = ref.oid;
        pendingJumpKind = "reveal";
      } else {
        pendingJumpOid = null;
        pendingJumpKind = null;
      }
    } else if (ref.kind === "remote") {
      if (multiBranchSupported) {
        selectedBranches = [name];
        scope = MULTI_SCOPE;
        activeScope = MULTI_SCOPE;
      } else {
        selectedBranches = [];
        scope = "all";
        activeScope = "all";
      }
      if (ref.oid) {
        pendingJumpOid = ref.oid;
        pendingJumpKind = "reveal";
      } else {
        pendingJumpOid = null;
        pendingJumpKind = null;
      }
    } else {
      selectedBranches = [];
      scope = "all";
      activeScope = "all";
      if (ref.oid) {
        pendingJumpOid = ref.oid;
        pendingJumpKind = "reveal";
      } else {
        pendingJumpOid = null;
        pendingJumpKind = null;
        pendingJumpTag = name;
      }
    }
    retryTick += 1;
  }

  function clearExternalRefFilter(notify = true) {
    const had = activeExternalRef !== null;
    activeExternalRef = null;
    pendingJumpTag = null;
    selectedBranches = [];
    multiBranchLimitNotice = null;
    scope = "current";
    activeScope = "current";
    if (had && notify) onClearExternalRefFilter?.();
  }

  /** 已有内容上的重读：首次读取有自己的空状态，不算后台活动。 */
  let backgroundActivity = $derived(
    active && ((refreshing && commits.length > 0) || (detailLoading && detail !== null)),
  );
  $effect(() => {
    const busy = backgroundActivity;
    untrack(() => onActivity?.(busy));
  });
  onDestroy(() => onActivity?.(false));

  function saveGraphOn() {
    try {
      globalThis.localStorage?.setItem(GRAPH_KEY, graphOn ? "1" : "0");
    } catch {
      // 存储不可用时只在本次会话里生效。
    }
  }

  function toggleGraph() {
    graphOn = !graphOn;
    saveGraphOn();
  }

  /** 越界 lane 在绘制前就被 clipSegments 丢掉，这里不再夹取：夹取会把两条线叠成一条。 */
  function laneX(lane: number): number {
    return lane * GRAPH_LANE_WIDTH + GRAPH_LANE_WIDTH / 2 + 1;
  }

  /** 每行只画自己的片段：竖线、汇入和分叉都在行内闭合，悬停/选择不改变线条。 */
  function segmentPath(segment: GraphSegment, height: number): string {
    const x0 = laneX(segment.from);
    const x1 = laneX(segment.to);
    const mid = height / 2;
    if (segment.kind === "merge") {
      return wideCanvas
        ? `M ${x0} 0 C ${x0} ${mid * 0.65} ${x1} ${mid * 0.35} ${x1} ${mid}`
        : `M ${x0} 0 L ${x1} ${mid}`;
    }
    if (segment.kind === "branch") {
      return wideCanvas
        ? `M ${x0} ${mid} C ${x0} ${mid + (height - mid) * 0.35} ${x1} ${mid + (height - mid) * 0.65} ${x1} ${height}`
        : `M ${x0} ${mid} L ${x1} ${height}`;
    }
    // 结果外父提交：从节点伸出一段短尾就停，不接到下一行，表明还有更早的提交没列出来。
    if (segment.kind === "outside") {
      const end = mid + (height - mid) * 0.6;
      return `M ${x0} ${mid} L ${x0 + (x1 - x0) * 0.6} ${end}`;
    }
    if (segment.span === "top") return `M ${x0} 0 L ${x0} ${mid}`;
    if (segment.span === "bottom") return `M ${x0} ${mid} L ${x0} ${height}`;
    return `M ${x0} 0 L ${x0} ${height}`;
  }

  function laneStyle(color: number): string {
    return `--lane: var(${LANE_TOKENS[Math.abs(color) % LANE_TOKENS.length]})`;
  }

  /** 键盘游标所在的提交：与选中锚点一致，用 aria-activedescendant 指给辅助技术。 */
  let cursorOid = $derived(selectionEdge && selectedOids.includes(selectionEdge) ? selectionEdge : anchorOid ?? selectedOids[0] ?? null);
  const readingIndex = $derived(displayedCommits.findIndex((commit) => commit.oid === cursorOid));
  const readingScope = $derived.by(() => {
    if (filePath) return filePath;
    if (activeExternalRef) return externalRefLabel(activeExternalRef);
    if (activeQuery) return "搜索 “" + activeQuery + "”";
    if (activeScope === "current") return page?.head ?? "当前分支";
    if (activeScope === "all") return "全部分支";
    if (activeScope === "unpushed") return "未推送的提交";
    return activeScope === MULTI_SCOPE ? "多选分支" : activeScope;
  });
  let activeDescendant = $derived(
    cursorOid && visible.some((commit) => commit.oid === cursorOid) ? "history-commit-" + cursorOid : undefined,
  );
  /** 已经在最新提交：此时「回到最新」没有可做的事，禁用并说明原因（R6）。 */
  let atNewest = $derived(commits.length > 0 && scrollTop <= 0);
  /** 「回到最新」只在离开顶部后出现；在最新时没有可做的事，不摆一个灰按钮占位。底栏高度固定，按钮出现不推动列表。 */
  let activeFile = $derived(detail ? preferredCommitFile(detail.files, manualPath ?? filePath) : null);
  let fileFilter = $state("");
  /** R1：提交历史文件清单二态视图（平铺 / 目录树），本机持久化，默认平铺。 */
  let fileViewMode = $derived<FileListViewMode>(listViewPrefs.historyMode);
  let collapsedTreeDirs = $state<Set<string>>(new Set());
  let focusedFileDirKey = $state<string | null>(null);
  let bodyOpen = $state(false);
  let bodyEl = $state<HTMLElement | null>(null);
  /** 折叠的说明是否真的被截断：只看实际溢出，所以随宽度变化重算，放得下时不给入口。 */
  let bodyClipped = $state(false);
  /** 窄详情里文件列表在差异上方，可以收起，把高度全给差异。宽详情里没有这个开关。 */
  const filesCollapsed = $derived(filesChoice ?? (detailHeight > 0 && detailHeight < 440 && detailWidth <= 720));
  /**
   * 引用胶囊是否收起：切换提交不重置，收起状态一直跟着用户的选择。
   * 收起只在多引用时有意义：单引用的提交忽略收起状态，否则「当前分支指向它」这类
   * 唯一标签会被永久藏掉且没有展开入口（开关在单引用时不渲染）。
   */
  const REFS_AUTO_COLLAPSE = 8;
  let refsCollapsed = $state(false);
  /** 用户是否手动收/展过引用：动过之后不再自动调整，切换提交也不重置。 */
  let refsUserSet = $state(false);
  let detailPills = $derived(detail ? refPills(detail.commit.labels) : []);
  /** 列表行的引用折叠规则，详情据此判断列表是否已经写全。 */
  let listRefFold = $derived.by<RefFold>(() => {
    const width = listClientWidth;
    if (wideCanvas) {
      const narrow = width > 0 && width <= 680;
      return { lead: narrow ? 1 : 2, keepTags: !narrow, tagLead: 2, leadMax: narrow ? 16 : 26 };
    }
    return { lead: 1, keepTags: width === 0 || width >= 420, tagLead: 2, leadMax: width > 0 && width < 300 ? 14 : width > 0 && width < 390 ? 18 : 26 };
  });
  /** 选中行的胶囊被列宽裁切：名称虽在 DOM 里，屏幕上读不全。 */
  let rowRefsClipped = $state(false);
  $effect(() => {
    const oid = detail?.commit.oid;
    void listClientWidth;
    void displayedCommits;
    void listRefFold;
    void readingOnly;
    if (!oid || detailPills.length === 0) return;
    let live = true;
    void tick().then(() => {
      if (!live) return;
      const host = list?.querySelector(`[data-commit-oid="${oid}"] [data-ref-pills]`)?.parentElement;
      // 行滚出虚拟窗口时保留上次结果，避免滚动列表引起详情跳动。
      if (!host) return;
      const edge = host.getBoundingClientRect().right;
      rowRefsClipped = [...host.querySelectorAll<HTMLElement>("[data-ref-pill]")].some((pill) => {
        const name = pill.querySelector("span");
        return pill.getBoundingClientRect().right > edge + 1 || Boolean(name && name.scrollWidth > name.clientWidth + 1);
      });
    });
    return () => { live = false; };
  });
  /** 列表已完整显示当前提交的引用时，详情不再重复；折叠为 +N、被裁切、列表隐藏或放大详情时由详情补全。 */
  let detailRefsNeeded = $derived(
    detailPills.length > 0 &&
      (readingOnly || listHidden || rowRefsClipped || !refsComplete(detailPills, listRefFold) ||
        !displayedCommits.some((commit) => commit.oid === detail?.commit.oid)),
  );

  /* ---- 所在分支查询（与提交详情并行预取 + 静默防闪烁窗口 + 超时与空/不支持兜底，避免转圈残留） ---- */
  const BRANCH_CONTAINS_CACHE_LIMIT = 64;
  const BRANCH_CONTAINS_DEBOUNCE_MS = 60;
  const BRANCH_CONTAINS_TIMEOUT_MS = 8000;
  const BRANCH_CONTAINS_COLLAPSED = 6;
  const branchContainsReads = new LatestReadQueue();
  const branchContainsCache = new Map<string, CommitBranchesResult>();
  let branchContainsSpinnerVisible = $state(false);
  const branchContainsSpinner = createQuietActivity((visible) => (branchContainsSpinnerVisible = visible), {
    showDelay: 360,
    minVisible: 180,
  });
  let branchContainsResult = $state.raw<CommitBranchesResult | null>(null);
  let branchContainsLoading = $state(false);
  let branchContainsError = $state<string | null>(null);
  let branchContainsExpanded = $state(false);
  let branchContainsRetry = $state(0);
  let branchContainsToken = 0;
  let lastBranchContainsSwitchAt = 0;

  function rememberBranchContains(key: string, value: CommitBranchesResult) {
    branchContainsCache.delete(key);
    branchContainsCache.set(key, value);
    while (branchContainsCache.size > BRANCH_CONTAINS_CACHE_LIMIT) {
      branchContainsCache.delete(branchContainsCache.keys().next().value!);
    }
  }

  function evictBranchContainsForRepo(repoKey: string) {
    for (const key of [...branchContainsCache.keys()]) {
      const sep = key.indexOf("\u0000");
      if (sep >= 0 && checkoutKey(key.slice(0, sep)) === repoKey) {
        branchContainsCache.delete(key);
      }
    }
  }

  function normalizeBranchContains(
    raw: unknown,
    oid: string,
    fallbackGeneration: number,
    currentBranchName: string | null,
  ): CommitBranchesResult {
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const rawList = Array.isArray(record?.branches) ? record.branches : [];
    const normalized: ContainingBranch[] = [];
    for (const entry of rawList) {
      if (typeof entry === "string") {
        const name = entry.trim();
        if (name) {
          normalized.push({ name, remote: false, current: Boolean(currentBranchName && name === currentBranchName) });
        }
      } else if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        const name = typeof obj.name === "string" ? obj.name.trim() : "";
        if (name) {
          normalized.push({
            name,
            remote: Boolean(obj.remote),
            current: Boolean(obj.current),
          });
        }
      }
    }
    return {
      generation: typeof record?.generation === "number" ? record.generation : fallbackGeneration,
      oid: typeof record?.oid === "string" ? record.oid : oid,
      branches: normalized,
      total: typeof record?.total === "number" ? record.total : normalized.length,
      current: typeof record?.current === "string" ? record.current : currentBranchName,
    };
  }

  onDestroy(() => {
    branchContainsToken += 1;
    branchContainsSpinner.reset();
    branchContainsReads.close();
    branchContainsCache.clear();
  });

  // 选中单条提交时即并行发起所在分支查询（不必等 commitDetail 返回再串联），消除宽画布/经典历史切换时的滞后转圈。
  let branchContainsTargetOid = $derived(
    selectedOids.length === 1 ? selectedOids[0] : detail?.commit.oid ?? null,
  );
  let branchContainsSupported = $derived(typeof api.commitBranches === "function");
  let branchContainsShowSpinner = $derived(branchContainsLoading && !branchContainsResult && branchContainsSpinnerVisible);

  $effect(() => {
    branchContainsSpinner.set(branchContainsLoading && !branchContainsResult);
  });

  $effect(() => {
    const mine = ++branchContainsToken;
    const oid = branchContainsTargetOid;
    const repo = opened.summary.path;
    const supported = branchContainsSupported;
    void branchContainsRetry;
    if (!active || !oid || !supported) {
      branchContainsResult = null;
      branchContainsLoading = false;
      branchContainsError = null;
      branchContainsSpinner.reset();
      return;
    }
    const key = `${repo}\u0000${oid}`;
    const generationAtStart = untrack(() => opened.generation);
    const currentAtStart = untrack(() => opened.snapshot.branch.name ?? null);
    branchContainsExpanded = false;
    const hit = branchContainsCache.get(key);
    if (hit) {
      rememberBranchContains(key, hit);
      branchContainsResult = hit;
      branchContainsLoading = false;
      branchContainsError = null;
      return;
    }
    branchContainsLoading = true;
    branchContainsError = null;
    if (untrack(() => branchContainsResult?.oid) !== oid) branchContainsResult = null;

    const now = Date.now();
    const delay = now - lastBranchContainsSwitchAt < 160 ? BRANCH_CONTAINS_DEBOUNCE_MS : 0;
    lastBranchContainsSwitchAt = now;

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const runFetch = () => {
      if (mine !== branchContainsToken) return;
      timeoutHandle = setTimeout(() => {
        if (mine !== branchContainsToken) return;
        branchContainsToken += 1;
        branchContainsLoading = false;
        branchContainsError = "所在分支查询超时";
      }, BRANCH_CONTAINS_TIMEOUT_MS);

      const ask = (at: number) =>
        branchContainsReads.run(() => {
          if (mine !== branchContainsToken) throw { code: "cancelled" };
          return api.commitBranches(repo, oid, at, nextId());
        });

      void (async () => {
        try {
          let raw: unknown;
          try {
            raw = await ask(generationAtStart);
          } catch (error) {
            const failure = normalizeError(error);
            if (failure.code !== "stale" || failure.generation === undefined) throw failure;
            if (mine !== branchContainsToken) return;
            onGeneration(failure.generation);
            raw = await ask(failure.generation);
          }
          if (mine !== branchContainsToken) return;
          const next = normalizeBranchContains(raw, oid, generationAtStart, currentAtStart);
          rememberBranchContains(key, next);
          branchContainsResult = next;
        } catch (error) {
          if (mine !== branchContainsToken) return;
          const failure = normalizeError(error);
          if (failure.code === "cancelled") return;
          branchContainsError = failure.message;
        } finally {
          if (timeoutHandle !== null) clearTimeout(timeoutHandle);
          if (mine === branchContainsToken) branchContainsLoading = false;
        }
      })();
    };

    const timer = delay > 0 ? setTimeout(runFetch, delay) : null;
    if (delay === 0) runFetch();

    return () => {
      branchContainsToken += 1;
      if (timer !== null) clearTimeout(timer);
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    };
  });

  let detailExcludedBranchNames = $derived(
    new Set(
      detailPills.flatMap((pill) =>
        pill.kind === "branch"
          ? [pill.name, ...(pill.remote ? [`${pill.remote}/${pill.name}`] : [])]
          : pill.kind === "remote"
            ? [pill.name]
            : [],
      ),
    ),
  );
  let detailContainingBranches = $derived.by(() => {
    const list = branchContainsResult?.branches ?? [];
    const currentName = opened.snapshot.branch.name;
    const marked = list.map((branch) => ({
      ...branch,
      current: !branch.remote && Boolean(currentName && branch.name === currentName),
    }));
    marked.sort(
      (left, right) =>
        Number(right.current) - Number(left.current) ||
        Number(left.remote) - Number(right.remote) ||
        left.name.localeCompare(right.name),
    );
    return marked;
  });
  let detailBranchCurrent = $derived(opened.snapshot.branch.name ?? branchContainsResult?.current ?? null);
  let detailOnCurrentBranch = $derived(detailContainingBranches.some((branch) => branch.current));
  let detailListedBranches = $derived(
    detailContainingBranches.filter((branch) => !detailExcludedBranchNames.has(branch.name)),
  );
  let detailShownBranches = $derived(
    branchContainsExpanded ? detailListedBranches : detailListedBranches.slice(0, BRANCH_CONTAINS_COLLAPSED),
  );
  let detailHiddenBranches = $derived(
    Math.max(
      0,
      (branchContainsResult?.total ?? detailContainingBranches.length) -
        (detailContainingBranches.length - detailListedBranches.length) -
        detailShownBranches.length,
    ),
  );
  let detailBranchRedundant = $derived(
    Boolean(branchContainsResult) &&
      !branchContainsError &&
      !branchContainsLoading &&
      detailListedBranches.length === 0 &&
      detailContainingBranches.length > 0 &&
      (detailOnCurrentBranch || !detailBranchCurrent) &&
      detailHiddenBranches <= 0,
  );
  let detailBranchSummary = $derived.by(() => {
    if (!branchContainsResult) return "";
    const localCount = detailContainingBranches.filter((branch) => !branch.remote).length;
    const remoteCount = detailContainingBranches.length - localCount;
    return `包含此提交的分支：本地 ${localCount} 个，远程 ${remoteCount} 个${branchContainsResult.total > detailContainingBranches.length ? `（只列出前 ${detailContainingBranches.length} 个）` : ""}`;
  });

  function openBranchChipMenu(event: MouseEvent, name: string) {
    event.preventDefault();
    menu = {
      x: event.clientX,
      y: event.clientY,
      label: `${name} 的操作`,
      entries: [
        {
          id: "copy",
          label: "复制分支名",
          icon: "copy",
          run: () => void copyText(name, "分支名"),
        },
      ],
    };
  }
  /* 详情只在列表没有写全时才显示引用，所以默认铺开；数量很多时才先收成「引用 N」计数，
     把头部高度让给差异。用户手动收/展过一次后完全跟着用户的选择走。 */
  $effect(() => {
    const count = detailPills.length;
    if (!refsUserSet) refsCollapsed = count > REFS_AUTO_COLLAPSE;
  });
  /** 变更文件栏的宽度：拖动中间的分隔条调整，存在本机偏好里；渲染时给差异区至少留 MIN_DIFF_WIDTH。 */
  let filesWidth = $state(readFilesWidth());
  let splitWidth = $state(0);
  let filesShown = $derived(fitFilesWidth(filesWidth, splitWidth));
  /** 「全部文件」模式下从左侧点选的文件：右侧滚动到它。 */
  let multiFocus = $state<string | null>(null);
  let filteredFiles = $derived(filterRows(detail?.files ?? [], fileFilter));
  let fileTree = $derived(
    fileViewMode === "tree"
      ? buildNestedPathTree(detail?.files ?? [], {
          collapsed: collapsedTreeDirs,
          query: fileFilter,
        })
      : null,
  );
  /** 整次提交的增删行数：只加文本文件，二进制和没有统计的文件不计入，全都没有统计时不显示。 */
  let lineTotals = $derived(commitLineTotals(detail?.files ?? []));
  let bodyRest = $derived(detail ? commitBodyRest(detail.body, detail.commit.summary) : "");

  /** 提交签名徽标的短文字：四种状态各自可辨，“未签名”不冒充失败。 */
  function signatureLabel(status: CommitSignatureStatus): string {
    switch (status) {
      case "valid":
        return "签名有效";
      case "invalid":
        return "签名无效";
      case "unverifiable":
        return "签名无法验证";
      default:
        return "未签名";
    }
  }

  /** 悬停与读屏说明：Git 给出的原因，加上签名者与密钥（有则附上）。 */
  function signatureDescription(signature: CommitSignature): string {
    const parts = [signature.note];
    if (signature.signer) parts.push(`签名者：${signature.signer}`);
    if (signature.key) parts.push(`密钥：${signature.key}`);
    return parts.filter(Boolean).join(" ");
  }
  /**
   * 折叠态的一行预览：逐行去掉列表符号再用「·」连起来，而不是让换行被空白折叠成「主界面: - 顶栏 - 列表」。
   * 以冒号结尾的引导句后面只接一个空格，读起来仍是一句话；展开后照原文排版。
   */
  let bodyPreview = $derived(
    bodyRest
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/, ""))
      .filter(Boolean)
      .reduce((text, line) => (text ? `${text}${/[:：]$/.test(text) ? " " : " · "}${line}` : line), ""),
  );
  /** 从合并提交说明中提取来源与目标分支名（如 Merge branch 'feature' into main）。 */
  let mergeSides = $derived.by(() => {
    if (!detail?.merge) return null;
    const summary = detail.commit.summary.trim();
    const branchMatch = summary.match(/^Merge (?:remote-tracking )?branch(?:es)? '([^']+)'(?: into (\S+))?/i);
    if (branchMatch) return { incoming: branchMatch[1], target: branchMatch[2] ?? null };
    const prMatch = summary.match(/^Merge pull request #\d+ from (\S+)/i);
    if (prMatch) return { incoming: prMatch[1], target: null };
    return null;
  });
  type FileItem =
    | {
        kind: "dir";
        key: string;
        directory: string;
        label: string;
        depth: number;
        count: number;
        collapsed: boolean;
        parentKey: string | null;
      }
    | {
        kind: "file";
        file: CommitFileChange;
        name: string;
        depth: number;
        parentKey: string | null;
        pos?: number;
      };
  let fileItems = $derived.by<FileItem[]>(() => {
    if (fileViewMode === "tree" && fileTree) {
      return fileTree.items.map((item): FileItem =>
        item.kind === "dir"
          ? {
              kind: "dir",
              key: item.key,
              directory: item.dirPath,
              label: item.label,
              depth: item.depth,
              count: item.count,
              collapsed: item.collapsed,
              parentKey: item.parentKey,
            }
          : {
              kind: "file",
              file: item.row,
              name: item.name,
              depth: item.depth,
              parentKey: item.parentKey,
            },
      );
    }
    return filteredFiles.map((file) => ({
      kind: "file" as const,
      file,
      name: splitPath(file.path).name,
      depth: 0,
      parentKey: null,
    }));
  });
  let fileRange = $derived(
    visibleRange(
      fileItems.length,
      fileScroll,
      fileViewport > 0 ? fileViewport : fileScroll > 0 ? FILE_ROW_HEIGHT : 0,
      FILE_ROW_HEIGHT,
    ),
  );
  let visibleFiles = $derived(fileItems.slice(fileRange.start, fileRange.end));
  let fileNavList = $derived(
    fileViewMode === "tree" && fileTree && fileTree.visibleRows.length > 0 ? fileTree.visibleRows : filteredFiles,
  );
  /* 按筛选后的列表走，与左侧看到的顺序一致；「全部文件」模式还没点选时算在第一个。 */
  let currentPath = $derived(viewMode === "single" ? activeFile?.path : (multiFocus ?? fileNavList[0]?.path));
  let fileIndex = $derived(fileNavList.findIndex((file) => file.path === currentPath));
  let fileNav = $derived(detail ? fileNavState(fileNavList, fileIndex, (file) => goToFile(file.path)) : null);
  let unionFilter = $state("");
  let unionCollapsedTreeDirs = $state<Set<string>>(new Set());
  let focusedUnionDirKey = $state<string | null>(null);
  let unionFiles = $derived(filterRows(multiFiles, unionFilter));
  let unionTree = $derived(
    fileViewMode === "tree"
      ? buildNestedPathTree(multiFiles, {
          collapsed: unionCollapsedTreeDirs,
          query: unionFilter,
        })
      : null,
  );
  let unionItems = $derived.by<FileItem[]>(() => {
    if (fileViewMode === "tree" && unionTree) {
      let pos = 0;
      return unionTree.items.map((item): FileItem => {
        if (item.kind === "dir") {
          return {
            kind: "dir",
            key: item.key,
            directory: item.dirPath,
            label: item.label,
            depth: item.depth,
            count: item.count,
            collapsed: item.collapsed,
            parentKey: item.parentKey,
          };
        }
        pos += 1;
        return {
          kind: "file",
          file: item.row,
          name: item.name,
          depth: item.depth,
          parentKey: item.parentKey,
          pos,
        };
      });
    }
    return unionFiles.map((file, idx) => ({
      kind: "file" as const,
      file,
      name: splitPath(file.path).name,
      depth: 0,
      parentKey: null,
      pos: idx + 1,
    }));
  });
  let unionOptionCount = $derived(
    fileViewMode !== "flat" ? unionItems.reduce((acc, item) => acc + (item.kind === "file" ? 1 : 0), 0) : unionFiles.length,
  );
  let unionNavList = $derived(
    fileViewMode === "tree" && unionTree && unionTree.visibleRows.length > 0 ? unionTree.visibleRows : unionFiles,
  );
  /** 净结果的合计：两点之间的净行数，中间改了又改回的行不计入。 */
  let unionLineTotals = $derived(multiLoading ? null : commitLineTotals(multiFiles));
  let unionActive = $derived(unionFiles.find((file) => file.path === multiFocus) ?? unionNavList[0] ?? unionFiles[0] ?? null);
  /** 多选时的文件导航：在当前可见的净文件清单里前后移动，和单个提交的文件导航是同一套命令。 */
  let unionNav = $derived(
    selectedOids.length > 1 && unionNavList.length > 0
      ? fileNavState(unionNavList, unionNavList.findIndex((file) => file.path === unionActive?.path), (file) => focusUnion(file.path))
      : null,
  );

  function toggleFileDir(key: string) {
    const next = new Set(collapsedTreeDirs);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    collapsedTreeDirs = next;
  }

  function expandAllFiles() {
    collapsedTreeDirs = new Set();
    focusedFileDirKey = null;
  }

  function collapseAllFiles() {
    if (!fileTree) return;
    collapsedTreeDirs = new Set(fileTree.allDirKeys);
    focusedFileDirKey = null;
  }

  function toggleUnionDir(key: string) {
    const next = new Set(unionCollapsedTreeDirs);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    unionCollapsedTreeDirs = next;
  }

  function expandAllUnionFiles() {
    unionCollapsedTreeDirs = new Set();
    focusedUnionDirKey = null;
  }

  function collapseAllUnionFiles() {
    if (!unionTree) return;
    unionCollapsedTreeDirs = new Set(unionTree.allDirKeys);
    focusedUnionDirKey = null;
  }

  $effect(() => {
    void selectedOid;
    void fileViewMode;
    focusedFileDirKey = null;
  });

  $effect(() => {
    void multiKey;
    void fileViewMode;
    focusedUnionDirKey = null;
  });


  $effect(() => {
    const element = bodyEl;
    void bodyRest;
    const row = element?.parentElement;
    if (!element || !row || bodyOpen) return;
    // 和整行比，不和说明自身比：入口按钮占着宽度时，说明自身窄，变宽后放得下也量不出来。
    const measure = () => {
      bodyClipped = element.scrollWidth > row.clientWidth + 1;
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(row);
    return () => observer?.disconnect();
  });

  /** 除范围以外的筛选条件：「未推送」为空时据此区分「全推送了」和「被筛掉了」。 */
  let hasNarrowing = $derived(
    Boolean(
      activeQuery ||
        activeAuthor ||
        activePath ||
        activeSince ||
        activeUntil ||
        activePickaxe ||
        grepRegex ||
        caseSensitive ||
        firstParent ||
        noMerges,
    ),
  );
  let statusText = $derived(
    !listError && page && commits.length === 0
      ? activeScope === "unpushed" && page.state === "no_match" && !hasNarrowing
        ? "当前分支没有未推送的提交。"
        : historyStatus(page.state)
      : null,
  );
  let hasActiveFilters = $derived(
    Boolean(hasNarrowing || activeScope !== "current" || selectedBranches.length > 0 || activeExternalRef),
  );
  let showConditions = $derived(
    Boolean(page && commits.length === 0 && (page.state === "no_match" || page.state === "empty_branch" || page.state === "no_file_history" || listError)),
  );
  let conditionText = $derived(historyConditions({
    scope: selectedBranches.length > 0 ? `已选 ${selectedBranches.length} 个分支（${selectedBranches.slice(0, 3).join("、")}${selectedBranches.length > 3 ? "…" : ""}）` : activeScope,
    head: page?.head ?? null,
    author: activeAuthor,
    since: activeSince,
    until: activeUntil,
    path: filePath ?? activePath,
    query: activeQuery,
  }));
  let scopeNames = $derived.by(() => {
    const names = page?.branches ?? [];
    if (!SCOPE_EXTRAS.has(scope) && !names.includes(scope)) return [...names, scope];
    return names;
  });
  let scopeExtras = $derived.by(() => {
    const extras: BranchPickerExtra[] = [
      { value: "current", label: `当前分支${page?.head ? `（${page.head}）` : ""}`, icon: "branch" },
      { value: "unpushed", label: "未推送的提交", icon: "upload" },
      { value: "all", label: "全部分支", icon: "layers" },
      {
        value: MULTI_SCOPE,
        label: selectedBranches.length > 0 ? `${selectedBranches.length} 个分支` : "多选分支…",
        icon: "layers",
        reason: multiBranchDisabledReason,
        note: multiBranchDisabledReason ? null : selectedBranches.length > 0 ? "调整多选" : null,
      },
    ];
    return extras;
  });

  type MultiBranchRow =
    | { kind: "heading"; key: string; text: string }
    | { kind: "group"; key: string; prefix: string; open: boolean; count: number }
    | { kind: "branch"; key: string; branch: BranchRecord; index: number };

  let multiBranchView = $derived.by(() => {
    const source = allRepoBranches.length > 0 ? allRepoBranches : scopeBranches;
    const needle = multiBranchQuery.trim().toLowerCase();
    const filtered = source.filter((item) => {
      if (item.remote && item.name.endsWith("/HEAD")) return false;
      if (needle && !item.name.toLowerCase().includes(needle)) return false;
      return true;
    });
    const local = filtered
      .filter((item) => !item.remote)
      .sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
    const remote = filtered
      .filter((item) => item.remote)
      .sort((a, b) => a.name.localeCompare(b.name));

    const grouping = branchGroups !== false && needle === "";
    const rows: MultiBranchRow[] = [];
    const visibleBranches: BranchRecord[] = [];
    const pushBranch = (branch: BranchRecord, section: string) => {
      const index = visibleBranches.length;
      visibleBranches.push(branch);
      rows.push({ kind: "branch", key: `${section}:${branch.name}`, branch, index });
    };
    const pushSection = (list: BranchRecord[], title: string, section: string) => {
      if (list.length === 0) return;
      rows.push({ kind: "heading", key: `heading:${section}`, text: title });
      if (!grouping) {
        for (const item of list) pushBranch(item, section);
        return;
      }
      const buckets = bucketBranches(list);
      for (const item of buckets.top) pushBranch(item, section);
      for (const group of buckets.groups) {
        const key = `${section}:${group.prefix}`;
        const isOpen = Object.hasOwn(multiBranchGroupOverrides, key)
          ? multiBranchGroupOverrides[key] === true
          : groupIsOpen(group.branches, page?.head ?? null, {}, key) ||
            group.branches.some((branch) => selectedBranchSet.has(branch.name));
        rows.push({ kind: "group", key: `group:${key}`, prefix: group.prefix, open: isOpen, count: group.branches.length });
        if (isOpen) {
          for (const item of group.branches) pushBranch(item, section);
        }
      }
    };
    pushSection(local, "本地分支", "local");
    pushSection(remote, "远程分支", "remote");
    return { rows, visibleBranches };
  });

  $effect(() => {
    void multiBranchQuery;
    multiBranchActive = 0;
  });

  async function loadMultiBranchList() {
    const repo = repoPath;
    if (typeof api.branchList !== "function") {
      allRepoBranches = scopeBranches;
      multiBranchError = null;
      return;
    }
    const token = ++multiBranchFetchToken;
    multiBranchLoading = true;
    multiBranchError = null;
    try {
      let result = await api.branchList(repo, readGeneration, nextId());
      if (token !== multiBranchFetchToken || repoPath !== repo) return;
      if (result.generation !== readGeneration) onGeneration(result.generation);
      allRepoBranches = result.branches ?? [];
    } catch (error) {
      if (token !== multiBranchFetchToken || repoPath !== repo) return;
      const failure = normalizeError(error);
      if (failure.code === "stale" && failure.generation !== undefined) {
        onGeneration(failure.generation);
        try {
          const retry = await api.branchList(repo, failure.generation, nextId());
          if (token !== multiBranchFetchToken || repoPath !== repo) return;
          if (retry.generation !== failure.generation) onGeneration(retry.generation);
          allRepoBranches = retry.branches ?? [];
          return;
        } catch (retryError) {
          if (token !== multiBranchFetchToken || repoPath !== repo) return;
          multiBranchError = normalizeError(retryError).message;
          return;
        }
      }
      multiBranchError = failure.message;
    } finally {
      if (token === multiBranchFetchToken) multiBranchLoading = false;
    }
  }

  function toggleMultiBranchPopover() {
    if (multiBranchDisabledReason) return;
    if (multiBranchOpen) {
      multiBranchOpen = false;
      return;
    }
    multiBranchQuery = "";
    multiBranchActive = 0;
    multiBranchLimitNotice = null;
    multiBranchGroupOverrides = {};
    multiBranchOpen = true;
    void loadMultiBranchList();
  }

  function toggleMultiBranch(name: string) {
    const normalized = name.trim();
    if (!normalized) return;
    if (selectedBranchSet.has(normalized)) {
      const next = selectedBranches.filter((item) => item !== normalized);
      selectedBranches = next;
      multiBranchLimitNotice = null;
      if (next.length === 0 && scope === MULTI_SCOPE) {
        scope = "current";
        activeScope = "current";
      }
      return;
    }
    if (selectedBranches.length >= MAX_HISTORY_SCOPE_BRANCHES) {
      multiBranchLimitNotice = `最多同时选择 ${MAX_HISTORY_SCOPE_BRANCHES} 个分支，请先取消部分已选分支。`;
      return;
    }
    selectedBranches = [...selectedBranches, normalized];
    multiBranchLimitNotice = null;
    scope = MULTI_SCOPE;
    activeScope = MULTI_SCOPE;
  }

  function clearMultiBranches() {
    selectedBranches = [];
    multiBranchLimitNotice = null;
    if (activeExternalRef?.kind === "remote") {
      activeExternalRef = null;
      onClearExternalRefFilter?.();
    }
    if (scope === MULTI_SCOPE) {
      scope = "current";
      activeScope = "current";
    }
  }

  function toggleMultiBranchGroup(row: Extract<MultiBranchRow, { kind: "group" }>) {
    const key = row.key.slice("group:".length);
    multiBranchGroupOverrides = { ...multiBranchGroupOverrides, [key]: !row.open };
  }

  let reportedNav = $derived(selectedOids.length > 1 ? unionNav : fileNav);

  $effect(() => {
    onFileNav?.(reportedNav);
    return () => onFileNav?.(null);
  });

  /** 历史范围下拉框的分支行：后端只给本地分支名，这里补成分支记录。 */
  let scopeBranches = $derived(
    scopeNames.map((name): BranchRecord => ({ name, remote: false, current: name === page?.head, upstream: null, worktree: null })),
  );
  let selectedIds = $derived(new Set(selectedOids));
  let selectedCommits = $derived(commits.filter((commit) => selectedIds.has(commit.oid)));
  $effect(() => {
    if (!active || !clockVisible) return;
    const shownAt = historyNow;
    let next = Infinity;
    for (const row of visible) next = Math.min(next, nextRelativeTimeChange(row.authoredAt, shownAt));
    if (selectedOids.length > 1) {
      for (const row of selectedCommits) next = Math.min(next, nextRelativeTimeChange(row.authoredAt, shownAt));
    } else if (detail) {
      next = Math.min(next, nextRelativeTimeChange(detail.commit.authoredAt, shownAt));
    }
    const now = Date.now();
    if (next <= now || now < shownAt) {
      historyNow = now;
      return;
    }
    if (!Number.isFinite(next)) return;
    // 合并相邻行的变化时间；远在未来的提交也不能溢出 DOM 的 32 位定时器。
    const delay = Math.min(2_147_483_647, Math.ceil(next / 15_000) * 15_000 - now);
    const timer = window.setTimeout(() => { historyNow = Date.now(); }, delay);
    return () => window.clearTimeout(timer);
  });
  let unionScroll = $state(0);
  let unionViewport = $state(0);
  let unionList = $state<HTMLDivElement | null>(null);
  /**
   * 多选的比较两端：
   * - 默认（range）：最新所选与最早所选的第一父提交（合并展示连续/范围内提交的净变更）；
   * - 选中恰好 2 个提交且切换为 direct 模式：直接对比这两个提交（A..B，支持一键互换方向），不限于线性祖先链。
   */
  let canDirectCompare = $derived(selectedCommits.length === 2);
  let multiRange = $derived.by(() => {
    if (selectedCommits.length < 2) return null;
    const newest = selectedCommits[0];
    const oldest = selectedCommits[selectedCommits.length - 1];
    if (selectedCommits.length === 2 && compareTwoMode === "direct") {
      const baseCommit = directCompareSwapped ? newest : oldest;
      const headCommit = directCompareSwapped ? oldest : newest;
      return { head: headCommit.oid, base: baseCommit.oid, linear: true, direct: true };
    }
    let linear = true;
    for (let index = 0; index < selectedCommits.length - 1; index += 1) {
      if (selectedCommits[index].parents[0] !== selectedCommits[index + 1].oid) {
        linear = false;
        break;
      }
    }
    return { head: newest.oid, base: oldest.parents[0] ?? null, linear, direct: false };
  });
  let multiKey = $derived(multiRange ? `${multiRange.base ?? ""}..${multiRange.head}` : "");
  let unionRange = $derived(visibleRange(
    unionItems.length, unionScroll, unionViewport > 0 ? unionViewport : unionScroll > 0 ? UNION_ROW_HEIGHT : 0, UNION_ROW_HEIGHT,
  ));
  let visibleUnionItems = $derived(unionItems.slice(unionRange.start, unionRange.end));
  $effect(() => {
    void unionItems;
    unionScroll = 0;
    if (unionList) unionList.scrollTop = 0;
  });

  // 读取新提交时文件列表会卸载再挂载，新容器从顶部开始且不触发 scroll 事件；文件变少时浏览器也会夹紧位置。
  // 写入期望位置后以容器的真实位置为准，否则只渲染视口外的行，列表看起来是空的。
  $effect(() => {
    void fileItems;
    const host = fileListEl;
    if (!host) return;
    untrack(() => {
      if (host.scrollTop !== fileScroll) host.scrollTop = fileScroll;
      fileScroll = host.scrollTop;
    });
  });

  function scrollFileItemIndex(index: number) {
    const height = fileViewport > 0 ? fileViewport : (fileListEl?.clientHeight ?? 0);
    const next = scrollIndexIntoView(index, fileScroll, height, FILE_ROW_HEIGHT);
    fileScroll = next;
    if (fileListEl) fileListEl.scrollTop = next;
  }

  function scrollUnionItemIndex(index: number) {
    const height = unionViewport > 0 ? unionViewport : (unionList?.clientHeight ?? 0);
    const next = scrollIndexIntoView(index, unionScroll, height, UNION_ROW_HEIGHT);
    unionScroll = next;
    if (unionList) unionList.scrollTop = next;
  }

  function onDetailFilesKey(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (isContextKey(event) && currentPath && !focusedFileDirKey) {
      event.preventDefault();
      const targetFile = filteredFiles.find((item) => item.path === currentPath);
      if (!targetFile) return;
      const row = fileListEl?.querySelector<HTMLElement>('.file-row[aria-selected="true"]');
      const context = detail
        ? {
            commit: detail.commit,
            parentOid: parentChoice ?? detail.selectedParent ?? detail.commit.parents[0] ?? null,
            root: detail.root || detail.commit.parents.length === 0,
          }
        : null;
      fileMenu(targetFile, row ? pointFor(row) : { x: 160, y: 160 }, context);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (fileViewMode === "tree" && fileTree) {
      if (fileItems.length === 0) return;
      const curIdx = focusedFileDirKey
        ? fileItems.findIndex((item) => item.kind === "dir" && item.key === focusedFileDirKey)
        : fileItems.findIndex((item) => item.kind === "file" && item.file.path === currentPath);
      const activeIdx = curIdx >= 0 ? curIdx : 0;
      const cur = fileItems[activeIdx];
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (cur?.kind === "dir") {
          if (cur.collapsed) {
            toggleFileDir(cur.key);
          } else {
            const firstChild = findFirstChildIndex(fileTree.items, activeIdx);
            if (firstChild >= 0) {
              const target = fileItems[firstChild];
              if (target?.kind === "dir") {
                focusedFileDirKey = target.key;
                scrollFileItemIndex(firstChild);
              } else if (target?.kind === "file") {
                focusedFileDirKey = null;
                chooseFile(target.file.path);
                scrollFileItemIndex(firstChild);
              }
            }
          }
        }
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (cur?.kind === "dir" && !cur.collapsed) {
          toggleFileDir(cur.key);
          return;
        }
        const parentIdx = findParentItemIndex(fileTree.items, activeIdx);
        if (parentIdx >= 0) {
          const parent = fileItems[parentIdx];
          if (parent?.kind === "dir") {
            focusedFileDirKey = parent.key;
            scrollFileItemIndex(parentIdx);
          }
        }
        return;
      }
      if ((event.key === "Enter" || event.key === " ") && cur?.kind === "dir") {
        event.preventDefault();
        toggleFileDir(cur.key);
        return;
      }
      const next = nextIndex(curIdx, event.key, fileItems.length);
      if (next === null) return;
      event.preventDefault();
      const target = fileItems[next];
      if (target?.kind === "dir") {
        focusedFileDirKey = target.key;
        scrollFileItemIndex(next);
      } else if (target?.kind === "file") {
        focusedFileDirKey = null;
        chooseFile(target.file.path);
        scrollFileItemIndex(next);
      }
      fileListEl?.focus({ preventScroll: true });
      return;
    }
    const navigable = fileItems
      .filter((item): item is Extract<FileItem, { kind: "file" }> => item.kind === "file")
      .map((item) => item.file);
    if (navigable.length === 0) return;
    const index = navigable.findIndex((file) => file.path === currentPath);
    const next = nextIndex(index, event.key, navigable.length);
    if (next === null) return;
    event.preventDefault();
    goToFile(navigable[next].path);
    fileListEl?.focus({ preventScroll: true });
  }

  function onUnionKey(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (isContextKey(event) && unionActive && !focusedUnionDirKey) {
      event.preventDefault();
      const row = unionList?.querySelector<HTMLElement>('.file-row[aria-selected="true"]');
      fileMenu(unionActive, row ? pointFor(row) : { x: 160, y: 160 }, null);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (fileViewMode === "tree" && unionTree) {
      if (unionItems.length === 0) return;
      const curIdx = focusedUnionDirKey
        ? unionItems.findIndex((item) => item.kind === "dir" && item.key === focusedUnionDirKey)
        : unionItems.findIndex((item) => item.kind === "file" && item.file.path === unionActive?.path);
      const activeIdx = curIdx >= 0 ? curIdx : 0;
      const cur = unionItems[activeIdx];
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (cur?.kind === "dir") {
          if (cur.collapsed) {
            toggleUnionDir(cur.key);
          } else {
            const firstChild = findFirstChildIndex(unionTree.items, activeIdx);
            if (firstChild >= 0) {
              const target = unionItems[firstChild];
              if (target?.kind === "dir") {
                focusedUnionDirKey = target.key;
                scrollUnionItemIndex(firstChild);
              } else if (target?.kind === "file") {
                focusedUnionDirKey = null;
                multiFocus = target.file.path;
                scrollUnionItemIndex(firstChild);
              }
            }
          }
        }
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (cur?.kind === "dir" && !cur.collapsed) {
          toggleUnionDir(cur.key);
          return;
        }
        const parentIdx = findParentItemIndex(unionTree.items, activeIdx);
        if (parentIdx >= 0) {
          const parent = unionItems[parentIdx];
          if (parent?.kind === "dir") {
            focusedUnionDirKey = parent.key;
            scrollUnionItemIndex(parentIdx);
          }
        }
        return;
      }
      if ((event.key === "Enter" || event.key === " ") && cur?.kind === "dir") {
        event.preventDefault();
        toggleUnionDir(cur.key);
        return;
      }
      const next = nextIndex(curIdx, event.key, unionItems.length);
      if (next === null) return;
      event.preventDefault();
      const target = unionItems[next];
      if (target?.kind === "dir") {
        focusedUnionDirKey = target.key;
        scrollUnionItemIndex(next);
      } else if (target?.kind === "file") {
        focusedUnionDirKey = null;
        multiFocus = target.file.path;
        scrollUnionItemIndex(next);
      }
      unionList?.focus({ preventScroll: true });
      return;
    }
    const navigable = unionItems
      .filter((item): item is Extract<FileItem, { kind: "file" }> => item.kind === "file")
      .map((item) => item.file);
    if (navigable.length === 0) return;
    const index = navigable.findIndex((file) => file.path === unionActive?.path);
    const next = nextIndex(index, event.key, navigable.length);
    if (next === null) return;
    event.preventDefault();
    focusUnion(navigable[next].path);
    unionList?.focus({ preventScroll: true });
  }
  let diffSelection = $derived<FileSelection | null>(
    activeFile ? { path: activeFile.path, side: "unstaged" } : null,
  );
  let loadSerial = 0;

  function historyFilters(forFile: boolean): HistoryFilters | undefined {
    const filters: HistoryFilters = {};
    if (!forFile && selectedBranches.length > 0 && multiBranchSupported) {
      filters.branches = [...selectedBranches];
    } else if (activeScope !== "current" && activeScope !== MULTI_SCOPE) {
      filters.scope = activeScope;
    }
    if (activeAuthor) filters.author = activeAuthor;
    const since = activeSince ? historyDayBound(activeSince, false) : null;
    const until = activeUntil ? historyDayBound(activeUntil, true) : null;
    if (since != null) filters.since = since;
    if (until != null) filters.until = until;
    if (!forFile && activePath) filters.path = activePath;
    if (forFile && activeQuery) filters.query = activeQuery;
    if (!forFile) {
      if (activePickaxe) {
        filters.pickaxe = activePickaxe;
        if (pickaxeRegex) filters.pickaxeRegex = true;
      }
      if (grepRegex) filters.grepRegex = true;
      if (caseSensitive) filters.caseSensitive = true;
      if (firstParent) filters.firstParent = true;
      if (noMerges) filters.noMerges = true;
    }
    return Object.keys(filters).length > 0 ? filters : undefined;
  }

  function dateProblem(): string | null {
    const since = activeSince ? historyDayBound(activeSince, false) : null;
    const until = activeUntil ? historyDayBound(activeUntil, true) : null;
    if ((activeSince && since == null) || (activeUntil && until == null)) return "日期无效，未读取历史，仓库没有改动。";
    if (since != null && until != null && since > until) return "开始日期晚于结束日期，未读取历史，仓库没有改动。";
    return null;
  }

  interface HistoryReading {
    query: string; author: string; pathFilter: string; sinceDay: string; untilDay: string; scope: string;
    pickaxe: string; pickaxeRegex: boolean; grepRegex: boolean; caseSensitive: boolean; firstParent: boolean; noMerges: boolean;
    activeQuery: string; activeAuthor: string; activePath: string; activeSince: string; activeUntil: string; activeScope: string;
    activePickaxe: string;
    compareTwoMode: "range" | "direct"; directCompareSwapped: boolean;
    commits: HistoryCommit[]; selectedOids: string[]; anchorOid: string | null; parentChoice: string | null;
    manualPath: string | null; multiFocus: string | null; scrollTop: number; fileScroll: number;
    viewMode: "single" | "multi"; fileFilter: string; lastReadSignature: string | null; lastSearchSeed: string;
    page: typeof page;
  }
  // Bookmarks only retain filter and location metadata. Re-read the original
  // page range and match by OID so rewriting history never selects a neighbour.
  let returning: { selected: string[]; top: number; files: number; signature?: string } | null = null;
  let unavailableSignature: string | null = null;
  let navigationRevision = $state(0);
  export function bookmark() {
    const saved = {
      repoPath, query, author, pathFilter, sinceDay, untilDay, scope,
      pickaxe, pickaxeRegex, grepRegex, caseSensitive, firstParent, noMerges,
      activeQuery, activeAuthor, activePath, activeSince, activeUntil, activeScope, activePickaxe,
      branches: [...selectedBranches], selected: [...selectedOids], anchorOid, parentChoice, manualPath, multiFocus,
      compareTwoMode, directCompareSwapped, viewMode, fileFilter, lastSearchSeed,
      top: list?.scrollTop ?? scrollTop, files: fileListEl?.scrollTop ?? fileScroll, count: commits.length,
    };
    return () => {
      if (repoPath !== saved.repoPath) return;
      clearTimeout(searchTimer);
      pendingJumpOid = null;
      pendingJumpKind = null;
      headJumpNotice = null;
      parentJumpNotice = null;
      query = saved.query; author = saved.author; pathFilter = saved.pathFilter;
      sinceDay = saved.sinceDay; untilDay = saved.untilDay; scope = saved.scope;
      selectedBranches = saved.branches;
      pickaxe = saved.pickaxe; pickaxeRegex = saved.pickaxeRegex; grepRegex = saved.grepRegex;
      caseSensitive = saved.caseSensitive; firstParent = saved.firstParent; noMerges = saved.noMerges;
      activeQuery = saved.activeQuery; activeAuthor = saved.activeAuthor; activePath = saved.activePath;
      activeSince = saved.activeSince; activeUntil = saved.activeUntil; activeScope = saved.activeScope;
      activePickaxe = saved.activePickaxe; lastSearchSeed = saved.lastSearchSeed;
      compareTwoMode = saved.compareTwoMode; directCompareSwapped = saved.directCompareSwapped;
      selectedOids = saved.selected; anchorOid = saved.anchorOid; parentChoice = saved.parentChoice;
      manualPath = saved.manualPath; multiFocus = saved.multiFocus;
      viewMode = saved.viewMode; fileFilter = saved.fileFilter;
      restoreCount = saved.count;
      returning = { selected: saved.selected, top: saved.top, files: saved.files };
      loadSerial++;
      navigationRevision++;
    };
  }

  const readings = new Map<string, HistoryReading>();
  let loadedRepo: string | null = null;
  let skipSaveForKey: string | null = null;
  let restoreCount = 0;

  function pruneHistoryReadings(protectedKeys: ReadonlySet<string>) {
    while (readings.size > HISTORY_READING_CACHE_LIMIT) {
      let victim: string | undefined;
      for (const candidate of readings.keys()) {
        if (!protectedKeys.has(candidate)) {
          victim = candidate;
          break;
        }
      }
      if (victim === undefined) break;
      readings.delete(victim);
    }
  }

  function evictHistoryKey(key: string): boolean {
    const removed = readings.delete(key);
    evictBranchContainsForRepo(key);
    if (loadedRepo !== null && checkoutKey(loadedRepo) === key) skipSaveForKey = key;
    return removed;
  }

  export function evictReading(repoPath: string): boolean {
    return evictHistoryKey(checkoutKey(repoPath));
  }

  const historyCacheHandle: HistoryCacheHandle = {
    evict: evictHistoryKey,
    clear: () => {
      readings.clear();
      branchContainsCache.clear();
      skipSaveForKey = null;
    },
  };
  historyCacheHandles.add(historyCacheHandle);
  onDestroy(() => {
    historyCacheHandles.delete(historyCacheHandle);
    readings.clear();
  });

  function syncReading(repo: string) {
    if (loadedRepo === repo) return;
    closeFilters();
    focusMode = "split";
    fromGraph = false;
    selectionEdge = null;
    const nextKey = checkoutKey(repo);
    if (loadedRepo) {
      const prevKey = checkoutKey(loadedRepo);
      if (skipSaveForKey === prevKey) {
        skipSaveForKey = null;
      } else {
        readings.delete(prevKey);
        readings.set(prevKey, {
          query, author, pathFilter, sinceDay, untilDay, scope,
          pickaxe, pickaxeRegex, grepRegex, caseSensitive, firstParent, noMerges,
          activeQuery, activeAuthor, activePath, activeSince, activeUntil, activeScope,
          activePickaxe,
          compareTwoMode, directCompareSwapped,
          commits, selectedOids, anchorOid, parentChoice, manualPath, multiFocus,
          scrollTop, fileScroll, viewMode, fileFilter, lastReadSignature, lastSearchSeed, page,
        });
        pruneHistoryReadings(new Set([prevKey, nextKey]));
      }
    }
    skipSaveForKey = null;
    loadedRepo = repo;
    returning = null;
    unavailableSignature = null;
    pendingJumpOid = null;
    pendingJumpKind = null;
    const saved = readings.get(nextKey);
    if (saved) {
      readings.delete(nextKey);
      readings.set(nextKey, saved);
    }
    query = saved?.query ?? ""; author = saved?.author ?? ""; pathFilter = saved?.pathFilter ?? "";
    sinceDay = saved?.sinceDay ?? ""; untilDay = saved?.untilDay ?? "";
    scope = saved?.scope && saved.scope !== MULTI_SCOPE ? saved.scope : "current";
    pickaxe = saved?.pickaxe ?? ""; pickaxeRegex = saved?.pickaxeRegex ?? false;
    grepRegex = saved?.grepRegex ?? false; caseSensitive = saved?.caseSensitive ?? false;
    firstParent = saved?.firstParent ?? false; noMerges = saved?.noMerges ?? false;
    activeQuery = saved?.activeQuery ?? ""; activeAuthor = saved?.activeAuthor ?? ""; activePath = saved?.activePath ?? "";
    activeSince = saved?.activeSince ?? ""; activeUntil = saved?.activeUntil ?? "";
    activeScope = saved?.activeScope && saved.activeScope !== MULTI_SCOPE ? saved.activeScope : "current";
    activePickaxe = saved?.activePickaxe ?? "";
    // R6：切换仓库时重置多选分支范围与 HEAD 定位提示，避免跨仓污染。
    selectedBranches = [];
    multiBranchOpen = false;
    multiBranchQuery = "";
    multiBranchError = null;
    multiBranchLimitNotice = null;
    allRepoBranches = [];
    headJumpNotice = null;
    collapsedMerges = new Set();
    activeExternalRef = null;
    pendingJumpTag = null;
    lastExternalRefKey = "";
    compareTwoMode = saved?.compareTwoMode ?? "range"; directCompareSwapped = saved?.directCompareSwapped ?? false;
    commits = saved?.commits ?? []; selectedOids = saved?.selectedOids ?? []; anchorOid = saved?.anchorOid ?? null;
    parentChoice = saved?.parentChoice ?? null; manualPath = saved?.manualPath ?? null; multiFocus = saved?.multiFocus ?? null;
    scrollTop = saved?.scrollTop ?? 0; fileScroll = saved?.fileScroll ?? 0; viewMode = saved?.viewMode ?? "single";
    fileFilter = saved?.fileFilter ?? ""; lastReadSignature = saved?.lastReadSignature ?? null;
    lastSearchSeed = saved?.lastSearchSeed ?? ""; page = saved?.page ?? null;
    restoreCount = saved?.commits.length ?? 0;
    detail = null; detailError = null; commitDiff = null; diffError = null;
    multiFiles = []; multiDiff = null; multiError = null; multiDiffError = null;
    loadSerial += 1;
    if (list) list.scrollTop = scrollTop;
    if (fileListEl) fileListEl.scrollTop = fileScroll;
  }
  // Save even if the panel is hidden when the checkout changes; stale reads retain their own repo guards.
  $effect(() => { const repo = repoPath; untrack(() => syncReading(repo)); });
  $effect(() => {
    const seed = searchQuery;
    const repo = repoPath;
    untrack(() => {
      syncReading(repo);
      if (seed === lastSearchSeed) return;
      lastSearchSeed = seed;
      showList();
      query = seed;
      activeQuery = seed;
    });
  });

  $effect(() => {
    const ref = externalRefFilter ?? null;
    const key = externalRefKey(ref);
    const repo = repoPath;
    untrack(() => {
      syncReading(repo);
      if (key === lastExternalRefKey) return;
      lastExternalRefKey = key;
      if (!ref) {
        if (activeExternalRef) clearExternalRefFilter(false);
        return;
      }
      applyExternalRefFilter(ref);
    });
  });

  $effect(() => {
    if (!active) return;
    const repo = repoPath;
    untrack(() => syncReading(repo));
    const generation = readGeneration;
    const relative = filePath;
    const q = activeQuery;
    const scopeName = activeScope;
    const problem = dateProblem();
    const filters = historyFilters(Boolean(relative));
    // 回到顶部只看「浏览条件」是否变化（仓库、文件、搜索、范围、筛选、重试）；generation 只是
    // 新鲜度令牌，刷新会改它但不改浏览条件，不能把它算进来，否则每次刷新都把列表拉回顶部（R3）。
    const signature = [
      repo,
      relative ?? "",
      q,
      scopeName,
      !relative && selectedBranches.length > 0 ? selectedBranches.join(",") : "",
      activeAuthor,
      activeSince,
      activeUntil,
      activePath,
      activePickaxe,
      pickaxeRegex ? "1" : "0",
      grepRegex ? "1" : "0",
      caseSensitive ? "1" : "0",
      firstParent ? "1" : "0",
      noMerges ? "1" : "0",
      retryTick,
    ].join("\u0000");
    void navigationRevision;
    // A generation refresh can supersede this read. Keep the destination
    // until the matching query actually completes.
    if (returning?.signature && returning.signature !== signature) {
      returning = null;
      restoreCount = 0;
    }
    if (returning) returning.signature = signature;
    const returnPoint = returning;
    if (signature !== unavailableSignature) unavailableSignature = null;
    const previousPage = untrack(() => page);
    const serial = ++loadSerial;
    appendStopped = false;
    appendError = null;
    listProblem = null;
    loading = true;
    refreshing = true;
    let cancelled = false;
    void (async () => {
      try {
        if (problem) {
          if (cancelled || serial !== loadSerial) return;
          commits = [];
          page = {
            generation,
            state: "no_match",
            hasMore: false,
            pageSize: previousPage?.pageSize ?? 100,
            scope: scopeName,
            branches: previousPage?.branches ?? [],
            head: previousPage?.head ?? null,
          };
          listProblem = problem;
          listError = problem;
          selectedOids = [];
          anchorOid = null;
          return;
        }
        const targetCount = untrack(() => restoreCount);
        const result = await pageReads.run(async () => {
          const readPage = (offset: number) => relative
            ? (filters ? api.fileHistory(repo, relative, offset, generation, nextId(), filters) : api.fileHistory(repo, relative, offset, generation, nextId()))
            : (filters ? api.historyPage(repo, q, offset, generation, nextId(), filters) : api.historyPage(repo, q, offset, generation, nextId()));
          const first = await readPage(0);
          let cursor = first;
          const rows = [...first.commits];
          while (rows.length < targetCount && cursor.hasMore && cursor.commits.length > 0) {
            if (cancelled || serial !== loadSerial || opened.summary.path !== repo) return first;
            cursor = await readPage(rows.length);
            if (cursor.generation !== first.generation) throw { code: "stale", generation: cursor.generation };
            rows.push(...cursor.commits);
          }
          return { ...first, commits: rows, hasMore: cursor.hasMore };
        });
        if (cancelled || serial !== loadSerial || opened.summary.path !== repo) return;
        // 只有读取条件真的变了才回到顶部；从改动切回历史属于同一次浏览，滚动位置保留（R3）。
        if (returnPoint) {
          returning = null;
          lastReadSignature = signature;
          scrollTop = returnPoint.top;
          fileScroll = returnPoint.files;
          void tick().then(() => {
            if (cancelled || serial !== loadSerial || repoPath !== repo) return;
            if (list) list.scrollTop = returnPoint.top;
            if (fileListEl) fileListEl.scrollTop = returnPoint.files;
          });
        } else if (signature !== lastReadSignature) {
          lastReadSignature = signature;
          scrollTop = 0;
          if (list) list.scrollTop = 0;
        } else if (list && list.scrollTop !== scrollTop) {
          list.scrollTop = scrollTop;
        }
        restoreCount = 0;
        commits = result.commits;
        page = {
          generation: result.generation,
          state: result.state,
          hasMore: result.hasMore,
          pageSize: result.pageSize,
          scope: result.scope ?? scopeName,
          branches: result.branches ?? [],
          head: result.head ?? null,
        };
        listError = null;
        const ids = new Set(result.commits.map((commit) => commit.oid));
        const jumpTarget = pendingJumpOid;
        const jumpKind = pendingJumpKind;
        const jumpTag = pendingJumpTag;
        if (returnPoint?.selected.length && returnPoint.selected.some((oid) => !ids.has(oid))) {
          selectedOids = returnPoint.selected.filter((oid) => ids.has(oid));
          anchorOid = selectedOids[0] ?? null;
          parentChoice = null;
          manualPath = null;
          multiFocus = null;
          unavailableSignature = signature;
          onNotice?.("原提交在当前历史中不可见，已保留原筛选条件。");
        } else if (jumpTarget) {
          pendingJumpOid = null;
          pendingJumpKind = null;
          pendingJumpTag = null;
          if (ids.has(jumpTarget)) {
            parentJumpNotice = null;
            headJumpNotice = null;
            selectedOids = [jumpTarget];
            anchorOid = jumpTarget;
            parentChoice = null;
            manualPath = null;
            multiFocus = null;
            const jumpIdx = ensureCommitVisible(jumpTarget);
            if (jumpIdx >= 0) {
              reveal(jumpIdx);
            }
          } else if (jumpKind === "head") {
            headJumpNotice = { oid: jumpTarget, hiddenByFilters: hasActiveFilters || Boolean(filePath) };
          } else {
            parentJumpNotice = { oid: jumpTarget, hasFilters: hasActiveFilters || Boolean(filePath) };
          }
        } else if (jumpTag) {
          pendingJumpTag = null;
          const tagged = result.commits.find((commit) =>
            commit.labels?.some((label) => label.kind === "tag" && label.name === jumpTag),
          );
          if (tagged) {
            selectedOids = [tagged.oid];
            anchorOid = tagged.oid;
            parentChoice = null;
            manualPath = null;
            multiFocus = null;
            const tagIdx = ensureCommitVisible(tagged.oid);
            if (tagIdx >= 0) reveal(tagIdx);
          } else {
            const firstOid = result.commits[0]?.oid ?? null;
            selectedOids = firstOid ? [firstOid] : [];
            anchorOid = firstOid;
          }
        } else {
          const previous = selectedOids;
          const kept = previous.filter((oid) => ids.has(oid));
          if (kept.length === 0 && unavailableSignature !== signature) {
            selectedOids = result.commits[0] ? [result.commits[0].oid] : [];
            anchorOid = selectedOids[0] ?? null;
            parentChoice = null;
            manualPath = null;
            multiFocus = null;
          } else if (kept.length !== previous.length) {
            selectedOids = kept;
            if (!anchorOid || !kept.includes(anchorOid)) anchorOid = kept.at(-1) ?? null;
          }
        }
        if (result.generation !== generation) onGeneration(result.generation);
      } catch (error) {
        if (cancelled || serial !== loadSerial || opened.summary.path !== repo) return;
        const failure = normalizeError(error);
        if (failure.code === "cancelled") return;
        if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== generation) {
          onGeneration(failure.generation);
          return;
        }
        if (failure.code === "invalid_regex") {
          commits = [];
          listProblem = failure.message || "正则表达式语法有误，请检查后重试。";
          listError = listProblem;
          return;
        }
        listError = failure.message;
        onFailure(failure);
      } finally {
        if (!cancelled && serial === loadSerial) {
          loading = false;
          refreshing = false;
        }
      }
    })();
    return () => {
      cancelled = true;
      if (serial === loadSerial) refreshing = false;
    };
  });

  $effect(() => {
    const height = viewport;
    const more = page?.hasMore;
    const count = commits.length;
    const visibleCount = displayedCommits.length;
    const slotHeight = rowHeight;
    const host = list;
    void height;
    void more;
    void count;
    void visibleCount;
    void slotHeight;
    void loading;
    void appendStopped;
    if (!active) return;
    untrack(() => maybeAppend(host));
  });

  $effect(() => {
    if (!active || graphOnly) {
      detailLoading = false;
      return;
    }
    const repo = repoPath;
    const generation = readGeneration;
    const oid = selectedOid;
    const parent = parentChoice;
    void detailRetryTick;
    if (!oid) {
      detail = null;
      detailError = null;
      commitDiff = null;
      detailLoading = false;
      return;
    }
    let cancelled = false;
    // 新目标读回前，旧提交的复制、文件菜单和父提交入口不能继续响应。
    if (untrack(() => detail?.commit.oid !== oid || (parent !== null && detail?.selectedParent !== parent))) {
      // 换了提交，文件列表从头看起；detail 已为空时是切仓恢复，保留恢复的位置。
      if (untrack(() => detail)) fileScroll = 0;
      detail = null;
    }
    detailError = null;
    detailLoading = true;
    void (async () => {
      try {
        const result = await detailReads.run(() => api.commitDetail(repo, oid, parent, generation, nextId()));
        if (cancelled || opened.summary.path !== repo || selectedOid !== oid) return;
        detail = result;
        detailError = null;
        if (result.generation !== generation) onGeneration(result.generation);
      } catch (error) {
        if (cancelled || opened.summary.path !== repo) return;
        const failure = normalizeError(error);
        if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== generation) {
          onGeneration(failure.generation);
          return;
        }
        detail = null;
        detailError = failure.message;
        onFailure(failure);
      } finally {
        if (!cancelled) detailLoading = false;
      }
    })();
    return () => {
      cancelled = true;
      detailLoading = false;
    };
  });

  $effect(() => {
    if (!active || graphOnly) {
      commitDiff = null;
      diffLoading = false;
      return;
    }
    const repo = repoPath;
    const generation = readGeneration;
    const current = detail;
    const file = activeFile;
    const parent = parentChoice ?? current?.selectedParent ?? null;
    const detailMatches = current?.commit.oid === selectedOid
      && (parentChoice === null || current?.selectedParent === parentChoice);
    if (!current || !file || !detailMatches || viewMode !== "single") {
      commitDiff = null;
      diffLoading = false;
      return;
    }
    const oid = current.commit.oid;
    const relative = file.path;
    const text = commitAsText === `${oid}:${relative}`;
    const ctx = effectiveContext;
    const alg = effectiveAlgorithm;
    let cancelled = false;
    diffLoading = true;
    diffError = null;
    void (async () => {
      try {
        const result = await diffReads.run(() => readCommitDiff(repo, oid, parent, relative, generation, 0, 0, ctx, text, alg));
        if (cancelled || opened.summary.path !== repo || detail?.commit.oid !== oid || activeFile?.path !== relative) return;
        commitDiff = result;
        if (result.generation !== generation) onGeneration(result.generation);
      } catch (error) {
        if (cancelled || opened.summary.path !== repo) return;
        const failure = normalizeError(error);
        if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== generation) {
          onGeneration(failure.generation);
          return;
        }
        commitDiff = null;
        diffError = failure.message;
        onFailure(failure);
      } finally {
        if (!cancelled) diffLoading = false;
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  /** 净文件清单：两端不变（只是列表刷新）时不重读；两端或代次变化才读。 */
  $effect(() => {
    void multiKey;
    unionFilter = "";
  });

  $effect(() => {
    void multiRetry;
    const key = multiKey;
    const repo = repoPath;
    const generation = readGeneration;
    multiFiles = [];
    multiError = null;
    multiLoading = false;
    if (!active || graphOnly || !key) return;
    const range = untrack(() => multiRange);
    if (!range) return;
    const ticket = ++multiTicket;
    // 只有当前请求边界能改状态：换选择、换仓库、切视图或取消之后，旧票一律作废。
    const owned = () => ticket === multiTicket && opened.summary.path === repo;
    multiLoading = true;
    void (async () => {
      try {
        const result = await multiFileReads.run(() => api.compareFiles(repo, range.base, range.head, generation, nextId()));
        if (!owned()) return;
        multiFiles = result.files;
        // 换了选择但同一个文件仍在净结果里：保持正在读的文件。
        if (!result.files.some((file) => file.path === multiFocus)) multiFocus = result.files[0]?.path ?? null;
        if (result.generation !== generation) onGeneration(result.generation);
      } catch (error) {
        if (!owned()) return;
        const failure = normalizeError(error);
        if (failure.code === "cancelled") return;
        if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== generation) {
          onGeneration(failure.generation);
          return;
        }
        // 读取失败不冒充「没有文件变化」：撤下清单，就地给重读入口。
        multiError = failure.message;
      } finally {
        if (owned()) multiLoading = false;
      }
    })();
    return () => {
      multiTicket += 1;
      multiLoading = false;
    };
  });

  /** 所选文件的净差异：同一对两端、同一份上下文与 Diff 算法偏好。 */
  let multiDiffSerial = 0;
  $effect(() => {
    void multiDiffRetry;
    const key = multiKey;
    const file = unionActive?.path ?? null;
    const ctx = effectiveContext;
    const alg = effectiveAlgorithm;
    const repo = repoPath;
    const generation = readGeneration;
    multiDiffError = null;
    if (!active || graphOnly || !key || !file || multiLoading) {
      if (!key || !file) multiDiff = null;
      multiDiffLoading = false;
      return;
    }
    const range = untrack(() => multiRange);
    if (!range) return;
    const serial = ++multiDiffSerial;
    let cancelled = false;
    multiDiffLoading = true;
    void (async () => {
      try {
        const result = await multiDiffReads.run(() =>
          readCompareDiff(repo, range.base ?? "", range.head, file, generation, 0, 0, ctx, alg),
        );
        if (cancelled || serial !== multiDiffSerial || opened.summary.path !== repo) return;
        multiDiff = result;
        if (result.generation !== generation) onGeneration(result.generation);
      } catch (error) {
        if (cancelled || serial !== multiDiffSerial) return;
        const failure = normalizeError(error);
        if (failure.code === "cancelled") return;
        if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== generation) {
          onGeneration(failure.generation);
          return;
        }
        multiDiff = null;
        multiDiffError = failure.message;
      } finally {
        if (!cancelled && serial === multiDiffSerial) multiDiffLoading = false;
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  async function loadMoreMultiDiff() {
    const current = multiDiff;
    const range = multiRange;
    const file = unionActive?.path ?? null;
    if (!current || !range || !file || current.path !== file) return;
    if (current.offset + current.lines.length >= current.totalLines) return;
    const repo = opened.summary.path;
    const serial = multiDiffSerial;
    const ctx = effectiveContext;
    const alg = effectiveAlgorithm;
    try {
      const result = await readCompareDiff(
        repo, range.base ?? "", range.head, file, opened.generation,
        current.offset + current.lines.length, 400, ctx, alg,
      );
      if (serial !== multiDiffSerial || opened.summary.path !== repo) return;
      multiDiff = {
        ...result,
        offset: current.offset,
        lines: [...current.lines, ...result.lines],
        hunks: mergeHunks(current.hunks, result.hunks, current.lines.length),
        totalLines: result.totalLines,
      };
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== opened.generation) {
        onGeneration(failure.generation);
        return;
      }
      multiDiffError = failure.message;
    }
  }

  /** 多选文件列表里选中一个文件，并把它滚进可见区（目录分组模式下按 unionItems 行索引滚动）。 */
  function focusUnion(path: string) {
    multiFocus = path;
    const index = unionItems.findIndex((item) => item.kind === "file" && item.file.path === path);
    if (index < 0) return;
    unionScroll = scrollIndexIntoView(index, unionScroll, unionViewport, UNION_ROW_HEIGHT);
    if (unionList) unionList.scrollTop = unionScroll;
  }

  function scheduleText() {
    onChangeLocation?.();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      activeQuery = query.trim();
      activeAuthor = author.trim();
      activePath = pathFilter.trim();
      activePickaxe = pickaxe.trim();
    }, HISTORY_SEARCH_DEBOUNCE_MS);
  }

  function chooseAuthor(candidate: (typeof authorSuggestions)[number]): void {
    author = candidate.value;
    activeAuthor = candidate.value;
    authorOpen = false;
    authorActive = 0;
  }

  function onAuthorKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && authorSuggestions.length > 0) {
      event.preventDefault();
      authorOpen = true;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      authorActive = (authorActive + delta + authorSuggestions.length) % authorSuggestions.length;
      void tick().then(() => document.getElementById("history-author-" + authorActive)?.scrollIntoView?.({ block: "nearest" }));
      return;
    }
    if (event.key === "Enter" && authorListOpen) {
      event.preventDefault();
      event.stopPropagation();
      const candidate = authorSuggestions[authorActive];
      if (candidate) chooseAuthor(candidate);
      return;
    }
    if (event.key === "Escape") {
      if (authorOpen) {
        event.preventDefault();
        event.stopPropagation();
        authorOpen = false;
      } else if (author) {
        event.preventDefault();
        event.stopPropagation();
        clearFilter("author");
      }
      return;
    }
    if (event.key === "Tab") authorOpen = false;
  }

  function setScope(value: string) {
    if (value === MULTI_SCOPE) {
      toggleMultiBranchPopover();
      return;
    }
    if (activeExternalRef) {
      activeExternalRef = null;
      pendingJumpTag = null;
      onClearExternalRefFilter?.();
    }
    selectedBranches = [];
    multiBranchLimitNotice = null;
    onChangeLocation?.();
    scope = value;
    activeScope = value;
  }

  function setDay(kind: "since" | "until", value: string) {
    if (kind === "since") {
      sinceDay = value;
      activeSince = value;
    } else {
      untilDay = value;
      activeUntil = value;
    }
  }

  function clearFilter(kind: "query" | ExtraChipKind) {
    if (kind === "branches") {
      clearMultiBranches();
      return;
    }
    if (kind === "query") query = "";
    if (kind === "author") {
      author = "";
      authorOpen = false;
      authorActive = 0;
    }
    if (kind === "path") pathFilter = "";
    if (kind === "since") sinceDay = "";
    if (kind === "until") untilDay = "";
    if (kind === "pickaxe") pickaxe = "";
    if (kind === "grepRegex") grepRegex = false;
    if (kind === "caseSensitive") caseSensitive = false;
    if (kind === "firstParent") firstParent = false;
    if (kind === "noMerges") noMerges = false;
    activeQuery = query.trim();
    activeAuthor = author.trim();
    activePath = pathFilter.trim();
    activeSince = sinceDay;
    activeUntil = untilDay;
    activePickaxe = pickaxe.trim();
  }

  /** 只清作者、日期、路径与深度筛选：保留搜索词与范围，「更多筛选」面板里的一键清除。 */
  function clearAdvancedFilters() {
    author = "";
    authorOpen = false;
    authorActive = 0;
    if (!filePath) pathFilter = "";
    sinceDay = "";
    untilDay = "";
    pickaxe = "";
    pickaxeRegex = false;
    grepRegex = false;
    caseSensitive = false;
    firstParent = false;
    noMerges = false;
    activeAuthor = "";
    activePath = pathFilter.trim();
    activeSince = "";
    activeUntil = "";
    activePickaxe = "";
  }

  /** 无匹配时一次清掉全部筛选，回到可读的当前范围。 */
  function clearAllFilters() {
    query = "";
    author = "";
    authorOpen = false;
    authorActive = 0;
    pathFilter = "";
    sinceDay = "";
    untilDay = "";
    pickaxe = "";
    pickaxeRegex = false;
    grepRegex = false;
    caseSensitive = false;
    firstParent = false;
    noMerges = false;
    activeQuery = "";
    activeAuthor = "";
    activePath = "";
    activeSince = "";
    activeUntil = "";
    activePickaxe = "";
    selectedBranches = [];
    multiBranchLimitNotice = null;
    headJumpNotice = null;
    if (activeExternalRef) {
      activeExternalRef = null;
      pendingJumpTag = null;
      onClearExternalRefFilter?.();
    }
    scope = "current";
    activeScope = "current";
  }

  /** 读取失败后的重试：条件不变时用 retryTick 强制重跑同一次读取，不重复写入。 */
  function retryHistory() {
    if (loading) return;
    retryTick += 1;
  }

  /** 详情读取失败时重读当前选中提交，不改变选择。 */
  function retryDetail() {
    if (detailLoading) return;
    detailRetryTick += 1;
  }

  export function showList() {
    if (!readingOnly) return false;
    focusMode = fromGraph && wideCanvas ? "graph" : "split";
    fromGraph = false;
    return true;
  }

  $effect(() => {
    if (!wideCanvas && focusMode === "graph") focusMode = "split";
  });

  function focusGraph() {
    if (!wideCanvas) return;
    focusMode = graphOnly ? "split" : "graph";
    void focusCurrent();
  }

  async function focusCurrent() {
    await tick();
    if (!active || readingOnly) return;
    if (readingIndex >= 0) reveal(readingIndex);
    list?.focus({ preventScroll: true });
  }

  function readSelection() {
    if (!selectedOids.length || readingOnly) return;
    fromGraph = graphOnly;
    focusMode = "detail";
    void tick().then(() => backButton?.focus({ preventScroll: true }));
  }

  function leaveFocus() {
    if (readingOnly) showList();
    else focusMode = "split";
    void focusCurrent();
  }

  function adjacentCommit(direction: -1 | 1) {
    if (selectedOids.length !== 1 || readingIndex < 0) return;
    const index = readingIndex + direction;
    const next = displayedCommits[index];
    if (!next) return;
    const trigger = document.activeElement;
    singleSelect(next.oid);
    void tick().then(() => {
      if (readingOnly && trigger instanceof HTMLButtonElement && trigger.disabled &&
          (document.activeElement === document.body || document.activeElement === trigger)) {
        backButton?.focus({ preventScroll: true });
      }
    });
    if (index >= displayedCommits.length - 2 && page?.hasMore) void appendOlder();
  }

  export function onReadingKey(event: KeyboardEvent) {
    if (event.defaultPrevented || !active || isImeComposing(event) || isTextEntry(event.target)
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape" && (readingOnly || graphOnly)) {
      if (hasInteractionLayer()) return;
      event.preventDefault();
      event.stopPropagation();
      leaveFocus();
    } else if (readingOnly && (event.target as Element)?.closest?.(".history-reading-bar") &&
        ["ArrowUp", "ArrowDown", "j", "k"].includes(event.key)) {
      event.preventDefault();
      adjacentCommit(event.key === "ArrowUp" || event.key === "k" ? -1 : 1);
    }
  }

  function extendSelection(oid: string) {
    anchorOid ??= selectedOids[0] ?? oid;
    selectionEdge = oid;
    selectedOids = commitSelectionRange(displayedCommits.map((commit) => commit.oid), anchorOid, oid);
  }

  function singleSelect(oid: string) {
    selectionEdge = null;
    if (selectedOid !== oid) onChangeLocation?.();
    if (selectedOids.length === 1 && selectedOids[0] === oid) {
      anchorOid = oid;
      return;
    }
    anchorOid = oid;
    selectedOids = [oid];
    parentChoice = null;
    manualPath = null;
    multiFocus = null;
    fileFilter = "";
    bodyOpen = false;
  }

  function clickCommit(event: MouseEvent, oid: string) {
    if (event.shiftKey) {
      extendSelection(oid);
    } else if (event.metaKey || event.ctrlKey) {
      selectionEdge = null;
      const next = toggleCommitSelection(selectedOids, oid);
      if (next === selectedOids) return;
      anchorOid = next.includes(oid) ? oid : next.at(-1) ?? null;
      selectedOids = next;
    } else {
      singleSelect(oid);
    }
    list?.focus({ preventScroll: true });
  }

  function maybeAppend(host: HTMLElement | null) {
    if (!host || !page || readingOnly) return;
    const contentHeight = host.scrollHeight > 0 ? host.scrollHeight : displayedCommits.length * rowHeight;
    if (shouldAppendHistory(host.scrollTop, host.clientHeight, contentHeight, page.hasMore, loading || appendStopped)) {
      void appendOlder();
    }
  }

  async function appendOlder() {
    if (!page?.hasMore || loading || appendStopped || !active) return;
    const serial = loadSerial;
    const repo = repoPath;
    const generation = readGeneration;
    const relative = filePath;
    const offset = commits.length;
    const filters = historyFilters(Boolean(relative));
    const q = activeQuery;
    loading = true;
    try {
      const result = await (relative
        ? (filters
          ? api.fileHistory(repo, relative, offset, generation, nextId(), filters)
          : api.fileHistory(repo, relative, offset, generation, nextId()))
        : (filters
          ? api.historyPage(repo, q, offset, generation, nextId(), filters)
          : api.historyPage(repo, q, offset, generation, nextId())));
      if (serial !== loadSerial || opened.summary.path !== repo) return;
      const seen = new Set(commits.map((commit) => commit.oid));
      const extra = result.commits.filter((commit) => !seen.has(commit.oid));
      if (extra.length === 0) {
        const message = "还有更早的提交，但这一页没有读到。";
        appendError = message;
        appendStopped = true;
        onFailure({ code: "history_incomplete", message });
      } else {
        commits = [...commits, ...extra];
        page = {
          generation: result.generation,
          state: result.state,
          hasMore: result.hasMore,
          pageSize: result.pageSize,
          scope: result.scope ?? page.scope,
          branches: result.branches ?? page.branches,
          head: result.head ?? page.head,
        };
        appendError = null;
      }
      if (result.generation !== generation) onGeneration(result.generation);
    } catch (error) {
      if (serial !== loadSerial || opened.summary.path !== repo) return;
      const failure = normalizeError(error);
      if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== generation) {
        onGeneration(failure.generation);
        return;
      }
      appendError = failure.message;
      appendStopped = true;
      onFailure(failure);
    } finally {
      if (serial === loadSerial) loading = false;
    }
  }

  function backToNewest() {
    scrollTop = 0;
    if (list) list.scrollTop = 0;
  }

  function chooseFile(path: string) {
    if (viewMode === "multi") multiFocus = path;
    else manualPath = path;
  }

  /** 单文件与全部文件之间切换时带上当前文件，列表高亮和差异位置都不丢。 */
  function useMode(next: "single" | "multi") {
    if (next === viewMode) return;
    if (next === "multi") multiFocus = activeFile?.path ?? null;
    else if (multiFocus) manualPath = multiFocus;
    viewMode = next;
  }

  function openDirectory(path: string) {
    if (fileViewMode === "tree" && collapsedTreeDirs.size > 0) {
      let changed = false;
      const next = new Set(collapsedTreeDirs);
      for (const dirKey of collapsedTreeDirs) {
        if (path.startsWith(`${dirKey}/`)) {
          next.delete(dirKey);
          changed = true;
        }
      }
      if (changed) collapsedTreeDirs = next;
    }
  }

  function goToFile(path: string) {
    focusedFileDirKey = null;
    chooseFile(path);
    openDirectory(path);
    const index = fileItems.findIndex((item) => item.kind === "file" && item.file.path === path);
    if (index < 0) return;
    scrollFileItemIndex(index);
  }

  let revealedFileQuery = "";
  $effect(() => {
    const needle = fileFilter.trim();
    const mode = fileViewMode;
    const first = filteredFiles[0]?.path ?? "";
    const token = `${mode}:${needle}:${first}`;
    if (mode === "flat" || !needle || !first || token === revealedFileQuery) return;
    revealedFileQuery = token;
    openDirectory(first);
    queueMicrotask(() => goToFile(first));
  });

  function reveal(index: number) {
    const height = viewport > 0 ? viewport : (list?.clientHeight ?? 0);
    const next = scrollIndexIntoView(index, scrollTop, height, rowHeight);
    scrollTop = next;
    if (list) list.scrollTop = next;
  }

  /** 搜索框和提交列表是同一套选择：回车确认当前或第一条，向下把焦点交进列表。 */
  function onSearchKey(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      clearFilter("query");
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowDown" && event.key !== "Enter") return;
    if (displayedCommits.length === 0) return;
    event.preventDefault();
    const current = displayedCommits.findIndex((commit) => commit.oid === (anchorOid ?? selectedOids[0] ?? null));
    const next = event.key === "Enter" || current < 0
      ? displayedCommits[current >= 0 ? current : 0]
      : current < displayedCommits.length - 1
        ? displayedCommits[current + 1]
        : null;
    if (next) {
      reveal(displayedCommits.indexOf(next));
      singleSelect(next.oid);
    }
    list?.focus({ preventScroll: true });
  }

  function onListKey(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event)) return;
    const current = readingIndex;
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
      if (event.key === "Enter" && current >= 0) {
        event.preventDefault();
        readSelection();
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        document.getElementById("history-search")?.focus();
        return;
      }
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      if (displayedCommits.length === 0) return;
      selectionEdge = null;
      selectedOids = displayedCommits.map((commit) => commit.oid);
      anchorOid ??= displayedCommits[0]?.oid ?? null;
      return;
    }
    if (isContextKey(event) && current >= 0) {
      event.preventDefault();
      const row = (event.currentTarget as HTMLElement).querySelector('.history-row[aria-selected="true"]');
      const commit = displayedCommits[current];
      if (commit) commitMenu(commit, row ? pointFor(row) : { x: 160, y: 160 });
      return;
    }
    if (wideCanvas && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && current >= 0) {
      const commit = displayedCommits[current];
      if (commit && collapsibleMergeCounts.has(commit.oid)) {
        const isCollapsed = collapsedMergeMap.has(commit.oid);
        if (event.key === "ArrowLeft" && !isCollapsed) {
          event.preventDefault();
          toggleMergeCollapse(commit.oid);
          return;
        }
        if (event.key === "ArrowRight" && isCollapsed) {
          event.preventDefault();
          toggleMergeCollapse(commit.oid);
          return;
        }
      }
    }
    if (event.key === "PageDown" || event.key === "PageUp") {
      // 翻页也移动选择：只滚内容不移动当前项，键盘浏览时看不出自己停在哪一条。
      if (displayedCommits.length === 0) return;
      event.preventDefault();
      const height = viewport > 0 ? viewport : (list?.clientHeight ?? rowHeight);
      const step = Math.max(1, Math.floor(height / rowHeight));
      const from = current >= 0 ? current : 0;
      const next = Math.max(0, Math.min(displayedCommits.length - 1, from + (event.key === "PageDown" ? step : -step)));
      reveal(next);
      const target = displayedCommits[next];
      if (!target) return;
      if (event.shiftKey) extendSelection(target.oid);
      else singleSelect(target.oid);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if ((event.key === "ArrowUp" || event.key === "k") && !event.shiftKey && current === 0) {
      event.preventDefault();
      document.getElementById("history-search")?.focus();
      return;
    }
    const move = nextIndex(current, event.key, displayedCommits.length);
    if (move === null) return;
    event.preventDefault();
    reveal(move);
    const commit = displayedCommits[move];
    if (!commit) return;
    if (event.shiftKey) extendSelection(commit.oid);
    else singleSelect(commit.oid);
  }

  async function loadMoreDiff() {
    const current = commitDiff;
    const file = activeFile;
    const currentDetail = detail;
    if (!current || !file || !currentDetail || disabled) return;
    if (current.offset + current.lines.length >= current.totalLines) return;
    const repo = opened.summary.path;
    const parent = parentChoice ?? currentDetail.selectedParent;
    try {
      const result = await readCommitDiff(
        repo,
        currentDetail.commit.oid,
        parent,
        file.path,
        opened.generation,
        current.offset + current.lines.length,
        400,
        effectiveContext,
        commitAsText === `${currentDetail.commit.oid}:${file.path}`,
        effectiveAlgorithm,
      );
      if (opened.summary.path !== repo || activeFile?.path !== file.path) return;
      const base = current.lines.length;
      commitDiff = {
        ...result,
        offset: current.offset,
        lines: [...current.lines, ...result.lines],
        hunks: mergeHunks(current.hunks, result.hunks, base),
        totalLines: result.totalLines,
      };
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== opened.generation) {
        onGeneration(failure.generation);
        return;
      }
      diffError = failure.message;
      onFailure(failure);
    }
  }

  function mergeHunks(current: DiffHunk[], extra: DiffHunk[], base: number): DiffHunk[] {
    const merged = new Map(current.map((hunk) => [hunk.index, hunk]));
    for (const hunk of extra) {
      if (!merged.has(hunk.index)) merged.set(hunk.index, { ...hunk, startLine: hunk.startLine + base });
    }
    return [...merged.values()];
  }

  let copiedOid = $state<string | null>(null);
  let parentJumpNotice = $state<{ oid: string; hasFilters: boolean } | null>(null);
  let headJumpNotice = $state<{ oid: string; hiddenByFilters: boolean } | null>(null);
  let pendingJumpOid = $state<string | null>(null);
  let pendingJumpKind = $state<"parent" | "head" | "reveal" | null>(null);

  /** R6：一键定位到 HEAD 的目标 OID 与禁用态推导（空仓库 / unborn HEAD 置灰并说明原因）。 */
  let headTargetOid = $derived.by<string | null>(() => {
    if (opened.snapshot.branch.unborn) return null;
    if (opened.snapshot.branch.headOid) return opened.snapshot.branch.headOid;
    if (page?.head && /^[0-9a-f]{40,64}$/i.test(page.head)) return page.head;
    return null;
  });
  let jumpHeadDisabledReason = $derived(headTargetOid ? null : "当前仓库还没有提交");
  let jumpHeadShortcut = $derived(effectiveShortcutLabel("history.jumpHead"));
  /** 已加载列表中明确带有 HEAD/current 引用标记的提交（兼容快照与列表异步微差或 mock）。 */
  let labeledHeadOid = $derived(
    commits.find((commit) => commit.labels?.some((label) => label.kind === "head" || label.current))?.oid ?? null,
  );
  let isHeadSelected = $derived.by(() => {
    if (!selectedOid) return false;
    if (headTargetOid && selectedOid === headTargetOid) return true;
    if (labeledHeadOid && selectedOid === labeledHeadOid) return true;
    return false;
  });
  let showLocateHead = $derived(
    commits.length > 0 &&
      Boolean(headTargetOid || labeledHeadOid) &&
      (!isHeadSelected || !atNewest),
  );

  export function jumpToHead(record = true) {
    const targetOid =
      headTargetOid && commits.some((commit) => commit.oid === headTargetOid)
        ? headTargetOid
        : labeledHeadOid ?? headTargetOid;
    if (!targetOid) return;
    showList();
    headJumpNotice = null;
    const exists = commits.some((commit) => commit.oid === targetOid);
    if (record && targetOid !== selectedOid && (exists || loading || page === null)) onBeforeJump?.();
    if (exists) {
      const idx = ensureCommitVisible(targetOid);
      singleSelect(targetOid);
      if (idx >= 0) reveal(idx);
      list?.focus({ preventScroll: true });
      return;
    }
    if (loading || page === null) {
      pendingJumpOid = targetOid;
      pendingJumpKind = "head";
      return;
    }
    const hiddenByFilters = Boolean(
      hasActiveFilters ||
        filePath ||
        selectedBranches.length > 0 ||
        query.trim() ||
        author.trim() ||
        pathFilter.trim() ||
        sinceDay ||
        untilDay ||
        pickaxe.trim(),
    );
    headJumpNotice = { oid: targetOid, hiddenByFilters };
  }

  function clearFiltersAndJumpToHead() {
    onBeforeJump?.();
    const target = headJumpNotice?.oid ?? headTargetOid;
    headJumpNotice = null;
    if (!target) return;
    pendingJumpOid = target;
    pendingJumpKind = "head";
    parentJumpNotice = null;
    if (filePath) onClearFile();
    clearAllFilters();
    retryTick += 1;
  }

  let lastJumpHeadRequest = 0;
  $effect(() => {
    const req = jumpHeadRequest;
    if (!req) {
      lastJumpHeadRequest = 0;
      return;
    }
    if (req === lastJumpHeadRequest) return;
    untrack(() => {
      lastJumpHeadRequest = req;
      jumpToHead(false);
    });
  });

  $effect(() => {
    void selectedOid;
    parentJumpNotice = null;
    if (headJumpNotice && selectedOid === headJumpNotice.oid) headJumpNotice = null;
  });

  function jumpToParent(oid: string) {
    parentJumpNotice = null;
    if (commits.some((commit) => commit.oid === oid)) {
      const idx = ensureCommitVisible(oid);
      if (oid !== selectedOid) onBeforeJump?.();
      singleSelect(oid);
      if (idx >= 0 && list) {
        const nextTop = scrollIndexIntoView(idx, list.scrollTop, viewport || list.clientHeight, rowHeight);
        list.scrollTop = nextTop;
        scrollTop = nextTop;
      }
      return;
    }
    parentJumpNotice = { oid, hasFilters: hasActiveFilters || Boolean(filePath) };
  }

  function clearFiltersAndLocateParent(oid: string) {
    onBeforeJump?.();
    pendingJumpOid = oid;
    pendingJumpKind = "parent";
    parentJumpNotice = null;
    if (filePath) onClearFile();
    clearAllFilters();
    retryTick += 1;
  }

  let lastRevealSerial = 0;
  $effect(() => {
    const request = revealRequest;
    if (!request || request.serial === lastRevealSerial) return;
    untrack(() => {
      lastRevealSerial = request.serial;
      showList();
      pendingJumpOid = request.oid;
      pendingJumpKind = "reveal";
      parentJumpNotice = null;
      headJumpNotice = null;
      if (filePath) onClearFile();
      clearAllFilters();
      // 浏览条件可能本来就没变：强制重读一次，由读取结果按 pendingJumpOid 精确选中。
      retryTick += 1;
    });
  });

  function locateParentByHash(oid: string) {
    onBeforeJump?.();
    pendingJumpOid = oid;
    pendingJumpKind = "parent";
    parentJumpNotice = null;
    query = shortOid(oid);
    activeQuery = shortOid(oid);
  }

  async function copyOid(oid: string) {
    try {
      await navigator.clipboard.writeText(oid);
      copiedOid = oid;
      setTimeout(() => {
        if (copiedOid === oid) copiedOid = null;
      }, 1500);
    } catch {
      copiedOid = null;
    }
  }

  /** 哈希芯片旁的复制格式菜单：贴着按钮下沿展开，复制结果走统一的通知。 */
  function copyFormatsMenu(oid: string, summary: string, body: string, anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const short = shortOid(oid);
    const entries: ContextMenuEntry[] = [
      { id: "copy-hash", label: "复制提交哈希", icon: "copy", run: () => void copyText(oid, `提交哈希 ${short}`) },
      { id: "copy-short", label: `复制短哈希（${short}）`, icon: "copy", run: () => void copyText(short, `短哈希 ${short}`) },
      { id: "copy-short-summary", label: "复制短哈希与摘要", icon: "copy", run: () => void copyText(`${short} ${summary}`.trim(), "短哈希与摘要") },
      {
        id: "copy-message",
        label: body ? "复制完整提交说明" : "复制提交说明",
        icon: "copy",
        run: () => void copyText([summary, body].filter(Boolean).join("\n\n"), body ? "完整提交说明" : "提交说明"),
      },
    ];
    menu = { x: rect.left, y: rect.bottom + 4, entries, label: `复制提交 ${short}` };
  }

  /** R6：储藏父提交徽标（纯只读增强，完全隔离于 commits[] 索引）。 */
  let loadedStashes = $state.raw<StashRecord[]>([]);
  $effect(() => {
    if (stashRecords !== undefined) return;
    if (!active || typeof api.stashState !== "function") return;
    const repo = repoPath;
    const gen = readGeneration;
    let cancelled = false;
    void (async () => {
      try {
        const result = await api.stashState(repo, false, gen, nextId());
        if (cancelled || repoPath !== repo) return;
        loadedStashes = result && Array.isArray(result.records) ? result.records : [];
      } catch {
        // R6：储藏读取失败静默降级，不阻塞历史主列表渲染。
        if (!cancelled && repoPath === repo) loadedStashes = [];
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  let effectiveStashes = $derived(stashRecords ?? loadedStashes);
  let stashesByParent = $derived.by(() => {
    const map = new Map<string, StashRecord[]>();
    for (const record of effectiveStashes) {
      if (!record.parentOid) continue;
      const bucket = map.get(record.parentOid);
      if (bucket) bucket.push(record);
      else map.set(record.parentOid, [record]);
    }
    return map;
  });

  /** 历史工具栏的「更多」菜单：定位到 HEAD 及低频的仓库级入口（快捷撤销、二分排查、操作记录）。 */
  function openToolsMenu(trigger: HTMLElement) {
    const rect = trigger.getBoundingClientRect();
    const headEntries: ContextMenuEntry[] = [
      {
        id: "jump-head",
        label: "定位到 HEAD",
        icon: "bisect" as const,
        shortcut: jumpHeadShortcut || undefined,
        disabledReason: jumpHeadDisabledReason ?? undefined,
        run: () => jumpToHead(),
      },
    ];
    const repoEntries: ContextMenuEntry[] = [
      ...(onQuickUndo
        ? [
            {
              id: "quick-undo",
              label: "撤销上一步操作…",
              icon: "undo" as const,
              disabledReason: writeReason(),
              run: () => onQuickUndo?.(),
            } satisfies ContextMenuEntry,
          ]
        : []),
      ...(onStartBisect
        ? [
            {
              id: "bisect",
              label: bisectState?.active ? "查看二分排查进度…" : "开始二分排查…",
              icon: "bisect" as const,
              disabledReason: bisectState?.active ? undefined : bisectStartReason(),
              run: () => onStartBisect?.(null),
            } satisfies ContextMenuEntry,
          ]
        : []),
      ...(onOpenReflog
        ? [{ id: "reflog", label: "操作记录…", icon: "history" as const, run: () => onOpenReflog?.() } satisfies ContextMenuEntry]
        : []),
    ];
    const entries: ContextMenuEntry[] = repoEntries.length > 0 ? [...headEntries, { separator: true }, ...repoEntries] : headEntries;
    menu = { x: rect.left, y: rect.bottom + 4, entries, label: "历史工具" };
  }

  function openUnionCompareMenu(trigger: HTMLElement) {
    if (!multiRange?.base) return;
    const baseOid = multiRange.base;
    const headOid = multiRange.head;
    const rect = trigger.getBoundingClientRect();
    const entries: ContextMenuEntry[] = [
      ...(onCompareCommits
        ? [{
            id: "open-compare-modal",
            label: "在独立对比弹窗中打开…",
            icon: "git-compare" as const,
            run: () =>
              onCompareCommits?.(
                { kind: "commit", name: shortOid(baseOid), oid: baseOid },
                { kind: "commit", name: shortOid(headOid), oid: headOid },
              ),
          } satisfies ContextMenuEntry]
        : []),
      ...(onOpenLocalReview
        ? [{
            id: "open-local-review",
            label: "在审阅工作台打开此范围…",
            icon: "eye" as const,
            run: () =>
              onOpenLocalReview?.(
                { kind: "commit", name: shortOid(baseOid), oid: baseOid },
                { kind: "commit", name: shortOid(headOid), oid: headOid },
              ),
          } satisfies ContextMenuEntry]
        : []),
    ];
    if (entries.length === 0) return;
    menu = { x: rect.left, y: rect.bottom + 4, entries, label: "更多对比操作" };
  }


  function fileTitle(file: { path: string; originalPath: string | null }): string {
    return file.originalPath ? `${file.originalPath} → ${file.path}` : file.path;
  }
</script>

{#snippet filesResizer()}
  <PaneResizer
    value={filesShown}
    saved={filesWidth}
    label="调整变更文件栏宽度"
    fit={(width) => fitFilesWidth(width, splitWidth)}
    onResize={(width) => (filesWidth = width)}
    onCommit={saveFilesWidth}
    reset={DEFAULT_FILES_WIDTH}
  />
{/snippet}

{#snippet lineTotal(totals: CommitLineTotals, subject: string, failed = 0)}
  {@const label = commitLineTotalLabel(totals, subject, failed)}
  <span class="diff-stats commit-line-total" title={label} aria-label={label}>
    <span class="plus">+{totals.additions}</span>
    <span class="minus">−{totals.deletions}</span>
  </span>
{/snippet}

{#snippet externalRefChip()}
  {#if activeExternalRef}
    <span
      class="history-external-ref-chip"
      data-history-external-ref={activeExternalRef.name}
      data-history-external-ref-kind={activeExternalRef.kind}
      title={`当前按${externalRefLabel(activeExternalRef)}聚焦历史`}
    >
      <Icon name={externalRefIcon(activeExternalRef)} size={12} />
      <span class="truncate">{externalRefLabel(activeExternalRef)}</span>
      <button
        type="button"
        class="history-external-ref-clear"
        data-history-clear-external-ref
        aria-label={`清除${externalRefLabel(activeExternalRef)}筛选`}
        title="清除引用聚焦筛选，回到当前分支"
        onclick={() => clearExternalRefFilter(true)}
      >
        <Icon name="x" size={11} />
      </button>
    </span>
  {/if}
{/snippet}

{#snippet historyMoreFiltersAndChips()}
  {#if moreFilters && filterAnchor}
    {@const dateError = dateProblem()}
    <div
      class="history-more-filters" id="history-more-filters" role="dialog" aria-label="筛选历史" tabindex="-1"
      use:floatingPanel={{ anchor: filterAnchor, width: filePath ? 380 : 718, maxHeight: 480,
        align: wideCanvas ? "end" : "start", initialFocus: "panel", onClose: closeFilters }}
    >
      <header class="history-filter-header">
        <strong>筛选历史</strong>
        <span role="status">{dateError ? "请修正日期" : searchBusy || loading ? "正在筛选…" : listError ? "读取失败" : displayedCommits.length + (page?.hasMore ? "+" : "") + " 条提交"}</span>
        <button type="button" class="icon-btn sm" aria-label="关闭历史筛选" title="关闭筛选 · Esc" onclick={() => closeFilters(true)}><Icon name="x" size={14} /></button>
      </header>
      <div class="history-filter-grid" class:single={!!filePath}>
      <div class="history-filter-section" role="group" aria-label="基础筛选">
        <div class="history-filter-section-title">基础筛选</div>
        <div class="history-filter-field">
          <label for="history-author">作者 <span>姓名或邮箱</span></label>
          <div
            class="history-author-combobox"
            onfocusout={(event) => {
              if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) authorOpen = false;
            }}
          >
            <div class="field sm" class:open={authorListOpen}>
              <Icon name="user" size={14} />
              <input
                id="history-author"
                role="combobox"
                aria-label="作者"
                aria-autocomplete="list"
                aria-expanded={authorListOpen}
                aria-controls="history-author-suggestions"
                aria-activedescendant={authorListOpen ? `history-author-${authorActive}` : undefined}
                placeholder="输入姓名或邮箱"
                autocomplete="off"
                spellcheck="false"
                value={author}
                onfocus={() => {
                  authorOpen = true;
                  authorActive = 0;
                }}
                onkeydown={onAuthorKey}
                oninput={(event) => {
                  author = event.currentTarget.value;
                  authorActive = 0;
                  authorOpen = true;
                  scheduleText();
                }}
              />
              {#if author}
                <button type="button" class="field-clear" aria-label="清除作者" onclick={() => clearFilter("author")}><Icon name="x" size={12} /></button>
              {/if}
            </div>
            {#if authorListOpen}
              <div class="history-author-suggestions" id="history-author-suggestions" role="listbox" aria-label="作者建议">
                {#each authorSuggestions as candidate, index (`${candidate.name}\0${candidate.email}`)}
                  <button
                    type="button"
                    id={`history-author-${index}`}
                    role="option"
                    aria-selected={index === authorActive}
                    onmousedown={(event) => event.preventDefault()}
                    onclick={() => chooseAuthor(candidate)}
                  >
                    <span class="avatar" style={`--hue:${hueOf(candidate.name || candidate.email)}`} aria-hidden="true">{initialOf(candidate.name || candidate.email)}</span>
                    <span class="author-suggestion-text">
                      <strong>{candidate.name || candidate.email}</strong>
                      {#if candidate.name && candidate.email}<span>{candidate.email}</span>{/if}
                    </span>
                  </button>
                {/each}
                <p>来自已加载的提交</p>
              </div>
            {/if}
          </div>
        </div>
        <!-- 组级状态覆盖程序化反向区间；两个原生输入也分别关联同一错误。 -->
        <!-- svelte-ignore a11y_role_supports_aria_props -->
        <div
          class="history-date-range"
          role="group"
          aria-label="起止日期"
          aria-invalid={Boolean(dateError)}
          aria-describedby={dateError ? "history-date-problem" : undefined}
        >
          <div class="history-filter-row">
            <div class="history-date-field">
              <label for="history-since-day">开始日期</label>
              <div class="history-date-control">
                <input
                  id="history-since-day"
                  class="input"
                  type="date"
                  aria-label="开始日期"
                  aria-invalid={Boolean(dateError)}
                  aria-describedby={dateError ? "history-date-problem" : undefined}
                  max={untilDay || undefined}
                  value={sinceDay}
                  oninput={(event) => setDay("since", event.currentTarget.value)}
                />
                {#if sinceDay}
                  <button type="button" class="history-date-clear" aria-label="清除开始日期" title="清除开始日期" onclick={() => clearFilter("since")}><Icon name="x" size={12} /></button>
                {/if}
              </div>
            </div>
            <span class="history-date-separator" aria-hidden="true">至</span>
            <div class="history-date-field">
              <label for="history-until-day">结束日期</label>
              <div class="history-date-control">
                <input
                  id="history-until-day"
                  class="input"
                  type="date"
                  aria-label="结束日期"
                  aria-invalid={Boolean(dateError)}
                  aria-describedby={dateError ? "history-date-problem" : undefined}
                  min={sinceDay || undefined}
                  value={untilDay}
                  oninput={(event) => setDay("until", event.currentTarget.value)}
                />
                {#if untilDay}
                  <button type="button" class="history-date-clear" aria-label="清除结束日期" title="清除结束日期" onclick={() => clearFilter("until")}><Icon name="x" size={12} /></button>
                {/if}
              </div>
            </div>
          </div>
          {#if dateError}
            <p class="history-date-problem" id="history-date-problem" role="alert"><Icon name="alert-circle" size={13} />{dateError}</p>
          {/if}
        </div>
        <div class="history-filter-field">
          <label for="history-path">路径 <span>仓库相对路径</span></label>
          <div class="field sm">
            <Icon name="folder" size={14} />
            <input
              id="history-path"
              aria-label="路径"
              placeholder="例如 src/lib"
              autocomplete="off"
              spellcheck="false"
              value={filePath ?? pathFilter}
              disabled={Boolean(filePath)}
              title={filePath ? "文件历史的路径不能改" : undefined}
              onkeydown={(event) => {
                if (!filePath && event.key === "Escape" && !isImeComposing(event) && pathFilter) {
                  event.preventDefault();
                  event.stopPropagation();
                  clearFilter("path");
                }
              }}
              oninput={(event) => {
                if (filePath) return;
                pathFilter = event.currentTarget.value;
                scheduleText();
              }}
            />
            {#if !filePath && pathFilter}
              <button type="button" class="field-clear" aria-label="清除路径" onclick={() => clearFilter("path")}><Icon name="x" size={12} /></button>
            {/if}
          </div>
        </div>
      </div>
      {#if !filePath}
        <div class="history-filter-section" role="group" aria-label="代码与拓扑筛选">
          <div class="history-filter-section-title">代码与拓扑筛选</div>
          <div class="history-filter-field">
            <label for="history-pickaxe">代码改动检索 <span>{pickaxeRegex ? "正则表达式" : "精确文本"}</span></label>
            <div class="history-pickaxe-row">
              <div class="field sm">
                <Icon name="search" size={14} />
                <input
                  id="history-pickaxe"
                  aria-label="代码改动检索"
                  placeholder={pickaxeRegex ? "按正则检索增删代码" : "按精确文本检索增删代码"}
                  autocomplete="off"
                  spellcheck="false"
                  value={pickaxe}
                  onkeydown={(event) => {
                    if (event.key === "Escape" && !isImeComposing(event) && pickaxe) {
                      event.preventDefault();
                      event.stopPropagation();
                      clearFilter("pickaxe");
                    }
                  }}
                  oninput={(event) => {
                    pickaxe = event.currentTarget.value;
                    scheduleText();
                  }}
                />
                {#if pickaxe}
                  <button type="button" class="field-clear" aria-label="清除代码改动检索" onclick={() => clearFilter("pickaxe")}><Icon name="x" size={12} /></button>
                {/if}
              </div>
              <div class="segmented" role="group" aria-label="代码检索模式">
                <button type="button" aria-pressed={!pickaxeRegex} data-pickaxe-mode="S" title="精确文本匹配（git log -S）" onclick={() => (pickaxeRegex = false)}>精确文本</button>
                <button type="button" aria-pressed={pickaxeRegex} data-pickaxe-mode="G" title="正则表达式匹配（git log -G）" onclick={() => (pickaxeRegex = true)}>正则</button>
              </div>
            </div>
          </div>
          <div class="history-filter-toggles" role="group" aria-label="匹配与拓扑选项">
            <label class="history-opt-check" title="按正则表达式匹配提交说明（--extended-regexp）">
              <input class="checkbox" type="checkbox" data-history-grep-regex bind:checked={grepRegex} />
              <span>说明正则</span>
            </label>
            <label class="history-opt-check" title="检索提交说明与代码改动时区分大小写">
              <input class="checkbox" type="checkbox" data-history-case-sensitive bind:checked={caseSensitive} />
              <span>区分大小写</span>
            </label>
            <label class="history-opt-check" title="仅沿主线第一父提交追踪（--first-parent）">
              <input class="checkbox" type="checkbox" data-history-first-parent bind:checked={firstParent} />
              <span>仅第一父提交</span>
            </label>
            <label class="history-opt-check" title="隐藏合并提交（--no-merges）">
              <input class="checkbox" type="checkbox" data-history-no-merges bind:checked={noMerges} />
              <span>隐藏合并提交</span>
            </label>
          </div>
        </div>
      {/if}
      </div>
      <div class="history-filter-actions">
        {#if advancedCount > 0}
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            title="清除作者、日期、路径与代码及拓扑筛选"
            onclick={clearAdvancedFilters}
          >
            <Icon name="x" size={12} />清除全部筛选条件
          </button>
        {:else}
          <span>修改后自动筛选</span>
        {/if}
        <button type="button" class="btn btn-primary btn-sm" disabled={!!dateError} title={dateError || "返回提交列表"} onclick={filterResults}>查看结果</button>
      </div>
    </div>
  {:else if filterChips.length > 0}
    <ul class="history-filter-chips" aria-label="生效的筛选条件">
      {#each filterChips as chip (chip.kind)}
        <li class="history-filter-chip" title={chip.title} data-history-chip={chip.kind}>
          <Icon name={chip.kind === "branches" ? "layers" : chip.kind === "author" ? "user" : chip.kind === "path" ? "folder" : "history"} size={11} />
          <span class="truncate">{chip.label}</span>
          <button type="button" aria-label={`清除${chip.title}`} onclick={() => clearFilter(chip.kind)}><Icon name="x" size={10} /></button>
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

{#snippet historyListNotices()}
  {#if headJumpNotice}
    <div class="infobar info history-head-notice" role="status" data-history-head-notice>
      <Icon name="info" size={14} />
      <span class="infobar-text">
        {#if headJumpNotice.hiddenByFilters}
          当前 HEAD 被筛选条件隐藏
        {:else}
          当前 HEAD（<code>{shortOid(headJumpNotice.oid)}</code>）不在已加载列表中
        {/if}
      </span>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        data-history-head-clear-jump
        onclick={clearFiltersAndJumpToHead}
      >
        {headJumpNotice.hiddenByFilters ? "清除筛选并定位 HEAD" : "重新加载并定位 HEAD"}
      </button>
      <button
        type="button"
        class="icon-btn sm"
        aria-label="关闭 HEAD 定位提示"
        onclick={() => (headJumpNotice = null)}
      ><Icon name="x" size={12} /></button>
    </div>
  {/if}
  {#if listError && !refreshing && commits.length > 0}
    <div class="infobar error" role="alert">
      <Icon name="alert-circle" size={15} />
      <span class="infobar-text">{listError}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={retryHistory}>重新读取</button>
    </div>
    {#if showConditions}<p class="history-conditions">{conditionText}</p>{/if}
  {/if}
  {#if appendError}
    <div class="infobar error" role="alert"><Icon name="alert-circle" size={15} /><span class="infobar-text">{appendError}已显示的提交仍保留。</span></div>
  {/if}
{/snippet}

{#snippet historyCommitList()}
  <div
    class="history-list"
    class:with-graph={graphOn}
    class:wide-table={wideCanvas}
    role="listbox"
    aria-label={filePath ? "文件历史" : "提交历史"}
    tabindex="0"
    aria-activedescendant={activeDescendant}
    bind:this={list}
    bind:clientHeight={viewport}
    bind:clientWidth={listClientWidth}
    aria-multiselectable="true"
    onscroll={(event) => {
      scrollTop = event.currentTarget.scrollTop;
      maybeAppend(event.currentTarget);
    }}
    onkeydown={onListKey}
  >
    {#if (loading && !page) || (refreshing && commits.length === 0)}
      <div class="empty" role="status" aria-busy="true"><span class="empty-icon"><span class="spinner"></span></span><strong>{page ? "正在重新读取历史" : "正在读取历史"}</strong></div>
    {:else if listError && !refreshing && commits.length === 0 && listProblem}
      <div class="empty" role="status" data-history-problem>
        <span class="empty-icon warn"><Icon name="filter" size={22} /></span>
        <strong>筛选条件无效，未读取历史。</strong>
        <p>{listProblem}</p>
        {#if showConditions}<p class="history-conditions">{conditionText}</p>{/if}
        <button type="button" class="btn btn-secondary btn-sm" onclick={clearAllFilters}>清除筛选条件</button>
      </div>
    {:else if listError && !refreshing && commits.length === 0}
      <div class="empty" role="status" data-history-error>
        <span class="empty-icon err"><Icon name="alert-circle" size={22} /></span>
        <strong>历史没有读取成功。</strong>
        <p>{listError}</p>
        {#if showConditions}<p class="history-conditions">{conditionText}</p>{/if}
        <button type="button" class="btn btn-secondary btn-sm" onclick={retryHistory}>重新读取</button>
        {#if hasActiveFilters}<button type="button" class="btn btn-ghost btn-sm" onclick={clearAllFilters}>清除筛选条件</button>{/if}
      </div>
    {:else if statusText}
      <div class="empty" role="status">
        <span class="empty-icon"><Icon name={page?.state === "no_match" ? "search" : page?.state === "no_file_history" ? "file" : page?.state === "empty_branch" ? "branch" : "commit"} size={22} /></span>
        <strong>{statusText}</strong>
        {#if showConditions}<p class="history-conditions">{conditionText}</p>{/if}
        {#if filePath && page?.state === "no_file_history"}
          <button type="button" class="btn btn-secondary btn-sm" onclick={onClearFile}>返回全部历史</button>
        {:else if page?.state === "no_match" && hasActiveFilters}
          <button type="button" class="btn btn-secondary btn-sm" onclick={clearAllFilters}>清除筛选条件</button>
        {/if}
      </div>
    {:else if displayedCommits.length === 0}
      <div class="empty" role="status"><span class="empty-icon"><Icon name="history" size={22} /></span><strong>这一页没有提交。</strong></div>
    {:else}
      <div class="virtual-space" style={`height:${displayedCommits.length * rowHeight}px`}>
        {#if graphOn}
          <!-- 父提交说明放在提交行之外，用 aria-describedby 关联：读屏名称仍以提交说明开头，
               完整的父哈希和结果外原因仍可读到。 -->
          <div class="sr-only">
            {#each visible as commit, index (commit.oid)}
              {@const described = graph.rows[range.start + index]}
              {#if described}
                <span id={`history-graph-${commit.oid}`}>{graphRowLabel(described)}{described.overflow ? ` 另有 ${described.hiddenLanes} 条分支线未画出。` : ""}</span>
              {/if}
            {/each}
          </div>
        {/if}
        {#each visible as commit, index (commit.oid)}
          {@const pills = refPills(commit.labels)}
          {@const row = graphOn ? graph.rows[range.start + index] : null}
          {@const short = shortOid(commit.oid)}
          {@const hashHit = hashMatchLength(commit.oid, activeQuery, short.length)}
          {@const bisectBadges = bisectBadgesFor(commit.oid)}
          {@const rowStashes = stashesByParent.get(commit.oid) ?? []}
          {@const collapsibleCount = wideCanvas ? (collapsibleMergeCounts.get(commit.oid) ?? 0) : 0}
          {@const prefix = wideCanvas && !activeQuery ? commitPrefix(commit.summary) : null}
          {@const collapsedSummary = wideCanvas ? (collapsedMergeMap.get(commit.oid) ?? null) : null}
          <div
            id={"history-commit-" + commit.oid}
            class="history-row"
            class:wide-row={wideCanvas}
            class:keyboard-current={cursorOid === commit.oid}
            role="option"
            data-commit-oid={commit.oid}
            aria-selected={selectedIds.has(commit.oid)}
            aria-describedby={row ? `history-graph-${commit.oid}` : undefined}
            tabindex="-1"
            style={`top:${(range.start + index) * rowHeight + 1}px;height:${rowHeight - 2}px`}
            title={`${commit.summary}\n${commit.authorName} · ${formatAuthoredAt(commit.authoredAt)}\n${commit.oid}`}
            onclick={(event) => clickCommit(event, commit.oid)}
            ondblclick={(event) => {
              if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || (event.target as Element)?.closest?.("button, a")) return;
              singleSelect(commit.oid);
              readSelection();
            }}
            oncontextmenu={(event) => {
              event.preventDefault();
              commitMenu(commit, { x: event.clientX, y: event.clientY });
            }}
            onkeydown={(event) => {
              if (isContextKey(event)) {
                event.preventDefault();
                commitMenu(commit, pointFor(event.currentTarget));
                return;
              }
              if (event.key === "Enter" && !isImeComposing(event)) {
                event.preventDefault();
                singleSelect(commit.oid);
                readSelection();
              }
            }}
          >
            {#if row}
              <!-- 行内只留等宽占位，拓扑画在行外的绘图层里：行有圆角裁切，线画在行里会在行与行之间断开。 -->
              <span class="hr-graph-slot" style={`width:${graphWidth}px`} aria-hidden="true"></span>
            {/if}
            {#if wideCanvas}
              <span class="hr-cell-main">
                {#if collapsibleCount > 0}
                  <button
                    type="button"
                    class="merge-collapse-btn"
                    class:collapsed={Boolean(collapsedSummary)}
                    data-merge-collapse={commit.oid}
                    aria-expanded={!collapsedSummary}
                    aria-label={collapsedSummary
                      ? `展开合并提交 ${short} 的 ${collapsedSummary.hiddenCount} 条支线提交`
                      : `折叠合并提交 ${short} 的 ${collapsibleCount} 条支线提交`}
                    title={collapsedSummary
                      ? `已折叠 ${collapsedSummary.hiddenCount} 条支线提交，点击展开`
                      : `折叠此合并提交的 ${collapsibleCount} 条独占支线提交`}
                    tabindex="-1"
                    onmousedown={(event) => event.stopPropagation()}
                    onclick={(event) => {
                      event.stopPropagation();
                      toggleMergeCollapse(commit.oid);
                    }}
                    onkeydown={(event) => {
                      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
                    }}
                  >
                    <Icon name={collapsedSummary ? "chevron-right" : "chevron-down"} size={11} />
                    {#if collapsedSummary}
                      <span class="merge-collapse-count">+{collapsedSummary.hiddenCount}</span>
                    {/if}
                  </button>
                {/if}
                <RefPills {pills} {...listRefFold} tabbable={false} tagMenu={(pill) => tagPillMenu(commit, pill.name)} />
                {#each bisectBadges as badge (`${commit.oid}:${badge.kind}`)}
                  <span
                    class={`bisect-badge ${badge.kind}`}
                    data-bisect-badge={badge.kind}
                    title={badge.title}
                  >
                    {badge.label}
                  </span>
                {/each}
                {#if rowStashes.length > 0}
                  <button
                    type="button"
                    class="stash-pill"
                    data-stash-badge={rowStashes[0].oid}
                    aria-label={rowStashes.length > 1
                      ? `打开关联的 ${rowStashes.length} 条临时保存`
                      : `打开临时保存 ${shortOid(rowStashes[0].oid)}`}
                    title={`${rowStashes.map((item) => `${shortOid(item.oid)} ${item.message || "未填写说明"}`).join("\n")}\n点击打开临时保存并定位`}
                    onmousedown={(event) => event.stopPropagation()}
                    onclick={(event) => {
                      event.stopPropagation();
                      onOpenStash?.(rowStashes[0].oid);
                    }}
                    onkeydown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.stopPropagation();
                      }
                    }}
                  >
                    <Icon name="archive" size={11} />
                    <span>{rowStashes.length > 1 ? `临时保存 ×${rowStashes.length}` : "临时保存"}</span>
                  </button>
                {/if}
                <span class="hr-summary">{#if prefix}<span class={`hr-prefix ${prefix.tone}`}>{prefix.type}<span class="hr-prefix-scope">{prefix.scope}</span></span>{" "}{/if}<AutolinkText text={prefix?.rest ?? commit.summary} rules={autolinkRules} query={activeQuery} /></span>
                {#if commit.parents.length > 1 && collapsibleCount === 0}
                  <span class="hr-merge" title={parentCaption(commit.parents)}><Icon name="merge" size={11} />合并</span>
                {/if}
              </span>
              <span class="hr-col-author" title={`${commit.authorName} <${commit.authorEmail}>`}>
                <span class="avatar hr-table-avatar" style={`--hue:${hueOf(commit.authorName)}`} aria-hidden="true">{initialOf(commit.authorName)}</span>
                <span class="truncate">{commit.authorName}</span>
              </span>
              <span class="hr-col-time" title={formatAuthoredAt(commit.authoredAt)}>{relativeTime(commit.authoredAt, historyNow)}</span>
              <span class="hr-col-hash">
                <code class="hr-hash">{#if hashHit > 0}<mark>{short.slice(0, hashHit)}</mark>{short.slice(hashHit)}{:else}{short}{/if}</code>
              </span>
            {:else}
              <span class="avatar" style={`--hue:${hueOf(commit.authorName)}`} aria-hidden="true">{initialOf(commit.authorName)}</span>
              <span class="hr-main">
                <span class="hr-line">
                  <span class="hr-summary"><AutolinkText text={commit.summary} rules={autolinkRules} query={activeQuery} /></span>
                  <code class="hr-hash">{#if hashHit > 0}<mark>{short.slice(0, hashHit)}</mark>{short.slice(hashHit)}{:else}{short}{/if}</code>
                </span>
                <span class="hr-meta">
                  <!-- R19 首个引用完整显示（过长时中间省略），其余折叠为 +N 可展开；窄左栏优先保证首个引用清晰可读，额外标签折叠进 +N 避免与作者/时间碰撞。 -->
                  <RefPills {pills} {...listRefFold} tabbable={false} tagMenu={(pill) => tagPillMenu(commit, pill.name)} />
                  {#each bisectBadges as badge (`${commit.oid}:${badge.kind}`)}
                    <span
                      class={`bisect-badge ${badge.kind}`}
                      data-bisect-badge={badge.kind}
                      title={badge.title}
                    >
                      {badge.label}
                    </span>
                  {/each}
                  {#if rowStashes.length > 0}
                    <button
                      type="button"
                      class="stash-pill"
                      data-stash-badge={rowStashes[0].oid}
                      aria-label={rowStashes.length > 1
                        ? `打开关联的 ${rowStashes.length} 条临时保存`
                        : `打开临时保存 ${shortOid(rowStashes[0].oid)}`}
                      title={`${rowStashes.map((item) => `${shortOid(item.oid)} ${item.message || "未填写说明"}`).join("\n")}\n点击打开临时保存并定位`}
                      onmousedown={(event) => event.stopPropagation()}
                      onclick={(event) => {
                        event.stopPropagation();
                        onOpenStash?.(rowStashes[0].oid);
                      }}
                      onkeydown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.stopPropagation();
                        }
                      }}
                    >
                      <Icon name="archive" size={11} />
                      <span>{rowStashes.length > 1 ? `临时保存 ×${rowStashes.length}` : "临时保存"}</span>
                    </button>
                  {/if}
                  <span class="hr-author">{commit.authorName}</span>
                  <span class="hr-dot"></span>
                  <span class="hr-time">{relativeTime(commit.authoredAt, historyNow)}</span>
                  {#if commit.parents.length > 1}
                    <span class="hr-merge" title={parentCaption(commit.parents)}><Icon name="merge" size={11} />合并</span>
                  {/if}
                </span>
              </span>
            {/if}
          </div>
        {/each}
        {#if graphOn}
          <!-- 拓扑绘图层：每段与行槽（rowHeight）等高、首尾相接，不受行的裁切和行距影响；
               不接收指针，悬停、点击与右键仍落在下面的提交行上。 -->
          <div class="hr-graph-layer" aria-hidden="true">
            {#each visible as commit, index (commit.oid)}
              {@const row = graph.rows[range.start + index]}
              {#if row}
                {@const drawn = clipSegments(row.segments, graphLanes)}
                {@const nodeLane = visibleNodeLane(row, graphLanes)}
                <span
                  class="hr-graph"
                  class:overflow={row.overflow}
                  data-graph-oid={commit.oid}
                  style={`--graph-width:${graphWidth}px;top:${(range.start + index) * rowHeight}px;height:${rowHeight}px`}
                >
                  <svg
                    width={graphWidth}
                    height={rowHeight}
                    viewBox={`0 0 ${graphWidth} ${rowHeight}`}
                    aria-hidden="true"
                    focusable="false"
                  >
                    {#each drawn as segment, segmentIndex (segmentIndex)}
                      <path class="graph-line" class:outside={segment.kind === "outside"} style={laneStyle(segment.color)} d={segmentPath(segment, rowHeight)} />
                    {/each}
                    {#if nodeLane !== null}
                      <circle
                        class="node"
                        class:head={row.head}
                        style={laneStyle(row.color)}
                        cx={laneX(nodeLane)}
                        cy={rowHeight / 2}
                        r={row.head ? 4.5 : 3}
                      />
                    {/if}
                  </svg>
                  {#if row.overflow}
                    <span class="hr-graph-more" title={`还有 ${row.hiddenLanes} 条分支线未画出`}>+{row.hiddenLanes}</span>
                  {/if}
                </span>
              {/if}
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

{#snippet historyPager()}
  <div class="pager history-pager">
    <span class="pager-range">
      {#if commits.length > 0}
        {commits.length}{page?.hasMore ? "+" : ""} {hasNarrowing ? "条匹配" : "条提交"}{#if wideCanvas && hiddenMergeOids.size > 0}（已折叠 {hiddenMergeOids.size} 条）{/if}
      {/if}
    </span>
    <span class="spacer"></span>
    {#if wideCanvas && collapsedMergeMap.size > 0}
      <button type="button" class="btn btn-ghost btn-sm" data-history-expand-merges onclick={expandAllCollapsedMerges} title="展开所有已折叠的合并支线">
        <Icon name="chevron-down" size={12} />展开已折叠合并
      </button>
    {/if}
    {#if commits.length > 0 && (hasNarrowing || activeExternalRef)}
      <button type="button" class="btn btn-ghost btn-sm" onclick={clearAllFilters} title="清除全部搜索与筛选条件，范围回到当前分支">
        <Icon name="x" size={12} />清除筛选
      </button>
    {/if}
    {#if showLocateHead}
      <button
        type="button"
        class="btn btn-ghost btn-sm history-locate-head"
        data-history-locate-head
        onclick={() => jumpToHead()}
        title={jumpHeadShortcut ? `定位到当前分支 HEAD（${jumpHeadShortcut}）` : "定位到当前分支 HEAD"}
      >
        <Icon name="bisect" size={12} />定位到 HEAD
      </button>
    {/if}
    {#if commits.length > 0 && !atNewest}
      <button type="button" class="btn btn-ghost btn-sm" onclick={backToNewest} title="滚回最新一条提交">
        <Icon name="arrow-up" size={13} />回到最新
      </button>
    {/if}
  </div>
{/snippet}

{#snippet filesToggle()}
  <button
    type="button"
    class="icon-btn sm commit-files-toggle"
    aria-expanded={!filesCollapsed}
    aria-label={filesCollapsed ? "展开变更文件" : "收起变更文件"}
    title={filesCollapsed ? "展开变更文件" : "收起变更文件"}
    onclick={() => (filesChoice = !filesCollapsed)}
  >
    <Icon name="chevron-down" size={13} class={filesCollapsed ? "" : "flip"} />
  </button>
{/snippet}

{#snippet notOnCurrent()}
  {#if detailBranchCurrent && !detailOnCurrentBranch}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <span class="cb-chip warn" data-not-on-current title={`当前检出的 ${detailBranchCurrent} 不包含这次提交：改动还没有进入当前分支`} oncontextmenu={(event) => openBranchChipMenu(event, detailBranchCurrent)}>
      <Icon name="alert" size={11} /><span class="cb-name cb-warn-text">不在当前分支 {detailBranchCurrent}</span>
    </span>
  {/if}
{/snippet}

{#snippet expandDetail()}
  {#if !readingOnly}
    <button
      type="button" class="icon-btn sm read-commit" data-history-focus-detail
      aria-label="放大提交详情" title="放大提交详情 · 双击提交或在列表中按 Enter"
      onclick={readSelection}
    ><Icon name="maximize" size={14} /></button>
  {/if}
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  class="history-view"
  onkeydown={onReadingKey}
  class:reading-only={readingOnly}
  class:graph-only={graphOnly}
  data-history-focus={readingOnly ? "detail" : graphOnly ? "graph" : "split"}
  class:wide-canvas={wideCanvas}
  data-wide-canvas={wideCanvas ? "true" : undefined}
  data-history-split-mode={wideCanvas ? splitMode : undefined}
  aria-label="提交历史"
  aria-busy={loading}
>
  <div
    class={wideCanvas ? `history-wide-layout split-${splitMode}` : "history-layout"}
    style={wideCanvas
      ? splitMode === "top-bottom"
        ? `--wide-list-h:${historySplit.value}px`
        : `--wide-list-w:${historySplit.value}px`
      : undefined}
    bind:clientHeight={wideContainerHeight}
    bind:clientWidth={wideContainerWidth}
  >
    {#if wideCanvas}
      <div class="history-canvas-pane" aria-label="提交图谱" inert={readingOnly}>
        <div class="history-wide-toolbar">
          {#if filePath}
            <button type="button" class="btn btn-ghost btn-sm" onclick={onClearFile}>
              <Icon name="arrow-left" size={14} />返回全部历史
            </button>
            <span class="history-file-scope" title={filePath}><Icon name="file" size={13} /><span class="truncate">{filePath}</span></span>
          {/if}
          <div class="history-scope-row history-wide-scope" bind:this={scopeRowEl}>
            <BranchPicker
              label="历史范围"
              size="md"
              localOnly
              branches={scopeBranches}
              value={scope}
              current={page?.head ?? null}
              extras={scopeExtras}
              {branchGroups}
              onChange={setScope}
            />
          </div>
          {@render externalRefChip()}
          <div class="field sm history-search history-wide-search">
            <Icon name="search" size={14} />
            <input
              id="history-search"
              aria-label="搜索说明或提交哈希"
              placeholder="搜索说明或提交哈希"
              title="输入时自动搜索；↓ 进入提交列表，Enter 打开所选提交"
              autocomplete="off"
              spellcheck="false"
              value={query}
              onkeydown={onSearchKey}
              oninput={(event) => {
                query = event.currentTarget.value;
                scheduleText();
              }}
            />
            {#if query}
              <button type="button" class="field-clear" aria-label="清除说明或哈希" onclick={() => clearFilter("query")}><Icon name="x" size={12} /></button>
            {/if}
            {#if searchBusy}<span class="spinner"></span>{/if}
          </div>
          <div class="history-wide-actions">
            <button
              type="button"
              class="icon-btn history-filter-toggle" bind:this={filterAnchor} aria-haspopup="dialog"
              class:active={advancedCount > 0}
              aria-expanded={moreFilters}
              aria-controls="history-more-filters"
              aria-label={advancedCount > 0 ? `更多筛选（已生效 ${advancedCount} 项）` : "更多筛选"}
              title="按作者、日期、路径或代码改动筛选"
              onclick={() => { if (moreFilters) closeFilters(); else moreFilters = true; }}
            >
              <Icon name="filter" size={15} />
              {#if advancedCount > 0}<span class="filter-badge" aria-hidden="true">{advancedCount}</span>{/if}
            </button>
            <button
              type="button"
              class="icon-btn history-graph-toggle"
              class:active={graphOn}
              aria-pressed={graphOn}
              aria-label={graphOn ? "收起提交拓扑" : "展开提交拓扑"}
              title={graphOn ? "收起提交拓扑" : "展开提交拓扑"}
              onclick={toggleGraph}
            >
              <Icon name="branch" size={15} />
            </button>
            <div class="segmented icon-segmented history-split-toggle" role="group" aria-label="历史分栏方向">
              <button
                type="button"
                aria-pressed={!graphOnly && splitMode === "top-bottom"}
                aria-label="上下分栏"
                title="上下分栏：上方宽画布图谱，下方提交详情"
                data-history-split="top-bottom"
                onclick={() => { focusMode = "split"; historySplit.select("top-bottom"); }}
              >
                <Icon name="rows" size={14} />
              </button>
              <button
                type="button"
                aria-pressed={!graphOnly && splitMode === "left-right"}
                aria-label="左右分栏"
                title="左右分栏：左侧提交图谱，右侧提交详情"
                data-history-split="left-right"
                onclick={() => { focusMode = "split"; historySplit.select("left-right"); }}
              >
                <Icon name="split" size={14} />
              </button>
              <button type="button" data-history-focus-graph aria-pressed={graphOnly}
                aria-label={graphOnly ? "恢复历史分栏" : "放大提交图谱"}
                title={graphOnly ? "恢复历史分栏 · Esc" : "放大提交图谱，双击提交可阅读详情"}
                onclick={focusGraph}>
                <Icon name={graphOnly ? "minimize" : "maximize"} size={14} />
              </button>
            </div>
            <button
              type="button"
              class="icon-btn history-tools-menu"
              aria-haspopup="menu"
              aria-expanded={menu !== null && menu.label === "历史工具"}
              aria-label="更多历史工具"
              title="定位到 HEAD、撤销上一步操作、二分排查与操作记录"
              onclick={(event) => openToolsMenu(event.currentTarget)}
            >
              <Icon name="more" size={15} />
            </button>
          </div>
        </div>
        {#if moreFilters || filterChips.length > 0}
          <div class="history-wide-subbar" class:expanded={moreFilters}>
            {@render historyMoreFiltersAndChips()}
          </div>
        {/if}
        {@render historyListNotices()}
        {#if displayedCommits.length > 0 && !statusText}
          <div class="history-table-head" class:with-graph={graphOn} role="presentation" style={`--graph-width:${graphWidth}px`}>
            {#if graphOn}<span class="ht-col-graph"><span class="sr-only">图谱</span></span>{/if}
            <!-- 条数、回到最新和清除筛选都在表头：列表下面不再单独留一行。 -->
            <div class="ht-col-summary"><span class="sr-only">提交与引用</span>{@render historyPager()}</div>
            <span class="ht-col ht-col-author">作者</span>
            <span class="ht-col ht-col-time">时间</span>
            <span class="ht-col ht-col-hash">哈希</span>
          </div>
        {/if}
        {@render historyCommitList()}
      </div>
      {#key splitMode}
        <PaneResizer
          class="history-wide-resizer"
          label={splitMode === "top-bottom" ? "调整提交图谱与详情高度" : "调整提交图谱与详情宽度"}
          orientation={splitMode === "top-bottom" ? "horizontal" : "vertical"}
          min={historySplit.min}
          max={historySplit.max}
          step={20}
          reset={historySplit.reset}
          value={historySplit.value}
          onCancel={historySplit.cancel}
          fit={historySplit.fit}
          onResize={historySplit.resize}
          onCommit={historySplit.commit}
        />
      {/key}
    {:else}
      <aside class="pane history-pane" aria-label="提交列表" inert={readingOnly}>
        {@render paneHead?.()}
        <div class="history-tools">
          {#if filePath}
            <button type="button" class="btn btn-ghost btn-sm" onclick={onClearFile}>
              <Icon name="arrow-left" size={14} />返回全部历史
            </button>
            <span class="history-file-scope" title={filePath}><Icon name="file" size={13} /><span class="truncate">{filePath}</span></span>
          {/if}
          <div class="history-filters">
            <div class="history-scope-row" bind:this={scopeRowEl}>
              <BranchPicker
                label="历史范围"
                size="md"
                localOnly
                branches={scopeBranches}
                value={scope}
                current={page?.head ?? null}
                extras={scopeExtras}
                {branchGroups}
                onChange={setScope}
              />
            </div>
            {@render externalRefChip()}
            <div class="history-search-row">
              <div class="field sm history-search">
                <Icon name="search" size={14} />
                <input
                  id="history-search"
                  aria-label="搜索说明或提交哈希"
                  placeholder="说明或提交哈希"
                  title="输入时自动搜索；↓ 进入提交列表，Enter 打开所选提交"
                  autocomplete="off"
                  spellcheck="false"
                  value={query}
                  onkeydown={onSearchKey}
                  oninput={(event) => {
                    query = event.currentTarget.value;
                    scheduleText();
                  }}
                />
                {#if query}
                  <button type="button" class="field-clear" aria-label="清除说明或哈希" onclick={() => clearFilter("query")}><Icon name="x" size={12} /></button>
                {/if}
                {#if searchBusy}<span class="spinner"></span>{/if}
              </div>
              <button
                type="button"
                class="icon-btn history-filter-toggle" bind:this={filterAnchor} aria-haspopup="dialog"
                class:active={advancedCount > 0}
                aria-expanded={moreFilters}
                aria-controls="history-more-filters"
                aria-label={advancedCount > 0 ? `更多筛选（已生效 ${advancedCount} 项）` : "更多筛选"}
                title="按作者、日期、路径或代码改动筛选"
                onclick={() => { if (moreFilters) closeFilters(); else moreFilters = true; }}
              >
                <Icon name="filter" size={15} />
                {#if advancedCount > 0}<span class="filter-badge" aria-hidden="true">{advancedCount}</span>{/if}
              </button>
              <button
                type="button"
                class="icon-btn history-graph-toggle"
                class:active={graphOn}
                aria-pressed={graphOn}
                aria-label={graphOn ? "收起提交拓扑" : "展开提交拓扑"}
                title={graphOn ? "收起提交拓扑" : "展开提交拓扑"}
                onclick={toggleGraph}
              >
                <Icon name="branch" size={15} />
              </button>
              <button
                type="button"
                class="icon-btn history-tools-menu"
                aria-haspopup="menu"
                aria-expanded={menu !== null && menu.label === "历史工具"}
                aria-label="更多历史工具"
                title="定位到 HEAD、撤销上一步操作、二分排查与操作记录"
                onclick={(event) => openToolsMenu(event.currentTarget)}
              >
                <Icon name="more" size={15} />
              </button>
            </div>
            {@render historyMoreFiltersAndChips()}
          </div>
        </div>
        {@render historyListNotices()}
        {@render historyCommitList()}
        {@render historyPager()}
      </aside>
      {@render paneResizer?.()}
    {/if}
    <div class="history-detail" inert={graphOnly} bind:clientHeight={detailHeight} bind:clientWidth={detailWidth}>
      {#if readingOnly}
        <div class="history-reading-bar" role="group" aria-label="阅读提交">
          <button type="button" class="btn btn-ghost btn-sm" data-history-back bind:this={backButton} title="返回提交列表 · Esc" onclick={leaveFocus}>
            <Icon name="arrow-left" size={14} />返回历史
          </button>
          <span class="reading-scope truncate" title={readingScope}>{readingScope}</span>
          {#if selectedOids.length === 1 && readingIndex >= 0}
            <span class="reading-position" aria-live="polite">{readingIndex + 1} / {displayedCommits.length}{page?.hasMore ? "+" : ""}</span>
            <button type="button" class="icon-btn sm" disabled={readingIndex === 0}
              aria-label="上一个提交" title={readingIndex > 0 ? "上一个提交 · " + displayedCommits[readingIndex - 1].summary : "已经是第一条"}
              onclick={() => adjacentCommit(-1)}><Icon name="chevron-up" size={14} /></button>
            <button type="button" class="icon-btn sm" disabled={readingIndex >= displayedCommits.length - 1}
              aria-label="下一个提交" title={readingIndex < displayedCommits.length - 1 ? "下一个提交 · " + displayedCommits[readingIndex + 1].summary : "已到当前列表末尾"}
              onclick={() => adjacentCommit(1)}><Icon name="chevron-down" size={14} /></button>
          {:else if selectedOids.length > 1}
            <span class="reading-position">对比 {selectedOids.length} 个提交</span>
          {/if}
        </div>
      {/if}
      {@render bisectBanner?.()}
      {#if detailError}
        <div class="infobar error" role="alert">
          <Icon name="alert-circle" size={15} />
          <span class="infobar-text">{detailError}</span>
          <button type="button" class="btn btn-ghost btn-sm" onclick={retryDetail}>重新读取</button>
        </div>
      {/if}
      {#if selectedOids.length > 1}
        <header class="commit-head union-head" class:compact={!showSelectedList}>
          <div class="commit-head-main">
            <div class="commit-title-row">
              <h2 class="commit-title">
                {multiRange?.direct ? "直接对比两个提交" : `已选择 ${selectedOids.length} 个提交 · 最终结果`}
              </h2>
              <button type="button" class="icon-btn sm" aria-expanded={showSelectedList}
                aria-label={showSelectedList ? "收起已选提交" : "展开已选提交"} title={showSelectedList ? "收起已选提交" : "展开已选提交"}
                onclick={() => (selectedListChoice = !showSelectedList)}>
                <Icon name={showSelectedList ? "chevron-up" : "chevron-down"} size={13} />
              </button>
              {@render expandDetail()}
            </div>
            {#if multiRange?.direct}
              <p class="hint union-hint" data-direct-compare-note>
                直接对比两个提交间的净文件差异（不限于线性祖先链），支持一键互换方向。
              </p>
            {:else if multiRange && !multiRange.linear}
              <p class="hint union-hint warn" role="note">
                所选提交不连续：按「最早所选之前 → 最新所选」比较，中间没选中的提交也会计入最终结果。
              </p>
            {:else}
              <p class="hint union-hint">所选提交合在一起后的最终变化。</p>
            {/if}
          </div>
          <div class="commit-facts">
            {#if canDirectCompare}
              <div class="segmented" role="group" aria-label="两提交对比方式">
                <button
                  type="button"
                  aria-pressed={compareTwoMode === "range"}
                  data-compare-two="range"
                  onclick={() => (compareTwoMode = "range")}
                >所选范围</button>
                <button
                  type="button"
                  aria-pressed={compareTwoMode === "direct"}
                  data-compare-two="direct"
                  onclick={() => (compareTwoMode = "direct")}
                >直接对比</button>
              </div>
              {#if compareTwoMode === "direct"}
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-direct-compare-swap
                  title="互换基线与目标提交"
                  onclick={() => (directCompareSwapped = !directCompareSwapped)}
                >
                  <Icon name="swap" size={13} />互换方向
                </button>
              {/if}
              {#if (onCompareCommits || onOpenLocalReview) && multiRange?.base}
                <button
                  type="button"
                  class="icon-btn sm"
                  data-union-compare-more
                  aria-haspopup="menu"
                  aria-expanded={menu !== null && menu.label === "更多对比操作"}
                  aria-label="更多对比操作"
                  title="在独立对比弹窗或审阅工作台打开"
                  onclick={(event) => openUnionCompareMenu(event.currentTarget)}
                >
                  <Icon name="more" size={14} />
                </button>
              {/if}
            {/if}
            {#if multiRange}
              <span class="oid-chip" title={`${multiRange.base ?? "空树"} → ${multiRange.head}`}>
                <Icon name="commit" size={12} />
                {multiRange.base ? shortOid(multiRange.base) : "空树"}..{shortOid(multiRange.head)}
              </span>
            {/if}
            <button type="button" class="btn btn-secondary btn-sm" title="回到只看最新的一个提交" onclick={() => singleSelect(selectedCommits[0]?.oid ?? selectedOids[0])}>
              <Icon name="x" size={13} />退出多选
            </button>
          </div>
        </header>
        <ul class="union-commits" aria-label="已选择的提交" hidden={!showSelectedList}>
          {#each selectedCommits as commit (commit.oid)}
            <li>
              <button type="button" class="union-commit" title={`只看这个提交：${commit.summary}`} onclick={() => singleSelect(commit.oid)}>
                <span class="avatar" style={`--hue:${hueOf(commit.authorName)}`} aria-hidden="true">{initialOf(commit.authorName)}</span>
                <span class="union-commit-summary"><AutolinkText text={commit.summary} rules={autolinkRules} /></span>
                <span class="union-commit-meta">{commit.authorName} · {relativeTime(commit.authoredAt, historyNow)}</span>
                <code>{shortOid(commit.oid)}</code>
              </button>
            </li>
          {/each}
        </ul>
        <div class="commit-split" style={`--commit-files:${filesShown}px`} bind:clientWidth={splitWidth}>
          <aside class="commit-files" class:collapsed={filesCollapsed} aria-label="提交中的文件">
            <div class="commit-files-head">
              <span class="commit-files-title">最终变更</span>
              {#if !multiLoading}<span class="count">{unionFilter.trim() ? `${unionFiles.length}/${multiFiles.length}` : multiFiles.length}</span>{/if}
              <span class="spacer"></span>
              {#if unionLineTotals}
                {@render lineTotal(unionLineTotals, "所选提交合起来")}
              {/if}
              <div class="segmented icon-segmented" role="group" aria-label="最终变更文件排列">
                <button type="button" aria-pressed={fileViewMode === "flat"} aria-label="列表" title="平铺列表" data-file-view-mode="flat" onclick={() => setHistoryListMode("flat")}><Icon name="list" size={14} /></button>
                <button type="button" aria-pressed={fileViewMode === "tree"} aria-label="目录" title="目录树" data-file-view-mode="tree" onclick={() => setHistoryListMode("tree")}><Icon name="folder" size={14} /></button>
              </div>
              {@render filesToggle()}
            </div>
            {#if fileViewMode === "tree" && unionTree && unionTree.allDirKeys.length > 0 && !unionFilter.trim()}
              <div class="history-tree-actions" role="group" aria-label="目录树展开控制">
                <button type="button" class="btn btn-ghost btn-sm" data-history-union-expand-all onclick={expandAllUnionFiles}>全部展开</button>
                <button type="button" class="btn btn-ghost btn-sm" data-history-union-collapse-all onclick={collapseAllUnionFiles}>全部折叠</button>
              </div>
            {/if}
            {#if multiFiles.length > 0}
              <div class="commit-files-filter">
                <div class="field sm">
                  <Icon name="search" size={13} />
                  <input
                    aria-label="筛选最终变更文件"
                    placeholder="筛选文件"
                    autocomplete="off"
                    spellcheck="false"
                    bind:value={unionFilter}
                    onkeydown={(event) => {
                      if (isImeComposing(event)) return;
                      if (event.key === "Escape" && unionFilter) {
                        event.preventDefault();
                        event.stopPropagation();
                        unionFilter = "";
                      } else if ((event.key === "ArrowDown" || event.key === "Enter") && unionFiles.length > 0) {
                        event.preventDefault();
                        if (!unionFiles.some((f) => f.path === unionActive?.path)) focusUnion(unionFiles[0].path);
                        unionList?.focus({ preventScroll: true });
                      }
                    }}
                  />
                  {#if unionFilter}
                    <button type="button" class="field-clear" aria-label="清除文件筛选" onclick={() => (unionFilter = "")}>
                      <Icon name="x" size={12} />
                    </button>
                  {/if}
                </div>
              </div>
            {/if}
            {#if multiLoading && multiFiles.length === 0}
              <div class="empty compact" role="status" aria-busy="true">
                <span class="empty-icon"><span class="spinner"></span></span>
                <strong>正在计算最终变更</strong>
              </div>
            {:else if multiFiles.length === 0 && multiError}
              <p class="commit-files-empty" role="alert">最终变更没有读取成功，无法确认文件范围：{multiError}</p>
              <button type="button" class="btn btn-secondary btn-sm commit-files-retry" onclick={() => (multiRetry += 1)}>重新读取</button>
            {:else if multiFiles.length === 0}
              <p class="commit-files-empty">这些提交合起来没有文件变化。</p>
            {:else if unionFiles.length === 0}
              <p class="commit-files-empty">没有匹配的文件。</p>
            {:else}
              <div
                class="file-list history-files history-union-files"
                role="listbox"
                aria-label="提交中的文件列表"
                tabindex="0"
                bind:this={unionList}
                bind:clientHeight={unionViewport}
                onscroll={(event) => (unionScroll = event.currentTarget.scrollTop)}
                onkeydown={onUnionKey}
              >
                <div class="virtual-space" style={`height:${unionItems.length * UNION_ROW_HEIGHT}px`}>
                  {#each visibleUnionItems as item, index (item.kind === "dir" ? `ud:${item.key}` : `${item.file.status}:${item.file.path}`)}
                    {#if item.kind === "dir"}
                      <div
                        class="file-dir"
                        class:tree-dir={fileViewMode === "tree"}
                        class:focused={fileViewMode === "tree" && focusedUnionDirKey === item.key}
                        role="presentation"
                        data-tree-dir={fileViewMode === "tree" ? item.directory : undefined}
                        data-tree-depth={fileViewMode === "tree" ? item.depth : undefined}
                        style={`top:${(unionRange.start + index) * UNION_ROW_HEIGHT}px;height:${UNION_ROW_HEIGHT}px${fileViewMode === "tree" ? `;padding-left:calc(var(--space-8) + ${item.depth * 12}px)` : ""}`}
                      >
                        <button
                          type="button"
                          class="dir-name"
                          aria-expanded={!item.collapsed}
                          onclick={() => {
                            focusedUnionDirKey = fileViewMode === "tree" ? item.key : null;
                            toggleUnionDir(item.key);
                          }}
                        >
                          <Icon name={item.collapsed ? "chevron-right" : "chevron-down"} size={13} />
                          <span>{#each matchParts(item.label, unionFilter) as part, partIndex (partIndex)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</span>
                          <span class="count">{item.count}</span>
                        </button>
                      </div>
                    {:else}
                      {@const file = item.file}
                      {@const mark = statusMark(commitFileLabel(file.status))}
                      {@const parts = splitPath(file.path)}
                      <button
                        type="button"
                        class="file-row"
                        role="option"
                        aria-selected={focusedUnionDirKey === null && unionActive?.path === file.path}
                        aria-posinset={item.pos ?? unionRange.start + index + 1}
                        aria-setsize={unionOptionCount}
                        data-tree-depth={fileViewMode === "tree" ? item.depth : undefined}
                        style={`position:absolute;top:${(unionRange.start + index) * UNION_ROW_HEIGHT + 1}px;height:${UNION_ROW_HEIGHT - 2}px;margin:0${fileViewMode === "tree" ? `;padding-left:calc(var(--space-8) + ${item.depth * 12}px)` : ""}`}
                        title={fileTitle(file)}
                        onclick={() => {
                          focusedUnionDirKey = null;
                          multiFocus = file.path;
                          unionList?.focus({ preventScroll: true });
                        }}
                        oncontextmenu={(event) => {
                          event.preventDefault();
                          fileMenu(file, { x: event.clientX, y: event.clientY }, null);
                        }}
                      >
                        <span class={`st ${mark.tone}`} title={commitFileLabel(file.status)}>{mark.letter}</span>
                        <span class="file-name">
                          <span class="fn">{#each matchParts(parts.name, unionFilter) as part, partIndex (partIndex)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</span>
                          {#if file.originalPath}
                            <span class="fd from" title={`重命名自 ${file.originalPath}`}>← {file.originalPath}</span>
                          {:else if fileViewMode !== "tree" && parts.dir}
                            <span class="fd"><bdi>{#each matchParts(parts.dir, unionFilter) as part, partIndex (partIndex)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</bdi></span>
                          {/if}
                        </span>
                        <LineCounts stat={commitLineStat(file)} hideBinary />
                      </button>
                    {/if}
                  {/each}
                </div>
              </div>
            {/if}
          </aside>
          {@render filesResizer()}
          <div class="commit-diff">
            {#if multiDiffError && !multiDiffLoading}
              <div class="empty compact" role="alert">
                <span class="empty-icon err"><Icon name="alert-circle" size={22} /></span>
                <strong>这个文件的最终差异没有读取成功</strong>
                <p>{multiDiffError}</p>
                <button type="button" class="btn btn-secondary btn-sm" onclick={() => (multiDiffRetry += 1)}>重新读取差异</button>
              </div>
            {:else}
              <DiffView {onGeneration}
                readingKey={`${repoPath}:history:${selectedOid ?? "multi"}`}
                selection={unionActive ? { path: unionActive.path, side: "unstaged" } : null}
                diff={multiDiff && multiDiff.path === unionActive?.path ? multiDiff : null}
                error={null}
                loading={multiDiffLoading || (multiLoading && multiFiles.length === 0)}
                {disabled}
                readOnly={true}
                readOnlyLabel="所选提交的最终结果"
                onStageHunk={() => {}}
                onLoadMore={loadMoreMultiDiff}
                onFileHistory={onFilePath}
                {fullFile}
                {onFullFile}
                {onReadDocument}
                fileNav={unionNav}
                fileCount={multiFiles.length}
                onRetry={() => (multiDiffRetry += 1)}
                {onHunkNav}
                contextDisabledReason={diffContextDisabledReason}
                onCopyText={(text, what) => void copyText(text, what)}
              />
            {/if}
          </div>
        </div>
      {:else if detail}
        {@const pills = detailPills}
        <header class="commit-head detail-head" class:folded={headFolded}>
          <div class="commit-head-main">
            <div class="commit-title-row">
              <h2 class="commit-title" class:folded={headFolded} title={headFolded ? detail.commit.summary : undefined}><AutolinkText text={detail.commit.summary} rules={autolinkRules} /></h2>
              <button
                type="button"
                class="icon-btn sm commit-head-fold"
                data-commit-head-fold
                aria-expanded={!headFolded}
                aria-label={headFolded ? "展开提交信息" : "收起提交信息"}
                title={headFolded ? "展开作者、时间、引用与完整说明" : "收起为单行标题，给差异腾出空间"}
                onclick={() => (foldedChoice = !headFolded)}
              ><Icon name="chevron-down" size={12} class={headFolded ? "" : "flip"} /></button>
              {@render expandDetail()}
            </div>
            {#if !headFolded}
            <!-- 一行说清「谁、何时、从哪来、在哪」：邮箱与精确时间收进悬停提示，
                 所在分支并入同一行并去掉与引用重复的分支，头部只占两行，把高度让给差异。 -->
            <div class="commit-byline">
              <span class="commit-author" title={`${detail.commit.authorName} <${detail.commit.authorEmail}>`}>
                <span class="avatar" style={`--hue:${hueOf(detail.commit.authorName)}`} aria-hidden="true">{initialOf(detail.commit.authorName)}</span>
                <strong>{detail.commit.authorName}</strong>
                <span class="commit-email">{detail.commit.authorEmail}</span>
              </span>
              <span class="byline-sep" aria-hidden="true"></span>
              <time class="commit-time" title={formatAuthoredAt(detail.commit.authoredAt)}>{relativeTime(detail.commit.authoredAt, historyNow)}<span class="commit-time-abs"> · {formatAuthoredAt(detail.commit.authoredAt)}</span></time>
              {#if detail.signature && detail.signature.status !== "unsigned"}
                {@const signature = detail.signature}
                {@const signatureText = signatureLabel(signature.status)}
                {@const signatureTitle = signatureDescription(signature)}
                <span class="byline-sep" aria-hidden="true"></span>
                <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                <span
                  class={`signature-badge ${signature.status}`}
                  data-signature-status={signature.status}
                  tabindex="0"
                  title={signatureTitle}
                  aria-label={`${signatureText}：${signatureTitle}`}
                >
                  <Icon name={signature.status === "valid" ? "check-circle" : "alert-circle"} size={11} />
                  <span>{signatureText}</span>
                </span>
              {/if}
              <span class="byline-sep" aria-hidden="true"></span>
              <span class="commit-parents">
                {#if detail.root || detail.commit.parents.length === 0}
                  {parentCaption(detail.commit.parents, detail.root)}
                {:else}
                  <span>{detail.commit.parents.length > 1 ? "合并提交 · 父提交" : "父提交"}</span>
                  {#each detail.commit.parents as parent, index (parent)}
                    {@const parentCommit = commits.find((item) => item.oid === parent)}
                    <button
                      type="button"
                      class="commit-parent-link"
                      data-parent-oid={parent}
                      aria-label={detail.commit.parents.length > 1 ? `跳转到第 ${index + 1} 父提交 ${shortOid(parent)}` : `跳转到父提交 ${shortOid(parent)}`}
                      title={parentCommit ? `跳转到 ${shortOid(parent)} · ${parentCommit.summary}` : `跳转到父提交 ${parent}`}
                      onclick={() => jumpToParent(parent)}
                    >
                      {#if detail.commit.parents.length > 1}<span class="parent-ord">#{index + 1}</span>{/if}
                      <code>{shortOid(parent)}</code>
                    </button>
                  {/each}
                {/if}
              </span>
              {#if detailRefsNeeded && pills.length > 3}
                <!-- 引用达到 4 个及以上时提供收起入口：1–3 个常见引用直接完整展示，避免多余按钮噪音。 -->
                <button
                  type="button"
                  class="refs-toggle"
                  aria-expanded={!refsCollapsed}
                  aria-label={refsCollapsed ? `展开提交引用（${pills.length}）` : "收起提交引用"}
                  title={refsCollapsed ? `展开 ${pills.length} 个引用` : "收起引用，给差异腾出空间"}
                  onclick={() => {
                    refsCollapsed = !refsCollapsed;
                    refsUserSet = true;
                  }}
                >
                  <Icon name="chevron-down" size={11} class={refsCollapsed ? "" : "flip"} />
                  {refsCollapsed ? `引用 ${pills.length}` : "收起引用"}
                </button>
              {/if}
              <!-- 1–3 个引用始终直接展示，不受收起状态影响，避免缺少展开入口时隐藏关键分支/标签。 -->
              {#if detailRefsNeeded && (!refsCollapsed || pills.length <= 3)}
                {@const detailCommit = detail.commit}
                <RefPills {pills} lead={Infinity} tagMenu={(pill) => tagPillMenu(detailCommit, pill.name)} />
              {/if}
              {#if branchContainsSupported && !detailBranchRedundant && (branchContainsShowSpinner || branchContainsError || (branchContainsResult && branchContainsResult.oid === detail.commit.oid))}
                <div class="commit-branches" class:expanded={branchContainsExpanded} data-commit-branches aria-busy={branchContainsLoading} aria-label="所在分支">
                  <span class="commit-branches-label" title="包含这次提交（也就是这次改动已经生效）的分支">
                    {detailListedBranches.length < detailContainingBranches.length ? "也在" : "所在分支"}
                  </span>
                  {#if branchContainsShowSpinner}
                    <span class="commit-branches-hint" data-commit-branches-loading><span class="spinner"></span>正在查找…</span>
                  {:else if branchContainsError}
                    <span class="commit-branches-hint error" title={branchContainsError}>{branchContainsError === "所在分支查询超时" ? "查询超时" : "无法读取"}</span>
                    <button type="button" class="cb-more" onclick={() => (branchContainsRetry += 1)}>重试</button>
                  {:else if branchContainsResult}
                    <span class="commit-branches-list" title={detailBranchSummary}>
                      {@render notOnCurrent()}
                      {#if detailContainingBranches.length === 0}
                        <span class="commit-branches-hint" data-commit-branches-empty title="没有分支包含此提交（可能位于游离提交或已删除分支上）">无所属分支</span>
                      {/if}
                      {#each detailShownBranches as branch (`${branch.remote}:${branch.name}`)}
                        <!-- svelte-ignore a11y_no_static_element_interactions -->
                        <span
                          class="cb-chip"
                          class:current={branch.current}
                          class:remote={branch.remote}
                          title={branch.current ? `当前检出的分支 ${branch.name} 已包含这次提交` : branch.remote ? `远程分支 ${branch.name}` : `本地分支 ${branch.name}`}
                          oncontextmenu={(event) => openBranchChipMenu(event, branch.name)}
                        >
                          {#if branch.current}<Icon name="check" size={11} />{:else if branch.remote}<Icon name="cloud" size={11} />{/if}
                          <span class="cb-name">{branch.name}</span>
                          {#if branch.current}<span class="cb-tag">当前</span>{/if}
                        </span>
                      {/each}
                      {#if detailHiddenBranches > 0 || branchContainsExpanded}
                        <button
                          type="button"
                          class="cb-more"
                          aria-expanded={branchContainsExpanded}
                          title={branchContainsExpanded ? "收起" : `再显示 ${detailHiddenBranches} 个分支`}
                          onclick={() => (branchContainsExpanded = !branchContainsExpanded)}
                        >{branchContainsExpanded ? "收起" : `+${detailHiddenBranches}`}</button>
                      {/if}
                      {#if branchContainsLoading}<span class="spinner muted"></span>{/if}
                    </span>
                  {/if}
                </div>
              {/if}
            </div>
            {#if bodyRest}
              <div class="commit-body-row" class:open={bodyOpen}>
                <pre class="commit-body" class:clamped={!bodyOpen} bind:this={bodyEl} title={bodyOpen ? undefined : bodyRest}><AutolinkText text={bodyOpen ? bodyRest : bodyPreview} rules={autolinkRules} /></pre>
                {#if bodyOpen || bodyClipped}
                  <button type="button" class="btn btn-ghost btn-sm commit-body-toggle" onclick={() => (bodyOpen = !bodyOpen)}>
                    <Icon name="chevron-down" size={12} class={bodyOpen ? "flip" : ""} />{bodyOpen ? "收起说明" : "展开完整说明"}
                  </button>
                {/if}
              </div>
            {/if}
            {/if}
            {#if headFolded}
              {@const branchKnown = branchContainsResult?.oid === detail.commit.oid && detailBranchCurrent && !detailOnCurrentBranch}
              {#if detailRefsNeeded || branchKnown}
                <!-- 自动或手动收起时，列表没写全的引用和「不在当前分支」仍要读得到。 -->
                {@const detailCommit = detail.commit}
                <div class="commit-byline" data-folded-refs>
                  {#if detailRefsNeeded}<RefPills {pills} lead={Infinity} tagMenu={(pill) => tagPillMenu(detailCommit, pill.name)} />{/if}
                  {#if branchKnown}{@render notOnCurrent()}{/if}
                </div>
              {/if}
            {/if}
            {#if parentJumpNotice}
              <div class="commit-parent-notice" role="status" data-parent-jump-notice>
                <Icon name="info" size={13} />
                <span>
                  {#if parentJumpNotice.hasFilters}
                    父提交 <code>{shortOid(parentJumpNotice.oid)}</code> 不在当前筛选结果中。
                  {:else}
                    父提交 <code>{shortOid(parentJumpNotice.oid)}</code> 尚未加载到当前列表。
                  {/if}
                </span>
                {#if parentJumpNotice.hasFilters}
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-parent-clear-filter
                    onclick={() => parentJumpNotice && clearFiltersAndLocateParent(parentJumpNotice.oid)}
                  >清除筛选并定位</button>
                {:else}
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-parent-locate-hash
                    onclick={() => parentJumpNotice && locateParentByHash(parentJumpNotice.oid)}
                  >按哈希定位</button>
                {/if}
                <button type="button" class="icon-btn sm" aria-label="关闭父提交跳转提示" onclick={() => (parentJumpNotice = null)}>
                  <Icon name="x" size={12} />
                </button>
              </div>
            {/if}
          </div>
          <div class="commit-facts">
            {#if viewMode === "multi" && fileNav}<FileNav nav={fileNav} />{/if}
            <div class="segmented history-view-mode" role="group" aria-label="历史差异模式">
              <button type="button" aria-pressed={viewMode === "single"} aria-label="单文件" title="一次看一个文件" onclick={() => useMode("single")}><Icon name="file" size={12} /><span>单文件</span></button>
              <button type="button" aria-pressed={viewMode === "multi"} aria-label="全部文件" title="连续查看整次提交的全部文件" onclick={() => useMode("multi")}><Icon name="layers" size={12} /><span>全部文件</span></button>
            </div>
            <!-- 复制收成一处：哈希芯片上一键复制完整哈希（最常用），旁边的展开入口给出其余格式，
                 不再并排三枚长得一样的复制按钮。 -->
            <span class="oid-chip" title={detail.commit.oid}>
              <Icon name="commit" size={12} />
              {shortOid(detail.commit.oid)}
              <button type="button" aria-label="复制完整提交标识" title={copiedOid === detail.commit.oid ? "已复制" : "复制完整提交标识"} onclick={() => copyOid(detail?.commit.oid ?? "")}>
                <Icon name={copiedOid === detail.commit.oid ? "check" : "copy"} size={12} />
              </button>
              <button
                type="button"
                class="oid-chip-more"
                data-copy-menu
                aria-label="更多复制格式"
                aria-haspopup="menu"
                aria-expanded={menu !== null && menu.label === `复制提交 ${shortOid(detail.commit.oid)}`}
                title="复制短哈希、短哈希 + 摘要或完整提交说明"
                onclick={(event) => {
                  const current = detail;
                  if (current) copyFormatsMenu(current.commit.oid, current.commit.summary, bodyRest, event.currentTarget);
                }}
              >
                <Icon name="chevron-down" size={12} />
              </button>
            </span>
            <span class="sr-only" aria-live="polite">{copiedOid ? "已复制提交 " + shortOid(copiedOid) : ""}</span>
          </div>
          {#if detail.merge}
            {@const activeParent = parentChoice ?? detail.selectedParent ?? detail.commit.parents[0]}
            {@const activeParentIndex = Math.max(0, detail.commit.parents.indexOf(activeParent ?? ""))}
            <div class="commit-compare">
              <span>比较基准</span>
              <div class="segmented" role="group" aria-label="选择父提交">
                {#each detail.commit.parents as parent, index (parent)}
                  {@const parentCommit = commits.find((item) => item.oid === parent)}
                  <button
                    type="button"
                    aria-pressed={activeParent === parent}
                    title={index === 0
                      ? `相对合并前的主线（${shortOid(parent)}${parentCommit ? ` · ${parentCommit.summary}` : ""}）：查看本次从合入分支带进来的改动`
                      : `相对被合并分支（${shortOid(parent)}${parentCommit ? ` · ${parentCommit.summary}` : ""}）：查看合并前主线已有的改动`}
                    onclick={() => (parentChoice = parent)}
                  >
                    {index === 0
                      ? `合入变更（相对${mergeSides?.target ? ` ${mergeSides.target}` : "主线"} · ${shortOid(parent)}）`
                      : `主线原有（相对${index === 1 && mergeSides?.incoming ? ` ${mergeSides.incoming}` : `第 ${index + 1} 父提交`} · ${shortOid(parent)}）`}
                  </button>
                {/each}
              </div>
              <span class="commit-compare-hint truncate">
                {#if activeParentIndex === 0}
                  展示从{mergeSides?.incoming ? `「${mergeSides.incoming}」` : "被合并分支"}带入{mergeSides?.target ? `「${mergeSides.target}」` : "主线"}的净改动
                {:else}
                  展示合并前{mergeSides?.target ? `「${mergeSides.target}」` : "主线"}相对{mergeSides?.incoming ? `「${mergeSides.incoming}」` : "被合并分支"}已有的改动
                {/if}
              </span>
            </div>
          {/if}
        </header>
        <div class="commit-split" style={`--commit-files:${filesShown}px`} bind:clientWidth={splitWidth}>
          <aside class="commit-files" class:collapsed={filesCollapsed} aria-label="提交中的文件">
            <div class="commit-files-head">
              <span class="commit-files-title">变更文件</span>
              <span class="count">{detail.files.length}</span>
              <span class="spacer"></span>
              {#if lineTotals}
                {@render lineTotal(lineTotals, "这次提交")}
              {/if}
              <div class="segmented icon-segmented" role="group" aria-label="文件排列">
                <button type="button" aria-pressed={fileViewMode === "flat"} aria-label="列表" title="平铺列表" data-file-view-mode="flat" onclick={() => setHistoryListMode("flat")}><Icon name="list" size={14} /></button>
                <button type="button" aria-pressed={fileViewMode === "tree"} aria-label="目录" title="目录树" data-file-view-mode="tree" onclick={() => setHistoryListMode("tree")}><Icon name="folder" size={14} /></button>
              </div>
              {@render filesToggle()}
            </div>
            {#if fileViewMode === "tree" && fileTree && fileTree.allDirKeys.length > 0 && !fileFilter.trim()}
              <div class="history-tree-actions" role="group" aria-label="目录树展开控制">
                <button type="button" class="btn btn-ghost btn-sm" data-history-expand-all onclick={expandAllFiles}>全部展开</button>
                <button type="button" class="btn btn-ghost btn-sm" data-history-collapse-all onclick={collapseAllFiles}>全部折叠</button>
              </div>
            {/if}
            {#if detail.files.length > FILE_FILTER_THRESHOLD || fileFilter}
              <div class="commit-files-filter">
                <div class="field sm">
                  <Icon name="search" size={13} />
                  <input
                    aria-label="筛选提交中的文件"
                    placeholder="筛选文件"
                    autocomplete="off"
                    spellcheck="false"
                    bind:value={fileFilter}
                    onkeydown={(event) => {
                      if (isImeComposing(event)) return;
                      if (event.key === "Escape" && fileFilter) {
                        event.preventDefault();
                        event.stopPropagation();
                        fileFilter = "";
                      } else if ((event.key === "ArrowDown" || event.key === "Enter") && filteredFiles.length > 0) {
                        event.preventDefault();
                        if (!filteredFiles.some((f) => f.path === currentPath)) goToFile(filteredFiles[0].path);
                        fileListEl?.focus({ preventScroll: true });
                      }
                    }}
                  />
                  {#if fileFilter}
                    <button type="button" class="field-clear" aria-label="清除文件筛选" onclick={() => (fileFilter = "")}>
                      <Icon name="x" size={12} />
                    </button>
                  {/if}
                </div>
              </div>
            {/if}
            {#if detail.files.length === 0}
              <p class="commit-files-empty">这次提交没有文件变化。</p>
            {:else if filteredFiles.length === 0}
              <p class="commit-files-empty">没有匹配的文件。</p>
            {:else}
              <div
                class="file-list history-files"
                role="listbox"
                aria-label="提交中的文件列表"
                tabindex="0"
                bind:this={fileListEl}
                bind:clientHeight={fileViewport}
                onscroll={(event) => (fileScroll = event.currentTarget.scrollTop)}
                onkeydown={onDetailFilesKey}
              >
                <div class="virtual-space" style={`height:${fileItems.length * FILE_ROW_HEIGHT}px`}>
                  {#each visibleFiles as item, index (item.kind === "dir" ? `d:${item.key}` : `${item.file.status}:${item.file.path}`)}
                    {#if item.kind === "dir"}
                      <div
                        class="file-dir"
                        class:tree-dir={fileViewMode === "tree"}
                        class:focused={fileViewMode === "tree" && focusedFileDirKey === item.key}
                        role="presentation"
                        data-tree-dir={fileViewMode === "tree" ? item.directory : undefined}
                        data-tree-depth={fileViewMode === "tree" ? item.depth : undefined}
                        style={`top:${(fileRange.start + index) * FILE_ROW_HEIGHT}px;height:${FILE_ROW_HEIGHT}px${fileViewMode === "tree" ? `;padding-left:calc(var(--space-8) + ${item.depth * 12}px)` : ""}`}
                      >
                        <button
                          type="button"
                          class="dir-name"
                          aria-expanded={!item.collapsed}
                          onclick={() => {
                            focusedFileDirKey = fileViewMode === "tree" ? item.key : null;
                            toggleFileDir(item.key);
                          }}
                        >
                          <Icon name={item.collapsed ? "chevron-right" : "chevron-down"} size={13} />
                          <span>{#each matchParts(item.label, fileFilter) as part, partIndex (partIndex)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</span>
                          <span class="count">{item.count}</span>
                        </button>
                      </div>
                    {:else}
                      {@const file = item.file}
                      {@const mark = statusMark(commitFileLabel(file.status))}
                      {@const parts = splitPath(file.path)}
                      <button
                        type="button"
                        class="file-row"
                        role="option"
                        aria-selected={focusedFileDirKey === null && currentPath === file.path}
                        data-tree-depth={fileViewMode === "tree" ? item.depth : undefined}
                        style={`top:${(fileRange.start + index) * FILE_ROW_HEIGHT + 1}px;height:${FILE_ROW_HEIGHT - 2}px${fileViewMode === "tree" ? `;padding-left:calc(var(--space-8) + ${item.depth * 12}px)` : ""}`}
                        title={fileTitle(file)}
                        onclick={() => {
                          focusedFileDirKey = null;
                          chooseFile(file.path);
                        }}
                        oncontextmenu={(event) => {
                          event.preventDefault();
                          fileMenu(
                            file,
                            { x: event.clientX, y: event.clientY },
                            detail
                              ? {
                                  commit: detail.commit,
                                  parentOid: parentChoice ?? detail.selectedParent ?? detail.commit.parents[0] ?? null,
                                  root: detail.root || detail.commit.parents.length === 0,
                                }
                              : null,
                          );
                        }}
                      >
                        <span class={`st ${mark.tone}`} title={commitFileLabel(file.status)}>{mark.letter}</span>
                        <span class="file-name">
                          <span class="fn">{#each matchParts(parts.name, fileFilter) as part, partIndex (partIndex)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</span>
                          {#if file.originalPath}
                            <span class="fd from" title={`重命名自 ${file.originalPath}`}>← {file.originalPath}</span>
                          {:else if fileViewMode !== "tree" && parts.dir}
                            <span class="fd"><bdi>{#each matchParts(parts.dir, fileFilter) as part, partIndex (partIndex)}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</bdi></span>
                          {/if}
                        </span>
                        <LineCounts stat={commitLineStat(file)} hideBinary />
                      </button>
                    {/if}
                  {/each}
                </div>
              </div>
            {/if}
          </aside>
          {@render filesResizer()}
          <div class="commit-diff">
            {#if viewMode === "multi"}
              <CommitDiffList
                {active}
                {opened}
                {detail}
                parent={parentChoice ?? detail.selectedParent}
                focusPath={multiFocus}
                onFocusPath={goToFile}
                {disabled}
                {nextId}
                {onGeneration}
                onFailure={onFailure}
                onFileHistory={onFilePath}
                {onHunkNav}
                {onBlame}
                {fullFile}
                {onFullFile}
                {diffAlgorithm}
                contextDisabledReason={diffContextDisabledReason}
                {onReadDocument}
                onCopyText={(text, what) => void copyText(text, what)}
              />
            {:else}
              <DiffView {onGeneration}
                readingKey={`${repoPath}:history:${selectedOid ?? "multi"}`}
                selection={diffSelection}
                diff={commitDiff}
                error={diffError}
                loading={diffLoading}
                {disabled}
                readOnly={true}
                onStageHunk={() => {}}
                onLoadMore={loadMoreDiff}
                onFileHistory={onFilePath}
                onBlame={onBlame && detail && activeFile && activeFile.status !== "deleted" ? (path, target) => {
                  if (!detail) return;
                  const old = target?.side === "old";
                  const parent = parentChoice ?? detail.selectedParent;
                  const revision = old ? parent : detail.commit.oid;
                  if (!revision) return;
                  onBlame?.(old ? (activeFile?.originalPath ?? path) : path, revision, target?.no ?? null, old ? `父提交 ${revision.slice(0, 7)}` : `提交 ${detail.commit.oid.slice(0, 7)}`);
                } : undefined}
                onLineHistory={onLineHistory && detail && activeFile ? (path, startLine, endLine, side) => {
                  if (!detail) return;
                  const parent = parentChoice ?? detail.selectedParent;
                  const rev = side === "old" ? parent : detail.commit.oid;
                  onLineHistory?.(side === "old" ? (activeFile?.originalPath ?? path) : path, startLine, endLine, rev ?? null);
                } : undefined}
                {fullFile}
                {onFullFile}
                {onReadDocument}
                asText={Boolean(detail && activeFile && commitAsText === `${detail.commit.oid}:${activeFile.path}`)}
                onViewAsText={(next) => {
                  commitAsText = next && detail && activeFile ? `${detail.commit.oid}:${activeFile.path}` : null;
                }}
                {fileNav}
                {onHunkNav}
                contextDisabledReason={diffContextDisabledReason}
                onCopyText={(text, what) => void copyText(text, what)}
              />
            {/if}
          </div>
        </div>
      {:else if detailLoading}
        <div class="empty" role="status" aria-busy="true"><span class="empty-icon"><span class="spinner"></span></span><strong>正在读取提交详情</strong></div>
      {:else if !loading && !detailError && commits.length > 0}
        <div class="empty" role="status">
          <span class="empty-icon"><Icon name="commit" size={24} /></span>
          <strong>未选择提交</strong>
          <p>选择左侧一条记录查看文件和差异；按住 <Kbd keys={multiSelectKey} /> 或 <Kbd keys="Shift" /> 多选，可看几个提交合起来的最终结果。</p>
        </div>
      {:else if !loading && !refreshing && !detailError}
        <!-- 列表是空的（没有匹配、读取失败或分支还没有提交）：原因与恢复入口已经在左侧，
             这里不重复播报，只说明这块区域是做什么的，避免留下一整块没有解释的空白。 -->
        <div class="empty" data-history-detail-empty>
          <span class="empty-icon"><Icon name="commit" size={24} /></span>
          <strong>没有可查看的提交</strong>
          <p>左侧列表里出现提交后，这里显示所选提交的文件和差异。</p>
        </div>
      {/if}
    </div>
  </div>
  {#if multiBranchOpen && multiBranchAnchor}
    <Popover
      anchor={multiBranchAnchor}
      label="多选历史分支"
      placeholder="搜索本地或远程分支"
      searchLabel="搜索多选分支"
      width={340}
      maxHeight={420}
      bind:query={multiBranchQuery}
      bind:active={multiBranchActive}
      count={multiBranchView.visibleBranches.length}
      onChoose={(index) => {
        const picked = multiBranchView.visibleBranches[index];
        if (picked) toggleMultiBranch(picked.name);
      }}
      onClose={(refocus) => {
        multiBranchOpen = false;
        if (refocus) void tick().then(() => multiBranchAnchor?.focus({ preventScroll: true }));
      }}
    >
      {#snippet notice()}
        {#if multiBranchLimitNotice}
          <div class="history-multi-branch-notice warn" role="alert" data-multi-branch-limit-warning>
            <Icon name="alert" size={13} />
            <span>{multiBranchLimitNotice}</span>
          </div>
        {:else if multiBranchError}
          <div class="history-multi-branch-notice error" role="alert">
            <Icon name="alert-circle" size={13} />
            <span>{multiBranchError}</span>
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => void loadMultiBranchList()}>重试</button>
          </div>
        {/if}
      {/snippet}
      {#snippet list(listId)}
        {#if multiBranchLoading && multiBranchView.visibleBranches.length === 0}
          <p class="branch-popover-empty"><span class="spinner"></span> 正在读取分支列表</p>
        {:else if multiBranchView.visibleBranches.length === 0}
          <p class="branch-popover-empty">没有匹配的分支</p>
        {:else}
          <div class="history-multi-branch-list" role="presentation">
            {#each multiBranchView.rows as row (row.key)}
              {#if row.kind === "heading"}
                <div class="history-multi-branch-heading">{row.text}</div>
              {:else if row.kind === "group"}
                <button
                  type="button"
                  class="history-multi-branch-group"
                  data-multi-branch-group={row.prefix}
                  aria-expanded={row.open}
                  aria-label={`${row.open ? "收起" : "展开"}分组 ${row.prefix}`}
                  tabindex="-1"
                  onclick={() => toggleMultiBranchGroup(row)}
                >
                  <Icon name={row.open ? "chevron-down" : "chevron-right"} size={12} />
                  <span>{row.prefix}</span>
                  <span class="count">{row.count}</span>
                </button>
              {:else}
                {@const checked = selectedBranchSet.has(row.branch.name)}
                <button
                  type="button"
                  id={`${listId}-${row.index}`}
                  class="history-multi-branch-option"
                  class:active={row.index === multiBranchActive}
                  class:selected={checked}
                  role="option"
                  aria-selected={checked}
                  data-index={row.index}
                  data-multi-branch-option={row.branch.name}
                  tabindex="-1"
                  onmousemove={() => (multiBranchActive = row.index)}
                  onclick={() => toggleMultiBranch(row.branch.name)}
                >
                  <span class="history-multi-branch-check" class:checked aria-hidden="true">
                    {#if checked}<Icon name="check" size={11} />{/if}
                  </span>
                  <Icon name={row.branch.remote ? "cloud" : "branch"} size={13} />
                  <span class="truncate">{row.branch.name}</span>
                  {#if row.branch.current}<span class="branch-picker-tag">当前</span>{/if}
                  {#if row.branch.remote}<span class="branch-picker-tag remote">远程</span>{/if}
                </button>
              {/if}
            {/each}
          </div>
        {/if}
      {/snippet}
      {#snippet foot()}
        <div class="history-multi-branch-foot">
          <span class="history-multi-branch-count" data-multi-branch-count>已选 {selectedBranches.length} / {MAX_HISTORY_SCOPE_BRANCHES}</span>
          <span class="spacer"></span>
          {#if selectedBranches.length > 0}
            <button type="button" class="btn btn-ghost btn-sm" data-multi-branch-clear onclick={clearMultiBranches}>清空</button>
          {/if}
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-multi-branch-done
            onclick={() => {
              multiBranchOpen = false;
              void tick().then(() => multiBranchAnchor?.focus({ preventScroll: true }));
            }}
          >完成</button>
        </div>
      {/snippet}
    </Popover>
  {/if}

  {#if menu}
    <ContextMenu request={menu} onClose={() => (menu = null)} />
  {/if}

  {#if checkoutTarget}
    <ConfirmDialog
      title={checkoutTag ? "检出标签" : "检出此提交"}
      titleId="checkout-commit-title"
      icon="commit"
      tone="default"
      message={checkoutTag ? `检出标签 ${checkoutTag} 指向的提交，进入游离 HEAD？` : "检出这个提交，进入游离 HEAD？"}
      targets={[{ icon: checkoutTag ? "tag" : "commit", name: checkoutTag ?? shortOid(checkoutTarget.oid), detail: `${checkoutTag ? `${shortOid(checkoutTarget.oid)} · ` : ""}${commits.find((item) => item.oid === checkoutTarget?.oid)?.summary ?? checkoutTarget.summary}` }]}
      targetsLabel="要检出的提交"
      secondaryLabel={checkoutTag ? "改为新建分支…" : undefined}
      onSecondary={checkoutTag
        ? () => {
            const target = checkoutTarget;
            const tagName = checkoutTag;
            checkoutTarget = null;
            checkoutTag = null;
            if (target && tagName) {
              if (onCreateBranchFrom) onCreateBranchFrom({ oid: target.oid, label: `标签 ${tagName}`, tag: tagName, worktree: false });
              else branchFrom = { oid: target.oid, summary: target.summary, name: "", checkout: true, busy: false, error: null, label: `标签 ${tagName}` };
            }
          }
        : undefined}
      notes={[
        { tone: "info", text: "当前分支不会移动；之后的提交不会带动任何分支。" },
        { tone: "ok", text: "如果未提交的修改会被覆盖，则不会切换，仓库保持原样。" },
      ]}
      confirmLabel="检出"
      confirmIcon="commit"
      busy={checkoutBusy}
      error={checkoutError}
      onConfirm={() => void confirmCheckout()}
      onCancel={() => {
        if (!checkoutBusy) {
          checkoutTarget = null;
          checkoutTag = null;
        }
      }}
    />
  {/if}

  {#if branchFrom}
    <Modal
      title={branchFrom.label ? `基于${branchFrom.label}新建分支` : "从此提交新建分支"}
      titleId="branch-from-commit-title"
      icon="branch"
      size="sm"
      description={branchFrom.label ? `起点：${branchFrom.label}（${shortOid(branchFrom.oid)}）` : `起点：${shortOid(branchFrom.oid)} ${branchFrom.summary}`}
      locked={branchFrom.busy}
      onClose={() => (branchFrom = null)}
    >
      <label class="label" for="branch-from-name">分支名称</label>
      <input
        id="branch-from-name"
        class="input"
        data-autofocus
        placeholder="例如 hotfix/login"
        autocomplete="off"
        spellcheck="false"
        bind:value={branchFrom.name}
        title={branchFrom.busy ? BUSY_REASON : undefined}
        disabled={branchFrom.busy}
        onkeydown={(event) => {
          if (event.key === "Enter" && !isImeComposing(event)) {
            event.preventDefault();
            void confirmBranchFrom();
          }
        }}
      />
      <label class="switch">
        <input type="checkbox" bind:checked={branchFrom.checkout} title={branchFrom.busy ? BUSY_REASON : undefined} disabled={branchFrom.busy} />
        <span>创建后切换过去</span>
      </label>
      <p class="hint">
        {branchFrom.checkout
          ? "切换沿用分支切换的保护：会覆盖未提交修改时停下，分支已创建但不切换。"
          : "只创建分支，当前分支和工作区都不变。"}
      </p>
      {#if branchFrom.error}<div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{branchFrom.error}</span></div>{/if}
      {#snippet footer()}
        <button type="button" class="btn btn-secondary" title={branchFrom?.busy ? "写入完成后才能取消" : undefined} disabled={branchFrom?.busy} onclick={() => (branchFrom = null)}>取消</button>
        <span class="spacer"></span>
        <button
          type="button"
          class="btn btn-primary"
          title={branchFrom?.busy ? BUSY_REASON : !branchFrom?.name.trim() ? "先填写分支名称" : undefined}
          disabled={branchFrom?.busy || !branchFrom?.name.trim()}
          onclick={confirmBranchFrom}
        >
          {#if branchFrom?.busy}<span class="spinner"></span>{:else}<Icon name="plus" size={14} />{/if}
          {branchFrom?.checkout ? "创建并切换" : "创建分支"}
        </button>
      {/snippet}
    </Modal>
  {/if}
</section>

<RecoveryActions
  bind:this={recovery}
  {opened} {disabled} {nextId} {onFailure}
  variant="headless"
  onSnapshot={(snapshot) => { onGeneration(snapshot.generation); onSnapshot?.(snapshot); }}
  onNotice={(message) => onNotice?.(message)}
  onMerge={() => onMerge?.()}
/>
<style>
  /* R19 历史详情头部可收起：矮窗口默认收成单行标题。 */
  .commit-title-row {
    display: flex;
    align-items: flex-start;
    gap: var(--space-4);
    min-width: 0;
  }
  .commit-title-row .commit-title {
    flex: 1;
    min-width: 0;
  }
  .commit-title.folded {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .commit-head-fold {
    flex: none;
  }
  .commit-head-fold[aria-expanded="true"]:not(:hover) {
    background: transparent;
    color: var(--fg-subtle);
  }
  /* 拓扑只是一条紧凑的竖条：每行只画自己的竖线、节点和行内斜线，没有全尺寸历史 SVG。
     绘图段不放在行里：行有圆角与溢出裁切（不同 WebView 对 overflow-x: clip 的支持也不一致），
     线画在行里会在行与行之间断开。绘图层与行同处虚拟空间，每段占满 ROW_HEIGHT 的行槽，
     上一段的底边就是下一段的顶边；横向位置对齐行内的等宽占位（行左缩进 + 1px 边框 + 左内边距）。 */
  .hr-graph-slot { flex: none; display: block; height: 1px; }
  .hr-graph-layer { position: absolute; inset: 0; z-index: 1; pointer-events: none; }
  .hr-graph {
    position: absolute;
    left: calc(var(--space-8) * 2 + 1px);
    display: block;
    width: var(--graph-width);
    pointer-events: none;
  }
  .hr-graph > svg { display: block; overflow: visible; }
  .hr-graph .graph-line { fill: none; stroke: var(--lane); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  /* 结果外父提交的短尾：虚线、降低不透明度，和真实连线区分开。 */
  .hr-graph .graph-line.outside { stroke-dasharray: 2 3; opacity: 0.55; }
  .hr-graph .node { fill: var(--surface); stroke: var(--lane); stroke-width: 2; }
  /* HEAD 用实心节点区分当前上下文，和选中底色、引用胶囊互不替代。 */
  .hr-graph .node.head { fill: var(--lane); }
  .hr-graph-more {
    position: absolute;
    right: 0;
    bottom: 3px;
    padding: 0 2px;
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-size: var(--text-micro);
    line-height: 12px;
  }
  .history-graph-toggle.active { color: var(--accent-text); }
  /* 引用收起入口与胶囊同高，收起后仍能看出有几个引用。 */
  .refs-toggle {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex: none;
    height: 18px;
    padding: 0 var(--space-6);
    border: 1px solid var(--control-border);
    border-radius: var(--radius-xs);
    background: transparent;
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }
  .refs-toggle:hover { border-color: var(--control-border-hover); background: var(--hover); color: var(--fg); }
  .signature-badge:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }

  .history-filter-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    min-width: 0;
  }
  .history-filter-section + .history-filter-section {
    padding-top: var(--space-8);
    border-top: 1px solid var(--border);
  }
  .history-filter-section-title {
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
    line-height: 1.2;
  }

  .history-pickaxe-row {
    display: flex;
    align-items: center;
    gap: var(--space-6);
  }
  .history-pickaxe-row > .field {
    flex: 1 1 auto;
    min-width: 0;
  }
  .history-filter-toggles {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-6) var(--space-12);
    padding-top: var(--space-2);
  }
  .history-opt-check {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .history-opt-check input {
    margin: 0;
  }

  /* R6：提交行上的储藏节点徽标（克制展示、可点击直达 StashPanel）。 */
  .stash-pill {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex: none;
    height: 17px;
    padding: 0 var(--space-6);
    border: 1px solid var(--border);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    line-height: 1;
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .stash-pill:hover {
    border-color: var(--accent);
    background: var(--accent-softer);
    color: var(--accent-text);
  }
  .stash-pill:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }

  /* R3：提交行上的 Bisect 状态徽标。 */
  .bisect-badge {
    display: inline-flex;
    align-items: center;
    flex: none;
    height: 17px;
    padding: 0 var(--space-6);
    border-radius: var(--radius-xs);
    font-size: var(--text-xs);
    font-weight: 600;
    line-height: 1;
  }
  .bisect-badge.bad,
  .bisect-badge.culprit {
    background: var(--danger-soft);
    color: var(--danger-text);
  }
  .bisect-badge.good {
    background: var(--success-soft);
    color: var(--success-text);
  }
  .bisect-badge.skip {
    background: var(--surface-3);
    color: var(--fg-muted);
  }
  .bisect-badge.current {
    background: var(--warning-soft);
    color: var(--warning-text);
  }

  /* R1/R6：历史范围、HEAD 定位与嵌套目录树样式。 */
  .history-scope-row {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .history-scope-row > :global(.branch-picker) {
    flex: 1 1 auto;
    min-width: 0;
  }
  .history-head-notice {
    flex-wrap: wrap;
    gap: var(--space-6);
  }
  .history-tree-actions {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding: 0 var(--space-8) var(--space-4);
  }
  .file-dir.tree-dir.focused {
    background: var(--hover);
    outline: 2px solid var(--focus);
    outline-offset: -2px;
    border-radius: var(--radius-xs);
  }
  .history-locate-head {
    color: var(--accent-text);
    font-weight: var(--weight-medium);
  }
  .history-locate-head:hover {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .history-locate-head:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }
  .history-multi-branch-notice {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    padding: var(--space-6) var(--space-10);
    border-bottom: 1px solid var(--border);
    font-size: var(--text-xs);
  }
  .history-multi-branch-notice.warn {
    background: var(--warning-soft);
    color: var(--warning-text);
  }
  .history-multi-branch-notice.error {
    background: var(--danger-soft);
    color: var(--danger-text);
  }
  .history-multi-branch-list {
    display: flex;
    flex-direction: column;
    padding: var(--space-4);
    gap: 1px;
  }
  .history-multi-branch-heading {
    padding: var(--space-6) var(--space-8) var(--space-2);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
  }
  .history-multi-branch-group {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    width: 100%;
    height: 28px;
    padding: 0 var(--space-8);
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--fg-muted);
    font-size: var(--text-xs);
    text-align: left;
    cursor: pointer;
  }
  .history-multi-branch-group:hover {
    background: var(--hover);
    color: var(--fg);
  }
  .history-multi-branch-group .count {
    margin-left: auto;
    color: var(--fg-subtle);
  }
  .history-multi-branch-option {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    width: 100%;
    height: 30px;
    padding: 0 var(--space-8);
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--fg);
    font-size: var(--text-sm);
    text-align: left;
    cursor: pointer;
  }
  .history-multi-branch-option.active,
  .history-multi-branch-option:hover {
    background: var(--hover);
  }
  .history-multi-branch-option.selected {
    background: var(--accent-softer);
  }
  .history-multi-branch-check {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 14px;
    height: 14px;
    border: 1px solid var(--control-border-hover);
    border-radius: 3px;
    background: var(--surface);
    color: var(--accent-fg, #fff);
  }
  .history-multi-branch-check.checked {
    border-color: var(--accent);
    background: var(--accent);
  }
  .history-multi-branch-foot {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    width: 100%;
  }
  .history-multi-branch-count {
    font-size: var(--text-xs);
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
  }

  .history-view.reading-only > .history-layout,
  .history-view.reading-only > .history-wide-layout,
  .history-view.graph-only > .history-wide-layout { display: flex; min-width: 0; }
  .reading-only .history-canvas-pane,
  .reading-only .history-pane,
  .reading-only .history-layout > :global(.resizer),
  .reading-only .history-wide-layout > :global(.resizer),
  .graph-only .history-wide-layout > :global(.resizer),
  .graph-only .history-detail { display: none; }
  .reading-only .history-detail, .graph-only .history-canvas-pane { flex: 1; }
  .history-reading-bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-6);
    padding: var(--space-6) var(--space-12);
    background: var(--surface-list);
    border-bottom: 1px solid var(--border);
    color: var(--fg-muted);
    font-size: var(--text-sm);
  }
  .reading-scope { flex: 1; min-width: 0; color: var(--fg-subtle); }
  .reading-position { font-variant-numeric: tabular-nums; }
  .commit-head .read-commit { flex: none; }
  .detail-head {
    gap: var(--space-2) var(--space-10);
    padding: var(--space-6) var(--space-12) var(--space-4);
  }
  .detail-head.folded { align-items: center; padding-block: var(--space-4); }
  .detail-head .commit-title { font-size: var(--text-md); line-height: 1.25; }
  .detail-head .commit-byline { gap: var(--space-2) var(--space-6); line-height: 1.25; }
  .detail-head .commit-body { line-height: 1.35; }
  .commit-diff :global(.diff-toolbar) { min-height: 30px; padding-block: var(--space-2); }
  .union-commits[hidden] { display: none; }
  .union-commits { max-height: min(152px, 28%); }
  .union-head.compact { border-bottom: 1px solid var(--border); }
  .union-head .commit-facts { flex-wrap: wrap; justify-content: flex-end; }
  .union-head.compact .commit-head-main .union-hint:not(.warn):not([data-direct-compare-note]) { display: none; }
  .union-head { grid-template-columns: minmax(170px, 1fr) minmax(0, auto); }
  .commit-files { background: var(--surface-list); }
  .commit-files-head { min-height: 28px; padding-block: var(--space-2); border-bottom: 1px solid var(--border); margin-bottom: 0; }
  @container history-detail (max-width: 720px) {
    .union-head { grid-template-columns: minmax(0, 1fr); }
    .union-head .commit-facts { grid-column: 1; grid-row: auto; justify-content: flex-start; }
    .commit-files.collapsed .history-tree-actions { display: none; }
    .commit-files.collapsed .commit-files-head { margin-bottom: 0; border-color: transparent; }
    .commit-files-head { min-height: var(--control-h-34); }
    .detail-head { gap: var(--space-4) var(--space-10); padding-inline: var(--space-12); }
    .history-view-mode button > span { display: none; }
    .history-view-mode button { width: var(--control-h-30); padding: 0; }
  }
  @container history-detail (min-width: 478px) and (max-width: 600px) {
    .detail-head.folded .commit-title-row { grid-column: 1; }
    .detail-head.folded > .commit-facts { grid-column: 2; grid-row: 1; }
  }
  .history-row .hr-meta :global(.ref-more-btn) {
    display: inline-flex;
    align-items: center;
    height: 17px;
    padding: 0 var(--space-4);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
    font-weight: var(--weight-medium);
  }
  .history-row .hr-meta :global(.ref-more-btn:hover) {
    background: var(--hover);
    color: var(--fg);
  }
  @container history-list (max-width: 430px) {
    .history-row .stash-pill { width: var(--control-h-22); justify-content: center; padding-inline: 0; }
    .history-row .stash-pill > span { display: none; }
    .history-row .hr-meta { gap: var(--space-4); }
    .history-row .hr-meta :global(.ref-pill.lead) { flex: 0 1 auto; max-width: min(192px, 60%); }
    .history-row .hr-meta .hr-author { min-width: 2.5em; flex: 0 1 auto; }
    .history-row .hr-meta .hr-time { flex: none; font-variant-numeric: tabular-nums; }
  }
  @container history-list (max-width: 300px) {
    .history-row .hr-meta .hr-author, .history-row .hr-meta .hr-dot { display: none; }
    .history-row .hr-meta .hr-merge { font-size: 0; gap: 0; }
  }
  /* R5：宽画布提交历史图谱表格、双分栏布局、合并折叠与外部引用聚焦样式。 */
  .history-wide-layout {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: grid;
    overflow: hidden;
  }
  .history-wide-layout.split-top-bottom {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: var(--wide-list-h, 300px) 1px minmax(0, 1fr);
  }
  .history-wide-layout.split-left-right {
    grid-template-columns: var(--wide-list-w, 520px) 1px minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
  }
  .history-canvas-pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--surface-list);
    container-type: inline-size;
    container-name: history-canvas;
  }
  .history-wide-toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    flex: none;
    min-width: 0;
    padding: var(--space-6) var(--space-8) var(--space-4);
  }
  .history-wide-scope {
    flex: 0 1 280px;
    min-width: 148px;
    max-width: 340px;
  }
  .history-wide-search {
    flex: 1 1 180px;
    min-width: 120px;
    background: var(--surface);
  }
  .history-wide-actions {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    flex: none;
  }
  .history-wide-subbar {
    flex: 0 1 auto;
    min-height: 0;
    max-height: min(110px, 32%);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: var(--space-6) var(--space-10);
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
  }
  .history-wide-subbar.expanded {
    max-height: min(220px, 48%);
    border: 0;
    padding: 0;
  }
  .history-more-filters {
    z-index: var(--z-menu);
    padding: 0;
    gap: 0;
    background: var(--surface);
    border: 1px solid var(--border);
    box-shadow: var(--shadow-lg);
    outline: none;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .history-filter-header, .history-filter-actions {
    display: flex;
    gap: var(--space-8);
    align-items: center;
    padding: var(--space-10) var(--space-16);
    color: var(--fg-subtle);
    font-size: var(--text-sm);
    background: var(--surface-list);
    margin: 0;
  }
  .history-filter-header { border-bottom: 1px solid var(--border); }
  .history-filter-header strong { color: var(--fg); font-size: var(--text-base); }
  .history-filter-header button { margin-left: auto; }
  .history-filter-actions { justify-content: space-between; border-top: 1px solid var(--border); }
  .history-filter-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-16);
    padding: var(--space-16);
  }
  .history-filter-grid.single { grid-template-columns: 1fr; }
  .history-filter-section { gap: var(--space-10); }
  .history-filter-section-title { font-size: var(--text-sm); color: var(--fg); }
  .history-filter-grid .history-filter-section + .history-filter-section {
    padding-top: 0;
    border-top: none;
    padding-left: var(--space-16);
    border-left: 1px solid var(--border);
  }
  .history-filter-toggles { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--space-12); padding-top: var(--space-8); }
  .history-opt-check { font-size: var(--text-sm); gap: var(--space-6); }
  .history-author-suggestions { max-height: 166px; overscroll-behavior: contain; }
  .history-list:focus-visible:has(.keyboard-current) { outline: none; }
  .history-list:focus-visible .history-row[aria-selected="true"]:not(.keyboard-current) { outline: none; }

  .history-external-ref-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    max-width: 240px;
    height: var(--control-h-26);
    padding: 0 var(--space-4) 0 var(--space-8);
    border: 1px solid var(--control-border);
    border-radius: var(--radius-pill);
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    min-width: 0;
  }
  .history-external-ref-clear {
    display: grid;
    place-items: center;
    flex: none;
    width: var(--control-h-18);
    height: var(--control-h-18);
    border: none;
    border-radius: var(--radius-pill);
    background: transparent;
    color: inherit;
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .history-external-ref-clear:hover {
    background: var(--hover);
  }
  .history-external-ref-clear:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 0;
  }

  .history-table-head {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex: none;
    height: var(--control-h-24);
    background: var(--surface-list);
    padding: 0 calc(var(--space-6) + var(--space-10) + 1px) 0 calc(var(--space-6) + var(--space-8) + 1px);
    border-bottom: 1px solid var(--border);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    user-select: none;
  }
  .history-table-head .history-pager {
    display: flex;
    min-height: 0;
    padding: 0;
  }
  .history-table-head .pager-range {
    padding: 0;
    color: inherit;
    font-size: inherit;
  }
  .history-table-head .history-pager .btn {
    height: var(--control-h-20);
    padding: 0 var(--space-6);
    font-size: var(--text-xs);
  }
  .ht-col {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ht-col-graph {
    flex: none;
    width: var(--graph-width);
  }
  .ht-col-summary {
    flex: 1 1 auto;
    min-width: 0;
  }
  .ht-col-author,
  .hr-col-author {
    flex: none;
    width: 120px;
    min-width: 0;
  }
  .ht-col-time,
  .hr-col-time {
    flex: none;
    width: 84px;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .ht-col-hash,
  .hr-col-hash {
    flex: none;
    width: 68px;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  .history-list.wide-table {
    background: var(--surface);
    flex: 1 1 68px;
    min-height: 36px;
  }
  .history-list.wide-table .history-row.wide-row {
    left: var(--space-6);
    right: var(--space-6);
    align-items: center;
    gap: var(--space-8);
    padding: 0 var(--space-10) 0 var(--space-8);
    border-radius: var(--radius-sm);
  }
  .history-list.wide-table .history-row.wide-row[aria-selected="true"]::before {
    top: var(--space-6);
    bottom: var(--space-6);
  }
  .history-list.wide-table .hr-graph {
    left: calc(var(--space-6) + var(--space-8) + 1px);
  }
  .hr-cell-main {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
  }
  .history-list.wide-table .wide-row .hr-cell-main :global(.ref-pill),
  .history-list.wide-table .wide-row .hr-cell-main :global(.ref-pill.lead) {
    flex: 0 1 auto;
    min-width: 0;
    max-width: min(160px, 42%);
  }
  .history-list.wide-table .wide-row .hr-summary {
    flex: 1 1 80px;
    min-width: min(56px, 45%);
    font-weight: var(--weight-normal);
  }
  .history-list.wide-table .wide-row[aria-selected="true"] .hr-summary {
    font-weight: var(--weight-medium);
  }
  /* 约定式提交前缀：类型着色、范围退到弱化色，扫一眼就能分出功能与修复。 */
  .hr-prefix {
    font-weight: var(--weight-medium);
    color: var(--fg-muted);
  }
  .hr-prefix.feat { color: var(--success-text); }
  .hr-prefix.fix { color: var(--warning-text); }
  .hr-prefix.change { color: var(--info-text); }
  .hr-prefix.revert { color: var(--danger-text); }
  .hr-prefix-scope {
    font-weight: var(--weight-normal);
    color: var(--fg-muted);
  }
  .hr-col-author {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    overflow: hidden;
  }
  .history-list.wide-table .history-row .hr-table-avatar,
  .history-list.wide-table.with-graph .history-row .hr-table-avatar {
    display: inline-grid;
    width: var(--control-h-18);
    height: var(--control-h-18);
    margin-top: 0;
    flex: none;
    font-size: var(--text-micro);
  }
  .hr-col-time {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .hr-col-hash {
    white-space: nowrap;
  }

  .merge-collapse-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    flex: none;
    height: var(--control-h-18);
    padding: 0 var(--space-4);
    border: 1px solid var(--control-border);
    border-radius: var(--radius-xs);
    background: var(--surface-2);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .merge-collapse-btn:hover {
    border-color: var(--control-border-hover);
    background: var(--hover);
    color: var(--fg);
  }
  .merge-collapse-btn.collapsed {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .merge-collapse-btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .merge-collapse-count {
    font-weight: var(--weight-semibold);
    line-height: 1;
  }

  @container history-canvas (max-width: 780px) {
    .history-wide-scope {
      flex: 0 1 220px;
      max-width: 260px;
    }
  }

  @container history-canvas (max-width: 620px) {
    .history-wide-toolbar {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
    }
    .history-wide-scope { min-width: 0; max-width: none; grid-area: 1 / 1; }
    .history-wide-actions { grid-area: 1 / 2; }
    .history-wide-search, .history-wide-toolbar > .btn, .history-wide-toolbar > .history-file-scope,
    .history-wide-toolbar > .history-external-ref-chip { grid-column: 1 / -1; }
    .history-row .stash-pill { width: var(--control-h-22); justify-content: center; padding-inline: 0; }
    .history-row .stash-pill > span { display: none; }
  }

  /* 宽画布 900×600 与左右分栏窄容器渐进收紧次要列，保证图谱、Ref、摘要与短哈希始终可读且零横向溢出。 */
  @container history-canvas (max-width: 680px) {
    .ht-col-author,
    .hr-col-author {
      width: 92px;
    }
    .ht-col-time,
    .hr-col-time {
      width: 68px;
    }
    .ht-col-hash,
    .hr-col-hash {
      width: 60px;
    }
  }
  @container history-canvas (max-width: 520px) {
    .ht-col-time,
    .hr-col-time {
      display: none;
    }
    .history-list.wide-table .wide-row .hr-cell-main :global(.ref-pill),
    .history-list.wide-table .wide-row .hr-cell-main :global(.ref-pill.lead) {
      max-width: min(108px, 38%);
    }
  }
  @container history-canvas (max-width: 400px) {
    .ht-col-author,
    .hr-col-author {
      display: none;
    }
    .history-list.wide-table .wide-row .hr-cell-main :global(.ref-pill),
    .history-list.wide-table .wide-row .hr-cell-main :global(.ref-pill.lead) {
      max-width: min(84px, 34%);
    }
  }

  /* 左栏收到很窄时先让出拓扑宽度，把横向空间留给提交说明。 */
  @container history-list (max-width: 260px) {
    .hr-graph, .hr-graph-slot { display: none; }
  }
</style>
