<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { readStash, STASH_PREVIEW_STALE } from "../stash-reading";
  import * as apiModule from "../api";
  import { DEFAULT_CONTEXT_LINES, diffPrefs } from "../diff-prefs.svelte";
  import { normalizeError } from "../errors";
  import { formatAuthoredAt, shortOid } from "../history";
  import type {
    DiffAlgorithm,
    DiffResponse,
    OpenedRepository,
    StashApplyResult,
    StashBranchResult,
    StashDetail,
    StashFileChange,
    StashRecord,
    StashRestoreFilePreview,
    StatusSnapshot,
  } from "../types";
  import { BUSY_REASON, fileNavState, relativeTime, splitPath, statusMark, type FileNavState } from "../ui";
  import ConfirmDialog, { type ConfirmNote } from "./ConfirmDialog.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import DiffView from "./DiffView.svelte";
  import type { HunkNavReport } from "../diff";
  import Icon from "./Icon.svelte";
  import LineCounts from "./LineCounts.svelte";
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
    stash: StashRecord;
    disabled: boolean;
    nextId: () => number;
    onGeneration: (generation: number) => void;
    onSnapshot: (snapshot: StatusSnapshot) => void;
    onFailure: (error: unknown) => void;
    onNotice: (message: string) => void;
    onClose?: () => void;
    onOpenChanges?: (path: string) => void;
    onStashChanged?: () => void;
    onWriting?: (value: boolean) => void;
    diffAlgorithm?: DiffAlgorithm;
    onExportStashPatch?: (record: StashRecord) => void;
    /** 外部单调递增触发信号：大于上次已处理值时立即打开「从储藏新建分支」弹窗。 */
    branchPromptSerial?: number;
  }

  let {
    opened,
    stash,
    disabled,
    nextId,
    onGeneration,
    onSnapshot,
    onFailure,
    onNotice,
    onClose,
    onOpenChanges,
    onStashChanged,
    onWriting,
    diffAlgorithm = "myers",
    onExportStashPatch,
    branchPromptSerial = 0,
  }: Props = $props();

  let detail = $state<StashDetail | null>(null);
  let detailLoading = $state(false);
  let detailError = $state<string | null>(null);
  let reloadToken = $state(0);

  let fileQuery = $state("");
  let search = $state<HTMLInputElement>();
  let fileList = $state<HTMLDivElement>();
  let selectedFile = $state<StashFileChange | null>(null);
  let fileDiff = $state<DiffResponse | null>(null);
  let fileDiffLoading = $state(false);
  let fileDiffError = $state<string | null>(null);

  let busy = $state(false);
  let errorText = $state<string | null>(null);
  let appliedResult = $state<StashApplyResult | null>(null);
  let branchResult = $state<StashBranchResult | null>(null);

  let confirmDelete = $state(false);
  let branchPrompt = $state<{ name: string; error: string | null } | null>(null);
  let branchInput = $state<HTMLInputElement | null>(null);

  interface RestoreFilePrompt {
    file: StashFileChange;
    preview: (StashRestoreFilePreview & { blockedReason?: string | null }) | null;
    blockedReason: string | null;
    error: string | null;
  }
  let restorePrompt = $state<RestoreFilePrompt | null>(null);
  let restoreLoading = $state(false);
  let fileMenu = $state<ContextMenuRequest | null>(null);
  let fileMenuReturnFocus = $state<HTMLElement | null>(null);

  let detailToken = 0;
  let fileDiffToken = 0;
  let restoreToken = 0;

  let supportsDiffOptions = $derived(hasRemoteFeature(opened.summary.path, "diff_options"));
  let requestedContext = $derived(diffPrefs.contextLines);
  let requestedAlgorithm = $derived<DiffAlgorithm>(diffAlgorithm ?? "myers");
  let wantsCustomDiffOptions = $derived(
    requestedContext !== DEFAULT_CONTEXT_LINES || requestedAlgorithm !== "myers",
  );
  let canRestoreStashFile = $derived(
    hasRemoteCapability(opened.summary.path, "stashRestoreFilePreview") &&
      hasRemoteCapability(opened.summary.path, "stashRestoreFile"),
  );
  let canExportStashPatch = $derived(hasRemoteFeature(opened.summary.path, "stash_export_patch"));

  let actionDisabled = $derived(disabled || busy || Boolean(detailError));
  let actionDisabledReason = $derived(disabled || busy ? BUSY_REASON : detailError ? "请先重新读取储藏详情" : undefined);

  let filteredFiles = $derived.by(() => {
    const files = detail?.files ?? [];
    const needle = fileQuery.trim().toLocaleLowerCase();
    if (!needle) return files;
    return files.filter(
      (file) =>
        file.path.toLocaleLowerCase().includes(needle) ||
        (file.originalPath?.toLocaleLowerCase().includes(needle) ?? false),
    );
  });

  let totals = $derived.by(() => {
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
    if (filteredFiles.length === 0) return null;
    const index = selectedFile
      ? filteredFiles.findIndex(
          (file) => file.path === selectedFile!.path && file.untracked === selectedFile!.untracked,
        )
      : -1;
    if (filteredFiles.length === 1 && index === 0) return null;
    return fileNavState(filteredFiles, index, (file) => {
      selectFile(file);
      void tick().then(() => fileList?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" }));
    });
  });

  let hunkNav = $state.raw<HunkNavReport | null>(null);
  function reportHunk(nav: HunkNavReport | null) {
    hunkNav = nav;
  }

  /** 外壳只取前台储藏预览的导航信息，不沿用被覆盖的改动或历史视图。 */
  export function navigation() {
    return {
      files: previewFileNav,
      hunks: hunkNav,
      path: detail ? selectedFile?.path : undefined,
      searchable: Boolean(detail?.files.length),
    };
  }

  export function refreshDetail() {
    if (!busy && !detailLoading && !restorePrompt && !confirmDelete && !branchPrompt) reloadToken += 1;
  }

  let alive = true;
  onDestroy(() => { alive = false; });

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
    const useCustom = wantsCustomDiffOptions && supportsDiffOptions;
    const contextArg = requestedContext;
    const algorithmArg = requestedAlgorithm;
    fileDiffLoading = true;
    fileDiffError = null;
    if (offset === 0) fileDiff = null;
    try {
      const result = await readStash(
        (gen) =>
          useCustom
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
        () => alive && token === fileDiffToken && opened.summary.path === repo && stash.oid === oid,
        onGeneration,
      );
      if (!alive || token !== fileDiffToken || opened.summary.path !== repo || stash.oid !== oid) return;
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
      if (!alive || token !== fileDiffToken || opened.summary.path !== repo || stash.oid !== oid) return;
      fileDiffError = normalizeError(error).message;
    } finally {
      if (token === fileDiffToken) fileDiffLoading = false;
    }
  }

  let repoPath = $derived(opened.summary.path);
  let stashOid = $derived(stash.oid);
  let lastRepo = "";
  let lastOid = "";

  let previousDiffOptions = untrack(() => `${requestedContext}:${requestedAlgorithm}`);
  $effect(() => {
    const key = `${requestedContext}:${requestedAlgorithm}`;
    if (previousDiffOptions === key) return;
    previousDiffOptions = key;
    untrack(() => {
      if (selectedFile && supportsDiffOptions && !detailLoading) {
        void loadFileDiff(stash.oid, selectedFile, Math.max(opened.generation, detail?.generation ?? 0));
      }
    });
  });

  $effect(() => {
    const repo = repoPath;
    const oid = stashOid;
    reloadToken;

    return untrack(() => {
      const generation = opened.generation;
      const token = ++detailToken;
      fileDiffToken += 1;
      restoreToken += 1;
      restoreLoading = false;
      let cancelled = false;

      const changed = repo !== lastRepo || oid !== lastOid;
      lastRepo = repo;
      lastOid = oid;
      detailError = null;
      detailLoading = true;
      if (changed) {
        detail = null;
        fileQuery = "";
        selectedFile = null;
        fileDiff = null;
        fileDiffError = null;
        fileDiffLoading = false;
        errorText = null;
        appliedResult = null;
        branchResult = null;
        confirmDelete = false;
        branchPrompt = null;
        restorePrompt = null;
      }
      fileMenu = null;

      void (async () => {
        try {
          const result = await readStash(
            (gen) => api.stashDetail(repo, oid, gen, nextId()),
            generation,
            () => alive && token === detailToken && opened.summary.path === repo && stash.oid === oid,
            onGeneration,
          );
          if (cancelled || token !== detailToken || opened.summary.path !== repo || stash.oid !== oid) return;
          detail = result;
          detailError = null;
          const matched = result.files.find((file) =>
            file.path === selectedFile?.path && file.untracked === selectedFile.untracked);
          selectedFile = matched ?? filteredFiles[0] ?? result.files[0] ?? null;
          if (selectedFile) {
            void loadFileDiff(oid, selectedFile, Math.max(result.generation, opened.generation));
          } else {
            fileDiff = null;
            fileDiffLoading = false;
          }
        } catch (error) {
          if (cancelled || token !== detailToken || opened.summary.path !== repo || stash.oid !== oid) return;
          detailError = normalizeError(error).message;
          detail = null;
          fileDiff = null;
          fileDiffLoading = false;
        } finally {
          if (!cancelled && token === detailToken) detailLoading = false;
        }
      })();

      return () => {
        cancelled = true;
      };
    });
  });

  let handledBranchPromptSerial = 0;
  $effect(() => {
    const serial = branchPromptSerial;
    if (!serial || serial === handledBranchPromptSerial) return;
    handledBranchPromptSerial = serial;
    untrack(() => {
      void openBranchModal();
    });
  });

  function selectFile(file: StashFileChange) {
    selectedFile = file;
    void loadFileDiff(stash.oid, file, Math.max(detail?.generation ?? 0, opened.generation));
  }

  function clearFileSearch() {
    fileQuery = "";
    search?.focus();
  }

  function searchKey(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape" && fileQuery) {
      event.preventDefault();
      event.stopPropagation();
      clearFileSearch();
      return;
    }
    if (!filteredFiles.length || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const index = event.key === "ArrowUp" ? filteredFiles.length - 1 : 0;
    const file = filteredFiles[index];
    if (file.path !== selectedFile?.path || file.untracked !== selectedFile.untracked) selectFile(file);
    fileList?.querySelectorAll<HTMLButtonElement>("[data-stash-inline-file]")[index]?.focus();
  }

  function stepFile(event: KeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (filteredFiles.length === 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowDown") nextIndex = Math.min(filteredFiles.length - 1, index + 1);
    else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = filteredFiles.length - 1;
    if (nextIndex < 0 || nextIndex === index) return;
    event.preventDefault();
    const target = filteredFiles[nextIndex];
    if (!target) return;
    selectFile(target);
    const listEl = (event.currentTarget as HTMLElement | null)?.closest("[data-stash-inline-file-list]");
    listEl?.querySelectorAll<HTMLButtonElement>("[data-stash-inline-file]")[nextIndex]?.focus();
  }

  function loadMoreFileDiff() {
    if (!selectedFile || !fileDiff || fileDiffLoading) return;
    const nextOffset = fileDiff.offset + fileDiff.lines.length;
    if (nextOffset >= fileDiff.totalLines) return;
    void loadFileDiff(stash.oid, selectedFile, fileDiff.generation, nextOffset);
  }

  function retryFileDiff() {
    if (!selectedFile) return;
    void loadFileDiff(stash.oid, selectedFile, detail?.generation ?? opened.generation, 0);
  }

  async function withBusy(action: () => Promise<void>) {
    if (actionDisabled) return;
    busy = true;
    const report = onWriting;
    report?.(true);
    try {
      await action();
    } finally {
      busy = false;
      report?.(false);
    }
  }

  function applyCurrentStash() {
    const repo = opened.summary.path;
    const oid = stash.oid;
    const generation = opened.generation;
    void withBusy(async () => {
      try {
        const result = await api.applyStash(repo, oid, generation, nextId());
        if (opened.summary.path !== repo) return;
        appliedResult = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
      } catch (error) {
        const failure = normalizeError(error);
        errorText = failure.message;
        onFailure(failure);
      }
    });
  }

  function popCurrentStash() {
    const repo = opened.summary.path;
    const oid = stash.oid;
    const generation = opened.generation;
    void withBusy(async () => {
      try {
        const result = await api.popStash(repo, oid, generation, nextId());
        if (opened.summary.path !== repo) return;
        appliedResult = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
        onStashChanged?.();
        if (!result.kept && !result.conflicted) {
          onClose?.();
        }
      } catch (error) {
        const failure = normalizeError(error);
        errorText = failure.message;
        onFailure(failure);
      }
    });
  }

  async function openBranchModal() {
    if (actionDisabled) return;
    branchPrompt = { name: "", error: null };
    await tick();
    branchInput?.focus();
  }

  function submitBranchFromStash() {
    const prompt = branchPrompt;
    if (!prompt || busy || disabled) return;
    const name = prompt.name.trim();
    if (!name) {
      branchPrompt = { ...prompt, error: "请先填写合法的分支名称。" };
      return;
    }
    const repo = opened.summary.path;
    const oid = stash.oid;
    const generation = opened.generation;
    void withBusy(async () => {
      try {
        const result = await api.stashBranch(repo, oid, name, generation, nextId());
        if (opened.summary.path !== repo) return;
        branchPrompt = null;
        branchResult = result;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(result.note);
        onStashChanged?.();
        if (!result.kept && !result.conflicted) {
          onClose?.();
        }
      } catch (error) {
        const failure = normalizeError(error);
        if (branchPrompt) {
          branchPrompt = { ...branchPrompt, error: failure.message };
        } else {
          errorText = failure.message;
        }
        onFailure(failure);
      }
    });
  }

  function deleteCurrentStash() {
    const repo = opened.summary.path;
    const oid = stash.oid;
    const generation = opened.generation;
    void withBusy(async () => {
      try {
        const result = await api.deleteStash(repo, oid, true, generation, nextId());
        if (opened.summary.path !== repo) return;
        confirmDelete = false;
        errorText = null;
        onSnapshot(result.snapshot);
        onNotice(`已删除储藏 ${shortOid(oid)}。`);
        onStashChanged?.();
        onClose?.();
      } catch (error) {
        const failure = normalizeError(error);
        confirmDelete = false;
        errorText = failure.message;
        onFailure(failure);
      }
    });
  }

  async function requestRestoreFile(file: StashFileChange) {
    if (actionDisabled || restoreLoading || !canRestoreStashFile) return;
    const repo = opened.summary.path;
    const oid = stash.oid;
    const token = ++restoreToken;
    restoreLoading = true;
    try {
      const result = await readStash(
        (gen) => api.stashRestoreFilePreview(repo, oid, file.path, file.untracked, gen, nextId()),
        detail?.generation ?? opened.generation,
        () => alive && token === restoreToken && opened.summary.path === repo && stash.oid === oid,
        onGeneration,
      );
      if (!alive || token !== restoreToken || opened.summary.path !== repo || stash.oid !== oid) return;
      if (result.generation > opened.generation) onGeneration(result.generation);
      const extended = result as StashRestoreFilePreview & { blockedReason?: string | null };
      restorePrompt = {
        file,
        preview: extended,
        blockedReason: extended.blockedReason ?? null,
        error: null,
      };
    } catch (error) {
      if (!alive || token !== restoreToken || opened.summary.path !== repo) return;
      const failure = normalizeError(error);
      if (
        failure.code === "git_operation_active" ||
        failure.code === "restore_conflicted" ||
        failure.code === "unmerged" ||
        failure.code === "restore_unsupported_entry"
      ) {
        restorePrompt = {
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
      if (token === restoreToken) restoreLoading = false;
    }
  }

  function confirmRestoreFile() {
    const prompt = restorePrompt;
    if (!prompt || prompt.blockedReason || !prompt.preview || busy || disabled) return;
    const repo = opened.summary.path;
    const oid = stash.oid;
    const startGen = prompt.preview.generation;
    if (opened.generation > startGen) {
      restorePrompt = { ...prompt, blockedReason: STASH_PREVIEW_STALE };
      return;
    }
    void withBusy(async () => {
      try {
        const result = await api.stashRestoreFile(repo, oid, prompt.file.path, prompt.file.untracked, startGen, nextId());
        if (opened.summary.path !== repo) return;
        restorePrompt = null;
        errorText = null;
        if (result.generation > opened.generation) onGeneration(result.generation);
        onSnapshot(result.snapshot);
        onNotice(result.note || `已从储藏 ${shortOid(oid)} 恢复 ${prompt.file.path} 到工作区（原储藏记录已保留）。`);
      } catch (error) {
        const failure = normalizeError(error);
        if (restorePrompt && restorePrompt.file.path === prompt.file.path) {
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

  async function copyText(text: string, label = "相对路径") {
    try {
      await navigator.clipboard.writeText(text);
      onNotice(`已复制${label}`);
    } catch {
      onFailure({ code: "clipboard", message: `无法写入剪贴板，请手动复制${label}。` });
    }
  }

  function openFileContextMenu(file: StashFileChange, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const entries: ContextMenuEntry[] = [
      {
        id: "stash-inline-restore-file",
        label: "恢复此文件到工作区…",
        icon: "rotate-ccw",
        disabledReason: !canRestoreStashFile ? REMOTE_UPGRADE_HINT : actionDisabledReason,
        run: () => void requestRestoreFile(file),
      },
      { separator: true },
      {
        id: "stash-inline-copy-path",
        label: "复制相对路径",
        icon: "copy",
        run: () => void copyText(file.path),
      },
    ];
    fileMenuReturnFocus = trigger;
    fileMenu = {
      x: point.x,
      y: point.y,
      entries,
      label: `${splitPath(file.path).name} 的操作`,
    };
  }

  let deleteNotes = $derived<ConfirmNote[]>([
    { tone: "warn", text: "删除后这条储藏记录将从储藏列表中永久移除，无法直接恢复。" },
    { tone: "info", text: "当前工作区与暂存区内容不会被修改。" },
  ]);

  let restoreNotes = $derived.by<ConfirmNote[]>(() => {
    const preview = restorePrompt?.preview;
    if (!preview) return [];
    const notes: ConfirmNote[] = [];
    if (restorePrompt?.blockedReason) notes.push({ tone: "warn", text: restorePrompt.blockedReason });
    if (preview.action === "delete") {
      notes.push({ tone: "warn", text: "恢复这个删除操作会移除工作区中的文件，无法自动撤销。" });
    } else if (preview.willOverwriteWorktree || preview.worktreeDirty) {
      notes.push({ tone: "warn", text: preview.worktreeDirty
        ? "当前文件有未提交的改动，恢复会覆盖这些内容，无法自动撤销。"
        : "当前工作区已有同名文件，恢复会覆盖文件内容。" });
    }
    if (preview.stagedDirty) {
      notes.push({ tone: "info", text: "只更新工作区，保留暂存区中的改动。" });
    }
    notes.push({ tone: "ok", text: "原储藏记录保持不变，不会被删除。" });
    return notes;
  });
</script>

<section class="stash-inline" aria-label="储藏差异预览" data-stash-inline-view={stash.oid}>
  <header class="stash-inline-header" data-stash-inline-header>
    <div class="stash-inline-title-block">
      <span class="stash-inline-icon" aria-hidden="true">
        <Icon name="archive" size={16} />
      </span>
      <div class="stash-inline-copy">
        <div class="stash-inline-heading">
          <strong class="truncate" title={stash.message || "未命名储藏"}>{stash.message || "未命名储藏"}</strong>
          <span class="stash-inline-oid">{shortOid(stash.oid)}</span>
        </div>
        <div class="stash-inline-meta">
          <span title={formatAuthoredAt(stash.committedAt)}>{relativeTime(stash.committedAt)}</span>
          {#if detail}
            <span aria-hidden="true">·</span>
            <span>{totals.count} 个文件</span>
            {#if totals.hasStats}
              <span class="stash-inline-totals" aria-label={`新增 ${totals.additions} 行，删除 ${totals.deletions} 行`}>
                <span class="add">+{totals.additions}</span>
                <span class="del">−{totals.deletions}</span>
              </span>
            {/if}
          {/if}
        </div>
      </div>
    </div>

    <div class="stash-inline-actions">
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-stash-inline-apply
        disabled={actionDisabled}
        title={actionDisabledReason ?? "将储藏改动应用到当前工作区（保留储藏记录）"}
        onclick={applyCurrentStash}
      >
        <Icon name="download" size={13} />应用
      </button>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        data-stash-inline-pop
        disabled={actionDisabled}
        title={actionDisabledReason ?? "将储藏改动应用到当前工作区并移除此储藏（冲突时自动保留）"}
        onclick={popCurrentStash}
      >
        应用并移除
      </button>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        data-stash-inline-branch
        disabled={actionDisabled}
        title={actionDisabledReason ?? "基于此储藏新建分支并应用改动"}
        onclick={() => void openBranchModal()}
      >
        <Icon name="branch" size={13} />建分支…
      </button>
      {#if onExportStashPatch}
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-stash-inline-export
          aria-label="导出补丁"
          disabled={actionDisabled || !canExportStashPatch}
          title={!canExportStashPatch ? REMOTE_UPGRADE_HINT : actionDisabledReason ?? "导出为 .patch 补丁文件"}
          onclick={() => onExportStashPatch?.(stash)}
        >
          <Icon name="file" size={14} /><span>导出补丁</span>
        </button>
      {/if}
      <button
        type="button"
        class="btn btn-danger-soft btn-sm"
        data-stash-inline-delete
        aria-label="删除储藏…"
        disabled={actionDisabled}
        title={actionDisabledReason ?? "删除这条储藏记录（需要确认）"}
        onclick={() => (confirmDelete = true)}
      >
        <Icon name="trash" size={14} /><span>删除…</span>
      </button>
      {#if onClose}
        <button
          type="button"
          class="icon-btn sm"
          data-stash-inline-close
          disabled={busy}
          aria-label="关闭储藏预览"
          title="关闭储藏预览并返回主视图"
          onclick={onClose}
        >
          <Icon name="x" size={14} />
        </button>
      {/if}
    </div>
  </header>

  {#if errorText}
    <div class="stash-inline-banner">
      <div class="callout error" role="alert">
        <Icon name="alert-circle" size={15} />
        <span>{errorText}</span>
      </div>
    </div>
  {/if}

  {#if appliedResult}
    <div class="stash-inline-banner">
      <div class={`callout ${appliedResult.conflicted ? "warn" : "info"}`} role="status">
        <Icon name={appliedResult.conflicted ? "alert" : "check-circle"} size={15} />
        <span class="stash-inline-banner-text">{appliedResult.note}</span>
        {#if appliedResult.conflicted && onOpenChanges}
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            onclick={() => onOpenChanges?.(appliedResult?.conflictPaths[0] ?? "")}
          >
            去处理冲突
          </button>
        {/if}
      </div>
    </div>
  {/if}

  {#if branchResult}
    <div class="stash-inline-banner">
      <div class={`callout ${branchResult.conflicted ? "warn" : "info"}`} role="status">
        <Icon name={branchResult.conflicted ? "alert" : "check-circle"} size={15} />
        <span class="stash-inline-banner-text">{branchResult.note}</span>
      </div>
    </div>
  {/if}

  {#if detailLoading && !detail}
    <div class="stash-inline-state" role="status">
      <span class="spinner" aria-hidden="true"></span>
      <span>正在读取储藏文件清单…</span>
    </div>
  {:else if detailError}
    <div class="stash-inline-state">
      <div class="callout error" role="alert">
        <Icon name="alert-circle" size={15} />
        <span>{detailError}</span>
      </div>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        disabled={disabled}
        title={disabled ? BUSY_REASON : "重新读取储藏详情"}
        onclick={refreshDetail}
      >
        <Icon name="refresh" size={13} />重新读取
      </button>
    </div>
  {:else if !detail || detail.files.length === 0}
    <div class="stash-inline-state">
      <Icon name="archive" size={20} />
      <span>这条储藏记录不包含可预览的文件改动。</span>
    </div>
  {:else}
    <div class="stash-inline-body" data-stash-inline-body>
      <aside class="stash-inline-files" aria-label="储藏包含的文件" data-stash-inline-files>
        <div class="stash-inline-files-head">
          <div class="field sm">
            <Icon name="search" size={13} />
            <input
              type="search"
              data-stash-search
              bind:this={search}
              onkeydown={searchKey}
              aria-label="筛选储藏文件"
              placeholder="筛选文件…"
              autocomplete="off"
              spellcheck="false"
              bind:value={fileQuery}
            />
            {#if fileQuery}
              <button
                type="button"
                class="field-clear"
                aria-label="清除筛选"
                title="清除筛选"
                onclick={clearFileSearch}
              >
                <Icon name="x" size={12} />
              </button>
            {/if}
          </div>
        </div>

        {#if filteredFiles.length === 0}
          <div class="stash-inline-files-empty">
            <span>没有匹配的文件</span>
            <button type="button" class="btn btn-ghost btn-sm" onclick={clearFileSearch}>
              清除筛选
            </button>
          </div>
        {:else}
          <div class="stash-inline-file-list" bind:this={fileList} role="list" data-stash-inline-file-list>
            {#each filteredFiles as file, index (`${file.untracked ? "u" : "t"}:${file.path}`)}
              {@const mark = stashStatusMark(file)}
              {@const parts = splitPath(file.path)}
              {@const isSelected = selectedFile?.path === file.path && selectedFile?.untracked === file.untracked}
              <div role="listitem" class="stash-inline-file-item">
                <button
                  type="button"
                  class="stash-inline-file"
                  class:active={isSelected}
                  aria-current={isSelected ? "true" : undefined}
                  data-stash-inline-file={file.path}
                  title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}
                  onclick={() => selectFile(file)}
                  onkeydown={(event) => {
                    if (isContextKey(event)) {
                      event.preventDefault();
                      openFileContextMenu(file, pointFor(event.currentTarget), event.currentTarget);
                      return;
                    }
                    stepFile(event, index);
                  }}
                  oncontextmenu={(event) => {
                    event.preventDefault();
                    openFileContextMenu(file, { x: event.clientX, y: event.clientY }, event.currentTarget);
                  }}
                >
                  <span class={`st ${mark.tone}`} title={mark.label} aria-label={mark.label}>{mark.letter}</span>
                  <span class="stash-inline-file-copy">
                    <span class="stash-inline-file-name truncate">{parts.name}</span>
                    {#if parts.dir}
                      <span class="stash-inline-file-dir truncate">{parts.dir}</span>
                    {/if}
                  </span>
                  <LineCounts
                    stat={file.binary
                      ? { additions: null, deletions: null, oldSize: file.oldSize, newSize: file.newSize }
                      : file.additions != null || file.deletions != null
                        ? { additions: file.additions ?? 0, deletions: file.deletions ?? 0 }
                        : null}
                    hideBinary={true}
                  />
                </button>
              </div>
            {/each}
          </div>
        {/if}
        {#if selectedFile && filteredFiles.some((item) => item.path === selectedFile?.path && item.untracked === selectedFile.untracked)}
          {@const file = selectedFile}
          <div class="stash-file-action">
            <button type="button" class="btn btn-secondary btn-sm" data-stash-inline-restore
              disabled={actionDisabled || restoreLoading || !canRestoreStashFile}
              title={!canRestoreStashFile ? REMOTE_UPGRADE_HINT : actionDisabledReason ?? `预览恢复 ${file.path} 到工作区的影响`}
              onclick={() => void requestRestoreFile(file)}>
              <Icon name="rotate-ccw" size={13} />
              恢复当前文件…
            </button>
          </div>
        {/if}
      </aside>

      <div class="stash-inline-diff" data-stash-inline-diff>
        <DiffView
          readingKey={`stash-inline:${opened.summary.path}:${stash.oid}`}
          {onGeneration}
          selection={selectedFile ? { path: selectedFile.path, side: "unstaged" } : null}
          diff={fileDiff}
          error={fileDiffError}
          loading={fileDiffLoading}
          disabled={actionDisabled}
          readOnly={true}
          readOnlyLabel="储藏差异"
          onCopyText={(text, what) => void copyText(text, what)}
          contextDisabledReason={!supportsDiffOptions ? REMOTE_UPGRADE_HINT : null}
          fileNav={previewFileNav}
          onHunkNav={reportHunk}
          fileCount={detail.files.length}
          onStageHunk={() => {}}
          onLoadMore={loadMoreFileDiff}
          onRetry={retryFileDiff}
        />
      </div>
    </div>
  {/if}
</section>

{#if confirmDelete}
  <ConfirmDialog
    title="删除这条储藏记录？"
    titleId="stash-inline-delete-title"
    icon="trash"
    tone="danger"
    message="确认后将移除以下储藏记录："
    targets={[
      {
        icon: "archive",
        name: stash.message || "未命名储藏",
        detail: `${shortOid(stash.oid)} · ${formatAuthoredAt(stash.committedAt)}`,
      },
    ]}
    targetsLabel="将删除的储藏记录"
    notes={deleteNotes}
    confirmLabel="确认删除"
    confirmIcon="trash"
    {busy}
    onConfirm={deleteCurrentStash}
    onCancel={() => {
      if (!busy) confirmDelete = false;
    }}
  />
{/if}

{#if branchPrompt}
  <Modal
    title="从储藏新建分支"
    titleId="stash-inline-branch-title"
    icon="branch"
    size="sm"
    locked={busy}
    onClose={() => {
      if (!busy) branchPrompt = null;
    }}
  >
    <form
      class="stash-branch-form"
      onsubmit={(event) => {
        event.preventDefault();
        submitBranchFromStash();
      }}
    >
      <p class="stash-branch-desc">
        基于储藏 <code>{shortOid(stash.oid)}</code> 的原始提交创建新分支并检出，同时应用该储藏改动（若无冲突将移除此储藏）。
      </p>
      <label class="stash-branch-label" for="stash-inline-branch-name">新分支名称</label>
      <input
        id="stash-inline-branch-name"
        class="input"
        type="text"
        placeholder="例如：feature/from-stash"
        autocomplete="off"
        spellcheck="false"
        disabled={busy}
        title={busy ? BUSY_REASON : "输入新分支名称"}
        bind:this={branchInput}
        bind:value={branchPrompt.name}
      />
      {#if branchPrompt.error}
        <div class="callout error" role="alert">
          <Icon name="alert-circle" size={14} />
          <span>{branchPrompt.error}</span>
        </div>
      {/if}
    </form>
    {#snippet footer()}
      <span class="spacer"></span>
      <button
        type="button"
        class="btn btn-secondary"
        disabled={busy}
        title={busy ? BUSY_REASON : "取消新建分支"}
        onclick={() => (branchPrompt = null)}
      >
        取消
      </button>
      <button
        type="button"
        class="btn btn-primary"
        disabled={actionDisabled}
        title={actionDisabledReason ?? "创建分支并应用储藏"}
        onclick={submitBranchFromStash}
      >
        {#if busy}<span class="spinner"></span>{/if}创建并应用
      </button>
    {/snippet}
  </Modal>
{/if}

{#if restorePrompt}
  <ConfirmDialog
    title="从储藏恢复单个文件到工作区"
    titleId="stash-inline-restore-file-title"
    icon="rotate-ccw"
    tone={restorePrompt.preview?.action === "delete" || restorePrompt.preview?.willOverwriteWorktree || restorePrompt.preview?.worktreeDirty ? "danger" : "default"}
    message={restorePrompt.preview?.note ?? restorePrompt.blockedReason ?? "确认将此文件恢复到当前工作区？"}
    targets={[
      {
        icon: "file",
        name: restorePrompt.file.path,
        detail: `来自储藏 ${shortOid(stash.oid)}`,
      },
    ]}
    targetsLabel="将恢复的文件"
    notes={restoreNotes}
    confirmLabel={restorePrompt.preview?.action === "delete" ? "删除工作区文件" : "恢复到工作区"}
    confirmIcon="rotate-ccw"
    confirmBlocked={restorePrompt.blockedReason ?? (disabled && !busy ? BUSY_REASON : null)}
    error={restorePrompt.error}
    {busy}
    onConfirm={confirmRestoreFile}
    onCancel={() => {
      if (!busy) restorePrompt = null;
    }}
  />
{/if}

{#if fileMenu}
  <ContextMenu
    request={fileMenu}
    returnFocus={fileMenuReturnFocus}
    onClose={() => {
      fileMenu = null;
      fileMenuReturnFocus = null;
    }}
  />
{/if}

<style>
  .stash-inline {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    background: var(--surface);
    color: var(--fg);
    container: stash / inline-size;
  }

  .stash-inline-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-12);
    padding: var(--space-10) var(--space-16);
    background: var(--surface-2);
    border-bottom: 1px solid var(--border);
    flex: none;
    flex-wrap: wrap;
  }

  .stash-inline-title-block {
    display: flex;
    align-items: center;
    gap: var(--space-10);
    min-width: 0;
    flex: 1 1 160px;
  }

  .stash-inline-icon {
    display: grid;
    place-items: center;
    width: var(--control-h-30);
    height: var(--control-h-30);
    border-radius: var(--radius);
    background: var(--accent-soft);
    color: var(--accent-text);
    flex: none;
  }

  .stash-inline-copy {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
    flex: 1 1 auto;
  }

  .stash-inline-heading {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }
  .stash-inline-heading strong {
    font-size: var(--text-base);
    font-weight: var(--weight-semibold);
  }

  .stash-inline-oid {
    flex: none;
    padding: var(--space-2) var(--space-6);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }

  .stash-inline-meta {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    font-variant-numeric: tabular-nums;
  }

  .stash-inline-totals {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    font-family: var(--mono);
    font-weight: var(--weight-semibold);
  }
  .stash-inline-totals .add {
    color: var(--add-fg);
  }
  .stash-inline-totals .del {
    color: var(--del-fg);
  }

  .stash-inline-actions {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    flex-wrap: wrap;
    flex: none;
  }

  .stash-inline-banner {
    padding: var(--space-8) var(--space-16) 0;
    flex: none;
  }
  .stash-inline-banner-text {
    flex: 1 1 auto;
    min-width: 0;
  }

  .stash-inline-state {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-12);
    padding: var(--space-24);
    color: var(--fg-muted);
    font-size: var(--text-sm);
    text-align: center;
  }

  .stash-inline-body {
    flex: 1 1 auto;
    min-height: 0;
    display: grid;
    grid-template-columns: clamp(184px, 27%, 302px) minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
  }

  .stash-inline-files {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-list);
    border-right: 1px solid var(--border);
  }

  .stash-inline-files-head {
    padding: var(--space-8);
    border-bottom: 1px solid var(--border);
    flex: none;
  }

  .stash-inline-files-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-20) var(--space-12);
    color: var(--fg-subtle);
    font-size: var(--text-xs);
  }

  .stash-inline-file-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .stash-inline-file-item {
    display: flex;
    min-width: 0;
  }

  .stash-inline-file {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    width: 100%;
    min-height: var(--control-h-30);
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-sm);
    color: var(--fg);
    text-align: left;
    transition: var(--transition-colors);
  }
  .stash-inline-file:hover {
    background: var(--hover);
  }
  .stash-inline-file.active {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .stash-inline-file:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .stash-inline-file-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1 1 auto;
  }
  .stash-inline-file-name {
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
  }
  .stash-inline-file-dir {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
  }

  .stash-file-action {
    flex: none;
    padding: var(--space-8);
    border-top: 1px solid var(--border);
  }
  .stash-file-action .btn {
    width: 100%;
  }
  @container stash (max-width: 780px) {
    .stash-inline-header {
      padding: var(--space-8) var(--space-10);
      gap: var(--space-8);
    }
    .stash-inline-title-block { gap: var(--space-6); }
    .stash-inline-actions { gap: var(--space-4); }
    .stash-inline-actions [data-stash-inline-export],
    .stash-inline-actions [data-stash-inline-delete] {
      width: var(--control-h-28);
      padding-inline: 0;
    }
    [data-stash-inline-export] span, [data-stash-inline-delete] span { display: none; }
    .stash-inline-file { gap: var(--space-4); padding-inline: var(--space-6); }
  }

  .stash-inline-diff {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }

  .stash-branch-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-10);
  }
  .stash-branch-desc {
    margin: 0;
    font-size: var(--text-sm);
    color: var(--fg-muted);
    line-height: var(--leading-normal);
  }
  .stash-branch-label {
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    color: var(--fg);
  }
</style>
