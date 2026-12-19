<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { api } from "../api";
  import { normalizeError } from "../errors";
  import { commitFileLabel, shortOid } from "../history";
  import { appendDiffPage } from "../ui";
  import type { TrackingPreview } from "../change-request-preview";
  import type { DiffResponse, OpenedRepository } from "../types";
  import DiffView from "./DiffView.svelte";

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
  let serial = 0;
  onDestroy(() => { serial++; });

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

<section aria-label="远程跟踪分支差异">
  <div class="cr-range">
    <strong>净改动 · {preview.filesTotal} 个文件</strong>
    <code title={preview.baseOid}>共同祖先 {shortOid(preview.baseOid)}</code>
    <code title={preview.sourceOid}>→ 来源 {shortOid(preview.sourceOid)}</code>
    <button class="btn btn-ghost btn-sm" type="button" {disabled} onclick={onRefresh} title="重新读取本机的远程跟踪引用，不会访问网络">刷新预览</button>
  </div>
  <p>
    根据仓库内的远程跟踪分支计算，未推送内容不计入。
    {#if branch.remoteCheckedAtMs && branch.upstream && preview.source === "refs/remotes/" + branch.upstream}
      上游上次核对于 {new Date(branch.remoteCheckedAtMs).toLocaleString()}。{branch.remoteCheckStale ? "缓存已过期。" : ""}
    {:else}
      未核对远程最新状态。
    {/if}
    {#if branch.headOid && branch.headOid !== preview.sourceOid}
      本地 HEAD 与来源不同。
    {/if}
    如需最新结果，请先获取更新。
  </p>
  {#if preview.files.length < preview.filesTotal}
    <p>文件清单已截断，仅显示前 {preview.files.length} 项。</p>
  {/if}
  {#if preview.commits.length < preview.incoming}
    <p>共 {preview.incoming} 个提交，仅显示最近 {preview.commits.length} 个。</p>
  {/if}
  {#if preview.files.length}
    <div class="cr-file-list">
      {#each preview.files as file (file.path)}
        <button type="button" class="btn btn-ghost btn-sm" aria-pressed={selected === file.path}
          {disabled} title={disabled ? "请先完成当前操作" : file.path} onclick={() => void load(file.path)}>
          <span>{commitFileLabel(file.status)}</span>
          <code>{file.originalPath ? file.originalPath + " → " : ""}{file.path}</code>
        </button>
      {/each}
    </div>
  {/if}
  {#if selected}
    {#if diff?.binary}<p>二进制文件无法显示逐行文本差异。</p>{/if}
    {#if diff?.truncated}<p>差异超出预览上限，以下只显示部分内容。</p>{/if}
    <div class="cr-diff" bind:this={diffPanel}>
      <DiffView
        readingKey={JSON.stringify(["change-request", opened.summary.path, preview.baseOid, preview.sourceOid, selected])}
        selection={{ path: selected, side: "unstaged" }}
        {diff} {error} {loading} {disabled} readOnly readOnlyLabel="远程净差异"
        onStageHunk={() => {}}
        onRetry={() => void load(selected)}
        onLoadMore={() => { if (diff && !loading) void load(selected, diff); }}
      />
    </div>
  {/if}
</section>

<style>
  section { min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-6); }
  .cr-range { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-8); font-size: var(--text-sm); }
  .cr-range button { margin-left: auto; }
  code, p { color: var(--fg-muted); font-size: var(--text-xs); margin: 0; overflow-wrap: anywhere; }
  .cr-file-list { display: grid; grid-template-columns: minmax(0, 1fr); max-height: 150px; overflow: auto; }
  .cr-file-list button { justify-content: flex-start; height: auto; min-height: 28px; text-align: left; white-space: normal; }
  .cr-file-list button[aria-pressed=true] { background: var(--accent-soft); }
  .cr-file-list span { color: var(--fg-subtle); flex: none; }
  .cr-diff { display: flex; flex-direction: column; height: clamp(260px, 44vh, 520px); overflow: hidden; border: 1px solid var(--border); border-radius: var(--radius); }
</style>
