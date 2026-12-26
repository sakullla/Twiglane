<script lang="ts">
  import { onMount, tick } from "svelte";
  import { tabStrip } from "../actions/tabStrip";
  import { tabReorder } from "../actions/tabReorder";
  import { filterRepoTabs, isTabClean, tabDisplayHints, tabKeyFor, tabLocation, type RepoTab } from "../repo-tabs.svelte";
  import { effectiveShortcutLabel, isImeComposing, isTextEntry, matchShortcutCommand } from "../shortcut-bindings.svelte";
  import { BUSY_REASON, displayPath, hueOf, repoBadgeLetter, repoBadgeLetters } from "../ui";
  import { WINDOW_PLATFORM, type WindowPlatform } from "../window";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import EmptyState from "./EmptyState.svelte";
  import Icon from "./Icon.svelte";
  import { hasInteractionLayer } from "../interaction-layers";
  import Popover from "./Popover.svelte";

  interface Props {
    tabs: readonly RepoTab[];
    activePath: string | null;
    openingPath?: string | null;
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
    onMoveTab?: (path: string, index: number) => boolean;
    onTogglePinTab?: (path: string) => void;
    onCloseTab: (path: string) => void | Promise<void>;
    onCloseOtherTabs?: (path: string) => void;
    onCloseTabsToRight?: (path: string) => void;
    onCloseCleanTabs?: () => void;
    onRefreshTab?: (path: string) => void;
    onOpenExternalEditor?: (path: string) => void;
    onOpenTabTerminal?: (path: string) => void;
    onRevealTab?: (path: string) => void;
    onCopyTabPath?: (path: string) => void;
    onReopenClosed?: () => void;
    onAddRepo: (anchor: HTMLElement) => void;
    onOpenOverview: () => void;
  }

  let {
    tabs,
    activePath,
    openingPath = null,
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
    onMoveTab,
    onTogglePinTab,
    onCloseTab,
    onCloseOtherTabs,
    onCloseTabsToRight,
    onCloseCleanTabs,
    onRefreshTab,
    onOpenExternalEditor,
    onOpenTabTerminal,
    onRevealTab,
    onCopyTabPath,
    onReopenClosed,
    onAddRepo,
    onOpenOverview,
  }: Props = $props();

  let addButton = $state<HTMLButtonElement>();
  let tablistEl = $state<HTMLDivElement | null>(null);
  let overflowAnchor = $state<HTMLButtonElement | null>(null);
  let overflowOpen = $state(false);
  let overflowQuery = $state("");
  let overflowActive = $state(0);
  let tabMenu = $state<ContextMenuRequest | null>(null);
  let moveAnnouncement = $state("");
  const sortable = $derived(!!onMoveTab && tabs.length > 1 && !disabled);
  let tabMenuReturnFocus = $state<HTMLElement | null>(null);

  const overviewKeys = $derived(effectiveShortcutLabel("workbench.overview"));
  const reopenKeys = $derived(effectiveShortcutLabel("workbench.reopen"));
  const listKeys = $derived(effectiveShortcutLabel("workbench.tabs"));
  const openingKey = $derived(openingPath ? tabKeyFor(openingPath) : null);
  let activeKey = $derived(activePath ? tabKeyFor(activePath) : null);
  let activeTabIndex = $derived(activeKey ? tabs.findIndex((tab) => tab.key === activeKey) : -1);
  let rovingIndex = $derived(activeTabIndex >= 0 ? activeTabIndex : 0);
  let pinnedCount = $derived(tabs.reduce((count, tab) => count + (tab.pinned ? 1 : 0), 0));
  let effectiveDisabledReason = $derived(disabled ? (disabledReason || BUSY_REASON) : undefined);
  let badgeLetters = $derived(repoBadgeLetters(tabs.map((tab) => tab.name)));
  let badgeByKey = $derived(new Map(tabs.map((tab, index) => [tab.key, badgeLetters[index] ?? "?"])));
  let hints = $derived(tabDisplayHints(tabs));

  const filteredOverflowTabs = $derived(filterRepoTabs(tabs, overflowQuery, hints));
  let lastQuery = "";
  $effect.pre(() => {
    if (lastQuery !== overflowQuery) {
      lastQuery = overflowQuery;
      overflowActive = 0;
    } else if (overflowActive >= filteredOverflowTabs.length) {
      overflowActive = Math.max(0, filteredOverflowTabs.length - 1);
    }
  });

  $effect(() => {
    if (tabs.length === 0 || disabled || (embedded && tabs.length === 1)) {
      overflowOpen = false;
    }
    if (disabled) {
      tabMenu = null;
      tabMenuReturnFocus = null;
    }
  });

  async function closeTab(tab: RepoTab) {
    if (disabled) return;
    const index = tabs.findIndex((item) => item.key === tab.key);
    const fromStrip = tablistEl?.contains(document.activeElement);
    const fromOverflow = overflowOpen;
    await onCloseTab(tab.path);
    await tick();
    // 取消或切换失败时保留原焦点。关闭成功后允许用户继续用键盘按顺序整理标签。
    if (document.activeElement !== document.body || hasInteractionLayer()) return;
    if (overflowOpen) return;
    if (fromStrip || fromOverflow) {
      if (tabs.length) focusTabAt(Math.min(index, tabs.length - 1));
      else addButton?.focus();
    }
  }

  function tabTooltip(tab: RepoTab): string {
    const lines = [tab.pinned ? `${tab.name}（已固定）` : tab.name];
    lines.push(displayPath(tabLocation(tab)));
    if (openingKey === tab.key) lines.push("正在打开仓库…");
    if (tab.missing) {
      lines.push("状态异常：仓库目录缺失，请核对位置");
    } else if (tab.note && tab.checkedAtMs === null) {
      lines.push(`状态异常：${tab.note}`);
    } else if (tab.note) {
      lines.push(tab.note);
    } else if (tab.dirtyCount === null) {
      lines.push("状态：尚未核对");
    }
    if (tab.branch) lines.push(`分支：${tab.branch}`);
    else if (tab.detached) lines.push(`游离 HEAD：${tab.detached.slice(0, 7)}`);
    if (tab.linked) lines.push("附属工作树（worktree）");
    if ((tab.conflictCount ?? 0) > 0) {
      lines.push(`冲突：${tab.conflictCount} 个文件`);
    } else if ((tab.dirtyCount ?? 0) > 0) {
      lines.push(`未提交改动：${tab.dirtyCount} 个文件`);
    } else if (!tab.missing && !tab.note && tab.dirtyCount === 0) {
      lines.push("工作区：干净");
    }
    if ((tab.ahead ?? 0) > 0 || (tab.behind ?? 0) > 0) {
      lines.push(`同步：待推送 ${tab.ahead ?? 0} · 待拉取 ${tab.behind ?? 0}`);
    } else if (!tab.missing && !tab.note && tab.dirtyCount !== null && tab.ahead === 0 && tab.behind === 0) {
      lines.push("同步：与本地上游记录一致");
    }
    if (tab.hasUnsavedEdits) lines.push("存在未保存的文件编辑草稿");
    if (tab.hasActiveTerminal) lines.push("存在运行中的终端会话");
    if (sortable) lines.push("拖动或按 Shift + ← / → 调整顺序");
    return lines.join("\n");
  }

  function focusTabAt(index: number) {
    if (tabs.length === 0) return;
    const clamped = ((index % tabs.length) + tabs.length) % tabs.length;
    const target = tablistEl?.querySelector<HTMLElement>(`[data-tab-index="${clamped}"]`);
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  async function moveTab(path: string, destination: number) {
    if (!sortable || !onMoveTab?.(path, destination)) return;
    await tick();
    const moved = tabs[destination];
    if (moved?.path !== path || disabled) return;
    moveAnnouncement = `${moved.name} 已移到第 ${destination + 1} 个，共 ${tabs.length} 个标签`;
    if (!hasBlockingOverlay()) focusTabAt(destination);
  }

  function onTabKeyDown(event: KeyboardEvent, index: number, tab: RepoTab) {
    if (isImeComposing(event) || event.altKey || event.ctrlKey || event.metaKey || disabled) return;
    if (event.shiftKey && sortable && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      const minIndex = tab.pinned ? 0 : pinnedCount;
      const maxIndex = tab.pinned ? pinnedCount - 1 : tabs.length - 1;
      const next = event.key === "Home" ? minIndex : event.key === "End" ? maxIndex :
        index + (event.key === "ArrowLeft" ? -1 : 1);
      if (next >= minIndex && next <= maxIndex && next !== index) void moveTab(tab.path, next);
      return;
    }
    if (event.key === "Delete" && !event.shiftKey && !event.repeat) {
      event.preventDefault();
      void closeTab(tab);
      return;
    }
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
      const trigger = event.currentTarget as HTMLElement;
      openTabContextMenu(tab, anchorPointBelow(trigger, pointFor(trigger)), trigger);
    }
  }

  /** 将右键菜单锚定在标签底部之下，避免菜单盖住标题栏中的标签名。 */
  function anchorPointBelow(trigger: Element, point: { x: number; y: number }): { x: number; y: number } {
    const rect = trigger.getBoundingClientRect();
    return { x: point.x, y: Math.max(point.y, rect.bottom + 2) };
  }

  function openTabContextMenu(tab: RepoTab, point: { x: number; y: number }, trigger: HTMLElement | null) {
    const isCurrent = !overviewActive && activeKey === tab.key;
    const tabIndex = tabs.findIndex((item) => item.key === tab.key);
    const minIndex = tab.pinned ? 0 : pinnedCount;
    const maxIndex = tab.pinned ? pinnedCount - 1 : tabs.length - 1;
    const missingReason = tab.missing ? "仓库目录缺失" : undefined;

    const entries: ContextMenuEntry[] = [
      {
        id: "tab-activate",
        label: "切换到此仓库标签",
        icon: "folder-open",
        disabledReason: isCurrent ? "当前已位于此标签" : effectiveDisabledReason,
        run: () => onSelectTab(tab.path),
      },
    ];

    if (onTogglePinTab) {
      entries.push({
        id: "tab-pin",
        label: tab.pinned ? "取消固定标签" : "固定标签",
        icon: "pin",
        disabledReason: effectiveDisabledReason,
        run: () => onTogglePinTab?.(tab.path),
      });
    }

    if (onRefreshTab) {
      entries.push({
        id: "tab-refresh",
        label: "刷新状态",
        icon: "refresh",
        disabledReason: missingReason ?? effectiveDisabledReason,
        run: () => onRefreshTab?.(tab.path),
      });
    }

    const hasRepoActions = Boolean(onOpenExternalEditor || onOpenTabTerminal || onRevealTab || onCopyTabPath);
    if (hasRepoActions) {
      entries.push({ separator: true });
      if (onOpenExternalEditor) {
        entries.push({
          id: "tab-external-editor",
          label: "在外部编辑器中打开",
          icon: "code",
          disabledReason: missingReason ?? effectiveDisabledReason,
          run: () => onOpenExternalEditor?.(tab.path),
        });
      }
      if (onOpenTabTerminal) {
        entries.push({
          id: "tab-terminal",
          label: "在终端中打开",
          icon: "terminal",
          disabledReason: missingReason ?? effectiveDisabledReason,
          run: () => onOpenTabTerminal?.(tab.path),
        });
      }
      if (onRevealTab) {
        entries.push({
          id: "tab-reveal",
          label: "在文件管理器中显示",
          icon: "folder-open",
          disabledReason: tab.remote ? "远端 SSH 仓库无法在本地文件管理器中显示" : (missingReason ?? effectiveDisabledReason),
          run: () => onRevealTab?.(tab.path),
        });
      }
      if (onCopyTabPath) {
        entries.push({
          id: "tab-copy-path",
          label: "复制路径",
          icon: "copy",
          disabledReason: effectiveDisabledReason,
          run: () => onCopyTabPath?.(tab.path),
        });
      }
    }

    if (onMoveTab && tabs.length > 1) {
      entries.push(
        { separator: true },
        {
          id: "tab-move-first", label: "移到最前", icon: "arrow-left", shortcut: "Shift+Home",
          disabledReason: tabIndex <= minIndex ? (tab.pinned ? "已经是第一个固定标签" : "已经是第一个标签") : effectiveDisabledReason,
          run: () => void moveTab(tab.path, minIndex),
        },
        {
          id: "tab-move-last", label: "移到最后", icon: "arrow-right", shortcut: "Shift+End",
          disabledReason: tabIndex >= maxIndex ? (tab.pinned ? "已经是最后一个固定标签" : "已经是最后一个标签") : effectiveDisabledReason,
          run: () => void moveTab(tab.path, maxIndex),
        },
      );
    }

    entries.push(
      { separator: true },
      {
        id: "tab-close",
        label: "关闭此标签",
        icon: "x",
        disabledReason: effectiveDisabledReason,
        run: () => void closeTab(tab),
      },
    );

    if (onCloseOtherTabs) {
      const hasOtherClosable = tabs.some((item) => item.key !== tab.key && !item.pinned);
      entries.push({
        id: "tab-close-others",
        label: "关闭其他标签",
        icon: "layers",
        disabledReason: !hasOtherClosable ? "没有其他可关闭的标签" : effectiveDisabledReason,
        run: () => onCloseOtherTabs?.(tab.path),
      });
    }

    if (onCloseTabsToRight) {
      const hasRightClosable = tabIndex >= 0 && tabs.slice(tabIndex + 1).some((item) => !item.pinned);
      entries.push({
        id: "tab-close-right",
        label: "关闭右侧标签",
        icon: "arrow-right",
        disabledReason: !hasRightClosable ? "右侧没有可关闭的标签" : effectiveDisabledReason,
        run: () => onCloseTabsToRight?.(tab.path),
      });
    }

    if (onCloseCleanTabs) {
      const hasCleanClosable = tabs.some((item) => isTabClean(item));
      entries.push({
        id: "tab-close-clean",
        label: "关闭干净标签",
        icon: "eraser",
        disabledReason: !hasCleanClosable ? "没有可关闭的干净标签" : effectiveDisabledReason,
        run: () => onCloseCleanTabs?.(),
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
    void closeTab(tab);
  }

  export function openList() {
    if (!overflowOpen && overflowAnchor) toggleOverflow();
  }

  function toggleOverflow() {
    if (disabled) return;
    if (overflowOpen) {
      overflowOpen = false;
      return;
    }
    lastQuery = overflowQuery = "";
    const currentIndex = activeKey ? tabs.findIndex((tab) => tab.key === activeKey) : 0;
    overflowActive = Math.max(0, currentIndex);
    overflowOpen = true;
  }

  function chooseOverflowIndex(index: number) {
    const target = filteredOverflowTabs[index];
    if (!target || disabled) return;
    overflowOpen = false;
    onSelectTab(target.path);
    void tick().then(() => {
      if (document.activeElement === document.body && !hasInteractionLayer()) {
        const position = tabs.findIndex((item) => item.key === target.key);
        if (position >= 0) focusTabAt(position);
      }
    });
  }

  function hasBlockingOverlay(): boolean {
    return overflowOpen || tabMenu !== null || hasInteractionLayer();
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

      // 嵌入应用时由统一命令表处理恢复和改绑，避免同一次按键连开两个仓库。
      if (!embedded && matchShortcutCommand(event) === "workbench.reopen" && closedCount > 0 && onReopenClosed) {
        event.preventDefault();
        if (!event.repeat) onReopenClosed();
        return;
      }

      // Alt+1..9：按编号直达仓库标签（避开 App.svelte 默认的 Mod+1..5 主视图快捷键）。
      const digit = altDigitFromEvent(event);
      if (digit !== null && tabs.length > 0 && !matchShortcutCommand(event)) {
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
    <Icon name="overview" size={14} />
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
    use:tabStrip
    use:tabReorder={sortable && !overflowOpen && !tabMenu ? moveTab : undefined}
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
        class:pinned={!!tab.pinned}
        class:missing={tab.missing}
        data-repo-tab={tab.path}
        data-pinned={tab.pinned ? "true" : undefined}
        data-opening={openingKey === tab.key ? "true" : undefined}
        data-active={isActive ? "true" : undefined}
        data-titlebar-control
      >
        <button
          type="button"
          role="tab"
          class="repo-tab-main"
          data-tab-index={index}
          aria-selected={isActive}
          aria-keyshortcuts={sortable ? "Shift+ArrowLeft Shift+ArrowRight Shift+Home Shift+End" : undefined}
          aria-busy={openingKey === tab.key ? "true" : undefined}
          tabindex={index === rovingIndex ? 0 : -1}
          disabled={disabled}
          title={effectiveDisabledReason ?? tabTooltip(tab)}
          onclick={() => onSelectTab(tab.path)}
          onauxclick={(event) => onTabAuxClick(event, tab)}
          onkeydown={(event) => onTabKeyDown(event, index, tab)}
          oncontextmenu={(event) => {
            event.preventDefault();
            openTabContextMenu(tab, anchorPointBelow(event.currentTarget, { x: event.clientX, y: event.clientY }), event.currentTarget);
          }}
        >
          <span class="repo-badge repo-tab-badge" style={`--hue:${hueOf(tab.path)}`} aria-hidden="true">
            <!-- 标签上名字就在徽标旁边，嵌入标题栏时直接用首字符；区分字符留给没有名字可看的地方。 -->
            {#if openingKey === tab.key}
              <span class="spinner"></span>
            {:else}
              {embedded ? repoBadgeLetter(tab.name, [tab.name]) : (badgeLetters[index] ?? "?")}
            {/if}
          </span>
          {#if tab.pinned}
            <span class="repo-tab-pin-mark" data-tab-pinned title="已固定标签" aria-label="已固定标签">
              <Icon name="pin" size={11} />
            </span>
          {/if}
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
            {#if tab.missing}
              <span class="repo-tab-pill danger" data-tab-missing aria-label="仓库目录缺失">缺失</span>
            {:else if tab.note && tab.checkedAtMs === null}
              <span class="repo-tab-pill warning" data-tab-unknown aria-label="状态待核对">?</span>
            {:else if hasConflicts}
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
        {#if tab.pinned && onTogglePinTab}
          <button
            type="button"
            class="repo-tab-close repo-tab-unpin"
            aria-label={`取消固定标签 ${tab.name}`}
            tabindex="-1"
            disabled={disabled}
            title={effectiveDisabledReason ?? `取消固定 ${tab.name}`}
            onclick={(event) => {
              event.stopPropagation();
              onTogglePinTab?.(tab.path);
            }}
          >
            <Icon name="pin" size={11} />
          </button>
        {:else}
          <button
            type="button"
            class="repo-tab-close"
            aria-label={`关闭标签 ${tab.name}`}
            tabindex="-1"
            disabled={disabled}
            title={effectiveDisabledReason ?? `关闭 ${tab.name}`}
            onclick={(event) => {
              event.stopPropagation();
              void closeTab(tab);
            }}
          >
            <Icon name="x" size={12} />
          </button>
        {/if}
      </div>
    {/each}
  </div>

  <span class="sr-only" role="status">{moveAnnouncement}</span>
  <div class="repo-tabbar-actions" data-titlebar-control>
    <button
      type="button"
      class="icon-btn sm repo-tab-action"
      bind:this={addButton}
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
        title={effectiveDisabledReason ?? `恢复最近关闭的标签（可恢复 ${closedCount} 个）${reopenKeys ? " · " + reopenKeys : ""}`}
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
        title={effectiveDisabledReason ?? `全部已打开标签（${tabs.length}）${listKeys ? " · " + listKeys : ""}`}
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
    width={424}
    maxHeight={500}
    onChoose={chooseOverflowIndex}
    onClose={(refocus) => {
      overflowOpen = false;
      if (refocus) overflowAnchor?.focus();
    }}
  >
    {#snippet list(listId)}
      {#if filteredOverflowTabs.length === 0}
        <EmptyState
          compact
          announce
          icon="search"
          title="没有匹配的已打开标签"
          description={overflowQuery ? "可以调整筛选词或清除条件。" : null}
          secondaryAction={overflowQuery ? { label: "清除筛选", icon: "x", run: () => { overflowQuery = ""; } } : null}
        />
      {:else}
        {#each filteredOverflowTabs as tab, index (tab.key)}
          {@const isActive = !overviewActive && activeKey === tab.key}
          {@const hint = hints.get(tab.key)}
          {@const ref = tab.branch ?? tab.detached?.slice(0, 7)}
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
              title={tabTooltip(tab)}
              tabindex="-1"
              onclick={() => chooseOverflowIndex(index)}
            >
              <span class="repo-badge repo-tab-badge" style={`--hue:${hueOf(tab.path)}`} aria-hidden="true">
                {badgeByKey.get(tab.key) ?? "?"}
              </span>
              <span class="repo-overflow-copy">
                <span class="repo-overflow-title">
                  <strong>{tab.name}</strong>
                  {#if tab.pinned}<span class="repo-tab-pin-badge">已固定</span>{/if}
                  {#if ref || hint}
                    <span class="repo-tab-hint">
                      {#if ref}<Icon name="branch" size={11} />{/if}
                      <span class="truncate">{ref ?? hint}</span>
                    </span>
                  {/if}
                </span>
                <span class="repo-overflow-sub" dir="rtl"><bdi dir="ltr">{displayPath(tabLocation(tab))}</bdi></span>
              </span>
              <span class="repo-tab-status">
                {#if isActive}<Icon name="check" size={13} />{/if}
                {#if tab.hasUnsavedEdits}<span class="repo-tab-edit-dot" aria-label="未保存的编辑"></span>{/if}
                {#if tab.hasActiveTerminal}<Icon name="terminal" size={12} />{/if}
                {#if tab.missing}
                  <span class="repo-tab-pill danger">缺失</span>
                {:else if tab.note && tab.checkedAtMs === null}
                  <span class="repo-tab-pill warning">待核对</span>
                {:else if (tab.conflictCount ?? 0) > 0}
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
                void closeTab(tab);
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
        title={effectiveDisabledReason ?? ("打开多仓项目总览" + (overviewKeys ? " · " + overviewKeys : ""))}
        onclick={() => {
          overflowOpen = false;
          onOpenOverview();
        }}
      >
        <Icon name="overview" size={13} />总览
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
    flex: 0 1 auto;
    min-width: 0;
    max-width: 144px;
  }
  .embedded .repo-tab-hint {
    flex: 0 2 auto;
    max-width: 80px;
  }
  .embedded .repo-tab-shell.active,
  .embedded .repo-tab-overview.active {
    border-color: var(--border);
  }
  /* 关闭按钮有独立命中区。切换和悬停时不挤动标签，也不盖住同步计数。 */
  .embedded .repo-tab-shell .repo-tab-close { width: var(--control-h-22); }
  @media (hover: hover) and (pointer: fine) {
    .embedded .repo-tab-shell:not(.active, .pinned, :hover, :focus-within) .repo-tab-close {
      opacity: 0;
      pointer-events: none;
    }
  }
  .embedded .repo-tab-shell.pinned .repo-tab-unpin {
    color: var(--accent-text);
  }
  @media (max-width: 1180px) {
    .embedded .repo-tab-shell {
      min-width: 82px;
      max-width: 204px;
    }
    .embedded .repo-tab-name {
      max-width: 108px;
    }
    .embedded .repo-tab-hint {
      max-width: 56px;
    }
  }
  @media (max-width: 960px) {
    .embedded .repo-tab-shell {
      min-width: 68px;
      max-width: 172px;
    }
    .embedded .repo-tab-name {
      max-width: 82px;
    }
    .embedded .repo-tab-hint {
      display: none;
    }
    .embedded .repo-tab-status {
      gap: var(--space-2);
    }
    .embedded .repo-tab-pill {
      min-width: var(--control-h-16);
      padding: 0 var(--space-4);
    }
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
  .repo-tab-overview .count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--control-h-18);
    height: var(--control-h-18);
    padding: 0 var(--space-4);
    border-radius: var(--radius-pill);
    background: var(--warning-soft);
    color: var(--warning-text);
    font-size: var(--text-micro);
    font-weight: var(--weight-semibold);
    font-variant-numeric: tabular-nums;
    line-height: 1;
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
  .repo-tablist:global(:is([data-clipped-start], [data-clipped-end])) {
    --fade-left: 0px;
    --fade-right: 0px;
    mask-image: linear-gradient(to right, transparent, var(--fg) var(--fade-left), var(--fg) calc(100% - var(--fade-right)), transparent);
    scroll-padding-inline: var(--space-12);
    overscroll-behavior-x: contain;
  }
  .repo-tablist:global([data-clipped-start]) { --fade-left: 12px; }
  .repo-tablist:global([data-clipped-end]) { --fade-right: 12px; }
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
  .repo-tablist:global([data-reordering]),
  .repo-tablist:global([data-reordering]) button { cursor: grabbing; }
  .repo-tablist:global([data-reordering]) .repo-tab-close {
    visibility: hidden;
    pointer-events: none;
  }
  .repo-tab-shell:global([data-lifted]) {
    background: var(--surface-3);
    box-shadow: none;
    border-color: transparent;
  }
  .repo-tab-shell:global([data-lifted]) .repo-tab-main {
    position: relative;
    z-index: 2;
    transform: translateX(var(--tab-offset, 0px));
    background: var(--surface);
    box-shadow: var(--shadow-sm), inset 0 0 0 1px var(--control-border-hover);
    border-radius: var(--radius-sm);
    opacity: .88;
    color: var(--fg);
  }
  .repo-tab-shell:global([data-insert]) { position: relative; }
  .repo-tab-shell:global([data-insert])::after {
    content: "";
    position: absolute;
    z-index: 3;
    inset-block: 0;
    width: 3px;
    background: var(--accent);
    border-radius: var(--radius-pill);
    pointer-events: none;
  }
  .repo-tab-shell:global([data-insert="before"])::after { left: -1px; }
  .repo-tab-shell:global([data-insert="after"])::after { right: -1px; }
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
  .repo-tab-shell.pinned:not(.active) {
    background: var(--surface-3);
    border-color: var(--border);
  }
  .repo-tab-shell.missing {
    color: var(--danger-text);
  }
  .repo-tab-pin-mark {
    display: inline-flex;
    align-items: center;
    color: var(--accent-text);
    flex: none;
  }
  .repo-tab-pin-badge {
    flex: none;
    padding: 0 var(--space-4);
    border-radius: var(--radius-xs);
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: var(--text-micro);
    font-weight: var(--weight-medium);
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
    width: var(--control-h-24);
    height: var(--control-h-24);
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

  .repo-overflow-row {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding: var(--space-4) var(--space-6);
    border-radius: var(--radius);
  }
  .repo-overflow-row.active,
  .repo-overflow-row:hover {
    background: var(--hover);
  }
  .repo-overflow-row.active { box-shadow: inset 2px 0 0 var(--accent); }
  .repo-overflow-row.current .repo-tab-status { color: var(--accent-text); }
  .repo-overflow-row.current strong { color: var(--accent-text); }
  .repo-overflow-row .repo-tab-badge { width: 28px; height: 28px; }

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
    gap: var(--space-2);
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
  .repo-overflow-title .repo-tab-hint {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    min-width: 0;
    max-width: 48%;
  }
  .repo-overflow-title strong {
    font-size: var(--text-base);
    font-weight: var(--weight-medium);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .repo-overflow-sub {
    text-align: left;
    font-size: var(--text-sm);
    color: var(--fg-subtle);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
