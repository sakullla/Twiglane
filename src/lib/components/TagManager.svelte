<script lang="ts">
  import { BUSY_REASON, nextRelativeTimeChange, relativeTime } from "../ui";
  import { isImeComposing } from "../shortcut-bindings.svelte";
  import {
    filterCounts,
    matchesTagFilter,
    parseTagIdentity,
    previousTag,
    sortTags,
    suggestNextVersion,
    suggestNextVersions,
    tagKind,
    tagRemoteState,
    tagRowSummary,
    tagSeriesList,
    tagTimestamp,
    validateTagName,
    type TagFilter,
  } from "../tags";
  import { tick, untrack, type Snippet } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid } from "../history";
  import { nextIndex } from "../layout";
  import { joinMenuGroups } from "../menu-helpers";
  import type { AppFailure, CompareRef, HttpCredential, OpenedRepository, StatusSnapshot, TagRecord, TagSortOrder, TagState } from "../types";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import TagDetail from "./TagDetail.svelte";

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
    paneHead,
    paneResizer,
    onInitialTargetConsumed,
    active = true,
    sortOrder,
    onSortOrder,
  }: Props = $props();

  const SORT_OPTIONS: { id: TagSortOrder; label: string; shortLabel: string; title: string }[] = [
    { id: "time", label: "按时间", shortLabel: "时间", title: "按时间倒序排列（最新创建的标签在前）" },
    { id: "version", label: "按版本号", shortLabel: "版本", title: "按版本号倒序排列（高版本在前）" },
  ];

  /** 整体替换、从不就地修改：保留接口返回的原始顺序（Git --sort=-version:refname），展示顺序由 sortTags 派生。 */
  let rawTags = $state.raw<TagRecord[]>([]);
  let localSortOrder = $state<TagSortOrder>(untrack(() => sortOrder ?? "time"));
  $effect(() => {
    if (sortOrder !== undefined) localSortOrder = sortOrder;
  });
  let activeSortOrder = $derived<TagSortOrder>(onSortOrder ? (sortOrder ?? localSortOrder) : localSortOrder);
  let tags = $derived(sortTags(rawTags, activeSortOrder));
  /** 新建表单按需展开，展开时替换搜索和列表。 */
  let creating = $state(untrack(() => Boolean(initialTarget)));
  let nameInput = $state<HTMLInputElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let createToggle = $state<HTMLButtonElement | null>(null);
  let listBox = $state<HTMLDivElement | null>(null);
  /** 确认区打开前的焦点和列表滚动位置，收起时原样还回去。 */
  let promptOrigin: { focus: HTMLElement | null; scrollTop: number } | null = null;
  let query = $state("");
  let name = $state("");
  let target = $state(untrack(() => initialTarget || "HEAD"));
  let targetSummary = $state<string | null>(untrack(() => initialTargetSummary));
  let message = $state("");
  let signTag = $state(false);
  let localBusy = $state(false);
  let errorText = $state<string | null>(null);
  let confirmTag = $state.raw<TagRecord | null>(null);
  let confirmRemoteDelete = $state.raw<{ tag: TagRecord; remoteName: string; remoteOid: string } | null>(null);
  let alsoDeleteLocalTag = $state(false);
  let copied = $state<string | null>(null);
  let menu = $state<ContextMenuRequest | null>(null);
  let menuReturnFocus = $state<HTMLElement | null>(null);
  /** 标签读取的结果：只有真正读完才写入，写锁期间跳过的那次不算；失败不自动重读。 */
  let loaded = $state<{ key: string; ok: boolean } | null>(null);
  /** 多远程列表与用户手动选择的远程名称。 */
  let remoteNames = $state<string[]>([]);
  let selectedRemote = $state<string | null>(null);
  /** 远程上的标签（名称到解引用后的 oid）；null 表示还不知道或读不到。 */
  let remoteTags = $state.raw<Map<string, string> | null>(null);
  /** 已经开始读取远程标签的仓库与远程；隐藏期间换了仓库或远程，重新显示时再读。 */
  let remoteFor: string | null = null;
  let remoteChecking = $state(false);
  let remoteError = $state<string | null>(null);
  let remoteToken = 0;
  /** 同一仓库同时只有一个 ls-remote。前一次还在途时过一会儿再问，它最多跑 20 秒。 */
  const REMOTE_BUSY_RETRY_MS = 800;

  let blocked = $derived(disabled || localBusy);
  let readBlocked = $derived(localBusy || (disabled && !backgroundClone));
  let defaultRemote = $derived(opened.snapshot.branch.upstream?.split("/")[0] || remoteNames[0] || "origin");
  let remote = $derived(selectedRemote && remoteNames.includes(selectedRemote) ? selectedRemote : defaultRemote);
  let remoteKey = $derived(`${opened.summary.path}\u0000${remote}`);
  /** pane 布局左栏的状态筛选；远程状态未知时只能看全部。 */
  let filter = $state<TagFilter>("all");
  /** 多系列（命名空间）筛选；null 表示全部系列，仅在识别出 ≥2 个系列时在左栏展示。 */
  let selectedSeries = $state<string | null>(null);
  let seriesList = $derived(tagSeriesList(tags));
  let hasMultiSeries = $derived(layout === "pane" && seriesList.length > 1);
  let activeSeries = $derived<string | null>(
    hasMultiSeries && selectedSeries !== null && seriesList.some((item) => item.id === selectedSeries) ? selectedSeries : null,
  );
  let seriesScopedTags = $derived(
    activeSeries === null ? tags : tags.filter((tag) => parseTagIdentity(tag.name).series === activeSeries),
  );
  let counts = $derived(filterCounts(seriesScopedTags, remoteTags));
  let activeFilter = $derived<TagFilter>(layout === "pane" && counts.unpushed !== null ? filter : "all");
  let filterDisabledReason = $derived(
    counts.unpushed !== null ? undefined : remoteChecking ? `正在读取 ${remote} 上的标签，读完后才能按远程状态筛选` : `远程状态未知，无法按远程状态筛选：${remoteError ?? `无法确认 ${remote} 上的标签`}`,
  );
  /** 搜索用的小写字段：只在标签列表变化时算一次，输入搜索词时不再逐条转小写。 */
  let searchIndex = $derived(
    tags.map((tag) => ({
      oid: tag.targetOid.toLowerCase(),
      text: `${tag.name}\u0000${tag.message}\u0000${tag.commitSubject ?? ""}`.toLowerCase(),
    })),
  );
  let needle = $derived(query.trim().toLowerCase());
  let visible = $derived.by(() => {
    if (!needle && activeFilter === "all" && activeSeries === null) return tags;
    const index = searchIndex;
    return tags.filter((tag, position) => {
      if (activeSeries !== null && parseTagIdentity(tag.name).series !== activeSeries) return false;
      if (!matchesTagFilter(tag, activeFilter, remoteTags)) return false;
      if (!needle) return true;
      const entry = index[position];
      return entry.oid.startsWith(needle) || entry.text.includes(needle);
    });
  });
  let headOid = $derived(opened.snapshot.branch.headOid ?? null);
  /** 名称到列表位置：选中项、上一个标签与重名校验都按名查，不再每次线性扫描。 */
  let tagPositions = $derived(new Map(tags.map((tag, position) => [tag.name, position])));
  let unpushedTags = $derived(remoteTags ? tags.filter((tag) => tagRemoteState(tag, remoteTags) === "unpushed") : []);
  /** 读取标签失败的原因，显示在左栏。 */
  let loadFailure = $state<string | null>(null);
  /** 批量推送：确认框、进度与结束汇报。 */
  let confirmBatch = $state.raw<TagRecord[] | null>(null);
  let batchProgress = $state<{ done: number; total: number } | null>(null);
  /** skipped：因用户取消登录而没有处理的标签。 */
  let batchReport = $state<{ ok: number; failed: { name: string; reason: string }[]; skipped: string[] } | null>(null);
  /** 相对时间的参考时刻：按最近一次文字变化定时刷新。 */
  let now = $state(Date.now());
  let nameTouched = false;
  let targetPreview = $state<{ tone: "loading" | "ok" | "error"; text: string; title?: string } | null>(null);
  let nameError = $derived(
    layout === "pane" && name !== "" ? validateTagName(name, tagPositions.has(name) ? [name] : []) : null,
  );
  let headMissing = $derived(
    layout === "pane" && target.trim().toUpperCase() === "HEAD" && (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid),
  );
  let createDisabledReason = $derived(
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
    if (initialTarget) {
      creating = true;
      target = initialTarget;
      targetSummary = initialTargetSummary;
      void tick().then(() => nameInput?.focus());
      untrack(() => onInitialTargetConsumed?.());
    }
  });

  /** pane 布局：右侧详情跟随的标签名；不存在（被删、换仓库）时回落到列表第一项。 */
  let selectedName = $state<string | null>(null);
  let selectedTag = $derived.by(() => {
    const position = selectedName === null ? undefined : tagPositions.get(selectedName);
    return (position === undefined ? null : tags[position]) ?? visible[0] ?? null;
  });
  let selectedPrevious = $derived.by(() => (selectedTag ? previousTag(tags, selectedTag.name) : null));
  let createSeries = $derived<string | null>(
    activeSeries !== null ? activeSeries : hasMultiSeries && selectedTag ? parseTagIdentity(selectedTag.name).series : null,
  );
  let versionSuggestions = $derived(suggestNextVersions(rawTags, { series: createSeries }));

  function setSortOrder(next: TagSortOrder) {
    if (next === activeSortOrder) return;
    // 切换排序时保持当前正在查看的可见标签选中，避免重排后突然跳到新的首项。
    if (layout === "pane" && selectedName === null && selectedTag && visible.some((item) => item.name === selectedTag.name)) {
      selectedName = selectedTag.name;
    }
    if (onSortOrder) {
      if (sortOrder === undefined) localSortOrder = next;
      onSortOrder(next);
    } else {
      localSortOrder = next;
    }
  }

  // 排序切换后若当前已选标签仍在可见列表内，滚动使其保持可见位置。
  let lastSortOrder = untrack(() => activeSortOrder);
  $effect(() => {
    const currentOrder = activeSortOrder;
    if (currentOrder === lastSortOrder) return;
    lastSortOrder = currentOrder;
    if (layout !== "pane" || !active) return;
    const keepName = untrack(() => selectedTag?.name ?? null);
    if (!keepName) return;
    void tick().then(() => {
      const row = Array.from(listBox?.querySelectorAll<HTMLElement>("[data-tag-row]") ?? []).find(
        (el) => el.dataset.tagRow === keepName,
      );
      row?.scrollIntoView?.({ block: "nearest" });
    });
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
    if (layout !== "pane" || !creating || !loaded?.ok) return;
    void rawTags;
    untrack(() => prefillName());
  });

  function prefillName() {
    if (layout !== "pane" || nameTouched || name !== "") return;
    const suggestion = versionSuggestions[0]?.version ?? suggestNextVersion(rawTags);
    if (!suggestion) return;
    name = suggestion;
    void tick().then(() => {
      if (document.activeElement === nameInput && name === suggestion) nameInput?.select();
    });
  }

  // 新建表单的目标摘要：HEAD 立即解析，其它输入防抖 300ms 后用 resolveRevision 显示提交标题。
  $effect(() => {
    if (layout !== "pane" || !creating) {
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

  function selectTag(tag: TagRecord) {
    selectedName = tag.name;
    if (creating && !writing) void closeCreate(false);
  }

  /** 左栏标签列表的方向键：只移动选中并把焦点交给那一行，不触发任何写入。 */
  function moveSelection(event: KeyboardEvent) {
    const index = selectedTag ? visible.findIndex((tag) => tag.name === selectedTag.name) : -1;
    const next = nextIndex(index, event.key, visible.length);
    if (next === null) return;
    event.preventDefault();
    const tag = visible[next];
    selectTag(tag);
    void tick().then(() => {
      const row = Array.from(listBox?.querySelectorAll<HTMLElement>("[data-tag-row]") ?? []).find((el) => el.dataset.tagRow === tag.name);
      row?.focus();
      row?.scrollIntoView?.({ block: "nearest" });
    });
  }

  // 重新显示时相对时间先对齐当前时刻，隐藏期间没有定时刷新。
  $effect(() => {
    if (active) untrack(() => (now = Date.now()));
  });

  $effect(() => {
    if (!active || loaded?.key === `${opened.summary.path}:${opened.generation}` || readBlocked) return;
    void loadTags();
  });

  // ls-remote 走网络，只跟仓库和远程走：打开时一次、推送后一次、手动刷新，不随 generation 重跑。
  // 隐藏期间换了仓库或远程不读，重新显示时再读。
  $effect(() => {
    const key = remoteKey;
    if (!active) return;
    untrack(() => {
      if (remoteFor === key) return;
      remoteFor = key;
      remoteTags = null;
      remoteError = null;
      void loadRemoteTags();
    });
  });

  $effect(() => () => {
    remoteToken += 1;
  });

  async function loadRemoteTags() {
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
      remoteError = null;
      remoteChecking = false;
    } catch (error) {
      if (token !== remoteToken || key !== remoteKey) {
        if (token === remoteToken) remoteFor = null;
        return;
      }
      const failure = normalizeError(error);
      if (failure.code === "duplicate") {
        // 在途的那次可能早于刚完成的推送，或已被切换分区丢弃：不算失败，保持检查中。
        setTimeout(() => {
          if (token === remoteToken && key === remoteKey) void loadRemoteTags();
        }, REMOTE_BUSY_RETRY_MS);
        return;
      }
      remoteTags = null;
      remoteError = failure.message;
      remoteChecking = false;
    }
  }

  function remoteStatus(tag: TagRecord): { label: string; tone: string; title: string; canPush: boolean } {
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
      title: `${remote} 上的同名标签指向 ${shortOid(oid)}，本地指向 ${shortOid(tag.targetOid)}。这里不提供覆盖，请先核对。`,
      canPush: false,
    };
  }

  /** 列表读取只占本组件的读取状态；只有实际写入才占宿主写锁。 */
  async function run<T>(action: () => Promise<T>, reading = false): Promise<T | undefined> {
    if (reading ? readBlocked : blocked) return undefined;
    const quiet = reading;
    localBusy = true;
    errorText = null;
    if (!quiet) onBusy("tag");
    try {
      return await action();
    } catch (error) {
      const failure = normalizeError(error);
      errorText = failure.message;
      onFailure(failure);
      return undefined;
    } finally {
      localBusy = false;
      if (!quiet) onBusy(null);
    }
  }

  /** 被拦下的重复动作不能碰 writing：它属于正在途中的那次写入。 */
  async function write<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (blocked) return undefined;
    writing = true;
    try {
      return await run(action);
    } finally {
      writing = false;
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
    const path = opened.summary.path;
    const key = `${path}:${opened.generation}`;
    const result = await run(async () => {
      try {
        const state = await api.tagState(path, opened.generation, nextId());
        loaded = { key, ok: true };
        loadFailure = null;
        return state;
      } catch (error) {
        loaded = { key, ok: false };
        loadFailure = normalizeError(error).message;
        throw error;
      }
    }, true);
    if (result && opened.summary.path === path) applyRead(result);
  }

  async function create() {
    const current = opened;
    const tagName = name.trim();
    const tagTarget = target.trim() || "HEAD";
    const trimmedMessage = message.trim();
    const signed = signTag;
    const annotated = trimmedMessage.length > 0 || signed;
    if (!tagName || !target.trim()) return;
    if (layout === "pane" && (nameError || headMissing)) return;
    // 提交按钮在途时会被禁用，先把焦点放回一直可用的名称框。
    nameInput?.focus();
    const result = await write(() =>
      signed
        ? api.createTag(current.summary.path, tagName, tagTarget, trimmedMessage || tagName, current.generation, nextId(), true)
        : api.createTag(current.summary.path, tagName, tagTarget, trimmedMessage, current.generation, nextId()),
    );
    if (opened.summary.path !== current.summary.path) return;
    // 失败时表单和焦点都留着，让用户直接修改后重试。
    if (!result) return;
    apply(result);
    selectedName = tagName;
    void closeCreate();
    onNotice(`已创建标签 ${tagName}${signed ? "（签名标签）" : annotated ? "（附注标签）" : ""}。`);
  }

  async function openCreate() {
    creating = true;
    prefillName();
    await tick();
    nameInput?.focus();
    if (layout === "pane" && name && !nameTouched) nameInput?.select();
  }

  /** 创建或取消后收起并清空；表单节点随之消失，焦点交还给「新建标签」按钮。 */
  async function closeCreate(refocus = true) {
    creating = false;
    name = "";
    nameTouched = false;
    target = "HEAD";
    targetSummary = null;
    message = "";
    signTag = false;
    if (!refocus) return;
    await tick();
    createToggle?.focus();
  }

  /** 重试会把按钮换成加载态：先把焦点放到常驻的搜索框，否则焦点掉到 body，Esc 就到不了 Modal。 */
  function retryLoad() {
    searchInput?.focus();
    loaded = null;
  }

  async function push(tag: TagRecord) {
    const current = opened;
    const targetRemote = remote;
    const result = await write(async () => {
      try {
        return await api.pushTag(current.summary.path, targetRemote, tag.name, current.generation, nextId());
      } catch (error) {
        const failure = normalizeError(error);
        if (
          failure.code === "auth" &&
          failure.authTarget &&
          onAuthRequired?.(failure, `推送标签 ${tag.name}`, (credential) => retryPushTag(current.summary.path, targetRemote, tag, credential))
        ) {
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

  /** 批量推送未推送的标签：先确认；远程不同的标签不在范围内。 */
  function askPushAll() {
    if (blocked || !remoteTags || unpushedTags.length === 0) return;
    promptOrigin = {
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scrollTop: listBox?.scrollTop ?? 0,
    };
    confirmBatch = [...unpushedTags];
  }

  async function closeBatchConfirm() {
    const origin = promptOrigin;
    promptOrigin = null;
    confirmBatch = null;
    await tick();
    if (listBox && origin) listBox.scrollTop = origin.scrollTop;
    const focusTarget = origin?.focus;
    if (focusTarget?.isConnected && !focusTarget.matches(":disabled")) focusTarget.focus({ preventScroll: true });
    else searchInput?.focus();
  }

  /**
   * 串行推送，全程持有一次写锁。遇到认证失败时停下交给外壳就地登录，登录后从当前标签继续；
   * 其它失败记下原因后继续下一个。
   */
  async function pushAll() {
    const queue = confirmBatch;
    if (!queue || blocked) return;
    const current = opened;
    const targetRemote = remote;
    await closeBatchConfirm();
    batchReport = null;
    const outcome = { ok: 0, failed: [] as { name: string; reason: string }[] };
    if (blocked) return;
    writing = true;
    localBusy = true;
    errorText = null;
    onBusy("tag");
    let paused = false;
    try {
      paused = await pushQueue(current.summary.path, targetRemote, [...queue], outcome, null);
    } finally {
      writing = false;
      localBusy = false;
      onBusy(null);
      batchProgress = null;
    }
    if (opened.summary.path !== current.summary.path) return;
    if (!paused) finishBatch(targetRemote, outcome);
  }

  /**
   * 逐个推送并从 pending 前端移出已处理的标签；返回 true 表示已为认证暂停，
   * 剩余标签（pending 本身）交给登录后的重试，从同一个标签继续。
   */
  async function pushQueue(
    path: string,
    targetRemote: string,
    pending: TagRecord[],
    outcome: { ok: number; failed: { name: string; reason: string }[] },
    credential: HttpCredential | null,
  ): Promise<boolean> {
    const total = outcome.ok + outcome.failed.length + pending.length;
    let generation = opened.generation;
    while (pending.length > 0) {
      if (opened.summary.path !== path) return false;
      const tag = pending[0];
      batchProgress = { done: total - pending.length, total };
      try {
        const state = await api.pushTag(path, targetRemote, tag.name, Math.max(generation, opened.generation), nextId(), credential);
        generation = state.generation;
        pending.shift();
        outcome.ok += 1;
        if (opened.summary.path !== path) return false;
        apply(state);
        if (remoteTags) remoteTags = new Map(remoteTags).set(tag.name, tag.targetOid);
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code === "auth" && failure.authTarget) {
          // 带凭据仍被拒：交回登录框，用户改对后从同一个标签继续。
          if (credential !== null) throw failure;
          const offered = onAuthRequired?.(
            failure,
            `推送 ${pending.length} 个标签`,
            (login) => retryPushQueue(path, targetRemote, pending, outcome, login),
            () => cancelPushQueue(path, targetRemote, pending, outcome),
          );
          if (offered) {
            errorText = `推送标签到 ${targetRemote} 需要登录远程，登录后将继续推送剩余 ${pending.length} 个标签。`;
            return true;
          }
        }
        pending.shift();
        outcome.failed.push({ name: tag.name, reason: failure.message });
      }
    }
    batchProgress = { done: total, total };
    return false;
  }

  async function retryPushQueue(
    path: string,
    targetRemote: string,
    pending: TagRecord[],
    outcome: { ok: number; failed: { name: string; reason: string }[] },
    credential: HttpCredential,
  ): Promise<AppFailure | null> {
    if (opened.summary.path !== path) return null;
    if (blocked) return { code: "busy", message: BUSY_REASON };
    errorText = null;
    writing = true;
    localBusy = true;
    onBusy("tag");
    try {
      await pushQueue(path, targetRemote, pending, outcome, credential);
    } catch (error) {
      return normalizeError(error);
    } finally {
      writing = false;
      localBusy = false;
      onBusy(null);
    }
    batchProgress = null;
    if (opened.summary.path === path) finishBatch(targetRemote, outcome);
    return null;
  }

  /** 认证暂停后用户取消登录：剩余标签不再推送，汇报已完成的部分并刷新远程状态。 */
  function cancelPushQueue(
    path: string,
    targetRemote: string,
    pending: TagRecord[],
    outcome: { ok: number; failed: { name: string; reason: string }[] },
  ) {
    if (opened.summary.path !== path) return;
    errorText = null;
    batchProgress = null;
    finishBatch(targetRemote, outcome, pending.map((tag) => tag.name));
  }

  function finishBatch(
    targetRemote: string,
    outcome: { ok: number; failed: { name: string; reason: string }[] },
    skipped: string[] = [],
  ) {
    batchReport = { ok: outcome.ok, failed: [...outcome.failed], skipped };
    onNotice(
      skipped.length > 0
        ? `已取消登录，批量推送停止：成功 ${outcome.ok}，失败 ${outcome.failed.length}，未推送 ${skipped.length}。`
        : outcome.failed.length === 0
        ? `已推送 ${outcome.ok} 个标签到 ${targetRemote}，没有强制覆盖。`
        : `批量推送结束：成功 ${outcome.ok}，失败 ${outcome.failed.length}。`,
    );
    void loadRemoteTags();
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    return Boolean(target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']"));
  }

  /** 标签视图局部快捷键；输入控件内或 IME 组字时都不处理。 */
  function onPaneKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableTarget(event.target)) return;
    if (menu || confirmTag || confirmRemoteDelete || confirmBatch) return;
    const onRow = event.target instanceof HTMLElement && event.target.closest("[data-tag-row]") !== null;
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
      return;
    }
    if (!onRow || !selectedTag || creating) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!blocked) onOpenHistory(selectedTag.targetOid);
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      if (!blocked) void askRemove(selectedTag);
    }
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
    promptOrigin = {
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scrollTop: listBox?.scrollTop ?? 0,
    };
    alsoDeleteLocalTag = deleteLocal;
    confirmRemoteDelete = { tag, remoteName: remote, remoteOid };
  }

  async function closeRemoteConfirm() {
    const origin = promptOrigin;
    promptOrigin = null;
    confirmRemoteDelete = null;
    alsoDeleteLocalTag = false;
    await tick();
    if (listBox && origin) listBox.scrollTop = origin.scrollTop;
    const focusTarget = origin?.focus;
    if (focusTarget?.isConnected && !focusTarget.matches(":disabled")) focusTarget.focus({ preventScroll: true });
    else searchInput?.focus();
  }

  async function removeRemote() {
    const pending = confirmRemoteDelete;
    if (!pending || blocked) return;
    const current = opened;
    const deleteLocal = alsoDeleteLocalTag;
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
          failure.code === "auth" &&
          failure.authTarget &&
          onAuthRequired?.(failure, `删除远程标签 ${pending.tag.name}`, (credential) =>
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
          : `已从远程 ${pending.remoteName} 删除标签 ${pending.tag.name}，本地同名标签已保留。`,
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
    promptOrigin = {
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scrollTop: listBox?.scrollTop ?? 0,
    };
    // 确认框默认把焦点放在安全的「取消」上，破坏性操作必须多走一步。
    confirmTag = tag;
  }

  /** 列表显示回来后还原滚动，焦点回到触发按钮；它已不存在时落在搜索框。 */
  async function closeConfirm() {
    const origin = promptOrigin;
    promptOrigin = null;
    confirmTag = null;
    await tick();
    if (listBox && origin) listBox.scrollTop = origin.scrollTop;
    const target = origin?.focus;
    if (target?.isConnected && !target.matches(":disabled")) target.focus({ preventScroll: true });
    else searchInput?.focus();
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
      if (notify) onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制目标哈希。" });
    }
  }

  async function copyTagName(tagName: string) {
    try {
      await navigator.clipboard.writeText(tagName);
      onNotice(`已复制标签名 ${tagName}`);
    } catch {
      onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制标签名。" });
    }
  }

  async function copyChangelog(markdown: string, label: string) {
    try {
      await navigator.clipboard.writeText(markdown);
      onNotice(`已复制 ${label} 的 Markdown 变更日志`);
    } catch {
      onFailure({ code: "clipboard", message: "无法写入剪贴板，请手动复制变更日志。" });
    }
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

    const syncGroup: ContextMenuEntry[] = [];
    if (status.canPush) {
      syncGroup.push({
        id: "push",
        label: `推送到 ${remote}`,
        icon: "arrow-up",
        disabledReason: busyReason,
        run: () => void push(tag),
      });
    }

    const copyGroup: ContextMenuEntry[] = [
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

    const entries = joinMenuGroups(inspectGroup, syncGroup, copyGroup, dangerGroup);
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
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!writing) void closeCreate();
    }}
  >
    <div class="tag-create-grid">
      <div class="form-group">
        <label class="label" for="tag-name">标签名称</label>
        <!-- 不随 blocked 禁用：禁用会把刚给的焦点弄丢；提交本身由 run 拦住。 -->
        {#if layout === "pane"}
          <div class="tag-name-field">
            <input
              id="tag-name"
              class="input code"
              readonly={writing}
              bind:this={nameInput}
              bind:value={name}
              oninput={() => (nameTouched = true)}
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
          {#if nameError}
            <p class="hint tag-name-error" id="tag-name-error" data-tag-name-error>{nameError}</p>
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
        {:else}
          <input id="tag-name" class="input code" readonly={writing} bind:this={nameInput} bind:value={name} placeholder="例如 v1.0.0" autocomplete="off" spellcheck="false" />
        {/if}
      </div>
      <div class="form-group">
        <label class="label" for="tag-target">目标提交</label>
        <input
          id="tag-target"
          class="input code"
          bind:value={target}
          oninput={() => {
            if (layout === "pane") targetSummary = null;
          }}
          placeholder="HEAD 或提交 Hash"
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
      placeholder="搜索标签、Hash 或附注"
      autocomplete="off"
      spellcheck="false"
      onkeydown={(event) => {
        if (event.key === "Escape" && query) {
          event.preventDefault();
          event.stopPropagation();
          query = "";
        }
      }}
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

<div class="tag-manager" data-layout={layout}>
  {#if layout === "pane"}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <section class="tags-view" aria-label="标签" onkeydown={onPaneKeydown}>
      <div class="tags-layout">
        <aside class="pane tags-pane" aria-label="标签列表">
          {@render paneHead?.()}
          <div class="tag-pane-tools">
            {@render searchField(false)}
            <!-- 检查中不禁用：禁用会把焦点弄丢。 -->
            <button
              type="button"
              class="icon-btn sm tag-refresh-btn"
              class:tag-remote-warn={Boolean(remoteError) && !remoteChecking}
              data-tag-remote-refresh
              aria-label="刷新远程状态"
              aria-busy={remoteChecking}
              title={remoteError && !remoteChecking ? `无法读取 ${remote} 上的标签：${remoteError}。点击重试` : `重新读取 ${remote} 上的标签`}
              onclick={() => { if (!remoteChecking) void loadRemoteTags(); }}
            >
              {#if remoteChecking}<span class="spinner"></span>{:else if remoteError}<Icon name="alert" size={14} />{:else}<Icon name="refresh" size={14} />{/if}
            </button>
            <button
              type="button"
              class="tag-new-btn"
              class:active={creating}
              data-tag-new
              aria-label="新建标签"
              aria-expanded={creating}
              aria-controls="tag-create-form"
              title="新建标签（N）"
              bind:this={createToggle}
              onclick={openCreate}
            ><Icon name="plus" size={14} /></button>
          </div>
          <div class="tag-pane-bar">
            <div class="tag-filter-tabs" role="group" aria-label="按远程状态筛选">
              {#each [{ id: "all", label: "全部", count: counts.all }, { id: "unpushed", label: "未推送", count: counts.unpushed }, { id: "diverged", label: "远程不同", count: counts.diverged }] as item (item.id)}
                {@const off = item.id !== "all" && filterDisabledReason !== undefined}
                {@const hasAlert = item.id !== "all" && item.count !== null && item.count > 0}
                <button
                  type="button"
                  class="tag-filter-pill"
                  class:has-alert={hasAlert}
                  data-tag-filter={item.id}
                  aria-pressed={activeFilter === item.id}
                  disabled={off}
                  title={off ? filterDisabledReason : undefined}
                  onclick={() => (filter = item.id as TagFilter)}
                >{item.label}{#if item.count !== null}<span class="tfp-num">{item.count}</span>{/if}</button>
              {/each}
            </div>
            {@render sortToggle(true)}
          </div>
          {#if hasMultiSeries}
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
          {#if batchProgress}
            <div class="tag-batch" data-tag-batch-progress role="status">
              <span class="spinner"></span><span>正在推送标签 {batchProgress.done} / {batchProgress.total}</span>
            </div>
          {:else if activeFilter !== "diverged" && unpushedTags.length > 0}
            <div class="tag-batch">
              <button type="button" class="tag-batch-btn" data-tag-push-all title={blocked ? BUSY_REASON : `逐个推送到 ${remote}，不强制覆盖`} disabled={blocked} onclick={askPushAll}>
                <Icon name="arrow-up" size={13} />
                <span>推送全部 {unpushedTags.length} 个未推送标签</span>
              </button>
            </div>
          {/if}
          {#if batchReport && !batchProgress}
            <div class={`callout ${batchReport.failed.length || batchReport.skipped.length ? "warn" : "ok"} tag-batch-report`} role="status" data-tag-batch-report>
              <span>
                成功 {batchReport.ok}，失败 {batchReport.failed.length}{#if batchReport.failed.length}（{batchReport.failed.map((item) => `${item.name}：${item.reason}`).join("；")}）{/if}{#if batchReport.skipped.length}；已取消登录，未推送 {batchReport.skipped.length} 个（{batchReport.skipped.join("、")}）{/if}
              </span>
              <button type="button" class="icon-btn sm" aria-label="关闭推送结果" onclick={() => (batchReport = null)}><Icon name="x" size={12} /></button>
            </div>
          {/if}
          <!-- svelte-ignore a11y_interactive_supports_focus -->
          <div class="tag-pane-list" role="listbox" aria-label="标签" tabindex={-1} bind:this={listBox} onkeydown={moveSelection}>
            {#if !loaded?.ok}
              <div class="empty compact" data-tag-loading>
                {#if loaded}
                  <span class="empty-icon"><Icon name="alert-circle" size={20} /></span>
                  <strong>没有读到标签</strong>
                  {#if loadFailure}<p>{loadFailure}</p>{/if}
                  <button type="button" class="btn btn-secondary btn-sm" title={readBlocked ? BUSY_REASON : undefined} disabled={readBlocked} onclick={retryLoad}>重试</button>
                {:else}
                  <span class="empty-icon"><span class="spinner"></span></span>
                  <strong>正在读取标签</strong>
                {/if}
              </div>
            {:else if tags.length === 0}
              <div class="empty compact" data-tag-empty>
                <span class="empty-icon"><Icon name="tag" size={20} /></span>
                <strong>还没有标签</strong>
                <p>点右上角“+”或按 N 创建第一个版本标记。</p>
              </div>
            {:else if visible.length === 0}
              <div class="empty compact" data-tag-no-match>
                <span class="empty-icon"><Icon name="search" size={20} /></span>
                <strong>没有匹配的标签</strong>
                <button type="button" class="btn btn-secondary btn-sm" onclick={clearFilters}>清除搜索 / 筛选</button>
              </div>
            {:else}
              {#each visible as tag (tag.name)}
                {@const status = remoteStatus(tag)}
                {@const remoteState = tagRemoteState(tag, remoteTags)}
                {@const kind = tagKind(tag)}
                {@const identity = parseTagIdentity(tag.name)}
                {@const isSelected = !creating && selectedTag?.name === tag.name}
                {@const isHead = Boolean(headOid && tag.targetOid === headOid)}
                {@const time = tagTimestamp(tag)}
                {@const summary = tagRowSummary(tag)}
                <button
                  type="button"
                  role="option"
                  class="tag-pane-row"
                  data-tag-row={tag.name}
                  data-tag-kind={kind}
                  data-tag-series-value={identity.series}
                  aria-selected={isSelected}
                  tabindex={selectedTag?.name === tag.name ? 0 : -1}
                  title={summary.text ? `${tag.name}\n${summary.text}` : tag.name}
                  onclick={() => selectTag(tag)}
                  oncontextmenu={(event) => {
                    event.preventDefault();
                    selectTag(tag);
                    openTagMenu(tag, { x: event.clientX, y: event.clientY }, event.currentTarget);
                  }}
                  onkeydown={(event) => {
                    if (!isContextKey(event)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    openTagMenu(tag, pointFor(event.currentTarget), event.currentTarget);
                  }}
                >
                  <span class="tag-row-icon" class:pushed={remoteState === "pushed"} title={remoteState === "pushed" ? status.title : undefined}><Icon name="tag" size={13} /></span>
                  <span class="tpr-main">
                    <span class="tpr-line">
                      <span class="tpr-name">
                        {#if identity.series && activeSeries === null && identity.seriesPosition === "prefix"}<span class="tpr-series">{identity.series}{identity.separator}</span>{identity.shortName}{:else if identity.series && activeSeries === null && identity.seriesPosition === "suffix" && identity.prerelease === null}{identity.shortName}<span class="tpr-series">{identity.separator}{identity.series}</span>{:else}{tag.name}{/if}
                      </span>
                      {#if isHead}<span class="tag-head-badge" data-tag-head title="当前工作区 HEAD 指向此标签">HEAD</span>{/if}
                      {#if identity.prerelease}<span class="tag-pre-badge" data-tag-prerelease title={`预发布：${identity.prerelease}`}>预发布</span>{/if}
                      {#if remoteState !== "pushed" && !(remoteState === "unknown" && remoteChecking)}
                        <span class={`chip ${status.tone}`} data-remote-status title={status.title}>{status.label}</span>
                      {/if}
                      <span class="tpr-time" title={formatAuthoredAt(time)}>{relativeTime(time, now)}</span>
                    </span>
                    <span class="tpr-sub">
                      <code>{shortOid(tag.targetOid)}</code>
                      {#if summary.text}<span class="tpr-subject" class:commit={summary.isCommit}>{#if kind === "lightweight"}<span class="tpr-prefix">提交：</span>{/if}{summary.text}</span>{/if}
                    </span>
                  </span>
                </button>
              {/each}
            {/if}
          </div>
        </aside>
        {@render paneResizer?.()}
        <div class="tag-detail" data-tag-detail>
          {#if creating}
            <div class="tag-detail-body tag-detail-create">
              <h2 class="tag-detail-title">
                <span class="tag-create-badge"><Icon name="tag" size={15} /></span>
                <span>新建标签</span>
                <span class="tag-create-hint">为提交打上版本标记 · 按 Esc 取消</span>
              </h2>
              {@render createForm()}
            </div>
          {:else if selectedTag}
            {@const tag = selectedTag}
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
              compareReason={compareReason(tag)}
              {copied}
              {nextId}
              remoteSelect={remoteNames.length > 1 ? remoteSelect : undefined}
              {onOpenHistory}
              {onCompare}
              onPush={() => void push(tag)}
              onCopyName={() => void copyTagName(tag.name)}
              onCopyOid={() => void copyOid(tag.targetOid)}
              onCopyChangelog={(markdown, label) => void copyChangelog(markdown, label)}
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
      <!-- 检查中不禁用：禁用会把焦点弄丢，Esc 就到不了 Modal。 -->
      <button type="button" class="icon-btn" aria-label="刷新远程状态" aria-busy={remoteChecking} title={`重新读取 ${remote} 上的标签`} onclick={() => { if (!remoteChecking) void loadRemoteTags(); }}>
        {#if remoteChecking}<span class="spinner"></span>{:else}<Icon name="refresh" size={14} />{/if}
      </button>
      <button type="button" class="btn btn-secondary" aria-expanded="false" aria-controls="tag-create-form" bind:this={createToggle} onclick={openCreate}><Icon name="plus" size={14} />新建标签</button>
    </div>

    <div class="list-box tag-list" bind:this={listBox}>
      {#if !loaded?.ok}
        <div class="empty compact" data-tag-loading>
          {#if loaded}
            <span class="empty-icon"><Icon name="alert-circle" size={20} /></span>
            <strong>没有读到标签</strong>
            <button type="button" class="btn btn-secondary btn-sm" title={readBlocked ? BUSY_REASON : undefined} disabled={readBlocked} onclick={retryLoad}>重试</button>
          {:else}
            <span class="empty-icon"><span class="spinner"></span></span>
            <strong>正在读取标签</strong>
          {/if}
        </div>
      {:else if visible.length === 0}
        <div class="empty compact"><span class="empty-icon"><Icon name="tag" size={20} /></span><strong>{tags.length === 0 ? "还没有标签" : "没有匹配的标签"}</strong><p>{tags.length === 0 ? "点“新建标签”创建第一个版本标记。" : "试试标签名、目标 Hash 或附注内容。"}</p></div>
      {:else}
        {#each visible as tag (tag.name)}
          {@const status = remoteStatus(tag)}
          {@const time = tagTimestamp(tag)}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="list-row tag-row"
            oncontextmenu={(event) => {
              event.preventDefault();
              const moreBtn = event.currentTarget.querySelector<HTMLElement>("[data-tag-more]");
              openTagMenu(tag, { x: event.clientX, y: event.clientY }, moreBtn);
            }}
            onkeydown={(event) => {
              if (isContextKey(event)) {
                event.preventDefault();
                const moreBtn = event.currentTarget.querySelector<HTMLElement>("[data-tag-more]");
                openTagMenu(tag, pointFor(event.currentTarget), moreBtn);
              }
            }}
          >
            <span class="tag-row-icon"><Icon name="tag" size={15} /></span>
            <div class="lr-main">
              <span class="lr-title"><span title={tag.name}>{tag.name}</span>{#if tagKind(tag) === "annotated"}<span class="chip tag">附注</span>{/if}<span class={`chip ${status.tone}`} data-remote-status title={status.title}>{status.label}</span></span>
              <span class="lr-sub tag-target">
                <code>{shortOid(tag.targetOid)}</code>
                <button type="button" aria-label={`复制标签 ${tag.name} 的目标 Hash`} title="复制完整目标 Hash" onclick={() => copyOid(tag.targetOid)}><Icon name={copied === tag.targetOid ? "check" : "copy"} size={11} class={copied === tag.targetOid ? "tag-copied" : ""} /></button>
                <span>·</span><span title={formatAuthoredAt(time)}>{formatAuthoredAt(time)}</span>
              </span>
              {#if tag.message}<span class="lr-desc">{tag.message}</span>{/if}
            </div>
            <span class="lr-actions">
              {#if status.canPush}
                <button type="button" class="btn btn-secondary btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => push(tag)}><Icon name="arrow-up" size={12} />推送</button>
              {:else}
                <button type="button" class="btn btn-ghost btn-sm" title={blocked ? BUSY_REASON : undefined} disabled={blocked} onclick={() => onOpenHistory(tag.targetOid)}><Icon name="history" size={12} />查看提交</button>
              {/if}
              <button
                type="button"
                class="icon-btn sm"
                data-tag-more={tag.name}
                aria-label={`标签 ${tag.name} 的更多操作`}
                aria-haspopup="menu"
                title="更多操作：查看提交、对比、复制、删除"
                onclick={(event) => {
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  openTagMenu(tag, { x: rect.right - 220, y: rect.bottom + 4 }, event.currentTarget);
                }}
              ><Icon name="more" size={14} /></button>
            </span>
          </div>
        {/each}
      {/if}
    </div>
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
        { tone: "info", text: alsoDeleteLocalTag ? "已勾选同时删除本地同名标签。" : "默认仅删除远程标签，保留本地同名标签。" },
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
      <label class="confirm-option">
        <input type="checkbox" class="checkbox" data-delete-remote-tag-local bind:checked={alsoDeleteLocalTag} title={writing ? BUSY_REASON : "勾选后同时删除本地同名标签"} disabled={writing} />
        <span>同时删除本地同名标签 <code>{pending.tag.name}</code><small>不勾选时本地标签不受影响</small></span>
      </label>
    </ConfirmDialog>
  {/if}
  {#if confirmBatch}
    {@const batch = confirmBatch}
    <ConfirmDialog
      title="推送未推送的标签"
      titleId="tag-push-all-title"
      icon="arrow-up"
      tone="default"
      message={`把 ${batch.length} 个未推送的标签逐个推送到 ${remote}？`}
      targets={batch.map((item) => ({ icon: "tag" as const, name: item.name, detail: `指向 ${shortOid(item.targetOid)}${item.message ? ` · ${item.message}` : ""}` }))}
      targetsLabel="要推送的标签"
      notes={[
        { tone: "ok", text: "不强制覆盖；远程不同的标签不在其中。" },
        { tone: "info", text: "一个失败不影响其它标签，结束后汇报成功与失败。" },
      ]}
      confirmLabel={`推送 ${batch.length} 个标签`}
      confirmIcon="arrow-up"
      busy={writing}
      confirmBlocked={blocked && !writing ? BUSY_REASON : null}
      onConfirm={() => void pushAll()}
      onCancel={() => {
        if (!writing) void closeBatchConfirm();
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
</style>
