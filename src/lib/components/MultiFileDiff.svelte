<script lang="ts">
  import { onDestroy, tick, untrack, type Snippet } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { api } from "../api";
  import { effectiveBinding, effectiveShortcutLabel, isImeComposing, keyEventToBinding } from "../shortcut-bindings.svelte";
  import { tooltip } from "../actions/tooltip";
  import { codePrefs, setDiffLayout, toggleDiffWrap } from "../code-prefs.svelte";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "../diff-prefs.svelte";
  import { normalizeError } from "../errors";
  import { reuseDiffContent } from "../diff";
  import type { DiffAlgorithm, DiffContextLines, DiffHunk, DiffResponse, FileRow, FileSelection, LineStat, OpenedRepository, PreviewSources } from "../types";
  import FileBatchActions from "./FileBatchActions.svelte";
  import { findSeed, selectedText } from "../find-seed";
  import { appendDiffPage, blockIndexAt, blockTops, blockWindow, rowMark, selectionKey, splitPath, type FileNavState } from "../ui";
  import type { DiffTools, HunkNavReport } from "../diff";
  import { isTextEntry } from "../shortcuts";
  import { copyPathEntries, diffDisplayEntries, joinMenuGroups, repoAbsolutePath } from "../menu-helpers";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import DiffView from "./DiffView.svelte";
  import FileNav from "./FileNav.svelte";
  import Icon from "./Icon.svelte";
  import LineCounts from "./LineCounts.svelte";

  interface Props {
    opened: OpenedRepository;
    active?: boolean;
    /** 选中的文件，已按列表顺序排好。 */
    rows: FileRow[];
    /** 焦点文件：变化时定位到对应文件块。 */
    focus: FileSelection | null;
    nav: FileNavState;
    disabled: boolean;
    fullFile: boolean;
    /** 完整文件视图的上下文行数；与单文件读取同一取值。 */
    fullContext: number;
    /** 文件栏可见时批量操作紧随选中列表；专注阅读或收起文件栏时移到差异工具栏。 */
    showBatchActions?: boolean;
    stageCount: number;
    unstageCount: number;
    discardCount: number;
    /** 选中文件里被批量动作排除的冲突文件数。 */
    conflictCount: number;
    nextId: () => number;
    /** 用户滚动到另一个文件块：焦点跟过去，下一次切换从这里继续。 */
    onFocus: (item: FileSelection) => void;
    onStale: (generation: number) => void;
    onStageHunk: (item: FileSelection, diff: DiffResponse, hunk: DiffHunk) => void;
    onFullFile: (next: boolean) => void;
    onFileHistory: (path: string) => void;
    /** 从块标题进入只读文档阅读；不传时不显示入口。 */
    onReadDocument?: (sources: PreviewSources, side: "old" | "new", trigger: HTMLElement | null) => void;
    onStage: () => void;
    onUnstage: () => void;
    onDiscard: () => void;
    /** 退出多选，回到焦点文件的单选；不传时不显示退出按钮（审查的连续阅读没有可退出的模式）。 */
    onClear?: () => void;
    /**
     * 单文件差异的读取入口：任务视图换成「起点对工作区」的净差异读取，
     * 不传时仍走 api.loadDiff 的改动读取。
     */
    loadDiff?: (
      row: FileRow,
      page: { generation: number; requestId: number; offset: number; limit: number; context?: number; diffAlgorithm?: DiffAlgorithm },
    ) => Promise<DiffResponse>;
    /** R2：设置内配置的 Diff 算法（默认 myers）。 */
    diffAlgorithm?: DiffAlgorithm;
    /** R2：可选上下文行数覆盖；不传时跟随 diffPrefs.contextLines。 */
    contextLines?: DiffContextLines;
    /** R2/R7：旧版 SSH 远端缺少 `diff_options` 特性时的降级原因；有值时回退默认 3 行与 myers。 */
    contextDisabledReason?: string | null;
    /** 读取范围的身份（任务起点、HEAD、范围版本）：变化时旧响应整轮作废。 */
    scopeKey?: string;
    /** 只读范围（审查的任务净差异）：不能暂存、没有批量写入，工具条只保留阅读相关入口。 */
    readOnly?: boolean;
    /** 工具栏上的范围说明；默认「已选 N 个文件」。 */
    countLabel?: string;
    /**
     * 审查的「已看」：每个文件头一个勾选。勾上后这个文件折叠，取消后展开；
     * 勾选本身由调用方确认快照并决定下一站。不传时不显示勾选（改动视图没有审阅概念）。
     */
    viewed?: ReadonlySet<string>;
    onToggleViewed?: (path: string) => void;
    /** 正在确认快照的文件：它的勾选暂时禁用。 */
    viewBusy?: string | null;
    /** 统一 / 并排：给了就由调用方保存（审查按来源记住）；不给时组件自己记。 */
    layout?: "unified" | "split";
    onLayout?: (mode: "unified" | "split") => void;
    /** 同一个焦点文件再次定位（目录里再点一次当前文件）：数字变化就重新滚到块首。 */
    focusNonce?: number;
    /** 挂载时恢复的阅读位置：文件路径 + 块首之下的偏移。 */
    initialAnchor?: { path: string; offset: number } | null;
    /** 用户滚动后的阅读位置（最上面那个文件 + 块内偏移），调用方按来源保存。 */
    onAnchor?: (anchor: { path: string; offset: number }) => void;
    /** 差异内查找（⌘/Ctrl+F）：只在焦点文件的当前一侧已读到的行里找。 */
    findable?: boolean;
    /** 任务多选里的行意见：与单文件视图共用同一份行身份与同一份运行期状态。 */
    comments?: ReadonlySet<string>;
    onCommentLine?: (anchor: {
      path: string;
      hunkIndex: number;
      kind: "add" | "del" | "context";
      oldNo: number | null;
      newNo: number | null;
      quote: string;
      range?: { from: number; to: number };
    }) => void;
    /**
     * 原位意见行：只有路径匹配的那个文件块在锚点行（或块标题）后展开，其他块不受影响。
     * 块高度由 ResizeObserver 实测写回，展开后下方的文件块自然下移。
     */
    inlineComment?: {
      path: string;
      hunkIndex: number;
      kind: "add" | "del" | "context";
      oldNo: number | null;
      newNo: number | null;
      block: boolean;
    } | null;
    inlinePanel?: Snippet;
    /** 外壳提供的阅读入口（例如专注阅读），并入「更多」菜单。 */
    readingEntries?: () => ContextMenuEntry[];
    /** 意见行是否已放进对应文件的差异（见 DiffView.onInlinePlaced）。 */
    onInlinePlaced?: (placed: boolean | null) => void;
    /** 逐行追溯：块标题菜单与差异右键都走这里；不传时不显示入口。 */
    onBlame?: (path: string, line?: { side: "old" | "new"; no: number } | null) => void;
    /** 上报整列的上一处 / 下一处改动，供外壳的快捷键和命令面板使用。 */
    onHunkNav?: (nav: HunkNavReport | null) => void;
    /** 复制路径：交给外壳统一反馈；不传时用剪贴板直接写。 */
    onCopyPath?: (path: string) => void;
    /** 复制差异/补丁文本：交给外壳统一剪贴板与 toast 反馈。 */
    onCopyText?: (text: string, what: string) => void;
    /** 处理多选块内的冲突文件：传入时在冲突文件块内提供「解决此文件冲突」入口。 */
    onResolve?: (path: string) => void;
  }

  /** 同时在途的差异读取数：选 100 个文件也不会一次把读取通道占满。 */
  /** 提示里的快捷键读命令当前生效的绑定（随用户改绑更新），不手拼修饰键文案（R18）。 */
  function withKeys(text: string, command: string): string {
    const label = effectiveShortcutLabel(command);
    return label ? `${text}（${label}）` : text;
  }

  /** 「标记已看」命令当前生效的快捷键；未绑定时只提示 V。 */
  let toggleKeys = $derived.by(() => {
    const label = effectiveShortcutLabel("review.toggle");
    return label ? ` 或 ${label}` : "";
  });

  const summary = $derived.by(() => {
    if (countLabel) return countLabel;
    const count = new Set(rows.map((row) => row.path)).size;
    return count < rows.length ? `已选 ${rows.length} 项 · ${count} 个文件` : `已选 ${count} 个文件`;
  });
  const MAX_CONCURRENT = 3;
  /** 视口上下各多留两屏左右，减少连续滚动时块卸载重建带来的闪字。 */
  const OVERSCAN = 1200;
  const BLOCK_GAP = 8;
  const HEAD_HEIGHT = 40;
  /** 还没渲染过的块按这个高度占位，真实高度由 ResizeObserver 写回。 */
  const ESTIMATED_HEIGHT = 220;

  let {
    opened,
    active = true,
    rows,
    focus,
    nav,
    disabled,
    fullFile,
    fullContext,
    showBatchActions = true,
    stageCount,
    unstageCount,
    discardCount,
    conflictCount,
    nextId,
    onFocus,
    onStale,
    onStageHunk,
    onFullFile,
    onFileHistory,
    onReadDocument,
    onStage,
    onUnstage,
    onDiscard,
    onClear,
    loadDiff,
    diffAlgorithm = "myers",
    contextLines,
    contextDisabledReason = null,
    scopeKey = "",
    readOnly = false,
    countLabel,
    viewed,
    onToggleViewed,
    viewBusy = null,
    layout,
    onLayout,
    focusNonce = 0,
    initialAnchor = null,
    onAnchor,
    findable = false,
    comments,
    onCommentLine,
    inlineComment = null,
    inlinePanel,
    onInlinePlaced,
    onBlame,
    onHunkNav,
    readingEntries,
    onCopyPath,
    onCopyText,
    onResolve,
  }: Props = $props();

  let scroller = $state<HTMLDivElement | null>(null);
  /**
   * 整列共用一个横向位置：块内不再各自横向滚动，视口里永远只有一条纵向、一条横向滚动条。
   * 每块上报自己还能滚多远，外层横条按最长的那块画；短的块由浏览器钳在自己的最大值。
   */
  let sharedX = $state(0);
  let tracks = $state.raw<Record<string, number>>({});
  let hbar = $state<HTMLDivElement | null>(null);
  let hbarView = $state(0);
  let scrollTop = $state(0);
  let viewport = $state(0);
  let mode = $derived(layout ?? codePrefs.diffLayout);
  function setMode(next: "unified" | "split") {
    if (onLayout) onLayout(next);
    else setDiffLayout(next);
  }
  let heights = $state.raw<Record<string, number>>({});
  let collapsed = $state.raw<Set<string>>(new Set());
  let diffs = $state.raw<Record<string, DiffResponse>>({});
  let errors = $state.raw<Record<string, string>>({});

  let keys = $derived(rows.map(selectionKey));
  let heightList = $derived(keys.map((key) => heights[key] ?? (collapsed.has(key) ? HEAD_HEIGHT : ESTIMATED_HEIGHT)));
  let tops = $derived(blockTops(heightList, BLOCK_GAP));
  let span = $derived(blockWindow(tops, scrollTop, viewport, OVERSCAN));
  /**
   * 整列的总高度钉在列表的 min-height 上：换渲染窗口时 Svelte 先删旧块、再插新块、最后改上下留白，
   * WebKit 会在这中间排版一次，内容瞬间变矮，滚动位置被浏览器钳回去——表现为滚轮「循环滚动、滚不下去」、
   * 点目录跳不过去。总高度只随实测高度变化，换窗口时保持不变，中间态就不会把位置钳走。
   */
  let listHeight = $derived(rows.length > 0 ? tops[rows.length] - BLOCK_GAP : 0);
  let shown = $derived(rows.slice(span.start, span.end));
  /*
   * 横条按「全部还在列表里、没有收起」的块取最长：只看挂载中的块时，宽块滚出渲染窗口横条就消失，
   * 差异区高度跟着变 10px，视口底部会来回跳。块的横向行程在卸载后仍保留，所以这里稳定。
   */
  let maxScroll = $derived(
    keys.reduce((widest, key) => (collapsed.has(key) ? widest : Math.max(widest, tracks[key] ?? 0)), 0),
  );
  function setTrack(key: string, reach: number) {
    if ((tracks[key] ?? 0) !== reach) tracks = { ...tracks, [key]: reach };
  }
  function setSharedX(next: number) {
    const clamped = Math.max(0, Math.min(Math.round(next), maxScroll));
    if (clamped !== sharedX) sharedX = clamped;
    if (hbar && hbar.scrollLeft !== clamped) hbar.scrollLeft = clamped;
  }
  // 最长的块滚出窗口或收起后，横向位置不能停在已经不存在的位置上。
  $effect(() => {
    const limit = maxScroll;
    untrack(() => {
      if (sharedX > limit) setSharedX(limit);
    });
  });
  /** 触控板横滑或 Shift+滚轮：在整列上横向移动；纵向滚动照常交给浏览器。 */
  function onStackWheel(event: WheelEvent) {
    const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    const delta = horizontal ? event.deltaX : event.shiftKey ? event.deltaY : 0;
    if (delta === 0 || maxScroll <= 0) return;
    event.preventDefault();
    setSharedX(sharedX + delta);
  }
  // 横条重新出现（长块滚回窗口）时接着当前位置。
  $effect(() => {
    const bar = hbar;
    void hbarView;
    void maxScroll;
    if (bar) untrack(() => { if (bar.scrollLeft !== sharedX) bar.scrollLeft = sharedX; });
  });
  // Svelte 的 onwheel 是 passive，preventDefault 不生效：手动挂非 passive 监听。
  $effect(() => {
    const node = scroller;
    if (!node) return;
    node.addEventListener("wheel", onStackWheel, { passive: false });
    return () => node.removeEventListener("wheel", onStackWheel);
  });
  // 只保留视口及预读区内展开的差异，浏览过的文件不随选中数量无限累积。
  let retained = $derived(new Set(active ? shown.filter((row) => !collapsed.has(selectionKey(row))).map(selectionKey) : []));
  let allCollapsed = $derived(keys.every((key) => collapsed.has(key)));
  /**
   * 意见行放置结果由这里统一上报：锚点文件块被虚拟化移出、滚远或收起时没有 DiffView 可放，
   * 报告 false 让调用方给出「继续编辑」入口；块挂载时沿用该块 DiffView 的结果。
   */
  let childPlaced = $state<boolean | null>(null);
  let inlineHosted = $derived(
    inlineComment !== null && shown.some((row) => row.path === inlineComment.path && !collapsed.has(selectionKey(row))),
  );
  let placedReport = $derived<boolean | null>(!inlineComment || !inlinePanel ? null : inlineHosted ? childPlaced : false);
  $effect(() => {
    const report = onInlinePlaced;
    if (!report) return;
    const placed = placedReport;
    untrack(() => report(placed));
    return () => untrack(() => report(null));
  });

  /*
   * 「已看」与折叠联动：一个文件变成已看就折叠，撤销已看就展开。只跟「变化」走——
   * 用户之后手动展开一个已看文件不会被立刻折回去；首次挂载时已看的文件按已折叠显示。
   */
  let viewedSeen: Set<string> | null = null;
  $effect(() => {
    // 迭代一遍才会追踪集合内容（外壳可能原地增删同一个响应式集合）。
    const now = viewed ? new Set(viewed) : null;
    const live = rows;
    untrack(() => {
      if (!now) return;
      const before = viewedSeen ?? new Set<string>();
      const next = new Set(collapsed);
      let changed = false;
      for (const row of live) {
        const key = selectionKey(row);
        const was = before.has(row.path);
        const is = now.has(row.path);
        if (is && !was && !next.has(key)) {
          next.add(key);
          changed = true;
        } else if (!is && was && next.has(key)) {
          next.delete(key);
          changed = true;
        }
      }
      viewedSeen = new Set(now);
      if (changed) collapsed = next;
    });
  });

  let effectiveContextLines = $derived<number>(
    fullFile
      ? fullContext
      : contextDisabledReason
        ? DEFAULT_CONTEXT_LINES
        : (contextLines ?? diffPrefs.contextLines),
  );
  let effectiveAlgorithm = $derived<DiffAlgorithm>(
    contextDisabledReason ? "myers" : diffAlgorithm,
  );

  /**
   * 仓库、状态快照、generation、读取范围、Diff 算法或上下文行数任何一个变了都算新的一轮：
   * 这个对象每轮都是新的，响应回来时和它比身份，旧轮次的结果直接丢弃。已显示的差异留到新结果到达，不闪空白。
   */
  let round = $derived.by(() => {
    // 追踪快照身份即可，完成记录和在途请求不应持有整份历史文件列表。
    void opened.snapshot;
    const context = fullFile
      ? fullContext
      : effectiveContextLines !== DEFAULT_CONTEXT_LINES
        ? effectiveContextLines
        : undefined;
    return {
      repo: opened.summary.path,
      generation: opened.generation,
      context,
      algorithm: effectiveAlgorithm,
      // 任务范围身份：起点、HEAD 或范围版本一变，这一轮的差异与失败都不再属于当前结果。
      scope: readOnly ? scopeKey : "",
    };
  });
  type Round = typeof round;

  /** 每个文件块已经读到哪一轮（失败也算读过，不自动重试）。 */
  const settled = new SvelteMap<string, Round>();
  /** 同一个快照下也可能收起后重新展开，实际请求必须各自拥有一次性身份。 */
  type ReadAttempt = { round: Round };
  const reading = new Map<string, ReadAttempt>();
  let running = 0;
  let destroyed = false;

  /** 需要读取的块：视口内的优先，其次是视口上方的余量。 */
  function wanted(): FileRow[] {
    let start = span.start;
    while (start < span.end && tops[start] + heightList[start] <= scrollTop) start += 1;
    return [...rows.slice(start, span.end), ...rows.slice(span.start, start).reverse()].filter(
      (row) => !row.unmerged && !collapsed.has(selectionKey(row)),
    );
  }

  function pump() {
    if (destroyed || !active || running >= MAX_CONCURRENT) return;
    for (const row of wanted()) {
      if (running >= MAX_CONCURRENT) return;
      const key = selectionKey(row);
      if (settled.get(key) !== round && reading.get(key)?.round !== round) void load(row, key, round);
    }
  }

  function current(key: string, attempt: ReadAttempt): boolean {
    return !destroyed && attempt.round === round && reading.get(key) === attempt && retained.has(key);
  }

  async function load(row: FileRow, key: string, at: Round) {
    running += 1;
    const attempt = { round: at };
    reading.set(key, attempt);
    try {
      const result = loadDiff
        ? await loadDiff(row, {
            generation: at.generation,
            requestId: nextId(),
            offset: 0,
            limit: 0,
            context: at.context,
            ...(at.algorithm !== "myers" ? { diffAlgorithm: at.algorithm } : {}),
          })
        : at.algorithm !== "myers"
          ? await api.loadDiff(at.repo, row.path, row.side === "staged", at.generation, nextId(), row.originalPath ?? null, 0, 0, at.context, undefined, at.algorithm)
          : await api.loadDiff(at.repo, row.path, row.side === "staged", at.generation, nextId(), row.originalPath ?? null, 0, 0, at.context);
      if (!current(key, attempt)) return;
      if (result.path !== row.path || (!readOnly && result.staged !== (row.side === "staged"))) {
        throw new Error("返回的文件或暂存状态不匹配，请重新读取差异");
      }
      settled.set(key, at);
      diffs = { ...diffs, [key]: reuseDiffContent(diffs[key], result) };
      if (errors[key]) {
        const { [key]: _resolved, ...rest } = errors;
        errors = rest;
      }
    } catch (error) {
      if (!current(key, attempt)) return;
      const failure = normalizeError(error);
      if (diffs[key]) {
        const { [key]: _stale, ...rest } = diffs;
        diffs = rest;
      }
      // 这一轮不再重试：过期时外壳刷新后开始新一轮；其它失败只留在这一块，下一轮再试。
      settled.set(key, at);
      errors = { ...errors, [key]: failure.message };
      if (failure.code === "stale" && failure.generation !== undefined && failure.generation > at.generation) {
        onStale(failure.generation);
      }
    } finally {
      running -= 1;
      if (reading.get(key) === attempt) reading.delete(key);
      pump();
    }
  }

  async function loadMore(row: FileRow) {
    const key = selectionKey(row);
    const loaded = diffs[key];
    if (!loaded || disabled || settled.get(key) !== round || reading.has(key) ||
        loaded.offset + loaded.lines.length >= loaded.totalLines) return;
    const at = round;
    const attempt = { round: at };
    reading.set(key, attempt);
    try {
      const offset = loaded.offset + loaded.lines.length;
      const page = loadDiff
        ? await loadDiff(row, {
            generation: at.generation,
            requestId: nextId(),
            offset,
            limit: 400,
            context: at.context,
            ...(at.algorithm !== "myers" ? { diffAlgorithm: at.algorithm } : {}),
          })
        : at.algorithm !== "myers"
          ? await api.loadDiff(at.repo, row.path, row.side === "staged", at.generation, nextId(), row.originalPath ?? null, offset, 400, at.context, undefined, at.algorithm)
          : await api.loadDiff(at.repo, row.path, row.side === "staged", at.generation, nextId(), row.originalPath ?? null, offset, 400, at.context);
      if (!current(key, attempt) || diffs[key] !== loaded) return;
      if (page.path !== loaded.path || page.staged !== loaded.staged || page.offset !== offset ||
          page.snapshot !== loaded.snapshot || page.generation !== loaded.generation) {
        throw new Error("文件在续读时发生变化，请重新读取差异");
      }
      diffs = { ...diffs, [key]: appendDiffPage(loaded, page) };
    } catch (error) {
      if (current(key, attempt)) errors = { ...errors, [key]: normalizeError(error).message };
    } finally {
      if (reading.get(key) === attempt) reading.delete(key);
    }
  }

  /** 单个文件块读取失败后的「重新读取」：只重读这一块，其他块与这一轮的结果不动。 */
  function retry(row: FileRow) {
    const key = selectionKey(row);
    settled.delete(key);
    if (errors[key]) {
      const { [key]: _dropped, ...rest } = errors;
      errors = rest;
    }
    pump();
  }

  $effect(() => {
    const keep = retained;
    void round;
    untrack(() => {
      for (const key of reading.keys()) if (!keep.has(key)) reading.delete(key);
      for (const key of settled.keys()) if (!keep.has(key)) settled.delete(key);
      if (Object.keys(diffs).some((key) => !keep.has(key))) {
        diffs = Object.fromEntries(Object.entries(diffs).filter(([key]) => keep.has(key)));
      }
      if (Object.keys(hunkOffsets).some((key) => !keep.has(key))) {
        hunkOffsets = Object.fromEntries(Object.entries(hunkOffsets).filter(([key]) => keep.has(key)));
      }
      if (Object.keys(errors).some((key) => !keep.has(key))) {
        errors = Object.fromEntries(Object.entries(errors).filter(([key]) => keep.has(key)));
      }
      pump();
    });
  });

  /* 内容释放后仍保留高度与横向位置，返回文件时保持滚动；取消选择后再释放这些小记录。 */
  $effect(() => {
    const live = new Set(keys);
    untrack(() => {
      if (Object.keys(tracks).some((key) => !live.has(key))) {
        tracks = Object.fromEntries(Object.entries(tracks).filter(([key]) => live.has(key)));
      }
      if (Object.keys(heights).some((key) => !live.has(key))) {
        heights = Object.fromEntries(Object.entries(heights).filter(([key]) => live.has(key)));
      }
      if ([...collapsed].some((key) => !live.has(key))) {
        collapsed = new Set([...collapsed].filter((key) => live.has(key)));
      }
    });
  });

  /* 高度实测：完全在视口上方的块变高时把滚动位置补回去，眼前的内容不跳。
     滚动锚定不是每个 WebView 都支持，所以样式里关掉它、统一走这里。 */
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);

  function onResize(entries: ResizeObserverEntry[]) {
    const host = scroller;
    if (!host) return;
    const at = host.scrollTop;
    let next = heights;
    let shift = 0;
    for (const entry of entries) {
      const key = (entry.target as HTMLElement).dataset.key ?? "";
      const index = keys.indexOf(key);
      if (index < 0) continue;
      const height = (entry.target as HTMLElement).offsetHeight;
      const before = heightList[index];
      if (height === 0 || height === before) continue;
      if (tops[index] + before <= at) shift += height - before;
      next = { ...next, [key]: height };
    }
    if (next === heights) return;
    heights = next;
    if (pinned) {
      // 定位目标上方的块还在读取、变高：等布局更新后再对齐一次，直到用户自己滚动。
      void tick().then(place);
    } else if (shift !== 0) {
      setTop(at + shift);
    }
  }

  /**
   * 程序设置滚动位置：记下浏览器实际落下的位置（可能被钳住），滚动事件里据此分辨
   * 「这是我们自己滚的」还是「用户在滚」。拖动滚动条、键盘翻页、惯性滚动在 WebKit 上
   * 不一定先发 wheel / pointerdown，只能靠位置偏离判断。
   */
  let expectedTop = -1;
  /** 最近一次程序设置滚动位置的时间：紧随其后的位置偏离多半是浏览器排版钳位，不是用户在滚。 */
  let setAt = 0;
  function setTop(value: number) {
    const host = scroller;
    if (!host) return;
    host.scrollTop = Math.max(0, value);
    expectedTop = host.scrollTop;
    scrollTop = expectedTop;
    setAt = performance.now();
  }

  /** 把定位目标对齐到视口顶部（恢复阅读位置时再往下偏移块内的那段距离）。 */
  function place() {
    const host = scroller;
    const index = keys.indexOf(pinned ?? "");
    if (!host || index < 0) return;
    setTop(tops[index] + Math.max(0, Math.min(pinnedOffset, heightList[index] - 1)));
  }

  function measured(node: HTMLElement) {
    observer?.observe(node);
    return { destroy: () => observer?.unobserve(node) };
  }

  onDestroy(() => {
    destroyed = true;
    observer?.disconnect();
  });

  /** 最近一次定位或上报的焦点：相同就不再滚动，用户滚动上报的焦点不会反过来拉动视图。 */
  let placed: string | null = null;
  /** 只有用户自己动过滚动才跟踪焦点；程序定位到最后一块时滚不到顶，不能把焦点改回去。 */
  let spying = false;
  /** 最近一次程序定位的目标；用户一动滚动就放开。 */
  let pinned: string | null = null;
  /** 定位目标块内的偏移：只有恢复阅读位置时非零。 */
  let pinnedOffset = 0;
  let placedNonce = untrack(() => focusNonce);

  function armSpy() {
    spying = true;
    pinned = null;
    pinnedOffset = 0;
  }

  // 恢复阅读位置：挂载时只做一次。锚点文件已不在这批行里时按普通焦点处理。
  let anchorPending = untrack(() => initialAnchor);

  $effect(() => {
    const key = focus ? selectionKey(focus) : null;
    const host = scroller;
    const nonce = focusNonce;
    if (!key || !host) return;
    const restore = anchorPending;
    if (restore) {
      anchorPending = null;
      const anchorKey = untrack(() => keys.find((item, index) => rows[index]?.path === restore.path) ?? null);
      if (anchorKey) {
        placed = anchorKey;
        placedNonce = nonce;
        untrack(() => {
          spying = false;
          pinned = anchorKey;
          pinnedOffset = Math.max(0, restore.offset);
          place();
        });
        return;
      }
    }
    if (key === placed && nonce === placedNonce) return;
    placed = key;
    placedNonce = nonce;
    untrack(() => {
      if (collapsed.has(key)) setCollapsed(key, false);
      spying = false;
      pinned = key;
      pinnedOffset = 0;
      keepFocus(host);
      place();
    });
  });

  /** 焦点在块里或已经掉到 body 时收到滚动容器上；在列表和工具栏的焦点不动。 */
  function keepFocus(host: HTMLElement) {
    const active = document.activeElement;
    if (active === document.body || (active !== host && host.contains(active))) host.focus({ preventScroll: true });
  }

  /* 焦点所在的块要滑出渲染窗口：先收走，否则随块卸载掉到 body，方向键就滚不动了。 */
  $effect.pre(() => {
    const live = new Set(shown.map(selectionKey));
    untrack(() => {
      const host = scroller;
      const block = document.activeElement?.closest?.<HTMLElement>(".multi-file");
      if (host && block && host.contains(block) && !live.has(block.dataset.key ?? "")) host.focus({ preventScroll: true });
    });
  });

  /**
   * 「当前文件」看的是吸顶标题下面那一行在哪个块里，而不是视口最顶上的 1px：
   * 下一个文件的标题快要顶上来时才换过去，块与块的交界处不会来回跳。
   */
  const READ_LINE = HEAD_HEIGHT + 12;
  function onScroll(host: HTMLElement) {
    const now = host.scrollTop;
    // 位置不是我们刚设的：用户在滚（拖滚动条、翻页、惯性），放开定位并开始跟随。
    if (expectedTop >= 0 && Math.abs(now - expectedTop) > 2) {
      // 定位刚做完、位置正好停在可滚动的最底端：这是内容临时变矮、浏览器把位置钳了回来，
      // 再对齐一次，而不是当成用户滚动把焦点改到别的文件。用户自己拖滚动条不会恰好停在钳位点上。
      const clamped = Math.abs(now - (host.scrollHeight - host.clientHeight)) <= 2 && now < expectedTop;
      if (pinned && clamped && performance.now() - setAt < 400) {
        place();
        return;
      }
      expectedTop = -1;
      armSpy();
    }
    scrollTop = now;
    follow();
  }

  function follow() {
    if (!spying) return;
    const index = blockIndexAt(tops, scrollTop + READ_LINE);
    const row = rows[index];
    if (!row) return;
    onAnchor?.({ path: row.path, offset: Math.max(0, Math.round(scrollTop - tops[index])) });
    if (selectionKey(row) === placed) return;
    placed = selectionKey(row);
    onFocus({ path: row.path, side: row.side });
  }

  function setCollapsed(key: string, value: boolean) {
    const next = new Set(collapsed);
    if (value) next.add(key);
    else next.delete(key);
    collapsed = next;
  }

  function toggle(key: string) {
    const fold = !collapsed.has(key);
    setCollapsed(key, fold);
    // 收起时标题可能粘在顶上，块的开头已经滚过去了：回到块首，后面的文件才不会一下子跳走。
    const index = keys.indexOf(key);
    if (fold && scroller && index >= 0 && tops[index] < scroller.scrollTop) setTop(tops[index]);
  }

  /* 切换「完整文件 / 只看改动」时每个块的高度都会大变：把当前文件钉在视口顶上，重新读完之前
     上方的块变高也不会把人带到别的文件里。 */
  let fullSeen = untrack(() => fullFile);
  $effect(() => {
    const next = fullFile;
    untrack(() => {
      if (next === fullSeen) return;
      fullSeen = next;
      const key = focus ? selectionKey(focus) : null;
      if (!key || !keys.includes(key)) return;
      placed = key;
      spying = false;
      pinned = key;
      pinnedOffset = 0;
      place();
    });
  });

  /** 在本组件里直接去某个文件（结尾卡片、键盘）：先记成已定位，再让外壳同步焦点，不会被反向拉回。 */
  function jumpTo(row: FileRow) {
    const key = selectionKey(row);
    if (collapsed.has(key)) setCollapsed(key, false);
    placed = key;
    spying = false;
    pinned = key;
    pinnedOffset = 0;
    place();
    onFocus({ path: row.path, side: row.side });
  }

  /* ---------- 整列逐处跳转（Alt+↑/↓） ----------
     每个挂载的块报告自己的改动位置（相对差异区顶部）；没挂载或没有改动位置的块按块首算一站。
     落点放在吸顶标题下面，跳完后焦点跟着位置走。 */
  let hunkOffsets = $state.raw<Record<string, number[]>>({});
  function setHunkOffsets(key: string, offsets: number[]) {
    const before = hunkOffsets[key];
    if (before && before.length === offsets.length && before.every((value, index) => value === offsets[index])) return;
    hunkOffsets = { ...hunkOffsets, [key]: offsets };
  }
  /** 当前渲染窗口前后各保留一个文件起点，无需为一次跳转扫描整仓。 */
  function stops(): number[] {
    const host = scroller;
    if (!host) return [];
    const hostTop = host.getBoundingClientRect().top - host.scrollTop;
    const mounted = new Map<string, HTMLElement>();
    for (const node of host.querySelectorAll<HTMLElement>(".multi-file[data-key]")) mounted.set(node.dataset.key ?? "", node);
    const out: number[] = [];
    for (let index = Math.max(0, span.start - 1); index <= Math.min(keys.length - 1, span.end); index++) {
      const key = keys[index];
      const node = mounted.get(key);
      const offsets = hunkOffsets[key];
      const code = node && !collapsed.has(key) ? node.querySelector<HTMLElement>(".diff-scroll") : null;
      if (code && offsets?.length) {
        const box = code.getBoundingClientRect();
        const base = box.height ? box.top - hostTop - HEAD_HEIGHT : tops[index];
        // 第一处与文件导航共用起点，避免按一次「上一处」只往回挪 6px。
        for (const offset of offsets) out.push(Math.max(tops[index], Math.round(base + offset - 6)));
      } else {
        out.push(tops[index]);
      }
    }
    return out;
  }
  function jumpHunk(direction: -1 | 1) {
    const host = scroller;
    if (!host) return;
    const at = host.scrollTop;
    const list = stops();
    const target = direction > 0 ? list.find((top) => top > at + 2) : [...list].reverse().find((top) => top < at - 2);
    if (target === undefined) return;
    pinned = null;
    pinnedOffset = 0;
    spying = true;
    setTop(target);
    follow();
  }
  /** 已经读到最后一个文件、而且它后面没有更多改动：「下一处」不可用。 */
  let atBottom = $derived.by(() => {
    const last = rows.length - 1;
    if (last < 0 || blockIndexAt(tops, scrollTop + READ_LINE) !== last) return false;
    const offsets = hunkOffsets[keys[last]];
    if (!offsets || collapsed.has(keys[last])) return true;
    const inside = scrollTop - tops[last];
    return !offsets.some((offset) => offset - 6 > inside + 2);
  });
  let diffTools = $derived<DiffTools>({
    unified: { reason: null, on: mode === "unified", run: () => setMode("unified") },
    split: { reason: null, on: mode === "split", run: () => setMode("split") },
    wrap: { reason: null, on: codePrefs.diffWrap, run: toggleDiffWrap },
  });
  let hunkReport = $derived<HunkNavReport | null>(
    rows.length === 0
      ? null
      : {
          prevReason: scrollTop <= 1 ? "已经是第一处改动" : null,
          nextReason: atBottom ? "已经是最后一处改动" : null,
          jump: jumpHunk,
          tools: diffTools,
        },
  );
  $effect(() => {
    const report = onHunkNav;
    if (!report) return;
    const nav = hunkReport;
    untrack(() => report(nav));
  });
  $effect(() => {
    const report = onHunkNav;
    if (!report) return;
    return () => untrack(() => report(null));
  });

  /* ---------- 块标题菜单（文件历史、逐行追溯、复制路径、阅读文档） ---------- */
  let menuKey = "";
  let fileMenu = $state<ContextMenuRequest | null>(null);
  function copyFileString(value: string, what: string, isRelative = false): void {
    if (isRelative && onCopyPath) onCopyPath(value);
    else if (onCopyText) onCopyText(value, what);
    else void navigator.clipboard?.writeText(value).catch(() => {});
  }

  function openFileMenu(row: FileRow, loaded: DiffResponse | null, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const inspectGroup: ContextMenuEntry[] = [
      { id: "history", label: "查看文件历史", icon: "history", run: () => onFileHistory(row.path) },
    ];
    if (onBlame) {
      const gone = row.side === "staged" ? row.staged === "deleted" : row.unstaged === "deleted";
      inspectGroup.push({
        id: "blame",
        label: "逐行追溯（Blame）",
        icon: "user",
        disabledReason: gone ? "文件已删除，没有可追溯的当前内容" : undefined,
        run: () => onBlame?.(row.path, null),
      });
    }
    if (onReadDocument && loaded?.document) inspectGroup.push({ id: "read", label: "阅读文档", icon: "eye", run: () => readDocument(loaded, trigger) });
    const rootPath = opened.summary.remotePath ?? opened.summary.path;
    const key = selectionKey(row);
    const isCollapsed = collapsed.has(key);
    const secondaryGroup: ContextMenuEntry[] = [
      ...copyPathEntries({
        onCopyRelative: () => copyFileString(row.path, "相对路径", true),
        onCopyAbsolute: () => copyFileString(repoAbsolutePath(rootPath, row.path), "完整路径"),
        onCopyName: () => copyFileString(splitPath(row.path).name, "文件名"),
      }),
      {
        id: "fold",
        label: isCollapsed ? "展开这个文件" : "收起这个文件",
        icon: isCollapsed ? "chevron-down" : "chevron-up",
        run: () => toggle(key),
      },
    ];
    menuKey = key;
    fileMenu = { ...point, entries: joinMenuGroups(inspectGroup, secondaryGroup), label: `${row.path} 的操作` };
  }

  /* ---------- 连续阅读里的单键操作：J/K 换文件，V 标记已看 ---------- */
  function onStackKey(event: KeyboardEvent) {
    armSpy();
    if (event.defaultPrevented || isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey || isTextEntry(event.target)) return;
    const key = event.key.toLowerCase();
    if (key === "j" || key === "]") {
      if (nav.nextReason === null) {
        event.preventDefault();
        nav.onNext();
      }
    } else if (key === "k" || key === "[") {
      if (nav.prevReason === null) {
        event.preventDefault();
        nav.onPrev();
      }
    } else if (key === "v" && onToggleViewed && focus && !event.shiftKey) {
      event.preventDefault();
      onToggleViewed(focus.path);
    }
  }

  /** 列表末尾的留白：最后一个文件也能滚到顶上读，焦点不会被「滚不上去」拉回前一个文件。 */
  let endSpace = $derived(Math.max(120, viewport - (onHunkNav ? HEAD_HEIGHT + 24 : 140)));
  let viewedCount = $derived(viewed ? rows.filter((row) => viewed.has(row.path)).length : 0);
  let firstUnviewed = $derived(viewed ? (rows.find((row) => !viewed.has(row.path)) ?? null) : null);

  function titleStat(fromRow: LineStat | null | undefined, loaded: DiffResponse | null): LineStat | null {
    if (fromRow) return fromRow;
    if (!loaded) return null;
    if (loaded.binary) return { additions: null, deletions: null, oldSize: loaded.oldSize, newSize: loaded.newSize };
    return { additions: loaded.additions, deletions: loaded.deletions };
  }

  /* ---------- 差异内查找（⌘/Ctrl+F）：作用于焦点文件 ----------
     连续阅读里每个文件是一个嵌入块，查找条放在工具条下面，只把关键词交给焦点文件那一块；
     命中计数与当前位置由那一块回报。滚动到别的文件后，查找跟着新的焦点文件走。 */
  let findOpen = $state(false);
  let findQuery = $state("");
  let findCase = $state(false);
  let findInput = $state<HTMLInputElement | null>(null);
  let findStep = $state(0);
  let findDirection = $state<1 | -1>(1);
  let findResult = $state.raw<{ key: string; total: number; cursor: number } | null>(null);
  const findTarget = $derived(focus ? selectionKey(focus) : "");
  const findIssue = $derived.by(() => {
    if (!findOpen || !findTarget) return "";
    if (collapsed.has(findTarget)) return "文件已收起";
    if (rows[nav.index]?.unmerged) return "文件有冲突";
    if (errors[findTarget] && !diffs[findTarget]) return "未能读取";
    if (!diffs[findTarget] || settled.get(findTarget) !== round) return "正在读取";
    if (diffs[findTarget].binary) return "二进制文件";
    return "";
  });
  const findCount = $derived(!findIssue && findResult?.key === findTarget ? findResult : { total: 0, cursor: -1 });
  let findSignal = $derived(
    findQuery ? { query: findQuery, step: findStep, direction: findDirection, caseSensitive: findCase } : null,
  );

  function openFind() {
    const seed = findSeed(selectedText(scroller));
    if (seed) findQuery = seed;
    if (findTarget && collapsed.has(findTarget)) setCollapsed(findTarget, false);
    findOpen = true;
    void tick().then(() => {
      findInput?.focus();
      findInput?.select();
    });
  }

  function closeFind() {
    findOpen = false;
    findResult = null;
    scroller?.focus({ preventScroll: true });
  }

  function stepFind(direction: 1 | -1) {
    if (findCount.total === 0) return;
    // 跳到命中行是程序滚动：不让焦点因此换到上一个文件（查找会跟着换走）。
    spying = false;
    findDirection = direction;
    findStep += 1;
  }

  // 输入关键词时焦点文件会自动定位到第一处：同样不算用户滚动。
  $effect(() => {
    void findQuery;
    void findCase;
    untrack(() => {
      spying = false;
    });
  });

  /**
   * 差异内查找按「查找」命令当前生效的绑定匹配（与按钮提示一致）：改绑后新键生效、旧键不再拦截；
   * 清除绑定后这里也不再用键打开。非拉丁布局下按物理字母键兜底。
   */
  function isFindKey(event: KeyboardEvent): boolean {
    const binding = effectiveBinding("view.find");
    if (!binding) return false;
    const pressed = keyEventToBinding(event);
    if (pressed.ok && pressed.binding === binding) return true;
    const letter = /^Key([A-Z])$/.exec(event.code ?? "")?.[1];
    if (!letter || /^[a-z]$/i.test(event.key)) return false;
    const fallback = keyEventToBinding({ key: letter.toLowerCase(), code: event.code, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey });
    return fallback.ok && fallback.binding === binding;
  }

  function onFindKey(event: KeyboardEvent) {
    if (!findable || event.defaultPrevented || isImeComposing(event)) return;
    if (findOpen && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) closeFind();
      return;
    }
    if (!isFindKey(event)) return;
    const target = event.target as HTMLElement | null;
    // 意见编辑器等文本控件里不拦：那里的 ⌘F 属于控件本身。
    if (target && target !== findInput && target.closest("textarea, [contenteditable='true']")) return;
    event.preventDefault();
    event.stopPropagation();
    openFind();
  }

  let displayRound = untrack(() => round);
  $effect.pre(() => {
    const next = round;
    const visible = active;
    const liveKeys = keys;
    untrack(() => {
      if (next !== displayRound || !visible || !liveKeys.includes(menuKey)) fileMenu = null;
      const changed = next.repo !== displayRound.repo || next.scope !== displayRound.scope;
      if (changed || next.algorithm !== displayRound.algorithm || next.context !== displayRound.context) {
        diffs = {};
        errors = {};
        hunkOffsets = {};
        findResult = null;
      }
      if (changed) {
        collapsed = new Set();
        tracks = {};
        heights = {};
        setSharedX(0);
        findOpen = false;
        findQuery = "";
        placed = null;
        placedNonce = focusNonce;
      }
      displayRound = next;
    });
  });

  let moreMenu = $state<ContextMenuRequest | null>(null);
  let moreButton = $state<HTMLButtonElement | null>(null);
  let moreClosedAt = -Infinity;
  function openMore() {
    if (moreMenu || performance.now() - moreClosedAt < 250) return;
    const rect = moreButton?.getBoundingClientRect();
    moreMenu = {
      x: rect ? rect.right - 232 : 0,
      y: rect ? rect.bottom + 4 : 0,
      label: "更多差异工具",
      entries: joinMenuGroups(
        diffDisplayEntries(diffTools),
        [
          { id: "full-file", label: "完整文件", icon: "file", checked: fullFile, title: "把整份文件都显示出来，改动仍高亮", run: () => onFullFile(!fullFile) },
          { id: "fold-all", label: allCollapsed ? "全部展开" : "全部收起", icon: "list", run: () => (collapsed = allCollapsed ? new Set() : new Set(keys)) },
        ],
        readingEntries?.() ?? [],
      ),
    };
  }

  /** 块标题的阅读入口：只对带文档来源的差异（Markdown）执行，来源原样交给阅读窗口。 */
  function readDocument(diff: DiffResponse, trigger: HTMLElement | null): void {
    const sources = diff.document;
    if (!sources || !onReadDocument) return;
    onReadDocument(sources, sources.new ? "new" : "old", trigger);
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="diff dense multi-stack" aria-label="多文件差异" tabindex="-1" onkeydown={onFindKey}>
  <div class="diff-toolbar">
    <div class="diff-toolbar-group context">
      <FileNav {nav} />
      <div class="diff-file">
        <Icon name="layers" size={15} />
        <strong class="multi-stack-count" title={summary}>{summary}</strong>
      </div>
    </div>
    {#if !readOnly && showBatchActions && (stageCount || unstageCount || discardCount)}
      <div class="diff-toolbar-group multi-batch">
        <FileBatchActions
          {stageCount} {unstageCount} {discardCount} {conflictCount}
          {disabled} {onStage} {onUnstage} {onDiscard}
        />
      </div>
    {/if}
    <div class="diff-toolbar-group">
      {#if onHunkNav}
        <div class="file-nav" role="group" aria-label="跨文件切换改动">
          <!-- 走到头时保持可聚焦并 aria-disabled：原因在悬停与键盘聚焦时由提示浮层说明（R18）。 -->
          <button
            type="button"
            class="icon-btn sm"
            aria-label="上一处改动"
            aria-disabled={hunkReport?.prevReason ? "true" : undefined}
            use:tooltip={hunkReport?.prevReason || { text: "上一处改动", shortcut: "diff.hunk.prev" }}
            onclick={() => {
              if (!hunkReport?.prevReason) jumpHunk(-1);
            }}
          >
            <Icon name="chevron-up" size={15} />
          </button>
          <button
            type="button"
            class="icon-btn sm"
            aria-label="下一处改动"
            aria-disabled={hunkReport?.nextReason ? "true" : undefined}
            use:tooltip={hunkReport?.nextReason || { text: "下一处改动，跨文件连续往下", shortcut: "diff.hunk.next" }}
            onclick={() => {
              if (!hunkReport?.nextReason) jumpHunk(1);
            }}
          >
            <Icon name="chevron-down" size={15} />
          </button>
        </div>
      {/if}
      {#if fullFile}
        <button type="button" class="diff-ws-note diff-ws-note-btn" data-diff-full title="当前显示整份文件，改动仍高亮；点击恢复只看改动部分" onclick={() => onFullFile(false)}>完整文件</button>
      {/if}
      {#if findable}
        <button type="button" class="icon-btn sm diff-find-btn" aria-label="在差异中查找" aria-pressed={findOpen} title={withKeys("在当前文件的差异里查找", "view.find")} onclick={() => (findOpen ? closeFind() : openFind())}>
          <Icon name="search" size={14} />
        </button>
      {/if}
      <button type="button" class="icon-btn sm diff-more-btn" aria-label="更多差异工具" aria-haspopup="menu" aria-expanded={moreMenu !== null}
        title="布局、换行、完整文件与展开收起" bind:this={moreButton} onclick={openMore}>
        <Icon name="more" size={15} />
      </button>
      {#if onClear}
        <button type="button" class="icon-btn sm" aria-label="退出多选" title="退出多选，回到当前文件（Esc）" onclick={onClear}>
          <Icon name="x" size={14} />
        </button>
      {/if}
    </div>
  </div>
  {#if findable && findOpen}
    <div class="file-findbar diff-findbar" role="search" aria-label="在差异中查找">
      <div class="field sm">
        <Icon name="search" size={13} />
        <input
          bind:this={findInput}
          aria-label="差异内查找关键词"
          placeholder={focus ? `在 ${splitPath(focus.path).name} 中查找` : "在差异中查找"}
          title="只在当前文件已读到的差异行里查找（含上下文）"
          autocomplete="off"
          spellcheck="false"
          bind:value={findQuery}
          onkeydown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) closeFind();
            } else if (event.key === "Enter") {
              event.preventDefault();
              stepFind(event.shiftKey ? -1 : 1);
            }
          }}
        />
        {#if findQuery}
          <button
            type="button"
            class="field-clear"
            aria-label="清除查找关键词"
            title="清除"
            onclick={() => {
              findQuery = "";
              findInput?.focus();
            }}
          ><Icon name="x" size={11} /></button>
          <span class="find-count" class:none={findCount.total === 0} role="status">
            {findIssue || (findCount.total === 0 ? "没有匹配" : `${findCount.cursor >= 0 ? `${findCount.cursor + 1}/` : ""}${findCount.total} 行`)}
          </span>
        {/if}
      </div>
      <button
        type="button"
        class="icon-btn sm diff-find-case"
        aria-pressed={findCase}
        aria-label="区分大小写"
        title="区分大小写"
        onclick={() => (findCase = !findCase)}
      >Aa</button>
      <button type="button" class="icon-btn sm" aria-label="上一处匹配" title="上一处（Shift Enter）" disabled={findCount.total === 0} onclick={() => stepFind(-1)}>
        <Icon name="chevron-up" size={14} />
      </button>
      <button type="button" class="icon-btn sm" aria-label="下一处匹配" title="下一处（Enter）" disabled={findCount.total === 0} onclick={() => stepFind(1)}>
        <Icon name="chevron-down" size={14} />
      </button>
      <button type="button" class="icon-btn sm" aria-label="关闭差异内查找" title="关闭（Esc）" onclick={closeFind}>
        <Icon name="x" size={14} />
      </button>
    </div>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="multi-stack-scroll"
    bind:this={scroller}
    bind:clientHeight={viewport}
    role="region"
    aria-label="多文件差异列表"
    tabindex="0"
    onscroll={(event) => onScroll(event.currentTarget)}
    onwheel={armSpy}
    onpointerdown={armSpy}
    onfocusin={(event) => {
      if (event.target instanceof HTMLElement && event.target.closest(".diff-inline-comment")) armSpy();
    }}
    ontouchstart={armSpy}
    onkeydown={onStackKey}
  >
    <div class="multi-stack-list" style={`padding-top:${span.before}px;padding-bottom:${span.after}px;min-height:${listHeight}px`}>
      {#each shown as row (selectionKey(row))}
        {@const key = selectionKey(row)}
        {@const expanded = !collapsed.has(key)}
        {@const parts = splitPath(row.path)}
        {@const mark = rowMark(row)}
        {@const loaded = diffs[key] ?? null}
        {@const reloading = loaded !== null && settled.get(key) !== round}
        {@const stat = row.side === "staged" ? row.stagedLines : row.unstagedLines}
        <article class="multi-file" aria-busy={reloading ? "true" : undefined} class:expanded class:focused={focus?.path === row.path && focus.side === row.side} style:min-height={expanded && !loaded && !errors[key] && heights[key] ? `${heights[key]}px` : undefined} data-key={key} data-path={row.path} use:measured>
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="multi-file-head"
            oncontextmenu={(event) => {
              event.preventDefault();
              openFileMenu(row, reloading ? null : loaded, { x: event.clientX, y: event.clientY }, event.currentTarget as HTMLElement);
            }}
          >
            <button type="button" class="multi-file-toggle" aria-label={`${expanded ? "收起" : "展开"} ${row.path}`} aria-expanded={expanded} title={`${row.path}（点击${expanded ? "收起" : "展开"}，右键更多操作）`} onclick={() => toggle(key)}>
              <Icon name="chevron-right" size={13} class={expanded ? "multi-file-caret open" : "multi-file-caret"} />
              <span class={`st ${mark.tone}`}>{mark.letter}</span>
              <span class="multi-file-name"><strong>{parts.name}</strong>{#if parts.dir}<small>{parts.dir}</small>{/if}</span>
              {#if !readOnly || row.unmerged}<span class="diff-side task" class:staged={row.side === "staged"}>{row.unmerged ? "冲突" : row.side === "staged" ? "已暂存" : "未暂存"}</span>{/if}
              <LineCounts stat={titleStat(stat, loaded)} />
            </button>
            {#if onReadDocument && !reloading && loaded?.document}
              <!-- 嵌入块不画工具条：阅读入口就放在块标题这一行，长文档不必先切回单文件视图。 -->
              <button
                type="button"
                class="icon-btn sm"
                aria-label={`阅读 ${row.path} 的文档`}
                title={loaded.document?.new ? "按版本阅读这个文档（改动后）" : "按版本阅读这个文档（改动前）"}
                onclick={(event) => readDocument(loaded, event.currentTarget as HTMLElement)}
              ><Icon name="eye" size={13} /></button>
            {/if}
            <button
              type="button"
              class="icon-btn sm multi-file-more"
              aria-label={`${row.path} 的更多操作`}
              aria-haspopup="menu"
              title="文件历史、逐行追溯、复制路径…"
              onclick={(event) => {
                const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
                openFileMenu(row, reloading ? null : loaded, { x: rect.left, y: rect.bottom + 4 }, event.currentTarget as HTMLElement);
              }}
            ><Icon name="more" size={14} /></button>
            {#if onToggleViewed}
              {@const seen = viewed?.has(row.path) ?? false}
              <label class="viewed-check" class:on={seen} class:busy={viewBusy === row.path} title={viewBusy === row.path ? "正在确认整份文件快照……" : seen ? `取消已看：这个文件重新展开（V${toggleKeys}）` : `标记已看：确认当前快照后折叠，跳到下一个未看文件（V${toggleKeys}）`}>
                <input
                  type="checkbox"
                  checked={seen}
                  disabled={viewBusy === row.path}
                  title={viewBusy === row.path ? "正在确认整份文件快照……" : seen ? "取消已看" : "标记已看"}
                  aria-label={`已看 ${row.path}`}
                  onchange={(event) => {
                    // 勾选状态以审阅记录为准：确认失败时不能停在「已勾」。
                    (event.currentTarget as HTMLInputElement).checked = seen;
                    onToggleViewed?.(row.path);
                  }}
                />
                <span>{seen ? "已看" : "标记已看"}</span>
              </label>
            {/if}
          </div>
          {#if expanded}
            {#if readOnly && loaded?.truncated}
              <!-- 截断就如实说截断：不把只读到的一部分当成完整净差异。 -->
              <p class="task-diff-note" role="note">{loaded.summary || "这条净差异超过预览上限，只读到一部分。"}</p>
            {/if}
            <div class="multi-file-diff">
              <DiffView onGeneration={onStale}
                embedded
                scrollHost={scroller}
                layout={mode}
                wrap={codePrefs.diffWrap}
                {sharedX}
                onTrack={(reach) => setTrack(key, reach)}
                selection={{ path: row.path, side: row.side }}
                diff={loaded}
                error={errors[key] ?? null}
                loading={!row.unmerged && !loaded && !errors[key]}
                conflicted={row.unmerged}
                onResolve={onResolve ? () => onResolve(row.path) : undefined}
                disabled={disabled || reloading}
                {readOnly}
                {fullFile}
                onFullFile={onFullFile}
                onStageHunk={(hunk) => {
                  if (!loaded || disabled || readOnly || settled.get(key) !== round || diffs[key] !== loaded) return;
                  onStageHunk({ path: row.path, side: row.side }, loaded, hunk);
                }}
                onLoadMore={() => void loadMore(row)}
                onRetry={errors[key] ? () => retry(row) : undefined}
                onFileHistory={onFileHistory}
                onBlame={onBlame}
                {onCopyText}
                onHunkOffsets={onHunkNav ? (offsets) => setHunkOffsets(key, offsets) : undefined}
                find={findable && findOpen && findTarget === key ? findSignal : null}
                onFindCount={findable && findOpen && findTarget === key ? (total, cursor) => (findResult = { key, total, cursor }) : undefined}
                {comments}
                {onCommentLine}
                inlineComment={inlineComment?.path === row.path ? inlineComment : null}
                inlinePanel={inlineComment?.path === row.path ? inlinePanel : undefined}
                onInlinePlaced={inlineComment?.path === row.path ? (placed) => (childPlaced = placed) : undefined}
              />
            </div>
          {/if}
        </article>
      {/each}
    </div>
    {#if rows.length > 1}
      <div class="multi-stack-end" style={`min-height:${endSpace}px`}>
        <div class="multi-stack-end-card" role="status">
          <span class="multi-stack-end-icon"><Icon name={viewed && viewedCount >= rows.length ? "check-circle" : "layers"} size={16} /></span>
          <div class="multi-stack-end-copy">
            <strong>已到最后一个文件</strong>
            <span>{`${rows.length} 个文件`}{viewed ? ` · 已看 ${viewedCount}/${rows.length}` : ""}{" · "}<kbd>J</kbd> / <kbd>K</kbd> 切换文件{#if onToggleViewed}{"，"}<kbd>V</kbd> 标记已看{/if}</span>
          </div>
          {#if firstUnviewed}
            <button type="button" class="btn btn-secondary btn-sm" title={firstUnviewed.path} onclick={() => firstUnviewed && jumpTo(firstUnviewed)}>
              <Icon name="arrow-up" size={13} />去第一个未看文件
            </button>
          {:else}
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => rows[0] && jumpTo(rows[0])}>
              <Icon name="arrow-up" size={13} />回到第一个文件
            </button>
          {/if}
        </div>
      </div>
    {/if}
  </div>
  {#if moreMenu}
    <ContextMenu request={moreMenu} returnFocus={moreButton} onClose={() => { moreMenu = null; moreClosedAt = performance.now(); }} />
  {/if}
  {#if fileMenu}
    <ContextMenu request={fileMenu} onClose={() => (fileMenu = null)} />
  {/if}
  {#if maxScroll > 0}
    <!-- 整列唯一的横向滚动条：固定在差异区底部，不随块滚走。 -->
    <div
      class="stack-hbar"
      aria-hidden="true"
      tabindex="-1"
      bind:this={hbar}
      bind:clientWidth={hbarView}
      onscroll={(event) => setSharedX(event.currentTarget.scrollLeft)}
    ><div style={`width:${hbarView + maxScroll}px`}></div></div>
  {/if}
</section>

<style>
  .multi-stack-count,
  .multi-stack-end-copy,
  .find-count,
  .multi-file-toggle :global(.diff-stats),
  .multi-file-toggle :global(.diff-stats span) {
    font-variant-numeric: tabular-nums;
  }

  .multi-file-head {
    padding: 0 var(--space-8) 0 var(--space-6);
  }

  .multi-file:not(.expanded) .multi-file-head {
    background: var(--surface);
  }

  .multi-file.expanded .multi-file-head {
    box-shadow: 0 1px 0 var(--border);
  }

  .multi-file-toggle {
    transition: background var(--duration-fast) var(--ease);
  }

  .multi-file-toggle:hover :global(.multi-file-caret) {
    color: var(--fg);
  }

  .multi-file-toggle:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .viewed-check:has(input:focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
    border-radius: var(--radius-xs);
  }
</style>
