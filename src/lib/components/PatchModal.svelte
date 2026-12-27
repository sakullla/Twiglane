<script lang="ts">
  import { untrack } from "svelte";
  import * as apiModule from "../api";
  import { normalizeError } from "../errors";
  import { shortOid } from "../history";
  import type {
    OpenedRepository,
    PatchApplyMode,
    PatchApplyPreview,
    PatchApplyResult,
    PatchExportResult,
    PatchExportSource,
    StatusSnapshot,
  } from "../types";
  import { BUSY_REASON, formatBytes } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  const { api, pickPatchFile, savePatchFile } = apiModule;
  const REMOTE_UPGRADE_HINT = "远端组件版本过旧，请升级后使用";

  function supportsStashExportPatch(path: string): boolean {
    try {
      const check = (apiModule as { remoteHasFeature?: (key: string, feature: string) => boolean }).remoteHasFeature;
      return typeof check === "function" ? check(path, "stash_export_patch") : true;
    } catch {
      return true;
    }
  }

  /** 弹窗导出入口来源：兼容 PatchExportSource，并在储藏来源上允许附带可选展示说明。 */
  type PatchModalExportSource =
    | PatchExportSource
    | { kind: "stash"; oid: string; message?: string };

  /**
   * 补丁（Patch）导出与应用弹窗（R7 / R4）：
   * - 导出：支持工作区全部改动/已选路径/仅已暂存改动、单提交/连续提交、以及储藏记录导出为 .patch 文件；
   * - 应用：支持选择本机 .patch/.diff 文件或直接粘贴补丁文本；应用前必须先经只读预检，
   *   支持仅应用工作区、更新暂存区或允许三方合并回退，冲突时引导进入冲突解决。
   */
  interface Props {
    opened: OpenedRepository;
    initialTab?: "export" | "apply";
    initialExportSource?: PatchModalExportSource | null;
    disabled: boolean;
    nextId: () => number;
    onClose: () => void;
    onSnapshot?: (snapshot: StatusSnapshot) => void;
    onGeneration?: (generation: number) => void;
    onNotice?: (message: string) => void;
    onFailure?: (error: unknown) => void;
    onOpenMerge?: () => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    initialTab = "apply",
    initialExportSource = null,
    disabled,
    nextId,
    onClose,
    onSnapshot,
    onGeneration,
    onNotice,
    onFailure,
    onOpenMerge,
    returnFocus = null,
  }: Props = $props();

  type PatchTab = "export" | "apply";

  let tab = $state<PatchTab>(untrack(() => initialTab));
  let working = $state(false);
  let seenGeneration = 0;

  /* ---------- 导出状态 ---------- */
  let exportKind = $state<"worktree" | "commits" | "stash">(
    untrack(() =>
      initialExportSource?.kind === "commits"
        ? "commits"
        : initialExportSource?.kind === "stash"
          ? "stash"
          : "worktree",
    ),
  );
  let exportPaths = $state<string[]>(
    untrack(() => (initialExportSource?.kind === "worktree" && initialExportSource.paths ? [...initialExportSource.paths] : [])),
  );
  let exportStagedOnly = $state(
    untrack(() => (initialExportSource?.kind === "worktree" ? Boolean(initialExportSource.stagedOnly) : false)),
  );
  let exportCommitOids = $state<string[]>(
    untrack(() => (initialExportSource?.kind === "commits" ? [...initialExportSource.oids] : [])),
  );
  let exportStashOid = $state<string>(
    untrack(() => (initialExportSource?.kind === "stash" ? initialExportSource.oid : "")),
  );
  let exportStashMessage = $state<string>(
    untrack(() =>
      initialExportSource?.kind === "stash" && "message" in initialExportSource && initialExportSource.message
        ? initialExportSource.message
        : "",
    ),
  );
  let exported = $state<PatchExportResult | null>(null);
  let exportError = $state<string | null>(null);
  let exportNotice = $state<string | null>(null);

  /* ---------- 应用状态 ---------- */
  let patchText = $state("");
  let loadedFilePath = $state<string | null>(null);
  let preview = $state<PatchApplyPreview | null>(null);
  let previewing = $state(false);
  let previewError = $state<string | null>(null);
  let applyMode = $state<PatchApplyMode>("worktree");
  let applyResult = $state<PatchApplyResult | null>(null);
  let applyError = $state<string | null>(null);
  let applyNotice = $state<string | null>(null);

  let blocked = $derived(disabled || working || previewing);
  let canExportStash = $derived(supportsStashExportPatch(opened.summary.path));
  let stashExportUnsupported = $derived(exportKind === "stash" && !canExportStash);
  let exportBlockedReason = $derived(
    stashExportUnsupported ? REMOTE_UPGRADE_HINT : blocked ? BUSY_REASON : undefined,
  );

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  function buildExportSource(): PatchExportSource {
    if (exportKind === "stash" && exportStashOid) {
      return { kind: "stash", oid: exportStashOid };
    }
    if (exportKind === "commits" && exportCommitOids.length > 0) {
      return { kind: "commits", oids: exportCommitOids };
    }
    return {
      kind: "worktree",
      ...(exportPaths.length > 0 ? { paths: exportPaths } : {}),
      ...(exportStagedOnly ? { stagedOnly: true } : {}),
    };
  }

  function defaultExportFileName(): string {
    if (exportKind === "stash" && exportStashOid) {
      return `stash-${shortOid(exportStashOid)}.patch`;
    }
    if (exportKind === "commits" && exportCommitOids.length === 1) {
      return `${shortOid(exportCommitOids[0])}.patch`;
    }
    if (exportKind === "commits" && exportCommitOids.length > 1) {
      return `${shortOid(exportCommitOids[0])}-${exportCommitOids.length}commits.patch`;
    }
    return "changes.patch";
  }

  async function runExport(destPath: string | null, retried = false) {
    if (stashExportUnsupported) return;
    const repo = opened.summary.path;
    working = true;
    exportError = null;
    exportNotice = null;
    try {
      const result = await api.exportPatch(repo, buildExportSource(), destPath, currentGeneration(), nextId());
      if (opened.summary.path !== repo) return;
      exported = result;
      noteGeneration(result.generation);
      if (destPath) {
        exportNotice = result.note || `已导出补丁至 ${destPath}（${result.fileCount} 个文件，${formatBytes(result.byteLen)}）。`;
        onNotice?.(exportNotice);
      }
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if ((normalized.code === "stale" || normalized.code === "stale_state") && !retried) {
        working = false;
        await runExport(destPath, true);
        return;
      }
      exportError = normalized.message;
      onFailure?.(normalized);
    } finally {
      working = false;
    }
  }

  async function saveExportToFile() {
    if (blocked || stashExportUnsupported) return;
    try {
      const dest = await savePatchFile(defaultExportFileName());
      if (!dest) return;
      await runExport(dest);
    } catch (error) {
      exportError = normalizeError(error).message;
    }
  }

  async function copyExportedPatch() {
    if (!exported?.patchText) return;
    try {
      await navigator.clipboard.writeText(exported.patchText);
      exportNotice = "已复制补丁文本到剪贴板。";
      onNotice?.(exportNotice);
    } catch {
      exportError = "无法写入剪贴板，请手动复制或保存为文件。";
    }
  }

  async function loadPatchFromFile() {
    if (blocked) return;
    applyError = null;
    previewError = null;
    applyNotice = null;
    try {
      const selected = await pickPatchFile();
      if (!selected) return;
      const loaded = await api.readPatchFile(selected);
      loadedFilePath = loaded.path;
      patchText = loaded.content;
      preview = null;
      applyResult = null;
      await runApplyPreview();
    } catch (error) {
      const normalized = normalizeError(error);
      previewError = normalized.message;
      preview = null;
    }
  }

  async function runApplyPreview(retried = false) {
    const text = patchText;
    if (!text.trim()) {
      preview = null;
      previewError = "请先选择补丁文件或粘贴补丁内容。";
      return;
    }
    const repo = opened.summary.path;
    previewing = true;
    previewError = null;
    applyError = null;
    applyResult = null;
    try {
      const next = await api.applyPatchPreview(repo, text, currentGeneration(), nextId());
      if (opened.summary.path !== repo) return;
      preview = next;
      noteGeneration(next.generation);
      // 自动选择最合适的可用应用模式，避免默认落在不可用项上。
      if (applyMode === "worktree" && !next.canApplyClean) {
        if (next.canApplyThreeWay) applyMode = "three-way";
      } else if (applyMode === "index" && !next.canApplyIndex) {
        applyMode = next.canApplyClean ? "worktree" : next.canApplyThreeWay ? "three-way" : "worktree";
      }
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if ((normalized.code === "stale" || normalized.code === "stale_state") && !retried) {
        previewing = false;
        await runApplyPreview(true);
        return;
      }
      preview = null;
      previewError = normalized.message;
    } finally {
      previewing = false;
    }
  }

  let selectedModeAllowed = $derived.by(() => {
    if (!preview) return false;
    if (applyMode === "worktree") return preview.canApplyClean;
    if (applyMode === "index") return preview.canApplyIndex;
    return preview.canApplyThreeWay || preview.canApplyClean;
  });

  async function confirmApply() {
    const checked = preview;
    if (!checked || !selectedModeAllowed || blocked) return;
    const repo = opened.summary.path;
    working = true;
    applyError = null;
    applyNotice = null;
    let reloadPreview = false;
    try {
      const result = await api.applyPatch(repo, patchText, applyMode, checked.generation, nextId());
      if (opened.summary.path !== repo) return;
      applyResult = result;
      noteGeneration(result.generation);
      onSnapshot?.(result.snapshot);
      if (result.hasConflicts) {
        applyNotice = result.note || `补丁已通过三方合并应用，存在 ${result.conflictPaths.length} 个冲突文件，请进入冲突解决。`;
      } else {
        applyNotice = result.note || `已应用补丁（影响 ${result.appliedFiles.length} 个文件）。`;
        onNotice?.(applyNotice);
      }
    } catch (error) {
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" || normalized.code === "stale_state") {
        preview = null;
        reloadPreview = true;
        applyNotice = "仓库在预检后发生变化，本次未应用补丁。已按最新状态重新预检，请核对后再应用。";
      } else {
        applyError = normalized.message;
        onFailure?.(normalized);
      }
    } finally {
      working = false;
    }
    if (reloadPreview) {
      await runApplyPreview();
    }
  }
</script>

<Modal
  title="补丁导出与应用"
  titleId="patch-modal-title"
  icon="file-diff"
  size="xl"
  task="patch"
  description="导出标准 .patch 补丁，或预检后应用本机补丁文件与文本；不修改原提交历史。"
  locked={working}
  lockedAction="补丁操作"
  {returnFocus}
  {onClose}
>
  <div class="patch-shell">
    <div class="segmented patch-tabs" role="tablist" aria-label="补丁操作类型">
      <button
        type="button"
        role="tab"
        aria-selected={tab === "export"}
        title={working ? BUSY_REASON : "导出工作区或提交补丁"}
        disabled={working}
        onclick={() => (tab = "export")}
      >
        <Icon name="download" size={13} />导出补丁
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "apply"}
        title={working ? BUSY_REASON : "预检并应用本机补丁或文本"}
        disabled={working}
        onclick={() => (tab = "apply")}
      >
        <Icon name="upload" size={13} />应用补丁
      </button>
    </div>

    {#if tab === "export"}
      <div class="patch-pane" role="tabpanel" aria-label="导出补丁" data-patch-panel="export">
        <div class="modal-section-card patch-export-card">
          <div class="patch-source-bar">
            {#if exportStashOid}
              <div class="segmented" role="group" aria-label="导出范围">
                <button
                  type="button"
                  aria-pressed={exportKind === "stash"}
                  title={blocked ? BUSY_REASON : "导出所选临时保存记录的补丁"}
                  disabled={blocked}
                  onclick={() => {
                    exportKind = "stash";
                    exported = null;
                    exportError = null;
                  }}
                >
                  临时保存（{shortOid(exportStashOid)}）
                </button>
                <button
                  type="button"
                  aria-pressed={exportKind === "worktree"}
                  title={blocked ? BUSY_REASON : "导出当前工作区未提交改动"}
                  disabled={blocked}
                  onclick={() => {
                    exportKind = "worktree";
                    exported = null;
                    exportError = null;
                  }}
                >
                  工作区改动
                </button>
              </div>
            {:else if exportCommitOids.length > 0}
              <div class="segmented" role="group" aria-label="导出范围">
                <button
                  type="button"
                  aria-pressed={exportKind === "commits"}
                  title={blocked ? BUSY_REASON : "导出所选提交的补丁（git format-patch）"}
                  disabled={blocked}
                  onclick={() => {
                    exportKind = "commits";
                    exported = null;
                  }}
                >
                  所选提交（{exportCommitOids.length}）
                </button>
                <button
                  type="button"
                  aria-pressed={exportKind === "worktree"}
                  title={blocked ? BUSY_REASON : "导出当前工作区未提交改动"}
                  disabled={blocked}
                  onclick={() => {
                    exportKind = "worktree";
                    exported = null;
                  }}
                >
                  工作区改动
                </button>
              </div>
            {/if}

            {#if exportKind === "worktree"}
              {#if exportPaths.length > 0}
                <span class="patch-range" data-patch-export-paths>
                  已限定 {exportPaths.length} 个文件
                  <button
                    type="button"
                    class="patch-chip-clear"
                    aria-label="改为导出全部工作区改动"
                    onclick={() => {
                      exportPaths = [];
                      exported = null;
                    }}
                  >
                    <Icon name="x" size={11} />
                  </button>
                </span>
              {:else}
                <span class="hint">范围：当前工作区全部改动</span>
              {/if}
              <label class="switch" title={blocked ? BUSY_REASON : "仅导出已暂存的改动（git diff --staged）"}>
                <input
                  type="checkbox"
                  bind:checked={exportStagedOnly}
                  title={blocked ? BUSY_REASON : "仅导出已暂存的改动（git diff --staged）"}
                  disabled={blocked}
                  onchange={() => (exported = null)}
                />
                <span>仅导出已暂存改动</span>
              </label>
            {:else if exportKind === "stash"}
              <span class="hint" data-patch-export-stash title={exportStashOid}>
                将导出临时保存补丁：
                <code>{shortOid(exportStashOid)}</code>{#if exportStashMessage} · {exportStashMessage}{/if}
              </span>
            {:else}
              <span class="hint" title="使用标准补丁格式（git format-patch）导出所选提交">
                将导出以下提交的补丁：
                <code>{exportCommitOids.map((oid) => shortOid(oid)).join(", ")}</code>
              </span>
            {/if}
          </div>

          {#if stashExportUnsupported}
            <div class="callout warn" role="status" data-patch-stash-unsupported>
              <Icon name="alert" size={15} />
              <span>{REMOTE_UPGRADE_HINT}（缺少储藏导出补丁能力）。</span>
            </div>
          {/if}

          <div class="patch-export-actions">
            <button
              type="button"
              class="btn btn-secondary"
              title={exportBlockedReason ?? "生成只读补丁文本预览"}
              disabled={blocked || stashExportUnsupported}
              onclick={() => void runExport(null)}
            >
              {#if working}<span class="spinner"></span>{:else}<Icon name="eye" size={14} />{/if}
              生成补丁预览
            </button>
            <button
              type="button"
              class="btn btn-primary"
              title={exportBlockedReason ?? "选择保存路径并导出为 .patch 文件"}
              disabled={blocked || stashExportUnsupported}
              onclick={() => void saveExportToFile()}
            >
              <Icon name="download" size={14} />导出为 .patch 文件…
            </button>
            {#if exported?.patchText}
              <button type="button" class="btn btn-ghost" onclick={() => void copyExportedPatch()}>
                <Icon name="copy" size={14} />复制补丁文本
              </button>
            {/if}
          </div>
        </div>

        {#if exportNotice}
          <div class="callout ok" role="status">
            <Icon name="check-circle" size={15} />
            <span>{exportNotice}</span>
          </div>
        {/if}
        {#if exported?.untrackedCount && exported.untrackedCount > 0}
          <div class="callout info" role="status" data-patch-untracked-note>
            <Icon name="info" size={15} />
            <span>已包含 {exported.untrackedCount} 个储藏中的未跟踪文件</span>
          </div>
        {/if}
        {#if exportError}
          <div class="callout error" role="alert">
            <Icon name="alert-circle" size={15} />
            <span>{exportError}</span>
          </div>
        {/if}

        {#if exported}
          <div class="modal-section-card" data-patch-export-preview>
            <div class="patch-preview-head">
              <span class="modal-section-title">补丁预览</span>
              <span class="spacer"></span>
              <span class="mono">{exported.fileCount} 个文件 · {formatBytes(exported.byteLen)}</span>
            </div>
            <pre class="patch-code">{exported.patchText}</pre>
          </div>
        {/if}
      </div>
    {:else}
      <div class="patch-pane" role="tabpanel" aria-label="应用补丁" data-patch-panel="apply">
        <div class="patch-input-tools">
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            title={blocked ? BUSY_REASON : "从本机选择 .patch 或 .diff 补丁文件"}
            disabled={blocked}
            onclick={() => void loadPatchFromFile()}
          >
            <Icon name="folder-open" size={13} />选择 .patch / .diff 文件…
          </button>
          {#if loadedFilePath}
            <span class="patch-file-path truncate mono" title={loadedFilePath}>{loadedFilePath}</span>
          {:else}
            <span class="hint">或直接在下方粘贴补丁文本</span>
          {/if}
          <span class="spacer"></span>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            title={blocked ? BUSY_REASON : !patchText.trim() ? "请先选择补丁文件或粘贴补丁内容" : "只读预检补丁受影响文件与可行模式"}
            disabled={blocked || !patchText.trim()}
            onclick={() => void runApplyPreview()}
          >
            {#if previewing}<span class="spinner"></span>{:else}<Icon name="check-circle" size={13} />{/if}
            预检补丁
          </button>
        </div>

        <textarea
          class="patch-textarea"
          aria-label="补丁内容"
          placeholder="在此粘贴 .patch / .diff 内容，或点击上方按钮从本机读取…"
          spellcheck="false"
          title={working ? BUSY_REASON : undefined}
          disabled={working}
          value={patchText}
          oninput={(event) => {
            patchText = (event.currentTarget as HTMLTextAreaElement).value;
            preview = null;
            previewError = null;
            applyResult = null;
          }}
        ></textarea>

        {#if previewError}
          <div class="callout error" role="alert" data-patch-preview-error>
            <Icon name="alert-circle" size={15} />
            <span>{previewError}</span>
          </div>
        {/if}

        {#if preview}
          <section class="modal-section-card" aria-label="补丁预检结果" data-patch-apply-preview>
            <div class="patch-check-head">
              <strong>预检结果</strong>
              <span
                class={`${preview.canApplyClean ? "patch-check-ok" : "chip"} ${preview.canApplyClean ? "" : preview.canApplyThreeWay ? "warn" : "danger"}`}
                title={!preview.canApplyClean && preview.canApplyThreeWay ? "可切换为三方合并回退（git apply --3way）" : undefined}
              >
                {preview.canApplyClean ? "可干净应用" : preview.canApplyThreeWay ? "存在冲突（可尝试三方合并）" : "预检未通过"}
              </span>
              <span class="spacer"></span>
              <span class="patch-stats mono">
                <span>{preview.files.length} 个文件</span>
                {#if preview.additions > 0}<span class="add">+{preview.additions}</span>{/if}
                {#if preview.deletions > 0}<span class="del">−{preview.deletions}</span>{/if}
              </span>
            </div>
            {#if preview.note}
              <p class="patch-check-note">{preview.note}</p>
            {/if}
            {#if preview.errorDetail}
              <pre class="patch-error-detail">{preview.errorDetail}</pre>
            {/if}
            {#if preview.files.length > 0}
              <ul class="patch-file-list" aria-label="补丁涉及的文件">
                {#each preview.files as file (file.path)}
                  <li>
                    <span class="mono truncate" title={file.path}>{file.path}</span>
                    <span class="patch-stats mono">
                      {#if file.binary}
                        <span class="hint">二进制</span>
                      {:else}
                        {#if (file.additions ?? 0) > 0}<span class="add">+{file.additions}</span>{/if}
                        {#if (file.deletions ?? 0) > 0}<span class="del">−{file.deletions}</span>{/if}
                      {/if}
                    </span>
                  </li>
                {/each}
              </ul>
            {/if}

            <div class="modal-choice-grid patch-modes" role="radiogroup" aria-label="应用模式">
              <button
                type="button"
                role="radio"
                class="modal-choice-card patch-mode-btn"
                aria-checked={applyMode === "worktree"}
                disabled={working || !preview.canApplyClean}
                title={preview.canApplyClean ? "将补丁改动应用到工作区文件" : "补丁无法干净应用到工作区，可改用三方合并回退（--3way）或先核对改动"}
                onclick={() => (applyMode = "worktree")}
              >
                <div class="modal-choice-head"><strong>仅应用到工作区</strong></div>
                <span class="modal-choice-desc">不改动暂存区</span>
              </button>
              <button
                type="button"
                role="radio"
                class="modal-choice-card patch-mode-btn"
                aria-checked={applyMode === "index"}
                disabled={working || !preview.canApplyIndex}
                title={preview.canApplyIndex ? "同步更新工作区与暂存区（git apply --index）" : "当前状态无法直接更新暂存区"}
                onclick={() => (applyMode = "index")}
              >
                <div class="modal-choice-head"><strong>应用并更新暂存区</strong></div>
                <span class="modal-choice-desc">同时写入工作区与暂存区</span>
              </button>
              <button
                type="button"
                role="radio"
                class="modal-choice-card patch-mode-btn"
                aria-checked={applyMode === "three-way"}
                disabled={working || (!preview.canApplyThreeWay && !preview.canApplyClean)}
                title="无法干净应用时回退三方合并（git apply --3way），冲突将进入冲突解决流程"
                onclick={() => (applyMode = "three-way")}
              >
                <div class="modal-choice-head"><strong>允许三方合并回退</strong></div>
                <span class="modal-choice-desc">遇冲突时引导解决</span>
              </button>
            </div>
          </section>
        {/if}

        {#if applyNotice}
          <div class={`callout ${applyResult?.hasConflicts ? "warn" : "ok"}`} role="status" data-patch-apply-result>
            <Icon name={applyResult?.hasConflicts ? "alert" : "check-circle"} size={15} />
            <div class="callout-body">
              <p>{applyNotice}</p>
              {#if applyResult?.hasConflicts && applyResult.conflictPaths.length > 0}
                <p class="mono">冲突文件：{applyResult.conflictPaths.join("、")}</p>
                {#if onOpenMerge}
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    onclick={() => {
                      onClose();
                      onOpenMerge?.();
                    }}
                  >
                    <Icon name="merge" size={13} />进入冲突解决
                  </button>
                {/if}
              {/if}
            </div>
          </div>
        {/if}
        {#if applyError}
          <div class="callout error" role="alert">
            <Icon name="alert-circle" size={15} />
            <span>{applyError}</span>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#snippet footer()}
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" title={working ? BUSY_REASON : undefined} disabled={working} onclick={onClose}>关闭</button>
    {#if tab === "apply"}
      <button
        type="button"
        class={`btn ${applyResult?.hasConflicts && onOpenMerge ? "btn-secondary" : "btn-primary"}`}
        data-patch-apply-submit
        title={disabled
          ? BUSY_REASON
          : !preview
            ? "请先点击「预检补丁」核对受影响文件"
            : !selectedModeAllowed
              ? "当前应用模式预检未通过，请切换为三方合并回退或检查补丁内容"
              : undefined}
        disabled={blocked || !preview || !selectedModeAllowed}
        onclick={() => void confirmApply()}
      >
        {#if working}<span class="spinner"></span>{:else}<Icon name="check" size={14} />{/if}
        确认应用补丁
      </button>
    {/if}
  {/snippet}
</Modal>

<style>
  .patch-shell {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    max-height: min(68vh, 580px);
    overflow: auto;
  }
  .patch-tabs {
    align-self: flex-start;
  }
  .patch-pane {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    min-width: 0;
  }
  .patch-source-bar,
  .patch-export-actions,
  .patch-input-tools {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
  }
  .patch-range {
    display: inline-flex;
    align-items: center;
    font-size: var(--text-sm);
  }
  .patch-check-ok {
    color: var(--fg-muted);
  }
  .patch-chip-clear {
    display: inline-flex;
    align-items: center;
    margin-left: var(--space-4);
    border: 0;
    background: transparent;
    color: inherit;
    cursor: pointer;
    padding: 0;
  }
  .patch-file-path {
    max-width: 360px;
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .patch-textarea {
    width: 100%;
    min-height: 140px;
    max-height: 240px;
    padding: var(--space-8) var(--space-12);
    border: 1px solid var(--control-border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--fg);
    font-family: var(--mono);
    font-size: var(--code-font-size);
    line-height: var(--leading-normal);
    resize: vertical;
  }
  .patch-textarea:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }
  .patch-preview-head,
  .patch-check-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .patch-check-head strong {
    color: var(--fg);
    font-size: var(--text-sm);
  }
  .patch-check-note {
    margin: 0;
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .patch-error-detail,
  .patch-code {
    margin: 0;
    max-height: 220px;
    overflow: auto;
    padding: var(--space-8);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-family: var(--mono);
    font-size: var(--code-font-size);
    color: var(--fg);
    white-space: pre;
  }
  .patch-error-detail {
    color: var(--danger-text);
  }
  .patch-file-list {
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 150px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .patch-file-list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    font-size: var(--text-xs);
    color: var(--fg);
  }
  .patch-stats {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .patch-stats .add {
    color: var(--add-fg);
  }
  .patch-stats .del {
    color: var(--del-fg);
  }
  .patch-modes {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .patch-mode-btn {
    padding: var(--space-8) var(--space-12);
    gap: var(--space-2);
  }
  @media (max-width: 780px) {
    .patch-modes {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
