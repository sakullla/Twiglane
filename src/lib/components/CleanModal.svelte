<script module lang="ts">
  /** 判断已勾选的待清理路径是否命中未保存编辑器草稿（含未跟踪目录的后代文件）。 */
  export function findCleanDraftConflicts(selectedPaths: string[], drafts: string[]): string[] {
    if (selectedPaths.length === 0 || drafts.length === 0) return [];
    const normalized = selectedPaths.map((item) => item.replace(/\/+$/, ""));
    return drafts.filter((draft) =>
      normalized.some((target) => draft === target || draft.startsWith(`${target}/`)),
    );
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import * as apiModule from "../api";
  import { normalizeError } from "../errors";
  import type { CleanPreview, CleanResult, OpenedRepository } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  const { api } = apiModule;

  /**
   * 预览式清理未跟踪文件（R4）：
   * - 打开即执行只读 dry-run 预览，默认不包含未跟踪目录与已忽略文件；
   * - 支持切换选项实时重读、关键词筛选、逐项勾选排除与全选/反选；
   * - 预览失败时如实报错并提供重试，绝不伪装为空；
   * - 拦截命中未保存编辑器草稿的路径；
   * - 显式声明永久删除不可从 Git 历史或储藏恢复，仅精确清理已勾选路径。
   */
  interface Props {
    opened: OpenedRepository;
    disabled: boolean;
    /** 当前仓库存在未保存编辑器草稿的相对路径列表。 */
    draftPaths?: string[];
    nextId: () => number;
    onClose: () => void;
    onDone: (result: CleanResult) => void;
    onGeneration?: (generation: number) => void;
    returnFocus?: HTMLElement | null;
  }

  let {
    opened,
    disabled,
    draftPaths = [],
    nextId,
    onClose,
    onDone,
    onGeneration,
    returnFocus = null,
  }: Props = $props();

  let includeDirectories = $state(false);
  let includeIgnored = $state(false);
  let query = $state("");
  let preview = $state<CleanPreview | null>(null);
  let loading = $state(false);
  let previewError = $state<string | null>(null);
  let working = $state(false);
  let failure = $state<string | null>(null);
  let notice = $state<string | null>(null);
  /** 用户显式取消勾选的路径集合：切换选项重读预览时保留已有排除，新出现条目默认勾选。 */
  let excluded = $state<Set<string>>(new Set());

  let seenGeneration = 0;
  let previewSerial = 0;

  function supportsClean(path: string): boolean {
    const check = (apiModule as { remoteHasCapability?: (key: string, capability: string) => boolean }).remoteHasCapability;
    if (typeof check !== "function") return true;
    return check(path, "cleanPreview") && check(path, "cleanUntracked");
  }

  let canClean = $derived(supportsClean(opened.summary.path));

  function noteGeneration(generation: number | undefined) {
    if (generation === undefined || generation <= seenGeneration) return;
    seenGeneration = generation;
    onGeneration?.(generation);
  }

  function currentGeneration(): number {
    return Math.max(opened.generation, seenGeneration);
  }

  let entries = $derived(preview?.entries ?? []);
  let filteredEntries = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => entry.path.toLowerCase().includes(q));
  });
  let selectedPaths = $derived(entries.filter((entry) => !excluded.has(entry.path)).map((entry) => entry.path));
  let conflictingDrafts = $derived(findCleanDraftConflicts(selectedPaths, draftPaths));
  let draftConflictSet = $derived.by(() => {
    const set = new Set<string>();
    for (const path of selectedPaths) {
      if (findCleanDraftConflicts([path], draftPaths).length > 0) set.add(path);
    }
    return set;
  });

  let blocked = $derived(disabled || loading || working);
  let submitDisabledReason = $derived.by((): string | null => {
    if (!canClean) return "当前 SSH 远端组件版本过旧，请先升级远端组件";
    if (disabled || working) return BUSY_REASON;
    if (loading) return "正在读取待清理预览";
    if (previewError) return "预览读取失败，请先重试预览";
    if (!preview || entries.length === 0) return "当前没有可清理的未跟踪文件";
    if (selectedPaths.length === 0) return "请至少勾选一项要清理的文件或目录";
    if (conflictingDrafts.length > 0) return "已勾选路径命中未保存编辑器草稿，请先保存、关闭或取消勾选";
    return null;
  });

  async function loadPreview(retried = false) {
    if (!canClean) return;
    const path = opened.summary.path;
    const dirFlag = includeDirectories;
    const ignFlag = includeIgnored;
    const serial = ++previewSerial;
    loading = true;
    previewError = null;
    failure = null;
    try {
      const next = await api.cleanPreview(path, dirFlag, ignFlag, currentGeneration(), nextId());
      if (serial !== previewSerial || opened.summary.path !== path) return;
      preview = next;
      noteGeneration(next.generation);
      // 保留仍在列表中的排除项，移除已经不在列表中的旧排除记录。
      const valid = new Set(next.entries.map((entry) => entry.path));
      const keptExcluded = new Set<string>();
      for (const item of excluded) {
        if (valid.has(item)) keptExcluded.add(item);
      }
      excluded = keptExcluded;
    } catch (error) {
      if (serial !== previewSerial || opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if ((normalized.code === "stale" || normalized.code === "stale_state") && !retried) {
        loading = false;
        await loadPreview(true);
        return;
      }
      preview = null;
      previewError = normalized.message;
    } finally {
      if (serial === previewSerial) loading = false;
    }
  }

  function togglePath(path: string, checked: boolean) {
    const next = new Set(excluded);
    if (checked) next.delete(path);
    else next.add(path);
    excluded = next;
    failure = null;
  }

  function selectAllVisible() {
    const next = new Set(excluded);
    for (const entry of filteredEntries) next.delete(entry.path);
    excluded = next;
    failure = null;
  }

  function invertVisible() {
    const next = new Set(excluded);
    for (const entry of filteredEntries) {
      if (next.has(entry.path)) next.delete(entry.path);
      else next.add(entry.path);
    }
    excluded = next;
    failure = null;
  }

  function clearVisible() {
    const next = new Set(excluded);
    for (const entry of filteredEntries) next.add(entry.path);
    excluded = next;
    failure = null;
  }

  function onOptionChange(kind: "directories" | "ignored", checked: boolean) {
    if (working) return;
    if (kind === "directories") includeDirectories = checked;
    else includeIgnored = checked;
    notice = null;
    void loadPreview();
  }

  async function executeClean() {
    const checked = preview;
    if (!checked || submitDisabledReason || selectedPaths.length === 0) return;
    const path = opened.summary.path;
    if (opened.generation > checked.generation) {
      notice = "仓库在预览后已发生变化，本次未删除任何文件。已重新读取预览，请核对后再确认。";
      await loadPreview();
      return;
    }
    working = true;
    failure = null;
    notice = null;
    let shouldReload = false;
    try {
      const result = await api.cleanUntracked(
        path,
        selectedPaths,
        includeDirectories,
        includeIgnored,
        checked.generation,
        nextId(),
      );
      if (opened.summary.path !== path) return;
      noteGeneration(result.generation);
      onDone(result);
    } catch (error) {
      if (opened.summary.path !== path) return;
      const normalized = normalizeError(error);
      noteGeneration(normalized.generation);
      if (normalized.code === "stale" || normalized.code === "stale_state") {
        shouldReload = true;
        notice = "仓库在预览后已发生变化，本次未删除任何文件。已重新读取预览，请核对后再确认。";
      } else {
        failure = normalized.message;
      }
    } finally {
      working = false;
    }
    if (shouldReload) {
      await loadPreview();
    }
  }

  onMount(() => {
    void loadPreview();
  });
</script>

<Modal
  title="清理未跟踪文件"
  titleId="clean-modal-title"
  icon="eraser"
  size="lg"
  task="clean"
  description="先预览将被清理的未跟踪文件与目录，取消勾选需要保留的文件后再执行永久删除。"
  locked={working}
  lockedAction="清理"
  {returnFocus}
  {onClose}
>
  {#if !canClean}
    <div class="callout warn" role="alert" data-clean-unsupported>
      <Icon name="alert" size={15} />
      <span>当前 SSH 远端组件版本过旧，缺少预览式清理未跟踪文件能力，请先升级远端组件。</span>
    </div>
  {:else}
    <div class="clean-controls">
      <div class="clean-toggles">
        <label class="clean-toggle">
          <input
            type="checkbox"
            class="checkbox"
            data-clean-directories
            checked={includeDirectories}
            disabled={working}
            title={working ? BUSY_REASON : "是否将未跟踪目录一并纳入预览与清理"}
            onchange={(event) => onOptionChange("directories", event.currentTarget.checked)}
          />
          <span>包含未跟踪目录（<code>-d</code>）</span>
        </label>
        <label class="clean-toggle">
          <input
            type="checkbox"
            class="checkbox"
            data-clean-ignored
            checked={includeIgnored}
            disabled={working}
            title={working ? BUSY_REASON : "是否将 .gitignore 忽略的文件一并纳入预览与清理"}
            onchange={(event) => onOptionChange("ignored", event.currentTarget.checked)}
          />
          <span>包含已忽略文件（<code>.gitignore</code> 匹配）</span>
        </label>
      </div>

      <div class="clean-filter-bar">
        <input
          class="input clean-filter-input"
          type="search"
          aria-label="筛选待清理路径"
          placeholder="按路径关键词筛选（例如 .env、dist）…"
          data-autofocus
          data-clean-filter
          disabled={working}
          title={working ? BUSY_REASON : "按路径关键词筛选待清理项"}
          bind:value={query}
        />
        <div class="clean-bulk-actions">
          <button type="button" class="btn btn-ghost btn-xs" disabled={blocked || filteredEntries.length === 0} title={blocked ? BUSY_REASON : filteredEntries.length === 0 ? "没有可勾选的筛选结果" : "勾选当前筛选显示的全部条目"} onclick={selectAllVisible}>全选</button>
          <button type="button" class="btn btn-ghost btn-xs" disabled={blocked || filteredEntries.length === 0} title={blocked ? BUSY_REASON : filteredEntries.length === 0 ? "没有可反选的筛选结果" : "反选当前筛选显示的条目"} onclick={invertVisible}>反选</button>
          <button type="button" class="btn btn-ghost btn-xs" disabled={blocked || filteredEntries.length === 0} title={blocked ? BUSY_REASON : filteredEntries.length === 0 ? "没有可清空的筛选结果" : "取消勾选当前筛选显示的全部条目"} onclick={clearVisible}>清空选择</button>
        </div>
      </div>
    </div>

    {#if loading && !preview}
      <p class="clean-loading" role="status"><span class="spinner"></span>正在预览可清理的未跟踪文件…</p>
    {:else if previewError}
      <div class="callout error" role="alert" data-clean-preview-error>
        <Icon name="alert-circle" size={15} />
        <div class="clean-error-body">
          <span>预览读取失败：{previewError}</span>
          <button type="button" class="btn btn-secondary btn-xs" disabled={loading || working} title={loading || working ? BUSY_REASON : "重新读取待清理预览"} onclick={() => void loadPreview()}>
            <Icon name="refresh" size={12} />重试预览
          </button>
        </div>
      </div>
    {:else if preview}
      <div class="clean-summary-bar" data-clean-summary>
        <span>
          {#if loading}
            <span class="spinner"></span>正在刷新预览…
          {:else}
            共预览 <strong>{entries.length}</strong> 项，已勾选 <strong>{selectedPaths.length}</strong> 项
            {#if query.trim()}（筛选显示 {filteredEntries.length} 项）{/if}
          {/if}
        </span>
        <span class="clean-safe-hint">不触碰已跟踪文件，自动跳过嵌套 Git 仓库</span>
      </div>

      {#if preview.truncated}
        <div class="callout info" role="status">
          <Icon name="info" size={14} />
          <span>当前仅展示前 {preview.entries.length} 项（共检测到 {preview.totalCount} 项），清理后再重新预览可继续处理剩余项。</span>
        </div>
      {/if}

      {#if entries.length === 0}
        <div class="clean-empty" data-clean-empty>
          <Icon name="check-circle" size={18} />
          <p>当前选项下没有可清理的未跟踪文件。</p>
        </div>
      {:else if filteredEntries.length === 0}
        <div class="clean-empty">
          <p>没有匹配「{query.trim()}」的待清理路径。</p>
        </div>
      {:else}
        <ul class="clean-list" aria-label="待清理路径列表" data-clean-list>
          {#each filteredEntries as entry (entry.path)}
            {@const checked = !excluded.has(entry.path)}
            {@const hasDraft = draftConflictSet.has(entry.path)}
            <li class="clean-row" class:unchecked={!checked} class:has-draft={hasDraft} data-clean-entry={entry.path}>
              <label class="clean-row-label">
                <input
                  type="checkbox"
                  class="checkbox"
                  {checked}
                  disabled={working}
                  title={working ? BUSY_REASON : checked ? `取消勾选以保留 ${entry.path}` : `勾选以纳入永久删除：${entry.path}`}
                  onchange={(event) => togglePath(entry.path, event.currentTarget.checked)}
                />
                <Icon name={entry.isDir ? "folder" : "file"} size={14} />
                <code class="clean-path truncate" title={entry.path}>{entry.path}</code>
                <span class="clean-badges">
                  {#if entry.isDir}<span class="clean-pill dir">目录</span>{/if}
                  {#if entry.ignored}<span class="clean-pill ignored">已忽略</span>{/if}
                  {#if hasDraft}<span class="clean-pill draft">未保存草稿</span>{/if}
                </span>
              </label>
            </li>
          {/each}
        </ul>
      {/if}

      {#if conflictingDrafts.length > 0}
        <div class="callout warn" role="alert" data-clean-draft-conflicts>
          <Icon name="alert" size={15} />
          <div class="clean-draft-body">
            <strong>检测到未保存的编辑器草稿，已阻止清理：</strong>
            <p>请先保存或关闭以下草稿，或在上方列表中取消勾选对应路径后再执行删除。</p>
            <ul class="clean-draft-list" aria-label="冲突草稿路径">
              {#each conflictingDrafts as draft (draft)}
                <li><code>{draft}</code></li>
              {/each}
            </ul>
          </div>
        </div>
      {/if}

      <div class="clean-danger-note" role="note" data-clean-permanent-warning>
        <Icon name="alert" size={15} />
        <span>永久删除声明：已勾选的未跟踪文件与目录将被直接永久删除，<strong>无法从 Git 历史或临时保存（Stash）中恢复</strong>。取消不会删除任何文件。</span>
      </div>
    {/if}
  {/if}

  {#if notice && !failure}
    <div class="callout info" role="status" data-clean-notice>
      <Icon name="info" size={15} />
      <span>{notice}</span>
    </div>
  {/if}
  {#if failure}
    <div class="callout error" role="alert" data-clean-error>
      <Icon name="alert-circle" size={15} />
      <span>{failure}</span>
    </div>
  {/if}

  {#snippet footer()}
    <button
      type="button"
      class="btn btn-ghost"
      disabled={blocked || !canClean}
      title={disabled ? BUSY_REASON : "按当前选项重新预览"}
      onclick={() => void loadPreview()}
    >
      <Icon name="refresh" size={14} />重新预览
    </button>
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" disabled={working} title={working ? BUSY_REASON : "取消且不删除任何文件"} onclick={onClose}>取消</button>
    <button
      type="button"
      class="btn btn-danger"
      data-clean-submit
      disabled={Boolean(submitDisabledReason)}
      title={submitDisabledReason ?? `永久删除已勾选的 ${selectedPaths.length} 项`}
      onclick={() => void executeClean()}
    >
      {#if working}<span class="spinner"></span>{:else}<Icon name="trash" size={14} />{/if}
      永久删除 {selectedPaths.length} 项
    </button>
  {/snippet}
</Modal>

<style>
  .clean-controls {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    margin-bottom: var(--space-8);
  }
  .clean-toggles {
    display: flex;
    align-items: center;
    gap: var(--space-16);
    flex-wrap: wrap;
  }
  .clean-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    font-size: var(--text-sm);
    color: var(--fg);
    cursor: pointer;
  }
  .clean-toggle code {
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .clean-filter-bar {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex-wrap: wrap;
  }
  .clean-filter-input {
    flex: 1;
    min-width: 180px;
    height: var(--control-height-sm);
    font-size: var(--text-xs);
  }
  .clean-bulk-actions {
    display: flex;
    align-items: center;
    gap: var(--space-4);
  }
  .clean-summary-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    flex-wrap: wrap;
    margin-bottom: var(--space-6);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .clean-safe-hint {
    color: var(--fg-subtle);
  }
  .clean-list {
    margin: 0 0 var(--space-8);
    padding: 0;
    list-style: none;
    max-height: 250px;
    overflow: auto;
    border-radius: var(--radius);
    box-shadow: inset 0 0 0 1px var(--border);
    background: var(--surface);
  }
  .clean-row + .clean-row {
    border-top: 1px solid var(--border);
  }
  .clean-row.unchecked {
    background: var(--surface-2);
    color: var(--fg-dimmed);
  }
  .clean-row.has-draft {
    background: var(--warning-soft);
  }
  .clean-row-label {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-8);
    cursor: pointer;
    min-width: 0;
  }
  .clean-path {
    flex: 1;
    min-width: 0;
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .clean-badges {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    flex-shrink: 0;
  }
  .clean-pill {
    display: inline-flex;
    align-items: center;
    padding: 0 var(--space-6);
    border-radius: var(--radius-xs);
    font-size: var(--text-xs);
    line-height: 18px;
    font-weight: var(--weight-medium);
  }
  .clean-pill.dir {
    background: var(--info-soft);
    color: var(--info-text);
  }
  .clean-pill.ignored {
    background: var(--surface-3);
    color: var(--fg-muted);
  }
  .clean-pill.draft {
    background: var(--danger-soft);
    color: var(--danger-text);
  }
  .clean-loading,
  .clean-empty {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-8);
    margin: 0 0 var(--space-8);
    padding: var(--space-24);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--fg-subtle);
    font-size: var(--text-sm);
  }
  .clean-empty p {
    margin: 0;
  }
  .clean-error-body,
  .clean-draft-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    align-items: flex-start;
    min-width: 0;
  }
  .clean-draft-body p {
    margin: 0;
    font-size: var(--text-xs);
  }
  .clean-draft-list {
    margin: 0;
    padding-left: var(--space-16);
    font-family: var(--mono);
    font-size: var(--text-xs);
  }
  .clean-danger-note {
    display: flex;
    align-items: flex-start;
    gap: var(--space-8);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius);
    background: var(--danger-soft);
    color: var(--danger-text);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }
</style>
