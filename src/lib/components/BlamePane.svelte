<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { api } from "../api";
  import { formatShortcutLabel } from "../shortcut-bindings.svelte";
  import { codePrefs, codeRowHeight } from "../code-prefs.svelte";
  import {
    blameAuthors,
    blameGroups,
    changeExcerpt,
    commitHeat,
    displayColumns,
    fullDate,
    initialOf,
    lineOwners,
    linesFromCommit,
    nameHue,
    originalLine,
    readBlameOptions,
    relativeTime,
    saveBlameOptions,
    type BlameGroup,
  } from "../blame";
  import { normalizeError } from "../errors";
  import { selectionLines } from "../find-seed";
  import { joinMenuGroups } from "../menu-helpers";
  import { portal } from "../portal";
  import { createHighlight } from "../syntax/highlight.svelte";
  import { effectiveLanguage } from "../syntax/prefs.svelte";
  import { lineSegments } from "../syntax/segments";
  import type { AutolinkRule, BlameCommit, BlameOptions, BlameView, DiffLine, DiffResponse } from "../types";
  import { splitPath } from "../ui";
  import AutolinkText from "./AutolinkText.svelte";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import EmptyState from "./EmptyState.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 逐行追溯面板：直接盖在当前视图的内容区上（差异、审查、历史、文件），不开弹窗。
   *
   * 左侧一栏按「连续同一提交」分段：每段的作者、时间与提交说明吸在段顶，段再长也始终看得见是谁写的；
   * 段左缘的色条按提交新旧着色。悬停或点开段标题看提交卡片：完整说明、这次在这个文件里改了什么、
   * 以及「追溯此前版本」——在父提交的版本上继续追，顶部留着来路，随时退回。
   * 只读：不改 HEAD、索引或工作区。选项对应 git blame 的 -w、-M -C 与仓库的忽略提交清单。
   */
  interface Props {
    repository: string;
    path: string;
    /** null 追溯工作区当前内容；完整提交号追溯那个版本。 */
    revision: string | null;
    /** 打开时定位的行（1 起算）。 */
    line?: number | null;
    /** 版本说明（「提交 1a2b3c4」「父提交 …」）；不传时按 revision 推断。 */
    versionLabel?: string | null;
    generation: number;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    /** 不传时不显示关闭按钮，Esc 也不关闭（由外层开关）。 */
    onClose?: () => void;
    onOpenCommit?: (oid: string) => void;
    onCopy?: (text: string, label: string) => void;
    onFileHistory?: (path: string) => void;
    /** R5 查看选中行历史（git log -L）。 */
    onLineHistory?: (path: string, startLine: number, endLine: number, rev: string | null) => void;
    /** 嵌在文件视图里：外层已经有文件标题，这里不再重复路径。 */
    embedded?: boolean;
    /** R5：提交说明自动链接规则（按仓库配置，只读外链渲染）。 */
    autolinkRules?: readonly AutolinkRule[];
  }

  let {
    repository,
    path,
    revision,
    line = null,
    versionLabel = null,
    generation,
    nextId,
    onGeneration,
    onClose,
    onOpenCommit,
    onCopy,
    onFileHistory,
    onLineHistory,
    embedded = false,
    autolinkRules = [],
  }: Props = $props();

  let rowHeight = $derived(codeRowHeight(codePrefs.fontSize));
  const OVERSCAN = 24;
  const INFO_WIDTH = 248;
  const NO_WIDTH = 56;
  const GUTTER = INFO_WIDTH + NO_WIDTH;

  /* ---------- 追溯层级：每次「追溯此前版本」压一层，顶部的来路可以点回去 ---------- */
  interface Level {
    revision: string | null;
    path: string;
    line: number | null;
    label: string;
    /** 离开这一层时的滚动位置与当前行，退回来时原样恢复。 */
    scrollTop: number | null;
    cursor: number | null;
  }

  function rootLevel(): Level {
    return {
      revision,
      path,
      line,
      label: versionLabel ?? (revision ? `提交 ${revision.slice(0, 7)}` : "工作区"),
      scrollTop: null,
      cursor: null,
    };
  }

  let stack = $state.raw<Level[]>(untrack(() => [rootLevel()]));
  let level = $derived(stack[stack.length - 1]);

  // 外层换了文件、版本或目标行：重新从这一层开始。
  let rootKey = untrack(() => `${repository}\0${path}\0${revision}\0${line}`);
  $effect(() => {
    const key = `${repository}\0${path}\0${revision}\0${line}`;
    untrack(() => {
      if (key === rootKey) return;
      rootKey = key;
      closeCard();
      stack = [rootLevel()];
    });
  });

  /* ---------- 读取 ---------- */
  let options = $state.raw<BlameOptions>(readBlameOptions());
  let view = $state.raw<BlameView | null>(null);
  let failure = $state<{ message: string; code: string } | null>(null);
  let loading = $state(true);
  let serial = 0;
  let destroyed = false;

  async function load(at: number) {
    const ticket = ++serial;
    const target = level;
    const wanted = options;
    loading = true;
    failure = null;
    try {
      const result = await api.blameView(repository, target.path, target.revision, at, nextId(), wanted);
      if (destroyed || ticket !== serial) return;
      view = result;
      void tick().then(() => restore(target));
    } catch (error) {
      if (destroyed || ticket !== serial) return;
      const normalized = normalizeError(error);
      if (normalized.code === "stale" && normalized.generation !== undefined && normalized.generation !== at) {
        onGeneration(normalized.generation);
        void load(normalized.generation);
        return;
      }
      view = null;
      failure = { message: normalized.message, code: normalized.code };
    } finally {
      if (!destroyed && ticket === serial) loading = false;
    }
  }

  $effect(() => {
    void level;
    void options;
    untrack(() => void load(generation));
  });

  onDestroy(() => {
    destroyed = true;
    clearTimeout(hoverTimer);
    clearTimeout(leaveTimer);
  });

  /* ---------- 派生数据 ---------- */
  let text = $derived(view?.text ?? []);
  let total = $derived(text.length);
  let blame = $derived(view?.blame ?? null);
  let commits = $derived(blame?.commits ?? []);
  let groups = $derived(blameGroups(blame));
  let owner = $derived(lineOwners(groups, total));
  let heat = $derived(commitHeat(commits));
  let authors = $derived(blameAuthors(blame));
  /** 真正出现在这份文件里的提交数（结果里可能带着没有行归属的提交）。 */
  let commitCount = $derived.by(() => {
    if (!blame) return 0;
    const used = new Set<number>();
    for (const range of blame.ranges) if (!blame.commits[range.commit]?.uncommitted) used.add(range.commit);
    return used.size;
  });
  let uncommittedLines = $derived.by(() => {
    if (!blame) return 0;
    return blame.ranges.reduce((sum, range) => (blame.commits[range.commit]?.uncommitted ? sum + range.count : sum), 0);
  });
  let newest = $derived(commits.reduce((best, commit) => (!commit.uncommitted && commit.authorTime > best ? commit.authorTime : best), 0));
  let oldest = $derived(
    commits.reduce((best, commit) => (!commit.uncommitted && commit.authorTime > 0 && (best === 0 || commit.authorTime < best) ? commit.authorTime : best), 0),
  );
  let widest = $derived(text.reduce((max, item) => Math.max(max, displayColumns(item.length > 2000 ? item.slice(0, 2000) : item)), 0));

  let language = $derived(view ? effectiveLanguage(level.path) : null);
  const syntax = createHighlight(() => ({ lang: language, lines: text }));

  /* ---------- 虚拟滚动 ---------- */
  let scroller = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewport = $state(0);
  let first = $derived(Math.max(1, Math.floor(scrollTop / rowHeight) + 1 - OVERSCAN));
  let last = $derived(Math.min(total, Math.ceil((scrollTop + Math.max(viewport, 400)) / rowHeight) + OVERSCAN));
  let rowsShown = $derived.by(() => {
    const out: number[] = [];
    for (let no = first; no <= last; no += 1) out.push(no);
    return out;
  });
  let groupsShown = $derived.by(() => {
    if (total === 0 || groups.length === 0) return [] as { group: BlameGroup; index: number }[];
    const from = Math.max(0, owner[first] ?? 0);
    const to = Math.max(from, owner[last] ?? groups.length - 1);
    const out: { group: BlameGroup; index: number }[] = [];
    for (let index = from; index <= to && index < groups.length; index += 1) out.push({ group: groups[index], index });
    return out;
  });

  /* ---------- 当前行与同提交高亮 ---------- */
  let cursor = $state<number | null>(null);
  let rangeAnchor = $state<number | null>(null);
  let hoverCommit = $state<number | null>(null);
  let cursorGroup = $derived(cursor !== null ? (owner[cursor] ?? -1) : -1);
  let cursorCommit = $derived(cursorGroup >= 0 ? groups[cursorGroup].commit : null);
  let focusCommit = $derived(hoverCommit ?? cursorCommit);
  let current = $derived(cursorCommit !== null ? (commits[cursorCommit] ?? null) : null);
  let selectedRange = $derived.by<{ start: number; end: number } | null>(() => {
    if (cursor === null) return null;
    if (rangeAnchor === null) return { start: cursor, end: cursor };
    return { start: Math.min(rangeAnchor, cursor), end: Math.max(rangeAnchor, cursor) };
  });

  export function location() {
    const top = Math.floor((scroller?.scrollTop ?? scrollTop) / rowHeight);
    const line = cursor ?? (top > 0 ? top + 1 : level.line);
    return { path: level.path, revision: level.revision, label: level.label, line };
  }

  function restore(target: Level) {
    const host = scroller;
    if (!host || target !== level) return;
    if (target.scrollTop !== null) {
      host.scrollTop = target.scrollTop;
      scrollTop = host.scrollTop;
      cursor = target.cursor !== null && target.cursor <= total ? target.cursor : null;
      return;
    }
    const at = target.line !== null && target.line >= 1 ? Math.min(target.line, total) : null;
    cursor = at;
    if (at !== null) reveal(at, "center");
    else {
      host.scrollTop = 0;
      scrollTop = 0;
    }
  }

  /** 把一行滚进视野：center 放到上部三分之一处（打开、跳段），nearest 只在出界时挪一点（方向键）。 */
  function reveal(no: number, how: "center" | "nearest") {
    const host = scroller;
    if (!host) return;
    const top = (no - 1) * rowHeight;
    const height = host.clientHeight;
    if (how === "center") host.scrollTop = Math.max(0, top - Math.floor(height / 3));
    else if (top < host.scrollTop + rowHeight) host.scrollTop = Math.max(0, top - rowHeight);
    else if (top + rowHeight > host.scrollTop + height - rowHeight) host.scrollTop = top + 2 * rowHeight - height;
    scrollTop = host.scrollTop;
  }

  function moveCursor(next: number) {
    if (total === 0) return;
    cursor = Math.max(1, Math.min(total, next));
    reveal(cursor, "nearest");
  }

  /** 上一段 / 下一段不同的提交。 */
  function stepGroup(direction: 1 | -1) {
    if (groups.length === 0) return;
    const host = scroller;
    const from = cursor ?? (host ? Math.floor(host.scrollTop / rowHeight) + 1 : 1);
    const at = owner[from] ?? -1;
    const next = at < 0 ? (direction > 0 ? 0 : groups.length - 1) : cursor === null && direction > 0 ? at + 1 : at + direction;
    if (next < 0 || next >= groups.length) return;
    cursor = groups[next].start;
    reveal(cursor, "center");
  }
  let canPrev = $derived(groups.length > 1 && cursorGroup !== 0);
  let canNext = $derived(groups.length > 1 && cursorGroup < groups.length - 1);

  /* ---------- 追溯此前版本 ---------- */
  function priorReason(commit: BlameCommit | null): string | null {
    if (!commit) return "先选中一行";
    if (commit.uncommitted) return "这些行还没有提交，提交后才能往前追溯";
    if (commit.boundary && !commit.previousOid) return "已到本地历史的边界（浅克隆），更早的提交不在本地";
    if (!commit.previousOid) return "这个文件是在这次提交里新建的，没有更早的版本";
    return null;
  }

  function goPrior(no: number) {
    if (!blame) return;
    const at = owner[no] ?? -1;
    if (at < 0) return;
    const commit = commits[groups[at].commit];
    if (!commit || priorReason(commit) !== null || !commit.previousOid) return;
    closeCard();
    const here: Level = { ...level, scrollTop: scroller?.scrollTop ?? 0, cursor: no };
    stack = [
      ...stack.slice(0, -1),
      here,
      {
        revision: commit.previousOid,
        path: commit.previousFile ?? level.path,
        line: originalLine(blame, no),
        label: `${commit.oid.slice(0, 7)} 之前`,
        scrollTop: null,
        cursor: null,
      },
    ];
  }

  function backTo(index: number) {
    if (index < 0 || index >= stack.length - 1) return;
    closeCard();
    stack = stack.slice(0, index + 1);
  }

  /* ---------- 提交卡片 ---------- */
  interface Card {
    commit: number;
    line: number;
    /** 定位依据：段标题或状态栏按钮的屏幕矩形。 */
    rect: { left: number; top: number; right: number; bottom: number };
    pinned: boolean;
  }
  let card = $state<Card | null>(null);
  let cardNode = $state<HTMLDivElement | null>(null);
  let cardPos = $state<{ left: number; top: number } | null>(null);
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  let cardReturn: HTMLElement | null = null;
  let cardSerial = 0;

  function rectOf(node: HTMLElement) {
    const rect = node.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  }

  function openCard(commit: number, no: number, anchor: HTMLElement, pinned: boolean) {
    clearTimeout(hoverTimer);
    clearTimeout(leaveTimer);
    if (pinned) cardReturn = anchor;
    const token = ++cardSerial;
    card = { commit, line: no, rect: rectOf(anchor), pinned };
    cardPos = null;
    void loadCardData(commit);
    void tick().then(() => {
      placeCard();
      if (pinned && cardSerial === token && card?.pinned) cardNode?.focus({ preventScroll: true });
    });
  }

  function closeCard(refocus = false) {
    clearTimeout(hoverTimer);
    clearTimeout(leaveTimer);
    cardSerial += 1;
    const back = card?.pinned ? cardReturn : null;
    card = null;
    cardPos = null;
    cardReturn = null;
    if (refocus) (back?.isConnected && back.tabIndex >= 0 ? back : scroller)?.focus({ preventScroll: true });
  }

  function hoverLabel(commit: number, no: number, anchor: HTMLElement) {
    clearTimeout(leaveTimer);
    if (card?.pinned) return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => openCard(commit, no, anchor, false), card ? 80 : 450);
  }

  function leaveLabel() {
    clearTimeout(hoverTimer);
    if (!card || card.pinned) return;
    leaveTimer = setTimeout(() => {
      if (card && !card.pinned) closeCard();
    }, 220);
  }

  function placeCard() {
    const node = cardNode;
    const at = card;
    if (!node || !at) return;
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    const gap = 8;
    const maxLeft = window.innerWidth - width - 12;
    let left = at.rect.right + gap;
    if (left > maxLeft) left = Math.max(12, at.rect.left - width - gap);
    let top = at.rect.top - 6;
    if (top + height > window.innerHeight - 12) top = Math.max(12, window.innerHeight - height - 12);
    cardPos = { left: Math.round(left), top: Math.round(top) };
  }

  // 固定的卡片在点外面时收起；悬停卡片靠移出收起。
  $effect(() => {
    if (!card?.pinned) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (cardNode?.contains(target)) return;
      if ((target as HTMLElement | null)?.closest?.(".blame-label, .blame-foot-copy")) return;
      closeCard();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  });

  // 提交说明正文与「这次改了什么」按提交缓存：同一面板里来回悬停不重复读取。
  let details = $state.raw<Record<string, { body: string } | { error: string }>>({});
  let changes = $state.raw<Record<string, { diff: DiffResponse } | { error: string }>>({});
  const pendingReads = new Set<string>();

  async function readCardWithStaleRetry<T>(
    initialGen: number,
    request: (gen: number) => Promise<T>,
  ): Promise<T> {
    try {
      return await request(initialGen);
    } catch (error) {
      const normalized = normalizeError(error);
      if (normalized.code !== "stale" || normalized.generation === undefined || normalized.generation === initialGen) {
        throw error;
      }
      onGeneration(normalized.generation);
      return await request(normalized.generation);
    }
  }

  function loadCardData(index: number) {
    const commit = commits[index];
    if (!commit || commit.uncommitted) return;
    const oid = commit.oid;
    const file = commit.previousPath ?? level.path;
    const changeKey = `${oid}\0${file}`;
    const at = generation;
    const existingDetail = details[oid];
    if ((!existingDetail || "error" in existingDetail) && !pendingReads.has(oid)) {
      pendingReads.add(oid);
      void readCardWithStaleRetry(at, (gen) => api.commitDetail(repository, oid, null, gen, nextId()))
        .then((result) => {
          if (!destroyed) details = { ...details, [oid]: { body: result.body } };
        })
        .catch((error) => {
          if (!destroyed) details = { ...details, [oid]: { error: normalizeError(error).message } };
        })
        .finally(() => {
          pendingReads.delete(oid);
          void tick().then(placeCard);
        });
    }
    const existingChange = changes[changeKey];
    if ((!existingChange || "error" in existingChange) && !pendingReads.has(changeKey)) {
      pendingReads.add(changeKey);
      void readCardWithStaleRetry(at, (gen) => api.commitFileDiff(repository, oid, null, file, gen, nextId(), 0, 0, 3))
        .then((result) => {
          if (!destroyed) changes = { ...changes, [changeKey]: { diff: result } };
        })
        .catch((error) => {
          if (!destroyed) changes = { ...changes, [changeKey]: { error: normalizeError(error).message } };
        })
        .finally(() => {
          pendingReads.delete(changeKey);
          void tick().then(placeCard);
        });
    }
  }

  let cardCommit = $derived(card ? (commits[card.commit] ?? null) : null);
  let cardDetail = $derived(cardCommit ? (details[cardCommit.oid] ?? null) : null);
  let cardChange = $derived.by(() => {
    if (!card || !cardCommit || cardCommit.uncommitted) return null;
    return changes[`${cardCommit.oid}\0${cardCommit.previousPath ?? level.path}`] ?? null;
  });
  let cardOrigLine = $derived(card && blame ? originalLine(blame, card.line) : null);
  let cardExcerpt = $derived.by<DiffLine[] | null>(() => {
    if (!cardChange || !("diff" in cardChange) || cardOrigLine === null) return null;
    return changeExcerpt(cardChange.diff, cardOrigLine);
  });
  let cardBody = $derived.by(() => {
    if (!cardDetail || !("body" in cardDetail)) return "";
    const body = cardDetail.body.trim();
    // 正文第一行通常就是标题：去掉重复的那一行。
    const summary = cardCommit?.summary.trim() ?? "";
    return summary && body.startsWith(summary) ? body.slice(summary.length).trim() : body;
  });

  /* ---------- 选项 ---------- */
  let menu = $state<ContextMenuRequest | null>(null);
  function setOption(key: keyof BlameOptions, value: boolean) {
    options = { ...options, [key]: value };
    saveBlameOptions(options);
  }
  function openOptions(event: MouseEvent) {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const available = view?.ignoreRevsAvailable ?? false;
    const entries: ContextMenuEntry[] = [
      { id: "w", label: "忽略空白变化", checked: options.ignoreWhitespace, run: () => setOption("ignoreWhitespace", !options.ignoreWhitespace) },
      { id: "m", label: "跟踪移动与复制的行", checked: options.detectMoves, run: () => setOption("detectMoves", !options.detectMoves) },
      {
        id: "revs",
        label: "跳过 .git-blame-ignore-revs 里的提交",
        checked: available && options.ignoreRevs,
        disabledReason: available ? undefined : "仓库根目录没有 .git-blame-ignore-revs",
        run: () => setOption("ignoreRevs", !options.ignoreRevs),
      },
    ];
    menu = { x: Math.max(8, rect.right - 300), y: rect.bottom + 4, entries, label: "逐行追溯选项" };
  }
  /** 按钮上只标出改变了默认结果的选项；跳过忽略清单是仓库声明的约定，默认开启，放在提示里。 */
  let activeOptions = $derived([options.ignoreWhitespace ? "忽略空白" : "", options.detectMoves ? "跟踪移动" : ""].filter(Boolean));
  let optionsTitle = $derived(
    [
      `忽略空白变化（-w）：${options.ignoreWhitespace ? "开" : "关"}`,
      `跟踪移动与复制（-M -C）：${options.detectMoves ? "开" : "关"}`,
      view?.ignoreRevsAvailable ? `跳过 .git-blame-ignore-revs：${view.options?.ignoreRevs ? "开" : "关"}` : "仓库没有 .git-blame-ignore-revs",
    ].join("\n"),
  );

  /* ---------- 键盘 ---------- */
  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, [contenteditable='true']")) return;
    const key = event.key;
    if (key === "Escape") {
      if (menu) return;
      if (card) {
        event.preventDefault();
        event.stopPropagation();
        closeCard(true);
      } else if (onClose) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
      return;
    }
    if ((event.altKey && key === "ArrowLeft") || (!event.altKey && key === "Backspace")) {
      if (stack.length > 1) {
        event.preventDefault();
        backTo(stack.length - 2);
      }
      return;
    }
    if (event.altKey && (key === "ArrowUp" || key === "ArrowDown")) {
      event.preventDefault();
      stepGroup(key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (event.altKey || !view || total === 0) return;
    // 按钮上的 Enter / 空格属于按钮本身。
    if ((key === "Enter" || key === " ") && target?.closest("button")) return;
    if (key === "ArrowDown") {
      event.preventDefault();
      moveCursor(cursor === null ? Math.floor(scrollTop / rowHeight) + 1 : cursor + 1);
    } else if (key === "ArrowUp") {
      event.preventDefault();
      moveCursor(cursor === null ? Math.floor(scrollTop / rowHeight) + 1 : cursor - 1);
    } else if (key === "]") {
      event.preventDefault();
      stepGroup(1);
    } else if (key === "[") {
      event.preventDefault();
      stepGroup(-1);
    } else if ((key === "Enter" || key === " ") && cursor !== null && cursorCommit !== null) {
      event.preventDefault();
      const anchor = scroller?.querySelector<HTMLElement>(`[data-line="${cursor}"] .blame-no`) ?? scroller;
      if (anchor) openCard(cursorCommit, cursor, anchor, true);
    } else if (key.toLowerCase() === "p" && cursor !== null) {
      event.preventDefault();
      goPrior(cursor);
    } else if (key.toLowerCase() === "h" && current && !current.uncommitted && onOpenCommit) {
      event.preventDefault();
      onOpenCommit(current.oid);
    } else if (key.toLowerCase() === "c" && current && !current.uncommitted && onCopy) {
      event.preventDefault();
      onCopy(current.oid, "提交号");
    }
  }

  function pickLine(no: number, shiftKey = false) {
    // 拖选代码时不改当前行：复制一段代码是常见操作。
    const selection = window.getSelection?.();
    if (!shiftKey && selection && !selection.isCollapsed && selection.toString().length > 0) return;
    if (shiftKey && cursor !== null) {
      rangeAnchor ??= cursor;
      cursor = no;
    } else {
      rangeAnchor = null;
      cursor = no;
    }
    if (card && card.commit !== (groups[owner[no] ?? -1]?.commit ?? -1)) closeCard();
  }

  function openLineContextMenu(event: MouseEvent, no: number) {
    const selectedText = typeof window !== "undefined" ? (window.getSelection()?.toString() ?? "") : "";
    if (!selectedText && !onLineHistory && !onOpenCommit && !onCopy) return;
    event.preventDefault();
    const domSpan = selectionLines("data-line");
    const span = domSpan ?? (selectedRange && no >= selectedRange.start && no <= selectedRange.end ? selectedRange : { start: no, end: no });
    const at = owner[no] ?? -1;
    const commit = at >= 0 ? commits[groups[at].commit] : null;
    const copyGroup: ContextMenuEntry[] = [];
    if (selectedText) {
      copyGroup.push({
        id: "copy-selection",
        label: "复制选中内容",
        icon: "copy",
        shortcut: formatShortcutLabel("Mod+C"),
        run: () => {
          if (onCopy) onCopy(selectedText, "选中内容");
          else void navigator.clipboard?.writeText(selectedText).catch(() => {});
        },
      });
    }
    const gitGroup: ContextMenuEntry[] = [];
    if (onLineHistory) {
      gitGroup.push({
        id: "line-history",
        label: span.start === span.end ? `查看第 ${span.start} 行历史` : `查看第 ${span.start}–${span.end} 行历史`,
        icon: "history",
        run: () => onLineHistory?.(level.path, span.start, span.end, level.revision),
      });
    }
    if (commit && !commit.uncommitted && onOpenCommit) {
      gitGroup.push({ id: "open-commit", label: `在历史中查看 ${commit.oid.slice(0, 7)}`, icon: "commit", run: () => onOpenCommit?.(commit.oid) });
    }
    const commitCopyGroup: ContextMenuEntry[] = [];
    if (commit && !commit.uncommitted && onCopy) {
      commitCopyGroup.push({ id: "copy-oid", label: "复制提交哈希", icon: "copy", run: () => onCopy?.(commit.oid, "提交哈希") });
    }
    const entries = joinMenuGroups(copyGroup, gitGroup, commitCopyGroup);
    if (entries.length > 0) {
      menu = { x: event.clientX, y: event.clientY, entries, label: `第 ${no} 行的追溯操作` };
    }
  }

  // 悬停卡片跟着锚点会乱跳：滚动时收起（固定卡片留着，它说明的是选中的那一行）。
  function onScroll(event: Event) {
    scrollTop = (event.currentTarget as HTMLElement).scrollTop;
    if (card && !card.pinned) closeCard();
  }

  /* ---------- 杂项 ---------- */
  let parts = $derived(splitPath(level.path));
  let renamed = $derived(level.path !== path);

  function segmentsAt(index: number) {
    return lineSegments(text[index] ?? "", syntax.at(index), null, false);
  }

  function ageColor(index: number): string {
    const value = heat[index] ?? 0;
    return `${Math.round(14 + value * 86)}%`;
  }

  function errorTitle(code: string): string {
    if (code === "blame_untracked") return "这个文件还没有可以追溯的历史";
    if (code === "blame_binary") return "二进制文件不能逐行追溯";
    if (code === "blame_unborn") return "仓库还没有提交";
    if (code === "blame_truncated") return "文件太大，无法逐行追溯";
    if (code === "blame_revision_missing") return "本地找不到这个提交";
    return "没有完成逐行追溯";
  }

  let root = $state<HTMLElement | null>(null);
  // 打开即可用键盘：焦点放到代码区，方向键、[ ] 与 Esc 马上生效。
  $effect(() => {
    const host = scroller;
    if (!host) return;
    untrack(() => {
      const active = document.activeElement;
      if (!root?.contains(active) || active === root) host.focus({ preventScroll: true });
    });
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="blame-pane" class:embedded aria-label={`${level.path} 的逐行追溯`} tabindex="-1" bind:this={root} onkeydown={onKey}>
  <header class="blame-head">
    {#if stack.length > 1}
      <button type="button" class="icon-btn sm" aria-label="退回上一层追溯" title="退回上一层（Backspace）" onclick={() => backTo(stack.length - 2)}>
        <Icon name="arrow-left" size={14} />
      </button>
    {/if}
    {#if !embedded}
      <span class="blame-head-title"><Icon name="user" size={14} />逐行追溯</span>
      <span class="blame-head-file" title={level.path}>
        <bdi>{#if parts.dir}<span class="dir">{parts.dir}/</span>{/if}<strong>{parts.name}</strong></bdi>
      </span>
    {/if}
    <nav class="blame-trail" aria-label="追溯层级">
      {#each stack as item, index (index)}
        {#if index > 0}<span class="blame-trail-sep" aria-hidden="true">›</span>{/if}
        {#if index < stack.length - 1}
          <button type="button" class="blame-trail-step" title={`回到「${item.label}」`} onclick={() => backTo(index)}>{item.label}</button>
        {:else}
          <span class="blame-trail-step current" aria-current="step" title={item.revision ?? "工作区当前内容（含未提交的修改）"}>{item.label}</span>
        {/if}
      {/each}
    </nav>
    {#if renamed}<span class="chip blame-renamed" title={`在这个版本里，文件位于 ${level.path}`}>当时路径 {level.path}</span>{/if}
    <span class="spacer"></span>
    {#if view && !failure}
      <span class="blame-head-stats">
        <span>{total} 行</span>
        <span class="dot" aria-hidden="true">·</span>
        <span title={oldest ? `最早 ${fullDate(oldest)}，最近 ${fullDate(newest)}` : undefined}>{commitCount} 个提交</span>
        {#if uncommittedLines > 0}
          <span class="dot" aria-hidden="true">·</span>
          <span class="blame-uncommitted-stat" title="工作区里还没有提交的行">{uncommittedLines} 行未提交</span>
        {/if}
      </span>
      {#if authors.length > 0}
        <span class="blame-authors" title={authors.map((item) => `${item.name}：${item.lines} 行（${Math.round((item.lines / Math.max(1, total)) * 100)}%）`).join("\n")}>
          <span class="blame-authors-stack">
            {#each authors.slice(0, 4) as author (author.key)}
              <span class="blame-avatar" style={`--hue:${nameHue(author.key)}`}>{initialOf(author.name)}</span>
            {/each}
          </span>
          <span class="blame-authors-label">{authors.length === 1 ? authors[0].name : `${authors.length} 位作者`}</span>
        </span>
      {/if}
    {/if}
    <div class="blame-head-actions">
      <button type="button" class="icon-btn sm" aria-label="上一段提交" title={`上一段提交（[ 或 ${formatShortcutLabel("Alt+ArrowUp")}）`} disabled={!canPrev} onclick={() => stepGroup(-1)}><Icon name="chevron-up" size={14} /></button>
      <button type="button" class="icon-btn sm" aria-label="下一段提交" title={`下一段提交（] 或 ${formatShortcutLabel("Alt+ArrowDown")}）`} disabled={!canNext} onclick={() => stepGroup(1)}><Icon name="chevron-down" size={14} /></button>
      <button type="button" class="btn btn-ghost btn-sm blame-options" class:on={activeOptions.length > 0} aria-haspopup="menu" title={optionsTitle} onclick={openOptions}>
        <Icon name="settings" size={13} /><span>{activeOptions.length > 0 ? activeOptions.join(" · ") : "选项"}</span>
      </button>
      {#if onClose}
        <button type="button" class="icon-btn sm" aria-label="关闭逐行追溯" title="关闭（Esc）" onclick={() => onClose?.()}><Icon name="x" size={14} /></button>
      {/if}
    </div>
  </header>

  <div class="blame-body" aria-busy={loading ? "true" : undefined}>
    {#if failure}
      <EmptyState kind="error" title={errorTitle(failure.code)} description={failure.message}>
        <div class="blame-empty-actions">
          {#if stack.length > 1}
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => backTo(stack.length - 2)}><Icon name="arrow-left" size={13} />退回上一层</button>
          {/if}
          {#if failure.code !== "blame_binary" && failure.code !== "blame_untracked" && failure.code !== "blame_unborn"}
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(generation)}><Icon name="refresh" size={13} />重新读取</button>
          {/if}
          {#if onClose && stack.length === 1}
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => onClose?.()}>关闭</button>
          {/if}
        </div>
      </EmptyState>
    {:else if !view}
      <div class="blame-skeleton" role="status" aria-label="正在逐行追溯">
        {#each Array.from({ length: 16 }) as _, index (index)}
          <div class="blame-skeleton-row" style={`--w:${28 + ((index * 37) % 55)}%`}>
            <span class="g" class:first={index % 5 === 0}></span><span class="n"></span><span class="c"></span>
          </div>
        {/each}
      </div>
    {:else if total === 0}
      <EmptyState announce icon="file" title="空文件" description="这个版本里文件没有内容，没有可以追溯的行。" />
    {:else}
      {#if loading}<div class="blame-progress" role="status" aria-label="正在重新追溯"></div>{/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="blame-scroll"
        class:reloading={loading}
        bind:this={scroller}
        bind:clientHeight={viewport}
        onscroll={onScroll}
        tabindex="0"
        role="region"
        aria-label={`${level.path} 的代码与归属，方向键逐行，Enter 查看提交`}
        style={`--gutter:${GUTTER}px;--blame-info-width:${INFO_WIDTH}px;--row:${rowHeight}px`}
      >
        <div class="blame-canvas" style={`height:${total * rowHeight}px;--code-w:${widest + 6}ch`}>
          <div class="blame-gutter">
            {#each groupsShown as { group, index } (index)}
              {@const commit = commits[group.commit]}
              {@const tall = group.end - group.start + 1}
              {#if commit}
                <div
                  class="blame-group"
                  class:uncommitted={commit.uncommitted}
                  class:focus={focusCommit === group.commit}
                  style={`top:${(group.start - 1) * rowHeight}px;height:${tall * rowHeight}px;--age:${ageColor(group.commit)}`}
                >
                  <button
                    type="button"
                    class="blame-label"
                    tabindex="-1"
                    aria-label={commit.uncommitted ? `第 ${group.start}–${group.end} 行尚未提交` : `第 ${group.start}–${group.end} 行：${commit.author}，${relativeTime(commit.authorTime)}，${commit.summary}`}
                    onmouseenter={(event) => {
                      hoverCommit = group.commit;
                      const no = cursor !== null && cursor >= group.start && cursor <= group.end ? cursor : group.start;
                      hoverLabel(group.commit, no, event.currentTarget as HTMLElement);
                    }}
                    onmouseleave={() => {
                      hoverCommit = null;
                      leaveLabel();
                    }}
                    onclick={(event) => {
                      const no = cursor !== null && cursor >= group.start && cursor <= group.end ? cursor : group.start;
                      cursor = no;
                      openCard(group.commit, no, event.currentTarget as HTMLElement, true);
                    }}
                  >
                    <span class="blame-label-top">
                      {#if commit.uncommitted}
                        <Icon name="pencil" size={11} />
                        <span class="blame-who">尚未提交</span>
                      {:else}
                        <span class="blame-avatar" style={`--hue:${nameHue((commit.authorMail || commit.author).toLowerCase())}`}>{initialOf(commit.author)}</span>
                        <span class="blame-who">{commit.author}</span>
                        <span class="blame-when" title={fullDate(commit.authorTime)}>{relativeTime(commit.authorTime)}</span>
                      {/if}
                    </span>
                    {#if tall >= 2}
                      <span class="blame-what">{commit.uncommitted ? "工作区里的修改" : commit.summary || "（没有提交说明）"}</span>
                    {/if}
                  </button>
                </div>
              {/if}
            {/each}
          </div>
          <div class="blame-lines">
            {#each rowsShown as no (no)}
              {@const at = owner[no] ?? -1}
              {@const commitIndex = at >= 0 ? groups[at].commit : -1}
              <!-- svelte-ignore a11y_click_events_have_key_events -->
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div
                class="blame-line"
                class:cursor={cursor === no || Boolean(selectedRange && no >= selectedRange.start && no <= selectedRange.end)}
                class:same={focusCommit !== null && commitIndex === focusCommit}
                class:start={at >= 0 && groups[at].start === no && no > 1}
                data-line={no}
                style={`top:${(no - 1) * rowHeight}px`}
                onclick={(event) => pickLine(no, event.shiftKey)}
                oncontextmenu={(event) => openLineContextMenu(event, no)}
              >
                <span class="blame-no">{no}</span>
                <span class="blame-code">{#each segmentsAt(no - 1) as seg, i (i)}{#if !seg.k}{seg.t}{:else}<span class={seg.k}>{seg.t}</span>{/if}{/each}</span>
              </div>
            {/each}
          </div>
        </div>
      </div>
    {/if}
  </div>

  {#if view && !failure && total > 0}
    <footer class="blame-foot">
      {#if current && cursor !== null}
        <span class="blame-foot-line">第 {cursor} 行</span>
        {#if current.uncommitted}
          <span class="blame-foot-copy uncommitted"><Icon name="pencil" size={12} /><strong>尚未提交</strong><span class="meta">工作区里的修改</span></span>
        {:else}
          {@const reason = priorReason(current)}
          <button
            type="button"
            class="blame-foot-copy"
            title="查看这个提交（Enter）"
            onclick={(event) => cursorCommit !== null && cursor !== null && openCard(cursorCommit, cursor, event.currentTarget as HTMLElement, true)}
          >
            <span class="blame-avatar" style={`--hue:${nameHue((current.authorMail || current.author).toLowerCase())}`}>{initialOf(current.author)}</span>
            <strong>{#if current.summary}<AutolinkText text={current.summary} rules={autolinkRules} />{:else}（没有提交说明）{/if}</strong>
            <span class="meta">{current.author} · {relativeTime(current.authorTime)} · <code>{current.oid.slice(0, 7)}</code></span>
          </button>
          <span class="blame-foot-actions">
            <button type="button" class="btn btn-ghost btn-sm" title={reason ?? "在这次改动之前的版本上继续追溯这一行（P）"} disabled={reason !== null} onclick={() => cursor !== null && goPrior(cursor)}>
              <Icon name="history" size={13} /><span class="label">追溯此前版本</span>
            </button>
            {#if onLineHistory && selectedRange}
              {@const span = selectedRange}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-blame-line-history
                title={span.start === span.end ? `查看第 ${span.start} 行历史（git log -L）` : `查看第 ${span.start}–${span.end} 行历史（git log -L）`}
                onclick={() => onLineHistory?.(level.path, span.start, span.end, level.revision)}
              >
                <Icon name="history" size={13} /><span class="label">{span.start === span.end ? "此行历史" : `${span.start}–${span.end} 行历史`}</span>
              </button>
            {/if}
            {#if onOpenCommit}
              <button type="button" class="btn btn-ghost btn-sm" title="在历史中打开这个提交（H）" onclick={() => onOpenCommit?.(current.oid)}><Icon name="commit" size={13} /><span class="label">在历史中查看</span></button>
            {/if}
            {#if onCopy}
              <button type="button" class="icon-btn sm" aria-label="复制提交号" title="复制完整提交号（C）" onclick={() => onCopy?.(current.oid, "提交号")}><Icon name="copy" size={13} /></button>
            {/if}
          </span>
        {/if}
      {:else}
        <span class="blame-foot-hint">
          点一行看它来自哪个提交 · <kbd>↑</kbd><kbd>↓</kbd> 逐行 · <kbd>[</kbd><kbd>]</kbd> 换段 · <kbd>Enter</kbd> 提交详情 · <kbd>P</kbd> 追溯此前版本{#if onClose} · <kbd>Esc</kbd> 关闭{/if}
        </span>
        {#if onFileHistory}
          <span class="blame-foot-actions">
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => onFileHistory?.(level.path)}><Icon name="history" size={13} />文件历史</button>
          </span>
        {/if}
      {/if}
    </footer>
  {/if}
</section>

{#if card && cardCommit}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="blame-card"
    class:pinned={card.pinned}
    bind:this={cardNode}
    use:portal={document.body}
    role={card.pinned ? "dialog" : "tooltip"}
    aria-label={`提交 ${cardCommit.oid.slice(0, 7)}`}
    tabindex="-1"
    style={cardPos ? `left:${cardPos.left}px;top:${cardPos.top}px` : "visibility:hidden;left:0;top:0"}
    onmouseenter={() => clearTimeout(leaveTimer)}
    onmouseleave={leaveLabel}
    onkeydown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeCard(true);
      }
    }}
  >
    {#if cardCommit.uncommitted}
      <div class="blame-card-head">
        <span class="blame-card-icon"><Icon name="pencil" size={15} /></span>
        <div class="blame-card-who"><strong>尚未提交</strong><span>工作区里的修改，提交后才会有作者与时间。</span></div>
      </div>
    {:else}
      {@const reason = priorReason(cardCommit)}
      <div class="blame-card-head">
        <span class="blame-avatar lg" style={`--hue:${nameHue((cardCommit.authorMail || cardCommit.author).toLowerCase())}`}>{initialOf(cardCommit.author)}</span>
        <div class="blame-card-who">
          <strong>{cardCommit.author}</strong>
          <span title={cardCommit.authorMail || undefined}>{fullDate(cardCommit.authorTime)} · {relativeTime(cardCommit.authorTime)}</span>
        </div>
        <code class="blame-card-oid" title={cardCommit.oid}>{cardCommit.oid.slice(0, 7)}</code>
      </div>
      <p class="blame-card-summary">{#if cardCommit.summary}<AutolinkText text={cardCommit.summary} rules={autolinkRules} />{:else}（没有提交说明）{/if}</p>
      {#if cardBody}
        <pre class="blame-card-body"><AutolinkText text={cardBody} rules={autolinkRules} /></pre>
      {:else if cardDetail && "error" in cardDetail}
        <p class="blame-card-note">提交说明正文没有读到：{cardDetail.error}</p>
      {/if}
      <div class="blame-card-meta">
        {#if blame}<span>本文件 {linesFromCommit(blame, card.commit)} 行来自这次提交</span>{/if}
        {#if cardCommit.previousPath}<span title={cardCommit.previousPath}>当时路径 {cardCommit.previousPath}</span>{/if}
        {#if cardCommit.boundary}<span class="warn">本地历史边界</span>{/if}
      </div>
      <div class="blame-card-change">
        <div class="blame-card-change-title">这次改动 · 第 {card.line} 行附近</div>
        {#if cardExcerpt}
          <div class="blame-card-diff">
            {#each cardExcerpt as item, index (index)}
              <div class={`blame-card-diff-line ${item.kind}`} class:hit={item.kind !== "del" && item.newNo === cardOrigLine}>
                <span class="no">{item.kind === "del" ? (item.oldNo ?? "") : (item.newNo ?? "")}</span>
                <span class="sign">{item.kind === "add" ? "+" : item.kind === "del" ? "−" : ""}</span>
                <span class="text">{item.text.replace(/^[+\- ]/, "")}</span>
              </div>
            {/each}
          </div>
        {:else if cardChange && "error" in cardChange}
          <p class="blame-card-note">没有读到这次提交的改动：{cardChange.error}</p>
        {:else if cardChange}
          <p class="blame-card-note">差异里找不到这一行的单独改动（可能来自移动、复制或改名）。</p>
        {:else}
          <p class="blame-card-note loading"><span class="spinner"></span>正在读取这次提交的改动…</p>
        {/if}
      </div>
      <div class="blame-card-actions">
        <button type="button" class="btn btn-secondary btn-sm" title={reason ?? "在这次改动之前的版本上继续追溯这一行"} disabled={reason !== null} onclick={() => card && goPrior(card.line)}>
          <Icon name="history" size={13} />追溯此前版本
        </button>
        {#if onOpenCommit}
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => cardCommit && onOpenCommit?.(cardCommit.oid)}><Icon name="commit" size={13} />在历史中查看</button>
        {/if}
        {#if onCopy}
          <button type="button" class="icon-btn sm" aria-label="复制提交号" title="复制完整提交号" onclick={() => cardCommit && onCopy?.(cardCommit.oid, "提交号")}><Icon name="copy" size={13} /></button>
        {/if}
      </div>
    {/if}
  </div>
{/if}

{#if menu}
  <ContextMenu request={menu} onClose={() => (menu = null)} />
{/if}
