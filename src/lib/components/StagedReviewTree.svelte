<script lang="ts">
  import { untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { buildNestedPathTree } from "../file-tree-list";
  import type { StagedReading } from "../staged-review";
  import type { FileChange } from "../types";
  import Icon from "./Icon.svelte";
  import VirtualList from "./VirtualList.svelte";

  let { files, current, verified, reading, onChoose }: {
    files: FileChange[];
    current: string;
    verified: ReadonlySet<string>;
    reading?: StagedReading;
    onChoose: (file: FileChange) => void;
  } = $props();

  let search = $state(untrack(() => reading?.search ?? ""));
  let unread = $state(untrack(() => reading?.unread ?? false));
  const collapsed = new SvelteSet<string>(untrack(() => reading?.collapsed));
  let tree = $derived(buildNestedPathTree(files, {
    query: search,
    collapsed,
    filter: unread ? (file) => !verified.has(file.path) : undefined,
  }));
  let currentIndex = $derived(tree.items.findIndex((item) => item.kind === "row" && item.row.path === current));
  let cursor = $derived(currentIndex >= 0 && currentIndex < tree.items.length ? currentIndex : 0);
  let list: { focusIndex: (index: number) => Promise<boolean> };

  $effect(() => {
    if (!reading) return;
    reading.search = search;
    reading.unread = unread;
    reading.collapsed = [...collapsed];
  });

  function toggle(key: string) {
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
  }

  function focus(index: number) {
    if (index < 0 || index >= tree.items.length) return;
    cursor = index;
    void list.focusIndex(index);
  }

  function onKey(event: KeyboardEvent, index: number) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
    const item = tree.items[index];
    switch (event.key) {
      case "ArrowUp": focus(index - 1); break;
      case "ArrowDown": focus(index + 1); break;
      case "Home": focus(0); break;
      case "End": focus(tree.items.length - 1); break;
      case "ArrowLeft":
        if (item.kind === "dir" && !item.collapsed && !search.trim()) toggle(item.key);
        else focus(tree.items.findIndex((row) => row.kind === "dir" && row.key === item.parentKey));
        break;
      case "ArrowRight":
        if (item.kind !== "dir") return;
        if (item.collapsed) toggle(item.key);
        else focus(index + 1);
        break;
      default: return;
    }
    event.preventDefault();
  }
</script>

<nav class="staged-tree" aria-label="暂存审阅目录">
  <div class="field sm">
    <Icon name="search" size={13} />
    <input
      type="text" aria-label="搜索审阅目录" placeholder="搜索文件或路径"
      autocomplete="off" spellcheck="false" bind:value={search}
      onkeydown={(event) => {
        if (event.isComposing) return;
        if (event.key === "Escape" && search) {
          event.preventDefault();
          event.stopPropagation();
          search = "";
        } else if (event.key === "ArrowDown" || event.key === "Enter") {
          event.preventDefault();
          const first = tree.visibleRows[0];
          if (first && event.key === "Enter") onChoose(first);
          else focus(0);
        }
      }}
    />
    {#if search}
      <button type="button" class="field-clear" aria-label="清除目录搜索" onclick={() => search = ""}>
        <Icon name="x" size={12} />
      </button>
    {/if}
  </div>
  <label><input type="checkbox" bind:checked={unread} />仅看未审阅</label>
  <VirtualList
    bind:this={list}
    items={tree.items}
    key={(item) => item.kind === "dir" ? "dir:" + item.key : "file:" + item.row.path}
    estimateHeight={28}
    activeIndex={cursor}
  >
    {#snippet row(item, index)}
      {@const directory = item.kind === "dir"}
      {@const label = item.kind === "dir" ? item.dirPath : item.row.path}
      {@const reviewed = !directory && verified.has(label)}
      <button
        type="button"
        class="node"
        style:padding-left={`${6 + Math.min(6, item.depth) * 12}px`}
        title={directory && search.trim() ? "搜索时自动展开目录" : label}
        aria-label={directory ? label : `${label}，${reviewed ? "已审阅" : "未审阅"}`}
        aria-current={!directory && label === current ? "true" : undefined}
        aria-expanded={item.kind === "dir" ? !item.collapsed : undefined}
        aria-disabled={directory && search.trim() ? "true" : undefined}
        tabindex={cursor === index ? 0 : -1}
        onfocus={() => cursor = index}
        onkeydown={(event) => onKey(event, index)}
        onclick={() => {
          if (item.kind === "row") onChoose(item.row);
          else if (!search.trim()) toggle(item.key);
        }}
      >
        {#if item.kind === "dir"}
          <Icon name={item.collapsed ? "chevron-right" : "chevron-down"} size={13} />
          <span>{item.label}</span>
          <small>{item.count}</small>
        {:else}
          <Icon name={reviewed ? "check-circle" : "file-diff"} size={13} />
          <span>{item.name}</span>
        {/if}
      </button>
    {/snippet}
    {#snippet empty()}
      <p class="hint">{search.trim() ? "没有匹配的文件" : "没有未审阅的文件"}</p>
    {/snippet}
  </VirtualList>
</nav>

<style>
  .staged-tree {
    display: flex;
    flex: 0 0 clamp(192px, 21vw, 256px);
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    padding: var(--space-8);
    gap: var(--space-8);
    border-right: 1px solid var(--border);
    font-size: var(--text-xs);
  }
  .staged-tree :global(.virtual-list) { flex: 1; }
  label, .node {
    display: flex;
    align-items: center;
    gap: var(--space-6);
    cursor: pointer;
  }
  .node {
    height: var(--control-h-28);
    width: 100%;
    color: var(--fg-muted);
    font: inherit;
    background: transparent;
    border: 0;
    border-radius: var(--radius-xs);
    padding-right: var(--space-6);
    text-align: left;
  }
  .node:hover { background: var(--hover); }
  .node[aria-current="true"] { color: var(--accent); background: var(--accent-soft); }
  .node:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  .node[aria-disabled] { cursor: default; }
  .node span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
