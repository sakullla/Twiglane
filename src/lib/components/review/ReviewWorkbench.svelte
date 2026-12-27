<script lang="ts">
  import { onDestroy, setContext, tick, untrack, type Snippet } from "svelte";
  import * as apiModule from "../../api";
  import { isRemoteRepositoryKey } from "../../remote-worktree";
  import { codePrefs, setDiffLayout } from "../../code-prefs.svelte";
  import { FULL_FILE_CONTEXT, type HunkNavReport } from "../../diff";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "../../diff-prefs.svelte";
  import { normalizeError } from "../../errors";
  import { shortOid } from "../../history";
  import { branchLabel, filterRows, groupFiles, parentDirectory } from "../../labels";
  import { LatestReadQueue } from "../../latest-read";
  import { copyPathEntries, joinMenuGroups, repoAbsolutePath, revealInSystemLabel } from "../../menu-helpers";
  import {
    anchorKey,
    anchorLabel,
    clearCommentDraft,
    commentDraft,
    setCommentDraft,
    type ReviewComment,
    type ReviewCommentAnchor,
    type StaleCommentBatch,
  } from "../../review-comments.svelte";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import InlineCommentEditor from "./InlineCommentEditor.svelte";
  import InlineCommentThread from "./InlineCommentThread.svelte";
  import ReviewCommentsDrawer from "./ReviewCommentsDrawer.svelte";
  import ReviewOutline from "./ReviewOutline.svelte";
  import ReviewPopover from "./ReviewPopover.svelte";
  import type { LocalReviewSession } from "../../local-review.svelte";
  import type {
    AppFailure,
    ChangeKind,
    CompareFiles,
    DiffAlgorithm,
    DiffResponse,
    FileChange,
    FileRow,
    FileSelection,
    OpenedRepository,
    PreviewSources,
    TaskFileChange,
    TaskRequest,
    TaskReview,
    TaskSummary,
  } from "../../types";
  import {
    ALL_VIEWED,
    fileNavState,
    nextUnreviewedAfter,
    noMoreUnviewedAfter,
    reviewLayoutTier,
    reviewQueue,
    sameSelection,
    type FileNavState,
    type ReviewQueueState,
  } from "../../ui";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "../ContextMenu.svelte";
  import Icon from "../Icon.svelte";
  import LineCounts from "../LineCounts.svelte";
  import MultiFileDiff from "../MultiFileDiff.svelte";
  import PaneResizer from "../PaneResizer.svelte";
  import { clampWidth } from "../../layout";
  import {
    clearRevocations,
    REVOCATION_LABELS,
    saveWorkbenchExtras,
    hasWorkbenchState,
    saveWorkbenchState,
    workbenchExtras,
    workbenchState,
    type ReviewDiffMode,
    type ReviewScrollAnchor,
  } from "../../review-workbench.svelte";
  import { REVIEW_SCOPE_DETAILS, type ReviewScopeDetails } from "./scope-details";
  import ReviewStatePanel, { type ReviewStateAction, type ReviewStateKind } from "./ReviewStatePanel.svelte";

  /**
   * 审查进度交给外壳的控制面：来源菜单的进度与 Alt+M 都读/走这一份。
   * total 是任务真实文件数（不受搜索影响），reviewed 是其中已看的个数。
   */
  export interface ReviewQueueControl {
    total: number;
    reviewed: number;
    /** 切换一个文件的已看：勾上时确认快照、折叠并跳到下一个未看文件；取消时展开。 */
    toggle: (path: string) => void;
  }

  /** 外壳决定的整页状态（没有来源、来源失效、版本不兼容）：优先于任务读取状态显示。 */
  export interface ReviewWorkbenchBlock {
    kind: ReviewStateKind;
    title: string;
    message: string;
    detail?: string | null;
    actions?: ReviewStateAction[];
  }

  /**
   * 审查工作台：cliora 审查链接带来的起点到当前工作区的最终结果（任务净差异）。
   *
   * 布局只有一条主路径：左边是目录（文件搜索 + 每个文件一个「已看」勾选），右边是全部任务文件
   * 的连续差异（文件头吸顶、可单独折叠），底部是一行完成栏。头部一行：来源、文件数与行数、
   * 已看进度、意见与详情浮层。没有单文件模式、筛选段、隐藏已审阅与「标记并继续」。
   *
   * 它只读：建立范围、浏览文件、看差异都走 task_review / load_task_diff，不切换分支、
   * 不写索引也不碰工作区；暂存、按块/行操作与编辑都在改动视图里做。
   *
   * 状态只有四种，而且互斥：
   * - no-baseline：没有任务范围（链接没带起点），不用 HEAD 或默认分支补缺；
   * - reading：正在读取，保留上一份结果但明确标出「读取中」；
   * - ready：完整读取成功，此时才可能出现「空任务」；
   * - failed：读取失败或任务范围失效，撤下结果并给出重新读取入口。
   */
  interface Props {
    opened: OpenedRepository;
    active?: boolean;
    watchDegraded?: boolean;
    /** 外壳选定的起点请求；没有起点时为 null，任务页停在选择状态。 */
    request: TaskRequest | null;
    nextId: () => number;
    fullFile: boolean;
    onFullFile: (next: boolean) => void;
    onGeneration: (generation: number) => void;
    onNotice?: (message: string) => void;
    onFailure?: (error: unknown) => void;
    onFileHistory?: (path: string) => void;
    /**
     * 逐行追溯：打开追溯窗口。revision 为 null 时追溯工作区当前内容（任务新侧），
     * 删除行追溯任务起点；line 是右键命中的行。
     */
    onBlameFile?: (path: string, revision?: string | null, line?: number | null, label?: string | null) => void;
    /** 复制一个相对路径（块标题菜单），反馈由外壳统一处理。 */
    onCopyPath?: (path: string) => void;
    onReadDocument?: (sources: PreviewSources, side: "old" | "new", trigger: HTMLElement | null) => void;
    onFileNav?: (nav: FileNavState | null) => void;
    /** 连续阅读没有单文件的改动块导航：挂载时报告 null，Alt+↑/↓ 说明不可用。 */
    onHunkNav?: (nav: HunkNavReport | null) => void;
    /** 任务范围的已看路径：与改动范围各自独立，互不作证。 */
    reviewed?: ReadonlySet<string>;
    /** 正在确认快照的文件。 */
    reviewBusy?: string | null;
    /** 已看确认或保存失败的说明：在提示槽位里以最高优先级显示。 */
    reviewNote?: string | null;
    /** 撤销一个文件的已看（以及没有 onMarkReviewed 时的勾选）。 */
    onToggleReview?: (path: string) => void;
    /** 复制一个或多个仓库相对路径，成功与失败反馈由外壳统一处理。 */
    onCopyPaths?: (paths: string[]) => void;
    /** 在系统文件管理器里显示这个文件（右键菜单）；不传时不显示入口。 */
    onReveal?: (path: string) => void;
    /** 右键菜单里「在文件管理器中显示」的文案（按平台）。 */
    revealLabel?: string;
    /**
     * 任务范围解析成功/撤下：外壳据此绑定快照 token 与进度记录。`generation` 是这次读取
     * 被校验过的仓库代次——范围形状不变、内容被改写时只有它前进。
     */
    onSnapshot?: (
      scope: { worktree: string; baselineOid: string; headOid: string; rangeVersion: string; generation: number } | null,
    ) => void;
    /** 当前文件（右侧视口最上面的文件）：命令面板的已看动作作用在这里。 */
    onSelection?: (path: string | null) => void;
    /** 未看导航（Alt+Shift+←/→）：与目录同一顺序。 */
    onReviewNav?: (nav: ReviewQueueState | null) => void;
    /** 历史顶部「任务净差异」行的摘要：读取状态、文件数与净行数。 */
    onSummary?: (summary: TaskSummary) => void;
    /** 是否显示：隐藏时保活，读取与选择都不丢。 */
    visible?: boolean;
    /** 当前任务范围的已存意见：外壳拥有这份状态，任务页只展示、编辑与预览。 */
    comments?: readonly ReviewComment[];
    /** 已挂意见的行身份，交给差异行上的气泡按钮标出。 */
    commentKeys?: ReadonlySet<string>;
    /** 上一条说明（意见已失效或这批已经准备好）：由外壳决定，这里只如实展示。 */
    commentNotice?: string | null;
    /** 当前意见范围的身份键：范围前进（提交、合入、内容改写）后，上一次意见动作的就地反馈随之收起。 */
    commentScopeKey?: string | null;
    onAddComment?: (anchor: ReviewCommentAnchor, body: string) => void;
    onEditComment?: (id: string, body: string) => void;
    onDeleteComment?: (id: string) => void;
    /** 当前来源最近失效的意见批次：抽屉里只读展示，只能复制。 */
    staleComments?: readonly StaleCommentBatch[];
    /** 复制文字（失效意见）：成功与失败的反馈由外壳统一处理。 */
    onCopyText?: (text: string, label: string) => void;
    /** 当前来源的 reviewId：界面状态按它保存与恢复；没有来源时为 null。 */
    workbenchId?: string | null;
    /** 左栏最上方的视图切换（与其他视图共用同一个 paneHead）。 */
    paneHead?: Snippet;
    /** 头部最左侧的来源身份：单来源是一行文字，多来源是紧凑的切换菜单（由外壳渲染）。 */
    sourceCard?: Snippet;
    /** 详情浮层里的来源部分（会话/审查 ID、Git 结果、关闭来源等），由外壳渲染；参数是关闭浮层。 */
    headDetails?: Snippet<[() => void]>;
    /** 恢复来源等一次性说明：在提示槽位里以最低优先级显示，可关闭。 */
    sourceNotice?: { text: string; onDismiss?: () => void } | null;
    /** 主区底部常驻完成栏（送回意见 / 返回 Cliora）。 */
    completion?: Snippet;
    /** 外壳决定的整页状态：没有来源、来源失效、版本不兼容。 */
    block?: ReviewWorkbenchBlock | null;
    /** 无起点状态的两个动作：查看普通历史、返回 Cliora。 */
    onShowHistory?: () => void;
    onReturnToCliora?: () => void;
    /**
     * 勾选已看：确认快照并标记，返回是否已标记成功。失败时停在原处，原因由外壳在提示槽位里说明。
     * 不传时退回 onToggleReview。
     */
    onMarkReviewed?: (path: string) => Promise<boolean>;
    /** 审查进度控制面（已看计数与切换）：交给外壳的命令与快捷键。 */
    onQueue?: (queue: ReviewQueueControl | null) => void;
    /** 本地独立审阅会话（R11）：非空时按工作区改动或两引用/提交范围只读加载，与 Cliora 来源隔离。 */
    localSession?: LocalReviewSession | null;
    /** 当前已读到的文件清单（供本地独立审阅导出 Markdown 使用）。 */
    onFilesSnapshot?: (files: readonly TaskFileChange[]) => void;
    /** 本地独立审阅：复制/导出结构化 Markdown 与显式关闭本地审阅。 */
    onCopyMarkdown?: () => void;
    onExportMarkdown?: () => void;
    exportBusy?: boolean;
    onCloseLocal?: () => void;
    /** R2：受控 Diff 算法（来自设置 → 仓库，默认 myers）。 */
    diffAlgorithm?: DiffAlgorithm;
  }

  let {
    opened,
    active = true,
    watchDegraded,
    request,
    nextId,
    fullFile,
    onFullFile,
    onGeneration,
    onFailure,
    onFileHistory,
    onBlameFile,
    onCopyPath,
    onReadDocument,
    onFileNav,
    onHunkNav,
    reviewed = new Set<string>(),
    reviewBusy = null,
    reviewNote = null,
    onToggleReview,
    onCopyPaths,
    onReveal,
    revealLabel = revealInSystemLabel(false),
    onSnapshot,
    onSelection,
    onReviewNav,
    onSummary,
    visible = true,
    comments = [],
    commentKeys = new Set<string>(),
    commentNotice = null,
    commentScopeKey = null,
    onAddComment,
    onEditComment,
    onDeleteComment,
    staleComments = [],
    onCopyText,
    workbenchId = null,
    paneHead,
    sourceCard,
    headDetails,
    sourceNotice = null,
    completion,
    block = null,
    onShowHistory,
    onReturnToCliora,
    onMarkReviewed,
    onQueue,
    localSession = null,
    onFilesSnapshot,
    onCopyMarkdown,
    onExportMarkdown,
    exportBusy = false,
    onCloseLocal,
    diffAlgorithm = "myers",
  }: Props = $props();

  const { api } = apiModule;

  function hasRemoteFeature(repo: string, feature: string): boolean {
    try {
      return typeof apiModule.remoteHasFeature === "function"
        ? apiModule.remoteHasFeature(repo, feature)
        : true;
    } catch {
      return true;
    }
  }

  let diffOptionsSupported = $derived(hasRemoteFeature(opened.summary.path, "diff_options"));
  let diffContextDisabledReason = $derived(
    isRemoteRepositoryKey(opened.summary.path) && !diffOptionsSupported ? "远端组件版本过旧，请升级后使用" : null,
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

  /** 这些错误说明「任务范围不再成立」，要撤下结果而不是把它当成一次普通读取失败。 */
  const RANGE_INVALID = new Set([
    "task_baseline_missing",
    "task_baseline_not_ancestor",
    "task_worktree_missing",
    "task_head_unborn",
    "task_head_changed",
    "task_version_unconfirmed",
    "task_scope_unconfirmed",
    "not_repository",
  ]);

  type Phase = "no-baseline" | "reading" | "ready" | "failed";

  /* 左侧目录可以拖动调宽（与提交文件栏同一套分隔条）；宽度是本机偏好，存在 localStorage。 */
  const TASK_FILES_WIDTH_KEY = "twiglane.taskFilesWidth";
  const DEFAULT_TASK_FILES_WIDTH = 300;
  const MIN_TASK_FILES_WIDTH = 220;
  const MIN_TASK_DIFF_WIDTH = 360;

  function readTaskFilesWidth(): number {
    try {
      const stored = Number(globalThis.localStorage?.getItem(TASK_FILES_WIDTH_KEY));
      return stored > 0 ? clampWidth(stored) : DEFAULT_TASK_FILES_WIDTH;
    } catch {
      return DEFAULT_TASK_FILES_WIDTH;
    }
  }

  function saveTaskFilesWidth(): void {
    try {
      globalThis.localStorage?.setItem(TASK_FILES_WIDTH_KEY, String(taskFilesWidth));
    } catch {
      // 本机偏好写不进去时只影响下次打开的初始宽度。
    }
  }

  /** 渲染宽度：容器窄时收紧，给差异区留足宽度，不改写已保存的宽度。 */
  function fitTaskFilesWidth(width: number, total: number): number {
    const wanted = Math.max(MIN_TASK_FILES_WIDTH, width);
    if (total <= 0) return wanted;
    return Math.max(MIN_TASK_FILES_WIDTH, Math.min(wanted, total - MIN_TASK_DIFF_WIDTH));
  }

  /** 工作台自身宽度：栏宽收紧与响应式三档都读它（每个工作台一个观察者，重排时更新）。 */
  function measureWidth(node: HTMLElement) {
    const read = () => {
      taskSplitWidth = node.clientWidth;
    };
    read();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    observer?.observe(node);
    return { destroy: () => observer?.disconnect() };
  }

  let taskFilesWidth = $state(readTaskFilesWidth());
  let taskSplitWidth = $state(0);
  let taskFilesShown = $derived(fitTaskFilesWidth(taskFilesWidth, taskSplitWidth));

  let task = $state.raw<TaskReview | null>(null);
  let phase = $state<Phase>("no-baseline");
  let failure = $state<AppFailure | null>(null);
  /** 任务范围失效（而不是一次可重试的读取失败）：重选起点是首要恢复动作。 */
  let invalidRange = $state(false);
  let query = $state("");
  /** 本地独立审阅支持筛选仅看未审阅文件；Cliora 模式下始终为 false，不改变既有审阅行为。 */
  let onlyUnreviewed = $state(false);
  let selected = $state<FileSelection | null>(null);
  /** 目录里点了一下：让右侧重新定位到这个文件的块首（即使它已经是当前文件）。 */
  let focusNonce = $state(0);
  let readSerial = 0;
  let reading = $state(false);
  const taskReads = new LatestReadQueue();
  let detailActive = $derived(active && visible && !block);

  onDestroy(() => {
    readSerial += 1;
    taskReads.close();
    onFileNav?.(null);
    onReviewNav?.(null);
    onQueue?.(null);
    // 已关闭的来源不再写回：关闭时清理过的记录不能被卸载重新建出来。
    if (boundId && hasWorkbenchState(boundId)) saveWorkbenchState(boundId, { scrollAnchor: readAnchor });
  });

  // 连续阅读的「上一处 / 下一处改动」由差异区跨文件上报；没有差异区（整页状态）时清空。
  $effect(() => {
    const showing = Boolean(task && !task.empty && !block && rows.length > 0);
    if (!showing) untrack(() => onHunkNav?.(null));
  });

  function toKind(file: TaskFileChange): ChangeKind {
    switch (file.status) {
      case "added":
        return "added";
      case "deleted":
        return "deleted";
      case "renamed":
        return "renamed";
      case "copied":
        return "copied";
      case "typeChanged":
        return "typeChanged";
      case "unmerged":
        return "unmerged";
      default:
        return "modified";
    }
  }

  /** 任务净结果映射成同一套 FileChange 行模型：目录与差异都复用现有组件。 */
  function toChange(file: TaskFileChange): FileChange {
    return {
      path: file.path,
      originalPath: file.originalPath,
      staged: "none",
      unstaged: toKind(file),
      untracked: file.untracked ?? false,
      unmerged: file.unmerged ?? false,
      rebuilt: file.rebuilt ?? false,
      // 任务只有一条最终结果：行数挂在未暂存一侧，目录才画得出 +/−。
      unstagedLines: {
        additions: file.additions ?? null,
        deletions: file.deletions ?? null,
        oldSize: file.oldSize ?? null,
        newSize: file.newSize ?? null,
      },
    };
  }

  /*
   * 工作台界面状态随交互按来源保存：当前文件、搜索、意见抽屉与阅读位置。
   * 统一/并排差异布局直接派生自全局持久化偏好 codePrefs.diffLayout，不在来源切换时被旧快照回滚。
   */
  const diffMode = $derived<ReviewDiffMode>(codePrefs.diffLayout);
  let restorePath: string | null = null;
  /** 最近一次阅读位置（最上面的文件 + 块内偏移）：滚动时更新，换来源、卸载时写回。 */
  let readAnchor: ReviewScrollAnchor | null = null;
  let boundId: string | null = null;
  $effect(() => {
    const id = workbenchId;
    untrack(() => {
      if (id === boundId) return;
      const previous = boundId;
      boundId = id;
      // 先把上一个来源的阅读位置记下来：滚动本身不会触发其他状态保存。
      // 已关闭的来源（记录已清理）不再写回。
      if (previous && hasWorkbenchState(previous)) saveWorkbenchState(previous, { scrollAnchor: readAnchor });
      // 换来源时不沿用上一个来源的选中项：新来源只恢复它自己的记录，没有记录时从第一个文件开始。
      if (previous !== null) selected = null;
      const saved = id ? workbenchState(id) : null;
      query = saved?.query ?? "";
      onlyUnreviewed = false;
      queueCollapsed = id ? workbenchExtras(id).queueCollapsed : false;
      viewedNote = null;
      commentsOpen = saved?.drawerOpen ?? false;
      restorePath = saved?.selectedPath ?? null;
      readAnchor = saved?.scrollAnchor ?? null;
      // 意见草稿按来源保存在草稿槽里：切换来源不丢，切回来时恢复（编辑中的意见回到它的线程里）。
      const draft = id ? commentDraft(id) : null;
      draftAnchor = draft?.anchor ?? null;
      draftBody = draft?.anchor ? draft.body : "";
      draftEditingId = draft?.anchor ? draft.editingId : null;
      threadAnchor = draft?.anchor && draft.editingId ? draft.anchor : null;
      commentError = null;
      commentFeedback = null;
      replacing = null;
    });
  });

  // 正在写的意见草稿写回当前来源的草稿槽：关闭来源与完成栏据此提示「草稿未保存」。
  // 编辑已有意见时只有改过才算草稿：打开编辑本身不会在关闭、返回时触发确认。
  $effect(() => {
    const anchor = draftAnchor;
    const body = draftBody;
    const editing = draftEditingId;
    const dirty = draftDirty;
    untrack(() => {
      const id = boundId;
      if (!id || workbenchId !== id) return;
      if (anchor && (!editing || dirty)) setCommentDraft(id, { anchor, body, editingId: editing });
      else clearCommentDraft(id);
    });
  });

  function persist(id: string): void {
    saveWorkbenchState(id, {
      selectedPath: selected?.path ?? null,
      diffMode: codePrefs.diffLayout,
      query,
      drawerOpen: commentsOpen,
      scrollAnchor: readAnchor,
    });
    saveWorkbenchExtras(id, { queueCollapsed });
  }

  // 当前文件、布局、搜索或意见列表变化时写回当前来源（只存界面状态，不存进度与意见）。
  $effect(() => {
    void selected;
    void diffMode;
    void query;
    void queueCollapsed;
    void commentsOpen;
    untrack(() => {
      if (boundId && workbenchId === boundId && task) persist(boundId);
    });
  });

  /** 挂载差异时恢复的阅读位置（只在挂载那一刻读一次）。 */
  function anchorForMount(): ReviewScrollAnchor | null {
    return readAnchor;
  }

  /** 任务文件按「目录 → 文件名」排序：目录、Alt+←/→、未看跳转与连续差异都按同一顺序走。 */
  function compareTaskFiles(left: TaskFileChange, right: TaskFileChange): number {
    const a = parentDirectory(left.path);
    const b = parentDirectory(right.path);
    return a === b ? left.path.localeCompare(right.path) : a.localeCompare(b);
  }
  let files = $derived([...(task?.files ?? [])].sort(compareTaskFiles).map(toChange));
  let queueCollapsed = $state(false);
  /** 勾完已看后到达末尾的就地说明：换文件时收起。 */
  let viewedNote = $state<string | null>(null);
  let commentCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const comment of comments) counts.set(comment.anchor.path, (counts.get(comment.anchor.path) ?? 0) + 1);
    return counts;
  });
  /** 全部任务行（已排序）：按路径找行不受搜索影响。 */
  let allRows = $derived.by(() => {
    const groups = groupFiles(files);
    return [...groups.conflicted, ...groups.unstaged, ...groups.staged];
  });
  /** 目录与连续差异的行：文件名搜索 + 本地审阅可选的「仅看未审阅」筛选。 */
  let rows = $derived.by(() => {
    const matched = filterRows(allRows, query);
    return localSession && onlyUnreviewed ? matched.filter((row) => !reviewed.has(row.path)) : matched;
  });
  let rowsByPath = $derived(new Map(allRows.map((row) => [row.path, row])));
  /** 失效撤销的原因：只对仍未重新勾选的文件显示。 */
  let revoked = $derived(workbenchId ? workbenchExtras(workbenchId).revoked : {});
  let revokedNotes = $derived(
    new Map(
      Object.entries(revoked)
        .filter(([path]) => !reviewed.has(path) && rowsByPath.has(path))
        .map(([path, item]) => [path, { label: `已撤销 · ${REVOCATION_LABELS[item.kind]}`, reason: item.reason }]),
    ),
  );
  // 重新勾选后原因就过时了：清掉，之后再撤销时不会把旧原因翻出来。
  $effect(() => {
    const id = workbenchId;
    const stale = Object.keys(revoked).filter((path) => reviewed.has(path));
    if (id && stale.length > 0) untrack(() => clearRevocations(id, stale));
  });
  let scopeKey = $derived(
    task
      ? `${task.worktree}|${task.baselineOid}|${task.headOid}|${task.rangeVersion}|ctx:${effectiveContext ?? DEFAULT_CONTEXT_LINES}|alg:${effectiveAlgorithm ?? "myers"}`
      : "",
  );

  /** 任务范围的进度：文件数来自任务本身，搜索不改变它。 */
  let reviewTotal = $derived(files.length);
  let reviewReviewed = $derived(files.filter((file) => reviewed.has(file.path)).length);
  let reviewNav: ReviewQueueState | null = $derived(
    files.length > 0 ? reviewQueue(rows, reviewed, selected, goToRow) : null,
  );
  /** 正在确认快照的文件（工作台自己发起的勾选）。 */
  let viewing = $state<string | null>(null);
  let viewBusy = $derived(viewing ?? reviewBusy);

  /**
   * 切换已看：取消时只撤销记录（文件随之展开）；勾上时先确认快照，成功后这个文件折叠，
   * 再去目录里排在它之后的下一个未看文件。到末尾就地说明，不回到开头；确认失败时停在原处。
   * 确认是异步的：等待期间用户换了文件（目录、快捷键、滚动）或换了来源时，迟到的确认只保留
   * 标记结果，不再自动跳转，也不写说明，不能覆盖用户更新的位置。
   */
  async function toggleViewed(path: string): Promise<void> {
    if (viewing !== null || reviewBusy === path || !rowOf(path)) return;
    if (reviewed.has(path)) {
      onToggleReview?.(path);
      viewedNote = null;
      return;
    }
    const order = rows;
    const origin = { nonce: focusNonce, path: selected?.path ?? null, source: boundId };
    let ok = false;
    if (onMarkReviewed) {
      viewing = path;
      try {
        ok = await onMarkReviewed(path);
      } finally {
        viewing = null;
      }
    } else if (onToggleReview) {
      onToggleReview(path);
      await tick();
      ok = reviewed.has(path);
    }
    if (!ok) return;
    if (origin.nonce !== focusNonce || origin.path !== (selected?.path ?? null) || origin.source !== boundId) return;
    const next = nextUnreviewedAfter(order, path, reviewed);
    if (next && rowOf(next.path)) {
      goToRow(next);
      viewedNote = null;
      return;
    }
    const remaining = files.filter((file) => !reviewed.has(file.path)).length;
    viewedNote = remaining === 0 ? ALL_VIEWED : noMoreUnviewedAfter(remaining);
  }

  $effect(() => {
    const control: ReviewQueueControl | null = task && !task.empty
      ? { total: reviewTotal, reviewed: reviewReviewed, toggle: (path) => void toggleViewed(path) }
      : null;
    onQueue?.(control);
  });


  /* 响应式三档：宽度由工作台自身测量；窄档里目录收成可切换的抽屉，主区用满宽度。 */
  let tier = $derived(reviewLayoutTier(taskSplitWidth));
  let narrowQueueOpen = $state(false);
  let queueHidden = $derived(tier === "narrow" ? !narrowQueueOpen : queueCollapsed);

  function toggleQueue(): void {
    if (tier === "narrow") narrowQueueOpen = !narrowQueueOpen;
    else queueCollapsed = !queueCollapsed;
  }

  let nav: FileNavState = $derived.by(() => {
    const index = rows.findIndex((row) => sameSelection(row, selected));
    return fileNavState(rows, index, goToRow, localSession ? "审阅文件" : "任务文件");
  });

  $effect(() => {
    onFileNav?.(nav);
  });

  $effect(() => {
    onReviewNav?.(reviewNav);
  });

  $effect(() => {
    onSelection?.(selected?.path ?? null);
  });

  /** 历史顶部那一行只需要一句话的摘要：状态、文件数与净行数，进度由外壳按审阅记录补上。 */
  $effect(() => {
    const current = task;
    onSummary?.({
      state: phase === "failed" ? "failed" : current ? (current.empty ? "empty" : "ready") : request ? "reading" : "none",
      reading,
      files: current?.filesTotal ?? 0,
      additions: current?.additions ?? 0,
      deletions: current?.deletions ?? 0,
      commits: current?.commitCount ?? 0,
      dirty: current?.dirty ?? false,
      baseline: current ? shortOid(current.baselineOid) : request ? shortOid(request.baseline) : "",
    });
  });

  function rowOf(path: string): FileRow | null {
    return rowsByPath.get(path) ?? null;
  }

  /** 定位到一个文件：右侧滚到它的块首（再点当前文件也会回到块首）。 */
  function goToRow(row: FileRow): void {
    selected = { path: row.path, side: row.side };
    focusNonce += 1;
    // 主动去了别的文件：「已全部看完」这类说明不再描述当前位置。
    viewedNote = null;
    // 窄档里目录是抽屉：选好文件就让出位置给差异。
    if (tier === "narrow") narrowQueueOpen = false;
  }

  /** 用户滚动到另一个文件：目录高亮跟过去，不再反向滚动差异。 */
  function followBlock(item: FileSelection): void {
    selected = item;
  }

  /** 把无效路径变成 null：任务刷新后按路径收敛选中，消失的文件不会留在界面上。 */
  function keep(item: FileSelection | null): FileSelection | null {
    if (!item) return null;
    return rowOf(item.path) ? { path: item.path, side: "unstaged" } : null;
  }

  /*
   * 原位意见：只在这里保存「哪一行、写了什么」。意见不改 Git、不写索引，也不触发 Agent；
   * 只有用户在完成栏点「送回」时外壳才会写交接文件。范围变化后外壳整体失效这批意见，
   * 这里不做任何行号重映射。
   *
   * 差异里同一时刻只展开一处意见行：锚点线程（点已有意见的标记）优先，其次是新意见草稿。
   * 草稿（新增或编辑）只有一份，存在当前来源的草稿槽里：切换文件、视图与来源都不丢。
   * 会把一份写了内容的草稿换掉的动作（在另一行新开草稿、编辑另一条）先确认。
   */
  let commentsOpen = $state(false);
  let draftAnchor = $state<ReviewCommentAnchor | null>(null);
  let draftBody = $state("");
  /** 正在编辑的已有意见；为 null 时草稿是一条新意见。 */
  let draftEditingId = $state<string | null>(null);
  let commentError = $state<string | null>(null);
  /** 展开中的锚点线程。 */
  let threadAnchor = $state<ReviewCommentAnchor | null>(null);
  /** 上一次意见动作的结果（添加、保存、删除、取消）：就地给读屏与视觉一个反馈。 */
  let commentFeedback = $state<string | null>(null);
  // 意见动作反馈只属于它发生时的那批意见：范围前进后那批已失效，「已添加意见」不能继续常驻。
  let feedbackScopeKey: string | null = null;
  $effect(() => {
    const key = commentScopeKey;
    untrack(() => {
      if (key === feedbackScopeKey) return;
      feedbackScopeKey = key;
      commentFeedback = null;
    });
  });
  /** 「在抽屉中定位」的目标卡片。 */
  let drawerFocus = $state<string | null>(null);
  /** 等待确认的「换掉草稿」动作。 */
  let replacing = $state<{ message: string; run: () => void } | null>(null);
  /** 差异是否已把意见行放到锚点处：false 表示锚点行不在差异里（没读到、被折叠或滚出渲染窗口）。 */
  let inlinePlaced = $state<boolean | null>(null);
  /** 锚点行不在差异里时，在提示条下就地展开的草稿编辑器。 */
  let detachedOpen = $state(false);

  let commenting = $derived(Boolean(onAddComment || onEditComment || onDeleteComment));
  let editingOriginal = $derived(draftEditingId ? (comments.find((comment) => comment.id === draftEditingId)?.body ?? null) : null);
  /**
   * 草稿里有会丢的内容：新意见写了正文，或编辑改过原文。编辑的那条暂时不在当前批次里
   * （切回来源时还没读完，或已经失效）时按「有内容」处理，绝不静默丢掉。
   */
  let draftDirty = $derived(
    draftAnchor !== null &&
      (draftEditingId ? editingOriginal === null || draftBody !== editingOriginal : draftBody.trim() !== ""),
  );
  /** 编辑中的意见已不在当前批次：给出放弃入口，正文仍可在抽屉的失效分区复制。 */
  let editOrphan = $derived(draftEditingId !== null && editingOriginal === null && Boolean(task) && !reading);
  let threadComments = $derived(
    threadAnchor ? comments.filter((comment) => anchorKey(comment.anchor) === anchorKey(threadAnchor!)) : [],
  );
  /** 差异里展开意见行的锚点：线程优先，其次是新意见草稿。 */
  let inlineAnchor = $derived(threadAnchor ?? (draftAnchor && !draftEditingId ? draftAnchor : null));
  let inlineTarget = $derived(
    inlineAnchor
      ? {
          path: inlineAnchor.path,
          hunkIndex: inlineAnchor.hunkIndex,
          kind: inlineAnchor.kind,
          oldNo: inlineAnchor.oldNo,
          newNo: inlineAnchor.newNo,
          block: Boolean(inlineAnchor.range),
        }
      : null,
  );

  // 线程里的意见全被删掉（或整批失效）时收起线程；正在编辑时不收，等当前批次读到再说。
  $effect(() => {
    const empty = threadAnchor !== null && threadComments.length === 0 && draftEditingId === null;
    untrack(() => {
      if (empty) threadAnchor = null;
    });
  });

  function resetDraft(): void {
    draftAnchor = null;
    draftBody = "";
    draftEditingId = null;
    commentError = null;
    detachedOpen = false;
  }

  /** 会换掉写了内容的草稿时先确认；取消则草稿原样保留。 */
  function guardDraft(run: () => void): void {
    if (!draftDirty) {
      run();
      return;
    }
    const where = draftAnchor ? `${draftAnchor.path}（${anchorLabel(draftAnchor)}）` : "另一处";
    replacing = {
      message: draftEditingId
        ? `${where}的意见改了一半还没保存。继续会放弃这次修改，原意见不变。`
        : `${where}有一条写了一半的意见草稿。继续会丢掉这条草稿。`,
      run,
    };
  }

  /** 差异里点行或块的意见标记：已有意见就打开线程，没有才开新草稿。 */
  function beginComment(anchor: ReviewCommentAnchor): void {
    const key = anchorKey(anchor);
    if (comments.some((comment) => anchorKey(comment.anchor) === key)) {
      openThread(anchor);
      return;
    }
    startDraft(anchor);
  }

  function openThread(anchor: ReviewCommentAnchor): void {
    commentFeedback = null;
    commentError = null;
    if (draftEditingId) {
      // 另一条意见正在编辑：改过就先确认，没改过直接收起。
      guardDraft(() => {
        resetDraft();
        threadAnchor = anchor;
      });
      return;
    }
    // 新意见草稿留在草稿槽里：线程只是暂时盖住它，不会丢。
    threadAnchor = anchor;
  }

  /** 收起线程：正在编辑且改过时先确认；新意见草稿不受影响，会重新显示出来。 */
  function closeThread(): void {
    if (!draftEditingId) {
      threadAnchor = null;
      return;
    }
    guardDraft(() => {
      resetDraft();
      threadAnchor = null;
    });
  }

  function startDraft(anchor: ReviewCommentAnchor): void {
    commentFeedback = null;
    const same =
      draftAnchor !== null &&
      !draftEditingId &&
      anchorKey(draftAnchor) === anchorKey(anchor) &&
      Boolean(draftAnchor.range) === Boolean(anchor.range);
    if (same) {
      // 同一处的草稿还在：直接回到它，正文不动。
      threadAnchor = null;
      return;
    }
    guardDraft(() => {
      draftAnchor = anchor;
      draftBody = "";
      draftEditingId = null;
      threadAnchor = null;
      commentError = null;
      detachedOpen = false;
    });
  }

  function placeOf(anchor: ReviewCommentAnchor): string {
    return `${anchor.path}（${anchorLabel(anchor)}）`;
  }

  /** 保存草稿：新增走 onAddComment，编辑走 onEditComment。上限与空正文由意见状态层统一校验，
   *  失败消息就地显示在编辑器里，正文不清空。 */
  function saveDraft(): void {
    const anchor = draftAnchor;
    if (!anchor) return;
    const editing = draftEditingId;
    try {
      if (editing) {
        if (!onEditComment) return;
        onEditComment(editing, draftBody);
      } else {
        if (!onAddComment) return;
        onAddComment(anchor, draftBody);
      }
    } catch (error) {
      commentError = error instanceof Error ? error.message : "这条意见没有保存。";
      return;
    }
    commentFeedback = editing
      ? `已保存对 ${placeOf(anchor)} 意见的修改。`
      : localSession
        ? `已添加意见：${placeOf(anchor)}。仅保存于本窗口。`
        : `已添加意见：${placeOf(anchor)}。只存在本窗口，没有发送。`;
    resetDraft();
  }

  function cancelDraft(): void {
    const anchor = draftAnchor;
    const editing = draftEditingId;
    const had = draftDirty;
    resetDraft();
    if (anchor) commentFeedback = editing ? "已取消编辑，原意见保持不变。" : had ? "已放弃这条意见草稿。" : "已取消。";
  }

  function beginEdit(comment: ReviewComment): void {
    if (draftEditingId === comment.id) return;
    guardDraft(() => {
      commentFeedback = null;
      draftAnchor = comment.anchor;
      draftBody = comment.body;
      draftEditingId = comment.id;
      threadAnchor = comment.anchor;
      commentError = null;
    });
  }

  /**
   * 抽屉卡片上的「编辑」：同样走唯一的草稿槽（不打开差异里的线程），
   * 关闭来源、切换来源、返回与送回前的草稿确认因此都能看到这次修改。
   */
  function beginDrawerEdit(comment: ReviewComment): void {
    if (draftEditingId === comment.id && threadAnchor === null) return;
    guardDraft(() => {
      commentFeedback = null;
      draftAnchor = comment.anchor;
      draftBody = comment.body;
      draftEditingId = comment.id;
      threadAnchor = null;
      commentError = null;
    });
  }

  /** 抽屉里的编辑：编辑中的意见在草稿槽里，且没有对应的线程（不在差异里显示）。 */
  let drawerEditing = $derived(draftEditingId !== null && threadAnchor === null);
  /** 意见入口只在有内容时出现；没有完成栏的本地审阅仍靠它导出 Markdown。 */
  let commentsEntry = $derived(
    comments.length > 0 || staleComments.length > 0 || commentsOpen || drawerEditing ||
      Boolean(localSession && !completion && (onCopyMarkdown || onExportMarkdown)),
  );
  let commentsToggle = $state<HTMLButtonElement | null>(null);

  /** 收起抽屉：抽屉里改过的意见先确认，取消则抽屉与修改都保留；没改过就直接收起编辑。 */
  function closeDrawer(restoreFocus = false): void {
    const finish = () => {
      commentsOpen = false;
      if (restoreFocus) {
        void tick().then(() => {
          // 意见删空后入口随之收起，焦点交给目录，不落回页面开头。
          const target = commentsToggle?.isConnected ? commentsToggle : document.querySelector<HTMLElement>(".review-outline-list");
          target?.focus({ preventScroll: true });
        });
      }
    };
    if (!drawerEditing) {
      finish();
      return;
    }
    if (!draftDirty) {
      resetDraft();
      finish();
      return;
    }
    guardDraft(() => {
      resetDraft();
      finish();
    });
  }

  function toggleDrawer(): void {
    if (commentsOpen) closeDrawer(false);
    else commentsOpen = true;
  }

  function removeComment(comment: ReviewComment): void {
    if (!onDeleteComment) return;
    onDeleteComment(comment.id);
    if (draftEditingId === comment.id) resetDraft();
    commentFeedback = `已删除 ${placeOf(comment.anchor)} 的一条意见。`;
  }

  /** 线程里「在抽屉中定位」：打开抽屉并把这张卡片滚到可见、聚焦。 */
  function locateInDrawer(comment: ReviewComment): void {
    commentsOpen = true;
    drawerFocus = null;
    void Promise.resolve().then(() => (drawerFocus = comment.id));
  }

  /** 抽屉卡片的「定位」：滚到意见所在文件，在锚点处展开线程；抽屉是覆盖层，让出位置。 */
  function locateInDiff(comment: ReviewComment): void {
    const go = () => {
      const row = rowOf(comment.anchor.path);
      if (row && !rows.some((item) => item.path === row.path)) {
        query = "";
        onlyUnreviewed = false;
      }
      if (row) goToRow(row);
      commentsOpen = false;
      openThread(comment.anchor);
    };
    // 抽屉里有改了一半的意见：先确认再离开，取消则留在抽屉里继续改。
    if (draftEditingId && draftEditingId !== comment.id) {
      guardDraft(() => {
        resetDraft();
        go();
      });
      return;
    }
    if (draftEditingId && !draftDirty) resetDraft();
    go();
  }

  /** 草稿不在眼前（文件被搜索隐藏、被线程盖住，或锚点行没放进差异）：给一条「继续编辑」的入口。 */
  let draftAway = $derived.by(() => {
    const anchor = draftAnchor;
    if (!anchor || draftEditingId || draftBody.trim() === "") return null;
    if (threadAnchor) return anchor;
    const shown = rows.some((row) => row.path === anchor.path);
    // 文件在目录里，但差异里找不到锚点行（还没读到、被折叠或滚出渲染窗口）：编辑器放不进去，同样给入口。
    if (shown && inlinePlaced === false) return anchor;
    return shown ? null : anchor;
  });
  /** 草稿所在文件就在目录里，只是锚点行不在差异里：「继续编辑」改为就地展开编辑器。 */
  let draftDetached = $derived.by(() => {
    const anchor = draftAway;
    if (!anchor || threadAnchor || inlinePlaced !== false) return false;
    return rows.some((row) => row.path === anchor.path);
  });
  /** 抽屉收起后抽屉里改了一半的意见：给回到抽屉的入口。 */
  let editAway = $derived(drawerEditing && draftDirty && !commentsOpen && !editOrphan ? draftAnchor : null);

  function resumeDraft(): void {
    const anchor = draftAnchor;
    if (!anchor) return;
    if (draftDetached) {
      detachedOpen = !detachedOpen;
      return;
    }
    threadAnchor = null;
    const row = rowOf(anchor.path);
    if (row && !rows.some((item) => item.path === row.path)) {
      query = "";
      onlyUnreviewed = false;
    }
    if (row) goToRow(row);
  }

  let fileMenu = $state<ContextMenuRequest | null>(null);

  /** 差异里的逐行追溯：compare 模式看两端提交，任务/工作区新侧看当前工作区、删除行看起点。 */
  function blameTask(path: string, target?: { side: "old" | "new"; no: number } | null): void {
    if (!onBlameFile) return;
    if (localSession?.kind === "compare" && task) {
      const row = rowOf(path);
      if (target?.side === "old") {
        onBlameFile(row?.originalPath ?? path, task.baselineOid, target.no, `基线 ${shortOid(task.baselineOid)}`);
      } else {
        onBlameFile(path, task.headOid, target?.no ?? null, `目标 ${shortOid(task.headOid)}`);
      }
      return;
    }
    if (target?.side === "old" && task && task.baselineOid !== "unborn") {
      const row = rowOf(path);
      onBlameFile(
        row?.originalPath ?? path,
        task.baselineOid,
        target.no,
        localSession ? `审阅起点 ${shortOid(task.baselineOid)}` : `任务起点 ${shortOid(task.baselineOid)}`,
      );
      return;
    }
    onBlameFile(path, null, target?.no ?? null, null);
  }

  /** 目录行的右键菜单：阅读类动作（历史、追溯、定位、统一路径复制）。 */
  function openFileMenu(row: FileRow, point: { x: number; y: number }): void {
    const inspectGroup: ContextMenuEntry[] = [];
    if (onFileHistory) inspectGroup.push({ id: "history", label: "查看文件历史", icon: "history", run: () => onFileHistory?.(row.path) });
    if (onBlameFile && row.unstaged !== "deleted") inspectGroup.push({ id: "blame", label: "逐行追溯（Blame）", icon: "user", run: () => onBlameFile?.(row.path) });
    const rootPath = opened.summary.remotePath ?? opened.summary.path;
    const locateGroup: ContextMenuEntry[] = [
      ...(onReveal ? [{ id: "reveal", label: revealLabel, icon: "folder-open" as const, run: () => onReveal?.(row.path) }] : []),
      ...(onCopyPaths
        ? copyPathEntries({
            onCopyRelative: () => onCopyPaths?.([row.path]),
            onCopyAbsolute: () => onCopyPaths?.([repoAbsolutePath(rootPath, row.path)]),
            onCopyName: () => onCopyPaths?.([row.path.split("/").pop() ?? row.path]),
          })
        : []),
    ];
    const entries = joinMenuGroups(inspectGroup, locateGroup);
    if (entries.length === 0) return;
    fileMenu = { ...point, entries, label: `${row.path} 的操作` };
  }

  /** 无提交的空仓库（unborn HEAD）做本地工作区审阅时，直接基于当前快照构建只读文件清单。 */
  function worktreeFallbackReview(repo: OpenedRepository): TaskReview {
    const byPath = new Map<string, FileChange>();
    for (const file of repo.snapshot.files) {
      if (!byPath.has(file.path)) byPath.set(file.path, file);
    }
    const list: TaskFileChange[] = [];
    let additions = 0;
    let deletions = 0;
    let untrackedFiles = 0;
    let conflicted = false;
    for (const file of byPath.values()) {
      const status = file.unmerged
        ? "unmerged"
        : file.unstaged !== "none"
          ? file.unstaged
          : file.staged !== "none"
            ? file.staged
            : file.untracked
              ? "added"
              : "modified";
      const binary = Boolean(
        (file.stagedLines && file.stagedLines.additions === null && file.stagedLines.deletions === null) ||
          (file.unstagedLines && file.unstagedLines.additions === null && file.unstagedLines.deletions === null),
      );
      const add = (file.stagedLines?.additions ?? 0) + (file.unstagedLines?.additions ?? 0);
      const del = (file.stagedLines?.deletions ?? 0) + (file.unstagedLines?.deletions ?? 0);
      if (!binary) {
        additions += add;
        deletions += del;
      }
      if (file.untracked) untrackedFiles += 1;
      if (file.unmerged) conflicted = true;
      list.push({
        path: file.path,
        originalPath: file.originalPath,
        status,
        additions: binary ? null : add,
        deletions: binary ? null : del,
        binary,
        oldSize: file.unstagedLines?.oldSize ?? file.stagedLines?.oldSize ?? null,
        newSize: file.unstagedLines?.newSize ?? file.stagedLines?.newSize ?? null,
        untracked: file.untracked,
        unmerged: file.unmerged,
        rebuilt: file.rebuilt,
      });
    }
    const headOid = repo.snapshot.branch.headOid ?? "unborn";
    return {
      generation: repo.generation,
      worktree: repo.summary.path,
      baselineRef: "HEAD",
      baselineOid: headOid,
      headOid,
      branch: repo.snapshot.branch,
      commits: [],
      commitCount: 0,
      commitsTruncated: false,
      files: list,
      filesTotal: list.length,
      filesTruncated: false,
      additions,
      deletions,
      dirty: list.length > 0,
      untrackedFiles,
      conflicted,
      empty: list.length === 0,
      rangeVersion: `worktree:${repo.generation}:${list.map((file) => `${file.path}:${file.status}`).join(",")}`,
      message: list.length === 0 ? "当前工作区没有未提交改动。" : `读取成功：共 ${list.length} 个工作区改动文件。`,
    };
  }

  function compareToTaskReview(repo: OpenedRepository, session: LocalReviewSession, compared: CompareFiles): TaskReview {
    const list: TaskFileChange[] = compared.files.map((file) => ({
      path: file.path,
      originalPath: file.originalPath,
      status: file.status,
      additions: file.additions ?? null,
      deletions: file.deletions ?? null,
      binary: file.binary ?? false,
      oldSize: file.oldSize ?? null,
      newSize: file.newSize ?? null,
      untracked: false,
      unmerged: false,
    }));
    let additions = 0;
    let deletions = 0;
    for (const file of list) {
      if (!file.binary) {
        additions += file.additions ?? 0;
        deletions += file.deletions ?? 0;
      }
    }
    const baseOid = compared.base ?? session.baseOid ?? "";
    const headOid = compared.head || session.headOid || "";
    return {
      generation: compared.generation,
      worktree: repo.summary.path,
      baselineRef: session.baseLabel ?? baseOid,
      baselineOid: baseOid,
      headOid,
      branch: repo.snapshot.branch,
      commits: [],
      commitCount: 0,
      commitsTruncated: false,
      files: list,
      filesTotal: list.length,
      filesTruncated: false,
      additions,
      deletions,
      dirty: false,
      untrackedFiles: 0,
      conflicted: false,
      empty: list.length === 0,
      rangeVersion: `compare:${baseOid}..${headOid}`,
      message: list.length === 0 ? "所选的两个引用/提交之间没有文件差异。" : `读取成功：共 ${list.length} 个范围差异文件。`,
    };
  }

  async function readLocalSession(session: LocalReviewSession): Promise<void> {
    const at = ++readSerial;
    canReuseTask = false;
    reading = true;
    if (phase === "no-baseline") phase = "reading";
    try {
      let result: TaskReview;
      if (session.kind === "worktree") {
        const headOid = opened.snapshot.branch.headOid;
        // SSH 远端仓库的 task_review 强绑定 Cliora 打开会话时下发的 baseline，本地独立 worktree 审阅与 unborn 仓库统一走工作区快照 + loadDiff。
        if (opened.snapshot.branch.unborn || !headOid || isRemoteRepositoryKey(opened.summary.path)) {
          result = worktreeFallbackReview(opened);
        } else {
          try {
            result = await taskReads.run(() => {
              if (at !== readSerial) throw { code: "cancelled" };
              return api.taskReview(opened.summary.path, headOid, opened.generation, nextId());
            });
          } catch (error) {
            const normalized = normalizeError(error);
            if (normalized.code !== "stale" || normalized.generation === undefined) throw error;
            if (at !== readSerial) return;
            onGeneration(normalized.generation);
            result = await taskReads.run(() => {
              if (at !== readSerial) throw { code: "cancelled" };
              return api.taskReview(
                opened.summary.path,
                headOid,
                Math.max(normalized.generation!, opened.generation),
                nextId(),
              );
            });
          }
          if (result.empty) {
            result = { ...result, message: "当前工作区没有未提交改动。" };
          }
        }
      } else {
        const base = session.baseOid;
        const head = session.headOid;
        if (!base || !head) {
          throw { code: "invalid_range", message: "本地范围审阅缺少有效的基线或目标提交。" };
        }
        let compared: CompareFiles;
        try {
          compared = await taskReads.run(() => {
            if (at !== readSerial) throw { code: "cancelled" };
            return api.compareFiles(opened.summary.path, base, head, opened.generation, nextId());
          });
        } catch (error) {
          const normalized = normalizeError(error);
          if (normalized.code !== "stale" || normalized.generation === undefined) throw error;
          if (at !== readSerial) return;
          onGeneration(normalized.generation);
          compared = await taskReads.run(() => {
            if (at !== readSerial) throw { code: "cancelled" };
            return api.compareFiles(
              opened.summary.path,
              base,
              head,
              Math.max(normalized.generation!, opened.generation),
              nextId(),
            );
          });
        }
        result = compareToTaskReview(opened, session, compared);
      }
      if (at !== readSerial) return;
      canReuseTask = session.kind === "compare";
      task = result;
      phase = "ready";
      failure = null;
      invalidRange = false;
      reportSnapshot(result);
      onFilesSnapshot?.(result.files);
      const keptFocus = keep(selected);
      const restored = restorePath && rowOf(restorePath) ? { path: restorePath, side: "unstaged" as const } : null;
      restorePath = null;
      if (readAnchor && !rowOf(readAnchor.path)) readAnchor = null;
      selected = restored ?? keptFocus ?? (rows[0] ? { path: rows[0].path, side: rows[0].side } : null);
    } catch (error) {
      if (at !== readSerial) return;
      const normalized = normalizeError(error);
      task = null;
      phase = "failed";
      failure = normalized;
      invalidRange = RANGE_INVALID.has(normalized.code) || normalized.code === "commit_missing" || normalized.code === "invalid_range";
      selected = null;
      onSnapshot?.(null);
      onFilesSnapshot?.([]);
      onFailure?.(error);
    } finally {
      if (at === readSerial) reading = false;
    }
  }

  async function readTask(baseline: string | null): Promise<void> {
    const at = ++readSerial;
    canReuseTask = false;
    if (!baseline) {
      task = null;
      phase = "no-baseline";
      failure = null;
      invalidRange = false;
      reading = false;
      selected = null;
      onSnapshot?.(null);
      onFilesSnapshot?.([]);
      return;
    }
    reading = true;
    // 刚拿到起点（来源先于起点请求到达，或从无起点切到有起点）：说「正在读取」，
    // 不让上一刻的「没有任务范围」在读取期间继续冒充结论。失败态保留到新结果出来，避免闪动。
    if (phase === "no-baseline") phase = "reading";
    try {
      let result: TaskReview;
      try {
        result = await taskReads.run(() => {
          if (at !== readSerial) throw { code: "cancelled" };
          return api.taskReview(opened.summary.path, baseline, opened.generation, nextId());
        });
      } catch (error) {
        const normalized = normalizeError(error);
        // 旧代次：收下后端给的新代次重读一次，不把一次过期请求当成任务结论。
        if (normalized.code !== "stale" || normalized.generation === undefined) throw error;
        if (at !== readSerial) return;
        onGeneration(normalized.generation);
        result = await taskReads.run(() => {
          if (at !== readSerial) throw { code: "cancelled" };
          return api.taskReview(
            opened.summary.path,
            baseline,
            Math.max(normalized.generation!, opened.generation),
            nextId(),
          );
        });
      }
      if (at !== readSerial) return;
      canReuseTask = true;
      task = result;
      phase = "ready";
      failure = null;
      invalidRange = false;
      // 范围身份交给外壳：任务快照 token 与已看记录都绑定这份解析结果。
      reportSnapshot(result);
      onFilesSnapshot?.(result.files);
      // 刷新后按路径保留仍然存在的当前文件；切回某个来源时优先恢复它上次的当前文件。
      const keptFocus = keep(selected);
      const restored = restorePath && rowOf(restorePath) ? { path: restorePath, side: "unstaged" as const } : null;
      restorePath = null;
      if (readAnchor && !rowOf(readAnchor.path)) readAnchor = null;
      selected = restored ?? keptFocus ?? (rows[0] ? { path: rows[0].path, side: rows[0].side } : null);
    } catch (error) {
      if (at !== readSerial) return;
      const normalized = normalizeError(error);
      // 失败就撤下「当前任务结果」：旧内容不能继续冒充这次任务的净差异。
      task = null;
      phase = "failed";
      failure = normalized;
      invalidRange = RANGE_INVALID.has(normalized.code);
      selected = null;
      onSnapshot?.(null);
      onFilesSnapshot?.([]);
      onFailure?.(error);
    } finally {
      if (at === readSerial) reading = false;
    }
  }

  function reportSnapshot({ worktree, baselineOid, headOid, rangeVersion, generation }: TaskReview): void {
    onSnapshot?.({ worktree, baselineOid, headOid, rangeVersion, generation });
  }

  let readSourceKey = "";
  let readGeneration = -1;
  let readSnapshot: OpenedRepository["snapshot"] | null = null;
  let wasActive = false;
  let canReuseTask = false;
  $effect(() => {
    const isBlocked = block !== null;
    const isActive = active && !isBlocked;
    const session = localSession;
    const baseline = session ? null : (request?.baseline ?? null);
    const key = session
      ? JSON.stringify([opened.summary.path, "local", session.reviewId, session.kind, session.baseOid, session.headOid])
      : JSON.stringify([opened.summary.path, workbenchId, request?.nonce, baseline]);
    const generation = opened.generation;
    const snapshot = opened.snapshot;
    const degraded = watchDegraded ?? opened.watchDegraded;
    untrack(() => {
      const sourceChanged = key !== readSourceKey;
      const snapshotChanged = generation !== readGeneration || snapshot !== readSnapshot;
      readSourceKey = key;
      readGeneration = generation;
      readSnapshot = snapshot;
      if (sourceChanged || isBlocked) {
        canReuseTask = false;
        if (task) onSnapshot?.(null);
        task = null;
        failure = null;
        invalidRange = false;
        phase = session || baseline ? "reading" : "no-baseline";
        fileMenu = null;
      }
      if (!isActive) {
        if (wasActive) {
          readSerial += 1;
          taskReads.cancelPending();
          reading = false;
        }
        wasActive = false;
        if (snapshotChanged) canReuseTask = false;
        return;
      }
      const stillActive = wasActive && !sourceChanged && !snapshotChanged;
      const reuseCompare = session?.kind === "compare" && canReuseTask && task !== null && !sourceChanged;
      // A watched, unchanged snapshot can be reused for an immutable baseline.
      const reuse = reuseCompare || (
        !session &&
        canReuseTask &&
        task?.generation === generation &&
        !sourceChanged &&
        !snapshotChanged &&
        !degraded &&
        baseline !== null &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseline)
      );
      wasActive = true;
      if (stillActive) return;
      if (reuse && task) {
        reportSnapshot(task);
        onFilesSnapshot?.(task.files);
      } else if (session) {
        void readLocalSession(session);
      } else {
        void readTask(baseline);
      }
    });
  });

  /** MultiFileDiff 的读取入口：根据审阅来源路由至 compareFileDiff / loadDiff / loadTaskDiff，并透传 Diff 算法与上下文。 */
  function taskLoader(
    row: FileRow,
    page: { generation: number; requestId: number; offset: number; limit: number; context?: number; diffAlgorithm?: DiffAlgorithm },
  ): Promise<DiffResponse> {
    const current = task;
    if (!current) return Promise.reject(new Error("审阅范围已经失效，请重新读取。"));
    const resolvedContext = fullFile
      ? FULL_FILE_CONTEXT
      : diffOptionsSupported
        ? (page.context ?? (diffPrefs.contextLines !== DEFAULT_CONTEXT_LINES ? diffPrefs.contextLines : undefined))
        : undefined;
    const resolvedAlg = diffOptionsSupported
      ? (page.diffAlgorithm && page.diffAlgorithm !== "myers" ? page.diffAlgorithm : effectiveAlgorithm)
      : undefined;
    if (localSession?.kind === "compare") {
      return resolvedAlg !== undefined
        ? api.compareFileDiff(
            current.worktree,
            current.baselineOid,
            current.headOid,
            row.path,
            page.generation,
            page.requestId,
            page.offset,
            page.limit,
            resolvedContext,
            false,
            resolvedAlg,
          )
        : api.compareFileDiff(
            current.worktree,
            current.baselineOid,
            current.headOid,
            row.path,
            page.generation,
            page.requestId,
            page.offset,
            page.limit,
            resolvedContext,
            false,
          );
    }
    if (localSession?.kind === "worktree" && current.rangeVersion.startsWith("worktree:")) {
      const file = opened.snapshot.files.find((entry) => entry.path === row.path);
      const stagedOnly = file ? file.staged !== "none" && file.unstaged === "none" : false;
      return resolvedAlg !== undefined
        ? api.loadDiff(
            current.worktree,
            row.path,
            stagedOnly,
            page.generation,
            page.requestId,
            row.originalPath ?? null,
            page.offset,
            page.limit,
            resolvedContext,
            undefined,
            resolvedAlg,
          )
        : api.loadDiff(
            current.worktree,
            row.path,
            stagedOnly,
            page.generation,
            page.requestId,
            row.originalPath ?? null,
            page.offset,
            page.limit,
            resolvedContext,
          );
    }
    return resolvedAlg !== undefined
      ? api.loadTaskDiff(
          current.worktree,
          current.baselineOid,
          current.headOid,
          row.path,
          page.generation,
          page.requestId,
          row.originalPath ?? null,
          page.offset,
          page.limit,
          resolvedContext,
          false,
          resolvedAlg,
        )
      : api.loadTaskDiff(
          current.worktree,
          current.baselineOid,
          current.headOid,
          row.path,
          page.generation,
          page.requestId,
          row.originalPath ?? null,
          page.offset,
          page.limit,
          resolvedContext,
          false,
        );
  }

  function reload(): void {
    if (localSession) void readLocalSession(localSession);
    else void readTask(request?.baseline ?? null);
  }

  /** 任务读取状态对应的整页状态；ready 且有文件时为 null，交给差异区。 */
  let pageState = $derived.by<ReviewWorkbenchBlock | null>(() => {
    if (block) return block;
    if (phase === "no-baseline") {
      const actions: ReviewStateAction[] = [];
      if (onShowHistory) actions.push({ id: "history", label: "查看普通历史", icon: "history", run: onShowHistory });
      if (onReturnToCliora) actions.push({ id: "return", label: "返回 Cliora", icon: "arrow-left", primary: !completion, run: onReturnToCliora });
      return {
        kind: "no-baseline",
        title: "没有任务范围",
        message: "Cliora 审查链接没有携带任务起点；这里不会用 HEAD 或默认分支补缺。可以查看普通历史，或返回 Cliora 重新发起。",
        actions,
      };
    }
    if (phase === "failed") {
      return {
        kind: invalidRange ? "range-invalid" : "read-failed",
        title: localSession
          ? (invalidRange ? "本地审阅范围已失效" : "读取本地审阅范围失败")
          : (invalidRange ? "任务范围已失效" : "读取任务范围失败"),
        message: failure?.message ?? "无法读取这次审阅范围，仓库没有被修改。",
        detail: failure?.code ? `错误码 ${failure.code}` : null,
        actions: [
          {
            id: "reload",
            label: reading ? "正在重新读取…" : "重新读取",
            icon: "refresh",
            primary: true,
            disabledReason: reading ? "正在重新读取审阅范围" : null,
            run: reload,
          },
          ...(localSession && onCloseLocal
            ? [{ id: "close-local", label: "关闭本地审阅", icon: "x" as const, run: onCloseLocal }]
            : invalidRange && onReturnToCliora
              ? [{ id: "return", label: "返回 Cliora", icon: "arrow-left" as const, run: onReturnToCliora }]
              : []),
        ],
      };
    }
    if (!task) {
      return {
        kind: "reading",
        title: localSession ? "正在读取本地审阅范围" : "正在读取任务范围",
        message: localSession?.kind === "compare"
          ? "正在读取两个引用/提交之间的只读文件差异，仓库不会被修改。"
          : localSession
            ? "正在读取当前工作区的只读改动差异，仓库不会被修改。"
            : "正在读取起点到当前工作区的最终结果，仓库不会被修改。",
      };
    }
    if (task.empty) {
      return {
        kind: "empty",
        title: localSession
          ? (localSession.kind === "compare" ? "所选范围没有文件差异" : "当前工作区没有未提交改动")
          : "这个任务没有净改动",
        message: task.message,
        actions: localSession
          ? [
              { id: "reload", label: "重新读取", icon: "refresh", run: reload },
              ...(onCloseLocal ? [{ id: "close-local", label: "关闭本地审阅", icon: "x" as const, run: onCloseLocal }] : []),
            ]
          : [],
      };
    }
    return null;
  });

  let canView = $derived(Boolean(onMarkReviewed || onToggleReview));
  /**
   * 左栏没有目录可列时的原因：整页状态已经占住右侧，空白的一栏要自己说清为什么空，
   * 否则读者会以为是目录加载坏了。整页由外壳接管（block）时左栏整个不归这里管，不插话。
   */
  let sideNote = $derived.by<string | null>(() => {
    if (block) return null;
    const state = pageState;
    if (!state) return null;
    switch (state.kind) {
      case "reading":
        return localSession
          ? "正在读取审阅范围，读到后这里会列出文件。"
          : "正在读取任务范围，读到后这里会列出文件。";
      case "no-baseline":
        return localSession
          ? "没有可审阅的范围，这里没有可列出的文件。"
          : "没有任务范围，这里没有可列出的文件。";
      case "empty":
        return localSession
          ? "当前审阅范围没有文件改动，这里没有可列出的文件。"
          : "这个任务没有净改动，这里没有可列出的文件。";
      default:
        return localSession
          ? "审阅范围没有读到，这里没有可列出的文件；重新读取成功后会列出来。"
          : "任务范围没有读到，这里没有可列出的文件；重新读取成功后会列出来。";
    }
  });
  let progressRatio = $derived(reviewTotal > 0 ? Math.min(1, reviewReviewed / reviewTotal) : 0);
  let detailsLabel = $derived(localSession ? "审阅范围详情" : "任务范围详情");
  setContext<ReviewScopeDetails>(REVIEW_SCOPE_DETAILS, { label: () => detailsLabel, content: () => scopeDetails });
  let progressText = $derived(`已看 ${reviewReviewed}/${reviewTotal}`);
</script>

<!-- 后台重读不在界面上插提示或转圈：旧结果原地保留到新结果就绪，只用 aria-busy 告诉读屏。 -->
<div class="task-detail review-workbench" aria-label={localSession ? "本地审阅工作台" : "审查工作台"} aria-busy={reading && task ? "true" : undefined} style:display={visible ? null : "none"}>
  <div
    class="task-split review-layout"
    class:queue-hidden={queueHidden}
    data-tier={tier}
    style={`--task-files:${taskFilesShown}px`}
    use:measureWidth
  >
    <aside class="task-files review-side" aria-label={localSession ? "审阅目录" : "审查目录"}>
      {@render paneHead?.()}
      {#if !block && task && !task.empty}
        <div class="review-queue" id="review-queue">
          <ReviewOutline
            {rows}
            total={files.length}
            {query}
            onQuery={(value) => (query = value)}
            current={selected?.path ?? null}
            viewed={reviewed}
            {viewBusy}
            notes={revokedNotes}
            {commentCounts}
            itemLabel={localSession ? "文件" : "任务文件"}
            onSelect={goToRow}
            onToggleViewed={canView ? (path) => void toggleViewed(path) : undefined}
            onContextMenu={openFileMenu}
          />
        </div>
      {:else if sideNote}
        <p class="review-side-note">{sideNote}</p>
      {/if}
    </aside>
    <PaneResizer
      value={taskFilesShown}
      saved={taskFilesWidth}
      label={localSession ? "调整审阅文件栏宽度" : "调整任务文件栏宽度"}
      fit={(width) => fitTaskFilesWidth(width, taskSplitWidth)}
      onResize={(width) => (taskFilesWidth = width)}
      onCommit={saveTaskFilesWidth}
      reset={DEFAULT_TASK_FILES_WIDTH}
    />
    <div class="review-main">
      <header class="review-head" aria-label={localSession ? "本地审阅范围" : "任务范围"}>
          <h2 class="sr-only">{localSession ? "本地审阅差异" : "任务净差异"}</h2>
          {#if !block && task && !task.empty}
            <button
              type="button"
              class="icon-btn sm review-queue-toggle"
              aria-controls="review-queue"
              aria-expanded={!queueHidden}
              aria-label={tier === "narrow" ? (queueHidden ? "打开文件目录" : "关闭文件目录") : queueHidden ? "展开目录" : "收起目录"}
              title={tier === "narrow" ? (queueHidden ? "打开文件目录" : "关闭文件目录") : queueHidden ? "展开目录" : "收起目录"}
              onclick={toggleQueue}
            ><Icon name="sidebar" size={14} /></button>
          {/if}
          {@render sourceCard?.()}
          {#if block}
            <!-- 整页状态（没有来源、来源失效…）下头部只留来源身份：切换来源仍可用。 -->
          {:else if task}
            {#if !task.empty}
              <span class="review-head-stats" title={`${task.filesTotal} 个文件，新增 ${task.additions} 行，删除 ${task.deletions} 行`}>
                <LineCounts stat={{ additions: task.additions, deletions: task.deletions }} />
              </span>
              <span
                class="review-progress"
                class:done={reviewTotal > 0 && reviewReviewed >= reviewTotal}
                role="group"
                aria-label={localSession ? `已看 ${reviewReviewed} 个，共 ${reviewTotal} 个文件` : `已看 ${reviewReviewed} 个，共 ${reviewTotal} 个任务文件`}
                title={localSession ? "已看仅记录你自己的阅读进度，不会改动仓库文件" : "已看只是你自己的阅读进度，不是批准，也不是送回意见或返回 Cliora 的前提"}
              >
                <span class="review-progress-bar" aria-hidden="true"><span style={`width:${Math.round(progressRatio * 100)}%`}></span></span>
                <span class="review-progress-text">{progressText}</span>
              </span>
            {/if}
            {#if task.filesTruncated}
              <span class="task-tag warn" role="alert" title={task.message}><Icon name="alert" size={11} />文件列表不完整</span>
            {/if}
          {:else if reading}
            <!-- 只有真的在读才说「正在读取」：失败、无起点与空任务下正文已经给出结论，
                 头部不能再挂一句自相矛盾的话；从失败态手动重读时明确区分「正在重新读取…」。 -->
            <span class="review-head-stats muted">{phase === "failed" ? "正在重新读取…" : "正在读取…"}</span>
          {/if}
          <span class="spacer"></span>
          {#if localSession && !block && task && !task.empty}
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              class:active={onlyUnreviewed}
              data-filter-unreviewed
              aria-pressed={onlyUnreviewed}
              title={onlyUnreviewed ? "当前只显示未审阅文件，点击恢复显示全部文件" : "隐藏已标记为已审阅的文件"}
              onclick={() => (onlyUnreviewed = !onlyUnreviewed)}
            >
              <Icon name="filter" size={12} /><span>仅看未审阅</span>
            </button>
          {/if}
          {#if commenting && !block && commentsEntry}
            <button
              type="button"
              class="btn btn-ghost btn-sm review-comments-toggle"
              aria-expanded={commentsOpen}
              aria-label={commentsOpen ? "收起意见列表" : "查看意见列表"}
              title={comments.length > 0 ? `${comments.length} 条意见` : staleComments.length > 0 ? "查看已失效的意见" : "还没有意见"}
              bind:this={commentsToggle}
              onclick={toggleDrawer}
            >
              <Icon name="message-square" size={13} /><span>意见</span>{#if comments.length > 0}<span class="count">{comments.length}</span>{/if}
            </button>
          {/if}
          <!-- 有完成栏时「详情」只在完成栏里，避免两个入口。 -->
          {#if !block && !completion}
            <ReviewPopover id="review-head-details" label={detailsLabel} text="详情" buttonClass="review-details-btn" title={localSession ? "查看审阅起点、目标与文件统计" : "起点与 HEAD、提交数、来源与会话 ID 等"} alignEnd>
              {#snippet children(close)}{@render scopeDetails(close)}{/snippet}
            </ReviewPopover>
          {/if}
        </header>

      {#if (!block && (task || request)) || sourceNotice}
        <!-- 差异上方只有一个提示槽位：同一时刻只显示最重要的一条。
             优先级：失败 > 意见修改未保存/已失效 > 草稿不在眼前 > 意见失效说明 > 已看到末尾 > 意见动作反馈 > 来源说明。 -->
        <div class="review-notice-slot" aria-live="polite">
          <!-- 整页状态下只可能有来源说明（恢复来源等），由最后一支给出。 -->
          {#if !block && reviewNote}
            <p class="review-notice" data-notice="failure" data-tone="error" role="alert"><Icon name="alert-circle" size={13} /><span class="truncate" title={reviewNote}>{reviewNote}</span></p>
          {:else if !block && editOrphan}
            <p class="review-notice review-draft-away" data-notice="edit-orphan" data-tone="warn" role="alert">
              <Icon name="alert" size={13} />
              <span class="truncate">正在编辑的意见已不在当前批次（可能已失效），无法保存；原文可在意见抽屉的「已失效」分区复制。</span>
              <button type="button" class="btn btn-ghost btn-sm" title="丢掉这次修改" onclick={() => { resetDraft(); threadAnchor = null; }}>放弃修改</button>
            </p>
          {:else if !block && editAway}
            <p class="review-notice review-draft-away" data-notice="edit-away" data-tone="warn" role="status">
              <Icon name="pencil" size={13} />
              <span class="truncate">1 条意见的修改未保存：{editAway.path}（{anchorLabel(editAway)}）</span>
              <button type="button" class="btn btn-ghost btn-sm" title="打开意见列表继续修改" onclick={() => (commentsOpen = true)}>继续编辑</button>
            </p>
          {:else if !block && draftAway}
            <p class="review-notice review-draft-away" data-notice="draft-away" data-tone="warn" role="status">
              <Icon name="pencil" size={13} />
              <span class="truncate">1 条意见草稿未保存：{draftAway.path}（{anchorLabel(draftAway)}）{#if draftDetached}· 这一行当前不在差异里显示{/if}</span>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                aria-expanded={draftDetached ? detachedOpen : undefined}
                title={draftDetached ? "锚点行还没读到或被折叠：在这里继续写" : "回到草稿所在的位置继续写"}
                onclick={resumeDraft}
              >继续编辑</button>
            </p>
            {#if draftDetached && detachedOpen && draftAnchor && !draftEditingId}
              <div class="review-draft-detached">
                <InlineCommentEditor
                  anchor={draftAnchor}
                  body={draftBody}
                  dirty={draftDirty}
                  error={commentError}
                  onInput={(value) => {
                    draftBody = value;
                    commentError = null;
                  }}
                  onSave={saveDraft}
                  onCancel={cancelDraft}
                />
              </div>
            {/if}
          {:else if !block && commentNotice}
            <p class="review-notice task-comment-note review-comment-notice" data-notice="stale" data-tone="info" role="status"><Icon name="info" size={13} /><span>{commentNotice}</span></p>
          {:else if !block && viewedNote}
            <p class="review-notice review-queue-note" data-notice="viewed" data-tone="info" role="status"><Icon name="check-circle" size={13} /><span>{viewedNote}</span></p>
          {:else if !block && commenting && commentFeedback}
            <p class="review-notice review-comment-feedback" data-notice="feedback" data-tone="success" role="status"><Icon name="check" size={12} /><span>{commentFeedback}</span></p>
          {:else if sourceNotice}
            <p class="review-notice" data-notice="source" data-tone="info" role="status">
              <Icon name="info" size={13} /><span class="truncate" title={sourceNotice.text}>{sourceNotice.text}</span>
              {#if sourceNotice.onDismiss}
                <button type="button" class="icon-btn sm" aria-label="关闭审查提示" title="关闭这条提示" onclick={sourceNotice.onDismiss}><Icon name="x" size={12} /></button>
              {/if}
            </p>
          {/if}
        </div>
      {/if}

      <div class="review-body" data-drawer={!block && commentsOpen ? "open" : undefined}>
        <div class="review-stage">
          {#if pageState}
            <ReviewStatePanel
              kind={pageState.kind}
              title={pageState.title}
              message={pageState.message}
              detail={pageState.detail ?? null}
              actions={pageState.actions ?? []}
            />
          {:else if task && rows.length > 0}
            <div class="task-diff">
              <MultiFileDiff
                active={detailActive}
                {opened}
                {rows}
                countLabel={localSession
                  ? (rows.length === files.length ? "全部文件" : `${rows.length} / ${files.length} 个文件`)
                  : (rows.length === files.length ? "全部任务文件" : `${rows.length} / ${files.length} 个任务文件`)}
                focus={selected}
                {focusNonce}
                {nav}
                disabled={false}
                readOnly
                findable
                loadDiff={taskLoader}
                {scopeKey}
                {fullFile}
                fullContext={FULL_FILE_CONTEXT}
                {diffAlgorithm}
                contextDisabledReason={diffContextDisabledReason}
                stageCount={0}
                unstageCount={0}
                discardCount={0}
                conflictCount={0}
                {nextId}
                viewed={reviewed}
                onToggleViewed={canView ? (path) => void toggleViewed(path) : undefined}
                {viewBusy}
                layout={diffMode}
                onLayout={(mode) => setDiffLayout(mode)}
                initialAnchor={anchorForMount()}
                onAnchor={(anchor) => (readAnchor = anchor)}
                onFocus={followBlock}
                onStale={onGeneration}
                onStageHunk={() => {}}
                onFullFile={onFullFile}
                onFileHistory={(path) => onFileHistory?.(path)}
                onBlame={onBlameFile ? blameTask : undefined}
                {onHunkNav}
                onCopyPath={onCopyPath}
                {onCopyText}
                onReadDocument={onReadDocument}
                onStage={() => {}}
                onUnstage={() => {}}
                onDiscard={() => {}}
                comments={commentKeys}
                onCommentLine={beginComment}
                inlineComment={inlineTarget}
                inlinePanel={commentPanel}
                onInlinePlaced={(placed) => (inlinePlaced = placed)}
              />
            </div>
          {:else if task && localSession && onlyUnreviewed && !query.trim()}
            <div class="empty task-placeholder" role="status">
              <span class="empty-icon"><Icon name="check-circle" size={22} /></span>
              <strong>当前范围内所有文件都已标记为已审阅</strong>
              <button type="button" class="btn btn-ghost btn-sm" onclick={() => (onlyUnreviewed = false)}>显示全部文件</button>
            </div>
          {:else if task}
            <div class="empty task-placeholder" role="status">
              <span class="empty-icon"><Icon name="search" size={22} /></span>
              <strong>没有匹配“{query.trim()}”的{localSession ? "文件" : "任务文件"}</strong>
              <button type="button" class="btn btn-ghost btn-sm" onclick={() => (query = "")}>清除搜索</button>
            </div>
          {/if}
        </div>
        {#if !block && commentsOpen}
          <ReviewCommentsDrawer
            active={detailActive}
            mode={localSession ? "standalone" : "cliora"}
            {comments}
            stale={staleComments}
            focusId={drawerFocus}
            onLocate={locateInDiff}
            editingId={drawerEditing ? draftEditingId : null}
            editBody={draftBody}
            editDirty={draftDirty}
            editError={commentError}
            onBeginEdit={onEditComment ? beginDrawerEdit : undefined}
            onEditInput={(value) => {
              draftBody = value;
              commentError = null;
            }}
            onSaveEdit={saveDraft}
            onCancelEdit={cancelDraft}
            onDelete={onDeleteComment ? removeComment : undefined}
            onCopy={onCopyText}
            {onCopyMarkdown}
            {onExportMarkdown}
            {exportBusy}
            onClose={() => closeDrawer(true)}
          />
        {/if}
      </div>
      {@render completion?.()}
    </div>
  </div>
</div>

{#snippet scopeDetails(close: () => void)}
  {#if !block}
  <dl class="review-facts">
    {#if localSession}
      <dt>来源</dt>
      <dd>本地独立审阅（{localSession.kind === "compare" ? "引用/提交范围对比" : "当前工作区改动"} · 仅本地只读）</dd>
      <dt>范围</dt>
      <dd>{localSession.label}</dd>
    {/if}
    <dt>起点</dt>
    <dd><code>{task ? task.baselineOid : (request?.baseline ?? "未选择")}</code></dd>
    {#if task}
      <dt>{localSession?.kind === "compare" ? "目标" : "当前"}</dt>
      <dd>{localSession?.kind === "compare" ? "" : `${branchLabel(task.branch)} · `}<code>{task.headOid}</code>{#if task.dirty} + 未提交改动{/if}</dd>
      {#if !localSession}
        <dt>提交</dt>
        <dd>{task.commitCount} 个（按本地 Git 操作记录统计，排除拉取或合并带入的内容）</dd>
      {/if}
      <dt>文件</dt>
      <dd>{task.filesTotal} 个{#if task.untrackedFiles > 0} · 未跟踪 {task.untrackedFiles} 个{/if}{#if task.conflicted} · 有冲突{/if}</dd>
      {#if task.filesTruncated}
        <dt>说明</dt>
        <dd>{task.message}</dd>
      {/if}
    {/if}
    <dt>只读</dt>
    <dd>审阅工作台全程只读：不会写入暂存区，也不改变提交范围；暂存、按块操作与编辑在「改动」里做。</dd>
  </dl>
  {#if localSession && onCloseLocal && !completion}
    <div class="review-facts-actions">
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => {
          close();
          onCloseLocal?.();
        }}
      >关闭本地审阅</button>
    </div>
  {/if}
  {@render headDetails?.(close)}
  {/if}
{/snippet}

{#snippet commentPanel()}
  {#if threadAnchor}
    <InlineCommentThread
      anchor={threadAnchor}
      comments={threadComments}
      editingId={draftEditingId}
      editBody={draftBody}
      editDirty={draftDirty}
      editError={commentError}
      onBeginEdit={beginEdit}
      onEditInput={(value) => {
        draftBody = value;
        commentError = null;
      }}
      onSaveEdit={saveDraft}
      onCancelEdit={cancelDraft}
      onDelete={removeComment}
      onAddAnother={() => threadAnchor && startDraft(threadAnchor)}
      onLocate={locateInDrawer}
      onClose={closeThread}
    />
  {:else if draftAnchor && !draftEditingId}
    <InlineCommentEditor
      anchor={draftAnchor}
      body={draftBody}
      dirty={draftDirty}
      error={commentError}
      onInput={(value) => {
        draftBody = value;
        commentError = null;
      }}
      onSave={saveDraft}
      onCancel={cancelDraft}
    />
  {/if}
{/snippet}

{#if replacing}
  {@const pending = replacing}
  <ConfirmDialog
    title="放弃未保存的意见草稿？"
    titleId="review-draft-replace-title"
    icon="alert"
    tone="warning"
    message={pending.message}
    notes={[{ tone: "info", text: "取消则草稿原样保留，可以先保存再继续。" }]}
    confirmLabel="放弃草稿并继续"
    cancelLabel="继续编辑草稿"
    focus="cancel"
    onConfirm={() => {
      const run = pending.run;
      replacing = null;
      resetDraft();
      run();
    }}
    onCancel={() => (replacing = null)}
  />
{/if}

{#if fileMenu}
  <ContextMenu request={fileMenu} onClose={() => (fileMenu = null)} />
{/if}
