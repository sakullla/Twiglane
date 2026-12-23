<script lang="ts">
  import { onMount, tick, type Snippet } from "svelte";
  import type { NavigationControls } from "../navigation";
  import { syncAdvice } from "../sync-feedback";
  import { BRAND } from "../brand";
  import { effectiveShortcutLabel, isCustomizedBinding } from "../shortcut-bindings.svelte";
  import type { HistoryCommit, RepoSummary, Theme } from "../types";
  import { BUSY_REASON, displayPath, hueOf, repoBadgeLetter } from "../ui";
  import {
    WINDOW_PLATFORM,
    closeWindow,
    isWindowMaximized,
    minimizeWindow,
    toggleMaximizeWindow,
    watchWindowMaximized,
    type WindowPlatform,
  } from "../window";
  import { formatCheckedAt, pendingPushTitle } from "../labels";
  import { shortOid } from "../history";
  import { joinMenuGroups, revealInSystemLabel } from "../menu-helpers";
  import BrandMark from "./BrandMark.svelte";
  import ContextMenu, { isContextKey, pointFor, type ContextMenuEntry, type ContextMenuRequest } from "./ContextMenu.svelte";
  import Icon from "./Icon.svelte";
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
    remoteState: recordedState = "off",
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
  }: Props = $props();

  const THEMES: { id: Theme; label: string; icon: IconName }[] = [
    { id: "light", label: "浅色", icon: "sun" },
    { id: "dark", label: "深色", icon: "moon" },
    { id: "system", label: "跟随系统", icon: "monitor" },
  ];

  // 两个下拉共用一份关闭逻辑：点外面或按 Esc 都收起，Esc 还把焦点还给触发按钮。
  let openMenu = $state<"theme" | "sync" | null>(null);
  let repoMenu = $state<ContextMenuRequest | null>(null);
  let themeMenu = $derived(openMenu === "theme");
  let syncMenu = $derived(openMenu === "sync");
  let themeAnchor = $state<HTMLDivElement | null>(null);
  let syncAnchor = $state<HTMLDivElement | null>(null);
  let themeTrigger = $state<HTMLButtonElement | null>(null);
  let syncTrigger = $state<HTMLButtonElement | null>(null);
  let maximized = $state(false);
  /** 同步菜单里待推送提交列表是否展开；菜单每次打开都从收起开始。 */
  let pendingOpen = $state(false);
  let showPending = $derived(Boolean(onLoadPending) && Boolean(branch) && !detached && (ahead > 0 || upstreamMissing));
  let pendingToggle = $derived(
    upstreamMissing ? "查看将发布的提交" : `查看 ${ahead} 个待推送提交`,
  );
  let pendingHeading = $derived(
    pendingCommits && !pendingCommits.loading && !pendingCommits.error
      ? pendingPushTitle(pendingCommits.commits.length, !upstreamMissing, pendingCommits.truncated)
      : upstreamMissing
        ? "将发布的提交"
        : `待推送 ${ahead} 个提交`,
  );
  /** 「有 X 个分支需要拉取 · Y 个需要推送」；都为 0 时为空。 */
  let branchSyncText = $derived(
    [
      branchSync && branchSync.pull > 0 ? `${branchSync.pull} 个分支需要拉取` : "",
      branchSync && branchSync.push > 0 ? `${branchSync.push} 个分支需要推送` : "",
    ]
      .filter(Boolean)
      .join(" · "),
  );

  let badgeNames = $derived(repoNames.length > 0 ? repoNames : repo ? [repo.name] : []);
  let badgeLetter = $derived(repo ? repoBadgeLetter(repo.name, badgeNames) : "");
  let currentTheme = $derived(THEMES.find((item) => item.id === theme) ?? THEMES[1]);
  let hasWindowControl = $derived(platform === "windows");
  let branchText = $derived(branch ?? "无分支");
  let branchShortcut = $derived(effectiveShortcutLabel("branch.switch"));
  let paletteShortcut = $derived(effectiveShortcutLabel("palette.open"));
  let helpShortcut = $derived(effectiveShortcutLabel("dialog.shortcuts"));
  let pullShortcut = $derived(effectiveShortcutLabel("sync.pull"));
  let pushShortcut = $derived(effectiveShortcutLabel("sync.push"));
  let paletteHelpSuffix = $derived(
    helpShortcut
      ? !isCustomizedBinding("dialog.shortcuts")
        ? `；按 ${helpShortcut} 或 ? 查看快捷键`
        : `；按 ${helpShortcut} 查看快捷键`
      : "",
  );
  let branchTitle = $derived(
    `当前分支：${branchText}${detached ? "（游离 HEAD）" : upstreamMissing ? "（未关联上游）" : ""}${branchSyncText ? `\n${branchSyncText}（在分支列表里右键可直接拉取或推送）` : ""}\n点击切换分支${branchShortcut ? `（${branchShortcut}）` : ""}`,
  );
  let upstreamRemote = $derived(upstream ? upstream.slice(0, Math.max(0, upstream.indexOf("/"))) || null : null);
  let pushTarget = $derived(upstream ?? (remotes[0] ? `${remotes[0]}（发布）` : null));
  let otherRemotes = $derived(remotes.filter((name) => name !== upstreamRemote));
  // 失败后沿用上次计数与时间，避免把缓存显示为刚刚核对的远程结果。
  const remoteState = $derived(
    recordedState === "live" && (lastSyncFailure || autoFetchFailure)
      ? remoteCheckedAtMs ? "stale" : "off"
      : recordedState,
  );
  /** 上次核对远程的时间；没有可信时间戳时不编造时间。 */
  let checkedText = $derived(
    remoteState !== "off" && remoteCheckedAtMs ? formatCheckedAt(remoteCheckedAtMs) : "",
  );
  /** 计数只代表「相对已记录上游」的对比，核对的时效必须跟着一起说（R3）。 */
  let remoteNote = $derived(
    remoteState === "live"
      ? checkedText
        ? `，已于 ${checkedText} 检查`
        : "，已检查远程"
      : remoteState === "stale"
        ? `，远程状态已过期${checkedText ? `（上次检查 ${checkedText}）` : ""}`
        : "，未核对远程",
  );
  let remoteHint = $derived(
    remoteState === "live"
      ? `远程状态：${checkedText ? `已于 ${checkedText} 检查` : "已检查"}`
      : remoteState === "stale"
        ? `远程状态：已过期${checkedText ? `，上次检查 ${checkedText}` : ""}；计数不代表最新`
        : "远程状态：未核对；计数只反映记录的对比",
  );
  let autoFetchHint = $derived(
    autoFetchFailure ? `自动获取失败（${formatCheckedAt(autoFetchFailure.at)}）：${autoFetchFailure.message}` : "",
  );
  let advice = $derived(syncAdvice({
    detached, upstreamMissing, ahead, behind, live: remoteState === "live",
    failure: lastSyncFailure ?? autoFetchFailure?.code ?? (onResolveConflicts ? "conflict" : null),
  }));
  let syncSummary = $derived(
    pending !== null
      ? "进行中"
      : ahead > 0 || behind > 0
        ? `领先 ${ahead}，落后 ${behind}${remoteNote}`
        : `${detached ? "游离 HEAD" : upstreamMissing ? "未关联上游" : "与上游一致"}${remoteNote}`,
  );
  let hasExtraRemotes = $derived(remotes.length > 1 && Boolean(branch) && otherRemotes.length > 0);
  let hasForcePush = $derived(Boolean(forcePushAvailable && onForcePush));
  let hasCancelSync = $derived(Boolean(remoteBusy && onCancelSync));
  let fetchTitle = $derived(
    disabled
      ? `${BUSY_REASON}${autoFetchHint ? `\n${autoFetchHint}` : ""}`
      : `获取更新：下载远程分支与提交，不改本地文件\n${remoteHint}${autoFetchHint ? `\n${autoFetchHint}` : ""}`,
  );
  let pullTitle = $derived(
    disabled
      ? BUSY_REASON
      : `拉取${behind > 0 ? ` ${behind} 个提交` : ""}${pullShortcut ? `（${pullShortcut}）` : ""}\n能快进就快进；分叉时再选择合并或变基\n${remoteHint}`,
  );
  let pushTitle = $derived(
    disabled
      ? BUSY_REASON
      : `推送${ahead > 0 ? ` ${ahead} 个提交` : ""}${pushTarget ? `到 ${pushTarget}` : ""}${pushShortcut ? `（${pushShortcut}）` : ""}\n不会强行推送\n${remoteHint}`,
  );

  $effect(() => {
    if (!openMenu) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      const inside =
        (themeAnchor?.contains(target) ?? false) || (syncAnchor?.contains(target) ?? false);
      if (!inside) openMenu = null;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const trigger = openMenu === "sync" ? syncTrigger : themeTrigger;
      openMenu = null;
      trigger?.focus();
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

  function menuItems(which: "theme" | "sync"): HTMLElement[] {
    const anchor = which === "sync" ? syncAnchor : themeAnchor;
    return [...(anchor?.querySelectorAll<HTMLElement>(".menu-item:not(:disabled)") ?? [])];
  }

  function toggleMenu(which: "theme" | "sync", focusEdge: "first" | "last" = "first") {
    openMenu = openMenu === which ? null : which;
    pendingOpen = false;
    if (openMenu === "sync") onSyncOpen?.();
    if (openMenu) {
      void tick().then(() => {
        const items = menuItems(which);
        (focusEdge === "last" ? items[items.length - 1] : items[0])?.focus();
      });
    }
  }

  function onTriggerKey(event: KeyboardEvent, which: "theme" | "sync") {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (openMenu !== which) toggleMenu(which, "first");
      else menuItems(which)[0]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (openMenu !== which) toggleMenu(which, "last");
      else {
        const items = menuItems(which);
        items[items.length - 1]?.focus();
      }
    }
  }

  function onMenuKey(event: KeyboardEvent, which: "theme" | "sync") {
    if (event.key === "Tab") {
      const trigger = which === "sync" ? syncTrigger : themeTrigger;
      trigger?.focus({ preventScroll: true });
      openMenu = null;
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const items = menuItems(which);
    if (items.length === 0) return;
    if (event.key === "Home") {
      items[0].focus();
      return;
    }
    if (event.key === "End") {
      items[items.length - 1].focus();
      return;
    }
    const at = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    items[at === -1 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length].focus();
  }

  // 菜单项随菜单卸载，焦点要先回到触发按钮；随后打开的 modal 关闭时才回得来。
  function chooseTheme(next: Theme) {
    openMenu = null;
    themeTrigger?.focus();
    onTheme(next);
  }

  function togglePending() {
    pendingOpen = !pendingOpen;
    if (pendingOpen) onLoadPending?.();
  }

  function runSync(action: () => void) {
    openMenu = null;
    syncTrigger?.focus();
    action();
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
    openMenu = null;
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
    {#if repo}
      <button
        type="button"
        class="branch-pill"
        data-titlebar-control
        disabled={branch === null}
        aria-label={`当前分支 ${branchText}${branchSyncText ? `，${branchSyncText}` : ""}`}
        aria-haspopup="dialog"
        aria-expanded={openSwitcher === "branch"}
        title={branchTitle}
        onclick={(event) => onBranch(event.currentTarget)}
      >
        <Icon name="branch" size={15} />
        <span class="truncate">{branchText}</span>
        {#if detached}<span class="branch-hint">游离 HEAD</span>{:else if upstreamMissing}<span class="branch-hint">未关联上游</span>{/if}
        {#if branchSyncText}<span class="branch-sync-dot" data-branch-sync-dot aria-hidden="true"></span>{/if}
        <Icon name="chevron-down" size={13} />
      </button>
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
    {#if repo}
      <div class="sync-group" role="group" aria-label="同步">
        <button
          type="button"
          class="branch-pill sync-btn"
          class:busy={pending === "fetch"}
          class:has-warning={Boolean(autoFetchFailure)}
          data-titlebar-control
          data-sync-action="fetch"
          {disabled}
          aria-label={`获取更新${pending === "fetch" ? "（进行中）" : ""}${autoFetchHint ? `，${autoFetchHint}` : ""}`}
          title={fetchTitle}
          onclick={() => {
            openMenu = null;
            onFetch();
          }}
        >
          {#if pending === "fetch"}
            <span class="spinner" aria-hidden="true"></span>
          {:else}
            <Icon name="cloud-download" size={15} />
          {/if}
          {#if autoFetchFailure}
            <span class="sync-dot warn" data-auto-fetch-failed={autoFetchFailure.code} title={autoFetchHint} aria-hidden="true"></span>
          {/if}
        </button>

        <button
          type="button"
          class="branch-pill sync-btn"
          class:busy={pending === "pull"}
          class:has-pending={behind > 0}
          data-titlebar-control
          data-sync-action="pull"
          {disabled}
          aria-label={`拉取${behind > 0 ? ` ${behind} 个提交` : ""}${pending === "pull" ? "（进行中）" : ""}`}
          title={pullTitle}
          onclick={() => {
            openMenu = null;
            onPull();
          }}
        >
          {#if pending === "pull"}
            <span class="spinner" aria-hidden="true"></span>
          {:else if behind > 0}
            <span class="count subtle-count" data-sync-count="pull" title={`待拉取 ${behind} 个提交`} aria-hidden="true">
              <Icon name="arrow-down" size={13} />{behind}
            </span>
          {:else}
            <Icon name="arrow-down" size={15} />
          {/if}
        </button>

        <button
          type="button"
          class="branch-pill sync-btn"
          class:busy={pending === "push"}
          class:has-pending={ahead > 0}
          data-titlebar-control
          data-sync-action="push"
          {disabled}
          aria-label={`推送${ahead > 0 ? ` ${ahead} 个提交` : ""}${pending === "push" ? "（进行中）" : ""}`}
          title={pushTitle}
          onclick={() => {
            openMenu = null;
            onPush();
          }}
        >
          {#if pending === "push"}
            <span class="spinner" aria-hidden="true"></span>
          {:else if ahead > 0}
            <span class="count" data-sync-count="push" title={`待推送 ${ahead} 个提交`} aria-hidden="true">
              <Icon name="arrow-up" size={13} />{ahead}
            </span>
          {:else}
            <Icon name="arrow-up" size={15} />
          {/if}
        </button>

        <div class="menu-anchor sync-more-anchor" bind:this={syncAnchor}>
          <button
            type="button"
            class="branch-pill sync-pill sync-more-btn"
            data-titlebar-control
            data-sync-action="more"
            class:busy={remoteBusy && pending === null}
            aria-label={`更多同步 ${syncSummary}${lastSyncFailure ? "，" + advice : ""}${autoFetchHint ? `，${autoFetchHint}` : ""}`}
            aria-haspopup="menu"
            aria-expanded={syncMenu}
            title={`更多同步操作\n同步状态：${syncSummary}\n${remoteHint}${advice ? "\n" + advice : ""}${autoFetchHint ? `\n${autoFetchHint}` : ""}`}
            bind:this={syncTrigger}
            onclick={() => toggleMenu("sync")}
            onkeydown={(event) => onTriggerKey(event, "sync")}
          >
            {#if remoteBusy && pending === null}
              <span class="spinner" aria-hidden="true"></span>
            {:else}
              <Icon name="chevron-down" size={13} class="sync-more-caret" />
            {/if}
            {#if remoteState !== "live"}
              <span class="sync-dot" class:warn={Boolean(lastSyncFailure)} class:stale={remoteState === "stale"} class:off={remoteState === "off"} data-sync-remote={remoteState} title={remoteHint} aria-hidden="true"></span>
            {/if}
          </button>
          {#if syncMenu}
            <div class="menu sync-menu" role="menu" aria-label="更多同步" tabindex="-1" onkeydown={(event) => onMenuKey(event, "sync")}>
              <div class="sync-menu-status" data-sync-menu-status>
                <strong>{syncSummary}</strong>
                {#if upstream && !detached}
                  <span style="overflow-wrap:anywhere">{branch} → {upstream} · 待拉取 {behind} · 待推送 {ahead}</span>
                {/if}
                <span>{remoteHint}</span>
                {#if advice}<span class:sync-menu-warn={Boolean(lastSyncFailure)}>{advice}</span>{/if}
                {#if autoFetchHint}<span class="sync-menu-warn">{autoFetchHint}</span>{/if}
              </div>
              <div class="menu-sep" role="separator"></div>
              {#if onResolveConflicts}
                <button type="button" class="menu-item" role="menuitem" {disabled} title={disabled ? BUSY_REASON : undefined}
                  onclick={() => runSync(onResolveConflicts)}>
                  <Icon name="merge" /><span>处理冲突…</span>
                </button>
              {/if}
              {#if showPending}
                <button
                  type="button"
                  class="menu-item"
                  role="menuitem"
                  aria-expanded={pendingOpen}
                  aria-controls="sync-pending-list"
                  data-sync-pending-toggle
                  onclick={togglePending}
                >
                  <Icon name="list" />
                  <span>{pendingToggle}<small>短 Hash、摘要与作者；点一行到提交历史定位</small></span>
                  <Icon name={pendingOpen ? "chevron-up" : "chevron-down"} size={13} />
                </button>
                {#if pendingOpen}
                  <div class="sync-pending" id="sync-pending-list" role="group" aria-label={pendingHeading} data-sync-pending>
                    <div class="sync-pending-head">
                      <strong>{pendingHeading}</strong>
                      {#if remoteState !== "live"}<span class="sync-pending-note" data-sync-pending-local>基于本地记录</span>{/if}
                    </div>
                    {#if !pendingCommits || pendingCommits.loading}
                      <span class="sync-pending-note" role="status"><span class="spinner"></span> 正在读取…</span>
                    {:else if pendingCommits.error}
                      <span class="sync-pending-note" role="alert">{pendingCommits.error}</span>
                    {:else if pendingCommits.commits.length === 0}
                      <span class="sync-pending-note">没有待推送的提交。</span>
                    {:else}
                      <div class="sync-pending-list">
                        {#each pendingCommits.commits as commit (commit.oid)}
                          <button
                            type="button"
                            class="menu-item"
                            role="menuitem"
                            title={`${commit.oid}\n${commit.summary}\n${commit.authorName}\n点击在提交历史中定位`}
                            data-pending-commit={commit.oid}
                            onclick={() => runSync(() => onRevealCommit?.(commit.oid))}
                          >
                            <code class="fp-oid">{shortOid(commit.oid)}</code>
                            <span class="fp-summary truncate">{commit.summary || "（无说明）"}</span>
                            <span class="fp-meta">{commit.authorName}</span>
                          </button>
                        {/each}
                      </div>
                    {/if}
                  </div>
                {/if}
              {/if}
              {#if hasForcePush && onForcePush}
                <button
                  type="button"
                  class="menu-item danger"
                  role="menuitem"
                  title={disabled ? BUSY_REASON : "先预览将覆盖的远程提交，确认后才执行；远程已有新提交时不会覆盖"}
                  disabled={disabled}
                  onclick={() => runSync(onForcePush)}
                >
                  <Icon name="alert" />
                  <span>强制推送（安全）…<small>先预览，确认后才执行；远程有新提交时不覆盖</small></span>
                </button>
              {/if}
              {#if hasExtraRemotes}
                {#if showPending || hasForcePush}
                  <div class="menu-sep" role="separator"></div>
                {/if}
                <div class="menu-label" aria-hidden="true">推送到其他远程</div>
                {#each otherRemotes as remote (remote)}
                  <button
                    type="button"
                    class="menu-item"
                    role="menuitem"
                    title={disabled ? BUSY_REASON : `把 ${branch} 推送到 ${remote}/${branch}，不改变上游`}
                    disabled={disabled}
                    onclick={() => runSync(() => onPushTo?.(remote))}
                  >
                    <Icon name="cloud" />
                    <span>推送到 {remote}<small>{remote}/{branch}，上游保持不变</small></span>
                  </button>
                {/each}
                <button
                  type="button"
                  class="menu-item"
                  role="menuitem"
                  title={disabled ? BUSY_REASON : `依次推送到 ${remotes.join("、")}`}
                  disabled={disabled}
                  onclick={() => runSync(() => onPushAll?.())}
                >
                  <Icon name="layers" />
                  <span>推送到全部 {remotes.length} 个远程<small>{remotes.join("、")}；任一失败即停下</small></span>
                </button>
              {/if}
              {#if hasCancelSync && onCancelSync}
                {#if showPending || hasForcePush || hasExtraRemotes}
                  <div class="menu-sep" role="separator"></div>
                {/if}
                <button type="button" class="menu-item danger" role="menuitem" disabled={cancelling} title={cancelling ? "已请求取消，正在等待 Git 退出" : undefined} onclick={() => runSync(onCancelSync)}>
                  <Icon name="x" />
                  <span>{cancelling ? "正在取消…" : "取消正在进行的同步"}<small>网络或凭据卡住时停下；远程可能已收到部分请求</small></span>
                </button>
              {/if}
              {#if showPending || hasForcePush || hasExtraRemotes || hasCancelSync}
                <div class="menu-sep" role="separator"></div>
              {/if}
              <button type="button" class="menu-item" role="menuitem" onclick={() => runSync(onRemote)}>
                <Icon name="globe" />
                <span>远程<small>查看与修改远程地址</small></span>
              </button>
            </div>
          {/if}
        </div>
      </div>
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
          onclick={() => toggleMenu("theme")}
          onkeydown={(event) => onTriggerKey(event, "theme")}
        >
          <Icon name={currentTheme.icon} size={15} />
        </button>
        {#if themeMenu}
          <div class="menu" role="menu" aria-label="主题" tabindex="-1" onkeydown={(event) => onMenuKey(event, "theme")}>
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
