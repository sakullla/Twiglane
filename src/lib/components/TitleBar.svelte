<script lang="ts">
  import { onMount, tick, type Snippet } from "svelte";
  import type { NavigationControls } from "../navigation";
  import { BRAND } from "../brand";
  import { effectiveShortcutLabel, isCustomizedBinding } from "../shortcut-bindings.svelte";
  import type { HistoryCommit, RepoSummary, Theme } from "../types";
  import { menuListKey, menuTriggerKey } from "../menu-keys";
  import { displayPath, hueOf, repoBadgeLetter } from "../ui";
  import {
    WINDOW_PLATFORM,
    closeWindow,
    isWindowMaximized,
    minimizeWindow,
    toggleMaximizeWindow,
    watchWindowMaximized,
    type WindowPlatform,
  } from "../window";
  import { joinMenuGroups, revealInSystemLabel } from "../menu-helpers";
  import BranchPill from "./BranchPill.svelte";
  import BrandMark from "./BrandMark.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
  import SyncControls from "./SyncControls.svelte";
  import type { IconName } from "../icons";

  /**
   * 自绘标题栏：整条为窗口拖拽区（`data-tauri-drag-region` 只落在非交互容器上），
   * 交互控件带 `data-titlebar-control`，因此不会被拖拽命中。
   * 布局：仓库/分支｜命令搜索｜同步（获取/拉取/推送 + 更多同步）｜主题｜设置。品牌只是标识，不可点击（命令面板的入口
   * 是搜索框与 ⌘K，不再在品牌上重复）。没有打开仓库时分支和同步都没有意义，不显示，
   * 只留品牌标识、打开仓库、命令搜索、主题和设置。
   * 刷新、发布分支、只关联上游都不在这里，远程管理与低频同步操作收在「更多同步」菜单里。
   * 仓库与分支弹层由外壳挂载，这里只把触发按钮交出去，并显示展开状态。
   */
  interface Props {
    repo: RepoSummary | null;
    branch: string | null;
    detached?: boolean;
    upstreamMissing?: boolean;
    ahead?: number;
    behind?: number;
    lastSyncFailure?: string | null;
    onResolveConflicts?: () => void;
    navigation?: NavigationControls | null;
    /**
     * 远程核对状态（R3）：live 是刚读到的远程状态，stale 是缓存已过期，off 是从未核对。
     * 折叠状态下的同步按钮必须自己说明这件事，不能只把缓存数字当成刚刚验证过的结论。
     */
    remoteState?: "live" | "stale" | "off";
    /** 上次核对远程的时间（毫秒）；没有可信时间时不显示。 */
    remoteCheckedAtMs?: number | null;
    /** 后台自动获取最近一次失败（R1）：只在同步按钮上标记并在提示里说明原因，成功后由外壳清除。 */
    autoFetchFailure?: { code: string; message: string; at: number } | null;
    pending?: "fetch" | "pull" | "push" | null;
    theme: Theme;
    disabled?: boolean;
    platform?: WindowPlatform;
    openSwitcher?: "repo" | "branch" | null;
    /** 与当前徽标同时可见的仓库名。缺省时只看当前仓库。 */
    repoNames?: string[];
    /** 品牌与仓库之间的上下文位（业务项目）；由外壳提供，没有项目时不占位。 */
    context?: Snippet;
    /** 打开命令面板（搜索框）。品牌标识不再承担这个入口。 */
    onPalette: () => void;
    onRepo: (anchor: HTMLElement) => void;
    onBranch: (anchor: HTMLElement) => void;
    onFetch: () => void;
    onPull: () => void;
    onPush: () => void;
    /** 仓库配置的全部远程名；多于一个时菜单提供「推送到其他远程」。 */
    remotes?: string[];
    /** 当前分支的上游（如 origin/main），用来区分默认推送目标。 */
    upstream?: string | null;
    /** 正在进行可取消的远程操作（获取、拉取、推送、发布）。 */
    remoteBusy?: boolean;
    cancelling?: boolean;
    onSyncOpen?: () => void;
    onPushTo?: (remote: string) => void;
    onPushAll?: () => void;
    onCancelSync?: () => void;
    onRemote: () => void;
    /**
     * 全部本地分支相对上游的汇总（fetch 后更新）：分支按钮上一枚小点和提示文字（同步菜单不再重复）。
     * 只给数量，不列明细；明细在分支弹层的 ↑↓ 徽标里。
     */
    branchSync?: { pull: number; push: number } | null;
    /**
     * 待推送提交的预览（R4）：展开时由外壳读取当前分支的「未推送」范围。
     * 有上游时是 @{upstream}..HEAD，没有上游时是任何远程都还没有的提交（发布时会带上）。
     */
    pendingCommits?: { commits: HistoryCommit[]; truncated: boolean; loading: boolean; error: string | null } | null;
    onLoadPending?: () => void;
    /** 点击待推送的一行：切到提交历史并定位这个提交。 */
    onRevealCommit?: (oid: string) => void;
    /** 安全强推入口（R3）：只在推送被拒绝或本地与上游分叉时由外壳打开。 */
    forcePushAvailable?: boolean;
    onForcePush?: () => void;
    onTheme: (theme: Theme) => void;
    onSettings: () => void;
    /** R9 外部工具入口（仅本地仓库；SSH 远端仓库下由外壳传入禁用原因，灰显并说明仅限本地）。 */
    onOpenExternalEditor?: () => void;
    onOpenExternalTerminal?: () => void;
    externalToolsDisabledReason?: string | null;
    /** 仓库右键补齐：在系统文件管理器/远端文件树中显示、复制仓库路径。 */
    onRevealRepo?: () => void;
    onCopyRepoPath?: () => void;
    /**
     * 仓库菜单里的外部工具入口（R11/R14）：外壳按 menu-helpers 生成带工具名的主项、「用…打开」子菜单、
     * 「设为本仓库默认」与「外部工具设置…」。给出时取代 onOpenExternalEditor / onOpenExternalTerminal 的通用两项。
     */
    externalToolEntries?: ContextMenuEntry[] | null;
    /** 当前生效的提交身份（`名字 <邮箱> · 来源`）；读不到时不显示。 */
    identityLabel?: string | null;
    /** 打开「设置 → 身份档案」。 */
    onIdentity?: () => void;
    /** 「忽略规则…」入口与不可用原因（远端组件过旧）。 */
    onIgnoreRules?: () => void;
    ignoreRulesDisabledReason?: string | null;
    /** 「撤销与恢复…」入口。 */
    onDiscardBackups?: () => void;
    /** R2/R3：实验性多仓工作台模式；开启后仓库切换由 RepoTabBar 承担，避免顶部重复渲染仓库切换按钮。 */
    hideRepoSwitch?: boolean;
    /** 多仓工作台的标签条：直接排在标题栏里，不再另占一行。 */
    tabs?: Snippet;
    /** 分支与同步已显示在侧栏的仓库卡片里时为 true；侧栏收起后回到标题栏。 */
    repoActionsInSidebar?: boolean;
  }

  let {
    repo,
    branch,
    detached = false,
    upstreamMissing = false,
    lastSyncFailure = null,
    onResolveConflicts,
    navigation = null,
    ahead = 0,
    behind = 0,
    remoteState = "off",
    remoteCheckedAtMs = null,
    autoFetchFailure = null,
    pending = null,
    theme,
    disabled = false,
    platform = WINDOW_PLATFORM,
    openSwitcher = null,
    repoNames = [],
    context,
    onPalette,
    onRepo,
    onBranch,
    onFetch,
    onPull,
    onPush,
    remotes = [],
    upstream = null,
    remoteBusy = false,
    cancelling = false,
    onSyncOpen,
    onPushTo,
    onPushAll,
    onCancelSync,
    onRemote,
    branchSync = null,
    pendingCommits = null,
    onLoadPending,
    onRevealCommit,
    forcePushAvailable = false,
    onForcePush,
    onTheme,
    onSettings,
    onOpenExternalEditor,
    onOpenExternalTerminal,
    externalToolsDisabledReason = null,
    onRevealRepo,
    onCopyRepoPath,
    externalToolEntries = null,
    identityLabel = null,
    onIdentity,
    onIgnoreRules,
    ignoreRulesDisabledReason = null,
    onDiscardBackups,
    hideRepoSwitch = false,
    tabs,
    repoActionsInSidebar = false,
  }: Props = $props();

  const THEMES: { id: Theme; label: string; icon: IconName }[] = [
    { id: "light", label: "浅色", icon: "sun" },
    { id: "dark", label: "深色", icon: "moon" },
    { id: "system", label: "跟随系统", icon: "monitor" },
  ];

  // 点外面或按 Esc 都收起，Esc 还把焦点还给触发按钮。
  let themeMenu = $state(false);
  let repoMenu = $state<ContextMenuRequest | null>(null);
  let themeAnchor = $state<HTMLDivElement | null>(null);
  let themeTrigger = $state<HTMLButtonElement | null>(null);
  let maximized = $state(false);
  let badgeNames = $derived(repoNames.length > 0 ? repoNames : repo ? [repo.name] : []);
  let badgeLetter = $derived(repo ? repoBadgeLetter(repo.name, badgeNames) : "");
  let currentTheme = $derived(THEMES.find((item) => item.id === theme) ?? THEMES[1]);
  let hasWindowControl = $derived(platform === "windows");
  let paletteShortcut = $derived(effectiveShortcutLabel("palette.open"));
  let helpShortcut = $derived(effectiveShortcutLabel("dialog.shortcuts"));
  let paletteHelpSuffix = $derived(
    helpShortcut
      ? !isCustomizedBinding("dialog.shortcuts")
        ? `；按 ${helpShortcut} 或 ? 查看快捷键`
        : `；按 ${helpShortcut} 查看快捷键`
      : "",
  );
  $effect(() => {
    if (!themeMenu) return;
    const close = (event: MouseEvent) => {
      if (!themeAnchor?.contains(event.target as Node)) themeMenu = false;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      themeMenu = false;
      themeTrigger?.focus();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key);
    };
  });

  onMount(() => {
    if (platform !== "windows") return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    void isWindowMaximized().then((value) => {
      if (!cancelled) maximized = value;
    });
    void watchWindowMaximized((value) => {
      if (!cancelled) maximized = value;
    }).then((off) => {
      if (cancelled) off();
      else stop = off;
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  });

  function menuItems(): HTMLElement[] {
    return [...(themeAnchor?.querySelectorAll<HTMLElement>(".menu-item:not(:disabled)") ?? [])];
  }

  function toggleTheme(focusEdge: "first" | "last" = "first") {
    themeMenu = !themeMenu;
    if (themeMenu) void tick().then(() => (focusEdge === "last" ? menuItems().at(-1) : menuItems()[0])?.focus());
  }

  function onThemeTriggerKey(event: KeyboardEvent) {
    menuTriggerKey(event, themeMenu, menuItems, toggleTheme);
  }

  function onThemeMenuKey(event: KeyboardEvent) {
    if (menuListKey(event, menuItems) === "leave") {
      themeTrigger?.focus({ preventScroll: true });
      themeMenu = false;
    }
  }

  // 菜单项随菜单卸载，焦点要先回到触发按钮；随后打开的 modal 关闭时才回得来。
  function chooseTheme(next: Theme) {
    themeMenu = false;
    themeTrigger?.focus();
    onTheme(next);
  }

  function repoExternalEntries(): ContextMenuEntry[] {
    if (!repo) return [];
    const remote = Boolean(repo.host || repo.remotePath);
    const identityGroup: ContextMenuEntry[] = [];
    if (identityLabel || onIdentity) {
      identityGroup.push({
        id: "repo-identity",
        label: identityLabel ? `提交身份：${identityLabel}` : "提交身份…",
        icon: "user",
        title: "当前仓库生效的 user.name / user.email 与来源；点击管理身份档案",
        run: () => onIdentity?.(),
      });
    }
    const openGroup: ContextMenuEntry[] = [];
    if (externalToolEntries) {
      openGroup.push(...externalToolEntries);
    } else {
      if (onOpenExternalEditor) {
        openGroup.push({
          id: "external-editor",
          label: "在外部编辑器中打开",
          icon: "code",
          disabledReason: externalToolsDisabledReason ?? undefined,
          run: () => onOpenExternalEditor?.(),
        });
      }
      if (onOpenExternalTerminal) {
        openGroup.push({
          id: "external-terminal",
          label: "在外部终端中打开",
          icon: "terminal",
          disabledReason: externalToolsDisabledReason ?? undefined,
          run: () => onOpenExternalTerminal?.(),
        });
      }
      if (onRevealRepo) {
        openGroup.push({
          id: "reveal-repo",
          label: remote
            ? "在远端文件树中显示"
            : revealInSystemLabel(false, false, platform === "macos" ? "MacIntel" : ""),
          icon: "folder-open",
          run: () => onRevealRepo?.(),
        });
      }
    }
    const repoGroup: ContextMenuEntry[] = [];
    if (onIgnoreRules) {
      repoGroup.push({
        id: "ignore-rules",
        label: "忽略规则…",
        icon: "eye",
        disabledReason: ignoreRulesDisabledReason ?? undefined,
        run: () => onIgnoreRules?.(),
      });
    }
    if (onDiscardBackups) {
      repoGroup.push({
        id: "discard-backups",
        label: "撤销与恢复…",
        icon: "rotate-ccw",
        run: () => onDiscardBackups?.(),
      });
    }
    const copyGroup: ContextMenuEntry[] = [];
    if (onCopyRepoPath) {
      copyGroup.push({
        id: "copy-repo-path",
        label: "复制仓库路径",
        icon: "copy",
        run: () => onCopyRepoPath?.(),
      });
    }
    return joinMenuGroups(identityGroup, openGroup, repoGroup, copyGroup);
  }

  function openRepoContextMenu(point: { x: number; y: number }) {
    const entries = repoExternalEntries();
    if (entries.length === 0 || !repo) return;
    themeMenu = false;
    repoMenu = { x: point.x, y: point.y, entries, label: `${repo.name} 仓库操作` };
  }

  function onRepoContextMenu(event: MouseEvent) {
    const entries = repoExternalEntries();
    if (entries.length === 0 || !repo) return;
    event.preventDefault();
    event.stopPropagation();
    openRepoContextMenu({ x: event.clientX, y: event.clientY });
  }

  function onRepoKeydown(event: KeyboardEvent) {
    if (!isContextKey(event)) return;
    const entries = repoExternalEntries();
    if (entries.length === 0 || !repo) return;
    event.preventDefault();
    event.stopPropagation();
    openRepoContextMenu(pointFor(event.currentTarget as HTMLElement));
  }
</script>

<header
  class="titlebar"
  class:titlebar-macos={platform === "macos"}
  data-experimental-workbench={hideRepoSwitch ? "true" : undefined}
  aria-label="标题栏"
  data-tauri-drag-region
>
  <div class="titlebar-group titlebar-context" data-tauri-drag-region>
    <!-- 品牌只是标识：不可聚焦、不响应点击，仍属于拖拽区。 -->
    <div class="titlebar-brand" data-tauri-drag-region title={`${BRAND.full} · ${BRAND.tagline}`}>
      <BrandMark compact />
    </div>
    {@render context?.()}
    {@render tabs?.()}
    {#if !hideRepoSwitch}
      <button
        type="button"
        class="repo-switch"
        data-titlebar-control
        aria-label={repo ? `当前仓库 ${repo.name}` : "打开仓库"}
        aria-haspopup="dialog"
        aria-expanded={openSwitcher === "repo"}
        title={repo ? `${displayPath(repo.path)}\n点击切换仓库` : "打开一个仓库"}
        onclick={(event) => onRepo(event.currentTarget)}
        oncontextmenu={onRepoContextMenu}
        onkeydown={onRepoKeydown}
      >
        {#if repo}
          <span class="repo-badge" style={`--hue:${hueOf(repo.path)}`} aria-hidden="true">{badgeLetter}</span>
        {/if}
        <span class="repo-switch-text">
          <strong>{repo ? repo.name : "打开仓库"}</strong>
          {#if repo}<span><bdi>{displayPath(repo.path)}</bdi></span>{/if}
        </span>
        <Icon name="chevron-down" size={13} />
      </button>
    {/if}
    {#if repo && !repoActionsInSidebar}
      <BranchPill {branch} {detached} {upstreamMissing} {branchSync} open={openSwitcher === "branch"} {onBranch} />
    {/if}
  </div>

  <span class="titlebar-spacer" data-tauri-drag-region aria-hidden="true"></span>

  {#if navigation}
    {#each ["back", "forward"] as direction}
      {@const back = direction === "back"}
      {@const reason = back ? navigation.backReason : navigation.forwardReason}
      {@const label = back ? "后退" : "前进"}
      {@const shortcut = effectiveShortcutLabel(back ? "file.back" : "file.forward")}
      <button type="button" class="icon-btn sm" data-titlebar-control data-navigate={direction}
        aria-label={label} disabled={Boolean(reason)} title={reason || (shortcut ? label + "（" + shortcut + "）" : label)}
        onclick={() => navigation?.run(back ? "back" : "forward")}>
        <Icon name={back ? "arrow-left" : "arrow-right"} size={14} />
      </button>
    {/each}
  {/if}
  <button
    type="button"
    class="titlebar-palette"
    data-titlebar-control
    aria-label="命令面板"
    title={`搜索命令、切换仓库或分支${paletteShortcut ? `（${paletteShortcut}）` : ""}${paletteHelpSuffix}`}
    onclick={() => onPalette()}
  >
    <Icon name="search" size={13} />
    <span class="titlebar-palette-label">搜索或运行命令</span>
    {#if paletteShortcut}<kbd aria-hidden="true">{paletteShortcut}</kbd>{/if}
  </button>

  <span class="titlebar-spacer" data-tauri-drag-region aria-hidden="true"></span>

  <div class="titlebar-group titlebar-actions" data-tauri-drag-region>
    {#if repo && !repoActionsInSidebar}
      <SyncControls
        {branch}
        {detached}
        {upstreamMissing}
        {ahead}
        {behind}
        {lastSyncFailure}
        {onResolveConflicts}
        {remoteState}
        {remoteCheckedAtMs}
        {autoFetchFailure}
        {pending}
        {disabled}
        {remotes}
        {upstream}
        {remoteBusy}
        {cancelling}
        {pendingCommits}
        {forcePushAvailable}
        {onFetch}
        {onPull}
        {onPush}
        {onSyncOpen}
        {onPushTo}
        {onPushAll}
        {onCancelSync}
        {onRemote}
        {onLoadPending}
        {onRevealCommit}
        {onForcePush}
      />
      <span class="titlebar-sep" aria-hidden="true"></span>
    {/if}

    <div class="titlebar-utilities">
      <div class="menu-anchor" bind:this={themeAnchor}>
        <button
          type="button"
          class="icon-btn titlebar-utility-btn"
          data-titlebar-control
          aria-label={`主题：${currentTheme.label}`}
          aria-haspopup="menu"
          aria-expanded={themeMenu}
          title={`主题：${currentTheme.label}`}
          bind:this={themeTrigger}
          onclick={() => toggleTheme()}
          onkeydown={onThemeTriggerKey}
        >
          <Icon name={currentTheme.icon} size={15} />
        </button>
        {#if themeMenu}
          <div class="menu" role="menu" aria-label="主题" tabindex="-1" onkeydown={onThemeMenuKey}>
            {#each THEMES as item (item.id)}
              <button
                type="button"
                class="menu-item"
                role="menuitemradio"
                aria-checked={theme === item.id}
                onclick={() => chooseTheme(item.id)}
              >
                <Icon name={item.icon} />
                <span>{item.label}</span>
                {#if theme === item.id}<Icon name="check" size={14} />{/if}
              </button>
            {/each}
          </div>
        {/if}
      </div>

      <button
        type="button"
        class="icon-btn titlebar-utility-btn titlebar-settings"
        data-titlebar-control
        aria-label="设置"
        title="打开设置"
        onclick={onSettings}
      >
        <Icon name="settings" size={15} />
      </button>
    </div>

    {#if hasWindowControl}
      <span class="titlebar-sep titlebar-win-sep" aria-hidden="true"></span>
      <div class="titlebar-window-controls" role="group" aria-label="窗口">
        <button type="button" class="titlebar-win-btn" aria-label="最小化窗口" title="最小化" onclick={() => void minimizeWindow()}>
          <Icon name="minus" size={14} />
        </button>
        <button
          type="button"
          class="titlebar-win-btn"
          aria-label={maximized ? "还原窗口" : "最大化窗口"}
          title={maximized ? "还原" : "最大化"}
          onclick={() => void toggleMaximizeWindow()}
        >
          {#if maximized}<Icon name="window-restore" size={13} />{:else}<Icon name="window-maximize" size={13} />{/if}
        </button>
        <button type="button" class="titlebar-win-btn close" aria-label="关闭窗口" title="关闭" onclick={() => void closeWindow()}>
          <Icon name="x" size={14} />
        </button>
      </div>
    {/if}
  </div>
</header>
{#if repoMenu}
  <ContextMenu request={repoMenu} onClose={() => (repoMenu = null)} />
{/if}
