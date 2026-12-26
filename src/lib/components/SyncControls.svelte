<script lang="ts">
  import { tick } from "svelte";
  import { shortOid } from "../history";
  import { formatCheckedAt, pendingPushTitle } from "../labels";
  import { menuListKey, menuTriggerKey } from "../menu-keys";
  import { effectiveShortcutLabel } from "../shortcut-bindings.svelte";
  import { syncAdvice } from "../sync-feedback";
  import type { HistoryCommit } from "../types";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";

  /** 同步操作（获取 / 拉取 / 推送 / 更多同步）。标题栏与多仓工具栏挂同一份，菜单与状态说明只有一处来源。 */
  interface Props {
    /** bar：标题栏里的无框图标组；toolbar：工作台的带文字按钮。 */
    layout?: "bar" | "toolbar";
    branch: string | null;
    detached?: boolean;
    upstreamMissing?: boolean;
    ahead?: number;
    behind?: number;
    lastSyncFailure?: string | null;
    onResolveConflicts?: () => void;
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
    disabled?: boolean;
    /** 仓库配置的全部远程名；多于一个时菜单提供「推送到其他远程」。 */
    remotes?: string[];
    /** 当前分支的上游（如 origin/main），用来区分默认推送目标。 */
    upstream?: string | null;
    /** 正在进行可取消的远程操作（获取、拉取、推送、发布）。 */
    remoteBusy?: boolean;
    cancelling?: boolean;
    /** 待推送提交的预览（R4）：展开时由外壳读取当前分支的「未推送」范围。 */
    pendingCommits?: { commits: HistoryCommit[]; truncated: boolean; loading: boolean; error: string | null } | null;
    /** 安全强推入口（R3）：只在推送被拒绝或本地与上游分叉时由外壳打开。 */
    forcePushAvailable?: boolean;
    onFetch: () => void;
    onPull: () => void;
    onPush: () => void;
    onSyncOpen?: () => void;
    onPushTo?: (remote: string) => void;
    onPushAll?: () => void;
    onCancelSync?: () => void;
    onRemote: () => void;
    onLoadPending?: () => void;
    /** 点击待推送的一行：切到提交历史并定位这个提交。 */
    onRevealCommit?: (oid: string) => void;
    onForcePush?: () => void;
  }

  let {
    layout = "bar",
    branch,
    detached = false,
    upstreamMissing = false,
    ahead = 0,
    behind = 0,
    lastSyncFailure = null,
    onResolveConflicts,
    remoteState: recordedState = "off",
    remoteCheckedAtMs = null,
    autoFetchFailure = null,
    pending = null,
    disabled = false,
    remotes = [],
    upstream = null,
    remoteBusy = false,
    cancelling = false,
    pendingCommits = null,
    forcePushAvailable = false,
    onFetch,
    onPull,
    onPush,
    onSyncOpen,
    onPushTo,
    onPushAll,
    onCancelSync,
    onRemote,
    onLoadPending,
    onRevealCommit,
    onForcePush,
  }: Props = $props();

  let syncMenu = $state(false);
  let syncAnchor = $state<HTMLDivElement | null>(null);
  let syncTrigger = $state<HTMLButtonElement | null>(null);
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
  let pullShortcut = $derived(effectiveShortcutLabel("sync.pull"));
  let pushShortcut = $derived(effectiveShortcutLabel("sync.push"));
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
    if (!syncMenu) return;
    const close = (event: MouseEvent) => {
      if (!syncAnchor?.contains(event.target as Node)) syncMenu = false;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      syncMenu = false;
      syncTrigger?.focus();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key);
    };
  });

  function menuItems(): HTMLElement[] {
    return [...(syncAnchor?.querySelectorAll<HTMLElement>(".menu-item:not(:disabled)") ?? [])];
  }

  function toggleSync(focusEdge: "first" | "last" = "first") {
    syncMenu = !syncMenu;
    pendingOpen = false;
    if (!syncMenu) return;
    onSyncOpen?.();
    void tick().then(() => (focusEdge === "last" ? menuItems().at(-1) : menuItems()[0])?.focus());
  }

  function onMenuKey(event: KeyboardEvent) {
    if (menuListKey(event, menuItems) === "leave") {
      syncTrigger?.focus({ preventScroll: true });
      syncMenu = false;
    }
  }

  // 菜单项随菜单卸载，焦点要先回到触发按钮；随后打开的 modal 关闭时才回得来。
  function togglePending() {
    pendingOpen = !pendingOpen;
    if (pendingOpen) onLoadPending?.();
  }

  function runSync(action: () => void) {
    syncMenu = false;
    syncTrigger?.focus();
    action();
  }
</script>

<div class="sync-group" class:with-labels={layout === "toolbar"} role="group" aria-label="同步">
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
      syncMenu = false;
      onFetch();
    }}
  >
    {#if pending === "fetch"}
      <span class="spinner" aria-hidden="true"></span>
    {:else}
      <Icon name="cloud-download" size={15} />
    {/if}
    {#if layout === "toolbar"}<span class="sync-btn-label" aria-hidden="true">获取</span>{/if}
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
      syncMenu = false;
      onPull();
    }}
  >
    {#if pending === "pull"}
      <span class="spinner" aria-hidden="true"></span>
    {:else if layout === "toolbar"}
      <Icon name="arrow-down" size={14} />
    {:else if behind > 0}
      <span class="count subtle-count" data-sync-count="pull" title={`待拉取 ${behind} 个提交`} aria-hidden="true">
        <Icon name="arrow-down" size={13} />{behind}
      </span>
    {:else}
      <Icon name="arrow-down" size={15} />
    {/if}
    {#if layout === "toolbar"}
      <span class="sync-btn-label" aria-hidden="true">拉取</span>
      {#if behind > 0}<span class="sync-btn-num" data-sync-count="pull" aria-hidden="true">{behind}</span>{/if}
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
      syncMenu = false;
      onPush();
    }}
  >
    {#if pending === "push"}
      <span class="spinner" aria-hidden="true"></span>
    {:else if layout === "toolbar"}
      <Icon name="arrow-up" size={14} />
    {:else if ahead > 0}
      <span class="count" data-sync-count="push" title={`待推送 ${ahead} 个提交`} aria-hidden="true">
        <Icon name="arrow-up" size={13} />{ahead}
      </span>
    {:else}
      <Icon name="arrow-up" size={15} />
    {/if}
    {#if layout === "toolbar"}
      <span class="sync-btn-label" aria-hidden="true">{upstreamMissing ? "发布" : "推送"}</span>
      {#if ahead > 0}<span class="sync-btn-num" data-sync-count="push" aria-hidden="true">{ahead}</span>{/if}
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
      onclick={() => toggleSync()}
      onkeydown={(event) => menuTriggerKey(event, syncMenu, menuItems, toggleSync)}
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
      <div class="menu sync-menu" role="menu" aria-label="更多同步" tabindex="-1" onkeydown={onMenuKey}>
        <div class="sync-menu-status" data-sync-menu-status>
          <strong>{syncSummary}</strong>
          {#if upstream && !detached}
            <span class="sync-menu-branch">{branch} → {upstream} · 待拉取 {behind} · 待推送 {ahead}</span>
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
            <span>{pendingToggle}<small>短哈希、摘要与作者；点一行到提交历史定位</small></span>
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

<style>
  .sync-group.with-labels { gap: var(--space-4); }
  .with-labels .sync-btn {
    gap: var(--space-4);
    height: var(--control-h-28);
    padding-inline: var(--space-8);
    max-width: none;
    border-radius: var(--radius-sm);
  }
  .with-labels .sync-btn-label {
    display: inline;
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
  }
  .with-labels .sync-btn-num {
    font-size: var(--text-sm);
    font-variant-numeric: tabular-nums;
    font-weight: var(--weight-semibold);
  }
  .with-labels .has-pending > :global(.icon) { color: inherit; }
  .with-labels .sync-more-btn { height: var(--control-h-28); }
  .menu.sync-menu {
    max-height: calc(100vh - 112px);
    overflow-y: auto;
    overflow-wrap: anywhere;
    overscroll-behavior: contain;
  }
  .sync-menu-branch {
    overflow-wrap: anywhere;
  }
  @media (max-width: 1120px) {
    .sync-group.with-labels { gap: var(--space-2); }
    .with-labels .sync-btn { padding-inline: var(--space-6); }
    .with-labels .sync-btn-label { font-size: var(--text-xs); }
    .with-labels .sync-btn-num { font-size: var(--text-xs); }
  }
  @media (max-width: 960px) {
    .with-labels .sync-btn { min-width: var(--control-h-28); padding-inline: var(--space-6); }
    .with-labels .sync-btn:not(.has-pending) { padding-inline: var(--space-4); }
    .with-labels .sync-btn-label { display: none; }
    .with-labels .sync-btn-num { font-size: var(--text-xs); }
  }
</style>
