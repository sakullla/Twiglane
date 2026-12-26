<script lang="ts">
  import { tick, untrack } from "svelte";
  import { CheckoutContexts, rememberScroll } from "../checkout-context";
  import { buildNestedPathTree } from "../file-tree-list";
  import { isImeComposing } from "../shortcut-bindings.svelte";
  import { nextIndex, pageStride, scrollIndexIntoView, visibleRange } from "../layout";
  import { listViewPrefs, setChangesListMode, type FileListViewMode } from "../list-view-prefs.svelte";
  import { matchParts } from "../history";
  import { filterRows, groupFiles } from "../labels";
  import { joinMenuGroups } from "../menu-helpers";
  import type { DiffSide, FileChange, FileRow, FileSelection, SubmoduleEntry } from "../types";
  import {
    SUBMODULE_STATE_LABEL,
    submoduleActionLabel,
    submoduleChangeLabel,
    submoduleMap,
    submoduleNeedsUpdate,
  } from "../submodule";
  import {
    BUSY_REASON,
    batchTargets,
    rangeSelection,
    rowMark,
    selectionKey,
    sameSelection,
    splitPath,
    toggleSelection,
  } from "../ui";
  import { TERMS } from "../glossary";
  import { DelayedFlag, optimisticChecked, type StageQueue } from "../stage-queue.svelte";
  import { toasts } from "../toasts.svelte";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import FileBatchActions from "./FileBatchActions.svelte";
  import Kbd from "./Kbd.svelte";
  import LineCounts from "./LineCounts.svelte";

  /** 列表只读队列的忙碌与乐观状态，入队仍走 onStage / onUnstage 等回调。 */
  type StageQueueView = Pick<StageQueue, "busy" | "sideOf">;

  type StatusFilter = "all" | "modified" | "added" | "deleted" | "renamed";

  const listId = $props.id();
  const STATUS_FILTERS: readonly { id: StatusFilter; label: string }[] = [
    { id: "all", label: "全部" },
    { id: "modified", label: "修改" },
    { id: "added", label: "新增与未跟踪" },
    { id: "deleted", label: "删除" },
    { id: "renamed", label: "重命名" },
  ];

  const STATUS_FILTER_LABEL: Record<StatusFilter, string> = {
    all: "全部",
    modified: "修改",
    added: "新增与未跟踪",
    deleted: "删除",
    renamed: "重命名",
  };

  interface Props {
    files: FileChange[];
    repository?: string;
    /** 调用方已按状态分组时复用同一批文件行。 */
    fileGroups?: ReturnType<typeof groupFiles>;
    /** 焦点文件：单选时就是选中文件，多选时是当前定位到的那一个。 */
    selected: FileSelection | null;
    /** 多选集合；不足两项表示单选。 */
    selectedSet?: FileSelection[];
    query: string;
    disabled: boolean;
    onQuery: (value: string) => void;
    onSelect: (selection: FileSelection) => void;
    /** 多选变化：集合不足两项时外壳按单选处理，focus 是新的焦点文件。 */
    onMultiSelect?: (set: FileSelection[], focus: FileSelection) => void;
    /** 对全部选中文件执行暂存或取消暂存；不传时只作用在这一行。 */
    onBatch?: (side: DiffSide) => void;
    /** 多选批量操作条：未传时分别回退到 onStageAll/onUnstageAll/onBatch 或剪贴板。 */
    onBatchStage?: (paths: string[]) => void;
    onBatchUnstage?: (paths: string[]) => void;
    onBatchDiscard?: (paths: string[]) => void;
    onBatchStash?: (paths: string[]) => void;
    /** 单文件右键菜单「仅储藏此文件…」入口；未传时在内置右键菜单回退到 onBatchStash([path])。 */
    onStashFile?: (path: string) => void;
    onBatchExportPatch?: (paths: string[]) => void;
    onBatchCopyPaths?: (paths: string[]) => void;
    onClearMultiSelect?: () => void;
    onStage: (path: string) => void;
    onUnstage: (path: string) => void;
    onStageAll?: (paths: string[]) => void;
    onUnstageAll?: (paths: string[]) => void;
    /** 打开某个冲突文件的冲突处理。整组冲突的主入口是 MergeBanner（ADR-4 #1），列表只给逐文件入口。 */
    onResolve?: (path: string) => void;
    /** 右键或 Shift+F10 / 菜单键：在 (x, y) 为这一行打开上下文菜单。 */
    onContextMenu?: (row: FileRow, point: { x: number; y: number }) => void;
    /** 目录级放弃此目录下改动（已自动排除冲突文件，交给外壳走确认与最近放弃备份安全网）。 */
    onDiscardDir?: (paths: string[], dirLabel: string) => void;
    /** 目录行右键菜单覆盖入口；不传时使用组件内置目录上下文菜单。 */
    onDirContextMenu?: (
      dir: { side: DiffSide | "conflicted"; dirPath: string; label: string; paths: string[]; excludedConflicted: number },
      point: { x: number; y: number },
    ) => void;
    /** 搜索框的 id：多个列表同时保活时 id 不能重复。 */
    searchId?: string;
    /** 当前仓库的顶层子模块与状态：未初始化的子模块不在改动里，由列表上方的子模块条列出。 */
    submodules?: SubmoduleEntry[];
    /** 初始化或更新子模块（外壳先说明影响再执行）。不传时不显示入口。 */
    onSubmoduleUpdate?: (paths: string[]) => void;
    /** 把子模块作为独立仓库打开。 */
    onOpenSubmodule?: (path: string) => void;
    /**
     * 暂存队列（R15）：非空时冻结分组成员与顺序，复选框按乐观状态显示；
     * 清空后一次性应用最新快照并带位移过渡。
     */
    stageQueue?: StageQueueView | null;
    /**
     * 暂存类控件（复选框、行内 +/-、全部暂存、批量暂存）是否不可用。
     * 缺省：写锁中且队列空闲时不可用；队列执行中继续接受点击（入队）。
     */
    stageDisabled?: boolean;
    /** 写锁尚未呈现为禁用时（延迟窗口内）点击被忽略：说明原因。缺省推送一条提示。 */
    onBlocked?: () => void;
  }

  type SectionSide = DiffSide | "conflicted";
  type DirItem = {
    kind: "dir";
    side: SectionSide;
    key: string;
    directory: string;
    label: string;
    depth: number;
    count: number;
    paths: string[];
    excludedConflicted: number;
    collapsed: boolean;
    parentKey: string | null;
  };
  type RowItem = {
    kind: "row";
    row: FileRow;
    depth: number;
    parentKey: string | null;
  };
  type Item =
    | { kind: "header"; side: SectionSide; count: number; paths: string[]; collapsed: boolean }
    | DirItem
    | RowItem;

  // 排列模式按本机偏好持久化（R1：平铺 / 目录树）；折叠状态与状态筛选仅作用于当前会话。
  let viewMode = $derived<FileListViewMode>(listViewPrefs.changesMode);
  let collapsedDirs = $state<Set<string>>(new Set());
  let collapsedSections = $state<Set<SectionSide>>(new Set());
  let focusedDirKey = $state<string | null>(null);
  let dirMenu = $state<ContextMenuRequest | null>(null);
  let rowMenu = $state<ContextMenuRequest | null>(null);
  let statusFilter = $state<StatusFilter>("all");
  let statusMenuOpen = $state(false);
  let statusMenuAnchor = $state<HTMLDivElement | null>(null);
  let statusMenuTrigger = $state<HTMLButtonElement | null>(null);
  let statusMenu = $state<HTMLDivElement | null>(null);
  let statusMenuStyle = $state("");

  interface FileDragState {
    fromSide: DiffSide;
    paths: string[];
    excludedConflicts: number;
  }
  let dragState = $state<FileDragState | null>(null);
  let dropTargetSide = $state<SectionSide | null>(null);

  /** 每行 30px：文件行单行排布（名字在前、目录弱化跟在后面），实际画 28px、上下各留 1px 呼吸；
      分组表头用整行。单行比旧的两行行高几乎多放一倍文件，长列表扫一眼就能看全。 */
  const ROW_HEIGHT = 30;
  const ROW_GAP = 2;

  let {
    files,
    repository,
    fileGroups,
    selected,
    selectedSet = [],
    query,
    disabled,
    onQuery,
    onSelect,
    onMultiSelect,
    onBatch,
    onBatchStage,
    onBatchUnstage,
    onBatchDiscard,
    onBatchStash,
    onStashFile,
    onBatchExportPatch,
    onBatchCopyPaths,
    onClearMultiSelect,
    onStage,
    onUnstage,
    onStageAll,
    onUnstageAll,
    onResolve,
    onContextMenu,
    onDiscardDir,
    onDirContextMenu,
    searchId = "file-search",
    submodules = [],
    onSubmoduleUpdate,
    onOpenSubmodule,
    stageQueue = null,
    stageDisabled,
    onBlocked,
  }: Props = $props();
  let submoduleByPath = $derived(submoduleMap(submodules));
  /** 需要初始化或更新的子模块：它们可能不在改动列表里（未初始化的子模块没有状态行）。 */
  let pendingSubmodules = $derived(submodules.filter(submoduleNeedsUpdate));
  /**
   * 暂存队列非空时冻结分组成员与顺序：沿用入队前的分组，连续勾选时行不会从指针下跳走。
   * 队列清空后一次性切回最新快照（冻结期间到达的快照只暂不呈现）。
   */
  let frozen = $derived(stageQueue?.busy ?? false);
  let frozenGroups: ReturnType<typeof groupFiles> | null = null;
  let groups = $derived.by(() => {
    const live = fileGroups ?? groupFiles(files);
    if (!frozen) {
      frozenGroups = null;
      return live;
    }
    frozenGroups ??= live;
    return frozenGroups;
  });

  /** 队列覆盖的乐观侧；没有在途请求时为 undefined。 */
  function optimisticSide(path: string) {
    return stageQueue?.sideOf(path);
  }

  /** 复选框是否显示为已暂存：乐观值优先，其次是行所在分组。 */
  function rowChecked(row: FileRow): boolean {
    return !row.unmerged && optimisticChecked(row.side, optimisticSide(row.path));
  }

  /**
   * 写锁禁用态延迟呈现（ADR-U1）：短于 300ms 的忙碌不把控件画成禁用，避免连续操作时闪烁。
   * 延迟窗口内的点击仍按真实写锁拦下，并说明原因。
   */
  let stageBlocked = $derived(stageDisabled ?? (disabled && !frozen));
  const lockView = new DelayedFlag(untrack(() => disabled));
  const stageLockView = new DelayedFlag(untrack(() => stageBlocked));
  $effect(() => lockView.set(disabled));
  $effect(() => stageLockView.set(stageBlocked));
  $effect(() => () => {
    lockView.dispose();
    stageLockView.dispose();
  });
  let shownDisabled = $derived(lockView.value);
  let shownStageDisabled = $derived(stageLockView.value);

  function notifyBlocked() {
    if (onBlocked) onBlocked();
    else toasts.info(BUSY_REASON, { dedupeKey: "file-list-busy" });
  }

  /** 写入类操作的入口守卫：写锁中拦下并说明（已呈现为禁用时控件本身点不到）。 */
  function canWrite(): boolean {
    if (!disabled) return true;
    notifyBlocked();
    return false;
  }

  function canStage(): boolean {
    if (!stageBlocked) return true;
    notifyBlocked();
    return false;
  }

  /**
   * 队列清空、列表解冻的一小段时间内给行的位置变化加位移过渡；平时不加，
   * 搜索、折叠等切换不会拖出动画。减少动效时由样式关闭。
   */
  const SETTLE_MS = 320;
  let settling = $state(false);
  let wasFrozen = false;
  $effect(() => {
    const now = frozen;
    if (wasFrozen && !now) {
      settling = true;
      const timer = setTimeout(() => (settling = false), SETTLE_MS);
      wasFrozen = now;
      return () => {
        clearTimeout(timer);
        settling = false;
      };
    }
    wasFrozen = now;
  });
  let conflictedRows = $derived(filterRows(groups.conflicted, query));
  let unstagedRows = $derived(filterRows(groups.unstaged, query));
  let stagedRows = $derived(filterRows(groups.staged, query));

  function sectionLabel(side: SectionSide): string {
    if (side === "conflicted") return "冲突";
    return side === "unstaged" ? "未暂存的改动" : "已暂存";
  }

  function matchesStatusFilter(row: FileRow, filter: StatusFilter): boolean {
    if (filter === "all") return true;
    if (row.unmerged) return false;
    if (row.untracked) return filter === "added";
    const kind = row.side === "staged" ? row.staged : row.unstaged;
    switch (filter) {
      case "modified":
        return kind === "modified" || kind === "typeChanged";
      case "added":
        return kind === "added" || kind === "copied";
      case "deleted":
        return kind === "deleted";
      case "renamed":
        return kind === "renamed";
    }
  }

  function toggleSection(side: SectionSide) {
    const next = new Set(collapsedSections);
    if (next.has(side)) next.delete(side);
    else next.add(side);
    collapsedSections = next;
  }

  function statusMenuItems(): HTMLButtonElement[] {
    if (!statusMenu) return [];
    return [...statusMenu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)')];
  }

  async function toggleStatusMenu(focusFirst = false) {
    if (statusMenuOpen) {
      statusMenuOpen = false;
      return;
    }
    const rect = statusMenuTrigger?.getBoundingClientRect();
    if (rect && typeof window !== "undefined") {
      const width = Math.min(160, Math.max(120, window.innerWidth - 16));
      const left = Math.round(Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8)));
      const top = Math.max(8, Math.round(rect.bottom + 4));
      statusMenuStyle = `position:fixed;top:${top}px;left:${left}px;right:auto`;
    }
    statusMenuOpen = true;
    if (focusFirst) {
      await tick();
      const items = statusMenuItems();
      const current = items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0];
      current?.focus();
    }
  }

  async function closeStatusMenu(restoreFocus = false) {
    statusMenuOpen = false;
    if (restoreFocus) {
      await tick();
      statusMenuTrigger?.focus();
    }
  }

  function selectStatusFilter(next: StatusFilter) {
    statusFilter = next;
    void closeStatusMenu(true);
  }

  function onStatusMenuKey(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      void closeStatusMenu(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const items = statusMenuItems();
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") {
      items[0]?.focus();
      return;
    }
    if (event.key === "End") {
      items[items.length - 1]?.focus();
      return;
    }
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next = current < 0 ? (delta > 0 ? 0 : items.length - 1) : (current + delta + items.length) % items.length;
    items[next]?.focus();
  }

  $effect(() => {
    if (!statusMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (statusMenuAnchor && !statusMenuAnchor.contains(event.target as Node)) {
        statusMenuOpen = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void closeStatusMenu(true);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  });

  let filtering = $derived(query.trim().length > 0 || statusFilter !== "all");
  let conflictedPathSet = $derived(new Set(groups.conflicted.map((row) => row.path)));

  /** 计算目录下可批量操作的非冲突路径，并统计被自动排除的冲突文件数。 */
  function excludeConflictedPaths(
    side: SectionSide,
    rawPaths: readonly string[],
    dirPath: string,
  ): { paths: string[]; excludedConflicted: number } {
    if (side === "conflicted") {
      return { paths: [], excludedConflicted: rawPaths.length };
    }
    const excluded = new Set<string>();
    const safe: string[] = [];
    for (const p of rawPaths) {
      if (conflictedPathSet.has(p)) excluded.add(p);
      else safe.push(p);
    }
    for (const row of groups.conflicted) {
      const underDir = dirPath ? row.path.startsWith(`${dirPath}/`) : !row.path.includes("/");
      if (underDir) excluded.add(row.path);
    }
    return { paths: safe, excludedConflicted: excluded.size };
  }

  /**
   * 分组只由全部行决定：变更状态筛选只影响显示出来的行，
   * 表头数量与「全部暂存 / 全部取消暂存」的路径范围仍是完整分组。
   * 搜索或状态筛选生效时自动展开已折叠分组与匹配目录（不改写用户原折叠集合），确保命中计数与可见行一致。
   */
  function buildSection(
    rows: FileRow[],
    shown: FileRow[],
    side: SectionSide,
    paths: string[],
  ): { items: Item[]; allDirKeys: string[] } {
    if (rows.length === 0) return { items: [], allDirKeys: [] };
    const collapsed = !filtering && collapsedSections.has(side);
    const header: Item = { kind: "header", side, count: rows.length, paths, collapsed };
    if (collapsed) return { items: [header], allDirKeys: [] };
    if (viewMode === "flat") {
      return {
        items: [header, ...shown.map((row) => ({ kind: "row" as const, row, depth: 0, parentKey: null }))],
        allDirKeys: [],
      };
    }
    const tree = buildNestedPathTree(shown, {
      collapsed: collapsedDirs,
      forceExpanded: filtering,
      prefix: side,
    });
    const built: Item[] = [header];
    for (const node of tree.items) {
      if (node.kind === "dir") {
        const { paths: safePaths, excludedConflicted } = excludeConflictedPaths(side, node.paths, node.dirPath);
        built.push({
          kind: "dir",
          side,
          key: node.key,
          directory: node.dirPath,
          label: node.label,
          depth: node.depth,
          count: node.count,
          paths: safePaths,
          excludedConflicted,
          collapsed: node.collapsed,
          parentKey: node.parentKey,
        });
      } else {
        built.push({
          kind: "row",
          row: node.row,
          depth: node.depth,
          parentKey: node.parentKey,
        });
      }
    }
    return { items: built, allDirKeys: tree.allDirKeys };
  }

  function shownRows(list: FileRow[]): FileRow[] {
    if (statusFilter === "all") return list;
    return list.filter((row) => matchesStatusFilter(row, statusFilter));
  }

  let conflictedShown = $derived(shownRows(conflictedRows));
  let unstagedShown = $derived(shownRows(unstagedRows));
  let stagedShown = $derived(shownRows(stagedRows));

  let builtSections = $derived.by(() => {
    const conflicted = buildSection(conflictedRows, conflictedShown, "conflicted", []);
    const unstaged = buildSection(
      unstagedRows,
      unstagedShown,
      "unstaged",
      unstagedRows.filter((row) => !row.unmerged).map((row) => row.path),
    );
    const staged = buildSection(
      stagedRows,
      stagedShown,
      "staged",
      stagedRows.filter((row) => !row.unmerged).map((row) => row.path),
    );
    return {
      items: [...conflicted.items, ...unstaged.items, ...staged.items],
      allDirKeys: [...conflicted.allDirKeys, ...unstaged.allDirKeys, ...staged.allDirKeys],
    };
  });
  let items = $derived<Item[]>(builtSections.items);
  let allDirKeys = $derived<string[]>(builtSections.allDirKeys);
  let hasAnyDirs = $derived(viewMode !== "flat" && allDirKeys.length > 0);
  let allDirsCollapsed = $derived(hasAnyDirs && !filtering && allDirKeys.every((key) => collapsedDirs.has(key)));
  let allDirsExpanded = $derived(hasAnyDirs && (filtering || allDirKeys.every((key) => !collapsedDirs.has(key))));
  /** 满足全部筛选条件的行（不受分组或目录折叠影响），用于空状态与匹配计数。 */
  let matchedRows = $derived([...conflictedShown, ...unstagedShown, ...stagedShown]);
  /** 当前可见（跳过已折叠分组与已折叠目录子树）的文件行，用于多选框选与范围选择。 */
  let rows = $derived(items.filter((item): item is RowItem => item.kind === "row").map((item) => item.row));
  /** 当前可键盘导航的下标（平铺模式仅文件行；目录/嵌套树模式含目录行与文件行，已跳过折叠子树）。 */
  let navigableIndexes = $derived.by(() => {
    const out: number[] = [];
    items.forEach((item, index) => {
      if (item.kind === "row" || (viewMode !== "flat" && item.kind === "dir")) out.push(index);
    });
    return out;
  });
  let scrollTop = $state(0);
  let viewport = $state(0);
  let list = $state<HTMLDivElement | null>(null);
  let range = $derived(
    visibleRange(items.length, scrollTop, viewport > 0 ? viewport : scrollTop > 0 ? ROW_HEIGHT : 0, ROW_HEIGHT),
  );
  let visible = $derived(items.slice(range.start, range.end));
  let total = $derived(groups.conflicted.length + groups.unstaged.length + groups.staged.length);
  let stagedHeaderIndex = $derived(items.findIndex((item) => item.kind === "header" && item.side === "staged"));
  let stagedOffscreenCount = $derived(stagedShown.length);
  let stagedOffscreenBelow = $derived.by(() => {
    if (stagedOffscreenCount === 0 || stagedHeaderIndex < 0 || multi) return false;
    const viewHeight = viewport > 0 ? viewport : (list?.clientHeight ?? 0);
    if (viewHeight <= 0) return false;
    return stagedHeaderIndex * ROW_HEIGHT >= scrollTop + viewHeight - 4;
  });

  function jumpToStagedSection() {
    if (stagedHeaderIndex < 0) return;
    if (collapsedSections.has("staged")) {
      const next = new Set(collapsedSections);
      next.delete("staged");
      collapsedSections = next;
    }
    const targetTop = Math.max(0, stagedHeaderIndex * ROW_HEIGHT);
    scrollTop = targetTop;
    if (list) {
      const reduceMotion =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (typeof list.scrollTo === "function") {
        list.scrollTo({ top: targetTop, behavior: reduceMotion ? "auto" : "smooth" });
      }
      list.scrollTop = targetTop;
      list.focus({ preventScroll: true });
    }
  }

  let stageScope = $derived.by(() => {
    const unstagedSource = filtering ? unstagedShown : groups.unstaged;
    const stagedSource = filtering ? stagedShown : groups.staged;
    const conflictedSource = filtering ? conflictedShown : groups.conflicted;

    // 乐观值参与统计：连续勾选时顶部三态与「已暂存 x/y」跟着点击走，而不是等写入完成。
    const unstagedPaths: string[] = [];
    const unstagedSet = new Set<string>();
    const stagedPaths: string[] = [];
    const stagedSet = new Set<string>();
    const place = (path: string, staged: boolean) => {
      const set = staged ? stagedSet : unstagedSet;
      if (set.has(path)) return;
      set.add(path);
      (staged ? stagedPaths : unstagedPaths).push(path);
    };
    for (const row of unstagedSource) {
      if (row.unmerged) continue;
      place(row.path, optimisticSide(row.path) === "staged");
    }
    for (const row of stagedSource) {
      if (row.unmerged) continue;
      place(row.path, optimisticSide(row.path) !== "unstaged");
    }

    const allPaths = new Set<string>([...unstagedSet, ...stagedSet]);
    let fullyStagedCount = 0;
    let partialCount = 0;
    // 状态筛选可能只显示同一路径的一侧（如已暂存新增、工作区修改）。
    // 仍按实际两侧分类，不扩大上方全选将操作的路径集合。
    const partialPaths = statusFilter === "all" ? null : new Set(stagedSource
      .filter((row) => row.unstaged !== "none" && !optimisticSide(row.path))
      .map((row) => row.path));
    for (const path of stagedSet) {
      if (unstagedSet.has(path) || partialPaths?.has(path)) partialCount += 1;
      else fullyStagedCount += 1;
    }

    const scopeTotal = allPaths.size;
    const conflictedCount = conflictedSource.length;

    let state: "unchecked" | "indeterminate" | "checked";
    if (scopeTotal === 0 || stagedPaths.length === 0) {
      state = "unchecked";
    } else if (unstagedPaths.length === 0 && stagedPaths.length > 0) {
      state = "checked";
    } else {
      state = "indeterminate";
    }

    return {
      unstagedPaths,
      stagedPaths,
      scopeTotal,
      fullyStagedCount,
      partialCount,
      conflictedCount,
      state,
    };
  });

  let stageAllAriaChecked = $derived<"true" | "false" | "mixed">(
    stageScope.state === "checked" ? "true" : stageScope.state === "indeterminate" ? "mixed" : "false",
  );

  let stageAllLabel = $derived.by(() => {
    if (stageScope.scopeTotal === 0) {
      return stageScope.conflictedCount > 0 ? "全选暂存（仅有冲突文件，不可暂存）" : "筛选内全选（无可暂存文件）";
    }
    if (stageScope.state === "checked") {
      return filtering
        ? `取消暂存当前筛选的 ${stageScope.stagedPaths.length} 个文件`
        : `取消暂存全部 ${stageScope.stagedPaths.length} 个文件`;
    }
    return filtering
      ? `暂存当前筛选的 ${stageScope.unstagedPaths.length} 个文件`
      : `暂存全部 ${stageScope.unstagedPaths.length} 个文件`;
  });

  let stageAllTitle = $derived.by(() => {
    if (shownStageDisabled) return BUSY_REASON;
    if (stageScope.scopeTotal === 0) {
      return stageScope.conflictedCount > 0
        ? "当前仅有冲突文件，请先处理冲突后再暂存"
        : "当前筛选没有可暂存的文件";
    }
    const skipNote = stageScope.conflictedCount > 0 ? `（跳过 ${stageScope.conflictedCount} 个冲突文件）` : "";
    if (stageScope.state === "checked") {
      const action = filtering
        ? `取消暂存当前筛选可见的 ${stageScope.stagedPaths.length} 个文件`
        : `取消暂存全部 ${stageScope.stagedPaths.length} 个已暂存文件`;
      return `${action}${skipNote}`;
    }
    const action = filtering
      ? `暂存当前筛选可见的 ${stageScope.unstagedPaths.length} 个未暂存文件`
      : `暂存全部 ${stageScope.unstagedPaths.length} 个未暂存文件`;
    return `${action}${skipNote}`;
  });

  let stageBarSummary = $derived.by(() => {
    if (stageScope.scopeTotal === 0) {
      return stageScope.conflictedCount > 0 ? `仅含 ${stageScope.conflictedCount} 个冲突` : "0/0";
    }
    const base = `${filtering ? "筛选内" : ""}已暂存 ${stageScope.stagedPaths.length}/${stageScope.scopeTotal}`;
    return stageScope.partialCount > 0 ? `${base}（含部分暂存 ${stageScope.partialCount}）` : base;
  });

  let stageSummaryTitle = $derived.by(() => {
    if (stageScope.scopeTotal === 0) {
      return stageScope.conflictedCount > 0
        ? `当前${filtering ? "筛选" : "工作区"}仅有 ${stageScope.conflictedCount} 个冲突文件，冲突文件不参与暂存`
        : "当前筛选没有可暂存的文件";
    }
    const parts = [`${filtering ? "当前筛选" : "全部"}非冲突文件 ${stageScope.scopeTotal} 个，已完全暂存 ${stageScope.fullyStagedCount} 个`];
    if (stageScope.partialCount > 0) parts.push(`部分暂存 ${stageScope.partialCount} 个`);
    parts.push(`${filtering ? "筛选内可见" : "仍有"}未暂存改动 ${stageScope.unstagedPaths.length} 个`);
    if (filtering) parts.push(`本次提交共 ${groups.staged.length} 个文件，不受筛选影响`);
    if (stageScope.conflictedCount > 0) parts.push(`另有 ${stageScope.conflictedCount} 个冲突文件不参与全选`);
    return parts.join("；");
  });

  function toggleStageAll() {
    if (stageScope.scopeTotal === 0 || !canStage()) return;
    if (stageScope.state === "checked") {
      if (stageScope.stagedPaths.length === 0) return;
      if (onUnstageAll) onUnstageAll(stageScope.stagedPaths);
      else for (const path of stageScope.stagedPaths) onUnstage(path);
      return;
    }
    if (stageScope.unstagedPaths.length === 0) return;
    if (onStageAll) onStageAll(stageScope.unstagedPaths);
    else for (const path of stageScope.unstagedPaths) onStage(path);
  }

  let multi = $derived(selectedSet.length > 1);
  let allGroupRows = $derived([...groups.conflicted, ...groups.unstaged, ...groups.staged]);
  let selectedKeys = $derived(new Set(selectedSet.map(selectionKey)));
  let multiRows = $derived(multi ? allGroupRows.filter((row) => selectedKeys.has(selectionKey(row))) : []);
  let selectedMatches = $derived(filtering && multi ? matchedRows.filter((row) => selectedKeys.has(selectionKey(row))) : multiRows);
  let outside = $derived(multiRows.length - selectedMatches.length);

  /** 与方向键共用可见顺序。路径搜索、状态筛选或目录折叠时不跳往隐藏的文件。 */
  export function navigationRows(): FileRow[] {
    return rows;
  }

  function keepMatches() {
    if (!onMultiSelect || selectedMatches.length === 0) return;
    const first = selectedMatches.find(isFocus) ?? selectedMatches[0];
    anchor = plain(first);
    onMultiSelect(selectedMatches.map(plain), plain(first));
    list?.focus({ preventScroll: true });
  }

  function clearFilters() {
    statusFilter = "all";
    onQuery("");
    list?.focus({ preventScroll: true });
  }

  let multiTargets = $derived(batchTargets(multiRows));
  let multiPaths = $derived([...new Set(multiRows.map((row) => row.path))]);

  function exitMultiSelect() {
    if (onClearMultiSelect) {
      onClearMultiSelect();
    } else {
      const target = selected ?? selectedSet[0];
      if (target) single(target);
    }
    list?.focus({ preventScroll: true });
  }

  function runBatchStage() {
    if (multiTargets.stage.length === 0 || !canStage()) return;
    if (onBatchStage) onBatchStage(multiTargets.stage);
    else if (onStageAll) onStageAll(multiTargets.stage);
    else onBatch?.("unstaged");
  }

  function runBatchUnstage() {
    if (multiTargets.unstage.length === 0 || !canStage()) return;
    if (onBatchUnstage) onBatchUnstage(multiTargets.unstage);
    else if (onUnstageAll) onUnstageAll(multiTargets.unstage);
    else onBatch?.("staged");
  }

  function runBatchCopyPaths() {
    if (multiPaths.length === 0) return;
    if (onBatchCopyPaths) {
      onBatchCopyPaths(multiPaths);
    } else {
      void navigator.clipboard?.writeText(multiPaths.join("\n"));
    }
  }
  /** Shift 扩展选择的起点：普通选择时落下，扩展过程中不动。 */
  let anchor: FileSelection | null = null;

  function plain(row: FileSelection): FileSelection {
    return { path: row.path, side: row.side };
  }

  /**
   * 焦点行：精确匹配选中的路径与侧；列表冻结期间外壳可能已把选中项挪到另一侧，
   * 此时按路径对应到冻结的那一行，键盘连续暂存时上下键不会跳回列表顶部。
   */
  let focusRow = $derived.by(() => {
    if (!selected) return null;
    const exact = allGroupRows.find((row) => sameSelection(selected, row));
    if (exact || !frozen) return exact ?? null;
    return allGroupRows.find((row) => row.path === selected?.path) ?? null;
  });

  function isFocus(row: FileRow): boolean {
    return focusRow !== null && focusRow.path === row.path && focusRow.side === row.side;
  }

  function focusIndex(): number {
    return rows.findIndex((row) => isFocus(row));
  }

  function isSelected(row: FileRow): boolean {
    return multi ? selectedKeys.has(selectionKey(row)) : isFocus(row);
  }

  /* 单选时起点就是选中文件（含外部切换、Esc 退出多选）；多选期间定位焦点不动起点，
     否则 Shift 扩展的范围会跟着上一个/下一个漂移。 */
  $effect(() => {
    if (!multi && selected) anchor = plain(selected);
  });

  /** 外壳把焦点交回列表（退出多选时）。 */
  export function focusList() {
    list?.focus({ preventScroll: true });
  }

  /** 普通点击、方向键：回到单选，这一行成为新的扩展起点。 */
  function single(row: FileSelection) {
    focusedDirKey = null;
    anchor = plain(row);
    onSelect(plain(row));
  }

  /**
   * Shift+点击、Shift+↑/↓：从起点到目标的连续范围。键盘要接着往下扩展，焦点跟着目标；
   * 鼠标选完是要从头看，焦点落在范围第一个文件。
   */
  function extendTo(row: FileSelection, follow: boolean) {
    if (!onMultiSelect) return single(row);
    anchor ??= selected ?? plain(row);
    const range = rangeSelection(rows, anchor, row);
    onMultiSelect(range, follow ? plain(row) : (range[0] ?? plain(row)));
  }

  /** ⌘/Ctrl+点击：增减这一行。最后一个文件不能减掉，否则主内容区会什么都不显示。 */
  function toggleRow(row: FileSelection) {
    if (!onMultiSelect) return single(row);
    const base = multi ? selectedSet : selected ? [plain(selected)] : [];
    const next = toggleSelection(base, plain(row));
    if (next.length === 0) return;
    const removed = next.length < base.length;
    anchor = plain(row);
    onMultiSelect(next, removed ? (sameSelection(selected, row) ? next[0] : (selected ?? next[0])) : plain(row));
  }

  function selectAll() {
    if (!onMultiSelect || rows.length === 0) return;
    onMultiSelect(rows.map(plain), selected && rows.some((row) => isFocus(row)) ? selected : plain(rows[0]));
  }

  function clickRow(event: MouseEvent, row: FileRow) {
    if (event.shiftKey) extendTo(row, false);
    else if (event.metaKey || event.ctrlKey) toggleRow(row);
    else single(row);
    // 行是虚拟的，滚出窗口就卸载；焦点放在列表上，键盘操作才不会掉到 body。
    list?.focus({ preventScroll: true });
  }

  /**
   * 虚拟行的键：路径只出现一次时按路径记，文件从「未暂存」移到「已暂存」仍是同一个元素，
   * 解冻时能沿位置做位移过渡；同一路径在两个分组都有（部分暂存）时再带上侧别区分。
   */
  let duplicatePaths = $derived.by(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const row of allGroupRows) {
      if (seen.has(row.path)) twice.add(row.path);
      else seen.add(row.path);
    }
    return twice;
  });

  function itemKey(item: Item): string {
    if (item.kind === "header") return `h:${item.side}`;
    if (item.kind === "dir") return `d:${item.key}`;
    return duplicatePaths.has(item.row.path) ? `p:${item.row.side}:${item.row.path}` : `f:${item.row.path}`;
  }

  /** 从外部切换文件时让列表跟上（上一个/下一个、多选堆叠的滚动定位）。 */
  export function revealRow(row: FileSelection) {
    const index = itemIndexOf(row);
    if (index >= 0) reveal(index);
  }

  function itemIndexOf(row: FileSelection): number {
    return items.findIndex((item) => item.kind === "row" && item.row.path === row.path && item.row.side === row.side);
  }

  function dirIndexOf(key: string): number {
    return items.findIndex((item) => item.kind === "dir" && item.key === key);
  }

  function reveal(index: number) {
    const height = viewport > 0 ? viewport : (list?.clientHeight ?? 0);
    const next = scrollIndexIntoView(index, scrollTop, height, ROW_HEIGHT);
    scrollTop = next;
    if (list) list.scrollTop = next;
  }

  function setDirCollapsed(key: string, collapsed: boolean) {
    const next = new Set(collapsedDirs);
    if (collapsed) next.add(key);
    else next.delete(key);
    collapsedDirs = next;
  }

  function toggleDir(key: string) {
    focusedDirKey = key;
    if (filtering) return;
    setDirCollapsed(key, !collapsedDirs.has(key));
  }

  function expandAllDirs() {
    if (filtering || allDirKeys.length === 0) return;
    const next = new Set(collapsedDirs);
    for (const key of allDirKeys) next.delete(key);
    collapsedDirs = next;
  }

  function collapseAllDirs() {
    if (filtering || allDirKeys.length === 0) return;
    const next = new Set(collapsedDirs);
    for (const key of allDirKeys) next.add(key);
    collapsedDirs = next;
  }

  function reportDirConflictExclusion(item: DirItem) {
    if (item.excludedConflicted <= 0) return;
    toasts.info(
      item.paths.length > 0
        ? `目录「${item.label}」操作已自动排除 ${item.excludedConflicted} 个冲突文件`
        : `目录「${item.label}」下仅含 ${item.excludedConflicted} 个冲突文件，已自动排除`,
      { dedupeKey: `dir-conflict-exclude:${item.key}` },
    );
  }

  function runDirStage(item: DirItem) {
    if (item.side !== "unstaged" || !canStage()) return;
    reportDirConflictExclusion(item);
    if (item.paths.length === 0) return;
    if (onStageAll) onStageAll(item.paths);
    else for (const path of item.paths) onStage(path);
  }

  function runDirUnstage(item: DirItem) {
    if (item.side !== "staged" || !canStage()) return;
    reportDirConflictExclusion(item);
    if (item.paths.length === 0) return;
    if (onUnstageAll) onUnstageAll(item.paths);
    else for (const path of item.paths) onUnstage(path);
  }

  function runDirDiscard(item: DirItem) {
    if (item.side === "conflicted" || !canWrite()) return;
    reportDirConflictExclusion(item);
    if (item.paths.length === 0) return;
    if (onDiscardDir) onDiscardDir(item.paths, item.label);
    else onBatchDiscard?.(item.paths);
  }

  function openDirContextMenu(item: DirItem, point: { x: number; y: number }) {
    focusedDirKey = item.key;
    if (onDirContextMenu) {
      onDirContextMenu(
        {
          side: item.side,
          dirPath: item.directory,
          label: item.label,
          paths: item.paths,
          excludedConflicted: item.excludedConflicted,
        },
        point,
      );
      return;
    }
    const excludeSuffix = item.excludedConflicted > 0 ? `（排除 ${item.excludedConflicted} 个冲突）` : "";
    const primaryGroup: ContextMenuEntry[] = [];
    const dangerGroup: ContextMenuEntry[] = [];
    const viewGroup: ContextMenuEntry[] = [];

    if (item.side === "unstaged") {
      primaryGroup.push({
        id: "stage-dir",
        label: `暂存此目录${excludeSuffix}`,
        icon: "plus",
        disabledReason: shownStageDisabled
          ? BUSY_REASON
          : item.paths.length === 0
            ? "此目录下没有可暂存的非冲突文件"
            : undefined,
        run: () => runDirStage(item),
      });
      if (onDiscardDir || onBatchDiscard) {
        dangerGroup.push({
          id: "discard-dir",
          label: `放弃此目录下改动${excludeSuffix}`,
          icon: "undo",
          danger: true,
          disabledReason: shownDisabled
            ? BUSY_REASON
            : item.paths.length === 0
              ? "此目录下没有可放弃的非冲突文件"
              : undefined,
          run: () => runDirDiscard(item),
        });
      }
    } else if (item.side === "staged") {
      primaryGroup.push({
        id: "unstage-dir",
        label: `取消暂存此目录${excludeSuffix}`,
        icon: "minus",
        disabledReason: shownStageDisabled
          ? BUSY_REASON
          : item.paths.length === 0
            ? "此目录下没有可取消暂存的非冲突文件"
            : undefined,
        run: () => runDirUnstage(item),
      });
      if (onDiscardDir || onBatchDiscard) {
        dangerGroup.push({
          id: "discard-dir",
          label: `放弃此目录下改动${excludeSuffix}`,
          icon: "undo",
          danger: true,
          disabledReason: shownDisabled
            ? BUSY_REASON
            : item.paths.length === 0
              ? "此目录下没有可放弃的非冲突文件"
              : undefined,
          run: () => runDirDiscard(item),
        });
      }
    } else {
      primaryGroup.push({
        id: "conflicted-dir-blocked",
        label: "冲突目录不支持批量暂存或放弃",
        icon: "alert",
        disabledReason: "冲突文件需先逐一解决冲突后再暂存",
      });
    }

    viewGroup.push({
      id: "toggle-dir",
      label: item.collapsed ? "展开此目录" : "折叠此目录",
      icon: item.collapsed ? "chevron-down" : "chevron-right",
      disabledReason: filtering ? "筛选期间自动展开匹配目录" : undefined,
      run: () => toggleDir(item.key),
    });

    dirMenu = {
      x: point.x,
      y: point.y,
      entries: joinMenuGroups(primaryGroup, dangerGroup, viewGroup),
      label: `目录 ${item.label} 的操作`,
    };
  }

  // 切回平铺或目录消失时清理目录焦点。
  $effect(() => {
    const mode = viewMode;
    const key = focusedDirKey;
    const currentItems = items;
    if (key && (mode === "flat" || !currentItems.some((item) => item.kind === "dir" && item.key === key))) {
      focusedDirKey = null;
    }
  });

  // 搜索生效时仅定位首个命中文件，不改写用户保存的 collapsedDirs（由 filtering 自动临时展开）。
  let revealedQuery = "";
  // 搜索词与选择由外壳管理，折叠和状态筛选随检出位置切换，拖放与菜单不跨仓。
  const listContexts = new CheckoutContexts<{
    collapsedDirs: Set<string>;
    collapsedSections: Set<SectionSide>;
    statusFilter: StatusFilter;
  }>();
  let lastRepository: string | undefined;
  $effect.pre(() => {
    const next = repository;
    if (next === lastRepository) return;
    untrack(() => {
      if (lastRepository) listContexts.save(lastRepository, { collapsedDirs, collapsedSections, statusFilter });
      lastRepository = next;
      const state = next ? listContexts.restore(next) : undefined;
      collapsedDirs = state?.collapsedDirs ?? new Set();
      collapsedSections = state?.collapsedSections ?? new Set();
      statusFilter = state?.statusFilter ?? "all";
      focusedDirKey = null;
      dirMenu = rowMenu = null;
      statusMenuOpen = false;
      dragState = null;
      dropTargetSide = null;
      anchor = null;
      revealedQuery = "";
    });
  });

  $effect(() => {
    const needle = query.trim();
    const mode = viewMode;
    const first = rows[0];
    if (mode === "flat" || !needle || !first) return;
    const token = `${needle}:${first.path}:${first.side}`;
    if (token === revealedQuery) return;
    revealedQuery = token;
    queueMicrotask(() => reveal(itemIndexOf(first)));
  });

  function toggle(row: FileRow) {
    if (row.unmerged) {
      if (canWrite()) onResolve?.(row.path);
      return;
    }
    if (!canStage()) return;
    if (multi && onBatch && isSelected(row)) onBatch(row.side);
    else toggleRowStage(row);
  }

  /** 单行暂存开关：按复选框当前显示（含乐观值）取反，连续点两次就是暂存再取消。 */
  function toggleRowStage(row: FileRow) {
    if (rowChecked(row)) onUnstage(row.path);
    else onStage(row.path);
  }

  /** 搜索框和列表是同一套选择：回车确认当前或第一条，向下把焦点交进列表。 */
  function onSearchKey(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      onQuery("");
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowDown" && event.key !== "Enter") return;
    if (rows.length === 0) return;
    event.preventDefault();
    const current = focusIndex();
    const next = event.key === "Enter" || current < 0
      ? rows[current >= 0 ? current : 0]
      : current < rows.length - 1
        ? rows[current + 1]
        : null;
    if (next) {
      reveal(itemIndexOf(next));
      single(next);
    }
    list?.focus({ preventScroll: true });
  }

  function focusNavigableItem(itemIdx: number) {
    const target = items[itemIdx];
    if (!target || target.kind === "header") return;
    reveal(itemIdx);
    if (target.kind === "dir") {
      focusedDirKey = target.key;
    } else {
      single(target.row);
    }
  }

  function openFileContextMenu(row: FileRow, point: { x: number; y: number }) {
    if (onContextMenu) {
      onContextMenu(row, point);
      return;
    }
    const primaryGroup: ContextMenuEntry[] = [];
    if (row.unmerged) {
      if (onResolve) {
        primaryGroup.push({
          id: "resolve",
          label: "处理冲突…",
          icon: "merge",
          disabledReason: shownDisabled ? BUSY_REASON : undefined,
          run: () => {
            if (canWrite()) onResolve(row.path);
          },
        });
      }
    } else if (rowChecked(row)) {
      primaryGroup.push({
        id: "unstage",
        label: "取消暂存",
        icon: "minus",
        disabledReason: shownStageDisabled ? BUSY_REASON : undefined,
        run: () => {
          if (canStage()) onUnstage(row.path);
        },
      });
    } else {
      primaryGroup.push({
        id: "stage",
        label: "暂存",
        icon: "plus",
        disabledReason: shownStageDisabled ? BUSY_REASON : undefined,
        run: () => {
          if (canStage()) onStage(row.path);
        },
      });
    }
    if (onStashFile || onBatchStash) {
      primaryGroup.push({
        id: "stash-file",
        label: "仅储藏此文件…",
        icon: "archive",
        disabledReason: row.unmerged
          ? "冲突文件无法单独储藏，请先解决冲突"
          : shownDisabled
            ? BUSY_REASON
            : undefined,
        run: () => {
          if (row.unmerged || !canWrite()) return;
          if (onStashFile) onStashFile(row.path);
          else onBatchStash?.([row.path]);
        },
      });
    }
    const secondaryGroup: ContextMenuEntry[] = [
      {
        id: "copy-path",
        label: "复制相对路径",
        icon: "copy",
        run: () => {
          if (onBatchCopyPaths) onBatchCopyPaths([row.path]);
          else void navigator.clipboard?.writeText(row.path);
        },
      },
    ];
    rowMenu = {
      x: point.x,
      y: point.y,
      entries: joinMenuGroups(primaryGroup, secondaryGroup),
      label: `${splitPath(row.path).name} 的操作`,
    };
  }

  function startFileDrag(event: DragEvent, row: FileRow) {
    if (row.unmerged) {
      event.preventDefault();
      dragState = null;
      dropTargetSide = null;
      toasts.info("存在未解决冲突的文件不可通过拖拽暂存，请先解决冲突", { dedupeKey: "file-list-dnd-conflict" });
      return;
    }
    if (!canStage()) {
      event.preventDefault();
      dragState = null;
      dropTargetSide = null;
      return;
    }
    let paths: string[];
    let excludedConflicts = 0;
    if (multi && isSelected(row)) {
      const unique = new Set<string>();
      for (const member of multiRows) {
        if (member.unmerged) {
          excludedConflicts += 1;
          continue;
        }
        if (member.side === row.side) unique.add(member.path);
      }
      paths = [...unique];
      if (paths.length === 0) {
        event.preventDefault();
        dragState = null;
        dropTargetSide = null;
        toasts.info("存在未解决冲突的文件不可通过拖拽暂存，请先解决冲突", { dedupeKey: "file-list-dnd-conflict" });
        return;
      }
    } else {
      paths = [row.path];
    }
    dragState = { fromSide: row.side, paths, excludedConflicts };
    dropTargetSide = null;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      try {
        event.dataTransfer.setData("application/x-twiglane-files", JSON.stringify(dragState));
        event.dataTransfer.setData("text/plain", paths.join("\n"));
      } catch {
        // 某些测试环境只提供只读 dataTransfer。
      }
    }
  }

  function endFileDrag() {
    dragState = null;
    dropTargetSide = null;
  }

  function isValidDropSide(targetSide: SectionSide): boolean {
    return dragState !== null && targetSide !== "conflicted" && targetSide !== dragState.fromSide;
  }

  function onSectionDragOver(event: DragEvent, targetSide: SectionSide) {
    if (!dragState) return;
    event.preventDefault();
    dropTargetSide = targetSide;
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = isValidDropSide(targetSide) ? "move" : "none";
    }
  }

  function onSectionDrop(event: DragEvent, targetSide: SectionSide) {
    event.preventDefault();
    const activeDrag = dragState;
    dragState = null;
    dropTargetSide = null;
    if (!activeDrag) return;
    if (targetSide === "conflicted") {
      toasts.info("冲突分组不可作为拖放目标，请先解决冲突", { dedupeKey: "file-list-dnd-invalid" });
      return;
    }
    if (targetSide === activeDrag.fromSide) return;
    if (!canStage()) return;
    if (activeDrag.excludedConflicts > 0) {
      toasts.info(`拖拽操作已自动排除 ${activeDrag.excludedConflicts} 个冲突文件`, {
        dedupeKey: "file-list-dnd-conflict-exclude",
      });
    }
    if (targetSide === "staged") {
      if (activeDrag.paths.length > 1) {
        if (onBatchStage) onBatchStage(activeDrag.paths);
        else if (onStageAll) onStageAll(activeDrag.paths);
        else for (const path of activeDrag.paths) onStage(path);
      } else if (activeDrag.paths[0]) {
        onStage(activeDrag.paths[0]);
      }
      return;
    }
    if (activeDrag.paths.length > 1) {
      if (onBatchUnstage) onBatchUnstage(activeDrag.paths);
      else if (onUnstageAll) onUnstageAll(activeDrag.paths);
      else for (const path of activeDrag.paths) onUnstage(path);
    } else if (activeDrag.paths[0]) {
      onUnstage(activeDrag.paths[0]);
    }
  }

  function onKey(event: KeyboardEvent) {
    if (isImeComposing(event)) return;
    if (event.target instanceof Element && event.target.closest("button")) return;
    const activeDirIndex = focusedDirKey !== null ? dirIndexOf(focusedDirKey) : -1;
    const activeDirItem = activeDirIndex >= 0 ? (items[activeDirIndex] as DirItem) : null;
    const current = activeDirItem ? -1 : focusIndex();
    const currentItemIndex = activeDirIndex >= 0 ? activeDirIndex : focusRow ? itemIndexOf(focusRow) : -1;

    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (activeDirItem) {
        event.preventDefault();
        const element = list?.querySelector<HTMLElement>(`.file-dir[data-dir-key="${CSS.escape(activeDirItem.key)}"]`);
        const rect = element?.getBoundingClientRect();
        openDirContextMenu(activeDirItem, rect ? { x: rect.left + 24, y: rect.bottom - 4 } : { x: 120, y: 120 });
        return;
      }
      if (current >= 0) {
        event.preventDefault();
        const element = list?.querySelector<HTMLElement>('.file-row[aria-selected="true"]');
        const rect = element?.getBoundingClientRect();
        openFileContextMenu(rows[current], rect ? { x: rect.left + 24, y: rect.bottom - 4 } : { x: 120, y: 120 });
        return;
      }
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "a") {
      event.preventDefault();
      selectAll();
      return;
    }
    if (event.key === "Escape" && multi && selected) {
      event.preventDefault();
      event.stopPropagation();
      exitMultiSelect();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "/" && !event.shiftKey) {
      event.preventDefault();
      document.getElementById(searchId)?.focus();
      return;
    }

    // 目录与嵌套树模式下的左右键展开/折叠与父子跳转（R1）。
    if (viewMode !== "flat" && !event.shiftKey && currentItemIndex >= 0) {
      const currentItem = items[currentItemIndex];
      if (event.key === "ArrowRight" && currentItem?.kind === "dir") {
        event.preventDefault();
        if (currentItem.collapsed && !filtering) {
          setDirCollapsed(currentItem.key, false);
        } else {
          const nextItem = items[currentItemIndex + 1];
          if (nextItem && nextItem.kind !== "header" && nextItem.parentKey === currentItem.key) {
            focusNavigableItem(currentItemIndex + 1);
          }
        }
        return;
      }
      if (event.key === "ArrowLeft") {
        if (currentItem?.kind === "dir" && !currentItem.collapsed && !filtering) {
          event.preventDefault();
          setDirCollapsed(currentItem.key, true);
          return;
        }
        if (currentItem && currentItem.kind !== "header" && currentItem.parentKey !== null) {
          event.preventDefault();
          const parentIdx = dirIndexOf(currentItem.parentKey);
          if (parentIdx >= 0) focusNavigableItem(parentIdx);
          return;
        }
      }
    }

    if (activeDirItem && (event.key === " " || event.key === "Enter") && !event.shiftKey) {
      event.preventDefault();
      if (!filtering) setDirCollapsed(activeDirItem.key, !activeDirItem.collapsed);
      return;
    }

    if (event.key === " " && current >= 0) {
      event.preventDefault();
      toggle(rows[current]);
      return;
    }
    // 冲突行回车直接打开这个文件的冲突处理（分组头「去处理」已删，逐文件入口保留在行内）。
    if (event.key === "Enter" && !event.shiftKey && current >= 0 && rows[current].unmerged && onResolve) {
      event.preventDefault();
      if (canWrite()) onResolve(rows[current].path);
      return;
    }

    // Shift 翻页与方向键同样只选可见文件，不把目录作为端点。
    const page = pageStride(viewport || list?.clientHeight || 0, ROW_HEIGHT);
    if (event.shiftKey && ["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(event.key)) {
      const move = nextIndex(current, event.key, rows.length, page);
      if (move === null) return;
      event.preventDefault();
      const row = rows[move];
      if (!row) return;
      focusedDirKey = null;
      reveal(itemIndexOf(row));
      extendTo(row, true);
      return;
    }

    // 目录与嵌套树模式下，↑/↓/j/k/Home/End 在目录行与可见文件行之间移动（自动跳过折叠子树）。
    if (viewMode !== "flat") {
      const navPos = currentItemIndex >= 0 ? navigableIndexes.indexOf(currentItemIndex) : -1;
      if ((event.key === "ArrowUp" || event.key === "k") && !event.shiftKey && navPos === 0) {
        event.preventDefault();
        document.getElementById(searchId)?.focus();
        return;
      }
      const nextNavPos = nextIndex(navPos, event.key, navigableIndexes.length, page);
      if (nextNavPos === null) return;
      event.preventDefault();
      focusNavigableItem(navigableIndexes[nextNavPos]);
      return;
    }

    if ((event.key === "ArrowUp" || event.key === "k") && !event.shiftKey && current === 0) {
      event.preventDefault();
      document.getElementById(searchId)?.focus();
      return;
    }
    const move = nextIndex(current, event.key, rows.length, page);
    if (move === null) return;
    event.preventDefault();
    const row = rows[move];
    if (!row) return;
    reveal(itemIndexOf(row));
    single(row);
  }
</script>

<!-- 主工具行：全宽自适应搜索 + 状态筛选 + 排列切换。 -->
<div class="file-tools">
  <div class="field sm">
    <Icon name="search" size={14} />
    <input
      id={searchId}
      aria-label="搜索改动文件"
      placeholder="搜索文件"
      autocomplete="off"
      spellcheck="false"
      value={query}
      oninput={(event) => onQuery((event.currentTarget as HTMLInputElement).value)}
      onkeydown={onSearchKey}
    />
    {#if query}
      {#if total > 0}
        <span class="field-count" title={`当前匹配 ${matchedRows.length} 条，共 ${total} 条`}>{matchedRows.length}/{total}</span>
      {/if}
      <button type="button" class="field-clear" aria-label={TERMS.clearSearch} onclick={() => onQuery("")}>
        <Icon name="x" size={12} />
      </button>
    {/if}
  </div>
  <div class="menu-anchor status-filter-anchor" bind:this={statusMenuAnchor}>
    <button
      type="button"
      class="icon-btn sm status-filter-btn"
      data-active={statusFilter !== "all" ? "true" : undefined}
      aria-label="按变更状态筛选"
      aria-haspopup="menu"
      aria-expanded={statusMenuOpen}
      title={statusFilter === "all" ? "按变更状态筛选" : `当前状态筛选：${STATUS_FILTER_LABEL[statusFilter]}（点击切换）`}
      bind:this={statusMenuTrigger}
      onclick={(event) => void toggleStatusMenu(event.detail === 0)}
      onkeydown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          void toggleStatusMenu(true);
        }
      }}
    >
      <Icon name="filter" size={14} />
    </button>
    {#if statusMenuOpen}
      <div
        class="menu status-filter-menu"
        role="menu"
        tabindex="-1"
        aria-label="变更状态筛选"
        style={statusMenuStyle}
        bind:this={statusMenu}
        onkeydown={onStatusMenuKey}
      >
        {#each STATUS_FILTERS as option (option.id)}
          <button
            type="button"
            class="menu-item"
            role="menuitemradio"
            aria-checked={statusFilter === option.id}
            onclick={() => selectStatusFilter(option.id)}
          >
            <span class="status-check" aria-hidden="true">
              {#if statusFilter === option.id}<Icon name="check" size={13} />{/if}
            </span>
            <span>{option.label}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>
  <div class="segmented icon-segmented" role="group" aria-label="文件排列">
    <button
      type="button"
      aria-pressed={viewMode === "flat"}
      aria-label="列表"
      data-file-view-mode="flat"
      title="平铺列表"
      onclick={() => setChangesListMode("flat")}
    ><Icon name="list" size={14} /></button>
    <button
      type="button"
      aria-pressed={viewMode === "tree"}
      aria-label="目录"
      data-file-view-mode="tree"
      title="目录树"
      onclick={() => setChangesListMode("tree")}
    ><Icon name="folder" size={14} /></button>
  </div>
</div>
{#if pendingSubmodules.length > 0 && onSubmoduleUpdate}
  <div class="submodule-bar" role="region" aria-label="子模块" data-submodule-bar>
    <div class="submodule-bar-head">
      <Icon name="package" size={12} />
      <span>{pendingSubmodules.length} 个子模块需要初始化或更新</span>
      <span class="spacer"></span>
      {#if pendingSubmodules.length > 1}
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          disabled={shownDisabled}
          title={shownDisabled ? BUSY_REASON : "初始化并更新全部所列子模块"}
          data-submodule-update-all
          onclick={() => {
            if (canWrite()) onSubmoduleUpdate?.(pendingSubmodules.map((entry) => entry.path));
          }}
        ><Icon name="download" size={12} />全部更新</button>
      {/if}
    </div>
    {#each pendingSubmodules as entry (entry.path)}
      <div class="submodule-bar-row" data-submodule-row={entry.path}>
        <code title={entry.path}>{entry.path}</code>
        <span class="file-tag submodule attention" data-submodule-state={entry.state}>{SUBMODULE_STATE_LABEL[entry.state]}</span>
        <span class="spacer"></span>
        <button
          type="button"
          class="tree-submodule-action"
          disabled={shownDisabled}
          title={shownDisabled ? BUSY_REASON : `${submoduleActionLabel(entry)}子模块 ${entry.path}`}
          onclick={() => {
            if (canWrite()) onSubmoduleUpdate?.([entry.path]);
          }}
        >{submoduleActionLabel(entry)}</button>
      </div>
    {/each}
  </div>
{/if}
<!-- 第二层精简控制区：全选暂存、计数摘要、激活状态筛选与目录树展开/折叠收口到单行，多选时原位切换为批量操作条。 -->
{#if total > 0 || statusFilter !== "all"}
  <div
    class="file-stage-bar"
    class:is-hidden={multi}
    hidden={multi}
    aria-hidden={multi ? "true" : undefined}
    data-stage-bar
    data-stage-queue={frozen ? "busy" : undefined}
  >
    {#if total > 0}
      <button
        type="button"
        role="checkbox"
        class="file-stage-toggle"
        data-stage-all
        aria-checked={stageAllAriaChecked}
        aria-label={stageAllLabel}
        disabled={shownStageDisabled || stageScope.scopeTotal === 0}
        title={stageAllTitle}
        onclick={toggleStageAll}
      >
        <span
          class="file-check"
          class:checked={stageScope.state === "checked"}
          class:indeterminate={stageScope.state === "indeterminate"}
          aria-hidden="true"
        >
          {#if stageScope.state === "checked"}
            <Icon name="check" size={11} />
          {:else if stageScope.state === "indeterminate"}
            <Icon name="minus" size={11} />
          {/if}
        </span>
        <span class="file-stage-label">{filtering ? "筛选内全选" : "全选暂存"}</span>
      </button>
    {/if}
    {#if statusFilter !== "all"}
      <span class="status-filter-pill" role="status">
        <span class="status-filter-chip" title={`按状态筛选：${STATUS_FILTER_LABEL[statusFilter]}（${matchedRows.length}/${total}）`}>
          <span>状态：{STATUS_FILTER_LABEL[statusFilter]}</span>
        </span>
        <button
          type="button"
          class="status-filter-clear-btn"
          aria-label="清除状态筛选"
          title="清除状态筛选"
          onclick={() => (statusFilter = "all")}
        >
          <Icon name="x" size={11} />
        </button>
      </span>
    {/if}
    <span class="spacer"></span>
    {#if total > 0}
      <span class="file-stage-keys" data-stage-keys title="焦点在改动列表时，按空格暂存或取消暂存当前文件"><Kbd keys="Space" /></span>
      <span class="file-stage-summary" title={stageSummaryTitle}>{stageBarSummary}</span>
    {/if}
    {#if hasAnyDirs}
      <div class="file-tree-controls" role="group" aria-label="目录展开控制" data-tree-controls>
        <button
          type="button"
          class="icon-btn xs"
          aria-label="全部展开"
          title={filtering ? "筛选期间已自动展开匹配目录" : "展开全部目录"}
          disabled={filtering || allDirsExpanded}
          onclick={expandAllDirs}
        >
          <Icon name="chevron-down" size={12} />
        </button>
        <button
          type="button"
          class="icon-btn xs"
          aria-label="全部折叠"
          title={filtering ? "筛选期间保持匹配目录展开" : "折叠全部目录"}
          disabled={filtering || allDirsCollapsed}
          onclick={collapseAllDirs}
        >
          <Icon name="chevron-right" size={12} />
        </button>
      </div>
    {/if}
  </div>
{/if}
{#if multi}
  <div class="file-batch-bar" role="region" aria-label="多选批量操作">
    <div class="file-batch-summary">
      <strong>已选中 {selectedSet.length} 项</strong>
      {#if multiTargets.conflicts > 0}
        <span class="file-batch-note" title="冲突文件不参与批量暂存或放弃">含 {multiTargets.conflicts} 个冲突</span>
      {/if}
      <span class="spacer"></span>
      <span class="file-batch-keys" data-batch-keys><Kbd keys="Esc" /><span>退出</span></span>
      <button
        type="button"
        class="icon-btn sm file-batch-exit"
        aria-label="退出多选"
        title="退出多选"
        onclick={exitMultiSelect}
      >
        <Icon name="x" size={13} />
      </button>
    </div>
    {#if outside > 0}
      <div class="file-batch-scope">
        <span role="status">含筛选外 {outside} 项</span>
        {#if selectedMatches.length && onMultiSelect}
          <button type="button" class="btn btn-sm btn-ghost" onclick={keepMatches}>仅保留匹配项</button>
        {/if}
        {#if matchedRows.length}
          <button type="button" class="btn btn-sm btn-ghost" onclick={clearFilters}>清除筛选</button>
        {/if}
      </div>
    {/if}
    <FileBatchActions
      stageCount={multiTargets.stage.length}
      unstageCount={multiTargets.unstage.length}
      discardCount={multiTargets.discard.length}
      conflictCount={multiTargets.conflicts}
      disabled={shownDisabled}
      stageDisabled={shownStageDisabled}
      onStage={onBatchStage || onStageAll || onBatch ? runBatchStage : undefined}
      onUnstage={onBatchUnstage || onUnstageAll || onBatch ? runBatchUnstage : undefined}
      onDiscard={onBatchDiscard ? () => { if (canWrite()) onBatchDiscard?.(multiTargets.discard); } : undefined}
    >
      {#if onBatchStash && multiPaths.length > 0}
        <button
          type="button"
          class="btn btn-ghost btn-sm secondary-action"
          data-batch-stash
          disabled={shownDisabled || multiTargets.conflicts > 0}
          aria-label="仅储藏所选文件…"
          title={shownDisabled
            ? BUSY_REASON
            : multiTargets.conflicts > 0
              ? "所选文件包含冲突，无法局部临时保存"
              : `仅储藏选中的 ${multiPaths.length} 个文件`}
          onclick={() => {
            if (multiTargets.conflicts === 0 && canWrite()) onBatchStash?.(multiPaths);
          }}
        >
          <Icon name="archive" size={14} /><span>储藏</span>
        </button>
      {/if}
      {#if onBatchExportPatch && multiPaths.length > 0}
        <button
          type="button"
          class="btn btn-ghost btn-sm secondary-action"
          data-batch-export-patch
          disabled={shownDisabled}
          aria-label="导出所选文件为补丁"
          title={shownDisabled ? BUSY_REASON : `将选中的 ${multiPaths.length} 个文件导出为 .patch 补丁`}
          onclick={() => {
            if (canWrite()) onBatchExportPatch?.(multiPaths);
          }}
        >
          <Icon name="download" size={14} /><span>补丁</span>
        </button>
      {/if}
      <button
        type="button"
        class="btn btn-ghost btn-sm secondary-action"
        aria-label="复制已选路径"
        title={`复制 ${multiPaths.length} 个文件路径`}
        onclick={runBatchCopyPaths}
      >
        <Icon name="copy" size={14} /><span>复制路径</span>
      </button>
    </FileBatchActions>
  </div>
{/if}
{#if dragState}
  {@const targetSide = dragState.fromSide === "unstaged" ? "staged" : "unstaged"}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="file-drop-zone"
    class:active={dropTargetSide === targetSide}
    data-drop-zone={targetSide}
    role="region"
    aria-label={targetSide === "staged" ? "拖放到此处暂存文件" : "拖放到此处取消暂存文件"}
    ondragover={(event) => onSectionDragOver(event, targetSide)}
    ondragleave={() => {
      if (dropTargetSide === targetSide) dropTargetSide = null;
    }}
    ondrop={(event) => onSectionDrop(event, targetSide)}
  >
    <Icon name={targetSide === "staged" ? "plus" : "minus"} size={13} />
    <span>
      {targetSide === "staged"
        ? `松开以暂存 ${dragState.paths.length} 个文件`
        : `松开以取消暂存 ${dragState.paths.length} 个文件`}
    </span>
  </div>
{/if}
<div
  class="file-list"
  use:rememberScroll={repository ? repository + ":changes-list" : null}
  role="listbox"
  aria-label="改动文件"
  aria-multiselectable={onMultiSelect ? "true" : undefined}
  tabindex="0"
  bind:this={list}
  onkeydown={onKey}
  onscroll={(event) => {
    scrollTop = event.currentTarget.scrollTop;
    const h = event.currentTarget.clientHeight;
    if (h > 0 && h !== viewport) viewport = h;
  }}
  bind:clientHeight={viewport}
>
  {#if total === 0}
    <div class="empty">
      <span class="empty-icon ok"><Icon name="check-circle" size={24} /></span>
      <strong>工作区很干净</strong>
    </div>
  {:else if matchedRows.length === 0 && statusFilter !== "all"}
    <!-- 空状态：变更状态筛选（可叠加关键词）没有命中。 -->
    <div class="empty">
      <span class="empty-icon"><Icon name="filter" size={22} /></span>
      <strong>没有符合「{STATUS_FILTER_LABEL[statusFilter]}」的文件</strong>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        onclick={() => {
          statusFilter = "all";
          if (query.trim()) onQuery("");
        }}
      >清除筛选</button>
    </div>
  {:else if matchedRows.length === 0 && query.trim() !== ""}
    <!-- 空状态二：筛选没有结果。下一步是清掉筛选，而不是换一个范围。 -->
    <div class="empty">
      <span class="empty-icon"><Icon name="search" size={22} /></span>
      <strong>没有匹配的文件</strong>
      <button type="button" class="btn btn-secondary btn-sm" onclick={() => onQuery("")}>清除筛选</button>
    </div>
  {:else if matchedRows.length === 0}
    <!-- 本来就没有文件。 -->
    <div class="empty">
      <span class="empty-icon ok"><Icon name="check-circle" size={22} /></span>
      <strong>没有可显示的文件</strong>
    </div>
  {:else}
    <div
      class="virtual-space"
      class:settling
      data-frozen={frozen ? "" : undefined}
      style={`height:${items.length * ROW_HEIGHT}px`}
    >
      {#each visible as item, index (itemKey(item))}
        {@const top = (range.start + index) * ROW_HEIGHT}
        {#if item.kind === "header"}
          {@const shownCount = item.side === "unstaged" ? unstagedShown.length : item.side === "staged" ? stagedShown.length : conflictedShown.length}
          {@const hiddenCount = item.count - shownCount}
          {@const descriptionId = filtering ? `${listId}-group-${item.side}` : undefined}
          {@const action = item.side === "unstaged" ? "暂存" : "取消暂存"}
          {@const description = hiddenCount > 0
            ? `${action}整组 ${item.count} 个文件，含筛选外 ${hiddenCount} 个`
            : `${action}匹配的 ${item.count} 个文件`}
          <!-- 分区之间一条细线：冲突/未暂存/已暂存三段在同一个列表里滚动，靠线而不是靠更多留白分区。
               第一条上面就是搜索框，不画线。 -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="file-group"
            class:first={range.start + index === 0}
            class:collapsed={item.collapsed}
            class:drop-target-active={dragState !== null && dropTargetSide === item.side && isValidDropSide(item.side)}
            class:drop-target-invalid={dragState !== null && dropTargetSide === item.side && !isValidDropSide(item.side)}
            data-section-side={item.side}
            role="presentation"
            style={`top:${top}px;height:${ROW_HEIGHT}px`}
            ondragover={(event) => onSectionDragOver(event, item.side)}
            ondrop={(event) => onSectionDrop(event, item.side)}
          >
            <button
              type="button"
              class="file-group-toggle"
              aria-expanded={!item.collapsed}
              aria-label={`${sectionLabel(item.side)}（${item.count}）`}
              title={item.collapsed ? `展开${sectionLabel(item.side)}` : `折叠${sectionLabel(item.side)}`}
              onclick={() => toggleSection(item.side)}
            >
              <Icon name={item.collapsed ? "chevron-right" : "chevron-down"} size={13} />
              <span>{sectionLabel(item.side)}</span>
              <span class="count" class:danger={item.side === "conflicted"}>{item.count}</span>
            </button>
            <span class="spacer"></span>
            {#if descriptionId && item.side !== "conflicted"}
              <span class="sr-only" id={descriptionId}>{description}</span>
            {/if}
            {#if item.side === "unstaged" && onStageAll && item.paths.length > 0}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                disabled={shownStageDisabled}
                aria-label="全部暂存"
                aria-describedby={descriptionId}
                title={shownStageDisabled ? BUSY_REASON : filtering ? description : "暂存列表中所有未暂存文件（冲突文件除外）"}
                onclick={() => {
                  if (canStage()) onStageAll?.(item.paths);
                }}
              >
                <Icon name="plus" size={13} /><span class="file-group-action">{hiddenCount > 0 ? `暂存整组 · ${item.count}` : filtering ? `暂存 ${item.count} 个` : "全部暂存"}</span>
              </button>
            {:else if item.side === "staged" && onUnstageAll && item.paths.length > 0}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                disabled={shownStageDisabled}
                aria-label="全部取消暂存"
                aria-describedby={descriptionId}
                title={shownStageDisabled ? BUSY_REASON : filtering ? description : "把列表中所有已暂存文件移回未暂存"}
                onclick={() => {
                  if (canStage()) onUnstageAll?.(item.paths);
                }}
              >
                <Icon name="minus" size={13} /><span class="file-group-action">{hiddenCount > 0 ? `整组取消 · ${item.count}` : filtering ? `取消暂存 ${item.count} 个` : "全部取消暂存"}</span>
              </button>
            {/if}
          </div>
        {:else if item.kind === "dir"}
          {@const dirFocused = focusedDirKey === item.key}
          {@const excludeHint = item.excludedConflicted > 0 ? `（自动排除 ${item.excludedConflicted} 个冲突文件）` : ""}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="file-dir"
            class:focused={dirFocused}
            class:drop-target-active={dragState !== null && dropTargetSide === item.side && isValidDropSide(item.side)}
            role="presentation"
            data-section-side={item.side}
            data-dir-key={item.key}
            data-dir-path={item.directory}
            data-depth={item.depth}
            data-dir-focused={dirFocused ? "true" : undefined}
            style={`top:${top}px;height:${ROW_HEIGHT}px${viewMode === "tree" && item.depth > 0 ? `;padding-left:${8 + item.depth * 12}px` : ""}`}
            ondragover={(event) => onSectionDragOver(event, item.side)}
            ondrop={(event) => onSectionDrop(event, item.side)}
            oncontextmenu={(event) => {
              event.preventDefault();
              openDirContextMenu(item, { x: event.clientX, y: event.clientY });
            }}
          >
            <button
              type="button"
              class="dir-name"
              aria-expanded={!item.collapsed}
              title={item.directory || "仓库根目录"}
              onclick={() => {
                toggleDir(item.key);
                list?.focus({ preventScroll: true });
              }}
            >
              <Icon name={item.collapsed ? "chevron-right" : "chevron-down"} size={13} />
              <span class="dir-label">{#if query.trim()}{#each matchParts(item.label, query) as part}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}{:else}{item.label}{/if}</span>
              <span class="count">{item.count}</span>
            </button>
            <span class="spacer"></span>
            {#if item.side === "unstaged" && item.paths.length > 0 && onStageAll}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                aria-label={`暂存 ${item.label}`}
                disabled={shownStageDisabled}
                title={shownStageDisabled ? BUSY_REASON : `暂存 ${item.label} 下 ${item.paths.length} 个文件${excludeHint}`}
                onclick={(event) => {
                  event.stopPropagation();
                  runDirStage(item);
                }}
              >暂存</button>
            {:else if item.side === "staged" && item.paths.length > 0 && onUnstageAll}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                aria-label={`取消暂存 ${item.label}`}
                disabled={shownStageDisabled}
                title={shownStageDisabled ? BUSY_REASON : `取消暂存 ${item.label} 下 ${item.paths.length} 个文件${excludeHint}`}
                onclick={(event) => {
                  event.stopPropagation();
                  runDirUnstage(item);
                }}
              >取消暂存</button>
            {/if}
          </div>
        {:else}
          {@const row = item.row}
          {@const mark = rowMark(row)}
          {@const parts = splitPath(row.path)}
          {@const checked = rowChecked(row)}
          {@const queued = optimisticSide(row.path) !== undefined}
          {@const rowSection: SectionSide = row.unmerged ? "conflicted" : row.side}
          {@const rowDragging = dragState !== null && dragState.fromSide === row.side && dragState.paths.includes(row.path)}
          <div
            class="file-row"
            class:is-dragging={rowDragging}
            class:drop-target-active={dragState !== null && dropTargetSide === rowSection && isValidDropSide(rowSection)}
            role="option"
            data-section-side={rowSection}
            data-stage-pending={queued ? "" : undefined}
            data-drag-blocked={row.unmerged ? "conflict" : undefined}
            data-depth={viewMode === "tree" ? item.depth : undefined}
            aria-label={row.path}
            style={`top:${top + ROW_GAP / 2}px;height:${ROW_HEIGHT - ROW_GAP}px${viewMode === "tree" && item.depth > 0 ? `;padding-left:${8 + item.depth * 12}px` : ""}`}
            aria-selected={isSelected(row)}
            data-member={multi && isSelected(row) && !isFocus(row) ? "" : undefined}
            tabindex="-1"
            draggable={!shownStageDisabled}
            title={row.originalPath ? `${row.originalPath} → ${row.path}` : row.path}
            ondragstart={(event) => startFileDrag(event, row)}
            ondragend={endFileDrag}
            ondragover={(event) => onSectionDragOver(event, rowSection)}
            ondrop={(event) => onSectionDrop(event, rowSection)}
            onclick={(event) => clickRow(event, row)}
            ondblclick={(event) => {
              if (!event.shiftKey && !event.ctrlKey && !event.metaKey) toggle(row);
            }}
            oncontextmenu={(event) => {
              event.preventDefault();
              // 右键已选文件作用于全部选中，右键别的文件变为单选它。
              if (!(multi && isSelected(row))) single(row);
              openFileContextMenu(row, { x: event.clientX, y: event.clientY });
            }}
            onkeydown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                single(row);
              }
            }}
          >
            <button
              type="button"
              role="checkbox"
              class="file-check"
              class:checked
              class:pending={queued}
              disabled={shownStageDisabled || row.unmerged}
              aria-checked={checked}
              aria-busy={queued ? "true" : undefined}
              aria-label={row.unmerged
                ? `暂存 ${row.path}（存在未解决冲突）`
                : checked
                  ? `取消暂存 ${row.path}`
                  : `暂存 ${row.path}`}
              tabindex="-1"
              title={shownStageDisabled
                ? BUSY_REASON
                : row.unmerged
                  ? "存在未解决冲突，请先处理冲突"
                  : queued
                    ? checked
                      ? "已排队暂存，再点一次取消"
                      : "已排队取消暂存，再点一次恢复暂存"
                    : checked
                      ? "取消暂存此文件"
                      : "暂存此文件"}
              onclick={(event) => {
                event.stopPropagation();
                if (row.unmerged) return;
                if (canStage()) toggleRowStage(row);
                list?.focus({ preventScroll: true });
              }}
              ondblclick={(event) => event.stopPropagation()}
            >
              {#if checked}
                <Icon name="check" size={11} />
              {/if}
            </button>
            <span class={`st ${mark.tone}`} title={mark.label} aria-label={mark.label}>{mark.letter}</span>
            <span class="file-name">
              <span class="fn">{#if query.trim()}{#each matchParts(parts.name, query) as part}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}{:else}{parts.name}{/if}</span>
              {#if row.originalPath}
                <span class="fd from" title={`重命名自 ${row.originalPath}`}>← {row.originalPath}</span>
              {:else if parts.dir && viewMode !== "tree"}
                <span class="fd"><bdi>{#if query.trim()}{#each matchParts(parts.dir, query) as part}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}{:else}{parts.dir}{/if}</bdi></span>
              {/if}
            </span>
            {#if row.submodule}
              {@const entry = submoduleByPath.get(row.path)}
              <span
                class="file-tag submodule"
                class:attention={row.submodule.modified || row.submodule.commitChanged}
                data-submodule-tag
                title="子模块（gitlink）：差异显示新旧提交；子模块内的修改需要打开子模块查看"
              >{submoduleChangeLabel(row.submodule, entry)}</span>
              {#if onOpenSubmodule && entry && entry.state !== "uninitialized"}
                <button
                  type="button"
                  class="tree-submodule-action"
                  title="把子模块作为独立仓库打开"
                  onclick={(event) => {
                    event.stopPropagation();
                    onOpenSubmodule?.(row.path);
                  }}
                >打开</button>
              {/if}
            {/if}
            {#if row.rebuilt}
              <span class="file-tag rebuilt" title="起点里有这个路径，工作区里现在是重建后的未跟踪文件；行数只统计重建后的内容，不是纯新增">工作区重建</span>
            {/if}
            <LineCounts stat={row.side === "staged" ? row.stagedLines : row.unstagedLines} hideBinary />
            {#if row.unmerged}
              <button
                type="button"
                class="row-action"
                disabled={shownDisabled || !onResolve}
                aria-label="处理"
                title={shownDisabled ? BUSY_REASON : "在分支合并里逐处处理这个文件"}
                onclick={(event) => {
                  event.stopPropagation();
                  if (canWrite()) onResolve?.(row.path);
                }}
              >
                <Icon name="merge" size={14} />
              </button>
            {:else if !checked}
              <button
                type="button"
                class="row-action"
                disabled={shownStageDisabled}
                aria-label="暂存"
                title={shownStageDisabled ? BUSY_REASON : "暂存"}
                onclick={(event) => {
                  event.stopPropagation();
                  toggle(row);
                }}
              >
                <Icon name="plus" size={14} />
              </button>
            {:else}
              <button
                type="button"
                class="row-action"
                disabled={shownStageDisabled}
                aria-label="取消暂存"
                title={shownStageDisabled ? BUSY_REASON : "取消暂存"}
                onclick={(event) => {
                  event.stopPropagation();
                  toggle(row);
                }}
              >
                <Icon name="minus" size={14} />
              </button>
            {/if}
          </div>
        {/if}
      {/each}
    </div>
  {/if}
</div>
{#if stagedOffscreenBelow}
  <button
    type="button"
    class="staged-jump-bar"
    data-staged-jump
    aria-label={`跳转到已暂存（${stagedOffscreenCount} 个文件）`}
    title={`下方有 ${stagedOffscreenCount} 个已暂存文件，点击滚动到已暂存分组`}
    onclick={jumpToStagedSection}
  >
    <span class="staged-jump-lead">
      <Icon name="check-circle" size={12} />
      <span>已暂存 {stagedOffscreenCount}</span>
    </span>
    <span class="staged-jump-action">
      <span>跳转</span>
      <Icon name="arrow-down" size={11} />
    </span>
  </button>
{/if}
{#if dirMenu}
  <ContextMenu request={dirMenu} onClose={() => (dirMenu = null)} />
{/if}
{#if rowMenu}
  <ContextMenu request={rowMenu} onClose={() => (rowMenu = null)} />
{/if}

<style>
  .status-filter-anchor {
    position: relative;
    flex: none;
  }

  .status-filter-btn[data-active="true"] {
    color: var(--accent-text);
    background: var(--accent-soft);
  }

  .status-filter-menu {
    width: max-content;
    min-width: 148px;
    padding: var(--space-4);
    z-index: var(--z-menu);
  }

  .status-filter-menu .menu-item {
    align-items: center;
    gap: var(--space-8);
    min-height: var(--menu-item-height);
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-sm);
    white-space: nowrap;
  }

  .status-filter-menu .menu-item > .status-check {
    display: inline-flex;
    flex-direction: row;
    align-items: center;
    justify-content: center;
    width: var(--icon-14);
    height: var(--icon-14);
    flex: none;
    color: var(--accent-text);
  }

  .status-filter-menu .menu-item > span:not(.status-check) {
    display: block;
    flex: 1 0 auto;
    white-space: nowrap;
    font-weight: var(--weight-normal);
  }

  .status-filter-menu .menu-item[aria-checked="true"] > span:not(.status-check) {
    font-weight: var(--weight-medium);
    color: var(--fg);
  }

  .status-filter-pill {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    max-width: 140px;
    padding: 0 var(--space-2) 0 var(--space-6);
    height: var(--control-h-20);
    border-radius: var(--radius-pill);
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: var(--text-xs);
    flex: 0 1 auto;
    min-width: 0;
  }

  .status-filter-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    color: var(--accent-text);
    font-weight: var(--weight-medium);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .status-filter-clear-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    flex: none;
    border: 0;
    border-radius: var(--radius-pill);
    background: transparent;
    color: inherit;
    cursor: pointer;
    transition: var(--transition-colors);
  }

  .status-filter-clear-btn:hover {
    background: var(--hover);
  }

  .status-filter-clear-btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }

  .file-stage-bar {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    padding: var(--space-4) var(--space-8) var(--space-4) var(--space-12);
    border-bottom: 1px solid var(--border);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    flex: none;
    min-width: 0;
    container-type: inline-size;
    container-name: file-stage-bar;
  }

  .file-stage-bar.is-hidden {
    display: none;
  }

  .file-tree-controls {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    flex: none;
  }

  .file-tree-controls .icon-btn.xs {
    width: var(--control-h-20);
    height: var(--control-h-20);
    padding: 0;
  }

  .file-drop-zone {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-6);
    margin: var(--space-4) var(--space-8);
    padding: var(--space-6) var(--space-8);
    border: 1px dashed var(--accent);
    border-radius: var(--radius-sm);
    background: var(--accent-softer);
    color: var(--accent-text);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    flex: none;
    transition: var(--transition-colors);
  }

  .file-drop-zone.active {
    background: var(--accent-soft);
    border-style: solid;
  }

  .file-group.drop-target-active,
  .file-dir.drop-target-active,
  .file-row.drop-target-active {
    background: var(--accent-softer);
    box-shadow: inset 2px 0 0 var(--accent);
  }

  .file-group.drop-target-invalid {
    background: var(--danger-soft);
    box-shadow: inset 2px 0 0 var(--danger);
  }

  .file-row.is-dragging {
    opacity: 0.45;
  }

  .file-stage-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--space-8);
    flex: none;
    padding: var(--space-2) var(--space-4);
    margin-left: calc(var(--space-4) * -1);
    border: 0;
    border-radius: var(--radius-xs);
    background: transparent;
    color: var(--fg);
    font: inherit;
    font-weight: var(--weight-medium);
    cursor: pointer;
    transition: var(--transition-colors);
  }

  .file-stage-toggle:hover:not(:disabled) {
    background: var(--hover);
  }

  .file-stage-toggle:hover:not(:disabled) .file-check:not(.checked, .indeterminate) {
    border-color: var(--accent);
  }

  .file-stage-toggle:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }

  .file-stage-toggle:disabled {
    color: var(--fg-subtle);
    cursor: not-allowed;
  }

  .file-stage-toggle:disabled .file-check {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }

  .file-stage-label {
    white-space: nowrap;
  }

  .file-stage-summary {
    color: var(--fg-subtle);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }

  /* 按键提示按需让位：窄栏里先收起它，而不是挤压暂存统计。 */
  .file-stage-keys,
  .file-batch-keys {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    min-width: 0;
    overflow: hidden;
    color: var(--fg-subtle);
    white-space: nowrap;
  }

  .file-stage-keys {
    flex: none;
    margin-right: var(--space-8);
  }

  /* 置于 .file-stage-keys 基础规则之后，确保窄栏容器查询（同特异度）稳定覆盖 display: inline-flex。 */
  @container file-stage-bar (max-width: 260px) {
    .file-stage-keys {
      display: none;
    }
  }

  /* 已入队、尚未写入的勾选：稍淡一些，表明结果还在路上。 */
  .file-check.pending {
    opacity: 0.7;
  }

  /* 队列清空、列表解冻时行沿位置滑到新分组（仅此时，滚动与筛选不带动画）。 */
  .virtual-space.settling .file-row {
    transition: top var(--duration-base) var(--ease), background var(--duration-fast) var(--ease), border-color var(--duration-fast) var(--ease);
  }

  @media (prefers-reduced-motion: reduce) {
    .virtual-space.settling .file-row {
      transition: none;
    }
  }

  .file-batch-bar {
    container: file-selection / inline-size;
    display: flex;
    flex: none;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-4) var(--space-8);
    background: var(--accent-softer);
    border-bottom: 1px solid var(--border);
    font-size: var(--text-xs);
  }

  .file-batch-summary {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    color: var(--fg);
  }

  .file-batch-summary strong {
    font-weight: var(--weight-semibold);
    color: var(--accent-text);
    font-variant-numeric: tabular-nums;
  }

  .file-batch-note {
    color: var(--fg-subtle);
    white-space: nowrap;
  }

  .file-batch-scope {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-2);
    color: var(--warning-text);
  }

  .file-batch-scope span {
    margin-right: auto;
  }

  .file-batch-scope .btn {
    padding-inline: var(--space-4);
    font-size: var(--text-xs);
    color: var(--accent-text);
    height: var(--control-h-24);
  }

  @container file-selection (max-width: 230px) {
    .file-batch-keys { display: none; }
  }

  .file-group-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    min-width: 0;
    padding: var(--space-2) var(--space-4);
    margin-left: calc(var(--space-4) * -1);
    border: 0;
    border-radius: var(--radius-xs);
    background: transparent;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    cursor: pointer;
    transition: var(--transition-colors);
  }

  .file-group-toggle:hover {
    background: var(--hover);
    color: var(--fg);
  }

  .file-group-toggle:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .file-dir.focused {
    background: var(--accent-softer);
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .staged-jump-bar {
    position: sticky;
    bottom: 0;
    z-index: var(--z-sticky);
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    width: 100%;
    height: var(--control-h-28);
    padding: 0 var(--space-12);
    border: 0;
    border-top: 1px solid var(--border);
    background: var(--surface-list);
    color: var(--accent-text);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: var(--transition-colors);
  }

  .staged-jump-bar:hover {
    background: var(--hover);
    color: var(--fg);
  }

  .staged-jump-bar:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .staged-jump-lead,
  .staged-jump-action {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    white-space: nowrap;
  }

  .staged-jump-action {
    color: var(--fg-muted);
    font-weight: var(--weight-normal);
  }

  .staged-jump-bar:hover .staged-jump-action {
    color: var(--accent-text);
  }

  .dir-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
