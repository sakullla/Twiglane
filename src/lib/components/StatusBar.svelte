<script lang="ts">
  import { shortOid } from "../history";
  import { effectiveShortcutTokens } from "../shortcut-bindings.svelte";
  import type { BisectState } from "../types";
  import Icon from "./Icon.svelte";
  import { mergeNotice } from "./MergeBanner.svelte";

  /**
   * 状态栏：说明前台阅读位置、后台状态（监听健康点、写入/读取中、警告、新版本、侧栏隐藏时的合并提示）与
   * 终端、刷新入口。同步结论只在标题栏的同步按钮上，分支名在标题栏、改动数在左栏，这里都不重复。
   * 隐藏侧栏的按钮放在这里，因为左栏隐藏后它是唯一还看得见的鼠标入口。
   * 左栏隐藏时合并提示跟着看不见，这里接替它，进行中的合并始终醒目且能一键进入（R7）。
   * 新版本入口也常驻在这里（应用级提示，与是否打开仓库无关），点击进设置的应用更新分区（R1）。
   */
  interface Props {
    hasRepo: boolean;
    location?: { label: string; path?: string | null } | null;
    onCopyPath?: (path: string) => void;
    overview?: { title: string; returnName?: string; onReturn?: () => void } | null;
    onShowShortcuts?: () => void;
    busy?: boolean;
    /** 忙碌时的文字：读取仓库或续读差异时说「读取中」，不把只读操作说成写入（R3）。 */
    busyLabel?: string;
    refreshing?: boolean;
    degraded?: boolean;
    warning?: string | null;
    onRefresh?: () => void;
    sidebarHidden?: boolean;
    onToggleSidebar?: () => void;
    focusedReading?: boolean;
    onToggleReading?: () => void;
    conflictCount?: number;
    mergeInProgress?: boolean;
    /** 进行中的操作：还原时状态栏提示不能用“合并进行中”。 */
    mergeOperation?: string;
    /** 还原序列停在后续目标时为 false：提示只能中止。 */
    mergeCanContinue?: boolean;
    onOpenMerge?: () => void;
    /** R3：当前仓库的 Git Bisect 状态；侧栏隐藏且 bisect 活跃时在状态栏接替展示入口。 */
    bisectState?: BisectState | null;
    /** R3：点击状态栏 Bisect 入口，展开侧栏或跳转排查控制区。 */
    onOpenBisect?: () => void;
    /** 发现的新版本号；null 表示没有提示入口。与仓库无关（应用级更新），无仓库时也显示。 */
    updateVersion?: string | null;
    onOpenUpdate?: () => void;
    /** 底部终端当前是否展开；入口与命令面板的 terminal.toggle 是同一条命令。 */
    terminalOpen?: boolean;
    /** 当前仓库的终端数量；多于一个时在入口上显示，收起时也知道有几个在跑。 */
    terminalCount?: number;
    onToggleTerminal?: () => void;
    /** 底部 Git 活动日志抽屉当前是否展开。 */
    activityLogOpen?: boolean;
    /** 当前仓库活动日志中的失败条数；大于 0 时显示弱化提醒计数。 */
    activityErrorCount?: number;
    onToggleActivityLog?: () => void;
    /**
     * SSH 远端仓库的连接状态（本机仓库为 null，不显示）：connected / reconnecting / disconnected。
     * 断开时按钮立即重新连接；正在重连时只显示进度。
     */
    remoteConnection?: { status: "connected" | "reconnecting" | "disconnected"; label: string; detail?: string | null } | null;
    onReconnect?: () => void;
    cloneCount?: number;
    onClones?: () => void;
    /** R2：实验性工作台架构标记，供布局与回归核验定位。 */
    experimentalWorkbench?: boolean;
  }

  let {
    hasRepo,
    location,
    onCopyPath,
    overview,
    onShowShortcuts,
    busy = false,
    busyLabel = "写入中",
    refreshing = false,
    degraded = false,
    warning = null,
    onRefresh,
    sidebarHidden = false,
    onToggleSidebar,
    focusedReading = false,
    onToggleReading,
    conflictCount = 0,
    mergeInProgress = false,
    mergeOperation = "merge",
    mergeCanContinue = true,
    onOpenMerge,
    bisectState = null,
    onOpenBisect,
    updateVersion = null,
    onOpenUpdate,
    terminalOpen = false,
    terminalCount = 0,
    onToggleTerminal,
    activityLogOpen = false,
    activityErrorCount = 0,
    onToggleActivityLog,
    remoteConnection = null,
    onReconnect,
    cloneCount = 0,
    onClones,
    experimentalWorkbench = false,
  }: Props = $props();

  let dotClass = $derived(degraded || warning ? "stale" : hasRepo ? "" : "off");
  /** 健康点只说后台是否正常：监听降级、有警告、或还没有仓库。 */
  let healthText = $derived(
    !hasRepo
      ? "无仓库"
      : degraded
        ? "文件监听已降级，改动可能需要手动刷新"
        : warning
          ? `后台有警告：${warning}`
          : "后台运行正常",
  );
  let revert = $derived(mergeOperation === "revert");
  let rebase = $derived(mergeOperation === "rebase");
  let cherryPick = $derived(mergeOperation === "cherry-pick");
  let bisectEntryVisible = $derived(Boolean(hasRepo && sidebarHidden && bisectState?.active && onOpenBisect));
  let notice = $derived(
    hasRepo && sidebarHidden && onOpenMerge && !bisectEntryVisible && mergeOperation !== "bisect"
      ? mergeNotice(conflictCount, mergeInProgress, mergeOperation, mergeCanContinue)
      : null,
  );
  let sidebarAction = $derived(sidebarHidden ? "显示侧栏" : "隐藏侧栏");
  let sidebarShortcut = $derived(effectiveShortcutTokens("rail.toggle").join("+"));
  const readingShortcut = $derived(effectiveShortcutTokens("view.focus").join("+"));
  let helpShortcut = $derived(effectiveShortcutTokens("dialog.shortcuts").join("+"));
  let terminalShortcut = $derived(effectiveShortcutTokens("terminal.toggle").join("+"));
  let refreshShortcut = $derived(effectiveShortcutTokens("view.refresh").join("+"));
  let healthTipOpen = $state(false);
  let canRefreshFromHealth = $derived(degraded && hasRepo && Boolean(onRefresh) && !busy && !refreshing);

  function onHealthActivate() {
    if (canRefreshFromHealth) {
      healthTipOpen = false;
      onRefresh?.();
      return;
    }
    healthTipOpen = !healthTipOpen;
  }
</script>

<footer class="statusbar" data-experimental-workbench={experimentalWorkbench ? "true" : undefined} aria-label="状态栏">
  {#if hasRepo && onToggleSidebar}
    <button
      type="button"
      class="sb-item"
      aria-label={sidebarAction}
      aria-expanded={!sidebarHidden}
      title={sidebarShortcut ? `${sidebarAction}（${sidebarShortcut}）` : sidebarAction}
      onclick={onToggleSidebar}
    >
      <Icon name="sidebar" size={12} />
    </button>
  {/if}
  {#if overview}
    {#if overview.returnName && overview.onReturn}
      <button
        type="button"
        class="sb-item sb-return"
        data-overview-return
        title={`返回仓库 ${overview.returnName}`}
        disabled={busy}
        onclick={overview.onReturn}
      >
        <Icon name="arrow-left" size={13} />
        <span class="sb-text">返回 <bdi>{overview.returnName}</bdi></span>
      </button>
    {/if}
    <span class="sb-item sb-location" title={overview.title}>
      <span class="sb-text">总览 · <bdi>{overview.title}</bdi></span>
    </span>
  {:else if hasRepo || !onShowShortcuts}
    <!-- 后台健康点：可键盘聚焦，形状 + 颜色表达正常/降级/无仓库；降级时按回车/空格或点击可直接触发刷新。 -->
    <button
      type="button"
      class="sb-item sb-health"
      aria-label={healthText}
      aria-expanded={!canRefreshFromHealth ? healthTipOpen : undefined}
      title={healthText}
      onclick={onHealthActivate}
      onfocus={() => {
        if (degraded || warning) healthTipOpen = true;
      }}
      onblur={() => (healthTipOpen = false)}
      onkeydown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onHealthActivate();
        } else if (event.key === "Escape" && healthTipOpen) {
          event.preventDefault();
          event.stopPropagation();
          healthTipOpen = false;
        }
      }}
    >
      <span class={`sb-dot ${dotClass}`} aria-hidden="true"></span>
      <span class="sr-only">{healthText}</span>
    </button>
    {#if healthTipOpen}
      <span class="sb-item sb-health-note" role="status" aria-live="polite">{healthText}</span>
    {/if}
    {#if hasRepo && location && !healthTipOpen && !busy && !warning}
      <span class="sb-item sb-location" data-status-location>
        <span class="sb-text">{location.label}</span>
        {#if location.path && onCopyPath}
          {@const path = location.path}
          <Icon name="chevron-right" size={11} />
          <button
            class="sb-item sb-path"
            type="button"
            title={`复制相对路径 · ${path}`}
            aria-label={`复制相对路径 ${path}`}
            onclick={() => onCopyPath?.(path)}
          >
            <span class="sb-text" dir="rtl"><bdi dir="ltr">{path}</bdi></span>
            <Icon name="copy" size={12} />
          </button>
        {/if}
      </span>
    {/if}
  {/if}
  {#if hasRepo && remoteConnection}
    {@const tip = remoteConnection.detail ? `${remoteConnection.label}：${remoteConnection.detail}` : remoteConnection.label}
    {#if remoteConnection.status === "disconnected" && onReconnect}
      <button
        type="button"
        class="sb-item sb-connection disconnected"
        data-remote-connection="disconnected"
        aria-label={`SSH ${remoteConnection.label}，重新连接`}
        title={`${tip}。点击重新连接`}
        onclick={onReconnect}
      >
        <span class="sb-dot stale" aria-hidden="true"></span>
        <span class="sb-text">SSH {remoteConnection.label} · 重新连接</span>
      </button>
    {:else}
      <span
        class={`sb-item sb-connection ${remoteConnection.status}`}
        data-remote-connection={remoteConnection.status}
        role="status"
        aria-live="polite"
        title={tip}
      >
        {#if remoteConnection.status === "reconnecting"}
          <span class="spinner" aria-hidden="true"></span>
        {:else}
          <span class="sb-dot" aria-hidden="true"></span>
        {/if}
        <span class="sb-text">SSH {remoteConnection.label}</span>
      </span>
    {/if}
  {/if}
  {#if updateVersion && onOpenUpdate}
    <!-- 新版本入口循 .sb-merge 常驻按钮惯例：有 offer 就在，点开设置的应用更新分区；offer 清空即消失。 -->
    <button
      type="button"
      class="sb-item sb-update"
      data-update-entry
      aria-label={`新版本 ${updateVersion}，打开应用更新设置`}
      title="打开设置的应用更新分区"
      onclick={onOpenUpdate}
    >
      <Icon name="download" size={12} />
      <span>新版本 {updateVersion}</span>
    </button>
  {/if}
  {#if bisectEntryVisible && bisectState}
    {@const culprit = bisectState.culpritOid ? shortOid(bisectState.culpritOid) : null}
    {@const current = bisectState.currentOid ? shortOid(bisectState.currentOid) : null}
    {@const bisectLabel = culprit
      ? `二分排查已定位：${culprit}`
      : `二分排查进行中${current ? ` · ${current}` : ""}${bisectState.remainingSteps != null ? `（剩约 ${bisectState.remainingSteps} 步）` : ""}`}
    <button
      type="button"
      class="sb-item sb-merge sb-bisect"
      data-bisect-status
      aria-label={bisectLabel}
      title={culprit
        ? `已定位首个问题提交 ${culprit}${bisectState.culpritSummary ? `：${bisectState.culpritSummary}` : ""}；点击查看详情或结束排查`
        : `${bisectState.statusNote || "二分排查进行中"}；点击打开排查控制面板`}
      onclick={onOpenBisect}
    >
      <Icon name="bisect" size={12} />
      <span>{culprit ? `二分排查已定位 ${culprit}` : `二分排查${current ? ` ${current}` : "进行中"}${bisectState.remainingSteps != null ? ` · ~${bisectState.remainingSteps} 步` : ""}`}</span>
    </button>
  {/if}
  {#if notice}
    <button
      type="button"
      class="sb-item sb-merge"
      data-merge-status
      aria-label={notice.label}
      title={revert ? "打开还原继续处理" : rebase ? "打开变基继续处理" : cherryPick ? "打开拣选继续处理" : "打开分支合并继续处理"}
      onclick={onOpenMerge}
    >
      <Icon name={revert ? "undo" : cherryPick ? "commit" : "merge"} size={12} />
      <span>{notice.text}</span>
    </button>
  {/if}
  <!-- 写入/读取是用户等着的结果，放在左侧醒目处；写入结论本身已由弹窗与 toast 播报，这里再播一次只会重复。
       后台重新验证不在这里插一条：它不阻塞任何操作，只在右下角的刷新入口上安静地转（见下）。 -->
  {#if busy}
    <span
      class="sb-item sb-busy"
      role="status" aria-live="polite"
      aria-label={busyLabel}
      title={busyLabel}
    >
      <span class="spinner" aria-hidden="true"></span><span class="sb-text">{busyLabel}</span>
    </span>
  {/if}
  {#if warning}
    <span class="sb-item sb-warn" title={warning}><span class="sb-text">{warning}</span></span>
  {/if}
  {#if cloneCount && onClones}
    <button type="button" class="sb-item sb-update" title="查看后台克隆进度和结果" onclick={onClones}>
      <Icon name="download" size={12} />
      <span>克隆任务 {cloneCount}</span>
    </button>
  {/if}
  <span class="sb-live" aria-hidden="true"></span>
  {#if !hasRepo && onShowShortcuts}
    <button type="button" class="sb-item" aria-label="快捷键一览" onclick={onShowShortcuts}>
      <Icon name="keyboard" size={14} />
      <span>快捷键一览</span>
      {#if helpShortcut}<span class="sb-text">{helpShortcut}</span>{/if}
    </button>
  {/if}
  {#if hasRepo && onToggleReading}
    <button
      type="button"
      class="sb-item sb-reading"
      data-reading-toggle
      aria-label={focusedReading ? "退出专注阅读" : "专注阅读"}
      aria-pressed={focusedReading}
      title={focusedReading ? "恢复 Git 侧栏与文件列表 · Esc" : "临时收起 Git 侧栏与文件列表" + (readingShortcut ? " · " + readingShortcut : "")}
      onclick={onToggleReading}
    >
      <Icon name={focusedReading ? "minimize" : "maximize"} size={12} />
      <span class="sb-text">{focusedReading ? "退出专注" : "专注"}</span>
    </button>
  {/if}
  <!-- 终端入口与命令面板的 terminal.toggle 走同一条命令；无仓库时不可用并说明原因。 -->
  {#if onToggleTerminal}
    <button
      type="button"
      class="sb-item sb-terminal"
      data-terminal-toggle
      aria-label={terminalOpen ? "收起终端" : "展开终端"}
      aria-expanded={terminalOpen}
      title={hasRepo
        ? terminalOpen
          ? `收起底部终端${terminalShortcut ? `（${terminalShortcut}）` : ""}`
          : `展开底部终端，在仓库根目录运行命令${terminalShortcut ? `（${terminalShortcut}）` : ""}`
        : "先打开一个仓库"}
      disabled={!hasRepo}
      onclick={onToggleTerminal}
    >
      <Icon name="terminal" size={12} />
      <span class="sb-text">终端</span>
      {#if hasRepo && terminalCount > 1}
        <span class="sb-count tabular-nums" aria-label={`${terminalCount} 个终端`}>{terminalCount}</span>
      {/if}
    </button>
  {/if}
  {#if onToggleActivityLog && (activityLogOpen || activityErrorCount > 0)}
    <button
      type="button"
      class="sb-item sb-activity"
      class:active={activityLogOpen}
      data-activity-log-toggle
      aria-label={activityLogOpen ? "收起 Git 活动日志" : "展开 Git 活动日志"}
      aria-expanded={activityLogOpen}
      title={hasRepo ? (activityLogOpen ? "收起底部 Git 活动日志" : "展开底部 Git 活动日志，查看本会话命令记录") : "先打开一个仓库"}
      disabled={!hasRepo}
      onclick={onToggleActivityLog}
    >
      <Icon name="activity-log" size={12} />
      <span class="sb-text">活动日志</span>
      {#if hasRepo && activityErrorCount > 0}
        <span class="sb-count tabular-nums" data-activity-error-count aria-label={`${activityErrorCount} 条失败记录`}>{activityErrorCount}</span>
      {/if}
    </button>
  {/if}
  <!-- 没有仓库时没有工作区可刷新：按钮不占位，避免起始页出现一个无效动作。
       重新验证（文件监听、窗口聚焦、手动刷新、历史重读）只把这个入口换成进行中：位置固定在右下角，
       宽度按「刷新中」预留，进出都不挤动状态栏的其它内容；旧内容在各自面板里照常可读（R6）。
       它不是实时播报区：监听刷新可能几秒一次，每次都播会淹没真正的结论；进行中状态由按钮的描述可问到。 -->
  {#if hasRepo && onRefresh}
    {@const quietRefresh = refreshing && !busy}
    {@const refreshReason = busy
      ? "当前操作完成后才能刷新"
      : refreshing
        ? "正在重新读取工作区与当前差异"
        : `重新读取工作区与当前差异${refreshShortcut ? `（${refreshShortcut}）` : ""}`}
    <button
      type="button"
      class="sb-item sb-refresh"
      class:active={quietRefresh}
      aria-label="刷新工作区"
      aria-describedby="statusbar-refresh-reason"
      title={refreshReason}
      disabled={busy || refreshing}
      data-refreshing={quietRefresh ? "true" : undefined}
      onclick={onRefresh}
    >
      {#if quietRefresh}<span class="spinner" aria-hidden="true"></span>{:else}<Icon name="refresh" size={11} />{/if}
      <span class="sb-text">{quietRefresh ? "刷新中" : "刷新"}</span>
    </button>
    <!-- 不可聚焦的按钮也要能问到原因：描述节点常驻，随状态改文字，鼠标的 title 只是同内容的一层。 -->
    <span class="sr-only" id="statusbar-refresh-reason">{refreshReason}</span>
  {/if}
</footer>
