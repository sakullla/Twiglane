<script lang="ts">
  import { tick } from "svelte";
  import { rememberScroll } from "../checkout-context";
  import { stagedFiles } from "../labels";
  import { stagedSession } from "../staged-review";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import StagedReview from "./StagedReview.svelte";
  import type { DiffAlgorithm, OpenedRepository } from "../types";

  interface Props {
    /** 提交区的范围说明，例如「提交到 main · 3 个已暂存文件」。 */
    scopeLabel: string;
    /** 本次将提交的路径；重命名以「旧 → 新」形式传入。 */
    paths: string[];
    opened?: OpenedRepository;
    nextId?: () => number;
    disconnected?: boolean;
    context?: number;
    diffAlgorithm?: DiffAlgorithm;
    diffContextDisabledReason?: string | null;
    /** 关闭后焦点去处（命令面板打开时由外壳传入）。 */
    returnFocus?: HTMLElement | null;
    onClose: () => void;
  }

  let {
    scopeLabel, paths, opened, nextId, disconnected = false, context, diffAlgorithm, diffContextDisabledReason,
    returnFocus = null, onClose,
  }: Props = $props();
  let reviewing = $state(false);
  let showReview = $derived(reviewing && paths.length > 0 && Boolean(opened && nextId));
  let reviewButton = $state<HTMLButtonElement | null>(null);
  let files = $derived(opened ? stagedFiles(opened.snapshot.files) : []);
  let session = $derived(opened && opened.snapshot.generation === opened.generation
    ? stagedSession(opened.summary.path, opened.snapshot.branch, files) : null);
  let partial = $derived(files.filter((file) => file.unstaged !== "none").length);
  let unstaged = $derived(opened?.snapshot.files.filter((file) =>
    !file.unmerged && (file.untracked || file.unstaged !== "none")).length ?? 0);
  let query = $derived(session?.reading.listQuery ?? "");
  let entry = $state<{ key: string; path: string } | null>(null);
  let readingKey = $derived(session?.reading.key ?? opened?.summary.path ?? "");
  let startPath = $derived(entry?.key === readingKey ? entry.path : null);
  let list = $state<HTMLUListElement | null>(null);
  let copied = $state(false);
  let searchInput = $state<HTMLInputElement | null>(null);
  let filtered = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    // 展示文本可能含重命名箭头，始终按原清单下标取文件，不能从展示文本反推路径。
    return paths.map((label, index) => ({ label, file: files[index] }))
      .filter(({ label }) => !needle || label.toLowerCase().includes(needle));
  });

  function filter(value: string) {
    query = value;
    if (session) session.reading.listQuery = value;
  }

  function openReview(path: string | null) {
    entry = path ? { key: readingKey, path } : null;
    if (path && session) session.reading.path = path;
    reviewing = true;
  }

  async function copyPaths() {
    if (paths.length === 0) return;
    try {
      await navigator.clipboard.writeText(paths.join("\n"));
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      copied = false;
    }
  }

  async function returnToList() {
    reviewing = false;
    await tick();
    (list?.querySelector<HTMLButtonElement>("[data-return-file]") ?? reviewButton)?.focus({ preventScroll: true });
  }
</script>

<Modal
  title="本次提交范围"
  titleId="scope-modal-title"
  icon="file-diff"
  size={showReview ? "xl" : "md"}
  width={showReview ? "min(1120px, 100%)" : ""}
  fill={showReview}
  task="scope"
  description={scopeLabel}
  {returnFocus}
  onClose={onClose}
>
  {#if showReview && opened && nextId}
    {#key readingKey}
      <StagedReview
        {opened}
        {session}
        {startPath}
        {nextId}
        {disconnected}
        {context}
        {diffAlgorithm}
        {diffContextDisabledReason}
      />
    {/key}
  {:else if paths.length === 0}
    <div class="empty compact" role="status">
      <span class="empty-icon"><Icon name="layers" size={22} /></span>
      <strong>暂存区是空的</strong>
      <p>先暂存要提交的文件，再查看本次提交范围。</p>
    </div>
  {:else}
    {#if opened && (partial || unstaged)}
      <p class="hint">完全暂存 {files.length - partial} 个，部分暂存 {partial} 个。另有 {unstaged} 个文件仍有未暂存改动{partial ? "（含部分暂存）" : ""}，仅提交已暂存内容。</p>
    {/if}
    {#if paths.length > 8 || query}
      <div class="field sm">
        <Icon name="search" size={13} />
        <input
          bind:this={searchInput}
          aria-label="筛选提交文件"
          placeholder="筛选文件或路径"
          autocomplete="off"
          spellcheck="false"
          value={query}
          oninput={(event) => filter(event.currentTarget.value)}
          onkeydown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              filter("");
            }
          }}
        />
        {#if query}
          <button type="button" class="field-clear" aria-label="清除筛选" onclick={() => { filter(""); void tick().then(() => searchInput?.focus()); }}>
            <Icon name="x" size={12} />
          </button>
        {/if}
      </div>
    {/if}
    <p class="hint">{query.trim() ? `匹配 ${filtered.length} / ${paths.length} 个文件` : `共 ${paths.length} 个文件，可滚动查看全部。`}</p>
    <ul class="scope-list" style="max-height: min(52vh, 420px)" aria-label="本次提交的文件"
      bind:this={list} use:rememberScroll={session ? session.reading.key + ":list" : null}>
      {#each filtered as { label, file } (file?.path ?? label)}
        <li title={label}>
          {#if file && nextId}
            <button type="button" class="scope-file" aria-label={`审阅 ${label}`}
              data-return-file={startPath === file.path ? "" : undefined}
              onclick={() => openReview(file.path)}>
              <span>{label}</span>
              {#if file.unstaged !== "none"}<small>部分暂存</small>{/if}
              <Icon name="chevron-right" size={13} />
            </button>
          {:else}
            {label}
          {/if}
        </li>
      {:else}
        <li>没有匹配的文件</li>
      {/each}
    </ul>
  {/if}
  {#snippet footer()}
    {#if showReview}
      <button type="button" class="btn btn-ghost" onclick={returnToList}>
        <Icon name="arrow-left" size={14} />返回文件清单
      </button>
    {:else if paths.length > 0}
      <button type="button" class="btn btn-ghost" onclick={() => void copyPaths()}>
        <Icon name={copied ? "check" : "copy"} size={14} />{copied ? "已复制路径" : "复制路径"}
      </button>
    {/if}
    <span class="spacer"></span>
    <button type="button" class="btn btn-secondary" onclick={onClose}>关闭</button>
    {#if !showReview && paths.length > 0 && opened && nextId}
      <button type="button" class="btn btn-primary" bind:this={reviewButton} onclick={() => openReview(null)}>
        <Icon name="file-diff" size={14} />审阅已暂存差异
      </button>
    {/if}
  {/snippet}
</Modal>

<style>
  .scope-file {
    display: flex;
    width: 100%;
    align-items: center;
    gap: var(--space-8);
    text-align: left;
    color: var(--fg);
    font: inherit;
    background: transparent;
    border: 0;
    border-radius: var(--radius-xs);
    padding: var(--space-4);
    cursor: pointer;
  }
  .scope-file:hover { background: var(--hover); }
  .scope-file:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  .scope-file span { flex: 1; overflow: hidden; text-overflow: ellipsis; }
  .scope-file small { color: var(--accent); }
  :global(.modal-card.modal-fill[data-task-modal="scope"]) {
    max-height: calc(100vh - 2 * var(--space-16));
  }
  :global(.modal-card.modal-fill[data-task-modal="scope"] > .modal-head > .modal-titles) {
    flex: 1;
  }
</style>
