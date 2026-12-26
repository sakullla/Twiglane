<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { readStash, STASH_PREVIEW_STALE } from "../stash-reading";
  import * as apiModule from "../api";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "../diff-prefs.svelte";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid, stashPathBadge } from "../history";
  import {
    type DiffAlgorithm,
    type DiffResponse,
    type OpenedRepository,
    type StashApplyResult,
    type StashBranchResult,
    type StashDetail,
    type StashFileChange,
    type StashOptions,
    type StashRecord,
    type StashRestoreFilePreview,
    type StashState,
    type StatusSnapshot,
  } from "../types";
  import { BUSY_REASON, fileNavState, relativeTime, splitPath, statusMark, type FileNavState } from "../ui";
  import { copyPathEntries, externalToolMenuEntries, joinMenuGroups, openTargetsMenuEntries, repoAbsolutePath } from "../menu-helpers";
  import type { ExternalToolContext, ExternalToolRequest } from "../external-tools";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import DiffView from "./DiffView.svelte";
  import Icon from "./Icon.svelte";
  import LineCounts from "./LineCounts.svelte";
  import ConfirmDialog, { type ConfirmNote } from "./ConfirmDialog.svelte";
  import Modal from "./Modal.svelte";

  const { api } = apiModule;
  const REMOTE_UPGRADE_HINT = "远端组件版本过旧，请升级后使用";

  function hasRemoteCapability(path: string, capability: string): boolean {
    try {
      const check = (apiModule as { remoteHasCapability?: (key: string, cap: string) => boolean }).remoteHasCapability;
      return typeof check === "function" ? check(path, capability) : true;
    } catch {
      return true;
    }
  }

  function hasRemoteFeature(path: string, feature: string): boolean {
    try {
      const check = (apiModule as { remoteHasFeature?: (key: string, feat: string) => boolean }).remoteHasFeature;
      return typeof check === "function" ? check(path, feature) : true;
    } catch {
      return true;
    }
  }

  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onOpenChanges: (path: string) => void;
    /** 作为任务 modal 的内容时不再自带整页面板外框与滚动容器。 */
    embedded?: boolean;
    /** 保存范围里的文件右键（或菜单键 / Shift+F10）。 */
    onFileContextMenu?: (path: string, kind: "tracked" | "untracked" | "ignored", point: { x: number; y: number }) => void;
    /** R3 局部 Stash：传入时默认限定仅保存这些路径，不自动夹带未选中文件。 */
    initialPaths?: string[] | null;
    /** R6 历史储藏徽标定位：传入时在列表加载后自动展开并滚动定位到对应储藏记录预览。 */
    initialOid?: string | null;
    /**
     * R14 用外部对比工具查看临时保存里一个文件的两个版本（仅本地仓库）：
     * 已跟踪文件 oldRev=<oid>^1、newRev=<oid>；未跟踪文件 oldRev=null、newRev=<oid>^3。
     */
    onOpenExternalDiff?: (request: ExternalToolRequest) => void;
    externalTools?: ExternalToolContext | null;
    externalDiffDisabledReason?: string | null;
    /** R2：当前仓库/全局设置的 Diff 算法；缺省按 myers。 */
    diffAlgorithm?: DiffAlgorithm;
    /** R4：导出单条储藏记录为 .patch 补丁（交给外壳打开 PatchModal）。 */
    onExportStashPatch?: (record: StashRecord) => void;
    /** R4：保存 / 恢复并删除 / 删除储藏记录后通知外壳即时刷新储藏计数角标。 */
    onStashChanged?: () => void;
  }

  let {
    opened,
    disabled,
    nextId,
    onGeneration,
    onSnapshot,
    onFailure,
    onNotice,
    onOpenChanges,
    embedded = false,
    onFileContextMenu,
    initialPaths = null,
    initialOid = null,
    onOpenExternalDiff,
    externalTools = null,
    externalDiffDisabledReason = null,
    diffAlgorithm = "myers",
    onExportStashPatch,
    onStashChanged,
  }: Props = $props();

  async function copyFileText(text: string, what: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      onNotice(`已复制${what}`);
    } catch {
      onFailure({ code: "clipboard", message: `无法写入剪贴板，请手动复制${what}。` });
    }
  }

  /** 临时保存预览文件行的右键菜单：单文件恢复 + 外部对比（若已配置）+ 定位与路径复制。 */
  function openPreviewFileMenu(oid: string, file: StashFileChange, point: { x: number; y: number }, returnFocusEl: HTMLElement | null) {
    const remoteRepo = Boolean(opened.summary.host || opened.summary.remotePath);
    const rootPath = opened.summary.remotePath ?? opened.summary.path;
    const restoreGroup: ContextMenuEntry[] = [
      {
        id: "stash-restore-file",
        label: "恢复此文件到工作区…",
        icon: "rotate-ccw",
        disabledReason: restoreStashFileDisabledReason,
        run: () => void requestRestoreFile(oid, file),
      },
    ];
    const request: ExternalToolRequest = file.untracked
      ? { kind: "diffTool", relativePath: file.path, oldRev: null, newRev: `${oid}^3` }
      : { kind: "diffTool", relativePath: file.path, originalPath: file.originalPath ?? null, oldRev: `${oid}^1`, newRev: oid };
    const diffGroup: ContextMenuEntry[] = onOpenExternalDiff
      ? externalToolMenuEntries(externalTools, {
          kind: "diffTool",
          id: "stash-external-diff",
          fallbackLabel: "用外部对比工具查看",
          disabledReason: externalDiffDisabledReason,
          run: (toolId) => onOpenExternalDiff?.({ ...request, toolId }),
        })
      : [];
    const openAndCopyGroup: ContextMenuEntry[] = [
      ...openTargetsMenuEntries({
        context: externalTools,
        target: "file",
        remote: remoteRepo,
        onReveal: !remoteRepo && typeof api.revealPath === "function"
          ? () => void api.revealPath(opened.summary.path, file.path).catch((error) => onFailure(normalizeError(error)))
          : null,
      }),
      ...copyPathEntries({
        onCopyRelative: () => void copyFileText(file.path, "相对路径"),
        onCopyAbsolute: () => void copyFileText(repoAbsolutePath(rootPath, file.path), "完整路径"),
        onCopyName: () => void copyFileText(splitPath(file.path).name, "文件名"),
      }),
    ];
    const entries = joinMenuGroups(restoreGroup, diffGroup, openAndCopyGroup);
    if (entries.length === 0) return;
    recordMenuReturnFocus = returnFocusEl;
    recordMenu = {
      x: point.x,
      y: point.y,
      entries,
      label: `${splitPath(file.path).name} 的操作`,
    };
  }

  let includeUntracked = $state(false);
  let stagedOnly = $state(false);
  let keepIndex = $state(false);
  let selectedPaths = $state<string[]>(untrack(() => (initialPaths && initialPaths.length > 0 ? [...initialPaths] : [])));
  let message = $state("");
  let stash = $state<StashState | null>(null);
  let applied = $state<StashApplyResult | null>(null);
  let branched = $state<StashBranchResult | null>(null);
  let errorText = $state<string | null>(null);
  let busy = $state(false);
  let branchPrompt = $state<{ record: StashRecord; name: string; error: string | null } | null>(null);
  let branchInput = $state<HTMLInputElement | null>(null);
  /**
   * 读取状态与「读到为空」必须分开：读取失败时预览与记录都不可信，
   * 不能让摘要行停在「正在确认」、也不能把保存按钮说成「没有可保存的改动」。
   */
  let reading = $state(true);
  let readFailed = $state(false);
  /** 手动重新读取：让下面的读取 effect 重跑同一条路径（generation 由它自己带）。 */
  let reloadToken = $state(0);
  let confirmRecord = $state<StashRecord | null>(null);
  let recordQuery = $state("");
  let recordMenu = $state<ContextMenuRequest | null>(null);
  let recordMenuReturnFocus = $state<HTMLElement | null>(null);

  /* 展开预览单个临时保存记录的文件清单与只读差异。 */
  let expandedOid = $state<string | null>(null);
  let detail = $state<StashDetail | null>(null);
  let detailLoading = $state(false);
  let detailError = $state<string | null>(null);
  let previewFileQuery = $state("");
  let selectedFile = $state<StashFileChange | null>(null);
  let fileDiff = $state<DiffResponse | null>(null);
  let fileDiffLoading = $state(false);
  let fileDiffError = $state<string | null>(null);
  let detailToken = 0;
  let fileDiffToken = 0;
  let panelEl = $state<HTMLElement | null>(null);
  let locatedInitialOid: string | null = null;

  let filteredPreviewFiles = $derived.by(() => {
    const files = detail?.files ?? [];
    const needle = previewFileQuery.trim().toLowerCase();
    if (!needle) return files;
    return files.filter(
      (file) =>
        file.path.toLowerCase().includes(needle) ||
        (file.originalPath?.toLowerCase().includes(needle) ?? false),
    );
  });

  let previewTotals = $derived.by(() => {
    const files = detail?.files ?? [];
    let additions = 0;
    let deletions = 0;
    let hasStats = false;
    for (const file of files) {
      if (typeof file.additions === "number") {
        additions += file.additions;
        hasStats = true;
      }
      if (typeof file.deletions === "number") {
        deletions += file.deletions;
        hasStats = true;
      }
    }
    return { count: files.length, additions, deletions, hasStats };
  });

  let previewFileNav = $derived.by<FileNavState | null>(() => {
    if (filteredPreviewFiles.length <= 1) return null;
    const index = selectedFile
      ? filteredPreviewFiles.findIndex(
          (file) => file.path === selectedFile!.path && file.untracked === selectedFile!.untracked,
        )
      : -1;
    return fileNavState(filteredPreviewFiles, index, (file) => selectPreviewFile(file));
  });

  /* R4 / R2 / R7：单文件恢复确认、储藏导出补丁与 Diff 选项能力门禁。 */
  interface RestoreFilePrompt {
    oid: string;
    file: StashFileChange;
    preview: (StashRestoreFilePreview & { willOverwrite?: boolean; blockedReason?: string | null }) | null;
    blockedReason: string | null;
    error: string | null;
  }
  let restorePrompt = $state<RestoreFilePrompt | null>(null);
  let restoreLoading = $state(false);
  let restoreRequestToken = 0;

  let supportsDiffOptions = $derived(hasRemoteFeature(opened.summary.path, "diff_options"));
  let requestedContext = $derived(diffPrefs.contextLines);
  let requestedAlgorithm = $derived<DiffAlgorithm>(diffAlgorithm ?? "myers");
  let wantsCustomDiffOptions = $derived(
    requestedContext !== DEFAULT_CONTEXT_LINES || requestedAlgorithm !== "myers",
  );
  let diffOptionsDegraded = $derived(wantsCustomDiffOptions && !supportsDiffOptions);

  let canRestoreStashFile = $derived(
    hasRemoteCapability(opened.summary.path, "stashRestoreFilePreview") &&
      hasRemoteCapability(opened.summary.path, "stashRestoreFile"),
  );
  let restoreStashFileDisabledReason = $derived(
    !canRestoreStashFile
      ? REMOTE_UPGRADE_HINT
      : disabled || busy
        ? BUSY_REASON
        : undefined,
  );
  let canExportStashPatch = $derived(hasRemoteFeature(opened.summary.path, "stash_export_patch"));
  let exportStashPatchDisabledReason = $derived(
    !canExportStashPatch
      ? REMOTE_UPGRADE_HINT
      : disabled || busy
        ? BUSY_REASON
        : undefined,
  );

  let preview = $derived(stash?.preview ?? null);
  let filteredRecords = $derived.by(() => {
    const records = stash?.records ?? [];
    const needle = recordQuery.trim().toLowerCase();
    if (!needle) return records;
    return records.filter(
      (record) =>
        record.message.toLowerCase().includes(needle) ||
        record.oid.toLowerCase().includes(needle) ||
        shortOid(record.oid).toLowerCase().includes(needle),
    );
  });

  function clearPreview() {
    detailToken += 1;
    fileDiffToken += 1;
    expandedOid = null;
    detail = null;
    detailLoading = false;
    detailError = null;
    previewFileQuery = "";
    selectedFile = null;
    fileDiff = null;
    fileDiffLoading = false;
    fileDiffError = null;
  }

  let seenRepo = "";
  $effect(() => {
    const repo = opened.summary.path;
    if (repo === seenRepo) return;
    seenRepo = repo;
    stash = null;
    verifiedInputs = null;
    recordQuery = "";
    recordMenu = null;
    recordMenuReturnFocus = null;
    branchPrompt = null;
    branched = null;
    locatedInitialOid = null;
    restoreRequestToken += 1;
    restoreLoading = false;
    restorePrompt = null;
    clearPreview();
  });

  let lastDiffOptionKey = untrack(() => `${diffPrefs.contextLines}:${diffAlgorithm ?? "myers"}`);
  $effect(() => {
    const nextKey = `${requestedContext}:${requestedAlgorithm}`;
    if (nextKey === lastDiffOptionKey) return;
    lastDiffOptionKey = nextKey;
    untrack(() => {
      if (expandedOid && selectedFile && supportsDiffOptions) {
        void loadFileDiff(expandedOid, selectedFile, detail?.generation ?? opened.generation, 0);
      }
    });
  });

  $effect(() => {
    const targetOid = initialOid;
    const records = stash?.records;
    if (!targetOid) {
      locatedInitialOid = null;
      return;
    }
    if (!records || records.length === 0 || locatedInitialOid === targetOid) return;
    const match = records.find((record) => record.oid === targetOid);
    if (!match) return;
    locatedInitialOid = targetOid;
    untrack(() => {
      if (recordQuery.trim()) recordQuery = "";
      void (async () => {
        const detailPromise = loadDetail(match);
        await tick();
        const row = panelEl?.querySelector<HTMLElement>(`[data-stash-record="${match.oid}"]`);
        row?.scrollIntoView?.({ block: "nearest" });
        await detailPromise;
      })();
    });
  });

  let seenInitialPathsKey = untrack(() => (initialPaths && initialPaths.length > 0 ? initialPaths.join("\0") : ""));
  $effect(() => {
    const nextKey = initialPaths && initialPaths.length > 0 ? initialPaths.join("\0") : "";
    if (nextKey === seenInitialPathsKey) return;
    seenInitialPathsKey = nextKey;
    selectedPaths = initialPaths && initialPaths.length > 0 ? [...initialPaths] : [];
  });

  function currentStashOptions(): Pick<StashOptions, "stagedOnly" | "keepIndex" | "paths"> | undefined {
    if (!stagedOnly && !keepIndex && selectedPaths.length === 0) return undefined;
    return {
      ...(stagedOnly ? { stagedOnly: true } : {}),
      ...(keepIndex ? { keepIndex: true } : {}),
      ...(selectedPaths.length > 0 ? { paths: selectedPaths } : {}),
    };
  }

  function setStagedOnly(checked: boolean) {
    stagedOnly = checked;
    if (checked) {
      includeUntracked = false;
      keepIndex = false;
    }
  }

  function setKeepIndex(checked: boolean) {
    keepIndex = checked;
    if (checked) stagedOnly = false;
  }

  function setIncludeUntracked(checked: boolean) {
    includeUntracked = checked;
    if (checked) stagedOnly = false;
  }

  type ScopeKind = "tracked" | "untracked" | "ignored";
  /**
   * 保存范围按三类分开列：已跟踪（一定保存）、未跟踪（看开关）、忽略（从不保存）。
   * 几千个文件时不能把路径全铺成标签：默认只给数量，文件清单收起，展开后按类切换、可筛选，
   * 列表在固定高度里滚动。后端每类最多给 200 个路径，超出时就地说明列出了多少。
   */
  let scopes = $derived.by(() => {
    if (!preview) return [];
    const trackedScope = stagedOnly
      ? {
          id: "tracked" as const,
          label: "已暂存改动（将保存）",
          tone: "save",
          count: preview.stagedCount ?? preview.willSaveCount ?? 0,
          paths: preview.stagedPaths ?? preview.willSavePaths ?? [],
        }
      : {
          id: "tracked" as const,
          label: "已跟踪改动",
          tone: "save",
          count: preview.trackedCount,
          paths: preview.trackedPaths,
        };
    const list: { id: ScopeKind; label: string; tone: string; count: number; paths: string[] }[] = [
      trackedScope,
      {
        id: "untracked",
        label: includeUntracked ? "未跟踪文件" : "未跟踪文件（不保存）",
        tone: includeUntracked ? "save" : "skip",
        count: preview.untrackedCount,
        paths: preview.untrackedPaths,
      },
      { id: "ignored", label: "忽略文件（不保存）", tone: "ignore", count: preview.ignoredCount, paths: preview.ignoredPaths },
    ];
    return list.filter((scope) => scope.count > 0);
  });
  let totalPaths = $derived(scopes.reduce((sum, scope) => sum + scope.count, 0));
  /** 文件清单展开状态：没手动切换时，文件少（不超过 8 个）才默认展开。 */
  let filesOpenChoice = $state<boolean | null>(null);
  let filesOpen = $derived(filesOpenChoice ?? totalPaths <= 8);
  let scopeChoice = $state<ScopeKind>("tracked");
  let activeScope = $derived(scopes.find((scope) => scope.id === scopeChoice) ?? scopes[0] ?? null);
  let fileQuery = $state("");
  /** 主按钮写明这次会收起多少个文件：几千个时一眼就知道不是只保存了列出来的那些。 */
  let willSaveCount = $derived(
    preview
      ? (preview.willSaveCount ?? (stagedOnly ? (preview.stagedCount ?? 0) : preview.trackedCount + (includeUntracked ? preview.untrackedCount : 0)))
      : 0,
  );
  let stagedEmptyBlocker = $derived(Boolean(stagedOnly && preview && (preview.stagedCount ?? preview.willSaveCount ?? 0) === 0));
  // 预览只授权同一仓库、代次、路径范围与选项。重读期间可继续阅读旧清单。
  const previewInputs = $derived(JSON.stringify([opened.summary.path, includeUntracked, currentStashOptions()]));
  let verifiedInputs = $state<string | null>(null);
  const previewMatches = $derived(verifiedInputs === previewInputs && stash?.generation === opened.generation);
  const canSaveNow = $derived(Boolean(!reading && !readFailed && previewMatches && preview?.canSave && !stagedEmptyBlocker));
  let saveLabel = $derived(
    canSaveNow ? `临时保存 ${willSaveCount} 个文件` : "临时保存",
  );
  /** 摘要行按「读取中 / 读取失败 / 读到结果」三种状态说话，失败不冒充「正在确认」。 */
  let summaryText = $derived(
    reading && stash
      ? "正在核对最新的保存范围…"
      : readFailed
      ? stash
        ? "重新读取失败：下面仍是上次读到的范围，可能已经过期。"
        : "没有读到可保存的范围：读取失败，重新读取后才会给出结论。"
      : stagedEmptyBlocker
        ? "暂存区为空，无法使用「仅保存已暂存改动」。请先暂存文件或关闭该选项。"
        : (preview?.summary ?? "正在确认将保存的范围。"),
  );
  /** 保存按钮为什么不可用：读取失败与「没有可保存的改动」是两回事，标题要说清是哪一种。 */
  let saveBlockedReason = $derived.by(() => {
    if (disabled || busy) return BUSY_REASON;
    if (reading) return "正在核对最新的保存范围";
    if (readFailed && !stash) return "还没读到可保存的范围，先重新读取";
    if (readFailed || !previewMatches) return "保存范围已过期，请重新读取";
    if (stagedEmptyBlocker) return "暂存区为空，无法仅保存已暂存改动";
    if (!preview?.canSave) return "没有可保存的改动";
    return undefined;
  });
  /** 键盘游标：清单是一个可聚焦的列表，↑/↓ 移动，菜单键或 Shift+F10 打开这一行的操作。 */
  let activeFile = $state(0);
  let fileListEl = $state<HTMLUListElement | null>(null);

  function fileMenu(path: string, point: { x: number; y: number }) {
    if (!activeScope || !onFileContextMenu) return;
    onFileContextMenu(path, activeScope.id, point);
  }

  function onFileKey(event: KeyboardEvent) {
    if (shownPaths.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      activeFile = Math.min(shownPaths.length - 1, Math.max(0, activeFile + step));
      fileListEl?.querySelector<HTMLElement>(`[data-index="${activeFile}"]`)?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (isContextKey(event)) {
      event.preventDefault();
      const row = fileListEl?.querySelector<HTMLElement>(`[data-index="${activeFile}"]`);
      const rect = row?.getBoundingClientRect();
      fileMenu(shownPaths[activeFile], rect ? { x: rect.left + 24, y: rect.bottom - 4 } : { x: 160, y: 160 });
    }
  }

  let shownPaths = $derived.by(() => {
    if (!activeScope) return [];
    const needle = fileQuery.trim().toLowerCase();
    return needle ? activeScope.paths.filter((path) => path.toLowerCase().includes(needle)) : activeScope.paths;
  });

  $effect(() => {
    const repo = opened.summary.path;
    const generation = opened.generation;
    const include = includeUntracked;
    const inputs = previewInputs;
    const options = currentStashOptions();
    // 手动「重新读取」也走这条路径：不另起一条绕过代次校验的读取。
    reloadToken;
    let cancelled = false;
    reading = true;
    // 新一轮读取开始：上一轮的失败结论不再有效（错误提示本身留到成功才清，避免闪动）。
    readFailed = false;
    void (async () => {
      try {
        const result = options
          ? await api.stashState(repo, include, generation, nextId(), options)
          : await api.stashState(repo, include, generation, nextId());
        if (cancelled || opened.summary.path !== repo || inputs !== previewInputs) return;
        if (result.generation < opened.generation) throw new Error("保存范围已过期，请重新读取。");
        verifiedInputs = inputs;
        stash = result;
        errorText = null;
        readFailed = false;
        if (result.generation !== generation) onGeneration(result.generation);
      } catch (error) {
        if (cancelled || opened.summary.path !== repo) return;
        const failure = normalizeError(error);
        if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== generation) {
          onGeneration(failure.generation);
          return;
        }
        errorText = failure.message;
        readFailed = true;
        onFailure(failure);
      } finally {
        if (!cancelled) reading = false;
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  /** 重新读取当前仓库的临时保存状态；失败提示不因此被清掉，成功才清。 */
  function reload() {
    reloadToken += 1;
  }

  let alive = true;
  onDestroy(() => { alive = false; });

  /** 只接受同一仓库且代次不倒退的储藏快照，防止慢到的回读覆盖新状态。 */
  function adoptStash(repo: string, next: StashState) {
    if (opened.summary.path !== repo) return;
    if (stash && next.generation < stash.generation) return;
    stash = next;
  }

  /** 写操作完成后刷新储藏列表：跟随读取遇到 stale 自动按新代次重试一次，绝不把已成功的写入误报成失败。 */
  async function refreshStashAfterWrite(repo: string, generation: number) {
    const options = currentStashOptions();
    const initial = Math.max(generation, opened.generation);
    try {
      const fresh = options
        ? await api.stashState(repo, includeUntracked, initial, nextId(), options)
        : await api.stashState(repo, includeUntracked, initial, nextId());
      adoptStash(repo, fresh);
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== initial && opened.summary.path === repo) {
        try {
          const fresh = options
            ? await api.stashState(repo, includeUntracked, failure.generation, nextId(), options)
            : await api.stashState(repo, includeUntracked, failure.generation, nextId());
          adoptStash(repo, fresh);
        } catch {
          // 写入已成功并通知宿主更新快照，跟随读取失败时交给后续刷新接管，不覆盖成功状态。
        }
      }
    }
  }

  /** 写操作失败后按最新状态重读列表：失败提示之外，界面要反映仓库里真实存在的记录。 */
  async function reloadAfterFailure(repo: string) {
    await refreshStashAfterWrite(repo, opened.generation);
  }

  async function withBusy(action: () => Promise<void>) {
    if (busy || disabled) return;
    busy = true;
    try {
      await action();
    } finally {
      busy = false;
    }
  }

  function save() {
    const current = stash;
    if (!current || !canSaveNow) return;
    const repo = opened.summary.path;
    const generation = current.generation;
    const include = includeUntracked;
    const note = message;
    const options = currentStashOptions();
    void withBusy(async () => {
      try {
        const result = options
          ? await api.saveStash(repo, include, note, generation, nextId(), options)
          : await api.saveStash(repo, include, note, generation, nextId());
        if (opened.summary.path !== repo) return;
        adoptStash(repo, result.state);
        applied = null;
        branched = null;
        errorText = null;
        onSnapshot(result.state.snapshot);
        onNotice(result.note);
        onStashChanged?.();
      } catch (error) {
        const failure = normalizeError(error);
        errorText = failure.message;
        onFailure(failure);
        await reloadAfterFailure(repo);
      }
    });
  }

  async function openBranchPrompt(record: StashRecord) {
    branchPrompt = { record, name: "", error: null };
    await tick();
    branchInput?.focus();
  }

  function submitStashBranch() {
    const prompt = branchPrompt;
    if (!prompt || busy || disabled) return;
    const name = prompt.name.trim();
    if (!name) {
      branchPrompt = { ...prompt, error: "请先填写合法的分支名称。" };
      return;
    }
    const repo = opened.summary.path;
    const generation = opened.generation;
    void withBusy(async () => {
      try {
        const result = await api.stashBranch(repo, prompt.record.oid, name, generation, nextId());
        if (opened.summary.path !== repo) return;
        branchPrompt = null;
        applied = null;
        branched = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
        onStashChanged?.();
        if (!result.kept && expandedOid === prompt.record.oid) clearPreview();
        const options = currentStashOptions();
        const nextGen = Math.max(result.generation, opened.generation);
        try {
          const fresh = options
            ? await api.stashState(repo, includeUntracked, nextGen, nextId(), options)
            : await api.stashState(repo, includeUntracked, nextGen, nextId());
          adoptStash(repo, fresh);
        } catch (refreshError) {
          const refreshFailure = normalizeError(refreshError);
          if (refreshFailure.code === "stale" && refreshFailure.generation !== undefined && refreshFailure.generation !== nextGen) {
            void refreshStashAfterWrite(repo, refreshFailure.generation);
          }
        }
      } catch (error) {
        const failure = normalizeError(error);
        if (branchPrompt && branchPrompt.record.oid === prompt.record.oid) {
          branchPrompt = { ...branchPrompt, error: failure.message };
        } else {
          errorText = failure.message;
        }
        onFailure(failure);
        await reloadAfterFailure(repo);
      }
    });
  }

  function restore(oid: string) {
    const repo = opened.summary.path;
    const generation = opened.generation;
    void withBusy(async () => {
      try {
        const result = await api.applyStash(repo, oid, generation, nextId());
        if (opened.summary.path !== repo) return;
        applied = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
        const options = currentStashOptions();
        const nextGen = Math.max(result.generation, opened.generation);
        try {
          const fresh = options
            ? await api.stashState(repo, includeUntracked, nextGen, nextId(), options)
            : await api.stashState(repo, includeUntracked, nextGen, nextId());
          adoptStash(repo, fresh);
        } catch (refreshError) {
          const refreshFailure = normalizeError(refreshError);
          if (refreshFailure.code === "stale" && refreshFailure.generation !== undefined && refreshFailure.generation !== nextGen) {
            void refreshStashAfterWrite(repo, refreshFailure.generation);
          }
        }
      } catch (error) {
        const failure = normalizeError(error);
        errorText = failure.message;
        onFailure(failure);
        await reloadAfterFailure(repo);
      }
    });
  }

  function pop(oid: string) {
    const repo = opened.summary.path;
    const generation = opened.generation;
    void withBusy(async () => {
      try {
        const result = await api.popStash(repo, oid, generation, nextId());
        if (opened.summary.path !== repo) return;
        applied = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
        onStashChanged?.();
        if (!result.kept && expandedOid === oid) clearPreview();
        const options = currentStashOptions();
        const nextGen = Math.max(result.generation, opened.generation);
        try {
          const fresh = options
            ? await api.stashState(repo, includeUntracked, nextGen, nextId(), options)
            : await api.stashState(repo, includeUntracked, nextGen, nextId());
          adoptStash(repo, fresh);
        } catch (refreshError) {
          const refreshFailure = normalizeError(refreshError);
          if (refreshFailure.code === "stale" && refreshFailure.generation !== undefined && refreshFailure.generation !== nextGen) {
            void refreshStashAfterWrite(repo, refreshFailure.generation);
          }
        }
      } catch (error) {
        const failure = normalizeError(error);
        errorText = failure.message;
        onFailure(failure);
        await reloadAfterFailure(repo);
      }
    });
  }

  function stashStatusMark(file: StashFileChange): { letter: string; tone: string; label: string } {
    const label = file.untracked
      ? "未跟踪"
      : file.status === "added"
        ? "新增"
        : file.status === "deleted"
          ? "删除"
          : file.status === "renamed"
            ? "重命名"
            : file.status === "copied"
              ? "复制"
              : "修改";
    return { ...statusMark(label), label };
  }

  async function loadFileDiff(oid: string, file: StashFileChange, generation: number, offset = 0) {
    const repo = opened.summary.path;
    const token = ++fileDiffToken;
    const useCustomOptions = wantsCustomDiffOptions && supportsDiffOptions;
    const contextArg = requestedContext;
    const algorithmArg = requestedAlgorithm;
    fileDiffLoading = true;
    fileDiffError = null;
    if (offset === 0) fileDiff = null;
    try {
      const result = await readStash(
        (gen) =>
          useCustomOptions
            ? api.stashFileDiff(
                repo,
                oid,
                file.path,
                file.untracked,
                gen,
                nextId(),
                file.originalPath,
                offset,
                0,
                contextArg,
                undefined,
                algorithmArg,
              )
            : api.stashFileDiff(repo, oid, file.path, file.untracked, gen, nextId(), file.originalPath, offset, 0),
        generation,
        () => alive && token === fileDiffToken && opened.summary.path === repo && expandedOid === oid,
      );
      if (!alive || token !== fileDiffToken || opened.summary.path !== repo || expandedOid !== oid) return;
      if (offset > 0 && fileDiff && fileDiff.path === result.path) {
        fileDiff = {
          ...result,
          offset: fileDiff.offset,
          lines: [...fileDiff.lines, ...result.lines],
        };
      } else {
        fileDiff = result;
      }
    } catch (error) {
      if (!alive || token !== fileDiffToken || opened.summary.path !== repo || expandedOid !== oid) return;
      fileDiffError = normalizeError(error).message;
    } finally {
      if (token === fileDiffToken) fileDiffLoading = false;
    }
  }

  /** R4：预览单文件恢复影响并打开确认弹窗；存在进行中操作或冲突时阻止确认。 */
  async function requestRestoreFile(oid: string, file: StashFileChange) {
    if (restoreStashFileDisabledReason || restoreLoading) return;
    const repo = opened.summary.path;
    const token = ++restoreRequestToken;
    restoreLoading = true;
    try {
      const result = await readStash(
        (gen) => api.stashRestoreFilePreview(repo, oid, file.path, file.untracked, gen, nextId()),
        detail?.generation ?? opened.generation,
        () => alive && token === restoreRequestToken && opened.summary.path === repo && expandedOid === oid,
      );
      if (!alive || token !== restoreRequestToken || opened.summary.path !== repo) return;
      if (result.generation > opened.generation) onGeneration(result.generation);
      const extended = result as StashRestoreFilePreview & { willOverwrite?: boolean; blockedReason?: string | null };
      restorePrompt = {
        oid,
        file,
        preview: extended,
        blockedReason: extended.blockedReason ?? null,
        error: null,
      };
    } catch (error) {
      if (!alive || token !== restoreRequestToken || opened.summary.path !== repo) return;
      const failure = normalizeError(error);
      if (
        failure.code === "git_operation_active" ||
        failure.code === "restore_conflicted" ||
        failure.code === "unmerged" ||
        failure.code === "restore_unsupported_entry"
      ) {
        restorePrompt = {
          oid,
          file,
          preview: null,
          blockedReason: failure.message,
          error: null,
        };
      } else {
        errorText = failure.message;
        onFailure(failure);
      }
    } finally {
      if (token === restoreRequestToken) restoreLoading = false;
    }
  }

  function cancelRestoreFile() {
    if (busy) return;
    restorePrompt = null;
  }

  function confirmRestoreFile() {
    const prompt = restorePrompt;
    if (!prompt || prompt.blockedReason || !prompt.preview || busy || disabled) return;
    const repo = opened.summary.path;
    const startGen = prompt.preview.generation;
    if (opened.generation > startGen) {
      restorePrompt = { ...prompt, blockedReason: STASH_PREVIEW_STALE };
      return;
    }
    void withBusy(async () => {
      try {
        const result = await api.stashRestoreFile(repo, prompt.oid, prompt.file.path, prompt.file.untracked, startGen, nextId());
        if (opened.summary.path !== repo) return;
        restorePrompt = null;
        errorText = null;
        if (result.generation > opened.generation) onGeneration(result.generation);
        onSnapshot(result.snapshot);
        onNotice(
          result.note ||
            `已从临时保存 ${shortOid(prompt.oid)} 恢复 ${prompt.file.path} 到工作区（原临时保存记录已保留）。`,
        );
      } catch (error) {
        const failure = normalizeError(error);
        if (restorePrompt && restorePrompt.oid === prompt.oid && restorePrompt.file.path === prompt.file.path) {
          restorePrompt = failure.code === "stale" || failure.code === "stale_patch"
            ? { ...restorePrompt, blockedReason: STASH_PREVIEW_STALE, error: null }
            : { ...restorePrompt, error: failure.message };
        } else {
          errorText = failure.message;
        }
        onFailure(failure);
      }
    });
  }

  function selectPreviewFile(file: StashFileChange) {
    if (!expandedOid) return;
    selectedFile = file;
    void loadFileDiff(expandedOid, file, detail?.generation ?? opened.generation, 0);
  }

  function stepPreviewFile(event: KeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const list = filteredPreviewFiles;
    if (list.length === 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowDown") nextIndex = Math.min(list.length - 1, index + 1);
    else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = list.length - 1;
    if (nextIndex < 0 || nextIndex === index) return;
    event.preventDefault();
    const target = list[nextIndex];
    if (!target) return;
    selectPreviewFile(target);
    const listEl = (event.currentTarget as HTMLElement | null)?.closest(".stash-preview-files");
    listEl?.querySelectorAll<HTMLButtonElement>(".stash-preview-file")[nextIndex]?.focus();
  }

  function loadMoreFileDiff() {
    if (!expandedOid || !selectedFile || !fileDiff || fileDiffLoading) return;
    const nextOffset = fileDiff.offset + fileDiff.lines.length;
    if (nextOffset >= fileDiff.totalLines) return;
    void loadFileDiff(expandedOid, selectedFile, fileDiff.generation, nextOffset);
  }

  function retryFileDiff() {
    if (!expandedOid || !selectedFile) return;
    void loadFileDiff(expandedOid, selectedFile, detail?.generation ?? opened.generation, 0);
  }

  async function togglePreview(record: StashRecord) {
    if (expandedOid === record.oid) {
      clearPreview();
      return;
    }
    await loadDetail(record);
  }

  /** 展开或重读同一条记录的预览：详情失败后的「重新读取」与首次展开走同一条路径。 */
  async function loadDetail(record: StashRecord) {
    const repo = opened.summary.path;
    const token = ++detailToken;
    fileDiffToken += 1;
    expandedOid = record.oid;
    detail = null;
    detailError = null;
    previewFileQuery = "";
    selectedFile = null;
    fileDiff = null;
    fileDiffError = null;
    fileDiffLoading = false;
    detailLoading = true;
    try {
      const result = await readStash(
        (gen) => api.stashDetail(repo, record.oid, gen, nextId()),
        opened.generation,
        () => alive && token === detailToken && opened.summary.path === repo && expandedOid === record.oid,
      );
      if (token !== detailToken || opened.summary.path !== repo || expandedOid !== record.oid) return;
      detail = result;
      detailError = null;
      if (result.files.length > 0) {
        selectedFile = result.files[0];
        void loadFileDiff(record.oid, result.files[0], result.generation, 0);
      }
    } catch (error) {
      if (token !== detailToken || opened.summary.path !== repo || expandedOid !== record.oid) return;
      detailError = normalizeError(error).message;
    } finally {
      if (token === detailToken) detailLoading = false;
    }
  }

  async function copyText(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      onNotice(`已复制${what}。`);
    } catch {
      onFailure({ code: "clipboard", message: `无法写入剪贴板，请手动复制${what}。` });
    }
  }

  function askDelete(record: StashRecord) {
    confirmRecord = record;
  }

  /** 临时保存记录行菜单：整行右键、菜单键或行尾「⋯」共用这一份。 */
  function openRecordMenu(
    record: StashRecord,
    point: { x: number; y: number },
    returnFocusEl: HTMLElement | null = null,
  ) {
    const busyReason = disabled || busy ? BUSY_REASON : undefined;
    const isExpanded = expandedOid === record.oid;
    const entries = joinMenuGroups(
      [
        {
          id: "pop",
          label: "恢复并删除",
          icon: "undo",
          disabledReason: busyReason,
          run: () => pop(record.oid),
        },
        {
          id: "apply",
          label: "恢复并保留记录",
          icon: "download",
          disabledReason: busyReason,
          run: () => restore(record.oid),
        },
        {
          id: "branch",
          label: "从此记录新建分支…",
          icon: "branch",
          disabledReason: busyReason,
          run: () => void openBranchPrompt(record),
        },
        ...(onExportStashPatch
          ? [
              {
                id: "export-patch",
                label: "导出为 .patch 补丁…",
                icon: "file-diff" as const,
                disabledReason: exportStashPatchDisabledReason,
                run: () => onExportStashPatch?.(record),
              },
            ]
          : []),
      ],
      [
        {
          id: "preview",
          label: isExpanded ? "收起内容预览" : "展开内容预览",
          icon: "eye",
          run: () => void togglePreview(record),
        },
        {
          id: "copy-oid",
          label: "复制记录哈希",
          icon: "copy",
          run: () => void copyText(record.oid, "临时保存哈希"),
        },
      ],
      [
        {
          id: "delete",
          label: "删除记录…",
          icon: "trash",
          danger: true,
          disabledReason: busyReason,
          run: () => askDelete(record),
        },
      ],
    );
    recordMenuReturnFocus = returnFocusEl;
    recordMenu = { x: point.x, y: point.y, entries, label: `临时保存 ${shortOid(record.oid)} 的操作` };
  }

  function cancelDelete() {
    confirmRecord = null;
  }

  function confirmDelete() {
    const record = confirmRecord;
    if (!record) return;
    confirmRecord = null;
    const repo = opened.summary.path;
    const generation = opened.generation;
    void withBusy(async () => {
      try {
        const result = await api.deleteStash(repo, record.oid, true, generation, nextId());
        if (opened.summary.path !== repo) return;
        stash = result;
        if (expandedOid === record.oid) clearPreview();
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(`已删除临时保存 ${shortOid(record.oid)}。`);
        onStashChanged?.();
      } catch (error) {
        const failure = normalizeError(error);
        errorText = failure.message;
        onFailure(failure);
        await reloadAfterFailure(repo);
      }
    });
  }
</script>

<section class={embedded ? "" : "span-main"} aria-label="临时保存" data-panel="stash" bind:this={panelEl}>
  <div class="panel-scroll stash-body">
    <div class="panel-inner stash-inner">
      <section class="stash-section" aria-labelledby="stash-new-title">
        <div class="stash-section-head">
          <h2 id="stash-new-title">保存当前改动</h2>
          <span class="spacer"></span>
          <label class="switch" title={stagedOnly ? "与「仅保存已暂存改动」互斥" : undefined}>
            <input
              type="checkbox"
              checked={includeUntracked}
              title={busy || disabled ? BUSY_REASON : stagedOnly ? "与「仅保存已暂存改动」互斥" : undefined}
              disabled={busy || disabled || stagedOnly}
              onchange={(event) => setIncludeUntracked((event.currentTarget as HTMLInputElement).checked)}
            />
            包含未跟踪文件
          </label>
        </div>
        <div class="stash-extra-options" role="group" aria-label="高级临时保存选项">
          <label class="switch" title="仅收起已暂存改动，工作区未暂存改动与未跟踪文件保持不动（对应 --staged，与「包含未跟踪文件」「保留暂存区」互斥）">
            <input
              type="checkbox"
              data-stash-staged-only
              checked={stagedOnly}
              title={busy || disabled ? BUSY_REASON : "仅收起已暂存改动，工作区未暂存改动保持不动（对应 --staged）"}
              disabled={busy || disabled}
              onchange={(event) => setStagedOnly((event.currentTarget as HTMLInputElement).checked)}
            />
            仅保存已暂存改动
          </label>
          <label class="switch" title={stagedOnly ? "与「仅保存已暂存改动」互斥" : "保存后保留已暂存改动在暂存区，仅收起未暂存改动（对应 --keep-index）"}>
            <input
              type="checkbox"
              data-stash-keep-index
              checked={keepIndex}
              title={busy || disabled ? BUSY_REASON : stagedOnly ? "与「仅保存已暂存改动」互斥" : "保存后保留已暂存改动在暂存区（对应 --keep-index）"}
              disabled={busy || disabled || stagedOnly}
              onchange={(event) => setKeepIndex((event.currentTarget as HTMLInputElement).checked)}
            />
            保留已暂存改动在暂存区
          </label>
        </div>
        {#if stagedOnly}
          <p class="hint stash-option-hint" data-stash-mutex-note>已启用「仅保存已暂存改动」：与「包含未跟踪文件」及「保留暂存区」互斥，仅收起暂存区内的改动。</p>
        {:else if keepIndex}
          <p class="hint stash-option-hint" data-stash-mutex-note>已启用「保留已暂存改动在暂存区」：暂存区内的改动将保留在暂存区中，不会随工作区一并清空。</p>
        {/if}
        {#if selectedPaths.length > 0}
          <div class="stash-selected-scope" data-stash-selected-paths role="status">
            <Icon name="filter" size={13} />
            <span>仅保存所选的 <strong>{selectedPaths.length}</strong> 个文件（其余未选改动保持不动）：{selectedPaths.slice(0, 4).join("、")}{selectedPaths.length > 4 ? ` 等 ${selectedPaths.length} 个` : ""}</span>
            <span class="spacer"></span>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              title={busy || disabled ? BUSY_REASON : "取消局部路径限定，改为保存全部改动"}
              disabled={busy || disabled}
              onclick={() => (selectedPaths = [])}
            >改为保存全部改动</button>
          </div>
        {/if}
        <p class="stash-summary" class:failed={readFailed} aria-busy={reading ? "true" : undefined}>
          {#if reading && !readFailed}<span class="spinner muted" aria-hidden="true"></span>{/if}
          <span>{summaryText}</span>
        </p>

        {#if preview && scopes.length > 0}
          <div class="stash-scope">
            <button
              type="button"
              class="stash-scope-toggle"
              aria-expanded={filesOpen}
              aria-controls="stash-files"
              onclick={() => (filesOpenChoice = !filesOpen)}
            >
              <Icon name="chevron-right" size={13} class={filesOpen ? "rot90" : ""} />
              <span>{filesOpen ? "收起文件清单" : "查看文件清单"}</span>
            </button>
            {#if filesOpen && activeScope}
              <div class="stash-files" id="stash-files">
                <div class="stash-files-tools">
                  {#if scopes.length > 1}
                    <div class="segmented" role="tablist" aria-label="保存范围分类">
                      {#each scopes as scope (scope.id)}
                        <button type="button" role="tab" aria-selected={activeScope.id === scope.id} onclick={() => (scopeChoice = scope.id)}>
                          {scope.label}<span class="count">{scope.count}</span>
                        </button>
                      {/each}
                    </div>
                  {/if}
                  {#if activeScope.paths.length > 8}
                    <div class="field sm stash-files-filter">
                      <Icon name="search" size={13} />
                      <input
                        aria-label="筛选保存范围里的文件"
                        placeholder="筛选文件"
                        autocomplete="off"
                        spellcheck="false"
                        bind:value={fileQuery}
                        onkeydown={(event) => {
                          if (event.key === "Escape" && fileQuery) {
                            event.preventDefault();
                            event.stopPropagation();
                            fileQuery = "";
                          }
                        }}
                      />
                      {#if fileQuery}
                        <button type="button" class="field-clear" aria-label="清除筛选" onclick={() => (fileQuery = "")}><Icon name="x" size={12} /></button>
                      {/if}
                    </div>
                  {/if}
                </div>
                <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
                <ul
                  class="stash-file-list"
                  aria-label="保存范围"
                  tabindex="0"
                  bind:this={fileListEl}
                  onkeydown={onFileKey}
                  onfocus={() => (activeFile = Math.min(activeFile, Math.max(0, shownPaths.length - 1)))}
                >
                  {#each shownPaths as path, index (path)}
                    {@const parts = splitPath(path)}
                    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                    <li
                      class="stash-file"
                      class:active={index === activeFile}
                      data-index={index}
                      title={onFileContextMenu ? `${path}\n右键查看操作` : path}
                      oncontextmenu={(event) => {
                        if (!onFileContextMenu) return;
                        event.preventDefault();
                        activeFile = index;
                        fileMenu(path, { x: event.clientX, y: event.clientY });
                      }}
                      onmousedown={() => (activeFile = index)}
                    >
                      <span class="sr-only">{stashPathBadge(activeScope.id, includeUntracked)} {path}</span>
                      <span class="stash-file-name" aria-hidden="true">{parts.name}</span>
                      {#if parts.dir}<span class="stash-file-dir" aria-hidden="true"><bdi>{parts.dir}</bdi></span>{/if}
                    </li>
                  {/each}
                  {#if shownPaths.length === 0}
                    <li class="stash-file-empty">没有匹配的文件{activeScope.count > activeScope.paths.length ? "（只在已列出的文件里筛选）" : ""}。</li>
                  {/if}
                </ul>
                {#if activeScope.count > activeScope.paths.length}
                  <p class="hint stash-files-more">共 {activeScope.count} 个，只列出前 {activeScope.paths.length} 个；数量以上面的说明为准，保存时全部处理。</p>
                {/if}
              </div>
            {/if}
          </div>
        {/if}

        <div class="stash-save-row">
          <input
            class="input"
            aria-label="临时保存说明"
            placeholder="可选说明，例如：先放一放的实验"
            value={message}
            title={busy || disabled ? BUSY_REASON : undefined}
            disabled={busy || disabled}
            oninput={(event) => (message = (event.currentTarget as HTMLInputElement).value)}
            onkeydown={(event) => {
              if (event.key === "Enter" && !event.isComposing && !event.repeat) save();
            }}
          />
          <button type="button" class="btn btn-primary" title={saveBlockedReason} disabled={disabled || busy || !canSaveNow} onclick={save}>
            {#if busy}<span class="spinner"></span>{:else}<Icon name="archive" size={14} />{/if}
            {saveLabel}
          </button>
        </div>
      </section>

      {#if errorText}
        <div class="callout error" role="alert">
          <Icon name="alert-circle" size={15} />
          <span>{errorText}</span>
          <button type="button" class="btn btn-secondary btn-sm callout-action" data-stash-reload disabled={reading} title={reading ? "正在重新读取" : "按当前仓库状态重新读取可保存范围与已有记录"} onclick={reload}>重新读取</button>
        </div>
      {/if}
      {#if branched}
        <div class={`callout ${branched.conflicted ? "warn" : "ok"}`} role="status" data-stash-branch-result>
          <Icon name={branched.conflicted ? "alert" : "check-circle"} size={15} />
          <div class="callout-body">
            <p>{branched.note}</p>
            {#if branched.kept}<p>由于应用发生冲突，原临时保存记录 {shortOid(branched.oid)} 已保留。</p>{/if}
            {#if branched.conflicted && branched.conflictPaths.length > 0}
              <div class="row">
                {#each branched.conflictPaths as path (path)}
                  <button type="button" class="btn btn-secondary btn-sm" onclick={() => onOpenChanges(path)}>查看冲突 {path}</button>
                {/each}
              </div>
            {/if}
          </div>
        </div>
      {/if}
      {#if applied}
        <div class={`callout ${applied.conflicted ? "warn" : "ok"}`} role="status">
          <Icon name={applied.conflicted ? "alert" : "check-circle"} size={15} />
          <div class="callout-body">
            <p>{applied.note}</p>
            {#if applied.kept}<p>记录 {shortOid(applied.oid)} 仍保留。</p>{/if}
            {#if applied.conflicted}
              <div class="row">
                {#each applied.conflictPaths as path (path)}
                  <button type="button" class="btn btn-secondary btn-sm" onclick={() => onOpenChanges(path)}>查看冲突 {path}</button>
                {/each}
              </div>
            {/if}
          </div>
        </div>
      {/if}

      <section class="stash-section" aria-labelledby="stash-records-title">
        <div class="stash-section-head">
          <h2 id="stash-records-title">已有记录</h2>
          {#if stash}<span class="count">{stash.records.length}</span>{/if}
          <span class="spacer"></span>
          {#if stash && stash.records.length > 0}
            <div class="field sm stash-records-filter">
              <Icon name="search" size={13} />
              <input
                aria-label="筛选临时保存记录"
                placeholder="筛选说明或哈希…"
                autocomplete="off"
                spellcheck="false"
                bind:value={recordQuery}
                onkeydown={(event) => {
                  if (event.key === "Escape" && recordQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    recordQuery = "";
                  }
                }}
              />
              {#if recordQuery}
                <button type="button" class="field-clear" aria-label="清空记录筛选" onclick={() => (recordQuery = "")}><Icon name="x" size={12} /></button>
              {/if}
            </div>
          {/if}
        </div>
        {#if stash && stash.records.length === 0}
          <p class="stash-records-empty">还没有临时保存记录。</p>
        {:else if readFailed && !stash}
          <p class="stash-records-empty">记录没有读到：重新读取后才会列出已有的临时保存记录。</p>
        {:else if stash && filteredRecords.length === 0}
          <div class="stash-records-empty-filter" role="status">
            <span>没有匹配「{recordQuery.trim()}」的临时保存记录。</span>
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => (recordQuery = "")}>清除筛选</button>
          </div>
        {/if}
        <div class="stash-list">
          {#each filteredRecords as record (record.oid)}
            {@const isExpanded = expandedOid === record.oid}
            <div class="stash-record-wrap" class:expanded={isExpanded} data-stash-record={record.oid}>
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div
                class="stash-record"
                oncontextmenu={(event) => {
                  event.preventDefault();
                  const returnEl =
                    event.currentTarget.querySelector<HTMLElement>(".stash-record-toggle") ??
                    event.currentTarget.querySelector<HTMLElement>("[data-stash-more]");
                  openRecordMenu(record, { x: event.clientX, y: event.clientY }, returnEl);
                }}
              >
                <button
                  type="button"
                  class="stash-record-toggle"
                  aria-expanded={isExpanded}
                  aria-label={isExpanded ? `收起临时保存 ${shortOid(record.oid)} 预览` : `预览临时保存 ${shortOid(record.oid)} 内容`}
                  title={isExpanded ? "收起内容预览" : "展开查看变更文件与只读差异（右键查看更多操作）"}
                  onclick={() => void togglePreview(record)}
                  onkeydown={(event) => {
                    if (isContextKey(event)) {
                      event.preventDefault();
                      openRecordMenu(record, pointFor(event.currentTarget), event.currentTarget);
                    }
                  }}
                >
                  <span class="sr-chevron"><Icon name="chevron-right" size={13} class={isExpanded ? "rot90" : ""} /></span>
                  <span class="sr-icon"><Icon name="archive" size={14} /></span>
                  <div class="sr-main">
                    <strong class:untitled={!record.message}>{record.message || "未填写说明"}</strong>
                    <span class="hint" title={`${record.oid}${record.parentOid ? `\n基线提交：${shortOid(record.parentOid)}` : ""}\n${formatAuthoredAt(record.committedAt)}`}>
                      <span class="mono">{shortOid(record.oid)}</span> · {relativeTime(record.committedAt)}{#if record.parentOid} · 基线 <span class="mono">{shortOid(record.parentOid)}</span>{/if}
                    </span>
                  </div>
                </button>
                <!-- 行尾只留最高频直达动作「恢复并删除」与「⋯」更多菜单，其余动作（恢复并保留、新建分支、复制、删除）
                     统一收进 ContextMenu，右键整行与点「⋯」打开同一份菜单。 -->
                <div class="stash-record-actions">
                  {#if onExportStashPatch}
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      data-stash-export-patch={record.oid}
                      aria-label="导出为 .patch 补丁…"
                      title={exportStashPatchDisabledReason ?? "将这条临时保存导出为 .patch 补丁文件"}
                      disabled={Boolean(exportStashPatchDisabledReason)}
                      onclick={() => onExportStashPatch?.(record)}
                    >
                      <Icon name="file-diff" size={13} />导出 .patch…
                    </button>
                  {/if}
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-stash-pop
                    title={disabled || busy ? BUSY_REASON : "恢复到工作区；若无冲突则自动删除此记录，发生冲突时保留记录"}
                    disabled={disabled || busy}
                    onclick={() => pop(record.oid)}
                  >恢复并删除</button>
                  <button
                    type="button"
                    class="icon-btn sm"
                    data-stash-more={record.oid}
                    aria-label={`临时保存 ${shortOid(record.oid)} 的更多操作`}
                    aria-haspopup="menu"
                    title="更多操作：恢复并保留、新建分支、预览内容、复制哈希、删除"
                    onclick={(event) => {
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      openRecordMenu(record, { x: rect.right - 220, y: rect.bottom + 4 }, event.currentTarget);
                    }}
                  ><Icon name="more" size={14} /></button>
                </div>
              </div>
              {#if isExpanded}
                <div class="stash-preview-panel" data-stash-preview={record.oid}>
                  {#if detailLoading}
                    <div class="stash-preview-state" role="status" aria-busy="true">
                      <span class="spinner muted" aria-hidden="true"></span>
                      <span>正在读取临时保存文件清单…</span>
                    </div>
                  {:else if detailError}
                    <div class="callout warn stash-preview-error" role="status">
                      <Icon name="alert" size={14} />
                      <span>{detailError}</span>
                      <button type="button" class="btn btn-secondary btn-sm callout-action" data-stash-detail-reload={record.oid} onclick={() => void loadDetail(record)}>重新读取这条记录</button>
                    </div>
                  {:else if detail && detail.files.length === 0}
                    <p class="stash-preview-state hint">这条临时保存记录中没有可展示的文件改动。</p>
                  {:else if detail}
                    <div class="stash-preview-head" data-stash-preview-head>
                      <span class="stash-preview-stats">
                        <span>共 {previewTotals.count} 个文件</span>
                        {#if previewTotals.hasStats}
                          <span class="stash-preview-delta add">+{previewTotals.additions}</span>
                          <span class="stash-preview-delta del">-{previewTotals.deletions}</span>
                        {/if}
                      </span>
                      <span class="spacer"></span>
                      <div class="stash-preview-quick-actions" role="group" aria-label="储藏快捷操作">
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm"
                          disabled={disabled || busy}
                          title={disabled || busy ? BUSY_REASON : "恢复到工作区并保留此临时保存记录"}
                          onclick={() => restore(record.oid)}
                        >
                          <Icon name="download" size={12} /><span>恢复并保留</span>
                        </button>
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm"
                          disabled={disabled || busy}
                          title={disabled || busy ? BUSY_REASON : "从这条记录原始基线新建分支并应用"}
                          onclick={() => void openBranchPrompt(record)}
                        >
                          <Icon name="branch" size={12} /><span>新建分支…</span>
                        </button>
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm stash-preview-danger"
                          disabled={disabled || busy}
                          title={disabled || busy ? BUSY_REASON : "删除此临时保存记录（需二次确认）"}
                          onclick={() => askDelete(record)}
                        >
                          <Icon name="trash" size={12} /><span>删除…</span>
                        </button>
                      </div>
                    </div>
                    <div class="stash-preview-split">
                      <div class="stash-preview-sidebar">
                        {#if detail.files.length > 5}
                          <div class="field sm stash-preview-file-filter">
                            <Icon name="search" size={12} />
                            <input
                              aria-label="筛选储藏中的文件"
                              placeholder="筛选文件…"
                              autocomplete="off"
                              spellcheck="false"
                              bind:value={previewFileQuery}
                              onkeydown={(event) => {
                                if (event.key === "Escape" && previewFileQuery) {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  previewFileQuery = "";
                                }
                              }}
                            />
                            {#if previewFileQuery}
                              <button
                                type="button"
                                class="field-clear"
                                aria-label="清除筛选"
                                onclick={() => (previewFileQuery = "")}
                              ><Icon name="x" size={12} /></button>
                            {/if}
                          </div>
                        {/if}
                        <ul class="stash-preview-files" aria-label="临时保存变更文件">
                          {#each filteredPreviewFiles as file, fileIdx (`${file.untracked ? "u" : "t"}:${file.path}`)}
                            {@const parts = splitPath(file.path)}
                            {@const mark = stashStatusMark(file)}
                            {@const isSelected = selectedFile?.path === file.path && selectedFile?.untracked === file.untracked}
                            <li>
                              <button
                                type="button"
                                class="stash-preview-file"
                                class:active={isSelected}
                                aria-current={isSelected ? "true" : undefined}
                                title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}
                                onclick={() => selectPreviewFile(file)}
                                oncontextmenu={(event) => {
                                  event.preventDefault();
                                  openPreviewFileMenu(record.oid, file, { x: event.clientX, y: event.clientY }, event.currentTarget as HTMLElement);
                                }}
                                onkeydown={(event) => {
                                  if (isContextKey(event)) {
                                    event.preventDefault();
                                    const button = event.currentTarget as HTMLElement;
                                    openPreviewFileMenu(record.oid, file, pointFor(button), button);
                                    return;
                                  }
                                  stepPreviewFile(event, fileIdx);
                                }}
                              >
                                <span class={`st ${mark.tone}`} title={mark.label} aria-label={mark.label}>{mark.letter}</span>
                                <span class="stash-preview-file-name">{parts.name}</span>
                                {#if parts.dir}<span class="stash-preview-file-dir"><bdi>{parts.dir}</bdi></span>{/if}
                                {#if file.untracked}<span class="stash-untracked-tag">未跟踪</span>{/if}
                                <LineCounts
                                  stat={file.binary
                                    ? { additions: null, deletions: null, oldSize: file.oldSize, newSize: file.newSize }
                                    : { additions: file.additions ?? null, deletions: file.deletions ?? null }}
                                />
                              </button>
                            </li>
                          {/each}
                          {#if filteredPreviewFiles.length === 0}
                            <li class="stash-preview-file-empty">没有匹配的文件。</li>
                          {/if}
                        </ul>
                      </div>
                      <div class="stash-preview-diff">
                        {#if selectedFile}
                          <div class="stash-preview-diff-bar" data-stash-preview-toolbar>
                            <span class="mono truncate stash-preview-diff-path" title={selectedFile.path}>{selectedFile.path}</span>
                            {#if selectedFile.untracked}<span class="stash-untracked-tag">未跟踪</span>{/if}
                            <span class="spacer"></span>
                            <button
                              type="button"
                              class="btn btn-secondary btn-sm"
                              data-stash-restore-file
                              disabled={Boolean(restoreStashFileDisabledReason) || restoreLoading}
                              title={restoreStashFileDisabledReason ?? "仅将此文件从临时保存恢复到工作区，保留原临时保存记录"}
                              onclick={() => {
                                if (expandedOid && selectedFile) void requestRestoreFile(expandedOid, selectedFile);
                              }}
                            >
                              {#if restoreLoading}<span class="spinner"></span>{:else}<Icon name="rotate-ccw" size={13} />{/if}
                              恢复此文件到工作区…
                            </button>
                          </div>
                        {/if}
                        {#if diffOptionsDegraded}
                          <p class="hint stash-diff-options-hint" role="status" data-stash-diff-options-hint>
                            <Icon name="info" size={12} />远端组件版本过旧，当前差异已回退为默认算法与 3 行上下文，请升级后使用。
                          </p>
                        {/if}
                        <DiffView
                          selection={selectedFile ? { path: selectedFile.path, side: "unstaged" } : null}
                          diff={fileDiff}
                          error={fileDiffError}
                          loading={fileDiffLoading}
                          disabled={busy || disabled}
                          readOnly
                          readOnlyLabel={selectedFile?.untracked ? "临时保存 · 未跟踪" : "临时保存预览"}
                          fileNav={previewFileNav}
                          contextDisabledReason={!supportsDiffOptions ? REMOTE_UPGRADE_HINT : null}
                          onStageHunk={() => {}}
                          onLoadMore={loadMoreFileDiff}
                          onRetry={retryFileDiff}
                          onCopyText={(text, what) => void copyText(text, what)}
                        />
                      </div>
                    </div>
                  {/if}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      </section>
    </div>
  </div>
  {#if branchPrompt}
    <Modal
      title="从临时保存新建分支"
      titleId="stash-branch-title"
      icon="branch"
      size="sm"
      description={`从记录 ${shortOid(branchPrompt.record.oid)} 的原始基线创建并切换新分支，同时应用该临时保存。`}
      locked={busy}
      lockedAction="创建分支"
      onClose={() => { if (!busy) branchPrompt = null; }}
    >
      <form
        class="stash-branch-form"
        data-stash-branch-form
        onsubmit={(event) => {
          event.preventDefault();
          submitStashBranch();
        }}
      >
        <div class="form-group">
          <label class="label" for="stash-branch-name">新分支名称</label>
          <input
            id="stash-branch-name"
            class="input"
            aria-label="新分支名称"
            placeholder="例如 feature/from-stash"
            autocomplete="off"
            spellcheck="false"
            title={busy ? BUSY_REASON : undefined}
            disabled={busy}
            bind:this={branchInput}
            value={branchPrompt.name}
            oninput={(event) => {
              if (branchPrompt) branchPrompt = { ...branchPrompt, name: (event.currentTarget as HTMLInputElement).value, error: null };
            }}
          />
        </div>
        <p class="hint">
          应用成功且无冲突时，将自动移除记录 <code>{shortOid(branchPrompt.record.oid)}</code>；若发生冲突则保留原记录并提示冲突文件。
        </p>
        {#if branchPrompt.error}
          <div class="callout error" role="alert"><Icon name="alert-circle" size={15} /><span>{branchPrompt.error}</span></div>
        {/if}
        <div class="stash-branch-actions">
          <button type="button" class="btn btn-secondary" title={busy ? BUSY_REASON : undefined} disabled={busy} onclick={() => (branchPrompt = null)}>取消</button>
          <button
            type="submit"
            class="btn btn-primary"
            title={busy || disabled ? BUSY_REASON : !branchPrompt.name.trim() ? "请先填写新分支名称" : undefined}
            disabled={busy || disabled || !branchPrompt.name.trim()}
          >
            {#if busy}<span class="spinner"></span>{:else}<Icon name="branch" size={14} />{/if}
            创建分支并应用
          </button>
        </div>
      </form>
    </Modal>
  {/if}
  {#if restorePrompt}
    {@const prompt = restorePrompt}
    {@const willOverwrite = Boolean(prompt.preview?.willOverwriteWorktree || prompt.preview?.willOverwrite)}
    {@const worktreeDirty = Boolean(prompt.preview?.worktreeDirty)}
    {@const stagedDirty = Boolean(prompt.preview?.stagedDirty)}
    {@const isDelete = prompt.preview?.action === "delete"}
    {@const actionLabel = isDelete ? "删除工作区文件" : "写回工作区"}
    {@const restoreNotes = [
      ...(prompt.blockedReason ? [{ tone: "warn", text: prompt.blockedReason } satisfies ConfirmNote] : []),
      ...(willOverwrite || worktreeDirty
        ? [
            {
              tone: "warn",
              text: worktreeDirty
                ? "当前工作区该文件存在未提交改动，确认后将被覆盖且无法自动撤销。"
                : "当前工作区已存在同名文件，确认后将被覆盖。",
            } satisfies ConfirmNote,
          ]
        : []),
      ...(stagedDirty
        ? [
            {
              tone: "info",
              text: "暂存区包含该文件的已暂存改动，本次恢复仅写入工作区，不会修改暂存区。",
            } satisfies ConfirmNote,
          ]
        : []),
      ...(prompt.preview?.note ? [{ tone: "info", text: prompt.preview.note } satisfies ConfirmNote] : []),
      { tone: "ok", text: "原临时保存记录会保持完整，不会被删除；不会修改暂存区或 HEAD。" } satisfies ConfirmNote,
    ]}
    <ConfirmDialog
      title="恢复文件到工作区"
      titleId="stash-restore-file-title"
      icon="rotate-ccw"
      tone={willOverwrite || worktreeDirty || isDelete ? "danger" : "default"}
      message={prompt.blockedReason
        ? "当前无法将此文件恢复到工作区："
        : isDelete
          ? `从临时保存 ${shortOid(prompt.oid)} 恢复此文件将删除工作区中的目标文件？`
          : `将临时保存 ${shortOid(prompt.oid)} 中的此文件写回工作区？`}
      targets={[
        {
          icon: "file",
          name: prompt.file.path,
          detail: `${prompt.file.untracked ? "储藏中的未跟踪文件" : "储藏中的已跟踪文件"} · ${actionLabel}`,
          tag: actionLabel,
          tagTone: "info",
        },
      ]}
      targetsLabel="受影响的工作区文件"
      notes={restoreNotes}
      confirmLabel={isDelete ? "删除工作区文件" : "恢复到工作区"}
      confirmIcon="rotate-ccw"
      busy={busy}
      error={prompt.error}
      confirmBlocked={prompt.blockedReason ?? (disabled && !busy ? BUSY_REASON : null)}
      onConfirm={confirmRestoreFile}
      onCancel={cancelRestoreFile}
    />
  {/if}
  {#if confirmRecord}
    <ConfirmDialog
      title="删除临时保存"
      titleId="stash-delete-title"
      message="删除这条临时保存记录？"
      targets={[{ icon: "archive", name: confirmRecord.message || "未填写说明", detail: `${shortOid(confirmRecord.oid)} · ${formatAuthoredAt(confirmRecord.committedAt)}` }]}
      targetsLabel="受影响的临时保存记录"
      notes={[
        { tone: "warn", text: "删除后 Git 不再保留这条记录，本应用不能恢复。" },
        { tone: "ok", text: "工作区和当前分支不会改变。" },
      ]}
      confirmLabel="删除记录"
      confirmIcon="trash"
      onConfirm={confirmDelete}
      onCancel={cancelDelete}
    />
  {/if}
  {#if recordMenu}
    <ContextMenu
      request={recordMenu}
      returnFocus={recordMenuReturnFocus}
      onClose={() => {
        recordMenu = null;
        recordMenuReturnFocus = null;
      }}
    />
  {/if}
</section>

<style>
  .stash-extra-options {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8) var(--space-16);
  }
  .stash-option-hint {
    margin: 0;
  }
  .stash-selected-scope {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--accent-softer);
    color: var(--fg);
    font-size: var(--text-xs);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .stash-branch-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
  }
  .stash-branch-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-8);
  }
  .stash-preview-diff-bar {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-8);
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
    min-width: 0;
  }
  .stash-preview-diff-path {
    font-size: var(--text-xs);
    color: var(--fg);
    min-width: 0;
  }
  .stash-diff-options-hint {
    margin: 0;
    padding: var(--space-4) var(--space-8);
    display: flex;
    align-items: center;
    gap: var(--space-4);
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
    font-size: var(--text-xs);
  }
  .stash-preview-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: var(--text-xs);
  }
  .stash-preview-stats {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
  }
  .stash-preview-delta {
    font-family: var(--mono);
    font-weight: var(--weight-medium);
  }
  .stash-preview-delta.add {
    color: var(--add-fg);
  }
  .stash-preview-delta.del {
    color: var(--del-fg);
  }
  .stash-preview-quick-actions {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-4);
  }
  .stash-preview-danger {
    color: var(--danger-text);
  }
  .stash-preview-danger:hover:not(:disabled) {
    background: var(--danger-soft);
    color: var(--danger-text);
  }
  .stash-preview-sidebar {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    min-width: 0;
  }
  .stash-preview-file-filter {
    background: var(--surface);
  }
  .stash-preview-file-empty {
    padding: var(--space-8);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    text-align: center;
  }
  :global(.stash-preview-panel .stash-preview-files) {
    max-height: clamp(360px, 48vh, 520px);
    flex: 1 1 auto;
  }
  :global(.stash-preview-panel .stash-preview-diff) {
    height: clamp(360px, 48vh, 520px);
  }
  :global(.stash-preview-panel .stash-preview-file:focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
</style>
