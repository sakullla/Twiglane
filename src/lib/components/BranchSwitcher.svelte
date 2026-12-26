<script lang="ts">
  import { onMount } from "svelte";
  import { blockTops, blockWindow } from "../ui";
  import * as apiModule from "../api";
  import { isRemoteRepositoryKey, parseRemoteRepositoryKey, remoteRepositoryKey } from "../remote-worktree";
  import { bucketBranches, filterBranches, groupIsOpen, isDefaultBranch, mainBranchNames, trackingMap, trackingSummary, trackNameFor } from "../branches";
  import { getRecentBranches, recordRecentBranch, renameRecentBranch } from "../recent-branches";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type { IconName } from "../icons";
  import { joinMenuGroups } from "../menu-helpers";
  import type {
    BranchRecord,
    BranchListing,
    BranchState,
    BranchTrack,
    CompareRef,
    OpenedRepository,
    StashPreview,
    StatusSnapshot,
    SwitchWithStashMode,
    SwitchWithStashResult,
  } from "../types";
  import BranchOption from "./BranchOption.svelte";
  import ContextMenu, { type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import Popover from "./Popover.svelte";

  const { api } = apiModule;

  /**
   * 标题栏分支弹层：搜索本地和远程分支并直接切换，底部进入新建、合并与管理。
   * 切换与 BranchDialog 走同一个 api.switchBranch 和同一套写锁；失败时不应用任何快照，
   * 原因留在弹层里，工作区保持原样。
   * 右键或菜单键打开分支操作：切换、拉取（非当前分支只快进，不切换）、推送、合并、变基、新建、
   * 重命名、删除、复制名称；菜单叠在弹层上，Esc 只关菜单。重命名与删除的确认就地展开在弹层顶部。
   * 每个本地分支行尾有相对上游的 ↓落后 / ↑领先 小徽标（一次 for-each-ref 读出，不访问远程），
   * 顶部汇总「X 个需要拉取 / Y 个需要推送」，点一下只看这些分支。
   */
  interface Props {
    anchor: HTMLElement;
    opened: OpenedRepository;
    /** 切换被禁止的原因（读取或写入中）。 */
    blockedReason: string | null;
    /** 仓库当前进行中的操作（none / merge / rebase / cherry-pick / revert / bisect 等）。 */
    operation?: string | null;
    nextId: () => number;
    onBusy: (name: string | null) => void;
    onGeneration: (generation: number) => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onCommand: (id: string) => void;
    /** 「新建分支」：打开分支 modal 并直接展开新建表单；base 是预选起点，name 是带入的分支名。 */
    onCreateBranch: (base?: string, name?: string) => void;
    /** 搜索无结果时「在新工作区新建」：只有本机仓库才传，远端仓库不给这个入口。 */
    onCreateWorktree?: (name: string) => void;
    /** 删除分支：走分支管理里统一的删除确认（未合入再确认、同名远程、占用的工作区）。 */
    onDeleteBranch?: (branch: BranchRecord) => void;
    /** 把所点分支合并到当前分支：打开分支合并并预选来源。 */
    onMergeBranch?: (name: string) => void;
    /** 把当前分支合并到所点本地分支：打开分支合并并预选目标。 */
    onMergeInto?: (name: string) => void;
    /** 把当前分支变基到所点分支。 */
    onRebaseBranch?: (name: string) => void;
    /** 与当前分支只读对比：打开对比弹窗并预选当前分支与目标分支。 */
    onCompare?: (target: CompareRef) => void;
    /** 「创建 MR / PR」设置开关；关闭时当前分支创建入口不出现。 */
    changeRequestsEnabled?: boolean;
    /** 当前分支创建 MR/PR 的入口：只在开关开启且当前分支有名字时出现。 */
    onCreateChangeRequest?: () => void;
    /** 设置里的分支分组。缺省开启。 */
    branchGroups?: boolean;
    /** 打开其他工作区成功后交给外壳切换当前仓库。 */
    onOpened?: (repo: OpenedRepository) => void;
    /**
     * 打开其他工作区之前的外壳关卡。返回 false 时弹层不读取、不切换：用户取消了，
     * 或外壳已经收起弹层、改由自己走带确认的打开路径（弹层挡不住叠在上面的确认框）。
     */
    beforeOpen?: (path: string, anchor?: string) => Promise<boolean>;
    /** 读到全部本地分支的领先/落后后交给外壳：标题栏分支按钮据此汇总提醒。 */
    onTracking?: (tracks: BranchTrack[]) => void;
    /** R1：确认「暂存并切换」前的外壳关卡（例如检查未保存编辑器草稿）。返回 false 时不写入。 */
    beforeStashSwitch?: () => Promise<boolean>;
    /** R1：「暂存并切换」执行成功后的完整结果回调（含冲突状态与保留的储藏 OID）。 */
    onStashSwitchResult?: (result: SwitchWithStashResult) => void;
    /** R1：带回改动发生冲突时，直接打开冲突解决面板的入口。 */
    onOpenMerge?: () => void;
    onClose: (refocus?: boolean) => void;
  }

  let {
    anchor,
    opened,
    blockedReason,
    operation = null,
    nextId,
    onBusy,
    onGeneration,
    onSnapshot,
    onFailure,
    onNotice,
    onCommand,
    onCreateBranch,
    onCreateWorktree,
    onDeleteBranch,
    onMergeBranch,
    onMergeInto,
    onRebaseBranch,
    onCompare,
    changeRequestsEnabled = false,
    onCreateChangeRequest,
    branchGroups = true,
    onOpened,
    beforeOpen,
    onTracking,
    beforeStashSwitch,
    onStashSwitchResult,
    onOpenMerge,
    onClose,
  }: Props = $props();

  const ACTIONS: { id: string; label: string; icon: IconName; create?: boolean }[] = [
    { id: "task.branch", label: "新建分支", icon: "plus", create: true },
    { id: "task.merge", label: "合并到当前分支", icon: "merge" },
    { id: "task.branch", label: "管理分支与标签", icon: "tag" },
  ];
  const HEIGHTS = { label: 30, group: 30, branch: 36 };
  let scrollTop = $state(0);
  let viewport = $state(0);
  let listHost: HTMLElement | null = null;

  let branches = $state.raw<BranchRecord[]>([]);
  let defaultBranch = $state<string | null>(null);
  let mergeBases = $state<string[]>([]);
  let mainNames = $derived(mainBranchNames({ defaultBranch, mergeBases }));
  let groupOverrides = $state<Record<string, boolean>>({});
  let loading = $state(true);
  let query = $state("");
  let active = $state(0);
  let errorText = $state<string | null>(null);
  let openingWorktree = $state(false);
  let menu = $state<ContextMenuRequest | null>(null);
  /** 领先/落后：独立读取，慢或失败都不挡列表与切换。 */
  let tracks = $state.raw<Map<string, BranchTrack>>(new Map());
  let summary = $derived(trackingSummary([...tracks.values()]));
  /** 只看需要拉取 / 推送的分支。 */
  let syncFilter = $state<"pull" | "push" | null>(null);
  /* 拉取/推送完成、对应数量归零后自动退出筛选，避免停留在「0 个需要拉取」的空列表。 */
  $effect(() => {
    if (syncFilter === "pull" && summary.pull === 0) syncFilter = null;
    else if (syncFilter === "push" && summary.push === 0) syncFilter = null;
  });
  /** 就地展开的重命名；删除统一交给分支管理里的删除确认框。 */
  let editing = $state<{ kind: "rename"; branch: BranchRecord; value: string } | null>(null);
  let working = $state<string | null>(null);
  /** 远程分支的短名被跟踪别处的本地分支占用：给出「切到本地同名分支」或「以新名称检出」两条路。 */
  let mismatch = $state<{ remote: string; local: string; suggested: string } | null>(null);
  /** R1：因本地未提交改动导致切换被拦截时，就地展开「暂存并切换」确认流。 */
  interface StashSwitchFlow {
    targetName: string;
    trackAsName: string | null;
    displayTarget: string;
    reason: string;
    mode: SwitchWithStashMode;
    includeUntracked: boolean;
    untrackedConflictHint: boolean;
    loadingPreview: boolean;
    preview: StashPreview | null;
    previewError: string | null;
    previewGeneration: number;
    staleNotice: string | null;
    conflictResult: SwitchWithStashResult | null;
  }
  let stashSwitch = $state<StashSwitchFlow | null>(null);
  let stashPreviewSerial = 0;
  /** 切换在途时弹层可能已被收起，甚至换成了别的弹层；那时不能再替它们关闭。 */
  let mounted = true;

  function supportsStashSwitch(path: string): boolean {
    const check = (apiModule as { remoteHasCapability?: (key: string, capability: string) => boolean }).remoteHasCapability;
    return typeof check === "function" ? check(path, "branchSwitchWithStash") : true;
  }

  let canStashSwitch = $derived(supportsStashSwitch(opened.summary.path));

  function canOfferStashSwitch(): boolean {
    return (
      !(operation && operation !== "none") &&
      !opened.snapshot.branch.unborn &&
      !opened.snapshot.files.some((file) => file.unmerged)
    );
  }

  function fallbackStashPreview(includeUntracked: boolean): StashPreview {
    const files = opened.snapshot.files ?? [];
    const trackedPaths = files.filter((file) => !file.untracked).map((file) => file.path);
    const untrackedPaths = files.filter((file) => file.untracked).map((file) => file.path);
    const willSavePaths = includeUntracked ? [...trackedPaths, ...untrackedPaths] : trackedPaths;
    return {
      trackedCount: trackedPaths.length,
      untrackedCount: untrackedPaths.length,
      ignoredCount: 0,
      trackedPaths,
      untrackedPaths,
      ignoredPaths: [],
      includeUntracked,
      willSaveCount: willSavePaths.length,
      willSavePaths,
      canSave: willSavePaths.length > 0,
      summary: `已跟踪 ${trackedPaths.length} 个、未跟踪 ${untrackedPaths.length} 个`,
    };
  }

  async function loadStashSwitchPreview(includeUntracked: boolean, startGeneration?: number, retried = false) {
    if (!stashSwitch) return;
    const path = opened.summary.path;
    const serial = ++stashPreviewSerial;
    const gen = startGeneration ?? Math.max(opened.generation, stashSwitch.previewGeneration);
    if (typeof api.stashState !== "function") {
      stashSwitch = {
        ...stashSwitch,
        loadingPreview: false,
        preview: fallbackStashPreview(includeUntracked),
        previewError: null,
        previewGeneration: gen,
      };
      return;
    }
    stashSwitch = { ...stashSwitch, loadingPreview: true, previewError: null };
    try {
      const state = await api.stashState(path, includeUntracked, gen, nextId());
      if (!mounted || serial !== stashPreviewSerial || opened.summary.path !== path || !stashSwitch) return;
      onGeneration(state.generation);
      stashSwitch = {
        ...stashSwitch,
        loadingPreview: false,
        preview: state.preview,
        previewError: null,
        previewGeneration: state.generation,
      };
    } catch (error) {
      if (!mounted || serial !== stashPreviewSerial || opened.summary.path !== path || !stashSwitch) return;
      const failure = normalizeError(error);
      if (failure.generation !== undefined) onGeneration(failure.generation);
      if ((failure.code === "stale" || failure.code === "stale_state") && !retried && failure.generation !== undefined) {
        await loadStashSwitchPreview(includeUntracked, failure.generation, true);
        return;
      }
      stashSwitch = {
        ...stashSwitch,
        loadingPreview: false,
        preview: fallbackStashPreview(includeUntracked),
        previewError: failure.message,
        previewGeneration: Math.max(opened.generation, failure.generation ?? gen),
      };
    }
  }

  function openStashSwitch(targetName: string, trackAsName: string | null, reason: string, failureGeneration?: number) {
    const untrackedConflictHint = /未跟踪|untracked/i.test(reason);
    const initialGeneration = Math.max(opened.generation, failureGeneration ?? 0);
    errorText = null;
    mismatch = null;
    stashSwitch = {
      targetName,
      trackAsName,
      displayTarget: trackAsName ?? targetName,
      reason,
      mode: "keep",
      includeUntracked: untrackedConflictHint,
      untrackedConflictHint,
      loadingPreview: false,
      preview: null,
      previewError: null,
      previewGeneration: initialGeneration,
      staleNotice: null,
      conflictResult: null,
    };
    void loadStashSwitchPreview(untrackedConflictHint, initialGeneration);
  }

  function cancelStashSwitch() {
    if (working) return;
    stashPreviewSerial += 1;
    stashSwitch = null;
    errorText = null;
  }

  function toggleStashUntracked(checked: boolean) {
    if (!stashSwitch || working) return;
    stashSwitch = { ...stashSwitch, includeUntracked: checked, staleNotice: null };
    void loadStashSwitchPreview(checked);
  }

  async function confirmStashSwitch() {
    const flow = stashSwitch;
    if (!flow || working || blockedReason || !canStashSwitch || (flow.preview && !flow.preview.canSave)) return;
    const repo = opened;
    if (repo.generation > flow.previewGeneration) {
      stashSwitch = {
        ...flow,
        staleNotice: "仓库在预览后已发生变化，本次未临时保存或切换。已重新核对受影响改动，请确认后再执行。",
      };
      await loadStashSwitchPreview(flow.includeUntracked, repo.generation);
      return;
    }
    if (beforeStashSwitch) {
      let proceed = false;
      try {
        proceed = await beforeStashSwitch();
      } catch {
        proceed = false;
      }
      if (!proceed || !mounted || !stashSwitch || opened.summary.path !== repo.summary.path) return;
    }
    errorText = null;
    working = "正在临时保存改动并切换";
    onBusy("branch");
    try {
      const result = await api.switchBranchWithStash(
        repo.summary.path,
        flow.targetName,
        flow.trackAsName,
        flow.mode,
        flow.includeUntracked,
        flow.previewGeneration,
        nextId(),
      );
      if (opened.summary.path !== repo.summary.path) return;
      if (!repo.snapshot.branch.detached && repo.snapshot.branch.name && repo.snapshot.branch.name !== result.snapshot.branch.name) {
        recordRecentBranch(repo.summary.path, repo.snapshot.branch.name);
        recentRevision += 1;
      }
      onGeneration(result.generation);
      onSnapshot(result.snapshot);
      onStashSwitchResult?.(result);
      if (result.conflicted) {
        const target = result.snapshot.branch.name ?? flow.displayTarget;
        onNotice(result.note || `已切换到 ${target}，带回改动时发生 ${result.conflictPaths.length} 个冲突，原临时保存记录已保留。`);
        if (mounted) {
          stashSwitch = { ...flow, staleNotice: null, conflictResult: result };
        }
        return;
      }
      stashSwitch = null;
      const target = result.snapshot.branch.name ?? flow.displayTarget;
      onNotice(
        result.note ||
          (result.applied
            ? `已临时保存、切换到 ${target} 并带回改动（原临时保存记录已保留）。`
            : `已临时保存改动并切换到 ${target}（改动留在临时保存列表中）。`),
      );
      if (mounted) onClose();
    } catch (error) {
      const failure = normalizeError(error);
      if (opened.summary.path !== repo.summary.path) return;
      if (failure.generation !== undefined) onGeneration(failure.generation);
      if (failure.code === "stale" || failure.code === "stale_state") {
        if (mounted && stashSwitch) {
          stashSwitch = {
            ...flow,
            staleNotice: "仓库在预览后已发生变化，本次未临时保存或切换。已重新核对受影响改动，请确认后再执行。",
          };
          void loadStashSwitchPreview(flow.includeUntracked, failure.generation ?? opened.generation);
        }
        return;
      }
      errorText = failure.message;
      onFailure(failure);
    } finally {
      working = null;
      onBusy(null);
    }
  }

  let currentName = $derived(opened.snapshot.branch.name);
  let recentRevision = $state(0);
  let recentNames = $derived.by(() => {
    void recentRevision;
    return getRecentBranches(opened.summary.path, opened.snapshot.branch.detached ? null : currentName);
  });
  let sorted = $derived(branches
        .filter((branch) => !(branch.remote && branch.name.endsWith("/HEAD")))
        // 本地在前、当前分支最前；数量截断时留下的也是这些。
        .sort((a, b) => Number(a.remote) - Number(b.remote) || Number(isCurrent(b)) - Number(isCurrent(a))));
  let filtered = $derived.by(() => {
    const matched = filterBranches(sorted, query);
    if (!syncFilter) return matched;
    return matched.filter((branch) => {
      const track = branch.remote ? undefined : tracks.get(branch.name);
      return syncFilter === "pull" ? (track?.behind ?? 0) > 0 : (track?.ahead ?? 0) > 0;
    });
  });

  interface SwitchLabel { kind: "label"; key: string; text: string }
  interface SwitchGroup { kind: "group"; key: string; scope: string; prefix: string; open: boolean; count: number; merged: number }
  interface SwitchBranch { kind: "branch"; key: string; branch: BranchRecord; index: number }
  type SwitchRow = SwitchLabel | SwitchGroup | SwitchBranch;

  let view = $derived.by(() => {
    const cleanFilter = query.trim() === "" && syncFilter === null;
    const grouping = branchGroups !== false && cleanFilter;
    const options: BranchRecord[] = [];
    const rows: SwitchRow[] = [];
    const rowOf: number[] = [];
    const pushSection = (sectionBranches: BranchRecord[], label: string, scope: string, flat = false) => {
      if (sectionBranches.length === 0) return;
      rows.push({ kind: "label", key: `label:${scope}`, text: label });
      const buckets = grouping && !flat ? bucketBranches(sectionBranches) : { top: sectionBranches, groups: [] };
      const pushBranch = (branch: BranchRecord) => {
        const index = options.length;
        rowOf.push(rows.length);
        options.push(branch);
        rows.push({ kind: "branch", key: `${scope}:${branch.name}`, branch, index });
      };
      for (const branch of buckets.top) pushBranch(branch);
      for (const group of buckets.groups) {
        const key = `${scope}:${group.prefix}`;
        const open = groupIsOpen(group.branches, currentName, groupOverrides, key);
        rows.push({ kind: "group", key, scope, prefix: group.prefix, open, count: group.branches.length, merged: group.branches.filter((branch) => branch.merged === true).length });
        if (open) for (const branch of group.branches) pushBranch(branch);
      }
    };
    const localBranches = filtered.filter((branch) => !branch.remote);
    if (cleanFilter && recentNames.length > 0) {
      const localByName = new Map(localBranches.map((branch) => [branch.name, branch]));
      const recentBranches = recentNames
        .map((name) => localByName.get(name))
        .filter((branch): branch is BranchRecord => Boolean(branch && !isCurrent(branch)));
      pushSection(recentBranches, "最近访问", "recent", true);
    }
    pushSection(localBranches, "本地分支", "local");
    pushSection(filtered.filter((branch) => branch.remote), "远程分支", "remote");
    return { options, rows, rowOf };
  });
  let matched = $derived(view.options);
  let tops = $derived(blockTops(view.rows.map((row) => HEIGHTS[row.kind]), 0));
  let span = $derived(blockWindow(tops, scrollTop, viewport || 360, 180, 24));
  let shown = $derived.by(() => {
    const rows = [];
    for (let at = span.start; at < span.end; at++) rows.push({ row: view.rows[at], at });
    const at = view.rowOf[active];
    if (at !== undefined && (at < span.start || at >= span.end)) rows.push({ row: view.rows[at], at });
    return rows;
  });
  $effect(() => {
    query;
    scrollTop = 0;
    if (listHost) listHost.scrollTop = 0;
  });
  function trackList(node: HTMLElement) {
    const host = node.parentElement!;
    listHost = host;
    const read = () => { scrollTop = host.scrollTop; viewport = host.clientHeight; };
    read();
    host.addEventListener("scroll", read, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    observer?.observe(host);
    return { destroy() { host.removeEventListener("scroll", read); observer?.disconnect(); listHost = null; } };
  }
  let layoutKey = "";

  $effect(() => {
    const nextKey = `${opened.summary.path}\0${branchGroups !== false}`;
    if (nextKey === layoutKey) return;
    layoutKey = nextKey;
    groupOverrides = {};
  });

  /** 默认项落在第一个可切过去的分支上：一次回车就能切换（R6）。 */
  $effect(() => {
    const first = matched.findIndex((branch) => !isCurrent(branch) && !elsewhere(branch));
    active = first >= 0 ? first : 0;
  });

  function isCurrent(branch: BranchRecord): boolean {
    return !branch.remote && branch.name === currentName;
  }

  function elsewhere(branch: BranchRecord): string | null {
    return branch.worktree && !isCurrent(branch) ? `正被其他工作区使用：${branch.worktree}` : null;
  }

  function reasonFor(branch: BranchRecord): string | null {
    if (isCurrent(branch)) return null;
    return elsewhere(branch) ?? blockedReason;
  }

  /** 列表是只读取：不占写锁，也不改外壳状态，只有 generation 过期时跟上一次。 */
  async function readBranches(): Promise<BranchListing> {
    const path = opened.summary.path;
    try {
      return await api.branchList(path, opened.generation, nextId());
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code !== "stale" || failure.generation === undefined) throw failure;
      if (!mounted || opened.summary.path !== path) throw failure;
      onGeneration(failure.generation);
      return api.branchList(path, failure.generation, nextId());
    }
  }

  /** 列表与领先/落后分开读：领先/落后只是提示，读不出来不影响切换。 */
  async function readTracking(path: string, generation: number) {
    try {
      const result = await api.branchTracking(path, generation, nextId());
      if (!mounted || opened.summary.path !== path || !result || result.generation < Math.max(generation, opened.generation)) return;
      const list = result?.branches ?? [];
      tracks = trackingMap(list);
      onTracking?.(list);
    } catch {
      // 只是少了徽标。
    }
  }

  function acceptListing(result: Pick<BranchListing, "branches" | "defaultBranch" | "mergeBases"> | null | undefined) {
    branches = result?.branches ?? [];
    defaultBranch = result?.defaultBranch ?? null;
    mergeBases = result?.mergeBases ?? [];
  }

  onMount(() => {
    const path = opened.summary.path;
    void readBranches()
      .then((result) => {
        if (mounted && opened.summary.path === path) {
          acceptListing(result);
          void readTracking(path, result?.generation ?? opened.generation);
        }
      })
      .catch((error) => {
        if (opened.summary.path === path) errorText = normalizeError(error).message;
      })
      .finally(() => {
        loading = false;
      });
    return () => {
      mounted = false;
    };
  });

  function toggleGroup(scope: string, prefix: string) {
    const key = `${scope}:${prefix}`;
    const row = view.rows.find((item) => item.kind === "group" && item.key === key);
    const open = row?.kind === "group" ? row.open : false;
    groupOverrides = { ...groupOverrides, [key]: !open };
  }

  /** 打开占用该分支的工作区。不把那个分支检出到当前工作区。 */
  async function openWorktree(branch: BranchRecord) {
    const path = branch.worktree;
    if (!path || blockedReason || openingWorktree) return;
    const repo = opened;
    const endpoint = parseRemoteRepositoryKey(repo.summary.path);
    errorText = null;
    openingWorktree = true;
    if (beforeOpen) {
      let proceed = false;
      try {
        proceed = endpoint
          ? await beforeOpen(remoteRepositoryKey(endpoint.hostId, path), repo.summary.path)
          : await beforeOpen(path);
      } catch {
        proceed = false;
      }
      if (!proceed || !mounted || opened.summary.path !== repo.summary.path) {
        openingWorktree = false;
        return;
      }
    }
    onBusy("open");
    try {
      const next = isRemoteRepositoryKey(repo.summary.path)
        ? await api.openLinkedWorktree(repo.summary.path, path)
        : await api.openRepository(path, nextId());
      if (!mounted || opened.summary.path !== repo.summary.path) return;
      onOpened?.(next);
      onClose();
    } catch (error) {
      const failure = normalizeError(error);
      errorText = failure.message;
      onFailure(failure);
    } finally {
      openingWorktree = false;
      onBusy(null);
    }
  }

  async function copyName(name: string) {
    try {
      await navigator.clipboard.writeText(name);
      onNotice(`已复制分支名 ${name}`);
    } catch {
      errorText = "无法写入剪贴板，请手动复制分支名。";
    }
  }

  /** 远程分支名拆成远程与分支：远程名里不含 /。 */
  function splitRemote(name: string): { remote: string; short: string } {
    const slash = name.indexOf("/");
    return slash > 0 ? { remote: name.slice(0, slash), short: name.slice(slash + 1) } : { remote: "", short: name };
  }

  /** 写入完成后：外壳收下快照，弹层就地换成新列表并重读领先/落后，用户可以接着操作下一个分支。 */
  function acceptState(result: BranchState, path: string) {
    if (opened.summary.path !== path) return;
    onSnapshot(result.snapshot);
    if (!mounted) return;
    acceptListing(result);
    void readTracking(path, result.generation);
  }

  /**
   * 不切换分支的写入（拉取、推送、重命名、删除）：占外壳的写锁（onBusy），失败时原因留在弹层里，
   * 也交给外壳统一处理；成功后弹层留着，便于连续处理多个分支。
   */
  async function runWrite(label: string, busy: string, action: (path: string, generation: number) => Promise<BranchState>, done: string) {
    if (working || blockedReason) return;
    const repo = opened;
    errorText = null;
    working = label;
    onBusy(busy);
    try {
      const result = await action(repo.summary.path, repo.generation);
      acceptState(result, repo.summary.path);
      editing = null;
      onNotice(done);
      return true;
    } catch (error) {
      const failure = normalizeError(error);
      if (opened.summary.path !== repo.summary.path) return false;
      if (failure.generation !== undefined) onGeneration(failure.generation);
      if (mounted) errorText = failure.message;
      onFailure(failure);
      return false;
    } finally {
      working = null;
      onBusy(null);
    }
  }

  function pullBranch(branch: BranchRecord) {
    if (isCurrent(branch)) {
      onClose();
      onCommand("sync.pull");
      return;
    }
    const behind = tracks.get(branch.name)?.behind ?? 0;
    void runWrite(
      `正在拉取 ${branch.name}`,
      "pull",
      (path, generation) => api.updateBranch(path, branch.name, generation, nextId()),
      behind > 0 ? `已把 ${branch.name} 快进 ${behind} 个提交，没有切换分支。` : `${branch.name} 已与上游一致，没有切换分支。`,
    );
  }

  function pushLocal(branch: BranchRecord) {
    if (isCurrent(branch)) {
      onClose();
      onCommand("sync.push");
      return;
    }
    void runWrite(
      `正在推送 ${branch.name}`,
      "push",
      (path, generation) => api.pushLocalBranch(path, branch.name, generation, nextId()),
      branch.upstream ? `已推送 ${branch.name}，没有强行推送。` : `已发布 ${branch.name} 并建立上游。`,
    );
  }

  function startRename(branch: BranchRecord) {
    errorText = null;
    editing = { kind: "rename", branch, value: branch.name };
  }

  function submitRename() {
    if (editing?.kind !== "rename") return;
    const { branch, value } = editing;
    const next = value.trim();
    if (!next || next === branch.name) {
      editing = null;
      return;
    }
    const repoPath = opened.summary.path;
    void runWrite(
      `正在重命名 ${branch.name}`,
      "branch",
      (path, generation) => api.renameBranch(path, branch.name, next, generation, nextId()),
      `已把 ${branch.name} 重命名为 ${next}。`,
    ).then((ok) => {
      if (ok) {
        renameRecentBranch(repoPath, branch.name, next);
        recentRevision += 1;
      }
    });
  }

  function compareReason(branch: BranchRecord): string | undefined {
    if (opened.snapshot.branch.unborn || !opened.snapshot.branch.headOid) {
      return "当前仓库还没有提交（无 HEAD），暂时无法对比";
    }
    if (!branch.targetOid) {
      return "缺少该分支的目标提交号，无法对比";
    }
    return undefined;
  }

  /** 分支行的操作菜单：与分支管理统一分组顺序；当前分支隐藏自指无意义项，拉取/推送不切换分支，重命名就地确认。 */
  function openMenu(branch: BranchRecord, point: { x: number; y: number }) {
    const busy = blockedReason ?? (working ? `${working}…` : undefined) ?? (openingWorktree ? "正在打开工作区" : undefined);
    const current = isCurrent(branch);
    const occupied = elsewhere(branch) ?? undefined;

    // 被其他工作区占用的分支：只列出能做的操作（打开工作区、新建分支、对比、合并、变基、复制），
    // 不再用 5 条重复灰显项把菜单拉长（与分支管理弹窗的 worktreeMenu 保持一致）。
    if (occupied && !current) {
      const worktreeHead: ContextMenuEntry[] = [
        { heading: "已在其他工作区中检出" },
        ...(branch.worktree
          ? [{ id: "open-worktree", label: "打开此工作区", icon: "folder-open" as const, disabledReason: busy, run: () => void openWorktree(branch) }]
          : []),
      ];
      const worktreeBranch: ContextMenuEntry[] = [
        { id: "create", label: "从此分支新建分支…", icon: "plus", disabledReason: busy, run: () => onCreateBranch(branch.name) },
        ...(onCompare
          ? [{
              id: "compare",
              label: "与当前分支对比…",
              icon: "git-compare" as const,
              disabledReason: (working ? `${working}…` : openingWorktree ? "正在打开工作区" : undefined) ?? compareReason(branch),
              run: () => {
                if (working || openingWorktree || !branch.targetOid) return;
                onCompare({ kind: branch.remote ? "remote" : "local", name: branch.name, oid: branch.targetOid });
              },
            }]
          : []),
        ...(onMergeBranch
          ? [{ id: "merge", label: `合并到当前分支（${currentName ?? "HEAD"}）…`, icon: "merge" as const, disabledReason: busy, run: () => onMergeBranch?.(branch.name) }]
          : []),
        ...(onRebaseBranch && currentName
          ? [{ id: "rebase", label: "把当前分支变基到此分支…", icon: "branch" as const, disabledReason: busy, run: () => onRebaseBranch?.(branch.name) }]
          : []),
      ];
      const worktreeOther: ContextMenuEntry[] = [
        { id: "copy", label: "复制分支名", icon: "copy", run: () => void copyName(branch.name) },
        { id: "manage", label: "在分支管理中打开…", icon: "settings", run: () => onCommand("task.branch") },
      ];
      menu = { x: point.x, y: point.y, entries: joinMenuGroups(worktreeHead, worktreeBranch, worktreeOther), label: `${branch.name} 的操作` };
      return;
    }

    const primaryGroup: ContextMenuEntry[] = [];
    if (!current) {
      primaryGroup.push({
        id: "switch",
        label: branch.remote ? "检出为本地分支并切换" : "切换到此分支",
        icon: "check-circle",
        disabledReason: busy,
        run: () => void choose(branch),
      });
    }
    if (!branch.remote) {
      const track = tracks.get(branch.name);
      const upstream = track?.upstream ?? branch.upstream;
      const behind = track?.behind ?? 0;
      const ahead = track?.ahead ?? 0;
      const noUpstream = upstream ? undefined : "没有上游分支，无法拉取；可以先推送并建立上游";
      const gone = track?.gone ? `上游 ${upstream} 已从远程删除` : undefined;
      primaryGroup.push(
        {
          id: "pull",
          label: current ? "拉取（快进）" : behind > 0 ? `拉取 ${behind} 个提交（快进，不切换）` : "拉取（快进，不切换）",
          icon: "download",
          disabledReason: noUpstream ?? gone ?? busy,
          run: () => pullBranch(branch),
        },
        {
          id: "push",
          label: !upstream || track?.gone ? "推送并建立上游" : ahead > 0 ? `推送 ${ahead} 个提交` : "推送",
          icon: "upload",
          disabledReason: busy,
          run: () => pushLocal(branch),
        },
      );
    }

    const branchAndMergeGroup: ContextMenuEntry[] = [
      {
        id: "create",
        label: "从此分支新建分支…",
        icon: "plus",
        disabledReason: busy,
        run: () => onCreateBranch(current ? undefined : branch.name),
      },
    ];
    if (onCompare && !current) {
      branchAndMergeGroup.push({
        id: "compare",
        label: "与当前分支对比…",
        icon: "git-compare",
        disabledReason: (working ? `${working}…` : openingWorktree ? "正在打开工作区" : undefined) ?? compareReason(branch),
        run: () => {
          if (working || openingWorktree || !branch.targetOid) return;
          onCompare({
            kind: branch.remote ? "remote" : "local",
            name: branch.name,
            oid: branch.targetOid,
          });
        },
      });
    }
    if (!current) {
      if (onMergeBranch) {
        branchAndMergeGroup.push({
          id: "merge",
          label: `合并到当前分支（${currentName ?? "HEAD"}）…`,
          icon: "merge",
          disabledReason: busy,
          run: () => onMergeBranch?.(branch.name),
        });
      }
      if (onMergeInto && !branch.remote && currentName) {
        branchAndMergeGroup.push({
          id: "merge-into",
          label: `把 ${currentName} 合并到此分支…`,
          icon: "merge",
          disabledReason: busy,
          run: () => onMergeInto?.(branch.name),
        });
      }
      if (onRebaseBranch && currentName) {
        branchAndMergeGroup.push({
          id: "rebase",
          label: "把当前分支变基到此分支…",
          icon: "branch",
          disabledReason: busy,
          run: () => onRebaseBranch?.(branch.name),
        });
      }
    }

    const editAndManageGroup: ContextMenuEntry[] = [];
    if (!branch.remote) {
      editAndManageGroup.push({
        id: "rename",
        label: "重命名…",
        icon: "pencil",
        disabledReason: busy,
        run: () => startRename(branch),
      });
    }
    editAndManageGroup.push(
      { id: "copy", label: "复制分支名", icon: "copy", run: () => void copyName(branch.name) },
      { id: "manage", label: "在分支管理中打开…", icon: "settings", run: () => onCommand("task.branch") },
    );

    const dangerGroup: ContextMenuEntry[] = [];
    if (!current) {
      if (!branch.remote) {
        dangerGroup.push({
          id: "delete",
          label: "删除分支…",
          icon: "trash",
          danger: true,
          disabledReason: busy,
          run: () => onDeleteBranch?.(branch),
        });
      } else {
        dangerGroup.push({
          id: "delete-remote",
          label: "从远程删除…",
          icon: "trash",
          danger: true,
          disabledReason: busy,
          run: () => onDeleteBranch?.(branch),
        });
      }
    }

    const entries = joinMenuGroups(primaryGroup, branchAndMergeGroup, editAndManageGroup, dangerGroup);
    menu = { x: point.x, y: point.y, entries, label: `${branch.name} 的操作` };
  }

  /** 分组行：展开收起、复制前缀；远程分组可以直接获取更新。 */
  function openGroupMenu(row: SwitchGroup, point: { x: number; y: number }) {
    const entries: ContextMenuEntry[] = [
      { id: "toggle", label: row.open ? "收起分组" : "展开分组", icon: row.open ? "chevron-up" : "chevron-down", run: () => toggleGroup(row.scope, row.prefix) },
      { id: "copy-prefix", label: "复制前缀", icon: "copy", run: () => void copyName(`${row.prefix}/`) },
    ];
    if (row.scope === "remote") {
      entries.push({ separator: true });
      entries.push({
        id: "fetch",
        label: "获取远程更新",
        icon: "refresh",
        disabledReason: blockedReason ?? undefined,
        run: () => {
          onClose();
          onCommand("sync.fetch");
        },
      });
    }
    menu = { x: point.x, y: point.y, entries, label: `分组 ${row.prefix} 的操作` };
  }

  /** 弹层其他位置（分区标题、空白）不出原生菜单。 */
  function quietMenu(event: MouseEvent) {
    const target = event.target as Element | null;
    if (target?.closest?.("input, textarea")) return;
    event.preventDefault();
  }

  async function choose(branch: BranchRecord | undefined) {
    if (!branch || reasonFor(branch)) return;
    if (isCurrent(branch)) {
      onClose();
      return;
    }
    const repo = opened;
    errorText = null;
    mismatch = null;
    stashSwitch = null;
    onBusy("branch");
    try {
      const result = await api.switchBranch(repo.summary.path, branch.name, repo.generation, nextId());
      if (opened.summary.path !== repo.summary.path) return;
      if (!repo.snapshot.branch.detached && repo.snapshot.branch.name && repo.snapshot.branch.name !== result.snapshot.branch.name) {
        recordRecentBranch(repo.summary.path, repo.snapshot.branch.name);
        recentRevision += 1;
      }
      onSnapshot(result.snapshot);
      onNotice(`已切换到 ${result.snapshot.branch.name ?? branch.name}`);
      if (mounted) onClose();
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "branch_upstream_mismatch" && branch.remote) {
        if (failure.generation !== undefined) onGeneration(failure.generation);
        const short = branch.name.slice(branch.name.indexOf("/") + 1);
        mismatch = { remote: branch.name, local: short, suggested: trackNameFor(branch.name, branches) };
        return;
      }
      if (failure.code === "local_changes" && canOfferStashSwitch()) {
        if (failure.generation !== undefined) onGeneration(failure.generation);
        openStashSwitch(branch.name, null, failure.message, failure.generation);
        return;
      }
      errorText = failure.message;
      onFailure(failure);
    } finally {
      onBusy(null);
    }
  }

  async function trackAs(remote: string, local: string) {
    const repo = opened;
    errorText = null;
    stashSwitch = null;
    onBusy("branch");
    try {
      const result = await api.trackRemoteAs(repo.summary.path, remote, local, opened.generation, nextId());
      if (opened.summary.path !== repo.summary.path) return;
      mismatch = null;
      if (!repo.snapshot.branch.detached && repo.snapshot.branch.name && repo.snapshot.branch.name !== result.snapshot.branch.name) {
        recordRecentBranch(repo.summary.path, repo.snapshot.branch.name);
        recentRevision += 1;
      }
      onSnapshot(result.snapshot);
      onNotice(`已检出 ${remote} 为本地分支 ${local} 并切换过去。`);
      if (mounted) onClose();
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "local_changes" && canOfferStashSwitch()) {
        if (failure.generation !== undefined) onGeneration(failure.generation);
        openStashSwitch(remote, local, failure.message, failure.generation);
        return;
      }
      errorText = failure.message;
      onFailure(failure);
    } finally {
      onBusy(null);
    }
  }
</script>

<Popover
  {anchor}
  label="切换分支"
  placeholder="搜索本地或远程分支"
  bind:query
  bind:active
  count={matched.length}
  onChoose={(index) => void choose(matched[index])}
  onItemContextMenu={(index, point) => {
    const branch = matched[index];
    if (branch) openMenu(branch, point);
  }}
  {onClose}
>
  {#snippet notice()}
    {#if summary.pull > 0 || summary.push > 0 || syncFilter}
      <div class="branch-sync-summary" role="group" aria-label="需要同步的分支" data-branch-sync-summary>
        {#if summary.pull > 0 || syncFilter === "pull"}
          <button
            type="button"
            class="branch-sync-chip"
            aria-pressed={syncFilter === "pull"}
            title="只看落后上游、可以拉取的分支（数字来自上次获取远程）"
            onmousedown={(event) => event.stopPropagation()}
            onclick={() => (syncFilter = syncFilter === "pull" ? null : "pull")}
          ><Icon name="arrow-down" size={12} /><span class="num">{summary.pull}</span> 个需要拉取</button>
        {/if}
        {#if summary.push > 0 || syncFilter === "push"}
          <button
            type="button"
            class="branch-sync-chip"
            aria-pressed={syncFilter === "push"}
            title="只看领先上游、可以推送的分支"
            onmousedown={(event) => event.stopPropagation()}
            onclick={() => (syncFilter = syncFilter === "push" ? null : "push")}
          ><Icon name="arrow-up" size={12} /><span class="num">{summary.push}</span> 个需要推送</button>
        {/if}
      </div>
    {/if}
    {#if editing?.kind === "rename"}
      {@const target = editing.branch}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <form
        class="branch-inline-form"
        aria-label={`重命名 ${target.name}`}
        onmousedown={(event) => event.stopPropagation()}
        onsubmit={(event) => {
          event.preventDefault();
          submitRename();
        }}
      >
        <p>重命名本地分支 <code>{target.name}</code>{#if target.upstream}；上游 <code>{target.upstream}</code> 保持不变{/if}</p>
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="input"
          aria-label="新的分支名称"
          spellcheck="false"
          autocomplete="off"
          autofocus
          bind:value={editing.value}
          onkeydown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
              event.preventDefault();
              editing = null;
            }
          }}
        />
        <div class="row">
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => (editing = null)}>取消</button>
          <button type="submit" class="btn btn-primary btn-sm" disabled={working !== null || blockedReason !== null || !editing.value.trim()} title={blockedReason ?? undefined}>重命名</button>
        </div>
      </form>
    {/if}
    {#if working}
      <p class="switcher-notice" role="status"><span class="spinner"></span><span>{working}…</span></p>
    {:else if blockedReason && !errorText}
      <p class="switcher-notice" role="status">
        <Icon name="info" size={14} />
        <span>{blockedReason}</span>
      </p>
    {/if}
    {#if mismatch}
      {@const info = mismatch}
      {@const localRecord = branches.find((item) => !item.remote && item.name === info.local)}
      <div class="switcher-choice" role="alert">
        <p>
          <Icon name="info" size={14} />
          <span>本地已有 <code>{info.local}</code>{#if localRecord?.upstream}（跟踪 <code>{localRecord.upstream}</code>）{/if}，不能直接用这个名字检出 <code>{info.remote}</code>。</span>
        </p>
        <div class="switcher-choice-actions">
          <button type="button" class="btn btn-primary btn-sm" disabled={blockedReason !== null} title={blockedReason ?? `新建本地分支 ${info.suggested} 并跟踪 ${info.remote}`} onclick={() => void trackAs(info.remote, info.suggested)}>
            <Icon name="branch" size={13} />检出为 {info.suggested}
          </button>
          {#if localRecord && !isCurrent(localRecord)}
            <button type="button" class="btn btn-secondary btn-sm" disabled={blockedReason !== null} title={blockedReason ?? `切换到本地分支 ${info.local}`} onclick={() => void choose(localRecord)}>切到本地 {info.local}</button>
          {/if}
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => onCreateBranch(info.remote)}>自定义名称…</button>
        </div>
      </div>
    {/if}
    {#if stashSwitch}
      {@const flow = stashSwitch}
      {@const preview = flow.preview}
      {@const emptyPreview = Boolean(preview && !preview.canSave)}
      {@const trackedCount = preview?.trackedCount ?? 0}
      {@const untrackedCount = preview?.untrackedCount ?? 0}
      {@const previewPaths = preview
        ? (flow.includeUntracked ? [...preview.trackedPaths, ...preview.untrackedPaths] : preview.trackedPaths)
        : []}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="stash-switch-card"
        role="region"
        aria-label="临时保存改动并切换分支"
        data-stash-switch-card
        onmousedown={(event) => event.stopPropagation()}
      >
        {#if flow.conflictResult}
          {@const conflict = flow.conflictResult}
          <div class="stash-switch-head">
            <Icon name="alert" size={14} />
            <strong>已切换到 <code>{conflict.snapshot.branch.name ?? flow.displayTarget}</code>，带回改动出现冲突</strong>
          </div>
          <p class="stash-switch-desc">
            原临时保存记录 <code>{shortOid(conflict.stashOid)}</code> 已保留，不会丢弃你的改动。
          </p>
          {#if conflict.conflictPaths.length > 0}
            <ul class="stash-switch-paths" aria-label="带回冲突文件">
              {#each conflict.conflictPaths.slice(0, 6) as path (path)}
                <li class="truncate" title={path}>{path}</li>
              {/each}
              {#if conflict.conflictPaths.length > 6}
                <li class="more">还有 {conflict.conflictPaths.length - 6} 个冲突文件…</li>
              {/if}
            </ul>
          {/if}
          <div class="switcher-choice-actions">
            {#if onOpenMerge}
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-stash-switch-resolve
                onclick={() => {
                  stashSwitch = null;
                  onClose();
                  onOpenMerge?.();
                }}
              >
                <Icon name="merge" size={13} />打开冲突解决
              </button>
            {/if}
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => { stashSwitch = null; onClose(); }}>关闭</button>
          </div>
        {:else}
          <div class="stash-switch-head">
            <Icon name="archive" size={14} />
            <strong>临时保存改动并切换到 <code>{flow.displayTarget}</code></strong>
          </div>
          <p class="stash-switch-desc">{flow.reason}</p>
          {#if !canStashSwitch}
            <p class="stash-switch-warn" role="status" data-stash-switch-unsupported>
              <Icon name="alert" size={13} />
              <span>当前 SSH 远端组件版本过旧，不支持「临时保存并切换」，请先升级远端组件。</span>
            </p>
          {/if}
          {#if flow.loadingPreview}
            <p class="stash-switch-meta" role="status"><span class="spinner"></span>正在统计受影响改动…</p>
          {:else if preview}
            <p class="stash-switch-meta" data-stash-switch-counts>
              受影响改动：已跟踪 <strong>{trackedCount}</strong> 个{#if untrackedCount > 0}，未跟踪 <strong>{untrackedCount}</strong> 个{/if}
            </p>
            {#if previewPaths.length > 0}
              <ul class="stash-switch-paths" aria-label="受影响文件">
                {#each previewPaths.slice(0, 5) as path (path)}
                  <li class="truncate" title={path}>{path}</li>
                {/each}
                {#if previewPaths.length > 5}
                  <li class="more">还有 {previewPaths.length - 5} 个文件…</li>
                {/if}
              </ul>
            {/if}
          {/if}
          {#if flow.previewError}
            <p class="stash-switch-meta">预览提示：{flow.previewError}</p>
          {/if}
          {#if untrackedCount > 0 || flow.untrackedConflictHint}
            <label class="stash-switch-check">
              <input
                type="checkbox"
                class="checkbox"
                data-stash-switch-untracked
                checked={flow.includeUntracked}
                disabled={working !== null || !canStashSwitch}
                title={!canStashSwitch ? "请先升级 SSH 远端组件以启用临时保存并切换" : working ? `${working}…` : "是否将未跟踪文件一并临时保存"}
                onchange={(event) => toggleStashUntracked(event.currentTarget.checked)}
              />
              <span>
                包含未跟踪文件{#if untrackedCount > 0}（{untrackedCount} 个）{/if}
                {#if flow.untrackedConflictHint}<small>检测到未跟踪文件冲突，已默认勾选</small>{/if}
              </span>
            </label>
          {/if}
          <div class="stash-switch-modes" role="radiogroup" aria-label="临时保存并切换方式">
            <label class="stash-switch-mode" class:selected={flow.mode === "keep"}>
              <input
                type="radio"
                name="switcher-stash-mode"
                value="keep"
                data-stash-switch-mode="keep"
                checked={flow.mode === "keep"}
                disabled={working !== null || !canStashSwitch}
                title={!canStashSwitch ? "请先升级 SSH 远端组件以启用临时保存并切换" : working ? `${working}…` : "临时保存改动并切换，改动留在临时保存列表中"}
                onchange={() => { if (stashSwitch) stashSwitch = { ...stashSwitch, mode: "keep" }; }}
              />
              <span>
                <strong>临时保存并切换（改动留在列表中）</strong>
                <small>切换后工作区干净，可在临时保存中随时取回</small>
              </span>
            </label>
            <label class="stash-switch-mode" class:selected={flow.mode === "apply"}>
              <input
                type="radio"
                name="switcher-stash-mode"
                value="apply"
                data-stash-switch-mode="apply"
                checked={flow.mode === "apply"}
                disabled={working !== null || !canStashSwitch}
                title={!canStashSwitch ? "请先升级 SSH 远端组件以启用临时保存并切换" : working ? `${working}…` : "临时保存、切换并尝试将改动带回目标分支"}
                onchange={() => { if (stashSwitch) stashSwitch = { ...stashSwitch, mode: "apply" }; }}
              />
              <span>
                <strong>临时保存、切换并尝试带回改动</strong>
                <small>切完后自动恢复改动；若发生冲突将保留原临时保存记录并提示解决</small>
              </span>
            </label>
          </div>
          {#if flow.staleNotice}
            <p class="stash-switch-warn" role="alert" data-stash-switch-stale>
              <Icon name="alert" size={13} />
              <span>{flow.staleNotice}</span>
            </p>
          {/if}
          <div class="switcher-choice-actions">
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-stash-switch-confirm
              disabled={working !== null || blockedReason !== null || flow.loadingPreview || !canStashSwitch || emptyPreview}
              title={!canStashSwitch
                ? "请先升级 SSH 远端组件以启用临时保存并切换"
                : emptyPreview
                  ? (untrackedCount > 0 && !flow.includeUntracked
                    ? "当前仅有未跟踪改动，请勾选「包含未跟踪文件」后再临时保存并切换"
                    : "当前没有可临时保存的工作区改动")
                  : blockedReason ?? (flow.mode === "apply" ? "临时保存改动、切换分支并尝试带回改动" : "临时保存改动并切换分支")}
              onclick={() => void confirmStashSwitch()}
            >
              {#if working}<span class="spinner"></span>{:else}<Icon name="archive" size={13} />{/if}
              {flow.mode === "apply" ? "临时保存并带回改动" : "临时保存并切换"}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" data-stash-switch-cancel disabled={working !== null} title={working ? `${working}…` : "取消临时保存并切换"} onclick={cancelStashSwitch}>取消</button>
          </div>
        {/if}
      </div>
    {/if}
    {#if errorText}
      <p class="switcher-error" role="alert">
        <Icon name="alert-circle" size={14} />
        <span>{errorText}</span>
      </p>
    {/if}
  {/snippet}
  {#snippet list(listId)}
    {#if loading}
      <p class="branch-popover-empty"><span class="spinner"></span> 正在读取分支</p>
    {:else if filtered.length === 0}
      {@const candidate = query.trim()}
      <div class="branch-popover-empty">
        <p>没有匹配的分支</p>
        {#if candidate && !syncFilter}
          <button
            type="button"
            class="btn btn-secondary btn-sm branch-create-match"
            disabled={blockedReason !== null}
            title={blockedReason ?? `打开新建分支并带入名称「${candidate}」`}
            onmousedown={(event) => event.stopPropagation()}
            onclick={() => onCreateBranch(undefined, candidate)}
          >
            <Icon name="plus" size={13} />
            <span class="truncate">以「{candidate}」新建分支</span>
          </button>
          {#if onCreateWorktree}
            {@const createWorktree = onCreateWorktree}
            <button
              type="button"
              class="btn btn-ghost btn-sm branch-create-match"
              disabled={blockedReason !== null}
              title={blockedReason ?? `在新目录里检出新分支「${candidate}」（git worktree），当前工作区不动`}
              onmousedown={(event) => event.stopPropagation()}
              onclick={() => createWorktree(candidate)}
            >
              <Icon name="layers" size={13} />
              <span class="truncate">在新工作区新建</span>
            </button>
          {/if}
        {/if}
      </div>
    {/if}
    <div class="branch-picker-space" role="presentation" style={`height:${tops[view.rows.length]}px`} use:trackList oncontextmenu={quietMenu}>
    {#each shown as { row, at } (row.key)}
      {#if row.kind === "label"}
        <div class="branch-popover-group" style={`top:${tops[at]}px`}>{row.text}</div>
      {:else if row.kind === "group"}
        <button
          type="button"
          class="branch-group"
          style={`top:${tops[at]}px`}
          data-branch-group={row.prefix}
          aria-expanded={row.open}
          aria-label={`${row.open ? "收起" : "展开"}分组 ${row.prefix}`}
          tabindex="-1"
          onmousedown={(event) => event.stopPropagation()}
          onclick={() => toggleGroup(row.scope, row.prefix)}
          oncontextmenu={(event) => {
            event.preventDefault();
            openGroupMenu(row, { x: event.clientX, y: event.clientY });
          }}
        >
          <Icon name={row.open ? "chevron-down" : "chevron-right"} size={12} />
          <span>{row.prefix}</span>
          <span class="count">{row.count}</span>
          <!-- 收起的分组里也能看出有多少已合入主干、可以清理，不必逐个展开找小勾。 -->
          {#if row.merged > 0}<span class="branch-group-merged" data-group-merged={row.merged} title={`其中 ${row.merged} 个已合入主干，删除不会丢失提交`}><Icon name="check" size={10} />{row.merged}</span>{/if}
        </button>
      {:else}
        {@const branch = row.branch}
        {@const track = branch.remote ? undefined : tracks.get(branch.name)}
        <BranchOption
          id={`${listId}-${row.index}`}
          style={`top:${tops[at]}px`}
          index={row.index}
          setsize={matched.length}
          name={branch.name}
          query={query}
          remote={branch.remote}
          active={row.index === active}
          selected={isCurrent(branch)}
          current={isCurrent(branch)}
          isDefault={isDefaultBranch(branch, defaultBranch)}
          main={mainNames.has(branch.name)}
          merged={branch.merged === true}
          mergedTitle={`已合入主干：已完整包含在 ${branch.remote ? (mergeBases.find((base) => base.includes("/")) ?? [...mainNames].join(" 和 ")) : [...mainNames].join(" 和 ")} 中，删除不会丢失提交`}
          reason={reasonFor(branch)}
          note={branch.worktree && !isCurrent(branch) ? "其他工作区" : null}
          check={false}
          ahead={track?.ahead ?? 0}
          behind={track?.behind ?? 0}
          gone={track?.gone ?? false}
          onHover={() => (active = row.index)}
          onChoose={() => void choose(branch)}
          onContextMenu={(point) => openMenu(branch, point)}
        >
          {#snippet trailing()}
            {#if branch.worktree && !isCurrent(branch)}
              <button
                type="button"
                class="icon-btn sm branch-open-worktree"
                data-open-worktree={branch.worktree}
                aria-label="打开此工作区"
                disabled={blockedReason !== null || openingWorktree}
                title={blockedReason ?? `打开工作区 ${branch.worktree}`}
                onmousedown={(event) => event.stopPropagation()}
                onclick={(event) => {
                  event.stopPropagation();
                  void openWorktree(branch);
                }}
              ><Icon name="folder-open" size={13} /></button>
            {/if}
          {/snippet}
        </BranchOption>
      {/if}
    {/each}
    </div>
  {/snippet}
  {#snippet foot()}
    {#each ACTIONS as action (action.label)}
      <button type="button" class="menu-item" onclick={() => (action.create ? onCreateBranch() : onCommand(action.id))}>
        <Icon name={action.icon} size={14} />
        <span>{action.label}</span>
      </button>
    {/each}
    <!-- 当前分支的创建入口：只在设置开关开启、当前分支有名字（非游离 HEAD、非空仓库）时出现。
         关闭时不渲染，因此也不会调用任何平台命令或读取令牌。 -->
    {#if changeRequestsEnabled && onCreateChangeRequest && currentName}
      <button
        type="button"
        class="menu-item"
        data-create-change-request
        title={`为当前分支 ${currentName} 创建 MR/PR：先确认远程与目标分支，再显式提交`}
        onclick={() => onCreateChangeRequest?.()}
      >
        <Icon name="upload" size={14} />
        <span>为 {currentName} 创建 MR / PR…</span>
      </button>
    {/if}
  {/snippet}
</Popover>

{#if menu}
  <ContextMenu request={menu} onClose={() => (menu = null)} />
{/if}

<style>
  .stash-switch-card {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    margin: var(--space-6) var(--space-8);
    padding: var(--space-12);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    font-size: var(--text-xs);
    color: var(--fg);
  }
  .stash-switch-head {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    color: var(--fg);
    font-size: var(--text-sm);
  }
  .stash-switch-head code,
  .stash-switch-desc code {
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .stash-switch-desc,
  .stash-switch-meta {
    margin: 0;
    color: var(--fg-muted);
    line-height: var(--leading-normal);
  }
  .stash-switch-meta {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    flex-wrap: wrap;
  }
  .stash-switch-warn {
    display: flex;
    align-items: flex-start;
    gap: var(--space-6);
    margin: 0;
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--warning-soft);
    color: var(--warning-text);
    line-height: var(--leading-normal);
  }
  .stash-switch-paths {
    margin: 0;
    padding: var(--space-6) var(--space-8);
    list-style: none;
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--border);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    max-height: 110px;
    overflow: auto;
  }
  .stash-switch-paths .more {
    font-family: var(--font);
    color: var(--fg-subtle);
  }
  .stash-switch-check {
    display: flex;
    align-items: flex-start;
    gap: var(--space-6);
    cursor: pointer;
    color: var(--fg);
  }
  .stash-switch-check small {
    display: block;
    color: var(--warning-text);
    font-size: var(--text-xs);
  }
  .stash-switch-modes {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }
  .stash-switch-mode {
    display: flex;
    align-items: flex-start;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    border: 1px solid var(--control-border);
    background: var(--surface);
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .stash-switch-mode.selected {
    border-color: var(--accent);
    background: var(--accent-softer);
  }
  .stash-switch-mode strong {
    display: block;
    font-size: var(--text-xs);
    color: var(--fg);
  }
  .stash-switch-mode small {
    display: block;
    color: var(--fg-subtle);
    line-height: var(--leading-normal);
  }
</style>
