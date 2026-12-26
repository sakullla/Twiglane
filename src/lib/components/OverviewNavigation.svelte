<script lang="ts">
  import type { ProjectLocation } from "../batch-sync";
  import { pathDivergence, repeatedNames } from "../recent";
  import { isImeComposing } from "../shortcut-bindings.svelte";
  import type { Project } from "../workspaces";
  import Icon from "./Icon.svelte";

  let {
    projects, scope, openCount, recentCount, favorites, disabled, onScope, onOpen, onManage,
  }: {
    projects: Project[];
    scope: string;
    openCount: number;
    recentCount: number;
    favorites: ProjectLocation[];
    disabled: boolean;
    onScope: (key: string) => void;
    onOpen: (row: ProjectLocation) => void;
    onManage: () => void;
  } = $props();

  let nav = $state<HTMLElement>();
  let search = $state<HTMLInputElement>();
  let query = $state("");
  const blocked = $derived(disabled ? "请先完成当前操作，再使用项目导航" : undefined);
  const shortcuts = $derived([
    { key: "open", name: "已打开", icon: "layers", count: openCount },
    { key: "recent", name: "最近访问", icon: "history", count: recentCount },
    { key: "favorites", name: "我的收藏", icon: "star", count: favorites.length },
  ] as const);
  const matches = $derived.by(() => {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/);
    return projects.filter(({ manifest, sourcePath }) => {
      const text = [manifest.name, sourcePath].join(" ").toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    });
  });

  // 同名时把差异目录放在第一眼能看到的位置，始终用原始位置打开。
  const hints = $derived.by(() => {
    const duplicates = repeatedNames(favorites);
    const hints = new Map<string, string>();
    for (const name of duplicates) {
      const group = favorites.filter((row) => row.name === name);
      const parts = pathDivergence(group.map((row) => row.displayPath));
      for (const row of group) {
        const part = parts.get(row.displayPath);
        const path = part?.diverge ? part.diverge + part.tail : row.displayPath;
        hints.set(row.key, row.host === "本机" ? path : row.host + " · " + path);
      }
    }
    return hints;
  });

  function clearSearch() {
    query = "";
    search?.focus();
  }

  function navigate(event: KeyboardEvent) {
    if (!nav || disabled || isImeComposing(event) || event.defaultPrevented ||
        event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const key = event.key;
    if (event.currentTarget === search) {
      if (key === "Escape" && query) clearSearch();
      else if (key === "ArrowDown") nav.querySelector<HTMLButtonElement>("[data-project]")?.focus();
      else if (key === "Enter" && matches.length) onScope(matches[0].manifest.workspaceId);
      else return;
    } else {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
      const buttons = [...nav.querySelectorAll<HTMLButtonElement>("button.entry:not([disabled])")];
      const index = buttons.indexOf(event.currentTarget as HTMLButtonElement);
      const next = key === "Home" ? 0 : key === "End" ? buttons.length - 1 : index + (key === "ArrowUp" ? -1 : 1);
      buttons[next]?.focus();
    }
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<nav bind:this={nav} data-overview-navigation aria-label="项目和收藏">
  <h3>工作台</h3>
  {#each shortcuts as item (item.key)}
    <button
      type="button"
      class="entry"
      {disabled}
      title={blocked}
      aria-current={scope === item.key ? "true" : undefined}
      onkeydown={navigate}
      onclick={() => onScope(item.key)}
    >
      <Icon name={item.icon} size={15} />
      <span class="label truncate">{item.name}</span>
      <span class="count">{item.count}</span>
    </button>
  {/each}

  <h3>项目</h3>
  {#if projects.length}
    <div class="field sm">
      <Icon name="search" size={13} />
      <input
        bind:this={search}
        bind:value={query}
        aria-label="搜索项目"
        placeholder="搜索项目"
        title={blocked}
        onkeydown={navigate}
        {disabled}
      />
      {#if query}
        <button type="button" class="field-clear" aria-label="清空项目搜索" title={blocked} {disabled} onclick={clearSearch}>
          <Icon name="x" size={12} />
        </button>
      {/if}
    </div>
  {/if}
  <div class="scroll">
    {#each matches as project (project.manifest.workspaceId)}
      {@const manifest = project.manifest}
      <button
        type="button"
        data-project={manifest.workspaceId}
        class="entry"
        {disabled}
        aria-current={scope === manifest.workspaceId ? "true" : undefined}
        title={blocked ?? [manifest.name, manifest.repositories.length + " 个仓库", project.sourcePath, project.error].filter(Boolean).join("\n")}
        onkeydown={navigate}
        onclick={() => onScope(manifest.workspaceId)}
      >
        <Icon name={scope === manifest.workspaceId ? "folder-open" : "folder"} size={15} />
        <span class="label truncate">{manifest.name}</span>
        {#if project.error}
          <span class="problem"><Icon name="alert-circle" size={13} /><span class="sr-only">名单待处理</span></span>
        {/if}
        <span class="count">{manifest.repositories.length}<span class="sr-only"> 个仓库</span></span>
      </button>
    {:else}
      <p role="status">{projects.length ? "没有匹配的项目" : "在管理项目中创建或关联项目"}</p>
    {/each}

    <h3 class="favorites">收藏仓库</h3>
    {#each favorites as row (row.key)}
      {@const hint = hints.get(row.key) ?? (row.host === "本机" ? "" : row.host)}
      {@const full = [row.name, row.host, row.displayPath].join(" · ")}
      <button
        type="button"
        class="entry"
        disabled={disabled || !row.path}
        title={blocked ?? (row.path ? full : full + "，请先关联主机")}
        aria-label={row.path ? "打开 " + full : full + "，位置未关联"}
        onkeydown={navigate}
        onclick={() => row.path && onOpen(row)}
      >
        <Icon name={!row.path ? "alert-circle" : row.projectHostId ? "cloud" : "branch"} size={15} />
        <span class="label">
          <span class="truncate">{row.name}</span>
          {#if hint}<span class="location truncate">{hint}</span>{/if}
        </span>
      </button>
    {:else}
      <p>在项目中收藏常用仓库</p>
    {/each}
  </div>

  <button type="button" class="entry manage" title={blocked} {disabled} onkeydown={navigate} onclick={onManage}>
    <Icon name="sliders" size={15} />管理项目
  </button>
</nav>

<style>
  nav {
    display: flex;
    flex-direction: column;
    flex: none;
    width: 190px;
    min-height: 0;
    padding: var(--space-8) var(--space-10);
    border-right: 1px solid var(--border);
    background: var(--surface-nav);
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
  }
  h3 {
    margin: var(--space-16) var(--space-8) var(--space-6);
    color: var(--fg-subtle);
    font-size: var(--text-eyebrow);
    letter-spacing: var(--tracking-eyebrow);
    font-weight: var(--weight-semibold);
  }
  h3:first-child { margin-top: var(--space-8); }
  .favorites { border-top: 1px solid var(--border); padding-top: var(--space-12); }
  .field { flex: none; margin: 0 var(--space-4) var(--space-6); }
  .field input { font-size: var(--text-sm); }
  .entry {
    display: flex;
    flex: none;
    align-items: center;
    width: 100%;
    min-height: var(--control-h-34);
    padding: var(--space-6) var(--space-8);
    gap: var(--space-8);
    text-align: left;
    color: var(--fg-muted);
    border-radius: var(--radius);
    font-weight: var(--weight-medium);
    transition: var(--transition-colors);
  }
  .entry:focus-visible { outline-offset: -2px; }
  .entry:not([aria-current]):hover:enabled { background: var(--hover); color: var(--fg); }
  .entry[aria-current] {
    color: var(--accent-text);
    background: var(--accent-soft);
    font-weight: var(--weight-semibold);
  }
  .entry:disabled { cursor: default; color: var(--fg-subtle); }
  .label { min-width: 0; flex: 1; }
  .label span { display: block; }
  .location, p { color: var(--fg-subtle); font-size: var(--text-xs); }
  p { padding: var(--space-6) var(--space-8); }
  .count { font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
  .problem { color: var(--danger-text); }
  .manage { margin-top: var(--space-8); }
  @media (max-width: 1100px) {
    nav { width: 160px; padding: var(--space-6); }
    .entry { min-height: var(--control-h-30); font-size: var(--text-sm); gap: var(--space-6); }
  }
</style>
