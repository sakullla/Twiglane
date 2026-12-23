<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { commitFileLabel, shortOid } from "../history";
  import { appendDiffPage, splitPath, statusMark } from "../ui";
  import type { TrackingPreview } from "../change-request-preview";
  import type { DiffResponse, OpenedRepository } from "../types";
  import DiffView from "./DiffView.svelte";
  import Icon from "./Icon.svelte";

  let { opened, preview, nextId, onRefresh, disabled }: {
    opened: OpenedRepository;
    preview: TrackingPreview;
    nextId: () => number;
    onRefresh: () => void;
    disabled: boolean;
  } = $props();

  let branch = $derived(opened.snapshot.branch);
  let selected = $state("");
  let diff = $state.raw<DiffResponse | null>(null);
  let error = $state<string | null>(null);
  let loading = $state(false);
  let diffPanel = $state<HTMLElement | null>(null);
  let selectedFile = $derived(preview.files.find((file) => file.path === selected) ?? null);
  let serial = 0;
  onDestroy(() => { serial++; });

  function closeDiff() {
    serial++;
    selected = "";
    diff = null;
    error = null;
    loading = false;
  }

  async function load(path: string, previous: DiffResponse | null = null) {
    const ticket = ++serial;
    const root = opened.summary.path;
    const { generation, baseOid, sourceOid } = preview;
    const offset = previous ? previous.lines.length + previous.offset : 0;
    selected = path;
    diff = previous;
    error = null;
    loading = true;
    try {
      // 窄窗口里文件列表通常在可视区底部，打开文件后将差异带入视口。
      if (!previous) {
        await tick();
        if (ticket !== serial) return;
        diffPanel?.scrollIntoView?.({ block: "nearest" });
      }
      const page = await api.compareFileDiff(root, baseOid, sourceOid, path, generation, nextId(), offset, 400);
      if (ticket !== serial || root !== opened.summary.path) return;
      if (page.generation !== generation || page.path !== path || page.offset !== offset ||
          (previous && (page.snapshot !== previous.snapshot || page.totalLines !== previous.totalLines))) {
        throw new Error("差异版本已变化，请重新读取预览。");
      }
      diff = previous ? appendDiffPage(previous, page) : page;
    } catch (failure) {
      if (ticket === serial) error = normalizeError(failure).message;
    } finally {
      if (ticket === serial) loading = false;
    }
  }
</script>

<section class="cr-preview" aria-label="远程跟踪分支差异">
  <div class="cr-preview-head">
    <div class="cr-range">
      <strong class="cr-range-title">净改动 · {preview.filesTotal} 个文件</strong>
      <span class="cr-range-refs">
        <code title={preview.baseOid}>共同祖先 {shortOid(preview.baseOid)}</code>
        <span class="cr-range-sep" aria-hidden="true">→</span>
        <code title={preview.sourceOid}>来源 {shortOid(preview.sourceOid)}</code>
      </span>
      <button
        class="btn btn-ghost btn-sm cr-refresh"
        type="button"
        {disabled}
        onclick={onRefresh}
        title="重新读取本机的远程跟踪引用，不会访问网络"
      >
        <Icon name="refresh" size={12} />刷新预览
      </button>
    </div>
    <p class="cr-preview-note">
      根据仓库内的远程跟踪分支计算，未推送内容不计入。
      {#if branch.remoteCheckedAtMs && branch.upstream && preview.source === "refs/remotes/" + branch.upstream}
        上游上次核对于 {new Date(branch.remoteCheckedAtMs).toLocaleString()}。{#if branch.remoteCheckStale}<span class="cr-preview-warn">缓存已过期。</span>{/if}
      {:else}
        未核对远程最新状态。
      {/if}
      {#if branch.headOid && branch.headOid !== preview.sourceOid}
        <span class="cr-preview-warn">本地 HEAD 与来源不同。</span>
      {/if}
      如需最新结果，请先获取更新。
    </p>
    {#if preview.files.length < preview.filesTotal}
      <p class="cr-preview-note">文件清单已截断，仅显示前 {preview.files.length} 项。</p>
    {/if}
    {#if preview.commits.length < preview.incoming}
      <p class="cr-preview-note">共 {preview.incoming} 个提交，仅显示最近 {preview.commits.length} 个。</p>
    {/if}
  </div>

  {#if preview.files.length}
    <div class="cr-file-list">
      {#each preview.files as file (file.path)}
        {@const label = commitFileLabel(file.status)}
        {@const mark = statusMark(label)}
        {@const parts = splitPath(file.path)}
        {@const fullPath = file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}
        <button
          type="button"
          class="cr-file-row"
          aria-pressed={selected === file.path}
          {disabled}
          title={disabled ? "请先完成当前操作" : `${label} · ${fullPath}`}
          onclick={() => void load(file.path)}
        >
          <span class={`st ${mark.tone}`} aria-hidden="true">{mark.letter}</span>
          <span class="sr-only">{label}</span>
          <span class="cr-file-main">
            <span class="cr-file-name">{parts.name}</span>
            {#if file.originalPath}
              <span class="cr-file-dir"><bdi>{file.originalPath} → {parts.dir || file.path}</bdi></span>
            {:else if parts.dir}
              <span class="cr-file-dir"><bdi>{parts.dir}</bdi></span>
            {/if}
          </span>
          <span class="cr-file-chevron" aria-hidden="true"><Icon name="chevron-right" size={12} /></span>
        </button>
      {/each}
    </div>
  {/if}

  {#if selected}
    <div class="cr-diff-wrap" bind:this={diffPanel}>
      <div class="cr-diff-head">
        {#if selectedFile}
          {@const selectedLabel = commitFileLabel(selectedFile.status)}
          {@const selectedMark = statusMark(selectedLabel)}
          <span class={`st ${selectedMark.tone}`} title={selectedLabel} aria-hidden="true">{selectedMark.letter}</span>
        {/if}
        <code class="cr-diff-path truncate" title={selected}>{selected}</code>
        <button
          type="button"
          class="btn btn-ghost btn-sm cr-diff-close"
          aria-label="收起差异预览"
          title="收起差异预览"
          onclick={closeDiff}
        >
          <Icon name="x" size={12} />收起
        </button>
      </div>
      {#if diff?.binary}<p class="cr-diff-note">二进制文件无法显示逐行文本差异。</p>{/if}
      {#if diff?.truncated}<p class="cr-diff-note">差异超出预览上限，以下只显示部分内容。</p>{/if}
      <div class="cr-diff">
        <DiffView
          readingKey={JSON.stringify(["change-request", opened.summary.path, preview.baseOid, preview.sourceOid, selected])}
          selection={{ path: selected, side: "unstaged" }}
          {diff} {error} {loading} {disabled} readOnly readOnlyLabel="远程净差异"
          onStageHunk={() => {}}
          onRetry={() => void load(selected)}
          onLoadMore={() => { if (diff && !loading) void load(selected, diff); }}
        />
      </div>
    </div>
  {/if}
</section>

<style>
  .cr-preview {
    min-width: 0;
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-lg);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
    overflow: hidden;
  }
  .cr-preview-head {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    padding: var(--space-10) var(--space-12);
    min-width: 0;
  }
  .cr-range {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-6) var(--space-8);
    min-width: 0;
  }
  .cr-range-title {
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
    font-variant-numeric: tabular-nums;
    color: var(--fg);
  }
  .cr-range-refs {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-4);
    padding: var(--space-2) var(--space-8);
    border-radius: var(--radius-pill);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    min-width: 0;
  }
  .cr-range-refs code {
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .cr-range-sep {
    color: var(--fg-subtle);
  }
  .cr-refresh {
    margin-left: auto;
    height: var(--control-h-24);
    padding: 0 var(--space-8);
    font-size: var(--text-xs);
  }
  .cr-preview-note {
    margin: 0;
    color: var(--fg-subtle);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .cr-preview-warn {
    color: var(--warning-text);
    font-weight: var(--weight-medium);
  }
  .cr-file-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    max-height: 220px;
    overflow-y: auto;
    padding: var(--space-4);
    background: var(--surface);
    box-shadow: inset 0 1px 0 var(--border);
  }
  .cr-file-row {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex: none;
    width: 100%;
    min-width: 0;
    padding: var(--space-6) var(--space-8);
    border-radius: var(--radius-sm);
    text-align: left;
    color: var(--fg);
    transition: var(--transition-colors);
  }
  .cr-file-row:hover:not(:disabled) {
    background: var(--hover);
  }
  .cr-file-row:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .cr-file-row[aria-pressed="true"] {
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .cr-file-row:disabled {
    cursor: not-allowed;
    color: var(--fg-subtle);
  }
  .cr-file-main {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
    flex: 1;
  }
  .cr-file-name {
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    line-height: var(--leading-tight);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cr-file-dir {
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    line-height: var(--leading-tight);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cr-file-row[aria-pressed="true"] .cr-file-dir {
    color: var(--fg-muted);
  }
  .cr-file-chevron {
    flex: none;
    color: var(--fg-subtle);
    transition: transform var(--duration-fast) var(--ease);
  }
  .cr-file-row[aria-pressed="true"] .cr-file-chevron {
    color: var(--accent-text);
    transform: rotate(90deg);
  }
  .cr-diff-wrap {
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: var(--surface);
    box-shadow: inset 0 1px 0 var(--border);
  }
  .cr-diff-head {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-6) var(--space-10);
    background: var(--surface-2);
    box-shadow: inset 0 -1px 0 var(--border);
    min-width: 0;
  }
  .cr-diff-path {
    flex: 1;
    min-width: 0;
    font-family: var(--mono);
    font-size: var(--text-xs);
    color: var(--fg);
    user-select: text;
  }
  .cr-diff-close {
    flex: none;
    height: var(--control-h-22);
    padding: 0 var(--space-6);
    font-size: var(--text-xs);
  }
  .cr-diff-note {
    margin: 0;
    padding: var(--space-6) var(--space-10);
    background: var(--surface-2);
    box-shadow: inset 0 -1px 0 var(--border);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }
  .cr-diff {
    display: flex;
    flex-direction: column;
    height: clamp(260px, 44vh, 520px);
    overflow: hidden;
  }
  @container modal-body (max-width: 560px) {
    .cr-refresh {
      margin-left: 0;
    }
  }
</style>
