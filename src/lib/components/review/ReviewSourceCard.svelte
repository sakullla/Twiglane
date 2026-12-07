<script lang="ts">
  import { tick } from "svelte";
  import type { ReviewSourceEntry } from "../../review-actions.svelte";
  import Icon from "../Icon.svelte";
  import { openModalCount } from "../Modal.svelte";

  /**
   * 审查头部最左侧的来源身份（一行）：
   * - 远程来源、只有一个本地来源时只是一行文字（项目 · 仓库），没有下拉；
   * - 有多个本地来源（或还没选中来源）时是紧凑的切换按钮，点开来源菜单：切换来源、
   *   展开详情（ID、路径、协议版本）、关闭当前/单个/全部来源。
   * 单来源的 ID 与「关闭此审查来源」在头部的详情浮层里。
   * 关闭是否需要确认由外壳根据未送回意见与草稿决定；这里只发出意图，不自行选择其他来源。
   */
  export interface StandaloneReviewSummary {
    reviewId: string;
    kind: "worktree" | "compare";
    label: string;
    repoName: string;
    detail?: string | null;
    reviewed?: number;
    total?: number | null;
    comments?: number;
    active?: boolean;
  }

  interface Props {
    /** 菜单里的全部本地 Cliora 来源（当前来源在最前）。 */
    entries: ReviewSourceEntry[];
    /** 远程审查来源：没有本地来源菜单，只显示主机与路径。 */
    remote?: { host: string; path: string; reviewId: string } | null;
    /** 本地独立审阅会话（与 Cliora 审查来源完全隔离，共存时可切换且互不干扰）。 */
    standalone?: StandaloneReviewSummary | null;
    /** 切换或关闭来源不可用的原因（例如正在写入）。 */
    blockedReason?: string | null;
    max?: number;
    onChoose: (reviewId: string) => void;
    /** 关闭一个或多个 Cliora 来源；scope 区分入口（当前 / 单个 / 全部）。 */
    onClose: (reviewIds: string[], scope: "current" | "single" | "all") => void;
    /** 切换到本地独立审阅会话。 */
    onChooseStandalone?: () => void;
    /** 显式关闭本地独立审阅会话（不影响 Cliora 审查来源）。 */
    onCloseStandalone?: () => void;
  }

  let {
    entries,
    remote = null,
    standalone = null,
    blockedReason = null,
    max = 8,
    onChoose,
    onClose,
    onChooseStandalone,
    onCloseStandalone,
  }: Props = $props();

  let open = $state(false);
  let trigger = $state<HTMLButtonElement | null>(null);
  let menu = $state<HTMLDivElement | null>(null);
  let menuStyle = $state("");
  let expanded = $state<string | null>(null);

  let active = $derived(entries.find((entry) => entry.active) ?? null);
  let standaloneActive = $derived(Boolean(standalone && standalone.active !== false));
  let hasCliora = $derived(entries.length > 0 || remote !== null);
  /** 只有一个 Cliora 来源、已选中且没有共存的本地独立审阅：一行文字就够，不给下拉。 */
  let single = $derived(!standalone && entries.length === 1 && active !== null);
  let nearFull = $derived(entries.length >= max - 2);
  let totalSourcesCount = $derived(entries.length + (remote ? 1 : 0) + (standalone ? 1 : 0));

  function standaloneProgressText(item: StandaloneReviewSummary): string {
    if (typeof item.total === "number") return `已看 ${item.reviewed ?? 0} / ${item.total}`;
    return (item.reviewed ?? 0) > 0 ? `已看 ${item.reviewed}` : "尚未看";
  }

  function progressText(entry: ReviewSourceEntry): string {
    if (entry.total !== null) return `已看 ${entry.reviewed} / ${entry.total}`;
    return entry.reviewed > 0 ? `已看 ${entry.reviewed}` : "尚未看";
  }

  function commentText(entry: ReviewSourceEntry): string | null {
    const parts: string[] = [];
    if (entry.comments > 0) parts.push(entry.unsent > 0 && entry.unsent < entry.comments ? `${entry.comments} 条意见（${entry.unsent} 条未送回）` : `${entry.comments} 条意见`);
    if (entry.drafts > 0) parts.push(`${entry.drafts} 条草稿`);
    return parts.length > 0 ? parts.join(" · ") : null;
  }

  function measure(): void {
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(440, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = rect.bottom + 6;
    const maxHeight = Math.max(200, window.innerHeight - top - 8);
    menuStyle = `top:${top}px;left:${left}px;width:${width}px;max-height:${maxHeight}px`;
  }

  function toggle(): void {
    if (open) {
      close(true);
      return;
    }
    measure();
    open = true;
    void tick().then(() => menu?.querySelector<HTMLElement>("[data-review-source-id] .review-source-switch")?.focus({ preventScroll: true }));
  }

  function close(refocus: boolean): void {
    if (!open) return;
    open = false;
    expanded = null;
    if (refocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
  }

  $effect(() => {
    if (!open || typeof window === "undefined") return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || menu?.contains(target) || trigger?.contains(target)) return;
      // 确认对话框等上层弹窗里的点击不算「点外面」。
      if ((target as Element).closest?.("[data-modal-backdrop], .modal-backdrop, .modal-card")) return;
      close(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if ((menu ?? trigger)?.closest?.('[inert], .workbench-view[data-active="false"]')) return;
      // 存在上层确认弹窗时让出 Esc 给最上层弹窗消费。
      if (openModalCount() > 0 || document.querySelector("[data-modal-backdrop], .modal-backdrop")) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    const onResize = () => measure();
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  });

  function choose(entry: ReviewSourceEntry): void {
    close(false);
    if (!entry.active || standaloneActive) onChoose(entry.reviewId);
  }

  function chooseRemote(): void {
    const target = remote;
    close(false);
    if (target && standaloneActive) onChoose(target.reviewId);
  }

  function remoteRepoName(path: string): string {
    return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
  }

  function chooseStandalone(): void {
    close(false);
    if (!standaloneActive) onChooseStandalone?.();
  }

  function requestCloseStandalone(): void {
    close(false);
    onCloseStandalone?.();
  }

  function requestClose(ids: string[], scope: "current" | "single" | "all"): void {
    close(false);
    onClose(ids, scope);
  }
</script>

<div class="review-source-card" role="group" aria-label="审查来源" data-review-source-kind={standaloneActive ? "standalone" : remote ? "remote" : "cliora"}>
  {#if standaloneActive && standalone && !hasCliora}
    <span class="review-source-face" title={standalone.detail ?? `本地审阅 · ${standalone.repoName} · ${standalone.label}`}>
      <span class="review-source-badge" aria-hidden="true"><Icon name={standalone.kind === "compare" ? "git-compare" : "eye"} size={12} /></span>
      <span class="review-source-main">
        <strong>{standalone.repoName}</strong>
        <small>
          <span class="review-source-tag" data-tag="local">本地审阅</span>
          <span>{standalone.label}</span>
        </small>
      </span>
    </span>
    {#if onCloseStandalone}
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        aria-label="关闭本地审阅"
        title="关闭当前本地独立审阅会话，不影响仓库状态"
        onclick={requestCloseStandalone}
      >关闭</button>
    {/if}
  {:else if remote && !standalone}
    <span class="review-source-face" title={`远程审查 · ${remote.host} · ${remote.path}`}>
      <span class="review-source-badge" aria-hidden="true"><Icon name="cloud" size={12} /></span>
      <span class="review-source-main">
        <strong>{remote.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || remote.path}</strong>
        <small>远程 · {remote.host}</small>
      </span>
    </span>
  {:else if single && active}
    <span class="review-source-face" title={`${active.projectLabel} · ${active.repoName}${active.acceptedLabel ? `\n${active.acceptedLabel}接受` : ""}`}>
      <span class="review-source-badge" style={`--badge-hue:${active.hue}`} aria-hidden="true">{active.badge}</span>
      <span class="review-source-main"><strong>{active.projectLabel} · {active.repoName}</strong></span>
    </span>
  {:else if entries.length > 0 || standalone}
    <button
      type="button"
      class="review-source-face review-source-trigger"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={standalone ? "选择审查来源" : "选择 Cliora 审查来源"}
      title={standaloneActive && standalone
        ? `本地审阅 · ${standalone.repoName} · ${standalone.label}（共 ${totalSourcesCount} 个来源）`
        : remote
          ? `Cliora 远程审查 · ${remote.host} · ${remote.path}（共 ${totalSourcesCount} 个来源）`
          : active
            ? `${active.projectLabel} · ${active.repoName}（共 ${totalSourcesCount} 个来源）`
            : "选择审查来源"}
      bind:this={trigger}
      onclick={toggle}
    >
      <span class="review-source-badge" style={!standaloneActive && active ? `--badge-hue:${active.hue}` : undefined} aria-hidden="true">
        {#if standaloneActive && standalone}
          <Icon name={standalone.kind === "compare" ? "git-compare" : "eye"} size={12} />
        {:else if remote && !standaloneActive}
          <Icon name="cloud" size={12} />
        {:else if active}
          {active.badge}
        {:else}
          <Icon name="sparkle" size={12} />
        {/if}
      </span>
      <span class="review-source-main">
        {#if standaloneActive && standalone}
          <strong>{standalone.repoName} · {standalone.label}</strong>
          <small><span class="review-source-tag" data-tag="local">本地审阅</span><span>共 {totalSourcesCount} 个</span></small>
        {:else if remote}
          <strong>{remote.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || remote.path}</strong>
          <small><span>Cliora 远程 · {remote.host}</span><span>共 {totalSourcesCount} 个</span></small>
        {:else if active}
          <strong>{active.projectLabel} · {active.repoName}</strong>
          <small>{#if active.order}<span class="review-source-order" data-order={active.order}>{active.order}</span>{/if}<span>共 {totalSourcesCount} 个</span></small>
        {:else}
          <strong>未选择审查来源</strong>
          <small>{totalSourcesCount} 个来源</small>
        {/if}
      </span>
      <Icon name="chevron-down" size={12} />
    </button>
  {/if}
</div>

{#if open}
  <div class="review-source-menu" role="dialog" aria-label="审查来源" tabindex="-1" style={menuStyle} bind:this={menu}>
    {#if standalone}
      <div class="review-source-group-head">本地审阅（仅本会话内存 · 不发送至 Cliora）</div>
      <ul aria-label="本地审阅会话">
        <li data-review-source-id={standalone.reviewId} data-local-review-source={standalone.reviewId} class:current={standaloneActive}>
          <div class="review-source-row">
            <button
              type="button"
              class="review-source-switch"
              aria-current={standaloneActive ? "true" : undefined}
              disabled={Boolean(blockedReason)}
              title={blockedReason ?? (standaloneActive ? "当前本地审阅会话" : `切换到本地审阅：${standalone.label}`)}
              onclick={chooseStandalone}
            >
              <span class="review-source-badge" aria-hidden="true"><Icon name={standalone.kind === "compare" ? "git-compare" : "eye"} size={12} /></span>
              <span class="review-source-main">
                <strong>{standalone.repoName} · {standalone.label}</strong>
                <small>
                  <span class="review-source-tag" data-tag="local">本地审阅</span>
                  {#if standaloneActive}<span class="review-source-tag" data-tag="current">当前</span>{/if}
                </small>
                <small>
                  <span>{standaloneProgressText(standalone)}</span>
                  {#if (standalone.comments ?? 0) > 0}<span>{standalone.comments} 条批注</span>{/if}
                </small>
              </span>
            </button>
            {#if onCloseStandalone}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                aria-label="关闭本地审阅"
                title="关闭本地独立审阅，不影响 Cliora 来源与仓库状态"
                onclick={requestCloseStandalone}
              >关闭</button>
            {/if}
          </div>
        </li>
      </ul>
    {/if}
    {#if remote}
      <div class="review-source-group-head">Cliora 远程审查来源</div>
      <ul aria-label="Cliora 远程审查来源">
        <li data-review-source-id={remote.reviewId} data-remote-review-source={remote.reviewId} class:current={!standaloneActive}>
          <div class="review-source-row">
            <button
              type="button"
              class="review-source-switch"
              aria-current={!standaloneActive ? "true" : undefined}
              disabled={Boolean(blockedReason)}
              title={blockedReason ?? (!standaloneActive ? "当前 Cliora 远程审查来源" : `切回 Cliora 远程审查 · ${remote.host} · ${remote.path}`)}
              onclick={chooseRemote}
            >
              <span class="review-source-badge" aria-hidden="true"><Icon name="cloud" size={12} /></span>
              <span class="review-source-main">
                <strong>{remoteRepoName(remote.path)}</strong>
                <small>
                  <span>远程 · {remote.host}</span>
                  {#if !standaloneActive}<span class="review-source-tag" data-tag="current">当前</span>{/if}
                </small>
                <small>
                  <span>{remote.path}</span>
                </small>
              </span>
            </button>
          </div>
        </li>
      </ul>
    {/if}
    {#if entries.length > 0}
      {#if standalone}
        <div class="review-source-group-head">Cliora 审查来源</div>
      {/if}
      <ul aria-label="全部审查来源">
        {#each entries as entry (entry.reviewId)}
          {@const comments = commentText(entry)}
          <li data-review-source-id={entry.reviewId} class:current={entry.active && !standaloneActive}>
            <div class="review-source-row">
              <button
                type="button"
                class="review-source-switch"
                aria-current={entry.active && !standaloneActive ? "true" : undefined}
                disabled={Boolean(blockedReason)}
                title={blockedReason ?? (entry.active && !standaloneActive ? "当前审查来源" : `切换到 ${entry.projectLabel} · ${entry.repoName}`)}
                onclick={() => choose(entry)}
              >
                <span class="review-source-badge" style={`--badge-hue:${entry.hue}`} aria-hidden="true">{entry.badge}</span>
                <span class="review-source-main">
                  <strong>{entry.repoName}</strong>
                  <small>
                    <span>{entry.projectLabel}</span>
                    {#if entry.active && !standaloneActive}<span class="review-source-tag" data-tag="current">当前</span>{/if}
                    {#if entry.order}<span class="review-source-order" data-order={entry.order}>{entry.order}</span>{/if}
                    {#if entry.acceptedLabel}<span>{entry.acceptedLabel}</span>{/if}
                  </small>
                  <small>
                    <span>{progressText(entry)}</span>
                    {#if comments}<span>{comments}</span>{/if}
                  </small>
                </span>
              </button>
              <button
                type="button"
                class="icon-btn sm"
                aria-expanded={expanded === entry.reviewId}
                aria-label={`${entry.repoName} 的来源详情`}
                title="查看会话 ID、审查 ID、路径与协议版本"
                onclick={() => (expanded = expanded === entry.reviewId ? null : entry.reviewId)}
              ><Icon name="info" size={13} /></button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                disabled={Boolean(blockedReason)}
                title={blockedReason ?? "关闭后仓库与阅读记录保留"}
                aria-label={`关闭审查来源 ${entry.reviewId.slice(0, 8)}`}
                onclick={() => requestClose([entry.reviewId], entry.active ? "current" : "single")}
              >关闭</button>
            </div>
            {#if expanded === entry.reviewId}
              <dl class="review-source-details">
                {#each entry.details as item (item.label)}
                  <dt>{item.label}</dt>
                  <dd><bdi>{item.value}</bdi></dd>
                {/each}
              </dl>
            {/if}
          </li>
        {/each}
      </ul>
      <div class="review-source-menu-foot">
        <small>
          来源仅在本次运行保留；重启后请从 Cliora 重新发起。
          {#if nearFull}已保留 {entries.length}/{max} 个来源{entries.length >= max ? "，已满：先关闭较早的来源再发起新的审查" : "，接近上限时可关闭较早的来源"}。{/if}
        </small>
        <span class="spacer"></span>
        {#if active && !standaloneActive}
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            disabled={Boolean(blockedReason)}
            title={blockedReason ?? "关闭当前审查来源；不会自动切到其他来源"}
            onclick={() => active && requestClose([active.reviewId], "current")}
          >关闭此审查来源</button>
        {/if}
        {#if entries.length > 1 || !active}
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            disabled={Boolean(blockedReason)}
            title={blockedReason ?? `关闭全部 ${entries.length} 个审查来源；仓库与阅读记录保留`}
            onclick={() => requestClose(entries.map((entry) => entry.reviewId), "all")}
          >关闭全部来源</button>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .review-source-group-head {
    padding: var(--space-6) var(--space-12) var(--space-4);
    font-size: var(--text-eyebrow);
    font-weight: var(--weight-semibold);
    color: var(--fg-subtle);
    letter-spacing: var(--tracking-eyebrow);
    border-bottom: 1px solid var(--border);
  }
</style>
