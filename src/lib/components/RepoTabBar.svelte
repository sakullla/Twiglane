<script lang="ts">
  import { onMount, tick } from "svelte";
  import { tabDisplayHints, tabKeyFor, type RepoTab } from "../repo-tabs.svelte";
  import { isImeComposing, isTextEntry } from "../shortcut-bindings.svelte";
  import { BUSY_REASON, displayPath, hueOf, repoBadgeLetter, repoBadgeLetters } from "../ui";
  import { WINDOW_PLATFORM, type WindowPlatform } from "../window";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import { openModalCount } from "./Modal.svelte";
  import Popover from "./Popover.svelte";

  interface Props {
    tabs: readonly RepoTab[];
    activePath: string | null;
    overviewActive?: boolean;
    overviewBadge?: number;
    closedCount?: number;
    disabled?: boolean;
    disabledReason?: string | null;
    platform?: WindowPlatform;
    /** 顶部独立挂载时按平台避让系统窗口控制区（macOS 左 78px / Windows 右 138px）。 */
    reserveWindowControls?: boolean;
    /** 嵌在标题栏里：没有自己的底色与分隔线，新建按钮紧跟最后一个标签。 */
    embedded?: boolean;
    /** 是否启用 Alt+1..9 切签、Ctrl+Tab / Ctrl+Shift+Tab 轮换标签与 ⌘/Ctrl+Shift+T 恢复最近关闭标签。 */
    enableShortcuts?: boolean;
    onSelectTab: (path: string) => void;
    onCloseTab: (path: string) => void;
    onCloseOtherTabs?: (path: string) => void;
    onReopenClosed?: () => void;
    onAddRepo: (anchor: HTMLElement) => void;
    onOpenOverview: () => void;
  }

  let {
    tabs,
    activePath,
    overviewActive = false,
    overviewBadge = 0,
    closedCount = 0,
    disabled = false,
    disabledReason = null,
    platform = WINDOW_PLATFORM,
    reserveWindowControls = true,
    embedded = false,
    enableShortcuts = true,
    onSelectTab,
    onCloseTab,
    onCloseOtherTabs,
    onReopenClosed,
    onAddRepo,
    onOpenOverview,
  }: Props = $props();

  let tablistEl = $state<HTMLDivElement | null>(null);
  let overflowAnchor = $state<HTMLButtonElement | null>(null);
  let overflowOpen = $state(false);
  let overflowQuery = $state("");
  let overflowActive = $state(0);
  let tabMenu = $state<ContextMenuRequest | null>(null);
  let tabMenuReturnFocus = $state<HTMLElement | null>(null);

  let activeKey = $derived(activePath ? tabKeyFor(activePath) : null);
  let activeTabIndex = $derived(activeKey ? tabs.findIndex((tab) => tab.key === activeKey) : -1);
  let rovingIndex = $derived(activeTabIndex >= 0 ? activeTabIndex : 0);
  let effectiveDisabledReason = $derived(disabled ? (disabledReason || BUSY_REASON) : undefined);
  let badgeLetters = $derived(repoBadgeLetters(tabs.map((tab) => tab.name)));
  let badgeByKey = $derived(new Map(tabs.map((tab, index) => [tab.key, badgeLetters[index] ?? "?"])));
  let hints = $derived(tabDisplayHints(tabs));

  let filteredOverflowTabs = $derived.by(() => {
    const needle = overflowQuery.trim().toLocaleLowerCase();
    if (!needle) return tabs;
    return tabs.filter((tab) => {
      const hint = hints.get(tab.key) ?? "";
      return [tab.name, tab.path, tab.remotePath, tab.host, tab.branch, hint].some((value) =>
        value?.toLocaleLowerCase().includes(needle),
      );
    });
  });

  $effect(() => {
    if (overflowActive >= filteredOverflowTabs.length) {
      overflowActive = Math.max(0, filteredOverflowTabs.length - 1);
    }
  });

  $effect(() => {
    if (tabs.length === 0 || disabled) {
      overflowOpen = false;
    }
    if (disabled) {
      tabMenu = null;
      tabMenuReturnFocus = null;
    }
  });

  // 标签放不下时，切到哪个就把哪个滚进视野。
  $effect(() => {
    const tab = tabs[activeTabIndex];
    if (!embedded || overviewActive || !tab) return;
    // 计数稍后才读到，标签会变宽：一并跟踪，保证关闭按钮也在视野里。
    void [tab.dirtyCount, tab.conflictCount];
    const list = tablistEl;
    void tick().then(() => list?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" }));
  });

  function tabTooltip(tab: RepoTab): string {
    const lines = [tab.name];
    if (tab.remote && tab.host) lines.push(`${tab.host}:${tab.remotePath ?? tab.path}`);
    else lines.push(displayPath(tab.path));
    if (tab.branch) lines.push(`分支：${tab.branch}`);
    else if (tab.detached) lines.push(`游离 HEAD：${tab.detached.slice(0, 7)}`);
    if (tab.linked) lines.push("附属工作树（worktree）");
    if ((tab.conflictCount ?? 0) > 0) lines.push(`冲突：${tab.conflictCount} 个文件`);
    if ((tab.dirtyCount ?? 0) > 0) lines.push(`未提交改动：${tab.dirtyCount} 个文件`);
    if ((tab.ahead ?? 0) > 0 || (tab.behind ?? 0) > 0) {
      lines.push(`同步：待推送 ${tab.ahead ?? 0} · 待拉取 ${tab.behind ?? 0}`);
    }
    if (tab.hasUnsavedEdits) lines.push("存在未保存的文件编辑草稿");
    if (tab.hasActiveTerminal) lines.push("存在运行中的终端会话");
    return lines.join("\n");
  }

  function focusTabAt(index: number) {
    if (tabs.length === 0) return;
    const clamped = ((index % tabs.length) + tabs.length) % tabs.length;
    const target = tablistEl?.querySelector<HTMLElement>(`[data-tab-index="${clamped}"]`);
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  function onTabKeyDown(event: KeyboardEvent, index: number, tab: RepoTab) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      focusTabAt(index + 1);
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusTabAt(index - 1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusTabAt(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusTabAt(tabs.length - 1);
      return;
    }
    if (isContextKey(event)) {
      event.preventDefault();
      openTabContextMenu(tab, pointFor(event.currentTarget as Element), event.currentTarget as HTMLElement);
    }
  }

  function openTabContextMenu(tab: RepoTab, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const isCurrent = !overviewActive && activeKey === tab.key;
    const entries: ContextMenuEntry[] = [
      {
        id: "tab-activate",
        label: "切换到此仓库标签",
        icon: "folder-open",
        disabledReason: isCurrent ? "当前已位于此标签" : effectiveDisabledReason,
        run: () => onSelectTab(tab.path),
      },
      { separator: true },
      {
        id: "tab-close",
        label: "关闭此标签",
        icon: "x",
        disabledReason: effectiveDisabledReason,
        run: () => onCloseTab(tab.path),
      },
    ];
    if (onCloseOtherTabs) {
      entries.push({
        id: "tab-close-others",
        label: "关闭其他标签",
        icon: "layers",
        disabledReason: tabs.length <= 1 ? "没有其他已打开的标签" : effectiveDisabledReason,
        run: () => onCloseOtherTabs?.(tab.path),
      });
    }
    if (onReopenClosed) {
      entries.push({ separator: true });
      entries.push({
        id: "tab-reopen-closed",
        label: "恢复最近关闭的标签",
        icon: "rotate-ccw",
        disabledReason: closedCount <= 0 ? "没有最近关闭的标签" : effectiveDisabledReason,
        run: () => onReopenClosed?.(),
      });
    }
    tabMenuReturnFocus = trigger;
    tabMenu = {
      x: point.x,
      y: point.y,
      entries,
      label: `${tab.name} 标签操作`,
    };
  }

  function onTabAuxClick(event: MouseEvent, tab: RepoTab) {
    if (event.button !== 1 || disabled) return;
    event.preventDefault();
    onCloseTab(tab.path);
  }

  function toggleOverflow() {
    if (disabled) return;
    if (overflowOpen) {
      overflowOpen = false;
      return;
    }
    overflowQuery = "";
    const currentIndex = activeKey ? tabs.findIndex((tab) => tab.key === activeKey) : 0;
    overflowActive = Math.max(0, currentIndex);
    overflowOpen = true;
  }

  function chooseOverflowIndex(index: number) {
    const target = filteredOverflowTabs[index];
    if (!target) return;
    overflowOpen = false;
    onSelectTab(target.path);
  }

  function hasBlockingOverlay(): boolean {
    if (overflowOpen || tabMenu !== null || openModalCount() > 0) return true;
    if (typeof document === "undefined") return false;
    return (
      document.querySelector(
        ".menu, .popover, .review-source-menu, [role='menu'], [role='dialog'][aria-modal='true'], [role='alertdialog'][aria-modal='true']",
      ) !== null
    );
  }

  function altDigitFromEvent(event: KeyboardEvent): number | null {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
    if (/^[1-9]$/.test(event.key)) return Number(event.key);
    const codeMatch = /^Digit([1-9])$/.exec(event.code ?? "");
    return codeMatch ? Number(codeMatch[1]) : null;
  }

  onMount(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (!enableShortcuts || disabled || event.defaultPrevented) return;
      if (isImeComposing(event) || isTextEntry(event.target)) return;
      if (hasBlockingOverlay()) return;

      // Ctrl+Tab / Ctrl+Shift+Tab：在已打开标签间循环切换（不与 Mod+1..5 视图快捷键冲突）。
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Tab" && tabs.length > 0) {
        const delta = event.shiftKey ? -1 : 1;
        const nextIndex =
          activeTabIndex < 0
            ? delta === 1
              ? 0
              : tabs.length - 1
            : (activeTabIndex + delta + tabs.length) % tabs.length;
        const target = tabs[nextIndex];
        if (target) {
          event.preventDefault();
          onSelectTab(target.path);
        }
        return;
      }

      // Mod+Shift+T：恢复最近关闭的仓库标签。
      const mod = platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (mod && !event.altKey && event.shiftKey && (event.key.toLowerCase() === "t" || event.code === "KeyT")) {
        if (closedCount > 0 && onReopenClosed) {
          event.preventDefault();
          onReopenClosed();
        }
        return;
      }

      // Alt+1..9：按编号直达仓库标签（避开 App.svelte 默认的 Mod+1..5 主视图快捷键）。
      const digit = altDigitFromEvent(event);
      if (digit !== null && tabs.length > 0) {
        const targetIndex = digit === 9 && tabs.length > 9 ? tabs.length - 1 : digit - 1;
        const target = tabs[targetIndex];
        if (target) {
          event.preventDefault();
          onSelectTab(target.path);
        }
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  });
</script>

<nav
  class="repo-tabbar"
  class:embedded
  class:repo-tabbar-macos={reserveWindowControls && platform === "macos"}
  class:repo-tabbar-windows={reserveWindowControls && platform === "windows"}
  aria-label="多仓库工作台标签栏"
  data-repo-tabbar
  data-platform={platform}
  data-tauri-drag-region
>
  <button
    type="button"
    class="repo-tab-overview"
    class:active={overviewActive}
    data-titlebar-control
    data-repo-tab-overview
    aria-current={overviewActive ? "page" : undefined}
    disabled={disabled}
    title={effectiveDisabledReason ?? "多仓项目总览与批量同步"}
    onclick={onOpenOverview}
  >
    <Icon name="layers" size={14} />
    <span>总览</span>
    {#if overviewBadge > 0}
      <span class="count" aria-label={`${overviewBadge} 个待关注仓库`}>{overviewBadge}</span>
    {/if}
  </button>

  <span class="repo-tabbar-sep" aria-hidden="true"></span>

  <div
    class="repo-tablist"
    role="tablist"
    aria-label="已打开的仓库标签"
    bind:this={tablistEl}
    onwheel={(event) => {
      if (event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY;
    }}
  >
    {#each tabs as tab, index (tab.key)}
      {@const isActive = !overviewActive && activeKey === tab.key}
      {@const hint = hints.get(tab.key)}
      {@const hasConflicts = (tab.conflictCount ?? 0) > 0}
      {@const hasDirty = (tab.dirtyCount ?? 0) > 0}
      {@const ahead = tab.ahead ?? 0}
      {@const behind = tab.behind ?? 0}
      <div
        class="repo-tab-shell"
        class:active={isActive}
        class:missing={tab.missing}
        data-repo-tab={tab.path}
        data-active={isActive ? "true" : undefined}
        data-titlebar-control
      >
        <button
          type="button"
          role="tab"
          class="repo-tab-main"
          data-tab-index={index}
          aria-selected={isActive}
          tabindex={index === rovingIndex ? 0 : -1}
          disabled={disabled}
          title={effectiveDisabledReason ?? tabTooltip(tab)}
          onclick={() => onSelectTab(tab.path)}
          onauxclick={(event) => onTabAuxClick(event, tab)}
          onkeydown={(event) => onTabKeyDown(event, index, tab)}
          oncontextmenu={(event) => {
            event.preventDefault();
            openTabContextMenu(tab, { x: event.clientX, y: event.clientY }, event.currentTarget);
          }}
        >
          <span class="repo-badge repo-tab-badge" style={`--hue:${hueOf(tab.path)}`} aria-hidden="true">
            <!-- 标签上名字就在徽标旁边，嵌入标题栏时直接用首字符；区分字符留给没有名字可看的地方。 -->
            {embedded ? repoBadgeLetter(tab.name, [tab.name]) : (badgeLetters[index] ?? "?")}
          </span>
          {#if tab.remote}
            <span class="repo-tab-remote" title={tab.host ? `远端主机 ${tab.host}` : "SSH 远端仓库"} aria-hidden="true">
              <Icon name="cloud" size={12} />
            </span>
          {/if}
          <span class="repo-tab-labels">
            <span class="repo-tab-name">{tab.name}</span>
            {#if hint}
              <span class="repo-tab-hint" data-tab-hint>{hint}</span>
            {/if}
          </span>
          <span class="repo-tab-status">
            {#if tab.hasUnsavedEdits}
              <span class="repo-tab-edit-dot" data-tab-dirty-edits title="存在未保存的文件编辑" aria-label="存在未保存的文件编辑"></span>
            {/if}
            {#if tab.hasActiveTerminal}
              <span class="repo-tab-term" data-tab-terminal title="终端运行中" aria-label="终端运行中">
                <Icon name="terminal" size={11} />
              </span>
            {/if}
            {#if hasConflicts}
              <span class="repo-tab-pill danger" data-tab-conflicts aria-label={`${tab.conflictCount} 个冲突文件`}>!{tab.conflictCount}</span>
            {:else if hasDirty}
              <span class="repo-tab-pill warning" data-tab-dirty aria-label={`${tab.dirtyCount} 个未提交改动`}>{tab.dirtyCount}</span>
            {/if}
            <!-- 当前仓库的同步计数由侧栏（或标题栏）的同步按钮显示，标签上不重复。 -->
            {#if ahead > 0 && !(embedded && isActive)}
              <span class="repo-tab-sync ahead" data-tab-ahead aria-label={`待推送 ${ahead} 个提交`}>↑{ahead}</span>
            {/if}
            {#if behind > 0 && !(embedded && isActive)}
              <span class="repo-tab-sync behind" data-tab-behind aria-label={`待拉取 ${behind} 个提交`}>↓{behind}</span>
            {/if}
          </span>
        </button>
        <button
          type="button"
          class="repo-tab-close"
          aria-label={`关闭标签 ${tab.name}`}
          tabindex="-1"
          disabled={disabled}
          title={effectiveDisabledReason ?? `关闭 ${tab.name}`}
          onclick={(event) => {
            event.stopPropagation();
            onCloseTab(tab.path);
          }}
        >
          <Icon name="x" size={12} />
        </button>
      </div>
    {/each}
  </div>

  <div class="repo-tabbar-actions" data-titlebar-control>
    <button
      type="button"
      class="icon-btn sm repo-tab-action"
      data-repo-tab-add
      aria-label="打开或新建仓库"
      disabled={disabled}
      title={effectiveDisabledReason ?? "打开、克隆或新建仓库"}
      onclick={(event) => onAddRepo(event.currentTarget)}
    >
      <Icon name="plus" size={14} />
    </button>

    {#if onReopenClosed && closedCount > 0}
      <button
        type="button"
        class="icon-btn sm repo-tab-action"
        data-repo-tab-reopen
        aria-label="恢复最近关闭的标签"
        disabled={disabled}
        title={effectiveDisabledReason ?? `恢复最近关闭的标签（可恢复 ${closedCount} 个）`}
        onclick={onReopenClosed}
      >
        <Icon name="rotate-ccw" size={13} />
      </button>
    {/if}

    {#if tabs.length > (embedded ? 1 : 0)}
      <button
        type="button"
        class="repo-tab-overflow-btn"
        data-repo-tab-overflow
        aria-label="已打开仓库标签列表"
        aria-haspopup="dialog"
        aria-expanded={overflowOpen}
        disabled={disabled}
        title={effectiveDisabledReason ?? `全部已打开标签（${tabs.length}）`}
        bind:this={overflowAnchor}
        onclick={toggleOverflow}
      >
        <span class="repo-tab-overflow-count">{tabs.length}</span>
        <Icon name="chevron-down" size={12} />
      </button>
    {/if}
  </div>
</nav>

{#if overflowOpen && overflowAnchor}
  <Popover
    anchor={overflowAnchor}
    label="已打开的仓库标签"
    placeholder="筛选已打开的仓库标签…"
    bind:query={overflowQuery}
    bind:active={overflowActive}
    count={filteredOverflowTabs.length}
    width={340}
    maxHeight={420}
    onChoose={chooseOverflowIndex}
    onClose={(refocus) => {
      overflowOpen = false;
      if (refocus) overflowAnchor?.focus();
    }}
  >
    {#snippet list(listId)}
      {#if filteredOverflowTabs.length === 0}
        <div class="repo-overflow-empty">没有匹配的已打开标签</div>
      {:else}
        {#each filteredOverflowTabs as tab, index (tab.key)}
          {@const isActive = !overviewActive && activeKey === tab.key}
          {@const hint = hints.get(tab.key)}
          <div
            id={`${listId}-${index}`}
            role="option"
            aria-selected={isActive}
            data-index={index}
            class="repo-overflow-row"
            class:active={index === overflowActive}
            class:current={isActive}
          >
            <button
              type="button"
              class="repo-overflow-pick"
              onclick={() => chooseOverflowIndex(index)}
            >
              <span class="repo-badge repo-tab-badge" style={`--hue:${hueOf(tab.path)}`} aria-hidden="true">
                {badgeByKey.get(tab.key) ?? "?"}
              </span>
              <span class="repo-overflow-copy">
                <span class="repo-overflow-title">
                  <strong>{tab.name}</strong>
                  {#if hint}<span class="repo-tab-hint">{hint}</span>{/if}
                </span>
                <span class="repo-overflow-sub">{tab.remote && tab.host ? `${tab.host}:${tab.remotePath ?? tab.path}` : displayPath(tab.path)}</span>
              </span>
              <span class="repo-tab-status">
                {#if (tab.conflictCount ?? 0) > 0}
                  <span class="repo-tab-pill danger">!{tab.conflictCount}</span>
                {:else if (tab.dirtyCount ?? 0) > 0}
                  <span class="repo-tab-pill warning">{tab.dirtyCount}</span>
                {/if}
                {#if (tab.ahead ?? 0) > 0}
                  <span class="repo-tab-sync ahead">↑{tab.ahead}</span>
                {/if}
                {#if (tab.behind ?? 0) > 0}
                  <span class="repo-tab-sync behind">↓{tab.behind}</span>
                {/if}
              </span>
            </button>
            <button
              type="button"
              class="icon-btn sm repo-overflow-close"
              aria-label={`从标签栏关闭 ${tab.name}`}
              disabled={disabled}
              title={effectiveDisabledReason ?? `关闭 ${tab.name}`}
              onclick={(event) => {
                event.stopPropagation();
                onCloseTab(tab.path);
              }}
            >
              <Icon name="x" size={12} />
            </button>
          </div>
        {/each}
      {/if}
    {/snippet}
    {#snippet foot()}
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        disabled={disabled}
        title={effectiveDisabledReason ?? "打开多仓项目总览"}
        onclick={() => {
          overflowOpen = false;
          onOpenOverview();
        }}
      >
        <Icon name="layers" size={13} />总览
      </button>
      {#if onReopenClosed && closedCount > 0}
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          disabled={disabled}
          title={effectiveDisabledReason ?? "恢复最近关闭的标签"}
          onclick={() => {
            overflowOpen = false;
            onReopenClosed?.();
          }}
        >
          <Icon name="rotate-ccw" size={13} />恢复最近关闭（{closedCount}）
        </button>
      {/if}
    {/snippet}
  </Popover>
{/if}

{#if tabMenu}
  <ContextMenu
    request={tabMenu}
    returnFocus={tabMenuReturnFocus}
    onClose={() => {
      tabMenu = null;
      tabMenuReturnFocus = null;
    }}
  />
{/if}

<style>
  .repo-tabbar {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    height: var(--control-h-34);
    min-width: 0;
    padding: 0 var(--space-8);
    background: var(--surface-2);
    border-bottom: 1px solid var(--border);
    user-select: none;
    -webkit-user-select: none;
    flex: none;
  }
  .repo-tabbar-macos {
    padding-left: 78px;
  }
  .repo-tabbar-windows {
    padding-right: 138px;
  }

  /* 嵌在标题栏里：像浏览器标签一样排开，新建按钮紧跟最后一个标签。 */
  .repo-tabbar.embedded {
    flex: 0 1 auto;
    height: 100%;
    padding: 0;
    border: 0;
    background: transparent;
  }
  .embedded .repo-tablist {
    flex: 0 1 auto;
  }
  .embedded .repo-tab-overview,
  .embedded .repo-tab-shell {
    height: var(--control-h-28);
  }
  /* 标签按内容取宽，放不下时横向滚动；仓库名始终完整优先，来源线索先省略。 */
  .embedded .repo-tab-shell {
    position: relative;
    flex: none;
    min-width: 0;
  }
  .embedded .repo-tab-name {
    flex: none;
    max-width: 150px;
  }
  .embedded .repo-tab-hint {
    max-width: 84px;
  }
  .embedded .repo-tab-shell.active,
  .embedded .repo-tab-overview.active {
    border-color: var(--border);
  }
  .embedded .repo-tab-shell:not(.active) .repo-tab-main {
    padding-right: var(--space-8);
  }
  /* 后台标签的关闭按钮悬停时才盖上来，平时不占宽度。 */
  .embedded .repo-tab-shell:not(.active) .repo-tab-close {
    position: absolute;
    right: 0;
    background: var(--surface-3);
    opacity: 0;
  }
  .embedded .repo-tab-shell:is(:hover, :focus-within) .repo-tab-close {
    opacity: 1;
  }
  .embedded .repo-tab-overflow-btn {
    border-color: transparent;
    background: transparent;
  }
  .embedded .repo-tab-overflow-btn:hover:not(:disabled) {
    background: var(--hover);
  }

  .repo-tab-overview {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    height: var(--control-h-26);
    padding: 0 var(--space-8);
    border-radius: var(--radius-sm);
    border: 1px solid transparent;
    background: transparent;
    color: var(--fg-muted);
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    white-space: nowrap;
    flex: none;
    transition: var(--transition-colors);
  }
  .repo-tab-overview:hover:not(:disabled) {
    background: var(--hover);
    color: var(--fg);
  }
  .repo-tab-overview.active {
    background: var(--surface);
    border-color: var(--border-strong);
    color: var(--fg);
    box-shadow: var(--shadow-sm);
  }
  .repo-tab-overview:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .repo-tab-overview:disabled {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }

  .repo-tabbar-sep {
    width: 1px;
    height: var(--space-16);
    background: var(--border-strong);
    flex: none;
  }

  .repo-tablist {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    flex: 1 1 auto;
    min-width: 0;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    padding: var(--space-2) 0;
  }
  .repo-tablist::-webkit-scrollbar {
    display: none;
  }

  .repo-tab-shell {
    display: inline-flex;
    align-items: center;
    flex: 0 1 auto;
    min-width: 96px;
    max-width: 240px;
    height: var(--control-h-26);
    border-radius: var(--radius-sm);
    border: 1px solid transparent;
    background: transparent;
    color: var(--fg-muted);
    transition: var(--transition-colors);
  }
  .repo-tab-shell:hover {
    background: var(--hover);
    color: var(--fg);
  }
  .repo-tab-shell.active {
    background: var(--surface);
    border-color: var(--border-strong);
    color: var(--fg);
    box-shadow: var(--shadow-sm);
  }
  .repo-tab-shell.missing {
    color: var(--danger-text);
  }

  .repo-tab-main {
    display: inline-flex;
    align-items: center;
    gap: var(--space-6);
    flex: 1 1 auto;
    min-width: 0;
    height: 100%;
    padding: 0 var(--space-4) 0 var(--space-6);
    border-radius: var(--radius-sm) 0 0 var(--radius-sm);
    color: inherit;
    font-size: var(--text-sm);
    text-align: left;
  }
  .repo-tab-main:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .repo-tab-main:disabled {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }

  .repo-tab-badge {
    width: var(--control-h-18);
    height: var(--control-h-18);
    border-radius: var(--radius-xs);
    font-size: var(--text-micro);
    flex: none;
  }

  .repo-tab-remote {
    display: inline-flex;
    align-items: center;
    color: var(--info-text);
    flex: none;
  }

  .repo-tab-labels {
    display: inline-flex;
    align-items: baseline;
    gap: var(--space-4);
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
  }

  .repo-tab-name {
    font-weight: var(--weight-medium);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .repo-tab-shell.active .repo-tab-name {
    font-weight: var(--weight-semibold);
  }

  .repo-tab-hint {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 0 1 auto;
  }

  .repo-tab-status {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    flex: none;
    font-family: var(--mono);
    font-size: var(--text-micro);
    font-variant-numeric: tabular-nums;
  }

  .repo-tab-edit-dot {
    width: 6px;
    height: 6px;
    border-radius: var(--radius-pill);
    background: var(--accent);
    flex: none;
  }

  .repo-tab-term {
    display: inline-flex;
    align-items: center;
    color: var(--fg-subtle);
  }

  .repo-tab-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--control-h-16);
    height: var(--control-h-16);
    padding: 0 var(--space-4);
    border-radius: var(--radius-pill);
    font-weight: var(--weight-semibold);
    line-height: 1;
  }
  .repo-tab-pill.warning {
    background: var(--warning-soft);
    color: var(--warning-text);
  }
  .repo-tab-pill.danger {
    background: var(--danger-soft);
    color: var(--danger-text);
  }

  .repo-tab-sync {
    font-weight: var(--weight-semibold);
    line-height: 1;
  }
  .repo-tab-sync.ahead {
    color: var(--accent-text);
  }
  .repo-tab-sync.behind {
    color: var(--info-text);
  }

  .repo-tab-close {
    display: inline-grid;
    place-items: center;
    width: var(--control-h-20);
    height: var(--control-h-20);
    margin-right: var(--space-2);
    border-radius: var(--radius-xs);
    color: var(--fg-subtle);
    flex: none;
    transition: var(--transition-colors);
  }
  .repo-tab-close:hover:not(:disabled) {
    background: var(--active);
    color: var(--fg);
  }
  .repo-tab-close:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .repo-tab-close:disabled {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }

  .repo-tabbar-actions {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    flex: none;
  }

  .repo-tab-overflow-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    height: var(--control-h-24);
    padding: 0 var(--space-6);
    border-radius: var(--radius-sm);
    border: 1px solid var(--control-border);
    background: var(--surface);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    transition: var(--transition-colors);
  }
  .repo-tab-overflow-btn:hover:not(:disabled) {
    border-color: var(--control-border-hover);
    color: var(--fg);
  }
  .repo-tab-overflow-btn[aria-expanded="true"] {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .repo-tab-overflow-btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .repo-tab-overflow-btn:disabled {
    opacity: var(--opacity-disabled);
    cursor: not-allowed;
  }

  .repo-overflow-empty {
    padding: var(--space-16);
    text-align: center;
    font-size: var(--text-sm);
    color: var(--fg-subtle);
  }

  .repo-overflow-row {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius-sm);
  }
  .repo-overflow-row.active,
  .repo-overflow-row:hover {
    background: var(--hover);
  }
  .repo-overflow-row.current {
    background: var(--accent-softer);
  }

  .repo-overflow-pick {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex: 1 1 auto;
    min-width: 0;
    padding: var(--space-4);
    text-align: left;
    color: var(--fg);
  }
  .repo-overflow-pick:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .repo-overflow-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1 1 auto;
  }
  .repo-overflow-title {
    display: flex;
    align-items: baseline;
    gap: var(--space-6);
    min-width: 0;
  }
  .repo-overflow-title strong {
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .repo-overflow-sub {
    font-size: var(--text-xs);
    color: var(--fg-subtle);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
