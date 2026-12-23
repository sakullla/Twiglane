<script module lang="ts">
  export const SIDEBAR_SECTIONS_STORAGE_KEY = "twiglane.sidebarSections";

  export type SidebarSectionId = "local" | "remote" | "stashes" | "tags" | "worktrees";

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
  import {
    bucketBranches,
    branchLists,
    filterBranches,
    groupIsOpen,
    mainBranchNames,
    trackingMap,
  } from "../branches";
  import { shortOid } from "../history";
  import { visibleRange } from "../layout";
  import { baseName, normalizeRepoPath } from "../recent";
  import { SUBMODULE_STATE_LABEL, submoduleActionLabel, submoduleNeedsUpdate } from "../submodule";
  import type {
    BranchRecord,
    BranchTrack,
    StashRecord,
    SubmoduleEntry,
    TagRecord,
    WorkspaceView,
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
    activeView: WorkspaceView;
    changedCount?: number;
    conflictCount?: number;
    showFilesView?: boolean;
    hasReviewSource?: boolean;
    reviewCount?: number;
    currentBranch: string | null;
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
    selectedStashOid?: string | null;
    focusedRef?: SidebarRefTarget | null;
    disabled?: boolean;
    disabledReason?: string | null;
    conflicted?: boolean;
    onSelectView: (view: WorkspaceView) => void;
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
    onOpenSubmodule?: (entry: SubmoduleEntry) => void;
    onUpdateSubmodule?: (entry: SubmoduleEntry) => void;
    onCopyText?: (text: string, label: string) => void;
  }

  let {
    activeView,
    changedCount = 0,
    conflictCount = 0,
    showFilesView = true,
    hasReviewSource = false,
    reviewCount = 0,
    currentBranch,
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
    selectedStashOid = null,
    focusedRef = null,
    disabled = false,
    disabledReason = null,
    conflicted = false,
    onSelectView,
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
  let activeMenu = $state<ContextMenuRequest | null>(null);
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
  let hasFilter = $derived(filterQuery.trim().length > 0);
  let needle = $derived(filterQuery.trim().toLocaleLowerCase());
  let tracksByName = $derived(trackingMap(tracking));
  let mainNames = $derived(mainBranchNames({ defaultBranch, mergeBases: [...mergeBases] }));
  let currentKey = $derived(currentRepoPath ? normalizeRepoPath(currentRepoPath) : null);

  let split = $derived(branchLists([...branches]));
  let filteredLocal = $derived(filterBranches(split.local, filterQuery));
  let filteredRemote = $derived(filterBranches(split.remote, filterQuery));

  let filteredStashes = $derived.by(() => {
    if (!needle) return stashes;
    return stashes.filter(
      (record) =>
        record.message.toLocaleLowerCase().includes(needle) ||
        record.oid.toLocaleLowerCase().includes(needle),
    );
  });

  let filteredTags = $derived.by(() => {
    if (!needle) return tags;
    return tags.filter(
      (tag) =>
        tag.name.toLocaleLowerCase().includes(needle) ||
        tag.message.toLocaleLowerCase().includes(needle) ||
        tag.targetOid.toLocaleLowerCase().includes(needle),
    );
  });

  let filteredWorktrees = $derived.by(() => {
    if (!needle) return worktrees;
    return worktrees.filter((item) =>
      [baseName(item.path), item.path, item.branch, item.detached].some((value) =>
        value?.toLocaleLowerCase().includes(needle),
      ),
    );
  });

  let filteredSubmodules = $derived.by(() => {
    if (!needle) return submodules;
    return submodules.filter((entry) =>
      [entry.path, entry.oid, SUBMODULE_STATE_LABEL[entry.state]].some((value) =>
        value?.toLocaleLowerCase().includes(needle),
      ),
    );
  });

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
      const open = hasFilter || groupIsOpen(group.branches, currentBranch, groupOverrides, groupKey);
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

  function sectionExpanded(id: SidebarSectionId, matchCount: number): boolean {
    if (hasFilter && matchCount > 0) return true;
    return sectionsOpen[id];
  }

  function toggleSection(id: SidebarSectionId) {
    sectionsOpen = { ...sectionsOpen, [id]: !sectionsOpen[id] };
    persistSectionState(sectionsOpen);
  }

  function toggleBranchGroup(groupKey: string, currentOpen: boolean) {
    groupOverrides = { ...groupOverrides, [groupKey]: !currentOpen };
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

  function mergeRebaseDisabledReason(branch: BranchRecord): string | undefined {
    if (effectiveDisabledReason) return effectiveDisabledReason;
    if (conflicted) return "存在未解决的冲突，请先处理冲突后再整合分支";
    if (detached || !currentBranch) return "当前处于游离 HEAD，请先检出本地分支";
    if (!branch.remote && (branch.current || branch.name === currentBranch)) {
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
    if (branch.current || (!branch.remote && branch.name === currentBranch)) {
      event.preventDefault();
      dropHint = "不能拖拽当前分支到自身";
      return;
    }
    if (disabled) {
      event.preventDefault();
      dropHint = effectiveDisabledReason ?? BUSY_REASON;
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
    if (disabled || conflicted || detached || !currentBranch || source.name === target.name) {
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

    if (disabled) {
      dropHint = effectiveDisabledReason ?? BUSY_REASON;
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
      x: anchorPoint.x,
      y: anchorPoint.y,
      entries,
      label: `分支 ${source.name} 拖放到 ${target.name} 的整合预览选项`,
    };
  }

  function openBranchMenu(branch: BranchRecord, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const isCurrent = !branch.remote && (branch.current || branch.name === currentBranch);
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
          disabledReason: effectiveDisabledReason,
          run: () => onTrackRemoteBranch?.(branch.name),
        });
      }
    } else if (onSwitchBranch) {
      entries.push({
        id: "branch-switch",
        label: "检出此分支",
        icon: "branch",
        disabledReason: isCurrent ? "当前已位于此分支" : effectiveDisabledReason,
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
        disabledReason: effectiveDisabledReason,
        run: () => onCreateBranch?.(branch.name),
      });
    }
    if (!branch.remote && onRenameBranch) {
      entries.push({
        id: "branch-rename",
        label: "重命名分支…",
        icon: "pencil",
        disabledReason: effectiveDisabledReason,
        run: () => onRenameBranch?.(branch),
      });
    }
    if (!branch.remote && onPushBranch) {
      entries.push({
        id: "branch-push",
        label: "推送分支",
        icon: "upload",
        disabledReason: effectiveDisabledReason,
        run: () => onPushBranch?.(branch),
      });
    }
    if (onDeleteBranch) {
      entries.push({
        id: "branch-delete",
        label: "删除分支…",
        icon: "trash",
        danger: true,
        disabledReason: isCurrent ? "不能删除当前检出的分支" : effectiveDisabledReason,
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
        disabledReason: effectiveDisabledReason,
        run: () => onApplyStash?.(record),
      });
    }
    if (onPopStash) {
      entries.push({
        id: "stash-pop",
        label: "弹出储藏（应用并移除）",
        icon: "upload",
        disabledReason: effectiveDisabledReason,
        run: () => onPopStash?.(record),
      });
    }
    if (onStashBranch) {
      entries.push({
        id: "stash-branch",
        label: "从储藏新建分支…",
        icon: "branch",
        disabledReason: effectiveDisabledReason,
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
        disabledReason: effectiveDisabledReason,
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
        disabledReason: effectiveDisabledReason,
        run: () => onCheckoutTag?.(tag),
      });
    }
    if (onCreateBranch) {
      entries.push({
        id: "tag-create-branch",
        label: "从标签新建分支…",
        icon: "plus",
        disabledReason: effectiveDisabledReason,
        run: () => onCreateBranch?.(tag.name),
      });
    }
    if (onPushTag) {
      entries.push({
        id: "tag-push",
        label: "推送标签到远程",
        icon: "upload",
        disabledReason: effectiveDisabledReason,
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
        disabledReason: effectiveDisabledReason,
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
      x: point.x,
      y: point.y,
      entries,
      label: `标签 ${tag.name} 的操作`,
    };
  }

  function openWorktreeMenu(item: WorktreeItem, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const isCurrent = currentKey !== null && normalizeRepoPath(item.path) === currentKey;
    const entries: ContextMenuEntry[] = [
      {
        id: "wt-open",
        label: "切换到此工作树",
        icon: "folder-open",
        disabledReason: isCurrent ? "当前已打开此工作树" : item.missing ? "目录已不存在" : effectiveDisabledReason,
        run: () => onOpenWorktree?.(item.path),
      },
      {
        id: "wt-copy-path",
        label: "复制工作树路径",
        icon: "copy",
        run: () => void copyValue(displayPath(item.path), "路径"),
      },
    ];
    menuReturnFocus = trigger;
    activeMenu = {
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

<aside class="wb-sidebar" aria-label="工作台统一侧栏" data-workbench-sidebar>
  <!-- 一级工作区导航 -->
  <nav class="wb-nav" aria-label="工作区主视图" data-sidebar-views>
    <button
      type="button"
      class="wb-nav-item"
      class:active={activeView === "changes" && !selectedStashOid}
      aria-current={activeView === "changes" && !selectedStashOid ? "page" : undefined}
      data-sidebar-view="changes"
      onclick={() => onSelectView("changes")}
    >
      <Icon name="file-diff" size={14} />
      <span class="wb-nav-label">改动</span>
      {#if conflictCount > 0}
        <span class="count danger" aria-label={`${conflictCount} 个冲突`}>!{conflictCount}</span>
      {:else if changedCount > 0}
        <span class="count" aria-label={`${changedCount} 个改动文件`}>{changedCount}</span>
      {/if}
    </button>

    <button
      type="button"
      class="wb-nav-item"
      class:active={activeView === "history" && !selectedStashOid}
      aria-current={activeView === "history" && !selectedStashOid ? "page" : undefined}
      data-sidebar-view="history"
      onclick={() => onSelectView("history")}
    >
      <Icon name="history" size={14} />
      <span class="wb-nav-label">历史</span>
    </button>

    {#if showFilesView}
      <button
        type="button"
        class="wb-nav-item"
        class:active={activeView === "files" && !selectedStashOid}
        aria-current={activeView === "files" && !selectedStashOid ? "page" : undefined}
        data-sidebar-view="files"
        onclick={() => onSelectView("files")}
      >
        <Icon name="folder" size={14} />
        <span class="wb-nav-label">文件</span>
      </button>
    {/if}

    {#if hasReviewSource}
      <button
        type="button"
        class="wb-nav-item"
        class:active={activeView === "review" && !selectedStashOid}
        aria-current={activeView === "review" && !selectedStashOid ? "page" : undefined}
        data-sidebar-view="review"
        onclick={() => onSelectView("review")}
      >
        <Icon name="eye" size={14} />
        <span class="wb-nav-label">审查</span>
        {#if reviewCount > 0}
          <span class="count accent">{reviewCount}</span>
        {/if}
      </button>
    {/if}
  </nav>

  <!-- 侧栏快速筛选 -->
  <div class="wb-filter" data-sidebar-filter>
    <div class="field sm">
      <Icon name="search" size={13} />
      <input
        type="search"
        aria-label="筛选侧栏 Git 对象"
        placeholder="筛选分支、储藏、标签、工作树…"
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
          onclick={() => (filterQuery = "")}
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

  <!-- 可折叠 Git 对象分组 -->
  <div class="wb-sections" data-sidebar-sections>
    {#if hasFilter && totalMatches === 0}
      <div class="wb-empty-filter" data-sidebar-no-match>
        <span>没有匹配“{filterQuery.trim()}”的 Git 对象</span>
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => (filterQuery = "")}>
          清除筛选
        </button>
      </div>
    {:else}
      <!-- 1. 本地分支 -->
      {@const localOpen = sectionExpanded("local", filteredLocal.length)}
      <section class="wb-section" data-sidebar-section="local">
        <div class="wb-section-head">
          <button
            type="button"
            class="wb-section-toggle"
            aria-expanded={localOpen}
            onclick={() => toggleSection("local")}
          >
            <Icon name={localOpen ? "chevron-down" : "chevron-right"} size={12} />
            <Icon name="branch" size={13} />
            <span class="wb-section-title">本地分支</span>
            <span class="count">{filteredLocal.length}</span>
          </button>
          {#if onCreateBranch}
            <button
              type="button"
              class="icon-btn sm wb-section-action"
              aria-label="新建本地分支"
              disabled={disabled}
              title={effectiveDisabledReason ?? "新建本地分支"}
              onclick={() => onCreateBranch?.()}
            >
              <Icon name="plus" size={12} />
            </button>
          {/if}
        </div>
        {#if localOpen}
          {#if localRows.length === 0}
            <div class="wb-section-empty">暂无本地分支</div>
          {:else}
            <div
              class="wb-list"
              class:virtualized={localVirtualized}
              role="list"
              aria-label="本地分支列表"
              data-virtualized={localVirtualized ? "true" : undefined}
              bind:this={localListEl}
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
              {#each visibleLocalRows as row (row.key)}
                {#if row.kind === "group"}
                  <button
                    type="button"
                    class="wb-group-row"
                    aria-expanded={row.open}
                    data-branch-group={`local:${row.prefix}`}
                    onclick={() => toggleBranchGroup(`local:${row.prefix}`, row.open)}
                  >
                    <Icon name={row.open ? "chevron-down" : "chevron-right"} size={11} />
                    <Icon name="folder" size={12} />
                    <span class="truncate">{row.prefix}</span>
                    <span class="wb-group-count">{row.count}</span>
                  </button>
                {:else}
                  {@const branch = row.branch}
                  {@const isCurrent = branch.current || branch.name === currentBranch}
                  {@const track = tracksByName.get(branch.name)}
                  {@const isMain = mainNames.has(branch.name)}
                  <div
                    role="listitem"
                    class="wb-row-shell"
                    class:indent={row.indent}
                    class:current={isCurrent}
                    class:focused={isFocusedBranch(branch)}
                    class:drop-target={isCurrent && dropOverCurrent}
                    data-branch-row={branch.name}
                    data-current-branch={isCurrent ? "true" : undefined}
                    data-branch-drop-target={isCurrent ? "current" : undefined}
                    data-drop-active={isCurrent && dropOverCurrent ? "true" : undefined}
                    draggable={!disabled && !isCurrent && !conflicted}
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
                        if (!isCurrent && !disabled) onSwitchBranch?.(branch.name);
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
                        <Icon name={isCurrent ? "check" : isMain ? "star" : "branch"} size={12} />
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
      <section class="wb-section" data-sidebar-section="remote">
        <div class="wb-section-head">
          <button
            type="button"
            class="wb-section-toggle"
            aria-expanded={remoteOpen}
            onclick={() => toggleSection("remote")}
          >
            <Icon name={remoteOpen ? "chevron-down" : "chevron-right"} size={12} />
            <Icon name="cloud" size={13} />
            <span class="wb-section-title">远程分支</span>
            <span class="count">{filteredRemote.length}</span>
          </button>
        </div>
        {#if remoteOpen}
          {#if remoteRows.length === 0}
            <div class="wb-section-empty">暂无远程分支</div>
          {:else}
            <div
              class="wb-list"
              class:virtualized={remoteVirtualized}
              role="list"
              aria-label="远程分支列表"
              data-virtualized={remoteVirtualized ? "true" : undefined}
              bind:this={remoteListEl}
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
              {#each visibleRemoteRows as row (row.key)}
                {#if row.kind === "group"}
                  <button
                    type="button"
                    class="wb-group-row"
                    aria-expanded={row.open}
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
                    data-remote-branch-row={branch.name}
                    draggable={!disabled && !conflicted}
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
      <section class="wb-section" data-sidebar-section="stashes">
        <div class="wb-section-head">
          <button
            type="button"
            class="wb-section-toggle"
            aria-expanded={stashesOpen}
            onclick={() => toggleSection("stashes")}
          >
            <Icon name={stashesOpen ? "chevron-down" : "chevron-right"} size={12} />
            <Icon name="archive" size={13} />
            <span class="wb-section-title">储藏</span>
            <span class="count">{filteredStashes.length}</span>
          </button>
          {#if onSaveStash}
            <button
              type="button"
              class="icon-btn sm wb-section-action"
              aria-label="新建储藏"
              disabled={disabled}
              title={effectiveDisabledReason ?? "临时保存当前改动"}
              onclick={() => onSaveStash?.()}
            >
              <Icon name="plus" size={12} />
            </button>
          {/if}
        </div>
        {#if stashesOpen}
          {#if filteredStashes.length === 0}
            <div class="wb-section-empty">暂无储藏</div>
          {:else}
            <div class="wb-list" role="list" aria-label="储藏列表">
              {#each filteredStashes as record, index (record.oid)}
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
      <section class="wb-section" data-sidebar-section="tags">
        <div class="wb-section-head">
          <button
            type="button"
            class="wb-section-toggle"
            aria-expanded={tagsOpen}
            onclick={() => toggleSection("tags")}
          >
            <Icon name={tagsOpen ? "chevron-down" : "chevron-right"} size={12} />
            <Icon name="tag" size={13} />
            <span class="wb-section-title">标签</span>
            <span class="count">{filteredTags.length}</span>
          </button>
          {#if onCreateTag}
            <button
              type="button"
              class="icon-btn sm wb-section-action"
              aria-label="新建标签"
              disabled={disabled}
              title={effectiveDisabledReason ?? "新建标签"}
              onclick={() => onCreateTag?.()}
            >
              <Icon name="plus" size={12} />
            </button>
          {/if}
        </div>
        {#if tagsOpen}
          {#if filteredTags.length === 0}
            <div class="wb-section-empty">暂无标签</div>
          {:else}
            <div
              class="wb-list"
              class:virtualized={tagsVirtualized}
              role="list"
              aria-label="标签列表"
              data-virtualized={tagsVirtualized ? "true" : undefined}
              bind:this={tagsListEl}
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
              {#each visibleTags as tag (tag.name)}
                {@const isFocused = focusedRef?.kind === "tag" && focusedRef.name === tag.name}
                <div role="listitem" class="wb-row-shell" class:focused={isFocused} data-tag-item={tag.name}>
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
      <section class="wb-section" data-sidebar-section="worktrees">
        <div class="wb-section-head">
          <button
            type="button"
            class="wb-section-toggle"
            aria-expanded={wtOpen}
            onclick={() => toggleSection("worktrees")}
          >
            <Icon name={wtOpen ? "chevron-down" : "chevron-right"} size={12} />
            <Icon name="package" size={13} />
            <span class="wb-section-title">工作树与子模块</span>
            <span class="count">{wtSubCount}</span>
          </button>
          {#if onCreateWorktree}
            <button
              type="button"
              class="icon-btn sm wb-section-action"
              aria-label="新建工作树"
              disabled={disabled}
              title={effectiveDisabledReason ?? "新建附属工作树"}
              onclick={() => onCreateWorktree?.()}
            >
              <Icon name="plus" size={12} />
            </button>
          {/if}
        </div>
        {#if wtOpen}
          {#if wtSubCount === 0}
            <div class="wb-section-empty">暂无附属工作树或子模块</div>
          {:else}
            <div class="wb-list" role="list" aria-label="工作树与子模块列表">
              {#each filteredWorktrees as item (item.path)}
                {@const isCurrent = currentKey !== null && normalizeRepoPath(item.path) === currentKey}
                <div
                  role="listitem"
                  class="wb-row-shell"
                  class:current={isCurrent}
                  data-worktree-item={item.path}
                >
                  <button
                    type="button"
                    class="wb-row-main"
                    disabled={disabled || item.missing}
                    title={item.missing
                      ? `目录已缺失：${displayPath(item.path)}`
                      : effectiveDisabledReason ?? `${baseName(item.path)} · ${displayPath(item.path)}`}
                    onclick={() => onOpenWorktree?.(item.path)}
                    oncontextmenu={(event) => {
                      event.preventDefault();
                      openWorktreeMenu(item, { x: event.clientX, y: event.clientY }, event.currentTarget);
                    }}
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
                    {#if item.linked}
                      <span class="wb-row-badge">wt</span>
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
</aside>

{#if activeMenu}
  <ContextMenu
    request={activeMenu}
    returnFocus={menuReturnFocus}
    onClose={() => {
      activeMenu = null;
      menuReturnFocus = null;
    }}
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

  /* 主视图是并排的分段：一行说清「看什么」，把竖向空间留给下面的分支与储藏。 */
  .wb-nav {
    display: flex;
    gap: var(--space-2);
    margin: 0 var(--space-6) 0 var(--space-8);
    padding: var(--space-2);
    border-radius: var(--radius);
    background: var(--hover);
    flex: none;
  }

  .wb-nav-item {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-6);
    flex: 1 1 auto;
    min-width: 0;
    height: var(--control-h-28);
    padding: 0 var(--space-6);
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    transition: var(--transition-interactive);
  }
  .wb-nav-item:hover {
    color: var(--fg);
  }
  .wb-nav-item.active {
    background: var(--segmented-active-bg);
    color: var(--fg);
    font-weight: var(--weight-semibold);
    box-shadow: var(--segmented-active-shadow);
  }
  .wb-nav-item.active > :global(.icon) {
    color: var(--accent-text);
  }
  .wb-nav-item:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  /* 有审查时是四项，图标让位给文字和计数。 */
  .wb-nav:has(> :nth-child(4)) .wb-nav-item > :global(.icon) {
    display: none;
  }

  .wb-nav-label {
    white-space: nowrap;
  }

  .wb-filter {
    padding: var(--space-8) var(--space-6) var(--space-4) var(--space-8);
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
    padding: 0 var(--space-6) var(--space-12);
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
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

  .wb-section {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .wb-section-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--control-h-26);
  }

  .wb-section-toggle {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    flex: 1 1 auto;
    min-width: 0;
    height: var(--control-h-26);
    padding: 0 var(--space-4);
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
    letter-spacing: 0.02em;
    text-align: left;
    transition: var(--transition-colors);
  }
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
    padding: var(--space-4) var(--space-12) var(--space-6) var(--space-24);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
  }

  .wb-list {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding-left: var(--space-4);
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
    font-size: var(--text-xs);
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
    padding-left: var(--space-12);
  }
  .wb-row-shell:hover {
    background: var(--hover);
  }
  .wb-row-shell.focused {
    background: var(--accent-softer);
    color: var(--accent-text);
  }
  .wb-row-shell.current {
    font-weight: var(--weight-semibold);
  }
  .wb-row-shell.drop-target {
    background: var(--accent-soft);
    border-color: var(--accent);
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
    font-size: var(--text-sm);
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
    flex: none;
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
    font-size: var(--text-micro);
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
  }
  .wb-row-shell:hover .wb-row-more,
  .wb-row-shell:focus-within .wb-row-more {
    opacity: 1;
  }
</style>
