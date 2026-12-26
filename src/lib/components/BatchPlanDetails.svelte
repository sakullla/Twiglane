<script lang="ts">
  import { commitFileLabel } from "../history";
  import { queryTokens } from "../palette-match";
  import { isImeComposing } from "../shortcut-bindings.svelte";
  import type { BatchSyncPreview } from "../types";
  import { statusMark } from "../ui";
  import EmptyState from "./EmptyState.svelte";
  import Icon from "./Icon.svelte";

  let { plan, planned, open, onToggle }: {
    plan: BatchSyncPreview;
    planned: boolean;
    open: boolean;
    onToggle: () => void;
  } = $props();

  const id = $props.id();
  const pageSize = 32;
  let query = $state("");
  let field = $state<HTMLInputElement>();
  let trigger = $state<HTMLButtonElement>();
  let commitPage = $state(0);
  let filePage = $state(0);
  const total = $derived(plan.commits.length + plan.files.length);
  const words = $derived(queryTokens(query));
  const commits = $derived(words.length ? plan.commits.filter((row) =>
    matches([row.oid, row.authorName, row.summary])) : plan.commits);
  const files = $derived(words.length ? plan.files.filter((row) =>
    matches([row.path, row.originalPath, commitFileLabel(row.status)])) : plan.files);

  function matches(parts: (string | null)[]) {
    const text = parts.join("\n").toLowerCase();
    return words.every((word) => text.includes(word));
  }

  function filter(value: string) {
    query = value;
    commitPage = filePage = 0;
  }

  function keys(event: KeyboardEvent) {
    if (event.defaultPrevented || event.key !== "Escape" || isImeComposing(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (query) {
      filter("");
      field?.focus();
    } else {
      onToggle();
      trigger?.focus();
    }
  }
</script>

{#snippet sectionTitle(title: string, count: number, page: number, go: (page: number) => void)}
  <div class="section-title">
    <span>{title} · {count}</span>
    {#if count > pageSize}
      <div class="page-controls">
        <button type="button" class="icon-btn sm" aria-label={title + "上一页"}
          title={page === 0 ? "已在第一页" : title + "上一页"} disabled={page === 0} onclick={() => go(page - 1)}>
          <Icon name="chevron-left" size={13} />
        </button>
        <span role="status">{page + 1} / {Math.ceil(count / pageSize)}</span>
        <button type="button" class="icon-btn sm" aria-label={title + "下一页"}
          title={(page + 1) * pageSize >= count ? "已在最后一页" : title + "下一页"}
          disabled={(page + 1) * pageSize >= count} onclick={() => go(page + 1)}>
          <Icon name="chevron-right" size={13} />
        </button>
      </div>
    {/if}
  </div>
{/snippet}

<button
  type="button"
  class="preview-toggle"
  aria-expanded={open}
  aria-controls={id}
  bind:this={trigger}
  onclick={onToggle}
>
  <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
  <span>{plan.commits.length} 个提交 · {plan.files.length} 个文件</span>
</button>
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div {id} class="preview-detail-body" hidden={!open} onkeydown={keys}>
  {#if open || total <= pageSize}
    {#if total > 12}
      <div class="filter-row">
        <div class="field sm">
          <Icon name="search" size={14} />
          <input bind:this={field} value={query} aria-label="筛选本仓提交与文件" placeholder="搜索提交、作者、哈希或文件路径"
            oninput={(event) => filter(event.currentTarget.value)} />
          {#if query}
            <button type="button" class="field-clear" aria-label="清除明细筛选" onclick={() => { filter(""); field?.focus(); }}><Icon name="x" size={12} /></button>
          {/if}
        </div>
        {#if words.length}
          <span role="status">匹配 {commits.length} 个提交、{files.length} 个文件{planned ? "，筛选不改变快进范围" : ""}</span>
        {/if}
      </div>
    {/if}
    {#if !commits.length && !files.length}
      <EmptyState
        compact
        announce
        icon="search"
        title="没有匹配的提交或文件"
        description={words.length ? "尝试更换关键字或清除筛选条件。" : null}
        secondaryAction={words.length ? { label: "清除筛选", icon: "x", run: () => { filter(""); field?.focus(); } } : null}
      />
    {:else}
      <div class="columns">
        {#if commits.length}
          {@const title = planned ? "将带入的提交" : "预览中的提交"}
          <div>
            {@render sectionTitle(title, commits.length, commitPage, (page) => commitPage = page)}
            <ul aria-label={title}>
              {#each commits.slice(commitPage * pageSize, (commitPage + 1) * pageSize) as commit}
                <li>
                  <code title={commit.oid}>{commit.oid.slice(0, 8)}</code>
                  <span>{commit.summary || "无提交说明"}{#if commit.authorName}<small> · {commit.authorName}</small>{/if}</span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
        {#if files.length}
          <div>
            {@render sectionTitle("受影响的文件", files.length, filePage, (page) => filePage = page)}
            <ul aria-label="受影响的文件">
              {#each files.slice(filePage * pageSize, (filePage + 1) * pageSize) as file}
                {@const label = commitFileLabel(file.status)}
                <li>
                  <span class={"kind " + statusMark(label).tone}>{label}</span>
                  <span class="mono">{file.originalPath ? file.originalPath + " → " : ""}{file.path}</span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .preview-toggle {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    height: var(--control-h-24);
    margin: var(--space-6) 0 0 calc(var(--space-6) * -1);
    padding: 0 var(--space-6);
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--accent-text);
    font: inherit;
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .preview-toggle:hover { background: var(--hover); }
  .preview-toggle:focus-visible { outline: 2px solid var(--focus); outline-offset: -1px; }
  .preview-detail-body {
    margin-top: var(--space-6);
    padding: var(--space-8) var(--space-12) var(--space-12);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    border: 1px solid var(--border);
    font-size: var(--text-xs);
    color: var(--fg-muted);
    container-type: inline-size;
  }
  .section-title, .page-controls, .filter-row {
    display: flex;
    gap: var(--space-4);
    align-items: center;
    flex-wrap: wrap;
    font-variant-numeric: tabular-nums;
  }
  .section-title { min-height: var(--control-h-24); justify-content: space-between; font-weight: var(--weight-medium); }
  .filter-row { margin-bottom: var(--space-8); gap: var(--space-8); }
  .filter-row .field { flex: 1 1 240px; max-width: 480px; }
  .columns { display: grid; gap: var(--space-12); }
  .columns > div { min-width: 0; }
  @container (min-width: 650px) {
    .columns:has(> div + div) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .columns > div + div { border-left: 1px solid var(--border); padding-left: var(--space-12); }
  }
  ul { list-style: none; margin: var(--space-4) 0 0; padding: 0; display: grid; gap: var(--space-6); user-select: text; }
  li {
    display: flex;
    align-items: baseline;
    gap: var(--space-6);
    min-width: 0;
    color: var(--fg);
    line-height: var(--leading-normal);
  }
  code, .kind { flex: none; padding: 0 var(--space-4); border-radius: var(--radius-xs); font-size: var(--text-xs); }
  code { background: var(--surface-3); color: var(--fg-muted); }
  small { font-size: inherit; color: var(--fg-muted); }
</style>
