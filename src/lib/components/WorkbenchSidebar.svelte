<script module lang="ts">
  export const SIDEBAR_SECTIONS_STORAGE_KEY = "twiglane.sidebarSections";

  export type SidebarSectionId = "local" | "remote" | "stashes" | "tags" | "worktrees";

  export interface SidebarReading {
    filter: string;
    groups: Record<string, boolean>;
  }

  export interface SidebarRefTarget {
    kind: "local" | "remote" | "tag";
    name: string;
    oid: string | null;
  }

  export const DEFAULT_SIDEBAR_SECTIONS: Readonly<Record<SidebarSectionId, boolean>> = Object.freeze({
    local: true,
    remote: false,
    stashes: true,
    tags: false,
    worktrees: false,
  });
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { CheckoutContexts, rememberScroll } from "../checkout-context";
  import type { IconName } from "../icons";
  import type { SidebarPhases, SidebarSource } from "../workbench-objects.svelte";
  import {
    bucketBranches,
    branchLists,
    groupIsOpen,
    mainBranchNames,
    trackingMap,
  } from "../branches";
  import { shortOid } from "../history";
  import { scrollIndexIntoView, visibleRange } from "../layout";
  import { queryTokens } from "../palette-match";
  import { sidebarKeys, type SidebarList } from "../actions/sidebarKeys";
  import { baseName, normalizeRepoPath } from "../recent";
  import { SUBMODULE_STATE_LABEL, submoduleActionLabel, submoduleNeedsUpdate } from "../submodule";
  import type {
    BranchRecord,
    BranchTrack,
    StashRecord,
    SubmoduleEntry,
    TagRecord,
    WorktreeItem,
  } from "../types";
  import { BUSY_REASON, displayPath, relativeTime } from "../ui";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";

  const VIRTUAL_THRESHOLD = 60;
  const ROW_HEIGHT = 28;
  const VIRTUAL_FALLBACK_VIEWPORT = 280;
  const BRANCH_DRAG_MIME = "text/x-twiglane-branch";

  interface Props {
    currentBranch: string | null;
    phases?: SidebarPhases;
    onRetry?: (source: SidebarSource) => void;
    detached?: boolean;
    defaultBranch?: string | null;
    mergeBases?: readonly string[];
    branches: readonly BranchRecord[];
    tracking?: readonly BranchTrack[];
    branchGroups?: boolean;
    stashes: readonly StashRecord[];
    tags: readonly TagRecord[];
    worktrees?: readonly WorktreeItem[];
    submodules?: readonly SubmoduleEntry[];
    currentRepoPath?: string | null;
    readingContexts?: CheckoutContexts<SidebarReading>;
    selectedStashOid?: string | null;
    focusedRef?: SidebarRefTarget | null;
    disabled?: boolean;
    disabledReason?: string | null;
    conflicted?: boolean;
    onFocusRef?: (ref: SidebarRefTarget) => void;
    onSwitchBranch?: (name: string) => void;
    onTrackRemoteBranch?: (remoteBranch: string) => void;
    /** 合并分支到当前分支：仅触发预览确认流程，绝不静默写入。 */
    onMergeBranch?: (sourceBranch: string) => void;
    /** 将当前分支变基到目标分支：仅触发预览确认流程，绝不静默写入。 */
    onRebaseBranch?: (sourceBranch: string) => void;
    onCreateBranch?: (base?: string) => void;
    onRenameBranch?: (branch: BranchRecord) => void;
    onPushBranch?: (branch: BranchRecord) => void;
    onDeleteBranch?: (branch: BranchRecord) => void;
    onSelectStash?: (record: StashRecord) => void;
    onSaveStash?: () => void;
    onApplyStash?: (record: StashRecord) => void;
    onPopStash?: (record: StashRecord) => void;
    onStashBranch?: (record: StashRecord) => void;
    onDeleteStash?: (record: StashRecord) => void;
    onCreateTag?: () => void;
    onCheckoutTag?: (tag: TagRecord) => void;
    onPushTag?: (tag: TagRecord) => void;
    onDeleteTag?: (tag: TagRecord) => void;
    onOpenWorktree?: (path: string) => void;
    onCreateWorktree?: () => void;
    onToggleWorktreeLock?: (item: WorktreeItem) => void;
    onRemoveWorktree?: (item: WorktreeItem) => void;
    onPruneWorktrees?: () => void;
    onOpenSubmodule?: (entry: SubmoduleEntry) => void;
    onUpdateSubmodule?: (entry: SubmoduleEntry) => void;
    onCopyText?: (text: string, label: string) => void;
  }

  let {
    currentBranch,
    phases = {},
    onRetry,
    detached = false,
    defaultBranch = null,
    mergeBases = [],
    branches,
    tracking = [],
    branchGroups = true,
    stashes,
    tags,
    worktrees = [],
    submodules = [],
    currentRepoPath = null,
    readingContexts = new CheckoutContexts<SidebarReading>(),
    selectedStashOid = null,
    focusedRef = null,
    disabled = false,
    disabledReason = null,
    conflicted = false,
    onFocusRef,
    onSwitchBranch,
    onTrackRemoteBranch,
    onMergeBranch,
    onRebaseBranch,
    onCreateBranch,
    onRenameBranch,
    onPushBranch,
    onDeleteBranch,
    onSelectStash,
    onSaveStash,
    onApplyStash,
    onPopStash,
    onStashBranch,
    onDeleteStash,
    onCreateTag,
    onCheckoutTag,
    onPushTag,
    onDeleteTag,
    onOpenWorktree,
    onCreateWorktree,
    onToggleWorktreeLock,
    onRemoveWorktree,
    onPruneWorktrees,
    onOpenSubmodule,
    onUpdateSubmodule,
    onCopyText,
  }: Props = $props();

  function loadSectionState(): Record<SidebarSectionId, boolean> {
    const base = { ...DEFAULT_SIDEBAR_SECTIONS };
    try {
      if (typeof localStorage === "undefined") return base;
      const raw = localStorage.getItem(SIDEBAR_SECTIONS_STORAGE_KEY);
      if (!raw) return base;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") return base;
      for (const key of Object.keys(base) as SidebarSectionId[]) {
        if (typeof parsed[key] === "boolean") base[key] = parsed[key];
      }
    } catch {
      // 忽略损坏的持久化状态，回退默认展开策略。
    }
    return base;
  }

  function persistSectionState(state: Record<SidebarSectionId, boolean>): void {
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.setItem(SIDEBAR_SECTIONS_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // 忽略只读/配额异常。
    }
  }

  let sectionsOpen = $state<Record<SidebarSectionId, boolean>>(untrack(() => loadSectionState()));
  let groupOverrides = $state<Record<string, boolean>>({});
  let filterQuery = $state("");
  let filterInput = $state<HTMLInputElement>();
  type MenuSource = SidebarSource | "submodules";
  let activeMenu = $state.raw<(ContextMenuRequest & { source: MenuSource }) | null>(null);
  let menuReturnFocus = $state<HTMLElement | null>(null);

  /* 分支拖拽合并/变基预览状态（绝不静默写入）。 */
  let draggedBranch = $state<{ name: string; remote: boolean } | null>(null);
  let dropOverCurrent = $state(false);
  let dropHint = $state<string | null>(null);

  /* 长列表虚拟滚动状态（本地分支 / 远程分支 / 标签）。 */
  let localListEl = $state<HTMLDivElement | null>(null);
  let remoteListEl = $state<HTMLDivElement | null>(null);
  let tagsListEl = $state<HTMLDivElement | null>(null);
  let localScroll = $state(0);
  let localViewport = $state(0);
  let remoteScroll = $state(0);
  let remoteViewport = $state(0);
  let tagsScroll = $state(0);
  let tagsViewport = $state(0);

  function clampedVisibleRange(total: number, scrollTop: number, viewport: number): { start: number; end: number } {
    const effectiveViewport = viewport || VIRTUAL_FALLBACK_VIEWPORT;
    const maxScroll = Math.max(0, total * ROW_HEIGHT - effectiveViewport);
    const clampedScroll = Math.min(Math.max(0, scrollTop), maxScroll);
    return visibleRange(total, clampedScroll, effectiveViewport, ROW_HEIGHT, 6);
  }

  let effectiveDisabledReason = $derived(disabled ? (disabledReason || BUSY_REASON) : undefined);
  // 记住用户的筛选和手动展开项。菜单、拖拽、提示等短暂状态绝不跨仓。
  $effect.pre(() => {
    const path = currentRepoPath;
    const contexts = readingContexts;
    const saved = path ? contexts.restore(path) : null;
    filterQuery = saved?.filter ?? "";
    groupOverrides = saved?.groups ?? {};
    return () => {
      if (path) contexts.save(path, { filter: filterQuery, groups: { ...groupOverrides } });
    };
  });

  function resetMenu() {
    activeMenu = null;
    menuReturnFocus = null;
  }

  let lastContext: string | undefined;
  $effect.pre(() => {
    const context = JSON.stringify([currentRepoPath, currentBranch, conflicted, disabled]);
    if (context === lastContext) return;
    lastContext = context;
    resetMenu();
    draggedBranch = null;
    dropOverCurrent = false;
    dropHint = null;
  });

  // 右键菜单只依赖当前对象来源。标签刷新不应打断正在使用的分支菜单。
  function invalidateMenu(source: MenuSource, rows: () => readonly unknown[]) {
    let lastRows: readonly unknown[] | undefined;
    let lastPhase: string | undefined;
    $effect.pre(() => {
      const phase = source === "submodules" ? undefined : phases[source];
      const nextRows = rows();
      if (lastPhase === phase && lastRows === nextRows) return;
      lastPhase = phase;
      lastRows = nextRows;
      if (untrack(() => activeMenu?.source) === source) resetMenu();
      if (source === "branches") {
        draggedBranch = null;
        dropOverCurrent = false;
      }
    });
  }

  invalidateMenu("branches", () => branches);
  invalidateMenu("stashes", () => stashes);
  invalidateMenu("tags", () => tags);
  invalidateMenu("worktrees", () => worktrees);
  invalidateMenu("submodules", () => submodules);

  const sources: Record<SidebarSource, string> = { branches: "分支", stashes: "储藏", tags: "标签", worktrees: "工作树" };
  const failed = $derived((Object.keys(sources) as SidebarSource[]).filter((source) => phases[source] === "failed"));
  const loading = $derived(Object.values(phases).includes("loading"));
  const branchBlocked = $derived(blockedReason("branches"));

  function blockedReason(source: SidebarSource): string | undefined {
    if (effectiveDisabledReason) return effectiveDisabledReason;
    if (phases[source] === "failed") return "清单未更新，请重试后再操作";
    if (phases[source] === "loading") return "正在更新清单，稍后再试";
    return undefined;
  }

  function emptyLabel(source: SidebarSource, label: string) {
    if (phases[source] === "failed") return "无法读取" + sources[source];
    if (phases[source] === "loading" || phases[source] === "idle") return "正在读取…";
    return "暂无" + label;
  }

  let hasFilter = $derived(filterQuery.trim().length > 0);
  const tokens = $derived(queryTokens(filterQuery));
  let tracksByName = $derived(trackingMap(tracking));
  let mainNames = $derived(mainBranchNames({ defaultBranch, mergeBases: [...mergeBases] }));
  let currentKey = $derived(currentRepoPath ? normalizeRepoPath(currentRepoPath) : null);

  let split = $derived(branchLists([...branches]));
  function matches(...fields: Array<string | undefined | null>) {
    const text = fields.join("\n").toLowerCase();
    return tokens.every((token) => text.includes(token));
  }

  function filterRefs(list: BranchRecord[]) {
    if (!hasFilter) return list;
    return list.filter((branch) => matches(branch.name, branch.targetOid, branch.upstream, branch.worktree));
  }

  const filteredLocal = $derived(filterRefs(split.local));
  const filteredRemote = $derived(filterRefs(split.remote));
  const filteredStashes = $derived(!hasFilter ? stashes : stashes.filter((record, index) =>
    matches(record.message, record.oid, `stash@{${index}}`),
  ));
  const stashIndexes = $derived(new Map(stashes.map((record, index) => [record.oid, index])));
  const filteredTags = $derived(!hasFilter ? tags : tags.filter((tag) => matches(tag.name, tag.message, tag.targetOid)));
  const filteredWorktrees = $derived(!hasFilter ? worktrees : worktrees.filter((item) =>
    matches(item.path, item.branch, item.detached),
  ));
  const filteredSubmodules = $derived(!hasFilter ? submodules : submodules.filter((entry) =>
    matches(entry.path, entry.oid, SUBMODULE_STATE_LABEL[entry.state]),
  ));

  type FlatBranchRow =
    | { kind: "group"; key: string; prefix: string; count: number; open: boolean }
    | { kind: "branch"; key: string; branch: BranchRecord; indent: boolean };

  function flattenBranchRows(list: BranchRecord[], side: "local" | "remote"): FlatBranchRow[] {
    if (!branchGroups) {
      return list.map((branch) => ({ kind: "branch", key: `${side}:${branch.name}`, branch, indent: false }));
    }
    const buckets = bucketBranches(list);
    const rows: FlatBranchRow[] = [];
    for (const branch of buckets.top) {
      rows.push({ kind: "branch", key: `${side}:${branch.name}`, branch, indent: false });
    }
    for (const group of buckets.groups) {
      const groupKey = `${side}:${group.prefix}`;
      const open = hasFilter ? searchGroups[groupKey] !== false : groupIsOpen(group.branches, currentBranch, groupOverrides, groupKey);
      rows.push({
        kind: "group",
        key: `group:${groupKey}`,
        prefix: group.prefix,
        count: group.branches.length,
        open,
      });
      if (open) {
        for (const branch of group.branches) {
          rows.push({ kind: "branch", key: `${side}:${branch.name}`, branch, indent: true });
        }
      }
    }
    return rows;
  }

  let localRows = $derived(flattenBranchRows(filteredLocal, "local"));
  let remoteRows = $derived(flattenBranchRows(filteredRemote, "remote"));

  let localVirtualized = $derived(localRows.length > VIRTUAL_THRESHOLD);
  let localRange = $derived(
    localVirtualized
      ? clampedVisibleRange(localRows.length, localScroll, localViewport)
      : { start: 0, end: localRows.length },
  );
  let visibleLocalRows = $derived(localRows.slice(localRange.start, localRange.end));

  let remoteVirtualized = $derived(remoteRows.length > VIRTUAL_THRESHOLD);
  let remoteRange = $derived(
    remoteVirtualized
      ? clampedVisibleRange(remoteRows.length, remoteScroll, remoteViewport)
      : { start: 0, end: remoteRows.length },
  );
  let visibleRemoteRows = $derived(remoteRows.slice(remoteRange.start, remoteRange.end));

  let tagsVirtualized = $derived(filteredTags.length > VIRTUAL_THRESHOLD);
  let tagsRange = $derived(
    tagsVirtualized
      ? clampedVisibleRange(filteredTags.length, tagsScroll, tagsViewport)
      : { start: 0, end: filteredTags.length },
  );
  let visibleTags = $derived(filteredTags.slice(tagsRange.start, tagsRange.end));

  // 筛选条件或当前仓库变更时归零各虚拟列表滚动位置，避免沿用旧偏移导致列表滚出可视区。
  $effect(() => {
    filterQuery;
    currentRepoPath;
    untrack(() => {
      searchCollapse = {};
      searchGroups = {};
      localScroll = 0;
      remoteScroll = 0;
      tagsScroll = 0;
      if (localListEl) localListEl.scrollTop = 0;
      if (remoteListEl) remoteListEl.scrollTop = 0;
      if (tagsListEl) tagsListEl.scrollTop = 0;
    });
  });

  // 列表长度缩短（如数据刷新或折叠斜杠分组）时同步钳制滚动位置与容器 scrollTop。
  $effect(() => {
    if (!localVirtualized) {
      if (untrack(() => localScroll) !== 0) localScroll = 0;
      if (localListEl && localListEl.scrollTop !== 0) localListEl.scrollTop = 0;
      return;
    }
    const maxScroll = Math.max(0, localRows.length * ROW_HEIGHT - (localViewport || VIRTUAL_FALLBACK_VIEWPORT));
    if (untrack(() => localScroll) > maxScroll) {
      localScroll = maxScroll;
      if (localListEl) localListEl.scrollTop = maxScroll;
    }
  });

  $effect(() => {
    if (!remoteVirtualized) {
      if (untrack(() => remoteScroll) !== 0) remoteScroll = 0;
      if (remoteListEl && remoteListEl.scrollTop !== 0) remoteListEl.scrollTop = 0;
      return;
    }
    const maxScroll = Math.max(0, remoteRows.length * ROW_HEIGHT - (remoteViewport || VIRTUAL_FALLBACK_VIEWPORT));
    if (untrack(() => remoteScroll) > maxScroll) {
      remoteScroll = maxScroll;
      if (remoteListEl) remoteListEl.scrollTop = maxScroll;
    }
  });

  $effect(() => {
    if (!tagsVirtualized) {
      if (untrack(() => tagsScroll) !== 0) tagsScroll = 0;
      if (tagsListEl && tagsListEl.scrollTop !== 0) tagsListEl.scrollTop = 0;
      return;
    }
    const maxScroll = Math.max(0, filteredTags.length * ROW_HEIGHT - (tagsViewport || VIRTUAL_FALLBACK_VIEWPORT));
    if (untrack(() => tagsScroll) > maxScroll) {
      tagsScroll = maxScroll;
      if (tagsListEl) tagsListEl.scrollTop = maxScroll;
    }
  });

  let totalMatches = $derived(
    filteredLocal.length +
      filteredRemote.length +
      filteredStashes.length +
      filteredTags.length +
      filteredWorktrees.length +
      filteredSubmodules.length,
  );

  let searchCollapse = $state<Partial<Record<SidebarSectionId, boolean>>>({});
  let searchGroups = $state<Record<string, boolean>>({});
  function sectionExpanded(id: SidebarSectionId, matchCount: number): boolean {
    if (hasFilter && matchCount > 0) return !searchCollapse[id];
    return sectionsOpen[id];
  }

  function revealRow(list: HTMLElement | null, index: number, scroll: number) {
    if (!list || !list.hasAttribute("data-virtualized")) return scroll;
    const next = scrollIndexIntoView(index, scroll, list.clientHeight || VIRTUAL_FALLBACK_VIEWPORT, ROW_HEIGHT);
    list.scrollTop = next;
    return next;
  }

  function navigation() {
    const lists: Record<SidebarSectionId, SidebarList> = {
      local: {
        length: localRows.length,
        group: (index) => localRows[index]?.kind === "group",
        reveal: (index) => (localScroll = revealRow(localListEl, index, localScroll)),
      },
      remote: {
        length: remoteRows.length,
        group: (index) => remoteRows[index]?.kind === "group",
        reveal: (index) => (remoteScroll = revealRow(remoteListEl, index, remoteScroll)),
      },
      stashes: { length: filteredStashes.length },
      tags: {
        length: filteredTags.length,
        reveal: (index) => (tagsScroll = revealRow(tagsListEl, index, tagsScroll)),
      },
      worktrees: { length: filteredWorktrees.length + filteredSubmodules.length },
    };
    return { lists, search: filterInput, clear: clearFilter };
  }

  function clearFilter() {
    filterQuery = "";
    filterInput?.focus();
  }

  function toggleSection(id: SidebarSectionId) {
    if (hasFilter) {
      searchCollapse = { ...searchCollapse, [id]: !searchCollapse[id] };
      return;
    }
    sectionsOpen = { ...sectionsOpen, [id]: !sectionsOpen[id] };
    persistSectionState(sectionsOpen);
  }

  function toggleBranchGroup(groupKey: string, currentOpen: boolean) {
    if (hasFilter) searchGroups = { ...searchGroups, [groupKey]: !currentOpen };
    else groupOverrides = { ...groupOverrides, [groupKey]: !currentOpen };
  }

  async function copyValue(text: string, label: string) {
    if (onCopyText) {
      onCopyText(text, label);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 无剪贴板权限时静默忽略。
    }
  }

  function isCurrentBranch(branch: BranchRecord): boolean {
    return !branch.remote && !detached && (currentBranch ? branch.name === currentBranch : branch.current);
  }

  function mergeRebaseDisabledReason(branch: BranchRecord): string | undefined {
    if (branchBlocked) return branchBlocked;
    if (conflicted) return "存在未解决的冲突，请先处理冲突后再整合分支";
    if (detached || !currentBranch) return "当前处于游离 HEAD，请先检出本地分支";
    if (isCurrentBranch(branch)) {
      return "不能将当前分支整合到自身";
    }
    return undefined;
  }

  function readDraggedBranch(event: DragEvent): { name: string; remote: boolean } | null {
    if (draggedBranch) return draggedBranch;
    const raw = event.dataTransfer?.getData(BRANCH_DRAG_MIME);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { name?: unknown; remote?: unknown };
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        return { name: parsed.name, remote: Boolean(parsed.remote) };
      }
    } catch {
      // 忽略非本组件拖拽载荷。
    }
    return null;
  }

  function onBranchDragStart(event: DragEvent, branch: BranchRecord) {
    dropHint = null;
    if (isCurrentBranch(branch)) {
      event.preventDefault();
      dropHint = "不能拖拽当前分支到自身";
      return;
    }
    if (branchBlocked) {
      event.preventDefault();
      dropHint = branchBlocked;
      return;
    }
    if (conflicted) {
      event.preventDefault();
      dropHint = "存在未解决冲突，请先处理冲突后再拖拽整合分支";
      return;
    }
    draggedBranch = { name: branch.name, remote: branch.remote };
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(BRANCH_DRAG_MIME, JSON.stringify(draggedBranch));
      event.dataTransfer.setData("text/plain", branch.name);
    }
  }

  function onBranchDragEnd() {
    draggedBranch = null;
    dropOverCurrent = false;
  }

  function onCurrentBranchDragOver(event: DragEvent, target: BranchRecord) {
    const source = readDraggedBranch(event);
    if (!source) return;
    if (branchBlocked || conflicted || detached || !currentBranch || source.name === target.name) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      dropOverCurrent = false;
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    dropOverCurrent = true;
  }

  function onCurrentBranchDragLeave() {
    dropOverCurrent = false;
  }

  function onCurrentBranchDrop(event: DragEvent, target: BranchRecord) {
    event.preventDefault();
    const source = readDraggedBranch(event);
    draggedBranch = null;
    dropOverCurrent = false;
    if (!source) return;

    if (branchBlocked) {
      dropHint = branchBlocked;
      return;
    }
    if (conflicted) {
      dropHint = "存在未解决冲突，请先处理冲突后再合并或变基";
      return;
    }
    if (detached || !currentBranch) {
      dropHint = "当前处于游离 HEAD，请先检出本地分支";
      return;
    }
    if (!source.remote && source.name === target.name) {
      dropHint = "不能将当前分支合并或变基到自身";
      return;
    }

    dropHint = null;
    const targetEl = event.currentTarget as HTMLElement | null;
    const anchorPoint =
      event.clientX > 0 || event.clientY > 0
        ? { x: event.clientX, y: event.clientY }
        : targetEl
          ? pointFor(targetEl)
          : { x: 180, y: 180 };

    // 严守 R8/R12：松手后只弹出预览确认入口，绝不静默修改仓库。
    const entries: ContextMenuEntry[] = [
      { heading: `将 ${source.name} 整合到 ${target.name}（预览确认）` },
      {
        id: "drop-merge-preview",
        label: `合并 ${source.name} 到 ${target.name}…`,
        icon: "merge",
        disabledReason: onMergeBranch ? undefined : "当前上下文未配置合并预览入口",
        run: () => onMergeBranch?.(source.name),
      },
      {
        id: "drop-rebase-preview",
        label: `将 ${target.name} 变基到 ${source.name}…`,
        icon: "branch",
        disabledReason: onRebaseBranch ? undefined : "当前上下文未配置变基预览入口",
        run: () => onRebaseBranch?.(source.name),
      },
      { separator: true },
      {
        id: "drop-cancel",
        label: "取消",
        icon: "x",
        run: () => {},
      },
    ];
    menuReturnFocus = targetEl?.querySelector<HTMLElement>(".wb-row-main") ?? targetEl;
    activeMenu = {
      source: "branches",
      x: anchorPoint.x,
      y: anchorPoint.y,
      entries,
      label: `分支 ${source.name} 拖放到 ${target.name} 的整合预览选项`,
    };
  }

  function openBranchMenu(branch: BranchRecord, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const isCurrent = isCurrentBranch(branch);
    const integrateDisabled = mergeRebaseDisabledReason(branch);
    const entries: ContextMenuEntry[] = [
      {
        id: "branch-focus-history",
        label: "在历史中聚焦查看",
        icon: "history",
        disabledReason: onFocusRef ? undefined : "历史视图未连接",
        run: () =>
          onFocusRef?.({
            kind: branch.remote ? "remote" : "local",
            name: branch.name,
            oid: branch.targetOid ?? null,
          }),
      },
    ];

    if (branch.remote) {
      if (onTrackRemoteBranch) {
        entries.push({
          id: "branch-track-remote",
          label: "检出并跟踪为本地分支…",
          icon: "branch",
          disabledReason: branchBlocked,
          run: () => onTrackRemoteBranch?.(branch.name),
        });
      }
    } else if (onSwitchBranch) {
      entries.push({
        id: "branch-switch",
        label: "检出此分支",
        icon: "branch",
        disabledReason: isCurrent ? "当前已位于此分支" : branchBlocked,
        run: () => onSwitchBranch?.(branch.name),
      });
    }

    if (onMergeBranch || onRebaseBranch) {
      entries.push({ separator: true });
      if (onMergeBranch) {
        entries.push({
          id: "branch-merge-preview",
          label: currentBranch ? `合并到 ${currentBranch}…` : "合并到当前分支…",
          icon: "merge",
          disabledReason: integrateDisabled,
          run: () => onMergeBranch?.(branch.name),
        });
      }
      if (onRebaseBranch) {
        entries.push({
          id: "branch-rebase-preview",
          label: currentBranch ? `将 ${currentBranch} 变基到此分支…` : "将当前分支变基到此分支…",
          icon: "branch",
          disabledReason: integrateDisabled,
          run: () => onRebaseBranch?.(branch.name),
        });
      }
    }

    entries.push({ separator: true });
    if (onCreateBranch) {
      entries.push({
        id: "branch-create-from",
        label: "从此分支新建分支…",
        icon: "plus",
        disabledReason: branchBlocked,
        run: () => onCreateBranch?.(branch.name),
      });
    }
    if (!branch.remote && onRenameBranch) {
      entries.push({
        id: "branch-rename",
        label: "重命名分支…",
        icon: "pencil",
        disabledReason: branchBlocked,
        run: () => onRenameBranch?.(branch),
      });
    }
    if (!branch.remote && onPushBranch) {
      entries.push({
        id: "branch-push",
        label: "推送分支",
        icon: "upload",
        disabledReason: branchBlocked,
        run: () => onPushBranch?.(branch),
      });
    }
    if (onDeleteBranch) {
      entries.push({
        id: "branch-delete",
        label: "删除分支…",
        icon: "trash",
        danger: true,
        disabledReason: isCurrent ? "不能删除当前检出的分支" : branchBlocked,
        run: () => onDeleteBranch?.(branch),
      });
    }
    entries.push({ separator: true });
    entries.push({
      id: "branch-copy-name",
      label: "复制分支名",
      icon: "copy",
      run: () => void copyValue(branch.name, "分支名"),
    });

    menuReturnFocus = trigger;
    activeMenu = {
      source: "branches",
      x: point.x,
      y: point.y,
      entries,
      label: `分支 ${branch.name} 的操作`,
    };
  }

  function openStashMenu(record: StashRecord, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const entries: ContextMenuEntry[] = [
      {
        id: "stash-preview",
        label: "就地预览储藏差异",
        icon: "eye",
        disabledReason: onSelectStash ? undefined : "储藏预览未连接",
        run: () => onSelectStash?.(record),
      },
      { separator: true },
    ];
    if (onApplyStash) {
      entries.push({
        id: "stash-apply",
        label: "应用储藏（保留记录）",
        icon: "download",
        disabledReason: blockedReason("stashes"),
        run: () => onApplyStash?.(record),
      });
    }
    if (onPopStash) {
      entries.push({
        id: "stash-pop",
        label: "弹出储藏（应用并移除）",
        icon: "upload",
        disabledReason: blockedReason("stashes"),
        run: () => onPopStash?.(record),
      });
    }
    if (onStashBranch) {
      entries.push({
        id: "stash-branch",
        label: "从储藏新建分支…",
        icon: "branch",
        disabledReason: blockedReason("stashes"),
        run: () => onStashBranch?.(record),
      });
    }
    if (onDeleteStash) {
      entries.push({ separator: true });
      entries.push({
        id: "stash-delete",
        label: "删除储藏…",
        icon: "trash",
        danger: true,
        disabledReason: blockedReason("stashes"),
        run: () => onDeleteStash?.(record),
      });
    }
    entries.push({ separator: true });
    entries.push({
      id: "stash-copy-oid",
      label: "复制储藏哈希",
      icon: "copy",
      run: () => void copyValue(record.oid, "储藏哈希"),
    });
    menuReturnFocus = trigger;
    activeMenu = {
      source: "stashes",
      x: point.x,
      y: point.y,
      entries,
      label: `储藏 ${record.message || shortOid(record.oid)} 的操作`,
    };
  }

  function openTagMenu(tag: TagRecord, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const entries: ContextMenuEntry[] = [
      {
        id: "tag-focus-history",
        label: "在历史中聚焦查看",
        icon: "history",
        disabledReason: onFocusRef ? undefined : "历史视图未连接",
        run: () => onFocusRef?.({ kind: "tag", name: tag.name, oid: tag.targetOid }),
      },
    ];
    if (onCheckoutTag) {
      entries.push({
        id: "tag-checkout",
        label: "检出此标签…",
        icon: "tag",
        disabledReason: blockedReason("tags"),
        run: () => onCheckoutTag?.(tag),
      });
    }
    if (onCreateBranch) {
      entries.push({
        id: "tag-create-branch",
        label: "从标签新建分支…",
        icon: "plus",
        disabledReason: blockedReason("tags"),
        run: () => onCreateBranch?.(tag.name),
      });
    }
    if (onPushTag) {
      entries.push({
        id: "tag-push",
        label: "推送标签到远程",
        icon: "upload",
        disabledReason: blockedReason("tags"),
        run: () => onPushTag?.(tag),
      });
    }
    if (onDeleteTag) {
      entries.push({ separator: true });
      entries.push({
        id: "tag-delete",
        label: "删除标签…",
        icon: "trash",
        danger: true,
        disabledReason: blockedReason("tags"),
        run: () => onDeleteTag?.(tag),
      });
    }
    entries.push({ separator: true });
    entries.push({
      id: "tag-copy-name",
      label: "复制标签名",
      icon: "copy",
      run: () => void copyValue(tag.name, "标签名"),
    });
    menuReturnFocus = trigger;
    activeMenu = {
      source: "tags",
      x: point.x,
      y: point.y,
      entries,
      label: `标签 ${tag.name} 的操作`,
    };
  }

  function openWorktreeMenu(item: WorktreeItem, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const isCurrent = currentKey !== null && normalizeRepoPath(item.path) === currentKey;
    const worktreeBlocked = blockedReason("worktrees");
    const entries: ContextMenuEntry[] = [
      {
        id: "wt-open",
        label: "切换到此工作树",
        icon: "folder-open",
        disabledReason: isCurrent ? "当前已打开此工作树" : item.missing ? "目录已不存在" : worktreeBlocked,
        run: () => onOpenWorktree?.(item.path),
      },
      {
        id: "wt-copy-path",
        label: "复制工作树路径",
        icon: "copy",
        run: () => void copyValue(displayPath(item.path), "路径"),
      },
    ];
    if (onToggleWorktreeLock || onPruneWorktrees || onRemoveWorktree) {
      entries.push({ separator: true });
      if (onToggleWorktreeLock) {
        entries.push({
          id: item.locked ? "wt-unlock" : "wt-lock",
          label: item.locked ? "解锁工作树" : "锁定工作树…",
          icon: item.locked ? "check-circle" : "alert",
          disabledReason: !item.linked
            ? "仅附属工作树支持锁定与解锁"
            : item.missing && !item.locked
              ? "目录已不存在，无法锁定"
              : worktreeBlocked,
          run: () => onToggleWorktreeLock?.(item),
        });
      }
      if (onPruneWorktrees) {
        entries.push({
          id: "wt-prune",
          label: "清理失效工作树记录…",
          icon: "eraser",
          disabledReason: worktreeBlocked,
          run: () => onPruneWorktrees?.(),
        });
      }
      if (onRemoveWorktree) {
        if (onToggleWorktreeLock || onPruneWorktrees) entries.push({ separator: true });
        entries.push({
          id: "wt-remove",
          label: "移除工作树…",
          icon: "trash",
          danger: true,
          disabledReason: isCurrent
            ? "不能移除当前打开的工作树"
            : !item.linked
              ? "这是主工作区，不能移除"
              : item.locked
                ? `工作树已锁定${item.lockReason ? `（${item.lockReason}）` : ""}，请先解锁后再移除`
                : item.missing || item.prunable
                  ? "目录已不存在，请使用「清理失效工作树记录…」"
                  : worktreeBlocked,
          run: () => onRemoveWorktree?.(item),
        });
      }
    }
    menuReturnFocus = trigger;
    activeMenu = {
      source: "worktrees",
      x: point.x,
      y: point.y,
      entries,
      label: `工作树 ${baseName(item.path)} 的操作`,
    };
  }

  function openSubmoduleMenu(entry: SubmoduleEntry, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const entries: ContextMenuEntry[] = [];
    if (onOpenSubmodule) {
      entries.push({
        id: "sub-open",
        label: "打开子模块仓库",
        icon: "folder-open",
        disabledReason: entry.state === "uninitialized" ? "子模块尚未初始化" : effectiveDisabledReason,
        run: () => onOpenSubmodule?.(entry),
      });
    }
    if (onUpdateSubmodule) {
      entries.push({
        id: "sub-update",
        label: `${submoduleActionLabel(entry)}子模块…`,
        icon: "refresh",
        disabledReason: effectiveDisabledReason,
        run: () => onUpdateSubmodule?.(entry),
      });
    }
    entries.push({
      id: "sub-copy-path",
      label: "复制子模块路径",
      icon: "copy",
      run: () => void copyValue(entry.path, "子模块路径"),
    });
    menuReturnFocus = trigger;
    activeMenu = {
      source: "submodules",
      x: point.x,
      y: point.y,
      entries,
      label: `子模块 ${entry.path} 的操作`,
    };
  }

  function isFocusedBranch(branch: BranchRecord): boolean {
    if (!focusedRef) return false;
    const expectedKind = branch.remote ? "remote" : "local";
    return focusedRef.kind === expectedKind && focusedRef.name === branch.name;
  }

  function branchDisplayName(branch: BranchRecord, indent: boolean): string {
    if (!indent) return branch.name;
    const slash = branch.name.indexOf("/");
    return slash > 0 ? branch.name.slice(slash + 1) : branch.name;
  }
</script>

{#snippet heading(
  id: SidebarSectionId,
  source: SidebarSource,
  label: string,
  icon: IconName,
  count: number,
  expanded: boolean,
  create?: { label: string; run: () => void },
)}
  {@const pending = phases[source] === "loading" || phases[source] === "idle"}
  <div class="wb-section-head">
    <button type="button" class="wb-section-toggle" aria-expanded={expanded}
      onclick={() => toggleSection(id)}>
      <Icon name={expanded ? "chevron-down" : "chevron-right"} size={12} />
      <Icon name={icon} size={15} />
      <span class="wb-section-title">{label}</span>
      <span class="count" aria-busy={pending}>{!count && (pending || phases[source] === "failed") ? "—" : count}</span>
    </button>
    {#if create}
      <button type="button" class="icon-btn sm wb-section-action"
        aria-label={create.label} {disabled}
        title={effectiveDisabledReason ?? create.label} onclick={() => create.run()}>
        <Icon name="plus" size={14} />
      </button>
    {/if}
  </div>
{/snippet}

<div class="wb-sidebar" data-workbench-sidebar use:sidebarKeys={navigation}>
  <!-- 侧栏快速筛选 -->
  <div class="wb-filter" data-sidebar-filter>
    <div class="field sm">
      <Icon name="search" size={13} />
      <input
        type="search"
        aria-label="筛选侧栏 Git 对象"
        placeholder="筛选 Git 对象"
        bind:this={filterInput}
        autocomplete="off"
        spellcheck="false"
        bind:value={filterQuery}
      />
      {#if filterQuery}
        <button
          type="button"
          class="field-clear"
          aria-label="清除筛选"
          title="清除筛选"
          onclick={clearFilter}
        >
          <Icon name="x" size={12} />
        </button>
      {/if}
    </div>
  </div>

  {#if dropHint}
    <div class="wb-drop-notice" role="status" data-sidebar-drop-hint>
      <Icon name="info" size={13} />
      <span>{dropHint}</span>
      <button type="button" class="icon-btn sm" aria-label="关闭提示" title="关闭提示" onclick={() => (dropHint = null)}>
        <Icon name="x" size={11} />
      </button>
    </div>
  {/if}

  {#if failed.length > 0}
    <div class="wb-read-errors" role="status" data-sidebar-read-error>
      {#each failed as source (source)}
        <div>
          <Icon name="alert-circle" size={13} />
          <span>{sources[source]}未更新</span>
          {#if onRetry}
            <button type="button" class="wb-retry" aria-label={"重试读取" + sources[source]} disabled={disabled}
              title={effectiveDisabledReason ?? "重新读取" + sources[source]} onclick={() => onRetry?.(source)}>重试</button>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
  {#if hasFilter}
    <span class="sr-only" role="status">{totalMatches} 个匹配项</span>
  {/if}

  <!-- 可折叠 Git 对象分组 -->
  <div class="wb-sections" data-sidebar-sections
    use:rememberScroll={currentRepoPath && !hasFilter ? `git-objects:${currentRepoPath}` : null}>
    {#if hasFilter && totalMatches === 0}
      <div class="wb-empty-filter" data-sidebar-no-match>
        {#if loading}
          <span>正在读取 Git 对象…</span>
        {:else}
          <span>没有匹配“{filterQuery.trim()}”的 Git 对象</span>
        {/if}
        <button type="button" class="btn btn-ghost btn-sm" onclick={clearFilter}>
          清除筛选
        </button>
      </div>
    {:else}
      <!-- 1. 本地分支 -->
      {@const localOpen = sectionExpanded("local", filteredLocal.length)}
      <section class="wb-section" data-sidebar-section="local" hidden={hasFilter && !filteredLocal.length}>
        {@render heading("local", "branches", "本地分支", "branch", filteredLocal.length, localOpen, onCreateBranch ? { label: "新建本地分支", run: onCreateBranch } : undefined)}
        {#if localOpen}
          {#if localRows.length === 0}
            <div class="wb-section-empty">{emptyLabel("branches", "本地分支")}</div>
          {:else}
            <div
              class="wb-list"
              class:virtualized={localVirtualized}
              role="list"
              aria-label="本地分支列表"
              data-virtualized={localVirtualized ? "true" : undefined}
              bind:this={localListEl}
              use:rememberScroll={currentRepoPath && !hasFilter ? `git-local:${currentRepoPath}` : null}
              bind:clientHeight={localViewport}
              onscroll={(event) => {
                if (!localVirtualized) return;
                localScroll = event.currentTarget.scrollTop;
                localViewport = event.currentTarget.clientHeight;
              }}
            >
              {#if localVirtualized && localRange.start > 0}
                <div class="wb-spacer" aria-hidden="true" style={`height:${localRange.start * ROW_HEIGHT}px`}></div>
              {/if}
              {#each visibleLocalRows as row, index (row.key)}
                {#if row.kind === "group"}
                  <button
                    type="button"
                    class="wb-group-row"
                    aria-expanded={row.open}
                    data-row-index={localRange.start + index}
                    data-branch-group={`local:${row.prefix}`}
                    onclick={() => toggleBranchGroup(`local:${row.prefix}`, row.open)}
                  >
                    <Icon name={row.open ? "chevron-down" : "chevron-right"} size={11} />
                    <Icon name={row.open ? "folder-open" : "folder"} size={14} />
                    <span class="truncate">{row.prefix}</span>
                    <span class="wb-group-count">{row.count}</span>
                  </button>
                {:else}
                  {@const branch = row.branch}
                  {@const isCurrent = isCurrentBranch(branch)}
                  {@const track = tracksByName.get(branch.name)}
                  {@const isMain = mainNames.has(branch.name)}
                  <div
                    role="listitem"
                    class="wb-row-shell"
                    class:indent={row.indent}
                    class:current={isCurrent}
                    class:focused={isFocusedBranch(branch)}
                    class:drop-ready={isCurrent && Boolean(draggedBranch) && !dropOverCurrent && !branchBlocked && !conflicted}
                    class:drop-target={isCurrent && dropOverCurrent}
                    data-row-index={localRange.start + index}
                    data-branch-row={branch.name}
                    data-current-branch={isCurrent ? "true" : undefined}
                    data-branch-drop-target={isCurrent ? "current" : undefined}
                    data-drop-active={isCurrent && dropOverCurrent ? "true" : undefined}
                    draggable={!branchBlocked && !isCurrent && !conflicted}
                    ondragstart={(event) => onBranchDragStart(event, branch)}
                    ondragend={onBranchDragEnd}
                    ondragover={(event) => {
                      if (isCurrent) onCurrentBranchDragOver(event, branch);
                    }}
                    ondragleave={() => {
                      if (isCurrent) onCurrentBranchDragLeave();
                    }}
                    ondrop={(event) => {
                      if (isCurrent) onCurrentBranchDrop(event, branch);
                    }}
                  >
                    <button
                      type="button"
                      class="wb-row-main"
                      aria-current={isCurrent ? "true" : undefined}
                      title={isCurrent
                        ? `当前分支 ${branch.name}（可将其他分支拖放到此处触发合并或变基预览）`
                        : `点击在历史中查看 ${branch.name}；双击检出；拖拽到当前分支触发合并/变基预览`}
                      onclick={() =>
                        onFocusRef?.({
                          kind: "local",
                          name: branch.name,
                          oid: branch.targetOid ?? null,
                        })}
                      ondblclick={() => {
                        if (!isCurrent && !branchBlocked) onSwitchBranch?.(branch.name);
                      }}
                      oncontextmenu={(event) => {
                        event.preventDefault();
                        openBranchMenu(branch, { x: event.clientX, y: event.clientY }, event.currentTarget);
                      }}
                      onkeydown={(event) => {
                        if (isContextKey(event)) {
                          event.preventDefault();
                          openBranchMenu(branch, pointFor(event.currentTarget), event.currentTarget);
                        }
                      }}
                    >
                      <span class="wb-row-icon" class:accent={isCurrent}>
                        <Icon name={isCurrent ? "check" : isMain ? "star" : "branch"} size={13} stroke={isCurrent ? 2.5 : 1.75} />
                      </span>
                      <span class="wb-row-name truncate">{branchDisplayName(branch, row.indent)}</span>
                      {#if isCurrent && dropOverCurrent}
                        <span class="wb-drop-tag">松手预览合并/变基</span>
                      {:else if track}
                        <span class="wb-track">
                          {#if track.gone}
                            <span class="wb-track-gone" title="上游远程分支已删除">上游已删</span>
                          {:else}
                            {#if track.ahead > 0}<span class="wb-ahead">↑{track.ahead}</span>{/if}
                            {#if track.behind > 0}<span class="wb-behind">↓{track.behind}</span>{/if}
                          {/if}
                        </span>
                      {/if}
                    </button>
                    <button
                      type="button"
                      class="icon-btn sm wb-row-more"
                      aria-label={`分支 ${branch.name} 更多操作`}
                      title={`分支 ${branch.name} 更多操作`}
                      onclick={(event) => {
                        event.stopPropagation();
                        openBranchMenu(branch, pointFor(event.currentTarget), event.currentTarget);
                      }}
                    >
                      <Icon name="more" size={12} />
                    </button>
                  </div>
                {/if}
              {/each}
              {#if localVirtualized && localRange.end < localRows.length}
                <div class="wb-spacer" aria-hidden="true" style={`height:${(localRows.length - localRange.end) * ROW_HEIGHT}px`}></div>
              {/if}
            </div>
          {/if}
        {/if}
      </section>

      <!-- 2. 远程分支 -->
      {@const remoteOpen = sectionExpanded("remote", filteredRemote.length)}
      <section class="wb-section" data-sidebar-section="remote" hidden={hasFilter && !filteredRemote.length}>
        {@render heading("remote", "branches", "远程分支", "cloud", filteredRemote.length, remoteOpen)}
        {#if remoteOpen}
          {#if remoteRows.length === 0}
            <div class="wb-section-empty">{emptyLabel("branches", "远程分支")}</div>
          {:else}
            <div
              class="wb-list"
              class:virtualized={remoteVirtualized}
              role="list"
              aria-label="远程分支列表"
              data-virtualized={remoteVirtualized ? "true" : undefined}
              bind:this={remoteListEl}
              use:rememberScroll={currentRepoPath && !hasFilter ? `git-remote:${currentRepoPath}` : null}
              bind:clientHeight={remoteViewport}
              onscroll={(event) => {
                if (!remoteVirtualized) return;
                remoteScroll = event.currentTarget.scrollTop;
                remoteViewport = event.currentTarget.clientHeight;
              }}
            >
              {#if remoteVirtualized && remoteRange.start > 0}
                <div class="wb-spacer" aria-hidden="true" style={`height:${remoteRange.start * ROW_HEIGHT}px`}></div>
              {/if}
              {#each visibleRemoteRows as row, index (row.key)}
                {#if row.kind === "group"}
                  <button
                    type="button"
                    class="wb-group-row"
                    aria-expanded={row.open}
                    data-row-index={remoteRange.start + index}
                    data-branch-group={`remote:${row.prefix}`}
                    onclick={() => toggleBranchGroup(`remote:${row.prefix}`, row.open)}
                  >
                    <Icon name={row.open ? "chevron-down" : "chevron-right"} size={11} />
                    <Icon name="globe" size={12} />
                    <span class="truncate">{row.prefix}</span>
                    <span class="wb-group-count">{row.count}</span>
                  </button>
                {:else}
                  {@const branch = row.branch}
                  <div
                    role="listitem"
                    class="wb-row-shell"
                    class:indent={row.indent}
                    class:focused={isFocusedBranch(branch)}
                    data-row-index={remoteRange.start + index}
                    data-remote-branch-row={branch.name}
                    draggable={!branchBlocked && !conflicted}
                    ondragstart={(event) => onBranchDragStart(event, branch)}
                    ondragend={onBranchDragEnd}
                  >
                    <button
                      type="button"
                      class="wb-row-main"
                      title={`点击在历史中查看 ${branch.name}；拖拽到当前分支触发合并/变基预览`}
                      onclick={() =>
                        onFocusRef?.({
                          kind: "remote",
                          name: branch.name,
                          oid: branch.targetOid ?? null,
                        })}
                      oncontextmenu={(event) => {
                        event.preventDefault();
                        openBranchMenu(branch, { x: event.clientX, y: event.clientY }, event.currentTarget);
                      }}
                      onkeydown={(event) => {
                        if (isContextKey(event)) {
                          event.preventDefault();
                          openBranchMenu(branch, pointFor(event.currentTarget), event.currentTarget);
                        }
                      }}
                    >
                      <span class="wb-row-icon">
                        <Icon name="branch" size={12} />
                      </span>
                      <span class="wb-row-name truncate">{branchDisplayName(branch, row.indent)}</span>
                    </button>
                    <button
                      type="button"
                      class="icon-btn sm wb-row-more"
                      aria-label={`远程分支 ${branch.name} 更多操作`}
                      title={`远程分支 ${branch.name} 更多操作`}
                      onclick={(event) => {
                        event.stopPropagation();
                        openBranchMenu(branch, pointFor(event.currentTarget), event.currentTarget);
                      }}
                    >
                      <Icon name="more" size={12} />
                    </button>
                  </div>
                {/if}
              {/each}
              {#if remoteVirtualized && remoteRange.end < remoteRows.length}
                <div class="wb-spacer" aria-hidden="true" style={`height:${(remoteRows.length - remoteRange.end) * ROW_HEIGHT}px`}></div>
              {/if}
            </div>
          {/if}
        {/if}
      </section>

      <!-- 3. 储藏 -->
      {@const stashesOpen = sectionExpanded("stashes", filteredStashes.length)}
      <section class="wb-section" data-sidebar-section="stashes" hidden={hasFilter && !filteredStashes.length}>
        {@render heading("stashes", "stashes", "储藏", "archive", filteredStashes.length, stashesOpen, onSaveStash ? { label: "新建储藏", run: onSaveStash } : undefined)}
        {#if stashesOpen}
          {#if filteredStashes.length === 0}
            <div class="wb-section-empty">{emptyLabel("stashes", "储藏")}</div>
          {:else}
            <div class="wb-list" role="list" aria-label="储藏列表">
              {#each filteredStashes as record (record.oid)}
                {@const index = stashIndexes.get(record.oid) ?? 0}
                {@const isSelected = selectedStashOid === record.oid}
                <div
                  role="listitem"
                  class="wb-row-shell"
                  class:focused={isSelected}
                  data-stash-item={record.oid}
                >
                  <button
                    type="button"
                    class="wb-row-main"
                    aria-current={isSelected ? "true" : undefined}
                    title={`${record.message || `stash@{${index}}`} · ${shortOid(record.oid)}`}
                    onclick={() => onSelectStash?.(record)}
                    oncontextmenu={(event) => {
                      event.preventDefault();
                      openStashMenu(record, { x: event.clientX, y: event.clientY }, event.currentTarget);
                    }}
                    onkeydown={(event) => {
                      if (isContextKey(event)) {
                        event.preventDefault();
                        openStashMenu(record, pointFor(event.currentTarget), event.currentTarget);
                      }
                    }}
                  >
                    <span class="wb-row-icon">
                      <Icon name="archive" size={12} />
                    </span>
                    <span class="wb-row-name truncate">{record.message || `stash@{${index}}`}</span>
                    <span class="wb-row-meta">{relativeTime(record.committedAt)}</span>
                  </button>
                  <button
                    type="button"
                    class="icon-btn sm wb-row-more"
                    aria-label={`储藏 ${record.message || shortOid(record.oid)} 更多操作`}
                    title={`储藏 ${record.message || shortOid(record.oid)} 更多操作`}
                    onclick={(event) => {
                      event.stopPropagation();
                      openStashMenu(record, pointFor(event.currentTarget), event.currentTarget);
                    }}
                  >
                    <Icon name="more" size={12} />
                  </button>
                </div>
              {/each}
            </div>
          {/if}
        {/if}
      </section>

      <!-- 4. 标签 -->
      {@const tagsOpen = sectionExpanded("tags", filteredTags.length)}
      <section class="wb-section" data-sidebar-section="tags" hidden={hasFilter && !filteredTags.length}>
        {@render heading("tags", "tags", "标签", "tag", filteredTags.length, tagsOpen, onCreateTag ? { label: "新建标签", run: onCreateTag } : undefined)}
        {#if tagsOpen}
          {#if filteredTags.length === 0}
            <div class="wb-section-empty">{emptyLabel("tags", "标签")}</div>
          {:else}
            <div
              class="wb-list"
              class:virtualized={tagsVirtualized}
              role="list"
              aria-label="标签列表"
              data-virtualized={tagsVirtualized ? "true" : undefined}
              bind:this={tagsListEl}
              use:rememberScroll={currentRepoPath && !hasFilter ? `git-tags:${currentRepoPath}` : null}
              bind:clientHeight={tagsViewport}
              onscroll={(event) => {
                if (!tagsVirtualized) return;
                tagsScroll = event.currentTarget.scrollTop;
                tagsViewport = event.currentTarget.clientHeight;
              }}
            >
              {#if tagsVirtualized && tagsRange.start > 0}
                <div class="wb-spacer" aria-hidden="true" style={`height:${tagsRange.start * ROW_HEIGHT}px`}></div>
              {/if}
              {#each visibleTags as tag, index (tag.name)}
                {@const isFocused = focusedRef?.kind === "tag" && focusedRef.name === tag.name}
                <div role="listitem" class="wb-row-shell" class:focused={isFocused} data-row-index={tagsRange.start + index} data-tag-item={tag.name}>
                  <button
                    type="button"
                    class="wb-row-main"
                    title={tag.message ? `${tag.name} — ${tag.message}` : `${tag.name} (${shortOid(tag.targetOid)})`}
                    onclick={() => onFocusRef?.({ kind: "tag", name: tag.name, oid: tag.targetOid })}
                    oncontextmenu={(event) => {
                      event.preventDefault();
                      openTagMenu(tag, { x: event.clientX, y: event.clientY }, event.currentTarget);
                    }}
                    onkeydown={(event) => {
                      if (isContextKey(event)) {
                        event.preventDefault();
                        openTagMenu(tag, pointFor(event.currentTarget), event.currentTarget);
                      }
                    }}
                  >
                    <span class="wb-row-icon">
                      <Icon name="tag" size={12} />
                    </span>
                    <span class="wb-row-name truncate">{tag.name}</span>
                    <span class="wb-row-meta mono">{shortOid(tag.targetOid)}</span>
                  </button>
                  <button
                    type="button"
                    class="icon-btn sm wb-row-more"
                    aria-label={`标签 ${tag.name} 更多操作`}
                    title={`标签 ${tag.name} 更多操作`}
                    onclick={(event) => {
                      event.stopPropagation();
                      openTagMenu(tag, pointFor(event.currentTarget), event.currentTarget);
                    }}
                  >
                    <Icon name="more" size={12} />
                  </button>
                </div>
              {/each}
              {#if tagsVirtualized && tagsRange.end < filteredTags.length}
                <div class="wb-spacer" aria-hidden="true" style={`height:${(filteredTags.length - tagsRange.end) * ROW_HEIGHT}px`}></div>
              {/if}
            </div>
          {/if}
        {/if}
      </section>

      <!-- 5. 工作树与子模块 -->
      {@const wtSubCount = filteredWorktrees.length + filteredSubmodules.length}
      {@const wtOpen = sectionExpanded("worktrees", wtSubCount)}
      <section class="wb-section" data-sidebar-section="worktrees" hidden={hasFilter && !wtSubCount}>
        {@render heading("worktrees", "worktrees", "工作树与子模块", "package", wtSubCount, wtOpen, onCreateWorktree ? { label: "新建工作树", run: onCreateWorktree } : undefined)}
        {#if wtOpen}
          {#if wtSubCount === 0}
            <div class="wb-section-empty">{emptyLabel("worktrees", "附属工作树或子模块")}</div>
          {:else}
            <div class="wb-list" role="list" aria-label="工作树与子模块列表">
              {#each filteredWorktrees as item (item.path)}
                {@const isCurrent = currentKey !== null && normalizeRepoPath(item.path) === currentKey}
                <div
                  role="listitem"
                  class="wb-row-shell"
                  class:current={isCurrent}
                  data-worktree-item={item.path}
                  oncontextmenu={(event) => {
                    event.preventDefault();
                    const trigger = event.currentTarget.querySelector<HTMLElement>(".wb-row-more") ?? event.currentTarget;
                    openWorktreeMenu(item, { x: event.clientX, y: event.clientY }, trigger);
                  }}
                >
                  <button
                    type="button"
                    class="wb-row-main"
                    disabled={Boolean(blockedReason("worktrees")) || item.missing}
                    title={item.missing
                      ? `目录已缺失：${displayPath(item.path)}（右键或点击右侧「⋯」可复制路径或清理失效记录）`
                      : blockedReason("worktrees") ?? `${baseName(item.path)} · ${displayPath(item.path)}${item.locked ? ` · 已锁定${item.lockReason ? `（${item.lockReason}）` : ""}` : ""}`}
                    onclick={() => onOpenWorktree?.(item.path)}
                    onkeydown={(event) => {
                      if (isContextKey(event)) {
                        event.preventDefault();
                        openWorktreeMenu(item, pointFor(event.currentTarget), event.currentTarget);
                      }
                    }}
                  >
                    <span class="wb-row-icon" class:accent={isCurrent}>
                      <Icon name={item.locked ? "lock" : "folder"} size={12} />
                    </span>
                    <span class="wb-row-name truncate">{item.branch ?? baseName(item.path)}</span>
                    {#if item.missing}
                      <span class="wb-row-badge danger">缺失</span>
                    {:else if item.linked}
                      <span class="wb-row-badge">wt</span>
                    {/if}
                    {#if item.locked}
                      <span class="wb-row-badge warning" title={item.lockReason ? `已锁定：${item.lockReason}` : "工作树已锁定"}>已锁</span>
                    {/if}
                    {#if (item.conflicted ?? 0) > 0}
                      <span class="wb-row-badge danger">!{item.conflicted}</span>
                    {:else if (item.changed ?? 0) > 0}
                      <span class="wb-row-badge warning">{item.changed}</span>
                    {/if}
                  </button>
                  <button
                    type="button"
                    class="icon-btn sm wb-row-more"
                    aria-label={`工作树 ${baseName(item.path)} 更多操作`}
                    title={`工作树 ${baseName(item.path)} 更多操作`}
                    onclick={(event) => {
                      event.stopPropagation();
                      openWorktreeMenu(item, pointFor(event.currentTarget), event.currentTarget);
                    }}
                  >
                    <Icon name="more" size={12} />
                  </button>
                </div>
              {/each}

              {#each filteredSubmodules as entry (entry.path)}
                <div role="listitem" class="wb-row-shell" data-submodule-item={entry.path}>
                  <button
                    type="button"
                    class="wb-row-main"
                    disabled={disabled}
                    title={effectiveDisabledReason ?? `子模块 ${entry.path}（${SUBMODULE_STATE_LABEL[entry.state]}）`}
                    onclick={() => {
                      if (entry.state === "uninitialized" && onUpdateSubmodule) {
                        onUpdateSubmodule(entry);
                      } else {
                        onOpenSubmodule?.(entry);
                      }
                    }}
                    oncontextmenu={(event) => {
                      event.preventDefault();
                      openSubmoduleMenu(entry, { x: event.clientX, y: event.clientY }, event.currentTarget);
                    }}
                    onkeydown={(event) => {
                      if (isContextKey(event)) {
                        event.preventDefault();
                        openSubmoduleMenu(entry, pointFor(event.currentTarget), event.currentTarget);
                      }
                    }}
                  >
                    <span class="wb-row-icon">
                      <Icon name="package" size={12} />
                    </span>
                    <span class="wb-row-name truncate">{entry.path}</span>
                    <span
                      class="wb-row-badge"
                      class:warning={submoduleNeedsUpdate(entry)}
                      class:danger={entry.state === "conflict"}
                    >
                      {SUBMODULE_STATE_LABEL[entry.state]}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="icon-btn sm wb-row-more"
                    aria-label={`子模块 ${entry.path} 更多操作`}
                    title={`子模块 ${entry.path} 更多操作`}
                    onclick={(event) => {
                      event.stopPropagation();
                      openSubmoduleMenu(entry, pointFor(event.currentTarget), event.currentTarget);
                    }}
                  >
                    <Icon name="more" size={12} />
                  </button>
                </div>
              {/each}
            </div>
          {/if}
        {/if}
      </section>
    {/if}
  </div>
</div>

{#if activeMenu}
  <ContextMenu
    request={activeMenu}
    returnFocus={menuReturnFocus}
    onClose={resetMenu}
  />
{/if}

<style>
  .wb-sidebar {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    min-height: 0;
    color: var(--fg);
    user-select: none;
    -webkit-user-select: none;
  }

  .wb-filter {
    padding: var(--space-8);
    flex: none;
  }

  .wb-drop-notice {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    margin: 0 var(--space-8) var(--space-6);
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--warning-soft);
    color: var(--warning-text);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    flex: none;
  }
  .wb-drop-notice > span {
    flex: 1 1 auto;
    min-width: 0;
  }

  .wb-sections {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 0 var(--space-8) var(--space-12);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    overscroll-behavior: contain;
  }

  .wb-empty-filter {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-20) var(--space-12);
    color: var(--fg-subtle);
    font-size: var(--text-sm);
    text-align: center;
  }

  .wb-empty-filter { overflow-wrap: anywhere; }
  .wb-section[hidden] { display: none; }
  .wb-read-errors {
    display: grid;
    gap: var(--space-2);
    margin: 0 var(--space-8) var(--space-4);
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--warning-soft);
    color: var(--warning-text);
    font-size: var(--text-sm);
  }
  .wb-read-errors > div { display: flex; align-items: center; gap: var(--space-6); }
  .wb-retry { margin-left: auto; padding: var(--space-4); border-radius: var(--radius-xs); font-weight: var(--weight-semibold); }
  .wb-retry:hover { text-decoration: underline; }
  .wb-retry:focus-visible { outline: 2px solid var(--focus); outline-offset: -1px; }

  .wb-section {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .wb-section:has(.wb-list, .wb-section-empty):not(:last-child) {
    margin-bottom: var(--space-4);
    padding-bottom: var(--space-6);
    border-bottom: 1px solid var(--border);
  }

  .wb-section-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--control-h-30);
  }

  .wb-section-toggle {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex: 1 1 auto;
    min-width: 0;
    height: var(--control-h-30);
    padding: 0 var(--space-6);
    border-radius: var(--radius-sm);
    color: var(--fg-dimmed);
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
    letter-spacing: 0.01em;
    text-align: left;
    transition: var(--transition-colors);
  }
  .wb-section-toggle :global(.icon:first-child) { color: var(--fg-subtle); }
  .wb-section-toggle[aria-expanded="true"] { color: var(--fg); }
  .wb-section-toggle:hover {
    background: var(--hover);
    color: var(--fg);
  }
  .wb-section-toggle:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .wb-section-title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .wb-section-action {
    flex: none;
    color: var(--fg-subtle);
  }
  .wb-section-action:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  /* 分组计数是弱信息：只留数字，不再每组一枚胶囊；没有「新建」的分组补齐右侧空位，数字对成一列。 */
  .wb-section-toggle .count {
    background: none;
    color: var(--fg-subtle);
    font-weight: var(--weight-medium);
  }
  .wb-section-head:not(:has(.wb-section-action)) {
    padding-right: calc(var(--control-h-24) + var(--space-2));
  }

  .wb-section-empty {
    margin: var(--space-2) var(--space-6) var(--space-4) var(--space-20);
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }

  .wb-list {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding-left: var(--space-16);
  }
  .wb-list.virtualized {
    gap: 0;
    max-height: 280px;
    overflow-y: auto;
  }

  .wb-spacer {
    flex: none;
  }

  .wb-group-row {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex: none;
    height: var(--control-h-28);
    padding: 0 var(--space-6);
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    text-align: left;
    transition: var(--transition-colors);
  }
  .wb-group-row:hover {
    background: var(--hover);
    color: var(--fg);
  }
  .wb-group-row:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .wb-group-count {
    margin-left: auto;
    font-family: var(--mono);
    font-size: var(--text-micro);
    color: var(--fg-subtle);
    font-variant-numeric: tabular-nums;
  }

  .wb-row-shell {
    display: flex;
    align-items: center;
    flex: none;
    height: var(--control-h-28);
    border-radius: var(--radius-sm);
    border: 1px solid transparent;
    color: var(--fg);
    transition: var(--transition-colors);
  }
  .wb-row-shell.indent {
    margin-left: var(--space-16);
  }
  .wb-row-shell:hover {
    background: var(--hover);
  }
  .wb-row-shell.current {
    color: var(--accent-text);
    font-weight: var(--weight-semibold);
  }
  .wb-row-shell.current:not(:hover) {
    background: var(--accent-softer);
  }
  .wb-row-shell.focused {
    background: var(--accent-soft);
    box-shadow: inset 2px 0 var(--accent);
    color: var(--accent-text);
  }
  .wb-row-shell.drop-ready {
    border-style: dashed;
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    background: var(--accent-softer);
  }
  .wb-row-shell.drop-target {
    background: var(--accent-soft);
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 30%, transparent);
    color: var(--accent-text);
  }

  .wb-row-main {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex: 1 1 auto;
    min-width: 0;
    height: 100%;
    padding: 0 var(--space-6);
    border-radius: var(--radius-sm);
    color: inherit;
    font-size: var(--text-base);
    text-align: left;
  }
  .wb-row-main:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .wb-row-main:disabled {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }

  .wb-row-icon {
    display: inline-flex;
    align-items: center;
    color: var(--fg-subtle);
    flex: none;
  }
  .wb-row-icon.accent {
    color: var(--accent-text);
  }

  .wb-row-name {
    flex: 1 1 auto;
    min-width: 0;
  }

  .wb-row-meta {
    flex: 0 1 auto;
    max-width: 48%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    font-variant-numeric: tabular-nums;
  }
  .wb-row-meta.mono {
    font-family: var(--mono);
  }

  .wb-track {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    flex: none;
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .wb-ahead {
    color: var(--accent-text);
    font-weight: var(--weight-semibold);
  }
  .wb-behind {
    color: var(--info-text);
    font-weight: var(--weight-semibold);
  }
  .wb-track-gone {
    padding: 0 var(--space-4);
    border-radius: var(--radius-pill);
    background: var(--warning-soft);
    color: var(--warning-text);
    font-family: var(--font);
  }

  .wb-drop-tag {
    flex: none;
    padding: 0 var(--space-6);
    border-radius: var(--radius-pill);
    background: var(--accent);
    color: var(--accent-fg);
    font-size: var(--text-micro);
    font-weight: var(--weight-semibold);
  }

  .wb-row-badge {
    flex: none;
    padding: 0 var(--space-4);
    border-radius: var(--radius-pill);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-size: var(--text-micro);
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
  }
  .wb-row-badge.warning {
    background: var(--warning-soft);
    color: var(--warning-text);
  }
  .wb-row-badge.danger {
    background: var(--danger-soft);
    color: var(--danger-text);
  }

  .wb-row-more {
    flex: none;
    opacity: 0;
    transition: opacity var(--duration-fast) var(--ease), background-color var(--duration-fast) var(--ease), color var(--duration-fast) var(--ease);
  }
  .wb-row-shell.focused .wb-row-more {
    opacity: 0.72;
  }
  .wb-row-shell:hover .wb-row-more,
  .wb-row-shell:focus-within .wb-row-more,
  .wb-row-more:focus-visible {
    opacity: 1;
  }
  .wb-row-more:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
</style>
