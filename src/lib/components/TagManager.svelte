<script lang="ts" module>
  import { checkoutKey } from "../workspaces";

  /** 每个实例的列表 ID：分支弹窗与标签视图可能同时存在，不能共用一个 id。 */
  let listSequence = 0;

  /** 标签签名验证缓存上限（LRU）。 */
  export const TAG_VERIFY_CACHE_LIMIT = 128;

  interface TagVerifyCacheHandle {
    evict: (key: string | null) => boolean;
  }
  const tagVerifyCacheHandles = new Set<TagVerifyCacheHandle>();

  /** 释放指定仓库（或不传路径时释放全部存活实例）的标签签名验证缓存。 */
  export function evictTagVerifyCache(repoPath?: string): boolean {
    const key = repoPath ? checkoutKey(repoPath) : null;
    let evicted = false;
    for (const handle of tagVerifyCacheHandles) {
      if (handle.evict(key)) evicted = true;
    }
    return evicted;
  }

  /** R1 以标签目标提交为起点新建分支 / 工作区的请求：交给宿主的分支创建流程（起点显示为 label）。 */
  export interface TagBranchRequest {
    oid: string;
    /** 起点的显示名，例如「标签 v1.2.0」。 */
    label: string;
    tag: string;
    /** true：放到新工作区；false：只新建分支。 */
    worktree: boolean;
  }
</script>

<script lang="ts">
  import { BUSY_REASON, nextRelativeTimeChange, relativeTime } from "../ui";
  import { isImeComposing } from "../shortcut-bindings.svelte";
  import {
    filterCounts,
    localOnlyTags,
    matchesTag,
    matchesTagFilter,
    tagSearchEntry,
    type TagReading,
    parseTagIdentity,
    previousTag,
    remoteOnlyTags,
    sortTags,
    suggestNextVersion,
    suggestNextVersions,
    tagKind,
    tagRemoteState,
    tagRowSummary,
    tagSeriesList,
    tagTimestamp,
    tagVerifyKey,
    tagVerifyView,
    validateTagName,
    type TagFilter,
  } from "../tags";
  import {
    EMPTY_SELECTION,
    orderedSelection,
    pruneSelection,
    replaceBatchResult,
    selectAllTags,
    selectTag as pickTag,
    summarizeBatch,
    TAG_BATCH_LABELS,
    TagBatchRunner,
    type TagBatchAction,
    type TagBatchOutcome,
    type TagBatchResult,
    type TagBatchStep,
    type TagSelection,
  } from "../tag-batch";
  import { onDestroy, tick, untrack, type Snippet } from "svelte";
  import type { CheckoutContexts } from "../checkout-context";
  import { LatestReadQueue } from "../latest-read";
  import { queryTokens } from "../palette-match";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid } from "../history";
  import { nextIndex } from "../layout";
  import { joinMenuGroups } from "../menu-helpers";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import { tooltip } from "../actions/tooltip";
  import type {
    AppFailure,
    AutolinkRule,
    CompareRef,
    HttpCredential,
    OpenedRepository,
    StatusSnapshot,
    TagRecord,
    TagSortOrder,
    TagState,
    TagVerifyResult,
  } from "../types";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import SelectMenu from "./SelectMenu.svelte";
  import TagDetail from "./TagDetail.svelte";
  import VirtualList from "./VirtualList.svelte";
  import TagBatchResults from "./tags/TagBatchResults.svelte";
  import TagMoveDialog, { type TagMoveRemoteState, type TagMoveRequest } from "./tags/TagMoveDialog.svelte";
  import ChangelogJobsStrip from "./tags/ChangelogJobsStrip.svelte";

  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    onBusy: (name: string | null) => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onOpenHistory: (query: string) => void;
    /** 只读对比：只给 head 时与当前分支对比，给 base 时对比 base..head（例如上一个标签）。 */
    onCompare?: (head: CompareRef, base?: CompareRef) => void;
    /** R6 从提交历史右键「在此提交新建标签…」进入时预填并展开创建表单。 */
    initialTarget?: string | null;
    initialTargetSummary?: string | null;
    /** R6 HTTP(S) 认证失败时复用外壳就地登录弹窗重试。 */
    onAuthRequired?: (
      failure: AppFailure,
      action: string,
      retry: (credential: HttpCredential) => Promise<AppFailure | null>,
      /** 用户关闭登录窗、放弃重试时调用。 */
      onCancel?: () => void,
    ) => boolean;
    nextId: () => number;
    /** 写入在途：宿主据此不切分区、不关闭，结果未定时界面不能看起来已经放弃。 */
    writing?: boolean;
    /** 写锁来自后台克隆：它不碰当前仓库，读取照常，写入仍被拦住。 */
    backgroundClone?: boolean;
    /**
     * dialog：分支与标签弹窗里的单列列表；pane：主窗口「标签」视图，
     * 左栏列出全部标签、右侧显示选中标签的详情与操作（新建表单也在右侧）。
     */
    layout?: "dialog" | "pane";
    contexts?: CheckoutContexts<TagReading>;
    /** pane 布局的左栏头部（视图切换条），与其他视图共用。 */
    paneHead?: Snippet;
    /** pane 布局左栏与详情之间的拖动条。 */
    paneResizer?: Snippet;
    /** 预填的新建目标已经展开成表单：宿主据此清掉请求，下一次同一提交还能再触发。 */
    onInitialTargetConsumed?: () => void;
    /**
     * 视图是否正在显示。pane 布局切走后仍保活：隐藏期间不随仓库变化重读标签、远程与区间，
     * 也不跑相对时间定时器；重新显示时按当前仓库补读一次。
     */
    active?: boolean;
    /** 标签列表排序方式；缺省按时间倒序。与宿主持久化设置同步。 */
    sortOrder?: TagSortOrder;
    /** 切换排序方式回调；传入时交由宿主持久化并回传 sortOrder，未传时组件内部切换。 */
    onSortOrder?: (order: TagSortOrder) => void;
    /**
     * R1 基于标签新建分支 / 工作区：交给宿主的分支创建流程（BranchDialog 起点预填「标签 vX」）。
     * 不传时新建分支用组件内的简易表单，新建工作区入口不显示。
     */
    onCreateBranchFrom?: (request: TagBranchRequest) => void;
    /** 选中并滚动到这个标签（例如从历史标签胶囊「在标签视图中查看」）；处理后调用 onRevealTagConsumed。 */
    revealTag?: string | null;
    onRevealTagConsumed?: () => void;
    /** R5：提交说明自动链接规则（按仓库配置，透传给 TagDetail 只读外链渲染）。 */
    autolinkRules?: readonly AutolinkRule[];
  }

  let {
    opened,
    disabled,
    onBusy,
    onSnapshot,
    onFailure,
    onNotice,
    onOpenHistory,
    onCompare,
    initialTarget = null,
    initialTargetSummary = null,
    onAuthRequired,
    nextId,
    writing = $bindable(false),
    backgroundClone = false,
    layout = "dialog",
    contexts,
    paneHead,
    paneResizer,
    onInitialTargetConsumed,
    active = true,
    sortOrder,
    onSortOrder,
    onCreateBranchFrom,
    revealTag = null,
    onRevealTagConsumed,
    autolinkRules = [],
  }: Props = $props();

  const SORT_OPTIONS: { id: TagSortOrder; label: string; shortLabel: string; title: string }[] = [
    { id: "time", label: "按时间", shortLabel: "时间", title: "按时间倒序排列（最新创建的标签在前）" },
    { id: "version", label: "按版本号", shortLabel: "版本", title: "按版本号倒序排列（高版本在前）" },
  ];
  const BATCH_BUTTONS: readonly { action: TagBatchAction; label: string; icon: "arrow-up" | "download" | "check-circle" | "trash" | "cloud" }[] = [
    { action: "push", label: "推送", icon: "arrow-up" },
    { action: "fetch", label: "拉取", icon: "download" },
    { action: "verify", label: "验证", icon: "check-circle" },
    { action: "deleteLocal", label: "删本地", icon: "trash" },
    { action: "deleteRemote", label: "删远程", icon: "cloud" },
  ];
  const FILTERS: { id: TagFilter; label: string; title: string }[] = [
    { id: "all", label: "全部", title: "全部本地标签" },
    { id: "unpushed", label: "未推送", title: "本地有、远程没有的标签" },
    { id: "diverged", label: "远程不同", title: "远程同名标签指向不同提交" },
    { id: "remoteOnly", label: "仅远程", title: "只在远程存在、本地没有的标签：可拉取、复制或删除远程" },
  ];
  /** 列表行高估算（实测后以实测为准）。 */
  const PANE_ROW_ESTIMATE = 52;
  const DIALOG_ROW_ESTIMATE = 62;
  const listId = `tag-list-${++listSequence}`;

  /** 整体替换、从不就地修改：保留接口返回的原始顺序（Git --sort=-version:refname），展示顺序由 sortTags 派生。 */
  let rawTags = $state.raw<TagRecord[]>([]);
  let localSortOrder = $state<TagSortOrder>(untrack(() => sortOrder ?? "time"));
  $effect(() => {
    if (sortOrder !== undefined) localSortOrder = sortOrder;
  });
  let activeSortOrder = $derived<TagSortOrder>(onSortOrder ? (sortOrder ?? localSortOrder) : localSortOrder);
  let tags = $derived(sortTags(rawTags, activeSortOrder));
  /** 新建表单按需展开，展开时替换搜索和列表。 */
  const initialPath = untrack(() => opened.summary.path);
  const saved = untrack(() => contexts?.restore(initialPath));
  const draft = saved?.draft;
  let scrollTop = saved?.scrollTop ?? 0;
  let restoreScroll = scrollTop > 0;
  let creating = $state(untrack(() => Boolean(initialTarget || draft?.expanded)));
  let detailPane = $state<HTMLDivElement | null>(null);
  let nameInput = $state<HTMLInputElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let createToggle = $state<HTMLButtonElement | null>(null);
  /** 列表滚动容器（虚拟列表根元素）。 */
  function listBox(): HTMLElement | null {
    return typeof document === "undefined" ? null : document.getElementById(listId);
  }
  /** 确认区打开前的焦点和列表滚动位置，收起时原样还回去。 */
  let promptOrigin: { focus: HTMLElement | null; scrollTop: number } | null = null;
  let query = $state(saved?.query ?? "");
  let name = $state(draft?.name ?? "");
  let target = $state(draft?.target ?? "HEAD");
  let targetSummary = $state<string | null>(draft?.targetSummary ?? null);
  let message = $state(draft?.message ?? "");
  let signTag = $state(draft?.sign ?? false);
  let pendingTarget = $state<{ oid: string; summary: string | null } | null>(null);
  let localBusy = $state(false);
  let activeWrite: Promise<void> = Promise.resolve();
  let errorText = $state<string | null>(null);
  let confirmTag = $state.raw<TagRecord | null>(null);
  let confirmRemoteDelete = $state.raw<{ tag: TagRecord; remoteName: string; remoteOid: string; localExists: boolean } | null>(null);
  let alsoDeleteLocalTag = $state(false);
  let copied = $state<string | null>(null);
  let menu = $state<ContextMenuRequest | null>(null);
  let menuReturnFocus = $state<HTMLElement | null>(null);
  /** 标签读取的结果：只有真正读完才写入，写锁期间跳过的那次不算；失败不自动重读。 */
  let loaded = $state<{ key: string; ok: boolean } | null>(null);
  const readQueue = new LatestReadQueue();
  const readKey = $derived(`${opened.summary.path}\u0000${opened.generation}`);
  let loadingKey = $state<string | null>(null);
  let readSerial = 0;
  let disposed = false;
  /** 多远程列表与用户手动选择的远程名称。 */
  let remoteNames = $state<string[]>([]);
  let selectedRemote = $state<string | null>(null);
  /** 远程上的标签（名称到解引用后的 oid）；null 表示还不知道或读不到。 */
  let remoteTags = $state.raw<Map<string, string> | null>(null);
  /** 远程引用本身的值（附注标签为标签对象 oid）：强制推送的 lease 期望值；旧后端为 null。 */
  let remoteObjects = $state.raw<Map<string, string | null>>(new Map());
  /** 已经开始读取远程标签的仓库与远程；隐藏期间换了仓库或远程，重新显示时再读。 */
  let remoteFor: string | null = null;
  let remoteChecking = $state(false);
  let remoteError = $state<string | null>(null);
  let remoteToken = 0;
  /** 同一仓库同时只有一个 ls-remote。前一次还在途时过一会儿再问，它最多跑 20 秒。 */
  const REMOTE_BUSY_RETRY_MS = 800;
  let remoteRetry: ReturnType<typeof setTimeout> | undefined;
  /** 移动确认读取其它远程时等待在途 ls-remote 的最多次数（约 30 秒，单次 ls-remote 最多 20 秒）。 */
  const REMOTE_BUSY_ATTEMPTS = 38;

  // 重读期间可以继续查看同一工作树的上一次列表，写入只能基于本次确认过的清单。
  let blocked = $derived(disabled || localBusy || loadingKey !== null || !loaded?.ok || loaded.key !== readKey);
  /** SSH 远端仓库：签名在远端主机上验证，结果要注明。 */
  let remoteRepo = $derived(isRemoteRepositoryKey(opened.summary.path));
  let readBlocked = $derived(localBusy || loadingKey === readKey || (disabled && !backgroundClone));
  let defaultRemote = $derived(opened.snapshot.branch.upstream?.split("/")[0] || remoteNames[0] || "origin");
  let remote = $derived(selectedRemote && remoteNames.includes(selectedRemote) ? selectedRemote : defaultRemote);
  let remoteKey = $derived(`${opened.summary.path}\u0000${remote}`);
  /** 左栏的状态筛选；远程状态未知时只能看全部。 */
  let filter = $state<TagFilter>("all");
  /** 多系列（命名空间）筛选；null 表示全部系列，仅在识别出 ≥2 个系列时在左栏展示。 */
  let selectedSeries = $state<string | null>(saved?.series ?? null);
  let seriesList = $derived(tagSeriesList(tags));
  let hasMultiSeries = $derived(layout === "pane" && seriesList.length > 1);
  let activeSeries = $derived<string | null>(
    hasMultiSeries && selectedSeries !== null && seriesList.some((item) => item.id === selectedSeries) ? selectedSeries : null,
  );
  let seriesScopedTags = $derived(
    activeSeries === null ? tags : tags.filter((tag) => parseTagIdentity(tag.name).series === activeSeries),
  );
  /** R3 仅远程存在的标签，以伪 TagRecord 形式进入列表（只有名称与目标）。 */
  let remoteOnly = $derived(
    remoteOnlyTags(
      rawTags,
      remoteTags ? [...remoteTags].map(([tagName, oid]) => ({ name: tagName, oid, objectOid: remoteObjects.get(tagName) ?? null })) : null,
    ),
  );
  let remoteOnlyRecords = $derived<TagRecord[]>(
    remoteOnly
      .filter((item) => activeSeries === null || parseTagIdentity(item.name).series === activeSeries)
      .map((item) => ({ name: item.name, targetOid: item.oid, objectOid: item.objectOid ?? undefined, message: "", createdAt: 0 })),
  );
  let remoteOnlyNames = $derived(new Set(remoteOnly.map((item) => item.name)));
  let counts = $derived({ ...filterCounts(seriesScopedTags, remoteTags), remoteOnly: remoteTags ? remoteOnlyRecords.length : null });
  let activeFilter = $derived<TagFilter>(counts.unpushed !== null ? filter : "all");
  let filterDisabledReason = $derived(
    counts.unpushed !== null ? undefined : remoteChecking ? `正在读取 ${remote} 上的标签，读完后才能按远程状态筛选` : `远程状态未知，无法按远程状态筛选：${remoteError ?? `无法确认 ${remote} 上的标签`}`,
  );
  const searchIndex = $derived(tags.map(tagSearchEntry));
  const remoteIndex = $derived(remoteOnlyRecords.map(tagSearchEntry));
  const words = $derived(queryTokens(query));
  let visible = $derived.by(() => {
    if (!loaded?.ok) return [];
    if (activeFilter === "remoteOnly") {
      if (!words.length) return remoteOnlyRecords;
      const index = remoteIndex;
      return remoteOnlyRecords.filter((_, position) => matchesTag(index[position], words));
    }
    if (!words.length && activeFilter === "all" && activeSeries === null) return tags;
    const index = words.length ? searchIndex : null;
    return tags.filter((tag, position) => {
      if (activeSeries !== null && parseTagIdentity(tag.name).series !== activeSeries) return false;
      if (!matchesTagFilter(tag, activeFilter, remoteTags)) return false;
      return !index || matchesTag(index[position], words);
    });
  });
  let visibleNames = $derived(visible.map((tag) => tag.name));
  let headOid = $derived(opened.snapshot.branch.headOid ?? null);
  /** 名称到列表位置：选中项、上一个标签与重名校验都按名查，不再每次线性扫描。 */
  let tagPositions = $derived(new Map(tags.map((tag, position) => [tag.name, position])));
  let unpushedTags = $derived(remoteTags ? tags.filter((tag) => tagRemoteState(tag, remoteTags) === "unpushed") : []);
  /** 本地多余（远程没有）的标签：清理预览的候选。 */
  let extraLocalTags = $derived(localOnlyTags(tags, remoteTags));
  /** 读取标签失败的原因。 */
  let loadFailure = $state<string | null>(null);
  /** 批量推送未推送标签的确认框。 */
  let confirmBatch = $state.raw<TagRecord[] | null>(null);
  /** R4 多选批量操作的确认框。 */
  let batchPrompt = $state<{ action: TagBatchAction; names: string[]; deleteLocal: boolean } | null>(null);
  /** R3 清理本地多余标签：预览勾选。 */
  let cleanupPrompt = $state<{ candidates: TagRecord[]; checked: string[] } | null>(null);
  /** 批量执行中：进度、是否在等登录。 */
  let batch = $state<{ action: TagBatchAction; done: number; total: number; remote: string; paused: boolean; cancelling: boolean } | null>(null);
  let batchRunner: TagBatchRunner | null = null;
  /** 批量结束后的逐条结果，失败项可单独重试。 */
  let batchReport = $state.raw<{ action: TagBatchAction; results: TagBatchResult[]; remote: string; path: string; deleteLocal: boolean } | null>(null);
  let retryingName = $state<string | null>(null);
  /** R4 多选：已选标签与 Shift 锚点。 */
  let selection = $state.raw<TagSelection>(EMPTY_SELECTION);
  /** dialog 布局的键盘当前行（pane 布局跟随详情选中项）。 */
  let focusName = $state<string | null>(null);
  /** R5 签名验证结果缓存（按名称 + 标签对象）。 */
  let verifyCache = $state.raw<Map<string, TagVerifyResult>>(new Map());
  let verifying = $state.raw<Set<string>>(new Set());
  /** R1 检出标签确认。 */
  let checkoutPrompt = $state<{ tag: TagRecord; error: string | null } | null>(null);
  /** R1 基于标签新建分支（宿主未接管时的简易表单）。 */
  let branchPrompt = $state<{ tag: TagRecord; name: string; checkout: boolean; error: string | null } | null>(null);
  /** R2 移动 / 重打标签。target 为空串时等用户填写新目标（移到其它提交）。 */
  let movePrompt = $state<{ tag: TagRecord; target: string; summary: string | null; error: string | null } | null>(null);
  /** R2 移动确认里其它远程上同名标签的状态（多远程时逐个读取）。 */
  let moveRemotes = $state.raw<TagMoveRemoteState[]>([]);
  let moveRemoteToken = 0;
  /** R2 远程不同的标签：确认后以 lease 保护强制推送。 */
  let forcePrompt = $state<{ tag: TagRecord; remoteOid: string; error: string | null } | null>(null);
  /** 创建遇到同名标签（后端 tag_duplicate）时记下名称，提供移动入口。 */
  let createDuplicate = $state<string | null>(null);
  /** 相对时间的参考时刻：按最近一次文字变化定时刷新。 */
  let now = $state(Date.now());
  let nameTouched = $state(draft?.nameTouched ?? false);
  // 销毁阶段也会保存当前输入，直接检查源状态，不再读取已失活的派生值。
  function hasDraft() {
    return nameTouched || !!message || signTag || target !== "HEAD";
  }
  let targetPreview = $state<{ tone: "loading" | "ok" | "error"; text: string; title?: string } | null>(null);
  let nameError = $derived(name !== "" ? validateTagName(name, tagPositions.has(name) ? [name] : []) : null);
  /** 名称与已有标签重名：在提示旁给出「移动现有标签」。 */
  let duplicateTag = $derived.by(() => {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const position = tagPositions.get(trimmed);
    if (position !== undefined && (nameError !== null || createDuplicate === trimmed)) return tags[position];
    return null;
  });
  let headMissing = $derived(
    target.trim().toUpperCase() === "HEAD" && (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid),
  );
  let createDisabledReason = $derived(
    pendingTarget ? "先确认要使用的目标提交" :
    loaded && !loaded.ok ? "请先重试读取本地标签" :
    blocked
      ? BUSY_REASON
      : !name.trim() || !target.trim()
        ? "先填写标签名称和目标提交"
        : nameError
          ? nameError
          : headMissing
            ? "仓库还没有提交，无法在 HEAD 上创建标签"
            : undefined,
  );

  $effect(() => {
    const repo = opened.summary.path;
    if (typeof api.remoteState !== "function") {
      remoteNames = [];
      return;
    }
    // 隐藏时不随每次仓库变化重读远程列表，重新显示时补读。
    if (!active) return;
    let alive = true;
    void Promise.resolve(api.remoteState(repo, opened.generation, nextId()))
      .then((state) => {
        if (!alive || opened.summary.path !== repo || !state?.remotes) return;
        remoteNames = state.remotes.map((item) => item.name);
      })
      .catch(() => {
        if (!alive || opened.summary.path !== repo) return;
        remoteNames = [];
      });
    return () => {
      alive = false;
    };
  });

  $effect(() => {
    const oid = initialTarget;
    if (!oid) return;
    const summary = initialTargetSummary;
    untrack(() => {
      creating = true;
      if (hasDraft() && target !== oid) pendingTarget = { oid, summary };
      else {
        pendingTarget = null;
        target = oid;
        targetSummary = summary;
      }
      void tick().then(() => nameInput?.focus());
      onInitialTargetConsumed?.();
    });
  });

  // 详情及其写入入口只跟随当前可见项，清除搜索时可以回到之前选中的版本。
  let selectedName = $state<string | null>(saved?.selectedName ?? null);
  const selectedTag = $derived(visible.find((tag) => tag.name === selectedName) ?? visible[0] ?? null);
  const detailKey = $derived(creating ? null : selectedTag?.name ?? "");
  $effect(() => {
    void detailKey;
    if (detailPane) detailPane.scrollTop = 0;
  });
  let selectedPrevious = $derived.by(() => (selectedTag ? previousTag(tags, selectedTag.name) : null));
  let createSeries = $derived<string | null>(
    activeSeries !== null ? activeSeries : hasMultiSeries && selectedTag ? parseTagIdentity(selectedTag.name).series : null,
  );
  let versionSuggestions = $derived(suggestNextVersions(rawTags, { series: createSeries }));
  /** 键盘当前行（roving tabindex）：pane 跟随详情选中项，dialog 跟随方向键。 */
  let currentName = $derived.by(() => {
    if (layout === "pane") return selectedTag?.name ?? null;
    return focusName !== null && visibleNames.includes(focusName) ? focusName : (visibleNames[0] ?? null);
  });
  let currentIndex = $derived(currentName === null ? null : visibleNames.indexOf(currentName));
  let multi = $derived(selection.selected.size > 1);
  let selectedNames = $derived(multi ? orderedSelection(selection, visibleNames) : []);

  // 筛选、搜索或刷新后只保留仍可见的已选项。
  $effect(() => {
    const names = visibleNames;
    untrack(() => {
      const next = pruneSelection(selection, names);
      if (next !== selection) selection = next;
    });
  });

  function isRemoteOnly(tag: Pick<TagRecord, "name">): boolean {
    return remoteOnlyNames.has(tag.name) && !tagPositions.has(tag.name);
  }

  function rowSelected(tag: TagRecord): boolean {
    if (selection.selected.size > 0) return selection.selected.has(tag.name);
    return layout === "pane" && !creating && selectedTag?.name === tag.name;
  }

  function verificationOf(tag: TagRecord) {
    return tagVerifyView(verifyCache.get(tagVerifyKey(tag)), tag.signed, { remote: remoteRepo });
  }

  function setSortOrder(next: TagSortOrder) {
    if (next === activeSortOrder) return;
    // 切换排序时保持当前正在查看的可见标签选中，避免重排后突然跳到新的首项。
    if (layout === "pane" && selectedTag) {
      selectedName = selectedTag.name;
    }
    if (onSortOrder) {
      if (sortOrder === undefined) localSortOrder = next;
      onSortOrder(next);
    } else {
      localSortOrder = next;
    }
  }

  function rowElement(tagName: string): HTMLElement | null {
    return Array.from(listBox()?.querySelectorAll<HTMLElement>("[data-tag-row]") ?? []).find((el) => el.dataset.tagRow === tagName) ?? null;
  }

  // 排序切换后若当前已选标签仍在可见列表内，滚动使其保持可见位置（虚拟列表跟随 activeIndex）。
  let lastSortOrder = untrack(() => activeSortOrder);
  $effect(() => {
    const currentOrder = activeSortOrder;
    if (currentOrder === lastSortOrder) return;
    lastSortOrder = currentOrder;
    if (layout !== "pane" || !active) return;
    const keepName = untrack(() => selectedTag?.name ?? null);
    if (!keepName) return;
    void tick().then(() => rowElement(keepName)?.scrollIntoView?.({ block: "nearest" }));
  });

  // 列表行的相对时间：到下一次文字变化时刷新一次，不做固定间隔轮询。
  $effect(() => {
    if (layout !== "pane" || !active) return;
    const shownAt = now;
    let next = Infinity;
    for (const tag of tags) next = Math.min(next, nextRelativeTimeChange(tagTimestamp(tag), shownAt));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => (now = Date.now()), Math.max(1000, next - shownAt));
    return () => clearTimeout(timer);
  });

  // 新建表单：名称为空时预填下一个版本号（标签读完后也补一次），用户动过就不再改。
  $effect(() => {
    if (!creating || !loaded?.ok || !active) return;
    void rawTags;
    untrack(() => prefillName());
  });

  function prefillName() {
    if (nameTouched || name !== "") return;
    const suggestion = versionSuggestions[0]?.version ?? suggestNextVersion(rawTags);
    if (!suggestion) return;
    name = suggestion;
    void tick().then(() => {
      if (document.activeElement === nameInput && name === suggestion) nameInput?.select();
    });
  }

  // 新建表单的目标摘要：HEAD 立即解析，其它输入防抖 300ms 后用 resolveRevision 显示提交标题。
  $effect(() => {
    if (!creating || !active) {
      targetPreview = null;
      return;
    }
    const rev = target.trim();
    const path = opened.summary.path;
    if (targetSummary || !rev) {
      targetPreview = null;
      return;
    }
    const isHead = rev.toUpperCase() === "HEAD";
    const branch = opened.snapshot.branch;
    if (isHead && (branch.unborn || !branch.headOid)) {
      targetPreview = { tone: "error", text: "仓库还没有提交" };
      return;
    }
    if (typeof api.resolveRevision !== "function") return;
    let alive = true;
    targetPreview = { tone: "loading", text: "正在查找提交…" };
    const timer = setTimeout(
      () => {
        void untrack(async () => {
          try {
            const resolved = await api.resolveRevision(path, rev, opened.generation, nextId());
            if (!alive) return;
            const where = isHead ? `HEAD（${branch.detached ? "游离" : branch.name ?? "HEAD"}）` : shortOid(resolved.oid);
            targetPreview = { tone: "ok", text: `${where}：${resolved.summary}`, title: resolved.oid };
          } catch (error) {
            if (!alive) return;
            targetPreview = { tone: "error", text: "找不到这个提交", title: normalizeError(error).message };
          }
        });
      },
      isHead ? 0 : 300,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  });

  /** 详情跟随这个标签；新建表单收起（写入在途时保留）。 */
  function showTag(tag: TagRecord) {
    selectedName = tag.name;
    focusName = tag.name;
    if (creating && !writing) void collapseCreate(false);
  }

  /** 点击行：普通点击单选，Ctrl/Cmd 切换，Shift 区间。 */
  function clickRow(event: MouseEvent, tag: TagRecord) {
    const toggle = event.ctrlKey || event.metaKey;
    const range = event.shiftKey;
    const base = selection.selected.size === 0 && currentName ? { selected: new Set([currentName]), anchor: currentName } : selection;
    selection = pickTag(base, visibleNames, tag.name, { toggle, range });
    showTag(tag);
  }

  $effect(() => {
    if (!active || !loaded?.ok || !restoreScroll) return;
    restoreScroll = false;
    if (revealTag || !visible.length) return;
    void tick().then(() => {
      const host = listBox();
      if (!disposed && host && active) host.scrollTop = scrollTop;
    });
  });

  async function focusRow(tagName: string) {
    await tick();
    if (!active || disposed || currentName !== tagName) return;
    const row = rowElement(tagName);
    row?.focus();
    row?.scrollIntoView?.({ block: "nearest" });
  }

  function moveTo(tag: TagRecord, extend: boolean) {
    if (extend) {
      const base = selection.selected.size === 0 && currentName ? { selected: new Set([currentName]), anchor: currentName } : selection;
      selection = pickTag(base, visibleNames, tag.name, { range: true });
    } else {
      selection = pickTag(EMPTY_SELECTION, visibleNames, tag.name);
    }
    showTag(tag);
    void focusRow(tag.name);
  }

  /**
   * 列表键盘：上下键 / 翻页键 / Home / End 移动（Shift 扩展区间），Space 切换选择，Ctrl/Cmd+A 全选，
   * Esc 收回多选，Enter 查看提交（仅远程标签打开菜单），Delete 删除（多选时批量），菜单键 / Shift+F10 打开菜单。
   */
  function pageIndex(index: number, key: string) {
    if (!visible.length || (key !== "PageDown" && key !== "PageUp")) return null;
    const estimate = layout === "pane" ? PANE_ROW_ESTIMATE : DIALOG_ROW_ESTIMATE;
    const step = Math.max(1, Math.floor((listBox()?.clientHeight || estimate * 6) / estimate) - 1);
    return Math.min(visible.length - 1, Math.max(0, index + (key === "PageDown" ? step : -step)));
  }

  function onSearchKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      query = "";
      return;
    }
    if ((layout === "dialog" && creating) || !visible.length || !["Enter", "ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat && event.key === "Enter") return;
    const current = Math.max(0, currentIndex ?? 0);
    const position = pageIndex(current, event.key) ?? (event.key === "ArrowUp" ? visible.length - 1 : current);
    moveTo(visible[position], false);
  }

  function onListKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event)) return;
    const rowEl = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-tag-row]") : null;
    if (!rowEl || rowEl !== event.target) return;
    const tagName = rowEl.dataset.tagRow ?? "";
    const index = visibleNames.indexOf(tagName);
    const tag = visible[index];
    if (!tag) return;
    if (isContextKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      openMenuFor(tag, pointFor(rowEl), rowEl);
      return;
    }
    const command = event.ctrlKey || event.metaKey;
    if (command && !event.altKey && event.key.toLowerCase() === "a") {
      event.preventDefault();
      selection = selectAllTags(visibleNames, tagName);
      return;
    }
    if (event.key === " " && !command && !event.altKey) {
      event.preventDefault();
      const base = selection.selected.size === 0 && currentName ? { selected: new Set([currentName]), anchor: currentName } : selection;
      selection = pickTag(base, visibleNames, tagName, { toggle: true });
      return;
    }
    if (event.key === "Escape" && multi) {
      event.preventDefault();
      event.stopPropagation();
      selection = pickTag(EMPTY_SELECTION, visibleNames, tagName);
      return;
    }
    if (command || event.altKey) return;
    const next = pageIndex(index, event.key) ?? nextIndex(index, event.key, visible.length);
    if (next !== null && (event.key !== "j" && event.key !== "k" ? true : !event.shiftKey)) {
      event.preventDefault();
      moveTo(visible[next], event.shiftKey);
      return;
    }
    if (event.shiftKey) return;
    if (layout === "pane" && creating) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return;
      if (isRemoteOnly(tag)) openMenuFor(tag, pointFor(rowEl), rowEl);
      else if (!blocked) onOpenHistory(tag.targetOid);
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      if (blocked) return;
      if (multi) askBatch("deleteLocal");
      else if (isRemoteOnly(tag)) askRemoveRemote(tag, false);
      else void askRemove(tag);
    }
  }

  // 菜单和确认框中的对象、远程和批量范围都属于打开时的清单，不能沿用到下一代。
  $effect(() => {
    void readKey;
    void remoteKey;
    void active;
    untrack(() => {
      menu = null;
      menuReturnFocus = null;
      if (writing) return;
      confirmTag = null;
      confirmRemoteDelete = null;
      confirmBatch = null;
      batchPrompt = null;
      cleanupPrompt = null;
      checkoutPrompt = null;
      branchPrompt = null;
      movePrompt = null;
      moveRemoteToken += 1;
      forcePrompt = null;
      promptOrigin = null;
    });
  });

  // 重新显示时相对时间先对齐当前时刻，隐藏期间没有定时刷新。
  $effect(() => {
    if (active) untrack(() => (now = Date.now()));
  });

  $effect(() => {
    if (!active) {
      untrack(() => {
        readSerial += 1;
        readQueue.cancelPending();
        loadingKey = null;
      });
      return;
    }
    if (loaded?.key === readKey || readBlocked) return;
    untrack(() => void loadTags());
  });

  // ls-remote 走网络，只跟仓库和远程走：打开时一次、推送后一次、手动刷新，不随 generation 重跑。
  // 隐藏期间换了仓库或远程不读，重新显示时再读。
  $effect(() => {
    const key = remoteKey;
    if (!active) {
      untrack(() => {
        if (remoteChecking) {
          remoteFor = null;
          remoteChecking = false;
          remoteToken += 1;
          clearTimeout(remoteRetry);
        }
      });
      return;
    }
    untrack(() => {
      if (remoteFor === key) return;
      remoteFor = key;
      remoteTags = null;
      remoteObjects = new Map();
      remoteError = null;
      void loadRemoteTags();
    });
  });

  onDestroy(() => {
    disposed = true;
    tagVerifyCacheHandles.delete(verifyCacheHandle);
    verifyCache = new Map();
    verifying = new Set();
    contexts?.save(initialPath, {
      query, selectedName, series: selectedSeries, scrollTop,
      draft: hasDraft() ? { expanded: creating, name, nameTouched, target, targetSummary, message, sign: signTag } : null,
    });
    readSerial += 1;
    readQueue.close();
    batchRunner?.cancel();
    remoteToken += 1;
    moveRemoteToken += 1;
    clearTimeout(remoteRetry);
  });

  // 外部请求定位某个标签（例如历史标签胶囊「在标签视图中查看」）。
  $effect(() => {
    const wanted = revealTag;
    if (!wanted || !loaded?.ok || loaded.key !== readKey || !active) return;
    untrack(() => {
      const position = tagPositions.get(wanted);
      onRevealTagConsumed?.();
      if (position === undefined) {
        onNotice(`没有找到标签 ${wanted}，可能已被删除。`);
        return;
      }
      query = "";
      filter = "all";
      selectedSeries = null;
      selection = pickTag(EMPTY_SELECTION, [wanted], wanted);
      showTag(tags[position]);
      void focusRow(wanted);
    });
  });

  async function loadRemoteTags(attempt = 1) {
    if (disposed || !active) {
      remoteFor = null;
      return;
    }
    clearTimeout(remoteRetry);
    const key = remoteKey;
    const token = ++remoteToken;
    remoteChecking = true;
    try {
      const listed = await api.tagRemoteState(opened.summary.path, remote);
      if (token !== remoteToken || key !== remoteKey) {
        // 结果还没回来就换了仓库或远程（例如隐藏期间）：下次显示时重读，不卡在“检查中”。
        if (token === remoteToken) remoteFor = null;
        return;
      }
      remoteTags = new Map(listed.map((tag) => [tag.name, tag.oid]));
      remoteObjects = new Map(listed.map((tag) => [tag.name, tag.objectOid ?? null]));
      remoteError = null;
      remoteChecking = false;
    } catch (error) {
      if (token !== remoteToken || key !== remoteKey) {
        if (token === remoteToken) remoteFor = null;
        return;
      }
      const failure = normalizeError(error);
      if (failure.code === "duplicate" && attempt < REMOTE_BUSY_ATTEMPTS) {
        // 与移动确认共用等待上限。切到其他页面时停止重试，返回后再检查。
        remoteRetry = setTimeout(() => {
          if (token === remoteToken && key === remoteKey) void loadRemoteTags(attempt + 1);
        }, REMOTE_BUSY_RETRY_MS);
        return;
      }
      remoteTags = null;
      remoteObjects = new Map();
      remoteError = failure.message;
      remoteChecking = false;
    }
  }

  function remoteStatus(tag: TagRecord): { label: string; tone: string; title: string; canPush: boolean } {
    if (isRemoteOnly(tag)) {
      return { label: "仅远程", tone: "info", title: `只在 ${remote} 上存在，本地没有这个标签`, canPush: false };
    }
    if (!remoteTags) {
      return remoteChecking
        ? { label: "正在检查远程", tone: "skip", title: `正在读取 ${remote} 上的标签`, canPush: true }
        : { label: "远程状态未知", tone: "ignore", title: remoteError ?? `无法确认 ${remote} 上的标签`, canPush: true };
    }
    const oid = remoteTags.get(tag.name);
    if (oid === undefined) return { label: "未推送", tone: "tag", title: `${remote} 上没有这个标签`, canPush: true };
    if (oid === tag.targetOid) return { label: "已推送", tone: "ok", title: `已推送到 ${remote}`, canPush: false };
    return {
      label: "远程不同",
      tone: "danger",
      title: `${remote} 上的同名标签指向 ${shortOid(oid)}，本地指向 ${shortOid(tag.targetOid)}。普通推送不会覆盖，可在菜单中移动标签或强制推送。`,
      canPush: false,
    };
  }

  /** 只有实际写入才占宿主写锁。重复提交不改变在途写入的状态。 */
  async function write<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (blocked || disposed || !active) return undefined;
    let release!: () => void;
    activeWrite = new Promise<void>((resolve) => (release = resolve));
    beginTagWork();
    try {
      return await action();
    } catch (error) {
      const failure = normalizeError(error);
      errorText = failure.message;
      onFailure(failure);
      return undefined;
    } finally {
      endTagWork();
      release();
    }
  }

  function apply(result: TagState) {
    rawTags = result.tags;
    onSnapshot(result.snapshot);
  }

  /**
   * 只读刷新：同一 generation 的快照宿主已有（或正由它自己的刷新读取），不再交回去，
   * 免得宿主替换仓库状态并重读当前差异。更新的快照照常交回。
   */
  function applyRead(result: TagState) {
    rawTags = result.tags;
    if (result.snapshot.generation > opened.generation) onSnapshot(result.snapshot);
  }

  async function loadTags() {
    if (disposed || !active || readBlocked) return;
    const path = opened.summary.path;
    const generation = opened.generation;
    const key = readKey;
    const serial = ++readSerial;
    const current = () => serial === readSerial && active && key === readKey;
    loadingKey = key;
    loadFailure = null;
    errorText = null;
    try {
      const state = await readQueue.run(() => api.tagState(path, generation, nextId()));
      if (!current()) return;
      applyRead(state);
      loaded = { key, ok: true };
    } catch (error) {
      if (!current()) return;
      const failure = normalizeError(error);
      rawTags = [];
      selection = EMPTY_SELECTION;
      loaded = { key, ok: false };
      loadFailure = failure.message;
      onFailure(failure);
    } finally {
      if (serial === readSerial) loadingKey = null;
    }
  }

  async function create() {
    const current = opened;
    const tagName = name.trim();
    const tagTarget = target.trim() || "HEAD";
    const trimmedMessage = message.trim();
    const signed = signTag;
    const annotated = trimmedMessage.length > 0 || signed;
    if (!tagName || !target.trim()) return;
    if (createDisabledReason) return;
    createDuplicate = null;
    // 提交按钮在途时会被禁用，先把焦点放回一直可用的名称框。
    nameInput?.focus();
    const result = await write(async () => {
      try {
        return signed
          ? await api.createTag(current.summary.path, tagName, tagTarget, trimmedMessage || tagName, current.generation, nextId(), true)
          : await api.createTag(current.summary.path, tagName, tagTarget, trimmedMessage, current.generation, nextId());
      } catch (error) {
        if (normalizeError(error).code === "tag_duplicate") createDuplicate = tagName;
        throw error;
      }
    });
    if (opened.summary.path !== current.summary.path) return;
    // 失败时表单和焦点都留着，让用户直接修改后重试；同名时刷新列表以便提供「移动」入口。
    if (!result) {
      if (createDuplicate === tagName && !tagPositions.has(tagName)) void loadTags();
      return;
    }
    apply(result);
    query = "";
    filter = "all";
    selectedSeries = null;
    selection = EMPTY_SELECTION;
    selectedName = tagName;
    void closeCreate();
    onNotice(`已创建标签 ${tagName}${signed ? "（签名标签）" : annotated ? "（附注标签）" : ""}。`);
  }

  async function openCreate() {
    creating = true;
    prefillName();
    await tick();
    nameInput?.focus();
    if (name && !nameTouched) nameInput?.select();
  }

  /** 临时查看其他版本时保留用户输入。主动取消或成功落盘后才清空。 */
  async function collapseCreate(refocus = true) {
    if (layout !== "pane" || !hasDraft()) return closeCreate(refocus);
    creating = false;
    pendingTarget = null;
    createDuplicate = null;
    if (refocus) {
      await tick();
      createToggle?.focus();
    }
  }

  /** 创建或取消后收起并清空；表单节点随之消失，焦点交还给「新建标签」按钮。 */
  async function closeCreate(refocus = true) {
    creating = false;
    name = "";
    nameTouched = false;
    pendingTarget = null;
    target = "HEAD";
    targetSummary = null;
    message = "";
    signTag = false;
    createDuplicate = null;
    if (!refocus) return;
    await tick();
    createToggle?.focus();
  }

  /** 重试会把按钮换成加载态：先把焦点放到常驻的搜索框，否则焦点掉到 body，Esc 就到不了 Modal。 */
  function retryLoad() {
    searchInput?.focus();
    loaded = null;
  }

  function rememberOrigin() {
    promptOrigin = {
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scrollTop: listBox()?.scrollTop ?? 0,
    };
  }

  /** 确认框收起后还原列表滚动，焦点回到触发处；它已不存在时落在搜索框。 */
  async function restoreOrigin() {
    const origin = promptOrigin;
    promptOrigin = null;
    await tick();
    const box = listBox();
    if (box && origin) box.scrollTop = origin.scrollTop;
    const focusTarget = origin?.focus;
    if (focusTarget?.isConnected && !focusTarget.matches(":disabled")) focusTarget.focus({ preventScroll: true });
    else searchInput?.focus();
  }

  /** 推送失败且是认证问题时交给就地登录；返回 true 表示已接手。 */
  function offerLogin(failure: AppFailure, action: string, retry: (credential: HttpCredential) => Promise<AppFailure | null>): boolean {
    if (failure.code !== "auth" || !failure.authTarget || !onAuthRequired) return false;
    const key = readKey;
    const destination = remoteKey;
    const finished = activeWrite;
    return onAuthRequired(failure, action, async (credential) => {
      // 回调可能由宿主立即执行。等原请求释放写锁后再复核仓库、代次和目标远程。
      await finished;
      if (disposed || !active) return null;
      if (key !== readKey || destination !== remoteKey) {
        onNotice("标签或目标远程已变化，请重新核对后操作。");
        return null;
      }
      if (blocked) return { code: "busy", message: BUSY_REASON };
      return (await write(() => retry(credential))) ?? null;
    });
  }

  async function push(tag: TagRecord) {
    const current = opened;
    const targetRemote = remote;
    const result = await write(async () => {
      try {
        return await api.pushTag(current.summary.path, targetRemote, tag.name, current.generation, nextId());
      } catch (error) {
        const failure = normalizeError(error);
        if (offerLogin(failure, `推送标签 ${tag.name}`, (credential) => retryPushTag(current.summary.path, targetRemote, tag, credential))) {
          throw { ...failure, message: `推送标签 ${tag.name} 到 ${targetRemote} 需要登录远程，登录后将自动重试。` };
        }
        throw error;
      }
    });
    if (!result || opened.summary.path !== current.summary.path) return;
    apply(result);
    onNotice(`标签 ${tag.name} 已推送到 ${targetRemote}，没有强制覆盖。`);
    if (remoteTags) remoteTags = new Map(remoteTags).set(tag.name, tag.targetOid);
    void loadRemoteTags();
  }

  async function retryPushTag(path: string, targetRemote: string, tag: TagRecord, credential: HttpCredential): Promise<AppFailure | null> {
    if (opened.summary.path !== path) return null;
    try {
      const state = await api.pushTag(path, targetRemote, tag.name, opened.generation, nextId(), credential);
      if (opened.summary.path !== path) return null;
      errorText = null;
      apply(state);
      onNotice(`标签 ${tag.name} 已推送到 ${targetRemote}，没有强制覆盖。`);
      if (remoteTags) remoteTags = new Map(remoteTags).set(tag.name, tag.targetOid);
      void loadRemoteTags();
      return null;
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "auth") return failure;
      onFailure(failure);
      return null;
    }
  }

  /* ---------------------------------------------------------------- *
   * R4 批量执行：串行、可取消、认证失败暂停续跑，结束后逐条结果与单项重试
   * ---------------------------------------------------------------- */

  /** 批量推送未推送的标签：先确认；远程不同的标签不在范围内。 */
  function askPushAll() {
    if (blocked || !remoteTags || unpushedTags.length === 0) return;
    rememberOrigin();
    confirmBatch = [...unpushedTags];
  }

  async function closeBatchConfirm() {
    confirmBatch = null;
    await restoreOrigin();
  }

  async function pushAll() {
    const queue = confirmBatch;
    if (!queue || blocked) return;
    await closeBatchConfirm();
    await startBatch("push", queue.map((tag) => tag.name), false);
  }

  /** 每个动作对哪些已选标签生效（按可见顺序）。 */
  function batchTargets(action: TagBatchAction, names: readonly string[]): string[] {
    return names.filter((tagName) => {
      const remoteOnlyTag = isRemoteOnly({ name: tagName });
      if (action === "fetch") return remoteOnlyTag;
      if (remoteOnlyTag) return action === "deleteRemote";
      const position = tagPositions.get(tagName);
      const tag = position === undefined ? null : tags[position];
      if (!tag) return false;
      if (action === "push") return !remoteTags || tagRemoteState(tag, remoteTags) === "unpushed";
      if (action === "deleteRemote") return Boolean(remoteTags?.has(tagName));
      if (action === "verify") return tag.signed === true;
      return true;
    });
  }

  function batchUnavailable(action: TagBatchAction, names: readonly string[]): string | null {
    if (blocked || batch) return BUSY_REASON;
    if (action === "verify" && typeof api.tagVerify !== "function") return "当前版本不支持验证签名";
    if ((action === "deleteRemote" || action === "fetch") && !remoteTags) {
      return remoteChecking ? `正在读取 ${remote} 上的标签` : `远程状态未知：${remoteError ?? `无法确认 ${remote} 上的标签`}`;
    }
    if (batchTargets(action, names).length > 0) return null;
    return {
      push: "所选标签都已推送或与远程不同",
      deleteLocal: "所选都是仅远程标签，本地没有可删除的",
      deleteRemote: `所选标签在 ${remote} 上都不存在`,
      fetch: "所选标签本地都已存在，没有仅远程的标签",
      verify: "所选标签都没有签名",
    }[action];
  }

  /** 破坏性批量操作先确认；拉取与验证直接执行。 */
  function askBatch(action: TagBatchAction, names: readonly string[] = selectedNames) {
    const targets = batchTargets(action, names);
    if (targets.length === 0 || batchUnavailable(action, names)) return;
    if (action === "fetch" || action === "verify") {
      void startBatch(action, targets, false);
      return;
    }
    rememberOrigin();
    batchPrompt = { action, names: targets, deleteLocal: false };
  }

  async function closeBatchPrompt() {
    batchPrompt = null;
    await restoreOrigin();
  }

  async function confirmBatchPrompt() {
    const pending = batchPrompt;
    if (!pending || blocked) return;
    await closeBatchPrompt();
    await startBatch(pending.action, pending.names, pending.deleteLocal);
  }

  /** 标签引用的身份：引用对象与目标提交都相同才算同一个标签。 */
  const tagIdentity = (tag: TagRecord): string => `${tag.objectOid ?? ""}\u0000${tag.targetOid}`;

  /** 批量执行中仓库版本变化时，每一块最多重新核对的次数（与后端 settle_read 一致）。 */
  const BATCH_STALE_RETRIES = 6;

  /**
   * 一个动作的单块执行函数：generation 随每次写入前进，结果写回列表与远程状态。
   * 自己的写入也会触发文件监听推进 generation，所以版本变化时重新读取标签，
   * 核对这一块的标签仍是用户确认时的那个，再用新版本继续；真的变了只让这一块失败。
   */
  function batchStep(action: TagBatchAction, path: string, targetRemote: string, deleteLocal: boolean): TagBatchStep {
    let generation = opened.generation;
    const current = () => !disposed && opened.summary.path === path;
    /** 「同时删除本地」只对开始时本地存在的标签生效。 */
    const localAtStart = new Map(rawTags.map((tag) => [tag.name, tagIdentity(tag)]));
    const step = async (names: string[], credential: HttpCredential | null) => {
      if (action === "verify") {
        const report = await api.tagVerify(path, names, generation, nextId());
        if (current()) storeVerification(report.results);
        return names.map((tagName) => {
          const result = report.results.find((item) => item.name === tagName);
          const view = tagVerifyView(result, true, { remote: remoteRepo });
          return { name: tagName, ok: result?.status === "valid", reason: view?.title ?? "没有返回验证结果" };
        });
      }
      if (action === "fetch") {
        const result = await api.tagFetch(path, targetRemote, names, generation, nextId(), credential);
        generation = result.state.generation;
        if (current()) apply(result.state);
        const issues = new Map(result.issues.map((issue) => [issue.name, issue]));
        return names.map((tagName) => {
          const issue = issues.get(tagName);
          return issue ? { name: tagName, ok: false, reason: issue.message } : { name: tagName, ok: true };
        });
      }
      const [tagName] = names;
      let state: TagState;
      if (action === "push") {
        state = await api.pushTag(path, targetRemote, tagName, generation, nextId(), credential);
      } else if (action === "deleteLocal") {
        state = await api.deleteTag(path, tagName, true, generation, nextId());
      } else {
        const alsoLocal = deleteLocal && localAtStart.has(tagName);
        state = await api.deleteRemoteTag(path, targetRemote, tagName, alsoLocal, true, generation, nextId(), credential);
      }
      generation = state.generation;
      if (!current()) return;
      const local = rawTags.find((tag) => tag.name === tagName);
      apply(state);
      if (remoteTags && action === "push" && local) remoteTags = new Map(remoteTags).set(tagName, local.targetOid);
      if (remoteTags && action === "deleteRemote") {
        const nextMap = new Map(remoteTags);
        nextMap.delete(tagName);
        remoteTags = nextMap;
      }
    };
    /** 重新读取标签并跟上最新 generation；本身遇到 stale 时抛回，由调用方计入重试。 */
    const resync = async () => {
      generation = Math.max(generation, opened.generation);
      const state = await api.tagState(path, generation, nextId());
      generation = state.generation;
      if (current()) applyRead(state);
    };
    /** 拉取不覆盖本地标签，验证只读，只删远程不动本地，都不依赖确认时的本地目标。 */
    const guardsLocal = action === "push" || action === "deleteLocal" || (action === "deleteRemote" && deleteLocal);
    return async (names, credential) => {
      let attempted = false;
      for (let retries = 0; ; retries += 1) {
        if (!current()) throw { code: "stale", message: "仓库已切换，未处理。" };
        try {
          if (retries > 0 || opened.generation > generation) await resync();
          if (!current()) continue;
          if (guardsLocal) {
            // 上一项返回的列表也可能已带有外部改动，所以每次执行前都核对，不只在版本变化时。
            const live = new Map(rawTags.map((tag) => [tag.name, tagIdentity(tag)]));
            // 上次尝试其实已删掉本地标签，只是回读时版本又变了：不再重复执行。
            if (action === "deleteLocal" && attempted && names.every((tagName) => !live.has(tagName))) return;
            if (names.some((tagName) => live.get(tagName) !== localAtStart.get(tagName))) {
              throw { code: "tag_changed", message: "标签在确认后已被修改或删除，未处理，请重新核对。" };
            }
          }
          attempted = true;
          return await step(names, credential);
        } catch (error) {
          const failure = normalizeError(error);
          if (failure.code !== "stale") throw error;
          if (retries >= BATCH_STALE_RETRIES) throw { ...failure, message: "仓库状态持续变化，未能完成，请稍后重试。" };
          generation = Math.max(generation, failure.generation ?? generation);
        }
      }
    };
  }

  function beginTagWork(reading = false) {
    if (!reading) writing = true;
    localBusy = true;
    errorText = null;
    if (!reading) onBusy("tag");
  }

  function endTagWork(reading = false) {
    if (!reading) {
      writing = false;
      onBusy(null);
    }
    localBusy = false;
  }

  async function startBatch(action: TagBatchAction, names: string[], deleteLocal: boolean) {
    if (blocked || names.length === 0) return;
    const path = opened.summary.path;
    const targetRemote = remote;
    batchReport = null;
    const runner = new TagBatchRunner(action, names, batchStep(action, path, targetRemote, deleteLocal));
    batchRunner = runner;
    batch = { action, done: 0, total: runner.total, remote: targetRemote, paused: false, cancelling: false };
    beginTagWork(action === "verify");
    let outcome: TagBatchOutcome;
    try {
      outcome = await runner.run(null, (done, total) => {
        if (batch && batchRunner === runner) batch = { ...batch, done, total };
      });
    } finally {
      endTagWork(action === "verify");
    }
    if (disposed || opened.summary.path !== path) {
      batch = null;
      batchRunner = null;
      return;
    }
    handleOutcome(runner, outcome, path, targetRemote, deleteLocal);
  }

  function pausedMessage(action: TagBatchAction, targetRemote: string, left: number): string {
    if (action === "push") return `推送标签到 ${targetRemote} 需要登录远程，登录后将继续推送剩余 ${left} 个标签。`;
    const verb = TAG_BATCH_LABELS[action].verb;
    return `${verb}（${targetRemote}）需要登录远程，登录后将继续处理剩余 ${left} 个标签。`;
  }

  function handleOutcome(runner: TagBatchRunner, outcome: TagBatchOutcome, path: string, targetRemote: string, deleteLocal: boolean) {
    if (outcome.kind === "auth") {
      const left = runner.pending.length;
      const offered = onAuthRequired?.(
        outcome.failure,
        `${TAG_BATCH_LABELS[runner.action].verb} ${left} 个标签`,
        (login) => resumeBatch(runner, path, targetRemote, deleteLocal, login),
        () => cancelBatchLogin(runner, path, targetRemote, deleteLocal),
      );
      if (offered) {
        errorText = pausedMessage(runner.action, targetRemote, left);
        if (batch) batch = { ...batch, paused: true };
        return;
      }
      runner.skipRemaining(outcome.failure.message);
    }
    finishBatch(runner, targetRemote, path, deleteLocal);
  }

  async function resumeBatch(
    runner: TagBatchRunner,
    path: string,
    targetRemote: string,
    deleteLocal: boolean,
    credential: HttpCredential,
  ): Promise<AppFailure | null> {
    if (disposed || !active || batchRunner !== runner || opened.summary.path !== path) return null;
    if (blocked) return { code: "busy", message: BUSY_REASON };
    errorText = null;
    if (batch) batch = { ...batch, paused: false };
    beginTagWork(runner.action === "verify");
    let outcome: TagBatchOutcome;
    try {
      outcome = await runner.run(credential, (done, total) => {
        if (batch && batchRunner === runner) batch = { ...batch, done, total };
      });
    } catch (error) {
      return normalizeError(error);
    } finally {
      endTagWork(runner.action === "verify");
    }
    if (outcome.kind === "auth") {
      if (batch) batch = { ...batch, paused: true };
      errorText = pausedMessage(runner.action, targetRemote, runner.pending.length);
      return outcome.failure;
    }
    if (opened.summary.path === path) finishBatch(runner, targetRemote, path, deleteLocal);
    return null;
  }

  /** 认证暂停后用户取消登录：剩余标签不再处理，汇报已完成的部分并刷新远程状态。 */
  function cancelBatchLogin(runner: TagBatchRunner, path: string, targetRemote: string, deleteLocal: boolean) {
    if (disposed || batchRunner !== runner || opened.summary.path !== path) return;
    errorText = null;
    runner.skipRemaining("已取消登录");
    finishBatch(runner, targetRemote, path, deleteLocal);
  }

  /** 取消在途批量：当前这一项完成后停止。 */
  function cancelBatch() {
    if (!batch || !batchRunner || batch.cancelling) return;
    batchRunner.cancel();
    batch = { ...batch, cancelling: true };
  }

  function finishBatch(runner: TagBatchRunner, targetRemote: string, path: string, deleteLocal: boolean) {
    const results = [...runner.results];
    const summary = summarizeBatch(results);
    batch = null;
    batchRunner = null;
    batchReport = { action: runner.action, results, remote: targetRemote, path, deleteLocal };
    const verb = TAG_BATCH_LABELS[runner.action].verb;
    if (runner.action === "push") {
      onNotice(
        summary.skipped > 0
          ? `已取消登录，批量推送停止：成功 ${summary.ok}，失败 ${summary.failed}，未推送 ${summary.skipped}。`
          : summary.cancelled > 0
            ? `已取消批量推送：成功 ${summary.ok}，失败 ${summary.failed}，未推送 ${summary.cancelled}。`
            : summary.failed === 0
              ? `已推送 ${summary.ok} 个标签到 ${targetRemote}，没有强制覆盖。`
              : `批量推送结束：成功 ${summary.ok}，失败 ${summary.failed}。`,
      );
    } else {
      const left = summary.skipped + summary.cancelled;
      onNotice(
        left > 0
          ? `批量${verb}停止：成功 ${summary.ok}，失败 ${summary.failed}，未处理 ${left}。`
          : summary.failed === 0
            ? `批量${verb}完成：${summary.ok} 个标签。`
            : `批量${verb}结束：成功 ${summary.ok}，失败 ${summary.failed}。`,
      );
    }
    if (runner.action !== "deleteLocal" && runner.action !== "verify") void loadRemoteTags();
    selection = EMPTY_SELECTION;
  }

  /** 结果列表里的单项重试：同一动作、同一远程，只处理这一个标签。 */
  async function retryBatchItem(tagName: string) {
    const report = batchReport;
    if (!report || blocked || retryingName || opened.summary.path !== report.path) return;
    retryingName = tagName;
    const runner = new TagBatchRunner(report.action, [tagName], batchStep(report.action, report.path, report.remote, report.deleteLocal), 1);
    beginTagWork(report.action === "verify");
    let outcome: TagBatchOutcome;
    try {
      outcome = await runner.run(null);
    } finally {
      endTagWork(report.action === "verify");
    }
    const update = (item: TagBatchResult | undefined) => {
      if (!item || batchReport !== report) return;
      const shown = item.status === "ok" && !item.reason ? { ...item, reason: "重试成功" } : item;
      batchReport = { ...report, results: replaceBatchResult(report.results, shown) };
    };
    if (outcome.kind === "auth") {
      const offered = onAuthRequired?.(outcome.failure, `${TAG_BATCH_LABELS[report.action].verb} ${tagName}`, async (login) => {
        if (disposed || !active || batchReport !== report || opened.summary.path !== report.path) {
          retryingName = null;
          return null;
        }
        // 登录后重试同样要拿写锁：其它写入在途时不动，留在登录窗里说明。
        if (blocked) return { code: "busy", message: BUSY_REASON };
        beginTagWork(report.action === "verify");
        let again: TagBatchOutcome;
        try {
          again = await runner.run(login);
        } catch (error) {
          return normalizeError(error);
        } finally {
          endTagWork(report.action === "verify");
        }
        if (again.kind === "auth") return again.failure;
        update(runner.results[0]);
        retryingName = null;
        if (report.action !== "deleteLocal" && report.action !== "verify") void loadRemoteTags();
        return null;
      }, () => {
        retryingName = null;
      });
      if (!offered) {
        update({ name: tagName, status: "failed", reason: outcome.failure.message });
        retryingName = null;
      }
      return;
    }
    update(runner.results[0]);
    retryingName = null;
    if (report.action !== "deleteLocal" && report.action !== "verify") void loadRemoteTags();
  }

  /* ---------------------------------------------------------------- *
   * R3 清理本地多余标签（预览勾选后批量删除本地）与拉取仅远程标签
   * ---------------------------------------------------------------- */

  function askCleanup() {
    if (blocked || extraLocalTags.length === 0) return;
    rememberOrigin();
    cleanupPrompt = { candidates: [...extraLocalTags], checked: [] };
  }

  async function closeCleanup() {
    cleanupPrompt = null;
    await restoreOrigin();
  }

  async function confirmCleanup() {
    const pending = cleanupPrompt;
    if (!pending || pending.checked.length === 0 || blocked) return;
    const names = pending.candidates.map((tag) => tag.name).filter((tagName) => pending.checked.includes(tagName));
    await closeCleanup();
    await startBatch("deleteLocal", names, false);
  }

  function fetchAllRemoteOnly() {
    if (blocked || remoteOnly.length === 0) return;
    void startBatch("fetch", remoteOnly.map((item) => item.name), false);
  }

  /* ---------------------------------------------------------------- *
   * R5 签名验证（只读）：详情打开或用户点「验证」时执行，结果按 (名称, 标签对象) 缓存（LRU 上限）
   * ---------------------------------------------------------------- */

  let verifyRepoKey = untrack(() => checkoutKey(opened.summary.path));

  export function clearVerifyCache(): void {
    if (verifyCache.size > 0) verifyCache = new Map();
    if (verifying.size > 0) verifying = new Set();
  }

  const verifyCacheHandle: TagVerifyCacheHandle = {
    evict: (key) => {
      if (key !== null && checkoutKey(opened.summary.path) !== key) return false;
      const had = verifyCache.size > 0 || verifying.size > 0;
      clearVerifyCache();
      return had;
    },
  };
  tagVerifyCacheHandles.add(verifyCacheHandle);

  // 切换仓库时立即清空旧仓库的签名验证缓存，不跨仓库残留。
  $effect(() => {
    const nextRepoKey = checkoutKey(opened.summary.path);
    if (nextRepoKey === verifyRepoKey) return;
    verifyRepoKey = nextRepoKey;
    untrack(() => clearVerifyCache());
  });

  function touchVerifyKey(key: string) {
    const value = verifyCache.get(key);
    if (value === undefined) return;
    verifyCache.delete(key);
    verifyCache.set(key, value);
  }

  function storeVerification(results: readonly TagVerifyResult[]) {
    if (results.length === 0) return;
    const next = new Map(verifyCache);
    const selectedKey = selectedTag ? tagVerifyKey(selectedTag) : null;
    for (const result of results) {
      const tag = rawTags.find((item) => item.name === result.name);
      const key = tag ? tagVerifyKey(tag) : `${result.name}\u0000${result.tagOid}`;
      next.delete(key);
      next.set(key, result);
    }
    if (selectedKey && next.has(selectedKey)) {
      const activeResult = next.get(selectedKey)!;
      next.delete(selectedKey);
      next.set(selectedKey, activeResult);
    }
    while (next.size > TAG_VERIFY_CACHE_LIMIT) {
      const oldest = next.keys().next().value;
      if (oldest === undefined || oldest === selectedKey) break;
      next.delete(oldest);
    }
    verifyCache = next;
  }

  async function verifyTag(tag: TagRecord, quiet = false) {
    const key = tagVerifyKey(tag);
    if (verifying.has(key) || typeof api.tagVerify !== "function") return;
    const path = opened.summary.path;
    verifying = new Set(verifying).add(key);
    try {
      const report = await api.tagVerify(path, [tag.name], opened.generation, nextId());
      if (disposed || opened.summary.path !== path || !rawTags.some((item) => tagVerifyKey(item) === key)) return;
      storeVerification(report.results);
      if (!quiet) {
        const view = tagVerifyView(report.results.find((item) => item.name === tag.name), true, { remote: remoteRepo });
        if (view) onNotice(`标签 ${tag.name}：${view.title}`);
      }
    } catch (error) {
      if (disposed || opened.summary.path !== path || !rawTags.some((item) => tagVerifyKey(item) === key)) return;
      const failure = normalizeError(error);
      const reason = failure.code === "remote_unsupported" ? "remote_unsupported" : null;
      storeVerification([{ name: tag.name, tagOid: tag.objectOid ?? tag.targetOid, status: "unverifiable", reason, note: failure.message }]);
      if (!quiet) onFailure(failure);
    } finally {
      const next = new Set(verifying);
      next.delete(key);
      verifying = next;
    }
  }

  // pane 详情打开带签名的标签时自动验证一次（只读，不在列表加载时批量验证）。
  $effect(() => {
    if (layout !== "pane" || !active || creating || readBlocked) return;
    const tag = selectedTag;
    if (!tag?.signed || isRemoteOnly(tag) || typeof api.tagVerify !== "function") return;
    const key = tagVerifyKey(tag);
    untrack(() => {
      if (verifyCache.has(key)) {
        touchVerifyKey(key);
        return;
      }
      if (verifying.has(key)) return;
      void verifyTag(tag, true);
    });
  });

  /* ---------------------------------------------------------------- *
   * R1 检出 / 基于标签新建分支或工作区（以目标提交 oid 调用现有接口）
   * ---------------------------------------------------------------- */

  function askCheckout(tag: TagRecord) {
    if (blocked) return;
    rememberOrigin();
    checkoutPrompt = { tag, error: null };
  }

  async function closeCheckout() {
    checkoutPrompt = null;
    await restoreOrigin();
  }

  async function confirmCheckout() {
    const pending = checkoutPrompt;
    if (!pending || blocked) return;
    const current = opened;
    const snapshot = await write(() => api.checkoutCommit(current.summary.path, pending.tag.targetOid, current.generation, nextId()));
    if (opened.summary.path !== current.summary.path) return;
    if (!snapshot) {
      if (checkoutPrompt) checkoutPrompt = { ...checkoutPrompt, error: errorText };
      return;
    }
    onSnapshot(snapshot);
    await closeCheckout();
    onNotice(`已检出标签 ${pending.tag.name}（${shortOid(pending.tag.targetOid)}），当前处于游离 HEAD。`);
  }

  /** 检出确认里的「改为新建分支」：换成基于标签新建分支。 */
  async function checkoutAsBranch() {
    const pending = checkoutPrompt;
    if (!pending) return;
    checkoutPrompt = null;
    // 交给宿主或被拦下时不会再开本组件的弹窗：先还回焦点与滚动，不留下旧的起点给后续弹窗复用。
    if (onCreateBranchFrom || blocked) await restoreOrigin();
    createBranchFromTag(pending.tag, false);
  }

  function createBranchFromTag(tag: TagRecord, worktree: boolean) {
    if (blocked) return;
    if (onCreateBranchFrom) {
      onCreateBranchFrom({ oid: tag.targetOid, label: `标签 ${tag.name}`, tag: tag.name, worktree });
      return;
    }
    if (worktree) return;
    // 从检出确认转来时沿用它记下的起点（触发检出的那一处）。
    if (!promptOrigin) rememberOrigin();
    branchPrompt = { tag, name: "", checkout: true, error: null };
  }

  async function closeBranchPrompt() {
    branchPrompt = null;
    await restoreOrigin();
  }

  async function confirmBranchPrompt() {
    const pending = branchPrompt;
    const branchName = pending?.name.trim();
    if (!pending || !branchName || blocked) return;
    const current = opened;
    const result = await write(() =>
      api.createBranchFrom(current.summary.path, branchName, pending.tag.targetOid, pending.checkout, current.generation, nextId()),
    );
    if (opened.summary.path !== current.summary.path) return;
    if (!result) {
      if (branchPrompt) branchPrompt = { ...branchPrompt, error: errorText };
      return;
    }
    onSnapshot(result.snapshot);
    await closeBranchPrompt();
    onNotice(
      pending.checkout
        ? `已从标签 ${pending.tag.name} 创建并切换到 ${branchName}。`
        : `已从标签 ${pending.tag.name} 创建分支 ${branchName}，当前分支没有切换。`,
    );
  }

  /* ---------------------------------------------------------------- *
   * R2 移动 / 重打标签与强制推送
   * ---------------------------------------------------------------- */

  /**
   * 打开移动确认。moveTarget：undefined 为原目标（编辑附注 / 重打），空串为等用户填写（移到其它提交）。
   * 多远程时顺带读取其它远程上同名标签的指向。
   */
  function openMove(tag: TagRecord, moveTarget?: string, summary?: string | null) {
    if (blocked) return;
    rememberOrigin();
    movePrompt = { tag, target: moveTarget ?? tag.targetOid, summary: summary ?? null, error: null };
    void loadMoveRemotes(tag.name);
  }

  async function closeMove() {
    movePrompt = null;
    moveRemoteToken += 1;
    moveRemotes = [];
    await restoreOrigin();
  }

  /** 同一仓库同时只有一个 ls-remote：逐个读取其它远程，撞上在途的读取时稍后再问。 */
  async function loadMoveRemotes(tagName: string) {
    const token = ++moveRemoteToken;
    const path = opened.summary.path;
    const others = remoteNames.filter((remoteName) => remoteName !== remote);
    moveRemotes = others.map((remoteName) => ({ name: remoteName, oid: undefined, note: `正在读取 ${remoteName} 上的标签`, loading: true }));
    const alive = () => token === moveRemoteToken && opened.summary.path === path;
    for (const remoteName of others) {
      let next: TagMoveRemoteState;
      for (let attempt = 0; ; attempt += 1) {
        try {
          const listed = await api.tagRemoteState(path, remoteName);
          next = { name: remoteName, oid: listed.find((item) => item.name === tagName)?.oid ?? null };
          break;
        } catch (error) {
          const failure = normalizeError(error);
          if (failure.code === "duplicate" && attempt < REMOTE_BUSY_ATTEMPTS) {
            await new Promise((resolve) => setTimeout(resolve, REMOTE_BUSY_RETRY_MS));
            if (!alive()) return;
            continue;
          }
          next = { name: remoteName, oid: undefined, note: `无法读取 ${remoteName} 上的标签：${failure.message}` };
          break;
        }
      }
      if (!alive()) return;
      moveRemotes = moveRemotes.map((item) => (item.name === remoteName ? next : item));
    }
  }

  /** 远程上这个标签引用本身的值：lease 的期望值；远程没有时为 null。 */
  function remoteLease(tagName: string): string | null {
    const object = remoteObjects.get(tagName);
    return object ?? remoteTags?.get(tagName) ?? null;
  }

  async function confirmMove(request: TagMoveRequest) {
    const pending = movePrompt;
    if (!pending || blocked) return;
    const current = opened;
    const tag = pending.tag;
    const targetRemote = remote;
    const lease = remoteLease(tag.name);
    const moved = await write(() =>
      api.tagMove(
        current.summary.path,
        tag.name,
        tag.objectOid ?? tag.targetOid,
        request.target,
        request.message,
        request.sign,
        current.generation,
        nextId(),
      ),
    );
    if (opened.summary.path !== current.summary.path) return;
    if (!moved) {
      if (movePrompt) movePrompt = { ...movePrompt, error: errorText };
      return;
    }
    apply(moved);
    selectedName = tag.name;
    const wasCreating = creating && name.trim() === tag.name;
    await closeMove();
    if (wasCreating) void closeCreate(false);
    const after = moved.tags.find((item) => item.name === tag.name);
    onNotice(`已将标签 ${tag.name} 移到 ${shortOid(after?.targetOid ?? request.target)}。`);
    if (request.forcePush) await forcePush(tag.name, targetRemote, lease);
  }

  function askForcePush(tag: TagRecord) {
    const remoteOid = remoteTags?.get(tag.name);
    if (!remoteOid || blocked) return;
    rememberOrigin();
    forcePrompt = { tag, remoteOid, error: null };
  }

  async function closeForcePrompt() {
    forcePrompt = null;
    await restoreOrigin();
  }

  async function confirmForcePush() {
    const pending = forcePrompt;
    if (!pending || blocked) return;
    const ok = await forcePush(pending.tag.name, remote, remoteLease(pending.tag.name));
    if (ok) await closeForcePrompt();
    else if (forcePrompt) forcePrompt = { ...forcePrompt, error: errorText };
  }

  /** 以 lease 保护强制推送；认证失败交给就地登录。返回是否成功。 */
  async function forcePush(tagName: string, targetRemote: string, lease: string | null): Promise<boolean> {
    const current = opened;
    const result = await write(async () => {
      try {
        return await api.tagPushForce(current.summary.path, targetRemote, tagName, lease, opened.generation, nextId());
      } catch (error) {
        const failure = normalizeError(error);
        if (
          offerLogin(failure, `强制推送标签 ${tagName}`, async (credential) => {
            try {
              const state = await api.tagPushForce(current.summary.path, targetRemote, tagName, lease, opened.generation, nextId(), credential);
              if (opened.summary.path !== current.summary.path) return null;
              errorText = null;
              apply(state);
              forcePrompt = null;
              onNotice(`已强制推送标签 ${tagName} 到 ${targetRemote}。`);
              void loadRemoteTags();
              return null;
            } catch (retryError) {
              const retryFailure = normalizeError(retryError);
              if (retryFailure.code === "auth") return retryFailure;
              onFailure(retryFailure);
              return null;
            }
          })
        ) {
          throw { ...failure, message: `强制推送标签 ${tagName} 到 ${targetRemote} 需要登录远程，登录后将自动重试。` };
        }
        throw error;
      }
    });
    if (!result || opened.summary.path !== current.summary.path) return false;
    apply(result);
    onNotice(`已强制推送标签 ${tagName} 到 ${targetRemote}（lease 保护，远程未被他人改动）。`);
    void loadRemoteTags();
    return true;
  }

  /** 标签视图局部快捷键；输入控件内或 IME 组字时都不处理。行上的键由 onListKeydown 处理。 */
  function onPaneKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableTarget(event.target)) return;
    if (menu || confirmTag || confirmRemoteDelete || confirmBatch || batchPrompt || cleanupPrompt || checkoutPrompt || branchPrompt || movePrompt || forcePrompt) return;
    if (event.key === "/") {
      // 新建表单打开时只聚焦搜索，保留表单和已填写的内容。
      event.preventDefault();
      searchInput?.focus();
      return;
    }
    if (event.key === "n" && !event.shiftKey) {
      if (creating) return;
      event.preventDefault();
      void openCreate();
    }
  }

  function isEditableTarget(eventTarget: EventTarget | null): boolean {
    if (!(eventTarget instanceof HTMLElement)) return false;
    if (eventTarget.isContentEditable) return true;
    return Boolean(eventTarget.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']"));
  }

  function clearFilters() {
    query = "";
    filter = "all";
    selectedSeries = null;
    searchInput?.focus();
  }

  function askRemoveRemote(tag: TagRecord, deleteLocal = false) {
    const remoteOid = remoteTags?.get(tag.name);
    if (!remoteOid || blocked) return;
    rememberOrigin();
    const localExists = tagPositions.has(tag.name);
    alsoDeleteLocalTag = deleteLocal && localExists;
    confirmRemoteDelete = { tag, remoteName: remote, remoteOid, localExists };
  }

  async function closeRemoteConfirm() {
    confirmRemoteDelete = null;
    alsoDeleteLocalTag = false;
    await restoreOrigin();
  }

  async function removeRemote() {
    const pending = confirmRemoteDelete;
    if (!pending || blocked) return;
    const current = opened;
    const deleteLocal = alsoDeleteLocalTag && pending.localExists;
    const result = await write(async () => {
      try {
        return await api.deleteRemoteTag(
          current.summary.path,
          pending.remoteName,
          pending.tag.name,
          deleteLocal,
          true,
          current.generation,
          nextId(),
        );
      } catch (error) {
        const failure = normalizeError(error);
        if (
          offerLogin(failure, `删除远程标签 ${pending.tag.name}`, (credential) =>
            retryDeleteRemoteTag(current.summary.path, pending.remoteName, pending.tag.name, deleteLocal, credential),
          )
        ) {
          throw { ...failure, message: `从 ${pending.remoteName} 删除远程标签 ${pending.tag.name} 需要登录远程，登录后将自动重试。` };
        }
        throw error;
      }
    });
    if (opened.summary.path !== current.summary.path) return;
    if (result) {
      apply(result);
      if (remoteTags) {
        const nextMap = new Map(remoteTags);
        nextMap.delete(pending.tag.name);
        remoteTags = nextMap;
      }
      void loadRemoteTags();
    }
    await closeRemoteConfirm();
    if (result) {
      onNotice(
        deleteLocal
          ? `已从远程 ${pending.remoteName} 删除标签 ${pending.tag.name}，并同步删除了本地同名标签。`
          : pending.localExists
            ? `已从远程 ${pending.remoteName} 删除标签 ${pending.tag.name}，本地同名标签已保留。`
            : `已从远程 ${pending.remoteName} 删除标签 ${pending.tag.name}。`,
      );
    }
  }

  async function retryDeleteRemoteTag(
    path: string,
    remoteName: string,
    tagName: string,
    deleteLocal: boolean,
    credential: HttpCredential,
  ): Promise<AppFailure | null> {
    if (opened.summary.path !== path) return null;
    try {
      const state = await api.deleteRemoteTag(path, remoteName, tagName, deleteLocal, true, opened.generation, nextId(), credential);
      if (opened.summary.path !== path) return null;
      errorText = null;
      apply(state);
      if (remoteTags) {
        const nextMap = new Map(remoteTags);
        nextMap.delete(tagName);
        remoteTags = nextMap;
      }
      void loadRemoteTags();
      onNotice(
        deleteLocal
          ? `已从远程 ${remoteName} 删除标签 ${tagName}，并同步删除了本地同名标签。`
          : `已从远程 ${remoteName} 删除标签 ${tagName}，本地同名标签已保留。`,
      );
      return null;
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "auth") return failure;
      onFailure(failure);
      return null;
    }
  }

  /** 删除确认用对话框：列表留在原处，关闭后焦点回到触发按钮。 */
  async function askRemove(tag: TagRecord) {
    rememberOrigin();
    // 确认框默认把焦点放在安全的「取消」上，破坏性操作必须多走一步。
    confirmTag = tag;
  }

  /** 列表显示回来后还原滚动，焦点回到触发按钮；它已不存在时落在搜索框。 */
  async function closeConfirm() {
    confirmTag = null;
    await restoreOrigin();
  }

  async function remove() {
    const tag = confirmTag;
    if (!tag || blocked) return;
    const current = opened;
    const result = await write(() => api.deleteTag(current.summary.path, tag.name, true, current.generation, nextId()));
    if (opened.summary.path !== current.summary.path) return;
    if (result) apply(result);
    await closeConfirm();
    if (result) onNotice(`已删除本地标签 ${tag.name}，远程上的同名标签不受影响。`);
  }

  function compareReason(tag: TagRecord): string | undefined {
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) {
      return "当前仓库还没有提交（无 HEAD），暂时无法对比";
    }
    if (!tag.targetOid) {
      return "缺少该标签的目标提交号，无法对比";
    }
    return undefined;
  }

  async function copyOid(oid: string, notify = false) {
    try {
      await navigator.clipboard.writeText(oid);
      copied = oid;
      if (notify) onNotice(`已复制目标哈希 ${shortOid(oid)}`);
      setTimeout(() => {
        if (copied === oid) copied = null;
      }, 1500);
    } catch {
      copied = null;
      if (!disposed) onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制目标哈希。" });
    }
  }

  async function copyTagName(tagName: string) {
    try {
      await navigator.clipboard.writeText(tagName);
      if (!disposed) onNotice(`已复制标签名 ${tagName}`);
      return true;
    } catch {
      if (!disposed) onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制标签名。" });
      return false;
    }
  }

  async function copyChangelog(markdown: string, label: string) {
    try {
      await navigator.clipboard.writeText(markdown);
      if (!disposed) onNotice(`已复制 ${label} 的 Markdown 变更日志`);
      return true;
    } catch {
      if (!disposed) onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制变更日志。" });
      return false;
    }
  }

  /** R1 检出 / 新建分支 / 新建工作区：右键菜单与详情「更多」共用这一组条目。 */
  function refEntries(tag: TagRecord): ContextMenuEntry[] {
    const busyReason = blocked ? BUSY_REASON : undefined;
    const noTarget = tag.targetOid ? undefined : "缺少该标签的目标提交号";
    const entries: ContextMenuEntry[] = [
      { id: "checkout", label: "检出此标签…", icon: "commit", disabledReason: busyReason ?? noTarget, run: () => askCheckout(tag) },
      { id: "branch-from", label: "基于此标签新建分支…", icon: "branch", disabledReason: busyReason ?? noTarget, run: () => createBranchFromTag(tag, false) },
    ];
    if (onCreateBranchFrom) {
      entries.push({ id: "worktree-from", label: "基于此标签新建工作区…", icon: "folder-plus", disabledReason: busyReason ?? noTarget, run: () => createBranchFromTag(tag, true) });
    }
    return entries;
  }

  /** 行菜单入口：多选且右键已选行时给批量菜单，仅远程标签给精简菜单。 */
  function openMenuFor(tag: TagRecord, point: { x: number; y: number }, returnFocusEl: HTMLElement | null = null) {
    if (multi && selection.selected.has(tag.name)) {
      openBatchMenu(point, returnFocusEl);
      return;
    }
    if (isRemoteOnly(tag)) {
      openRemoteOnlyMenu(tag, point, returnFocusEl);
      return;
    }
    openTagMenu(tag, point, returnFocusEl);
  }

  function batchEntries(names: readonly string[]): ContextMenuEntry[] {
    const entry = (action: TagBatchAction, label: string, icon: "arrow-up" | "upload" | "trash" | "cloud" | "download" | "check-circle", danger = false): ContextMenuEntry => {
      const count = batchTargets(action, names).length;
      return {
        id: `batch-${action}`,
        label: `${label}${count ? `（${count}）` : ""}${action === "fetch" || action === "verify" ? "" : "…"}`,
        icon,
        danger,
        disabledReason: batchUnavailable(action, names) ?? undefined,
        run: () => askBatch(action, names),
      };
    };
    return joinMenuGroups(
      [
        { heading: `已选 ${names.length} 个标签` },
        entry("push", `推送到 ${remote}`, "upload"),
        entry("fetch", "从远程拉取", "download"),
        entry("verify", "验证签名", "check-circle"),
      ],
      [entry("deleteLocal", "删除本地标签", "trash", true), entry("deleteRemote", `从 ${remote} 删除`, "cloud", true)],
    );
  }

  function openBatchMenu(point: { x: number; y: number }, returnFocusEl: HTMLElement | null) {
    menuReturnFocus = returnFocusEl;
    menu = { x: point.x, y: point.y, entries: batchEntries(selectedNames), label: `已选 ${selectedNames.length} 个标签的操作` };
  }

  function openRemoteOnlyMenu(tag: TagRecord, point: { x: number; y: number }, returnFocusEl: HTMLElement | null) {
    const busyReason = blocked ? BUSY_REASON : undefined;
    const entries = joinMenuGroups(
      [{ id: "fetch", label: `从 ${remote} 拉取到本地`, icon: "download", disabledReason: busyReason, run: () => void startBatch("fetch", [tag.name], false) }],
      [
        { id: "copy-name", label: "复制标签名", icon: "copy", run: () => void copyTagName(tag.name) },
        { id: "copy-oid", label: "复制目标哈希", icon: "copy", run: () => void copyOid(tag.targetOid, true) },
      ],
      [{ id: "delete-remote", label: `从远程删除（${remote}）…`, icon: "cloud", danger: true, disabledReason: busyReason, run: () => askRemoveRemote(tag, false) }],
    );
    menuReturnFocus = returnFocusEl;
    menu = { x: point.x, y: point.y, entries, label: `标签 ${tag.name} 的操作` };
  }

  /** 标签行菜单：整行右键、菜单键或行尾「⋯」共用这一份。 */
  function openTagMenu(
    tag: TagRecord,
    point: { x: number; y: number },
    returnFocusEl: HTMLElement | null = null,
  ) {
    const status = remoteStatus(tag);
    const busyReason = blocked ? BUSY_REASON : undefined;

    const inspectGroup: ContextMenuEntry[] = [
      {
        id: "view-commit",
        label: "查看提交",
        icon: "history",
        disabledReason: busyReason,
        run: () => onOpenHistory(tag.targetOid),
      },
    ];
    if (onCompare) {
      inspectGroup.push({
        id: "compare",
        label: "与当前分支对比…",
        icon: "git-compare",
        disabledReason: (writing ? BUSY_REASON : undefined) ?? compareReason(tag),
        run: () => {
          if (!tag.targetOid) return;
          onCompare({ kind: "tag", name: tag.name, oid: tag.targetOid });
        },
      });
      const previous = layout === "pane" ? previousTag(tags, tag.name) : null;
      if (previous) {
        inspectGroup.push({
          id: "compare-previous",
          label: `与上一个标签 ${previous.name} 对比…`,
          icon: "git-compare",
          disabledReason: writing ? BUSY_REASON : undefined,
          run: () =>
            onCompare(
              { kind: "tag", name: tag.name, oid: tag.targetOid },
              { kind: "tag", name: previous.name, oid: previous.targetOid },
            ),
        });
      }
    }

    if (tag.signed) {
      const key = tagVerifyKey(tag);
      inspectGroup.push({
        id: "verify",
        label: "验证签名",
        icon: "check-circle",
        disabledReason: verifying.has(key) ? "正在验证签名" : typeof api.tagVerify !== "function" ? "当前版本不支持验证签名" : undefined,
        run: () => void verifyTag(tag),
      });
    }

    const actionGroup: ContextMenuEntry[] = [...refEntries(tag)];
    if (status.canPush) {
      actionGroup.push({
        id: "push",
        label: `推送到 ${remote}`,
        icon: "upload",
        disabledReason: busyReason,
        run: () => void push(tag),
      });
    }
    if (status.tone === "danger") {
      actionGroup.push({
        id: "force-push",
        label: `强制推送到 ${remote}（覆盖远程）…`,
        icon: "upload",
        danger: true,
        disabledReason: busyReason,
        run: () => askForcePush(tag),
      });
    }

    const editAndCopyGroup: ContextMenuEntry[] = [
      {
        id: "move",
        label: "移动到其它提交…",
        icon: "arrow-right",
        disabledReason: busyReason,
        run: () => openMove(tag, ""),
      },
      {
        id: "edit-note",
        label: tagKind(tag) === "annotated" ? "编辑附注…" : "添加附注 / 签名…",
        icon: "pencil",
        disabledReason: busyReason,
        run: () => openMove(tag),
      },
      { id: "copy-name", label: "复制标签名", icon: "copy", run: () => void copyTagName(tag.name) },
      { id: "copy-oid", label: "复制目标哈希", icon: "copy", run: () => void copyOid(tag.targetOid, true) },
    ];

    const dangerGroup: ContextMenuEntry[] = [
      {
        id: "delete-local",
        label: "删除本地标签…",
        icon: "trash",
        danger: true,
        disabledReason: busyReason,
        run: () => void askRemove(tag),
      },
    ];
    if (remoteTags?.has(tag.name)) {
      dangerGroup.push(
        {
          id: "delete-remote",
          label: `从远程删除（${remote}）…`,
          icon: "cloud",
          danger: true,
          disabledReason: busyReason,
          run: () => askRemoveRemote(tag, false),
        },
        {
          id: "delete-local-and-remote",
          label: `删除本地和远程（${remote}）…`,
          icon: "trash",
          danger: true,
          disabledReason: busyReason,
          run: () => askRemoveRemote(tag, true),
        },
      );
    }

    const entries = joinMenuGroups(inspectGroup, actionGroup, editAndCopyGroup, dangerGroup);
    menuReturnFocus = returnFocusEl;
    menu = { x: point.x, y: point.y, entries, label: `标签 ${tag.name} 的操作` };
  }
</script>

{#snippet createForm()}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <form
    id="tag-create-form"
    class="tag-create"
    data-tag-create
    onsubmit={(event) => {
      event.preventDefault();
      void create();
    }}
    onkeydown={(event) => {
      if (isImeComposing(event)) {
        if (event.key === "Enter" || event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!writing && !event.repeat) void collapseCreate();
    }}
  >
    {#if pendingTarget}
      {@const requested = pendingTarget}
      <div class="callout tag-draft-target" role="status">
        <span>草稿的目标是 {target || "（空）"}。改用历史中选择的 {shortOid(requested.oid)} {requested.summary ?? ""}？</span>
        <button type="button" class="btn btn-secondary btn-sm" onclick={() => (pendingTarget = null)}>保留原目标</button>
        <button type="button" class="btn btn-secondary btn-sm" onclick={() => {
          target = requested.oid;
          targetSummary = requested.summary;
          pendingTarget = null;
        }}>改用选中提交</button>
      </div>
    {/if}
    <div class="tag-create-grid">
      <div class="form-group">
        <label class="label" for="tag-name">标签名称</label>
        <!-- 不随 blocked 禁用：禁用会把刚给的焦点弄丢；提交本身由 write 拦住。 -->
        <div class="tag-name-field">
          <input
            id="tag-name"
            class="input code"
            readonly={writing}
            bind:this={nameInput}
            bind:value={name}
            oninput={() => {
              nameTouched = true;
              createDuplicate = null;
            }}
            placeholder="例如 v1.0.0"
            autocomplete="off"
            spellcheck="false"
            aria-invalid={nameError ? "true" : undefined}
            aria-describedby={nameError ? "tag-name-error" : undefined}
          />
          {#if name && !writing}
            <button type="button" class="field-clear" aria-label="清空标签名称" title="清空标签名称" onclick={() => { name = ""; nameTouched = true; nameInput?.focus(); }}><Icon name="x" size={12} /></button>
          {/if}
        </div>
        {#if nameError || duplicateTag}
          <p class="hint tag-name-error" id="tag-name-error" data-tag-name-error>
            {nameError ?? `已有名为 ${duplicateTag?.name} 的标签。`}
            {#if duplicateTag}
              {@const existing = duplicateTag}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-tag-move-existing
                title={blocked ? BUSY_REASON : `把现有标签 ${existing.name} 从 ${shortOid(existing.targetOid)} 移到这里填写的目标`}
                disabled={blocked}
                onclick={() => openMove(existing, target.trim() || "HEAD", targetSummary ?? (targetPreview?.tone === "ok" ? targetPreview.text : null))}
              ><Icon name="pencil" size={12} />移动现有标签到此提交…</button>
            {/if}
          </p>
        {:else if versionSuggestions.length > 0}
          <div class="tag-version-picks" role="group" aria-label="推荐版本号">
            {#each versionSuggestions as item (item.kind)}
              <button
                type="button"
                class="tag-version-chip"
                data-version-pick={item.kind}
                aria-pressed={name.trim() === item.version}
                title={writing ? BUSY_REASON : `填入${item.label}版本 ${item.version}`}
                disabled={writing}
                onclick={() => {
                  name = item.version;
                  nameTouched = true;
                  nameInput?.focus();
                }}
              >
                <span class="tvc-label">{item.label}</span>
                <code>{item.version}</code>
              </button>
            {/each}
          </div>
        {/if}
      </div>
      <div class="form-group">
        <label class="label" for="tag-target">目标提交</label>
        <input
          id="tag-target"
          class="input code"
          bind:value={target}
          oninput={() => (targetSummary = null)}
          placeholder="HEAD 或提交哈希"
          title={blocked ? BUSY_REASON : undefined}
          disabled={blocked}
          autocomplete="off"
          spellcheck="false"
        />
      </div>
    </div>
    {#if targetSummary}
      <div class="tag-target-card ok" data-tag-target-summary><Icon name="commit" size={13} /><span class="ttc-text"><strong>{targetSummary}</strong></span><code>{shortOid(target)}</code></div>
    {:else if targetPreview}
      <div class={`tag-target-card tag-target-preview ${targetPreview.tone}`} title={targetPreview.title}>
        {#if targetPreview.tone === "loading"}<span class="spinner"></span>{:else if targetPreview.tone === "error"}<Icon name="alert-circle" size={13} />{:else}<Icon name="commit" size={13} />{/if}
        <span class="ttc-text" data-tag-target-preview={targetPreview.tone}>{targetPreview.text}</span>
      </div>
    {/if}
    <div class="form-group">
      <label class="label" for="tag-message">
        标签附注
        <span class="label-optional">{signTag ? "签名时留空默认使用标签名" : "可选 · 填写后创建附注标签"}</span>
      </label>
      {#if layout === "pane"}
        <textarea
          id="tag-message"
          class="input tag-message-input"
          aria-label="标签附注"
          rows={3}
          bind:value={message}
          placeholder={signTag ? "签名标签附注（留空默认使用标签名）" : "写下本次版本的核心改动或发布说明（留空则创建轻量标签）"}
          title={blocked ? BUSY_REASON : undefined}
          disabled={blocked}
        ></textarea>
      {:else}
        <input id="tag-message" class="input" aria-label="标签附注" bind:value={message} placeholder={signTag ? "签名标签附注（留空默认使用标签名）" : "可选附注；填写后创建附注标签"} title={blocked ? BUSY_REASON : undefined} disabled={blocked} />
      {/if}
    </div>
    <div class="tag-sign-card">
      <label class="switch">
        <input type="checkbox" data-tag-sign bind:checked={signTag} title={blocked ? BUSY_REASON : "使用已配置的 GPG / SSH 密钥对标签签名"} disabled={blocked} />
        <span>对标签进行签名</span>
      </label>
      <p class="hint">{signTag ? "使用已配置的 GPG 或 SSH 密钥创建签名标签；若无可用签名密钥将如实报告失败原因。" : "使用已配置的 GPG 或 SSH 密钥签署此版本。"}</p>
    </div>
    <div class="create-form-actions">
      {#if layout === "pane" && hasDraft()}
        <button type="button" class="btn btn-ghost" disabled={writing} title="暂时收起，按 N 继续填写" onclick={() => collapseCreate()}>收起草稿</button>
      {/if}
      <button type="button" class="btn btn-secondary" title={writing ? BUSY_REASON : undefined} disabled={writing} onclick={() => closeCreate()}>取消</button>
      <button type="submit" class="btn btn-primary" title={createDisabledReason} disabled={createDisabledReason !== undefined}><Icon name="plus" size={14} />创建标签</button>
    </div>
  </form>
{/snippet}

{#snippet searchField(showCount = true)}
  <div class="field">
    <Icon name="search" size={14} />
    <input
      id={layout === "pane" ? "tags-search" : undefined}
      aria-label="搜索标签"
      bind:this={searchInput}
      bind:value={query}
      placeholder="搜索标签、哈希或附注"
      title="按名称、哈希前缀、作者或附注搜索，空格分隔多个词。按 ↓ 或 Enter 定位结果"
      aria-controls={listId}
      autocomplete="off"
      spellcheck="false"
      onkeydown={onSearchKeydown}
    />
    {#if query}
      <button type="button" class="field-clear" aria-label="清空标签搜索" onclick={() => { query = ""; searchInput?.focus(); }}><Icon name="x" size={12} /></button>
    {/if}
  </div>
  {#if showCount && loaded?.ok}<span class="count">{tags.length}</span>{/if}
{/snippet}

{#snippet sortToggle(compact = false)}
  <div class="segmented tag-sort-toggle" class:compact role="group" aria-label="标签排序方式">
    {#each SORT_OPTIONS as option (option.id)}
      <button
        type="button"
        data-tag-sort={option.id}
        aria-label={option.label}
        aria-pressed={activeSortOrder === option.id}
        title={option.title}
        onclick={() => setSortOrder(option.id)}
      >{compact ? option.shortLabel : option.label}</button>
    {/each}
  </div>
{/snippet}

{#snippet remoteSelect()}
  {#if remoteNames.length > 1}
    <select
      class="input tag-remote-select"
      aria-label="目标远程"
      data-tag-remote-select
      value={remote}
      title={writing ? BUSY_REASON : "选择推送或删除远程标签的目标远程"}
      disabled={writing}
      onchange={(event) => (selectedRemote = (event.currentTarget as HTMLSelectElement).value)}
    >
      {#each remoteNames as remoteItem (remoteItem)}
        <option value={remoteItem}>{remoteItem}</option>
      {/each}
    </select>
  {/if}
{/snippet}

{#snippet remoteRefresh(compact = false)}
  <!-- 检查中不禁用：禁用会把焦点弄丢，Esc 就到不了 Modal。 -->
  <button
    type="button"
    class={compact ? "icon-btn sm tag-refresh-btn" : "icon-btn"}
    class:tag-remote-warn={Boolean(remoteError) && !remoteChecking}
    data-tag-remote-refresh
    aria-label="刷新远程状态"
    aria-busy={remoteChecking}
    title={remoteError && !remoteChecking ? `无法读取 ${remote} 上的标签：${remoteError}。点击重试` : `重新读取 ${remote} 上的标签`}
    onclick={() => { if (!remoteChecking) void loadRemoteTags(); }}
  >
    {#if remoteChecking}<span class="spinner"></span>{:else if remoteError}<Icon name="alert" size={14} />{:else}<Icon name="refresh" size={14} />{/if}
  </button>
{/snippet}

{#snippet filterBar()}
  <div class="tag-filter-tabs" class:large-count={tags.length >= 100 || remoteOnly.length >= 100} role="group" aria-label="按远程状态筛选">
    {#each FILTERS as item (item.id)}
      {@const count = counts[item.id as keyof typeof counts]}
      {@const off = item.id !== "all" && filterDisabledReason !== undefined}
      {@const hasAlert = item.id !== "all" && item.id !== "remoteOnly" && count !== null && count > 0}
      <button
        type="button"
        class="tag-filter-pill"
        class:has-alert={hasAlert}
        data-tag-filter={item.id}
        aria-pressed={activeFilter === item.id}
        disabled={off}
        title={off ? filterDisabledReason : item.title}
        onclick={() => (filter = item.id)}
      >{item.label}{#if count}<span class="tfp-num">{count}</span>{/if}</button>
    {/each}
  </div>
{/snippet}

{#snippet batchArea()}
  {#if batch}
    <div class="tag-batch" data-tag-batch-progress role="status">
      <span class="spinner"></span>
      <span class="tag-batch-text">
        {batch.paused ? "等待登录：" : batch.cancelling ? "正在停止：" : ""}正在{TAG_BATCH_LABELS[batch.action].verb === "推送" ? "推送标签" : TAG_BATCH_LABELS[batch.action].verb} {batch.done} / {batch.total}
      </span>
      <progress class="tag-batch-meter" max={batch.total} value={batch.done} aria-label="批量进度"></progress>
      <button type="button" class="btn btn-ghost btn-sm" data-tag-batch-cancel disabled={batch.cancelling || batch.paused} title={batch.paused ? "在登录框中取消即可停止" : batch.cancelling ? "当前这一项完成后停止" : "停止后续标签，已完成的保留"} onclick={cancelBatch}>取消</button>
    </div>
  {:else if multi}
    <div class="tag-batch tag-multi-bar" role="toolbar" aria-label="已选标签的批量操作" data-tag-multi-bar>
      <span class="tag-multi-count" data-tag-selected-count>已选 {selectedNames.length} 个</span>
      {#each BATCH_BUTTONS as item (item.action)}
        {@const reason = batchUnavailable(item.action, selectedNames)}
        {@const count = batchTargets(item.action, selectedNames).length}
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-tag-batch={item.action}
          aria-disabled={reason ? "true" : undefined}
          use:tooltip={reason ?? `${TAG_BATCH_LABELS[item.action].verb}所选的 ${count} 个标签`}
          onclick={() => { if (!reason) askBatch(item.action); }}
        ><Icon name={item.icon} size={12} />{item.label}{#if count}<span class="tfp-num">{count}</span>{/if}</button>
      {/each}
      <button type="button" class="icon-btn sm" aria-label="清除选择" title="清除选择（Esc）" onclick={() => (selection = EMPTY_SELECTION)}><Icon name="x" size={12} /></button>
    </div>
  {:else if layout === "pane" && (words.length || activeSeries !== null)}
    <div class="tag-result-count" role="status">
      <span>匹配 {visible.length} 个</span>
      {#if visible.length}
        <button class="link-btn" type="button" onclick={clearFilters}>清除筛选</button>
      {/if}
    </div>
  {:else if activeFilter === "remoteOnly" && remoteOnly.length > 0}
    <div class="tag-batch">
      <button type="button" class="tag-batch-btn" data-tag-fetch-all title={blocked ? BUSY_REASON : `从 ${remote} 拉取这些标签，不覆盖本地同名标签`} disabled={blocked} onclick={fetchAllRemoteOnly}>
        <Icon name="download" size={13} />
        <span>拉取全部 {remoteOnly.length} 个仅远程标签</span>
      </button>
    </div>
  {:else if activeFilter !== "diverged" && (unpushedTags.length > 0 || extraLocalTags.length > 0)}
    <div class="tag-batch">
      {#if unpushedTags.length > 0}
        <button type="button" class="tag-batch-btn" data-tag-push-all title={blocked ? BUSY_REASON : `逐个推送到 ${remote}，不强制覆盖`} disabled={blocked} onclick={askPushAll}>
          <Icon name="arrow-up" size={13} />
          <span>推送全部 {unpushedTags.length} 个未推送标签</span>
        </button>
      {/if}
      {#if activeFilter === "unpushed" && extraLocalTags.length > 0}
        <button type="button" class="btn btn-ghost btn-sm" data-tag-cleanup title={blocked ? BUSY_REASON : `预览 ${remote} 上没有的本地标签，勾选后删除本地`} disabled={blocked} onclick={askCleanup}>
          <Icon name="trash" size={12} />清理本地多余…
        </button>
      {/if}
    </div>
  {/if}
  {#if batchReport && !batch}
    <TagBatchResults
      action={batchReport.action}
      results={batchReport.results}
      remote={batchReport.remote}
      retrying={retryingName}
      retryBlocked={blocked && !retryingName ? BUSY_REASON : null}
      onRetry={(tagName) => void retryBatchItem(tagName)}
      onClose={() => (batchReport = null)}
    />
  {/if}
{/snippet}

{#snippet listStates()}
  {#if !loaded?.ok}
    <div class="empty compact" data-tag-loading>
      {#if loaded}
        <span class="empty-icon"><Icon name="alert-circle" size={20} /></span>
        <strong>没有读到标签</strong>
        {#if loadFailure}<p data-tag-load-failure>{loadFailure}</p>{/if}
        <button type="button" class="btn btn-secondary btn-sm" title={readBlocked ? BUSY_REASON : undefined} disabled={readBlocked} onclick={retryLoad}>重试</button>
      {:else}
        <span class="empty-icon"><span class="spinner"></span></span>
        <strong>正在读取标签</strong>
      {/if}
    </div>
  {:else if activeFilter === "remoteOnly"}
    <div class="empty compact" data-tag-remote-only-empty>
      <span class="empty-icon"><Icon name="cloud" size={20} /></span>
      <strong>{remoteOnly.length === 0 ? `${remote} 上没有本地缺少的标签` : "没有匹配的标签"}</strong>
      <button type="button" class="btn btn-secondary btn-sm" onclick={clearFilters}>清除搜索 / 筛选</button>
    </div>
  {:else if tags.length === 0}
    <div class="empty compact" data-tag-empty>
      <span class="empty-icon"><Icon name="tag" size={20} /></span>
      <strong>还没有标签</strong>
      <p>{layout === "pane" ? "点右上角“+”或按 N 创建第一个版本标记。" : "点“新建标签”创建第一个版本标记。"}</p>
    </div>
  {:else}
    <div class="empty compact" data-tag-no-match>
      <span class="empty-icon"><Icon name="search" size={20} /></span>
      <strong>没有匹配的标签</strong>
      {#if layout !== "pane"}<p>试试标签名、目标哈希或附注内容。</p>{/if}
      <button type="button" class="btn btn-secondary btn-sm" onclick={clearFilters}>清除搜索 / 筛选</button>
    </div>
  {/if}
{/snippet}

{#snippet signChip(tag: TagRecord)}
  {@const view = verificationOf(tag)}
  <!-- 正常的签名结果只在详情里写，行上只标需要留意的。 -->
  {#if view?.verified && view.tone !== "ok"}
    <span class={`chip ${view.tone === "neutral" ? "" : view.tone}`} data-tag-sign-chip={view.tone} title={view.title}>{view.label}{#if view.title !== view.label}<span class="sr-only">：{view.title}</span>{/if}</span>
  {/if}
{/snippet}

{#snippet paneRow(tag: TagRecord)}
  {@const remoteOnlyRow = isRemoteOnly(tag)}
  {@const status = remoteStatus(tag)}
  {@const remoteState = remoteOnlyRow ? "remote" : tagRemoteState(tag, remoteTags)}
  {@const kind = tagKind(tag)}
  {@const identity = parseTagIdentity(tag.name)}
  {@const isHead = Boolean(headOid && tag.targetOid === headOid)}
  {@const time = tagTimestamp(tag)}
  {@const summary = tagRowSummary(tag)}
  <button
    type="button"
    role="option"
    class="tag-pane-row"
    class:remote-only={remoteOnlyRow}
    data-tag-row={tag.name}
    data-tag-kind={remoteOnlyRow ? "remote" : kind}
    data-tag-series-value={identity.series}
    aria-selected={rowSelected(tag)}
    tabindex={currentName === tag.name ? 0 : -1}
    title={summary.text ? `${tag.name}\n${summary.text}` : tag.name}
    onclick={(event) => clickRow(event, tag)}
    oncontextmenu={(event) => {
      event.preventDefault();
      if (!selection.selected.has(tag.name)) {
        selection = pickTag(EMPTY_SELECTION, visibleNames, tag.name);
        showTag(tag);
      }
      openMenuFor(tag, { x: event.clientX, y: event.clientY }, event.currentTarget);
    }}
  >
    <span class="tag-row-icon" class:pushed={remoteState === "pushed"} title={remoteState === "pushed" ? status.title : undefined}><Icon name={remoteOnlyRow ? "cloud" : "tag"} size={13} /></span>
    <span class="tpr-main">
      <span class="tpr-line">
        <span class="tpr-name">
          {#if identity.series && activeSeries === null && identity.seriesPosition === "prefix"}<span class="tpr-series">{identity.series}{identity.separator}</span>{identity.shortName}{:else if identity.series && activeSeries === null && identity.seriesPosition === "suffix" && identity.prerelease === null}{identity.shortName}<span class="tpr-series">{identity.separator}{identity.series}</span>{:else}{tag.name}{/if}
        </span>
        {#if isHead}<span class="tag-head-badge" data-tag-head title="当前工作区 HEAD 指向此标签">HEAD</span>{/if}
        {#if identity.prerelease}<span class="tag-pre-badge" data-tag-prerelease title={`预发布：${identity.prerelease}`}>预发布</span>{/if}
        {#if !remoteOnlyRow}{@render signChip(tag)}{/if}
        {#if remoteState !== "pushed" && !(remoteState === "unknown" && remoteChecking)}
          <span class={`chip ${status.tone}`} data-remote-status title={status.title}>{status.label}</span>
        {/if}
      </span>
      <span class="tpr-sub">
        <code>{shortOid(tag.targetOid)}</code>
        {#if summary.text}<span class="tpr-subject" class:commit={summary.isCommit}>{#if kind === "lightweight"}<span class="tpr-prefix">提交：</span>{/if}{summary.text}</span>{/if}
        {#if !remoteOnlyRow}<span class="tpr-time" title={formatAuthoredAt(time)}>{relativeTime(time, now)}</span>{/if}
      </span>
    </span>
  </button>
{/snippet}

{#snippet dialogRow(tag: TagRecord)}
  {@const remoteOnlyRow = isRemoteOnly(tag)}
  {@const status = remoteStatus(tag)}
  {@const time = tagTimestamp(tag)}
  <!-- 行上的键盘（方向键、Space、Enter、菜单键）由列表 onListKeydown 统一处理。 -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="list-row tag-row"
    class:remote-only={remoteOnlyRow}
    role="option"
    data-tag-row={tag.name}
    aria-selected={rowSelected(tag)}
    tabindex={currentName === tag.name ? 0 : -1}
    onclick={(event) => {
      if (event.target instanceof HTMLElement && event.target.closest("button")) return;
      clickRow(event, tag);
    }}
    oncontextmenu={(event) => {
      event.preventDefault();
      const moreBtn = event.currentTarget.querySelector<HTMLElement>("[data-tag-more]");
      openMenuFor(tag, { x: event.clientX, y: event.clientY }, moreBtn);
    }}
  >
    <span class="tag-row-icon"><Icon name={remoteOnlyRow ? "cloud" : "tag"} size={15} /></span>
    <div class="lr-main">
      <span class="lr-title"><span title={tag.name}>{tag.name}</span>{#if !remoteOnlyRow}{@render signChip(tag)}{/if}{#if status.tone !== "ok"}<span class={`chip ${status.tone}`} data-remote-status title={status.title}>{status.label}</span>{/if}</span>
      <span class="lr-sub tag-target">
        <code>{shortOid(tag.targetOid)}</code>
        <button type="button" tabindex={-1} aria-label={`复制标签 ${tag.name} 的目标哈希`} title="复制完整目标哈希" onclick={() => copyOid(tag.targetOid)}><Icon name={copied === tag.targetOid ? "check" : "copy"} size={11} class={copied === tag.targetOid ? "tag-copied" : ""} /></button>
        {#if !remoteOnlyRow}<span>·</span><span title={formatAuthoredAt(time)}>{formatAuthoredAt(time)}</span>{/if}
      </span>
      {#if tag.message}<span class="lr-desc">{tag.message}</span>{/if}
    </div>
    <span class="lr-actions">
      {#if remoteOnlyRow}
        <button type="button" class="btn btn-secondary btn-sm" tabindex={-1} title={blocked ? BUSY_REASON : `从 ${remote} 拉取到本地`} disabled={blocked} onclick={() => void startBatch("fetch", [tag.name], false)}><Icon name="download" size={12} />拉取</button>
      {:else if status.canPush}
        <button type="button" class="btn btn-secondary btn-sm" tabindex={-1} title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => push(tag)}><Icon name="arrow-up" size={12} />推送</button>
      {:else}
        <button type="button" class="btn btn-ghost btn-sm" tabindex={-1} title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => onOpenHistory(tag.targetOid)}><Icon name="history" size={12} />查看提交</button>
      {/if}
      <button
        type="button"
        class="icon-btn sm"
        tabindex={-1}
        data-tag-more={tag.name}
        aria-label={`标签 ${tag.name} 的更多操作`}
        aria-haspopup="menu"
        title="更多操作：检出、新建分支、移动、对比、复制、删除"
        onclick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          openMenuFor(tag, { x: rect.right - 220, y: rect.bottom + 4 }, event.currentTarget);
        }}
      ><Icon name="more" size={14} /></button>
    </span>
  </div>
{/snippet}

{#snippet tagList(className: string)}
  <VirtualList
    id={listId}
    items={loaded?.ok ? visible : []}
    key={(tag) => tag.name}
    estimateHeight={layout === "pane" ? PANE_ROW_ESTIMATE : DIALOG_ROW_ESTIMATE}
    activeIndex={currentIndex !== null && currentIndex >= 0 ? currentIndex : null}
    class={className}
    role="listbox"
    aria-label="标签"
    aria-multiselectable="true"
    tabindex={-1}
    onkeydown={onListKeydown}
    onscroll={(event) => {
      const host = event.currentTarget;
      if (active && host.clientHeight && !restoreScroll) scrollTop = host.scrollTop;
    }}
  >
    {#snippet row(tag)}
      {#if layout === "pane"}{@render paneRow(tag)}{:else}{@render dialogRow(tag)}{/if}
    {/snippet}
    {#snippet empty()}
      {@render listStates()}
    {/snippet}
  </VirtualList>
{/snippet}

{#snippet remoteOnlyDetail(tag: TagRecord)}
  <div class="tag-detail-body" data-tag-remote-only-detail>
    <header class="tag-detail-head">
      <h2 class="tag-detail-title">
        <span class="tag-detail-name" title={tag.name}>{tag.name}</span>
      </h2>
      <div class="tag-detail-actions" role="toolbar" aria-label={`标签 ${tag.name} 的主要操作`}>
        <button type="button" class="btn btn-primary btn-sm" title={blocked ? BUSY_REASON : `从 ${remote} 拉取到本地，不覆盖本地同名标签`} disabled={blocked} onclick={() => void startBatch("fetch", [tag.name], false)}><Icon name="download" size={13} />拉取到本地</button>
        <button type="button" class="icon-btn sm" aria-label="复制标签名" title="复制标签名" onclick={() => void copyTagName(tag.name)}><Icon name="copy" size={14} /></button>
        <button
          type="button"
          class="icon-btn sm"
          aria-label={`标签 ${tag.name} 的更多操作`}
          aria-haspopup="menu"
          title="更多操作：复制、删除远程标签"
          onclick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            openRemoteOnlyMenu(tag, { x: rect.right - 220, y: rect.bottom + 4 }, event.currentTarget);
          }}
        ><Icon name="more" size={15} /></button>
      </div>
    </header>
    <section class="tag-spotlight" aria-label="远程标签信息">
      <div class="tag-spotlight-main">
        <div class="tag-spotlight-commit">
          <div class="tag-spotlight-copy"><span class="tag-commit-subject">只在 {remote} 上有这个标签，拉取后才能查看提交与变更。</span></div>
        </div>
        <div class="tag-target tag-oid-pill" title={`目标提交完整哈希：${tag.targetOid}`}><code>{shortOid(tag.targetOid)}</code><span class="sr-only">{tag.targetOid}</span></div>
      </div>
    </section>
  </div>
{/snippet}

<div class="tag-manager" data-layout={layout}>
  {#if layout === "pane"}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <section class="tags-view" aria-label="标签" onkeydown={onPaneKeydown}>
      <div class="tags-layout">
        <aside class="pane tags-pane" aria-label="标签列表">
          {@render paneHead?.()}
          <div class="tag-pane-tools">
            {@render searchField(false)}
            {@render remoteRefresh(true)}
            <button
              type="button"
              class="tag-new-btn"
              class:active={creating}
              class:has-draft={!creating && hasDraft()}
              data-tag-new
              aria-label="新建标签"
              aria-expanded={creating}
              aria-controls="tag-create-form"
              title={hasDraft() && !creating ? "继续新建标签草稿（N）" : "新建标签（N）"}
              bind:this={createToggle}
              onclick={openCreate}
            ><Icon name="plus" size={14} /></button>
          </div>
          <div class="tag-pane-bar">
            {@render filterBar()}
            {@render sortToggle(true)}
          </div>
          {#if hasMultiSeries && seriesList.length > 4}
            <div class="tag-series-bar" data-tag-series-bar>
              <SelectMenu
                label="按系列筛选"
                options={[{ value: "", label: `全部系列 · ${seriesList.length}` }, ...seriesList.map((item) => ({
                  value: `series:${item.id}`, label: item.label, tag: String(item.count),
                }))]}
                value={activeSeries === null ? "" : `series:${activeSeries}`}
                searchPlaceholder="搜索标签系列"
                onChange={(value) => (selectedSeries = value ? value.slice("series:".length) : null)}
              />
            </div>
          {:else if hasMultiSeries}
            <div class="tag-series-bar" role="group" aria-label="按系列筛选" data-tag-series-bar>
              <button
                type="button"
                class="tag-series-chip"
                data-tag-series="all"
                aria-pressed={activeSeries === null}
                title="按标签命名自动分组：支持前缀（如 pkg/v1.0.0、pkg@1.0.0、pkg-1.0.0）与后缀变体（如 1.0.0-his）"
                onclick={() => (selectedSeries = null)}
              >全部系列</button>
              {#each seriesList as seriesItem (seriesItem.id)}
                <button
                  type="button"
                  class="tag-series-chip"
                  data-tag-series={seriesItem.id || "__root__"}
                  aria-pressed={activeSeries === seriesItem.id}
                  title={seriesItem.id ? `仅看 ${seriesItem.id} 系列标签（自动识别前缀或后缀系列）` : "仅看无系列前缀/后缀的主版本标签"}
                  onclick={() => (selectedSeries = seriesItem.id)}
                >
                  <span class="tsc-name">{seriesItem.label}</span>
                  <span class="tsc-num">{seriesItem.count}</span>
                </button>
              {/each}
            </div>
          {/if}
          {@render batchArea()}
          {@render tagList("tag-pane-list")}
        </aside>
        {@render paneResizer?.()}
        <div class="tag-detail" data-tag-detail bind:this={detailPane}>
          {#if creating}
            <div class="tag-detail-body tag-detail-create">
              <h2 class="tag-detail-title">
                <span>新建标签</span>
                <span class="tag-create-hint">按 Esc 收起，保留草稿</span>
              </h2>
              {@render createForm()}
            </div>
          {:else if selectedTag && isRemoteOnly(selectedTag)}
            {@render remoteOnlyDetail(selectedTag)}
          {:else if selectedTag}
            {@const tag = selectedTag}
            {@const verifyKey = tagVerifyKey(tag)}
            <TagDetail
              {opened}
              {tag}
              previous={selectedPrevious}
              allTags={tags}
              sortOrder={activeSortOrder}
              {remote}
              status={remoteStatus(tag)}
              {blocked}
              {writing}
              readBlocked={readBlocked || !active}
              {copied}
              {nextId}
              remoteSelect={remoteNames.length > 1 ? remoteSelect : undefined}
              {onOpenHistory}
              {onCompare}
              {onNotice}
              {autolinkRules}
              verification={verificationOf(tag)}
              verifying={verifying.has(verifyKey)}
              onPush={() => void push(tag)}
              onCopyName={() => copyTagName(tag.name)}
              onCopyOid={() => void copyOid(tag.targetOid)}
              onCopyChangelog={copyChangelog}
              onMore={(anchor) => {
                const rect = anchor.getBoundingClientRect();
                openTagMenu(tag, { x: rect.right - 220, y: rect.bottom + 4 }, anchor);
              }}
            />
          {:else}
            <div class="empty">
              <span class="empty-icon"><Icon name="tag" size={22} /></span>
              <strong>{loaded?.ok ? (tags.length === 0 ? "还没有标签" : "没有匹配的标签") : loaded ? "没有读到标签" : "正在读取标签"}</strong>
              {#if loaded?.ok && tags.length === 0}
                <button type="button" class="btn btn-secondary btn-sm" onclick={openCreate}><Icon name="plus" size={13} />新建标签</button>
              {:else if loaded?.ok}
                <button type="button" class="btn btn-secondary btn-sm" onclick={clearFilters}>清除搜索 / 筛选</button>
              {/if}
            </div>
          {/if}
          {#if errorText}<div class="callout error tag-detail-error" role="alert"><Icon name="alert-circle" size={15} /><span>{errorText}</span></div>{/if}
          <!-- R6 后台变更日志导出：导出对话框关掉后进度与取消留在这里，不随切换标签或新建表单消失。 -->
          <ChangelogJobsStrip path={opened.summary.path} />
        </div>
      </div>
    </section>
  {:else if creating}
    {@render createForm()}
  {:else}
    <div class="tag-list-tools">
      {@render searchField()}
      {@render sortToggle()}
      {@render remoteSelect()}
      {@render remoteRefresh()}
      <button type="button" class="btn btn-secondary" aria-expanded="false" aria-controls="tag-create-form" bind:this={createToggle} onclick={openCreate}><Icon name="plus" size={14} />新建标签</button>
    </div>
    <div class="tag-dialog-bar">{@render filterBar()}</div>
    {@render batchArea()}
    {@render tagList("list-box tag-list")}
  {/if}

  {#if confirmTag}
    <ConfirmDialog
      title="删除本地标签"
      titleId="tag-delete-title"
      message={`删除本地标签 ${confirmTag.name}？`}
      targets={[{ icon: "tag", name: confirmTag.name, detail: `指向 ${shortOid(confirmTag.targetOid)}${confirmTag.message ? ` · ${confirmTag.message}` : ""}` }]}
      targetsLabel="要删除的标签"
      notes={[
        { tone: "ok", text: "目标提交不会删除，之后可以重新打同名标签。" },
        { tone: "info", text: "远程上的同名标签不会删除。" },
      ]}
      confirmLabel="删除标签"
      confirmIcon="trash"
      busy={writing}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void remove()}
      onCancel={() => {
        if (!writing) void closeConfirm();
      }}
    />
  {/if}
  {#if confirmRemoteDelete}
    {@const pending = confirmRemoteDelete}
    <ConfirmDialog
      title={alsoDeleteLocalTag ? "删除本地和远程标签" : "删除远程标签"}
      titleId="tag-delete-remote-title"
      message={alsoDeleteLocalTag
        ? `从本地和远程 ${pending.remoteName} 删除标签 ${pending.tag.name}？`
        : `从远程 ${pending.remoteName} 删除标签 ${pending.tag.name}？`}
      targets={[
        {
          icon: "cloud",
          name: `${pending.remoteName} / ${pending.tag.name}`,
          detail: `目标提交 ${shortOid(pending.remoteOid)}${pending.tag.message ? ` · ${pending.tag.message}` : ""}`,
        },
      ]}
      targetsLabel="要删除的远程标签"
      notes={[
        { tone: "warn", text: `将从远程 ${pending.remoteName} 移除标签 ${pending.tag.name}，其他协作者也将不再看到该远程标签。` },
        { tone: "info", text: !pending.localExists ? "本地没有同名标签。" : alsoDeleteLocalTag ? "已勾选同时删除本地同名标签。" : "默认仅删除远程标签，保留本地同名标签。" },
      ]}
      confirmLabel={alsoDeleteLocalTag ? "删除本地和远程标签" : "删除远程标签"}
      confirmIcon="trash"
      busy={writing}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void removeRemote()}
      onCancel={() => {
        if (!writing) void closeRemoteConfirm();
      }}
    >
      {#if pending.localExists}
        <label class="confirm-option">
          <input type="checkbox" class="checkbox" data-delete-remote-tag-local bind:checked={alsoDeleteLocalTag} title={writing ? BUSY_REASON : "勾选后同时删除本地同名标签"} disabled={writing} />
          <span>同时删除本地同名标签 <code>{pending.tag.name}</code><small>不勾选时本地标签不受影响</small></span>
        </label>
      {/if}
    </ConfirmDialog>
  {/if}
  {#if confirmBatch}
    {@const pendingBatch = confirmBatch}
    <ConfirmDialog
      title="推送未推送的标签"
      titleId="tag-push-all-title"
      icon="arrow-up"
      tone="default"
      message={`把 ${pendingBatch.length} 个未推送的标签逐个推送到 ${remote}？`}
      targets={pendingBatch.map((item) => ({ icon: "tag" as const, name: item.name, detail: `指向 ${shortOid(item.targetOid)}${item.message ? ` · ${item.message}` : ""}` }))}
      targetsLabel="要推送的标签"
      notes={[
        { tone: "ok", text: "不强制覆盖；远程不同的标签不在其中。" },
        { tone: "info", text: "逐个执行，可随时取消；结束后逐条列出结果，失败的可单独重试。" },
      ]}
      confirmLabel={`推送 ${pendingBatch.length} 个标签`}
      confirmIcon="arrow-up"
      busy={writing}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void pushAll()}
      onCancel={() => {
        if (!writing) void closeBatchConfirm();
      }}
    />
  {/if}
  {#if batchPrompt}
    {@const pendingAction = batchPrompt}
    {@const verb = TAG_BATCH_LABELS[pendingAction.action].verb}
    <ConfirmDialog
      title={`批量${verb}`}
      titleId="tag-batch-title"
      icon={pendingAction.action === "push" ? "arrow-up" : pendingAction.action === "deleteRemote" ? "cloud" : "trash"}
      tone={pendingAction.action === "push" ? "default" : "danger"}
      message={pendingAction.action === "push"
        ? `把 ${pendingAction.names.length} 个标签逐个推送到 ${remote}？`
        : pendingAction.action === "deleteRemote"
          ? `从远程 ${remote} 删除 ${pendingAction.names.length} 个标签？`
          : `删除 ${pendingAction.names.length} 个本地标签？`}
      targets={pendingAction.names.map((tagName) => ({ icon: pendingAction.action === "deleteRemote" ? ("cloud" as const) : ("tag" as const), name: pendingAction.action === "deleteRemote" ? `${remote} / ${tagName}` : tagName }))}
      targetsLabel="要处理的标签"
      notes={pendingAction.action === "push"
        ? [{ tone: "ok", text: "不强制覆盖；逐个执行，可随时取消。" }]
        : pendingAction.action === "deleteRemote"
          ? [
              { tone: "warn", text: `这些标签会从 ${remote} 移除，其他协作者也将看不到。` },
              { tone: "info", text: pendingAction.deleteLocal ? "已勾选同时删除本地同名标签。" : "默认保留本地同名标签。" },
            ]
          : [
              { tone: "ok", text: "目标提交不会删除；远程上的同名标签不受影响。" },
              { tone: "info", text: "逐个执行，可随时取消；结束后逐条列出结果。" },
            ]}
      confirmLabel={`${verb}（${pendingAction.names.length} 个）`}
      confirmIcon={pendingAction.action === "push" ? "arrow-up" : "trash"}
      busy={writing}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void confirmBatchPrompt()}
      onCancel={() => {
        if (!writing) void closeBatchPrompt();
      }}
    >
      {#if pendingAction.action === "deleteRemote"}
        <label class="confirm-option">
          <input type="checkbox" class="checkbox" data-batch-delete-local bind:checked={batchPrompt.deleteLocal} title="勾选后同时删除本地同名标签" />
          <span>同时删除本地同名标签<small>不勾选时本地标签不受影响</small></span>
        </label>
      {/if}
    </ConfirmDialog>
  {/if}
  {#if cleanupPrompt}
    {@const cleanup = cleanupPrompt}
    <ConfirmDialog
      title="清理本地多余标签"
      titleId="tag-cleanup-title"
      icon="trash"
      tone="danger"
      size="md"
      message={`${remote} 上没有以下 ${cleanup.candidates.length} 个本地标签。勾选要删除的本地标签：`}
      notes={[
        { tone: "info", text: "只删除勾选的本地标签，不碰远程，也不使用 --prune-tags。" },
        { tone: "ok", text: "目标提交不会删除，之后可以重新打同名标签。" },
      ]}
      confirmLabel={`删除 ${cleanup.checked.length} 个本地标签`}
      confirmIcon="trash"
      busy={writing}
      confirmBlocked={cleanup.checked.length === 0 ? "先勾选要删除的标签" : blocked && !writing ? BUSY_REASON : null}
      focus="body"
      onConfirm={() => void confirmCleanup()}
      onCancel={() => {
        if (!writing) void closeCleanup();
      }}
    >
      <div class="tag-cleanup" data-tag-cleanup-list>
        <label class="confirm-option tag-cleanup-all">
          <input
            type="checkbox"
            class="checkbox"
            data-autofocus
            data-tag-cleanup-all
            checked={cleanup.checked.length === cleanup.candidates.length}
            onchange={(event) => {
              const all = (event.currentTarget as HTMLInputElement).checked;
              cleanupPrompt = { ...cleanup, checked: all ? cleanup.candidates.map((tag) => tag.name) : [] };
            }}
          />
          <span>全选（{cleanup.candidates.length}）</span>
        </label>
        <ul class="tag-cleanup-items" aria-label="本地多余的标签">
          {#each cleanup.candidates as candidate (candidate.name)}
            <li>
              <label class="confirm-option">
                <input
                  type="checkbox"
                  class="checkbox"
                  data-tag-cleanup-item={candidate.name}
                  checked={cleanup.checked.includes(candidate.name)}
                  onchange={(event) => {
                    const on = (event.currentTarget as HTMLInputElement).checked;
                    const checked = on ? [...cleanup.checked, candidate.name] : cleanup.checked.filter((item) => item !== candidate.name);
                    cleanupPrompt = { ...cleanup, checked };
                  }}
                />
                <span><code>{candidate.name}</code><small>{shortOid(candidate.targetOid)}{candidate.message ? ` · ${candidate.message}` : ""}</small></span>
              </label>
            </li>
          {/each}
        </ul>
      </div>
    </ConfirmDialog>
  {/if}
  {#if checkoutPrompt}
    {@const pendingCheckout = checkoutPrompt}
    <ConfirmDialog
      title="检出标签"
      titleId="tag-checkout-title"
      icon="commit"
      tone="default"
      message={`检出标签 ${pendingCheckout.tag.name} 指向的提交，进入游离 HEAD？`}
      targets={[{ icon: "tag", name: pendingCheckout.tag.name, detail: `${shortOid(pendingCheckout.tag.targetOid)}${pendingCheckout.tag.commitSubject ? ` · ${pendingCheckout.tag.commitSubject}` : ""}` }]}
      targetsLabel="要检出的标签"
      notes={[
        { tone: "info", text: "游离 HEAD：当前分支不会移动，之后的提交不属于任何分支，切走后需要记下哈希才能找回。" },
        { tone: "ok", text: "如果未提交的修改会被覆盖，则不会切换，仓库保持原样。" },
        { tone: "info", text: "想在这个版本上继续开发，改为新建分支更稳妥。" },
      ]}
      confirmLabel="检出"
      confirmIcon="commit"
      secondaryLabel="改为新建分支…"
      onSecondary={checkoutAsBranch}
      busy={writing}
      error={pendingCheckout.error}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void confirmCheckout()}
      onCancel={() => {
        if (!writing) void closeCheckout();
      }}
    />
  {/if}
  {#if branchPrompt}
    {@const pendingBranch = branchPrompt}
    <Modal
      title="基于标签新建分支"
      titleId="tag-branch-title"
      icon="branch"
      size="sm"
      description={`起点：标签 ${pendingBranch.tag.name}（${shortOid(pendingBranch.tag.targetOid)}）`}
      locked={writing}
      onClose={() => {
        if (!writing) void closeBranchPrompt();
      }}
    >
      <p class="hint" data-tag-branch-start><Icon name="tag" size={12} /> 起点：标签 <code>{pendingBranch.tag.name}</code></p>
      <label class="label" for="tag-branch-name">分支名称</label>
      <input
        id="tag-branch-name"
        class="input"
        data-autofocus
        placeholder="例如 hotfix/v1.2"
        autocomplete="off"
        spellcheck="false"
        bind:value={branchPrompt.name}
        readonly={writing}
        onkeydown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void confirmBranchPrompt();
          }
        }}
      />
      <label class="switch">
        <input type="checkbox" bind:checked={branchPrompt.checkout} title={writing ? BUSY_REASON : undefined} disabled={writing} />
        <span>创建后切换过去</span>
      </label>
      {#if pendingBranch.error}<div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{pendingBranch.error}</span></div>{/if}
      {#snippet footer()}
        <button type="button" class="btn btn-secondary" title={writing ? "写入完成后才能取消" : undefined} disabled={writing} onclick={() => void closeBranchPrompt()}>取消</button>
        <span class="spacer"></span>
        <button
          type="button"
          class="btn btn-primary"
          data-tag-branch-confirm
          title={writing ? BUSY_REASON : !pendingBranch.name.trim() ? "先填写分支名称" : undefined}
          disabled={writing || !pendingBranch.name.trim()}
          onclick={() => void confirmBranchPrompt()}
        >
          {#if writing}<span class="spinner"></span>{:else}<Icon name="plus" size={14} />{/if}
          {pendingBranch.checkout ? "创建并切换" : "创建分支"}
        </button>
      {/snippet}
    </Modal>
  {/if}
  {#if movePrompt}
    {@const pendingMove = movePrompt}
    <TagMoveDialog
      tag={pendingMove.tag}
      {remote}
      remoteOid={remoteTags ? (remoteTags.get(pendingMove.tag.name) ?? null) : undefined}
      remoteNote={remoteChecking ? `正在读取 ${remote} 上的标签` : remoteError ? `无法读取 ${remote} 上的标签：${remoteError}` : null}
      otherRemotes={moveRemotes}
      initialTarget={pendingMove.target}
      initialSummary={pendingMove.summary}
      busy={writing}
      blockedReason={blocked && !writing ? BUSY_REASON : null}
      error={pendingMove.error}
      resolve={typeof api.resolveRevision === "function"
        ? async (rev) => {
            const resolved = await api.resolveRevision(opened.summary.path, rev, opened.generation, nextId());
            return { oid: resolved.oid, summary: resolved.summary };
          }
        : undefined}
      onConfirm={(request) => void confirmMove(request)}
      onCancel={() => void closeMove()}
    />
  {/if}
  {#if forcePrompt}
    {@const pendingForce = forcePrompt}
    <ConfirmDialog
      title="强制推送标签"
      titleId="tag-force-title"
      icon="arrow-up"
      tone="danger"
      message={`用本地的 ${pendingForce.tag.name} 覆盖 ${remote} 上的同名标签？`}
      targets={[
        { icon: "tag", name: `本地 ${pendingForce.tag.name}`, detail: `指向 ${shortOid(pendingForce.tag.targetOid)}${pendingForce.tag.commitSubject ? ` · ${pendingForce.tag.commitSubject}` : ""}` },
        { icon: "cloud", name: `${remote} / ${pendingForce.tag.name}`, detail: `现指向 ${shortOid(pendingForce.remoteOid)}，将被覆盖` },
      ]}
      targetsLabel="本地与远程"
      notes={[
        { tone: "warn", text: "其他协作者已拉取的旧标签不会自动更新，可能造成版本混淆。" },
        { tone: "ok", text: "以 lease 保护：远程在此期间被别人改过时拒绝覆盖，什么也不会改。" },
      ]}
      confirmLabel="强制推送"
      confirmIcon="arrow-up"
      busy={writing}
      error={pendingForce.error}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void confirmForcePush()}
      onCancel={() => {
        if (!writing) void closeForcePrompt();
      }}
    />
  {/if}
  {#if menu}
    <ContextMenu
      request={menu}
      returnFocus={menuReturnFocus}
      onClose={() => {
        menu = null;
        menuReturnFocus = null;
      }}
    />
  {/if}
  {#if errorText && layout !== "pane"}<div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{errorText}</span></div>{/if}
</div>

<style>
  .tag-remote-select {
    width: auto;
    min-width: 96px;
    max-width: 160px;
    height: var(--control-height);
    font-size: var(--text-sm);
  }
  /* 虚拟列表：行绝对定位，行距放在行包装里。 */
  .tag-manager :global(.tag-pane-list .virtual-list-row) {
    padding-bottom: var(--space-2);
  }
  .tag-manager :global(.tag-list.virtual-list) {
    overflow: auto;
  }
  .tag-dialog-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
  }
  .tag-batch-text {
    flex: 1;
    min-width: 0;
    font-variant-numeric: tabular-nums;
  }
  .tag-batch-meter {
    width: 72px;
    flex: none;
  }
  .tag-multi-bar {
    flex-wrap: wrap;
  }
  .tag-multi-count {
    flex: 1;
    min-width: 0;
    font-weight: var(--weight-medium);
    color: var(--fg);
  }
  .tag-multi-bar [aria-disabled="true"] {
    cursor: not-allowed;
    opacity: var(--opacity-disabled);
  }
  .tag-manager :global(.tag-row[aria-selected="true"]) {
    background: var(--accent-soft);
  }
  .tag-manager :global(.tag-row:focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .tag-manager :global(.remote-only .tpr-name),
  .tag-manager :global(.tag-row.remote-only .lr-title) {
    color: var(--fg-muted);
  }
  .tag-cleanup {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }
  .tag-cleanup-items {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 240px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .tag-name-error {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-6);
  }
</style>
