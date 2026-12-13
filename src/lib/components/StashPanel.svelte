<script lang="ts">
  import { tick, untrack } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid, stashPathBadge } from "../history";
  import {
    type DiffResponse,
    type OpenedRepository,
    type StashApplyResult,
    type StashBranchResult,
    type StashDetail,
    type StashFileChange,
    type StashOptions,
    type StashRecord,
    type StashState,
    type StatusSnapshot,
  } from "../types";
  import { BUSY_REASON, relativeTime, splitPath, statusMark } from "../ui";
  import { copyPathEntries, externalToolMenuEntries, joinMenuGroups, openTargetsMenuEntries, repoAbsolutePath } from "../menu-helpers";
  import type { ExternalToolContext, ExternalToolRequest } from "../external-tools";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import DiffView from "./DiffView.svelte";
  import Icon from "./Icon.svelte";
  import LineCounts from "./LineCounts.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import Modal from "./Modal.svelte";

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
  }: Props = $props();

  async function copyFileText(text: string, what: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      onNotice(`已复制${what}`);
    } catch {
      onFailure({ code: "clipboard", message: `无法写入剪贴板，请手动复制${what}。` });
    }
  }

  /** 临时保存预览文件行的右键菜单：外部对比（若已配置）+ 定位与路径复制。 */
  function openPreviewFileMenu(oid: string, file: StashFileChange, point: { x: number; y: number }, returnFocusEl: HTMLElement | null) {
    const remoteRepo = Boolean(opened.summary.host || opened.summary.remotePath);
    const rootPath = opened.summary.remotePath ?? opened.summary.path;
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
    const entries = joinMenuGroups(diffGroup, openAndCopyGroup);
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
  let selectedFile = $state<StashFileChange | null>(null);
  let fileDiff = $state<DiffResponse | null>(null);
  let fileDiffLoading = $state(false);
  let fileDiffError = $state<string | null>(null);
  let detailToken = 0;
  let fileDiffToken = 0;
  let panelEl = $state<HTMLElement | null>(null);
  let locatedInitialOid: string | null = null;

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
    recordQuery = "";
    recordMenu = null;
    recordMenuReturnFocus = null;
    branchPrompt = null;
    branched = null;
    locatedInitialOid = null;
    clearPreview();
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
  let canSaveNow = $derived(Boolean(preview?.canSave && !stagedEmptyBlocker));
  let saveLabel = $derived(
    canSaveNow ? `临时保存 ${willSaveCount} 个文件` : "临时保存",
  );
  /** 摘要行按「读取中 / 读取失败 / 读到结果」三种状态说话，失败不冒充「正在确认」。 */
  let summaryText = $derived(
    readFailed
      ? stash
        ? "重新读取失败：下面仍是上次读到的范围，可能已经过期。"
        : "没有读到可保存的范围：读取失败，重新读取后才会给出结论。"
      : stagedEmptyBlocker
        ? "暂存区为空，无法使用「仅保存已暂存改动」。请先暂存文件或关闭该选项。"
        : (preview?.summary ?? "正在确认将保存的范围。"),
  );
  /** 保存按钮为什么不可用：读取失败与「没有可保存的改动」是两回事，标题要说清是哪一种。 */
  let saveBlockedReason = $derived(
    disabled || busy
      ? BUSY_REASON
      : readFailed && !stash
        ? "还没读到可保存的范围，先重新读取"
        : stagedEmptyBlocker
          ? "暂存区为空，无法仅保存已暂存改动"
          : !preview?.canSave
            ? "没有可保存的改动"
            : undefined,
  );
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
        if (cancelled || opened.summary.path !== repo) return;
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

  async function callWithStale<T>(run: (generation: number) => Promise<T>, generation: number): Promise<T> {
    try {
      return await run(generation);
    } catch (error) {
      const failure = normalizeError(error);
      if (failure.code === "stale" && failure.generation !== undefined && failure.generation !== generation) {
        return await run(failure.generation);
      }
      throw error;
    }
  }

  /** 写操作失败后按最新状态重读列表：失败提示之外，界面要反映仓库里真实存在的记录。 */
  async function reloadAfterFailure(repo: string) {
    try {
      const options = currentStashOptions();
      const fresh = options
        ? await api.stashState(repo, includeUntracked, opened.generation, nextId(), options)
        : await api.stashState(repo, includeUntracked, opened.generation, nextId());
      if (opened.summary.path === repo) stash = fresh;
    } catch {
      // 重读失败不覆盖原有错误提示。
    }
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
    if (!current?.preview.canSave || stagedEmptyBlocker) return;
    const repo = opened.summary.path;
    const generation = opened.generation;
    const include = includeUntracked;
    const note = message;
    const options = currentStashOptions();
    void withBusy(async () => {
      try {
        const result = await callWithStale(
          (gen) =>
            options
              ? api.saveStash(repo, include, note, gen, nextId(), options)
              : api.saveStash(repo, include, note, gen, nextId()),
          generation,
        );
        if (opened.summary.path !== repo) return;
        stash = result.state;
        applied = null;
        branched = null;
        errorText = null;
        onSnapshot(result.state.snapshot);
        onNotice(result.note);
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
        const result = await callWithStale(
          (gen) => api.stashBranch(repo, prompt.record.oid, name, gen, nextId()),
          generation,
        );
        if (opened.summary.path !== repo) return;
        branchPrompt = null;
        applied = null;
        branched = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
        if (!result.kept && expandedOid === prompt.record.oid) clearPreview();
        const options = currentStashOptions();
        stash = options
          ? await api.stashState(repo, includeUntracked, result.generation, nextId(), options)
          : await api.stashState(repo, includeUntracked, result.generation, nextId());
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
        const result = await callWithStale((gen) => api.applyStash(repo, oid, gen, nextId()), generation);
        if (opened.summary.path !== repo) return;
        applied = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
        stash = await api.stashState(repo, includeUntracked, result.generation, nextId());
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
        const result = await callWithStale((gen) => api.popStash(repo, oid, gen, nextId()), generation);
        if (opened.summary.path !== repo) return;
        applied = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
        if (!result.kept && expandedOid === oid) clearPreview();
        stash = await api.stashState(repo, includeUntracked, result.generation, nextId());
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
    fileDiffLoading = true;
    fileDiffError = null;
    if (offset === 0) fileDiff = null;
    try {
      const result = await callWithStale(
        (gen) => api.stashFileDiff(repo, oid, file.path, file.untracked, gen, nextId(), file.originalPath, offset, 0),
        generation,
      );
      if (token !== fileDiffToken || opened.summary.path !== repo || expandedOid !== oid) return;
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
      if (token !== fileDiffToken || opened.summary.path !== repo || expandedOid !== oid) return;
      fileDiffError = normalizeError(error).message;
    } finally {
      if (token === fileDiffToken) fileDiffLoading = false;
    }
  }

  function selectPreviewFile(file: StashFileChange) {
    if (!expandedOid) return;
    selectedFile = file;
    void loadFileDiff(expandedOid, file, detail?.generation ?? opened.generation, 0);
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
    selectedFile = null;
    fileDiff = null;
    fileDiffError = null;
    fileDiffLoading = false;
    detailLoading = true;
    try {
      const result = await callWithStale(
        (gen) => api.stashDetail(repo, record.oid, gen, nextId()),
        opened.generation,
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
        const result = await callWithStale(
          (gen) => api.deleteStash(repo, record.oid, true, gen, nextId()),
          generation,
        );
        if (opened.summary.path !== repo) return;
        stash = result;
        if (expandedOid === record.oid) clearPreview();
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(`已删除临时保存 ${shortOid(record.oid)}。`);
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
            <span>仅保存所选的 <strong>{selectedPaths.length}</strong> 个文件：{selectedPaths.slice(0, 4).join("、")}{selectedPaths.length > 4 ? ` 等 ${selectedPaths.length} 个` : ""}</span>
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
        <p class="stash-summary" class:failed={readFailed} aria-busy={reading && !stash ? "true" : undefined}>
          {#if reading && !stash && !readFailed}<span class="spinner muted" aria-hidden="true"></span>{/if}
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
              if (event.key === "Enter") save();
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
                    <div class="stash-preview-split">
                      <ul class="stash-preview-files" aria-label="临时保存变更文件">
                        {#each detail.files as file (`${file.untracked ? "u" : "t"}:${file.path}`)}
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
                                if (!onOpenExternalDiff) return;
                                event.preventDefault();
                                openPreviewFileMenu(record.oid, file, { x: event.clientX, y: event.clientY }, event.currentTarget as HTMLElement);
                              }}
                              onkeydown={(event) => {
                                if (!onOpenExternalDiff || !isContextKey(event)) return;
                                event.preventDefault();
                                const button = event.currentTarget as HTMLElement;
                                openPreviewFileMenu(record.oid, file, pointFor(button), button);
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
                      </ul>
                      <div class="stash-preview-diff">
                        <DiffView
                          selection={selectedFile ? { path: selectedFile.path, side: "unstaged" } : null}
                          diff={fileDiff}
                          error={fileDiffError}
                          loading={fileDiffLoading}
                          disabled={busy || disabled}
                          readOnly
                          readOnlyLabel={selectedFile?.untracked ? "临时保存 · 未跟踪" : "临时保存预览"}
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
</style>
