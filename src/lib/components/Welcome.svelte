<script lang="ts">
  import { tick } from "svelte";
  import { paletteHighlightParts } from "../palette-match";
  import { filterRecent, pathDivergence, repeatedNames } from "../recent";
  import type { RecentRepo } from "../types";
  import { displayPath, hueOf, relativeTime, repoBadgeLetters } from "../ui";
  import BrandMark from "./BrandMark.svelte";
  import { isContextKey, pointFor } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";

  /**
   * 起始页将打开与创建入口置于左侧，最近仓库和当前项目复用右侧列表。
   * Git 不可用时只多一行诊断入口，说明留在设置的运行环境分区；这里是起始页唯一的提示，
   * 顶部通知条只在打开仓库后出现，所以关掉通知条不影响这个入口。
   * 每页最多列五行，多出来时显示搜索框和翻页入口。搜索覆盖全部仓库。
   */
  interface Props {
    recent: RecentRepo[];
    /** 选中业务项目时传入该项目的本机仓库列表；缺省展示最近仓库。 */
    repos?: RecentRepo[];
    /** 当前选中的业务项目名称；有值时分区标题与空状态按项目表达。 */
    projectName?: string | null;
    /** 打开业务项目管理弹窗。 */
    onProjects?: () => void;
    disabled: boolean;
    /** 最近仓库行的禁用态；未传时继承 disabled。宿主若区分「写锁」与「切换阻塞」（如 SSH 连接中允许改切其他仓库）可单独传入。 */
    recentDisabled?: boolean;
    /** 三个入口不可用的原因：写在入口下方，不只放在悬停提示里（R12）。 */
    disabledReason?: string;
    onAdd: () => void;
    onClone: () => void;
    onCreate: () => void;
    onOpenRemote?: () => void;
    onOpen: (path: string) => void;
    onContextMenu?: (repo: RecentRepo, point: { x: number; y: number }) => void;
    diagnostic?: string | null;
    onDiagnose?: () => void;
    /** 实验性多仓工作台是否已开启；未开启且提供 onEnableWorkbench 时在起始页展示克制的发现入口。 */
    experimentalWorkbench?: boolean;
    /** 一键开启多仓工作台的回调。 */
    onEnableWorkbench?: () => void;
  }
  let {
    recent,
    repos,
    projectName = null,
    onProjects,
    disabled,
    recentDisabled,
    disabledReason = "",
    onAdd,
    onClone,
    onCreate,
    onOpenRemote,
    onOpen,
    onContextMenu,
    diagnostic = null,
    onDiagnose,
    experimentalWorkbench = false,
    onEnableWorkbench,
  }: Props = $props();
  const LIMIT = 5;
  /** 远端仓库显示真实主机与远端路径；内部仓库键只用于打开与身份判定。 */
  function repoPathLabel(repo: RecentRepo): string {
    return repo.remotePath ?? repo.path;
  }
  let query = $state("");
  let items = $derived(repos ?? recent);
  let searchable = $derived(items.length > LIMIT);
  let searching = $derived(searchable && query.trim().length > 0);
  let matches = $derived(searching ? filterRecent(items, query) : items);
  let page = $state(0);
  const lastPage = $derived(Math.max(0, Math.ceil(matches.length / LIMIT) - 1));
  const first = $derived(Math.min(page, lastPage) * LIMIT);
  const shown = $derived(matches.slice(first, first + LIMIT));
  const badges = $derived.by(() => {
    const letters = repoBadgeLetters(items.map((repo) => repo.name));
    return new Map(items.map((repo, index) => [repo.path, letters[index]]));
  });
  let actions = $state<HTMLElement>();
  let list = $state<HTMLDivElement>();
  let search = $state<HTMLInputElement>();
  let lastAction: HTMLButtonElement | null = null;

  let activeProject: string | null = null;
  $effect.pre(() => {
    const changed = activeProject !== projectName;
    activeProject = projectName;
    if (searchable && !changed) return;
    query = "";
    page = 0;
  });

  $effect.pre(() => {
    if (page > lastPage) page = lastPage;
  });
  let sameNames = $derived(repeatedNames(items));
  /* 同名仓库路径里的差异段：整组一起算公共前缀，各行只高亮自己与众不同的那一段。 */
  let divergences = $derived.by(() => {
    const map = new Map<string, { head: string; diverge: string; tail: string }>();
    const byName = new Map<string, string[]>();
    for (const repo of items) {
      if (!sameNames.has(repo.name)) continue;
      const list = byName.get(repo.name) ?? [];
      list.push(repo.path);
      byName.set(repo.name, list);
    }
    for (const paths of byName.values()) {
      for (const [path, parts] of pathDivergence(paths)) map.set(path, parts);
    }
    return map;
  });
  let actionTitle = $derived(disabled ? disabledReason || undefined : undefined);
  // 宿主未显式传 recentDisabled 时，写入锁或通用 disabled 拦截打开最近仓库，但保留「正在读取，稍后再试」（如 SSH 连接中）改切其他仓库的能力。
  let openDisabled = $derived(recentDisabled ?? (disabled && disabledReason !== "正在读取，稍后再试"));

  function rows() {
    return [...(list?.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)") ?? [])];
  }

  function returnToActions() {
    const target = lastAction?.isConnected && !lastAction.disabled
      ? lastAction
      : actions?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    target?.focus();
  }

  function clearQuery() {
    query = "";
    page = 0;
    search?.focus();
  }

  async function changePage(next: number, focusIndex?: number) {
    if (next < 0 || next > lastPage || next === page) return;
    page = next;
    if (focusIndex === undefined) return;
    await tick();
    const targets = rows();
    targets[Math.min(focusIndex, targets.length - 1)]?.focus();
  }

  function onSearchKey(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Enter" && searching && shown.length > 0) {
      event.preventDefault();
      if (!openDisabled && !event.repeat) onOpen(shown[0].path);
    } else if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      clearQuery();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      rows().at(event.key === "ArrowDown" ? 0 : -1)?.focus();
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      void changePage(page + (event.key === "PageDown" ? 1 : -1));
    }
  }

  function onActionKey(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const cards = [...(actions?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const index = cards.indexOf(event.currentTarget as HTMLButtonElement);
    if (index < 0) return;
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 :
      event.key === "Home" ? 0 : event.key === "End" ? cards.length - 1 : null;
    if (next !== null && cards[next]) {
      event.preventDefault();
      cards[next].focus();
    } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      const target = search ?? rows()[0] ?? document.querySelector<HTMLButtonElement>(".welcome-empty:not(:disabled)");
      if (!target) return;
      event.preventDefault();
      lastAction = cards[index];
      target.focus();
    }
  }

  function onRowKey(event: KeyboardEvent, repo: RecentRepo) {
    if (event.isComposing) return;
    if (isContextKey(event) && onContextMenu) {
      event.preventDefault();
      onContextMenu(repo, pointFor(event.currentTarget as Element));
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const buttons = rows();
    const index = buttons.indexOf(event.currentTarget as HTMLButtonElement);
    if (index < 0) return;
    switch (event.key) {
      case "ArrowLeft": returnToActions(); break;
      case "Home": buttons[0]?.focus(); break;
      case "End": buttons.at(-1)?.focus(); break;
      case "PageDown": void changePage(page + 1, index); break;
      case "PageUp": void changePage(page - 1, index); break;
      case "ArrowUp":
        if (index > 0) buttons[index - 1].focus();
        else if (page > 0) void changePage(page - 1, LIMIT - 1);
        else if (search) search.focus();
        else returnToActions();
        break;
      case "ArrowDown":
        if (index < buttons.length - 1) buttons[index + 1].focus();
        else void changePage(page + 1, 0);
        break;
      case "Escape":
        if (!query) return;
        event.stopPropagation();
        clearQuery();
        break;
      default: return;
    }
    event.preventDefault();
  }

  /** 上次打开的相对时间：同名或相近的仓库多一条可区分的线索。没有可信时间戳时不显示。 */
  function openedLabel(repo: RecentRepo): string | null {
    if (!Number.isFinite(repo.openedAtMs) || repo.openedAtMs < 1_000_000_000_000) return null;
    return relativeTime(repo.openedAtMs / 1000);
  }
</script>

<div class="welcome">
  <div class="welcome-inner">
    <div class="welcome-start">
      <div class="welcome-brand"><BrandMark /></div>

      <section class="welcome-actions" bind:this={actions} aria-label="开始使用">
        <button type="button" class="action-card primary" {disabled} title={actionTitle} onclick={onAdd} onkeydown={onActionKey}>
          <Icon name="folder-open" size={20} />
          <span class="ac-copy"><strong>打开本地仓库</strong><span>选择或拖入文件夹</span></span>
          <Icon name="arrow-right" size={16} />
        </button>
        <button type="button" class="action-card" {disabled} title={actionTitle} onclick={onClone} onkeydown={onActionKey}>
          <Icon name="cloud-download" size={19} />
          <span class="ac-copy"><strong>克隆远程仓库</strong><span>从远程地址克隆到本机</span></span>
        </button>
        <button type="button" class="action-card" {disabled} title={actionTitle} onclick={onCreate} onkeydown={onActionKey}>
          <Icon name="folder-plus" size={19} />
          <span class="ac-copy"><strong>新建仓库</strong><span>在本地目录初始化 Git</span></span>
        </button>
        {#if onOpenRemote}
          <button type="button" class="action-card" {disabled} title={actionTitle} onclick={onOpenRemote} onkeydown={onActionKey}>
            <Icon name="terminal" size={19} />
            <span class="ac-copy"><strong>打开远端仓库</strong><span>连接 Cliora SSH 主机</span></span>
          </button>
        {/if}
      </section>

      {#if !experimentalWorkbench && onEnableWorkbench}
        <div class="welcome-workbench-card" role="region" aria-label="多仓工作台" data-welcome-workbench-card>
          <span class="welcome-workbench-icon" aria-hidden="true">
            <Icon name="overview" size={16} />
          </span>
          <div class="welcome-workbench-copy">
            <strong>多仓工作台</strong>
            <span>多标签切换仓库、项目总览与安全批量同步</span>
          </div>
          <button
            type="button"
            class="btn btn-secondary btn-sm welcome-workbench-btn"
            data-welcome-enable-workbench
            {disabled}
            title={actionTitle ?? "一键开启多仓工作台，立即生效并保留当前记录"}
            aria-label="开启多仓工作台"
            onclick={onEnableWorkbench}
          >
            <span>立即开启</span>
            <Icon name="arrow-right" size={12} />
          </button>
        </div>
      {/if}
    </div>

    {#if disabled && disabledReason}
      <p class="hint welcome-reason" role="status" data-welcome-reason>{disabledReason}</p>
    {/if}

    {#if diagnostic}
      {#if onDiagnose}
        <button type="button" class="welcome-diagnostic" onclick={onDiagnose}>
          <Icon name="alert-circle" size={15} />
          <span>{diagnostic}</span>
          <Icon name="chevron-right" size={14} />
        </button>
      {:else}
        <p class="welcome-diagnostic">{diagnostic}</p>
      {/if}
    {/if}

    <section class="welcome-section" aria-label={projectName ? `项目仓库：${projectName}` : "最近仓库"}>
      <div class="welcome-section-head">
        <h2 title={projectName ?? undefined}>{projectName ? `${projectName} · 项目仓库` : "最近仓库"}</h2>
        {#if onProjects}
          <button
            type="button"
            class="btn btn-ghost btn-sm welcome-projects-btn"
            {disabled}
            title={actionTitle ?? "创建本地业务项目，或打开与 Cliora 共用的 .dev-workspace.json 项目清单"}
            onclick={onProjects}
          >
            <Icon name="layers" size={13} />
            <span>业务项目</span>
          </button>
        {/if}
      </div>
      {#if searchable}
        <div class="field welcome-search">
          <Icon name="search" size={14} />
          <input id="welcome-search" bind:this={search} aria-label={projectName ? "搜索项目仓库" : "搜索最近仓库"}
            placeholder="搜索名称、路径或主机" autocomplete="off" spellcheck="false"
            bind:value={query} oninput={() => (page = 0)} onkeydown={onSearchKey} />
          {#if query}
            <button type="button" class="field-clear" aria-label="清空搜索" onclick={clearQuery}>
              <Icon name="x" size={12} />
            </button>
          {/if}
        </div>
      {/if}
      {#if items.length === 0}
        <button type="button" class="welcome-empty" data-welcome-empty
          aria-label={projectName ? "管理项目中的仓库" : "选择仓库文件夹"}
          title={actionTitle ?? (projectName ? "管理项目中的仓库" : "点击选择或拖入仓库文件夹")}
          disabled={disabled || Boolean(projectName && !onProjects)}
          onclick={projectName ? onProjects : onAdd}>
          <Icon name={projectName ? "layers" : "folder-open"} size={30} />
          <span>{projectName ? "此项目在本机还没有可用仓库，可在「业务项目」中纳入或重新关联目录。" : "还没有最近仓库，先打开或克隆一个。"}</span>
        </button>
      {:else}
        <div class="welcome-recent" bind:this={list} class:searchable>
          {#if shown.length === 0}
            <p class="welcome-no-match" data-welcome-no-match>
              <Icon name="search" size={22} />
              没有匹配的仓库，试试名称或路径。
            </p>
          {/if}
          {#each shown as repo (repo.path)}
            <button
              type="button"
              disabled={openDisabled}
              title={openDisabled && disabledReason ? disabledReason : repo.host ? `${repo.host} · ${repoPathLabel(repo)}` : repoPathLabel(repo)}
              onclick={() => {
                if (openDisabled) return;
                onOpen(repo.path);
              }}
              oncontextmenu={(event) => {
                if (!onContextMenu) return;
                event.preventDefault();
                onContextMenu(repo, { x: event.clientX, y: event.clientY });
              }}
              onkeydown={(event) => onRowKey(event, repo)}
            >
              <span class="repo-badge" style={`--hue:${hueOf(repo.path)}`} aria-hidden="true">{badges.get(repo.path)}</span>
              <span class="repo-text">
                <span class="repo-name">{#each paletteHighlightParts(repo.name, searching ? query : "") as part}{#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}{/each}</span>
                <span class={sameNames.has(repo.name) ? "repo-path-full" : "repo-path"}>
                  <bdi>
                    {#if repo.host}
                      <span class="path-diverge">{repo.host}</span> · {repoPathLabel(repo)}
                    {:else if divergences.get(repo.path)?.diverge}
                      {@const parts = divergences.get(repo.path)!}
                      {displayPath(parts.head)}<span class="path-diverge">{parts.diverge}</span>{parts.tail}
                    {:else}
                      {displayPath(repo.path)}
                    {/if}
                  </bdi>
                </span>
              </span>
              {#if repo.host}<span class="repo-kind">SSH</span>{/if}
              {#if openedLabel(repo)}<span class="repo-when" data-repo-when>{openedLabel(repo)}</span>{/if}
            </button>
          {/each}
        </div>
        <footer class="welcome-list-foot">
          {#if searchable}
            <div class="welcome-count" role="status" data-welcome-count>
              {#if searching}
                {#if matches.length > LIMIT && page === 0}
                  匹配 {matches.length} 个，显示前 {LIMIT} 个
                {:else}
                  匹配 {matches.length} 个
                {/if}
              {:else}
                <span>共 {items.length} 个</span>
                {#if page === 0}<span data-welcome-limit>显示前 {LIMIT} 个</span>{/if}
              {/if}
            </div>
            {#if lastPage > 0}
              <div class="welcome-pager" role="group" aria-label="仓库列表翻页">
                <button type="button" class="icon-btn sm" aria-label="上一页仓库" title="上一页仓库 (Page Up)"
                  aria-disabled={page === 0} onclick={() => void changePage(page - 1)}>
                  <Icon name="chevron-left" size={14} />
                </button>
                <span aria-live="polite">{page + 1} / {lastPage + 1}</span>
                <button type="button" class="icon-btn sm" aria-label="下一页仓库" title="下一页仓库 (Page Down)"
                  aria-disabled={page === lastPage} onclick={() => void changePage(page + 1)}>
                  <Icon name="chevron-right" size={14} />
                </button>
              </div>
            {/if}
          {:else if onContextMenu}
            <span>右键查看更多操作</span>
            <span class="welcome-keys"><Icon name="arrow-up" size={12} /><Icon name="arrow-down" size={12} />选择，回车打开</span>
          {/if}
        </footer>
      {/if}
    </section>
  </div>
</div>

<style>
  .welcome-workbench-card {
    display: flex;
    align-items: center;
    gap: var(--space-10);
    padding: var(--space-10) var(--space-12);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    min-width: 0;
  }
  .welcome-workbench-icon {
    display: grid;
    place-items: center;
    flex: none;
    width: var(--control-h-30);
    height: var(--control-h-30);
    border-radius: var(--radius);
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .welcome-workbench-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1 1 auto;
    min-width: 0;
  }
  .welcome-workbench-copy strong {
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
    color: var(--fg);
    line-height: var(--leading-tight);
  }
  .welcome-workbench-copy span {
    font-size: var(--text-xs);
    color: var(--fg-muted);
    line-height: var(--leading-normal);
  }
  .welcome-workbench-btn {
    flex: none;
    color: var(--accent-text);
    border-color: color-mix(in srgb, var(--accent) 30%, var(--control-border));
    background: var(--accent-softer);
  }
  .welcome-workbench-btn:hover:not(:disabled) {
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--accent) 48%, var(--control-border));
  }
  .welcome-workbench-btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
</style>
