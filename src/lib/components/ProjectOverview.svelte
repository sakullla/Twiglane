<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { api } from "../api";
  import { batchMatches, closeBatch, executeBatch, prepareBatch, type BatchItem, type ProjectLocation } from "../batch-sync";
  import { normalizeError } from "../errors";
  import type { WorktreeItem } from "../types";
  import { checkoutKey } from "../workspaces";
  import Icon from "./Icon.svelte";
  import SelectMenu, { type SelectMenuOption } from "./SelectMenu.svelte";

  const FILTER_OPTIONS: SelectMenuOption[] = [
    { value: "all", label: "全部状态" },
    { value: "dirty", label: "有改动" },
    { value: "conflict", label: "有冲突" },
    { value: "sync", label: "待同步" },
    { value: "unknown", label: "异常或未核对" },
  ];

  let {
    locations,
    nextId,
    blockedReason,
    currentPath,
    layout = "modal",
    title = "多仓项目总览",
    onOpenRepo,
    onBack,
    onWriting,
    onEnd,
  }: {
    locations: ProjectLocation[];
    nextId: () => number;
    blockedReason: string | null;
    currentPath: string | null;
    layout?: "modal" | "workbench";
    title?: string;
    onOpenRepo?: (path: string, projectHostId?: string) => void;
    onBack?: () => void;
    onWriting: (writing: boolean) => void;
    onEnd?: () => void;
  } = $props();

  let query = $state("");
  let filter = $state("all");
  let stage = $state<"list" | "preview" | "result">("list");
  let fetch = $state(false);
  let busy = $state("");
  let writing = $state(false);
  let plans = $state.raw<BatchItem[]>([]);
  let list = $state<HTMLElement>();
  let search = $state<HTMLInputElement>();
  let alive = true;
  const checked = new SvelteSet<string>();
  const expandedPlans = new SvelteSet<string>();
  const statuses = new SvelteMap<string, WorktreeItem>();
  const errors = new SvelteMap<string, string>();
  const fetched = new SvelteMap<string, number>();
  const containsRemote = $derived(locations.some((row) => row.projectHostId));
  const matches = $derived(locations.filter((row) => {
    const status = statuses.get(row.key);
    return batchMatches(status, filter)
      && [row.name, row.host, row.displayPath, status?.branch].some((value) =>
        value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  }));
  const selectable = $derived(matches.filter((row) => row.path && !statuses.get(row.key)?.missing));
  const all = $derived(selectable.length > 0 && selectable.every((row) => checked.has(row.key)));
  const selected = $derived(locations.filter((row) => checked.has(row.key)));
  const disabledReason = $derived(busy || blockedReason || (selected.length ? null : "请先勾选仓库"));
  const ready = $derived(plans.filter((item) => item.state === "ready").length);
  const completed = $derived(plans.filter((item) => item.state === "done").length);
  const failed = $derived(plans.filter((item) => item.state === "failed").map((item) => item.location));
  const uncertain = $derived(plans.filter((item) => item.state === "uncertain").length);

  function time(value?: number | null) {
    return value ? new Date(value).toLocaleString() : "未核对";
  }

  // 本地一次合并读取。只有点了刷新 SSH 或明确选中远端进行批量操作，才打开对应 SSH 位置。
  async function refresh(rows: ProjectLocation[]) {
    const local = rows.filter((row) => row.path && !row.projectHostId);
    async function inspect(group: ProjectLocation[], remote: boolean) {
      const first = group[0];
      let session;
      try {
        if (remote) session = await api.projectBatchSession(first.path!, first.projectHostId);
        const overview = session
          ? await session.overview(nextId())
          : await api.worktreeOverview(group.map((row) => row.path!), nextId());
        if (!alive) return;
        const byPath = new Map(overview.items.map((item) => [checkoutKey(item.path), item]));
        for (const row of group) {
          const status = byPath.get(checkoutKey(row.path!));
          if (status) {
            statuses.set(row.key, status);
            errors.delete(row.key);
            if (status.missing) checked.delete(row.key);
          } else {
            statuses.delete(row.key);
            errors.set(row.key, "未读到此位置的状态");
          }
        }
      } catch (error) {
        for (const row of group) {
          statuses.delete(row.key);
          errors.set(row.key, normalizeError(error).message);
        }
      } finally {
        await session?.close();
      }
    }
    // worktree_overview 每次最多枚举 64 个独立仓库。
    for (let i = 0; alive && i < local.length; i += 64) await inspect(local.slice(i, i + 64), false);
    for (const row of rows) {
      if (!alive) return;
      if (row.path && row.projectHostId) {
        busy = "正在核对 " + row.name;
        await inspect([row], true);
      }
    }
  }

  async function load(remotes: boolean) {
    if (busy) return;
    busy = "正在读取工作区";
    await refresh(locations.filter((row) => Boolean(row.projectHostId) === remotes));
    busy = "";
  }

  async function preview(rows: ProjectLocation[], doFetch: boolean) {
    if (busy || blockedReason || !rows.length) return;
    fetch = doFetch;
    busy = "正在预览";
    expandedPlans.clear();
    await closeBatch(plans);
    plans = await prepareBatch(rows, fetch, api.projectBatchSession, nextId,
      (index) => busy = "正在核对 " + (index + 1) + "/" + rows.length, () => !alive);
    if (!alive) return;
    stage = "preview";
    busy = "";
    await tick();
    list?.focus();
  }

  async function confirm() {
    if (busy || blockedReason || stage !== "preview" || !ready) return;
    const count = ready;
    writing = true;
    onWriting(true);
    busy = "正在执行";
    try {
      const runningPlans = plans;
      await executeBatch(runningPlans, fetch, nextId, () => {
        plans = runningPlans.map((item) => ({ ...item }));
        const running = plans.find((item) => item.state === "running");
        if (running) busy = (fetch ? "获取 " : "快进 ") + (count - ready) + "/" + count + " · " + running.location.name;
      }, () => alive ? blockedReason : "已停止");
      stage = "result";
      const successful = new Set(plans.filter((item) => item.state === "done").map((item) => item.location.key));
      if (fetch) {
        for (const item of plans) {
          if (successful.has(item.sharedWith ?? item.location.key)) fetched.set(item.location.key, Date.now());
        }
      }
      onEnd?.();
      await tick();
      list?.focus();
      busy = "正在刷新状态";
      await refresh(plans.filter((item) => item.state === "done" || item.sharedWith).map((item) => item.location));
    } finally {
      writing = false;
      onWriting(false);
      busy = "";
    }
  }

  function back() {
    if (busy) return;
    void closeBatch(plans);
    plans = [];
    stage = "list";
    void tick().then(() => search?.focus());
  }

  onMount(() => {
    search?.focus();
    void load(false);
  });
  onDestroy(() => {
    alive = false;
    if (!writing) void closeBatch(plans);
  });
</script>

<section class="overview" class:is-workbench={layout === "workbench"} data-overview-layout={layout} aria-label="项目仓库总览">
  {#if layout === "workbench"}
    <header class="overview-workbench-head">
      <div class="overview-workbench-titles">
        <h2>{title}</h2>
        <p>共 {locations.length} 个仓库位置，支持状态筛选、按需连接 SSH 与预览后批量同步。</p>
      </div>
      {#if onBack}
        <button type="button" class="btn btn-ghost btn-sm" onclick={onBack}>
          <Icon name="arrow-left" size={13} />项目成员
        </button>
      {/if}
    </header>
  {/if}
  {#if stage === "list"}
    <div class="controls">
      {#if layout === "modal" && onBack}
        <button type="button" class="btn btn-ghost btn-sm" onclick={onBack}><Icon name="arrow-left" size={13} />项目成员</button>
      {/if}
      <div class="field sm">
        <Icon name="search" size={14} />
        <input bind:this={search} aria-label="搜索仓库或分支" bind:value={query} placeholder="仓库、主机、路径或分支" />
        {#if query}
          <button type="button" class="field-clear" aria-label="清除搜索" onclick={() => { query = ""; search?.focus(); }}>
            <Icon name="x" size={12} />
          </button>
        {/if}
      </div>
      <SelectMenu
        class="overview-filter"
        variant="chip"
        label="筛选仓库状态"
        value={filter}
        options={FILTER_OPTIONS}
        width={180}
        onChange={(value) => (filter = value)}
      />
      <button type="button" class="btn btn-secondary btn-sm" title={busy || "重新读取本机所有成员状态"} disabled={!!busy} onclick={() => void load(false)}><Icon name="refresh" size={13} />刷新本机</button>
      {#if containsRemote}
        <button type="button" class="btn btn-secondary btn-sm" title={busy || "使用已关联 SSH 主机读取远端工作树状态"} disabled={!!busy} onclick={() => void load(true)}>连接并刷新 SSH</button>
      {/if}
    </div>
    <div class="controls overview-subbar">
      <label class="overview-check-all">
        <input
          type="checkbox"
          class="checkbox"
          checked={all}
          title={busy || (!selectable.length ? "筛选结果中没有可选择的位置" : "全选或取消全选当前筛选内的仓库位置")}
          disabled={!!busy || !selectable.length}
          onchange={() => {
            const remove = all;
            for (const row of selectable) if (remove) checked.delete(row.key); else checked.add(row.key);
          }}
        />
        <span>选择筛选内的 {selectable.length} 个位置</span>
      </label>
      <span class="muted">↑ 待推送 · ↓ 待拉取 · 刷新只读已有记录</span>
    </div>
    <div class="rows">
      {#each matches as row (row.key)}
        {@const status = statuses.get(row.key)}
        {@const fresh = fetched.get(row.key)}
        <div class="location" class:chosen={checked.has(row.key)}>
          <label class="identity">
            <input
              type="checkbox"
              class="checkbox"
              aria-label={"选择 " + row.name + " " + row.displayPath}
              checked={checked.has(row.key)}
              title={busy || (!row.path ? "位置未关联" : status?.missing ? "仓库位置缺失" : "勾选用于批量获取或批量拉取")}
              disabled={!!busy || !row.path || status?.missing}
              onchange={() => checked.has(row.key) ? checked.delete(row.key) : checked.add(row.key)}
            />
            <span class="identity-copy">
              <span class="identity-title">
                <strong>{row.name}</strong>
                <span class="chip">{row.host}</span>
                {#if status?.linked}<span class="chip">工作树</span>{/if}
              </span>
              <small class="mono">{row.displayPath}</small>
            </span>
          </label>
          <div class="location-status">
            {#if status?.status === "ready"}
              <div class="status-head">
                <strong class="mono">{status.branch ?? status.detached ?? "未检出分支"}</strong>
                {#if status.upstream}
                  <span class="overview-sync">↑{status.ahead ?? "?"} ↓{status.behind ?? "?"}</span>
                {:else}
                  <span class="chip skip">无上游</span>
                {/if}
              </div>
              <small class="status-meta">
                {status.dirty === null ? "改动未知" : status.dirty ? status.changed + " 个改动" : "干净"}
                {#if status.conflicted}<b class="danger"> · {status.conflicted} 个冲突</b>{/if}
                · 读取 {time(status.checkedAtMs)}
              </small>
              <small class="status-meta">远程 {fresh ? "获取于 " + time(fresh) : (status.remoteCheckStale ? "过期 · " : "") + time(status.remoteCheckedAtMs)}</small>
            {:else}
              <span class="muted">{errors.get(row.key) ?? (status?.note || (status?.missing ? "位置缺失" : !row.path ? "位置未关联" : row.projectHostId ? "SSH 尚未核对" : "状态未知"))}</span>
            {/if}
          </div>
          {#if onOpenRepo && row.path}
            <button type="button" class="btn btn-ghost btn-sm" title={busy || (status?.missing ? "仓库位置缺失" : row.path === currentPath ? "当前已打开此位置" : row.displayPath)} disabled={!!busy || status?.missing || row.path === currentPath}
              onclick={() => row.path && onOpenRepo?.(row.path, row.projectHostId)}>{row.path === currentPath ? "当前" : "打开"}</button>
          {/if}
        </div>
      {:else}
        <p class="hint overview-empty">没有匹配的仓库位置。</p>
      {/each}
    </div>
  {:else}
    <div class="controls overview-stage-head">
      <strong>{fetch ? "批量获取" : "批量拉取（仅快进）"} · {stage === "preview" ? "预览" : "执行结果"}</strong>
      <span class="muted">{fetch ? "共享工作树只获取一次。" : "只整合本地记录的上游版本，需要最新版本时请先批量获取。"}</span>
    </div>
    <div class="rows" tabindex="-1" bind:this={list}>
      {#each plans as item, index (item.location.key)}
        {@const plan = item.plan}
        {@const detailOpen = expandedPlans.has(item.location.key)}
        {@const detailId = `overview-plan-${index}`}
        <div class="preview-row">
          <div class="preview-row-head">
            <strong>{item.location.name}</strong>
            <span class="chip">{item.location.host}</span>
            <code class="preview-path">{item.location.displayPath}</code>
          </div>
          <div class="result" class:danger={item.state === "failed" || item.state === "uncertain"}>
            {item.state === "running" ? "正在执行…" : item.message}
          </div>
          {#if !fetch && plan?.targetOid && plan.token}
            <small class="status-meta mono">{plan.branch} ← {plan.upstream} · {plan.headOid?.slice(0, 8)} → {plan.targetOid.slice(0, 8)}
              · 上次获取或核对 {time(fetched.get(item.location.key) ?? statuses.get(item.location.key)?.remoteCheckedAtMs)}</small>
            <div class="preview-details">
              <button
                type="button"
                class="preview-toggle"
                aria-expanded={detailOpen}
                aria-controls={detailId}
                onclick={() => (detailOpen ? expandedPlans.delete(item.location.key) : expandedPlans.add(item.location.key))}
              >
                <Icon name={detailOpen ? "chevron-down" : "chevron-right"} size={12} />
                <span>{plan.commits.length} 个提交 · {plan.files.length} 个文件</span>
              </button>
              <div id={detailId} class="preview-detail-body" hidden={!detailOpen}>
                {#if plan.commits.length > 0}
                  <ul class="preview-detail-list" aria-label="将带入的提交">
                    {#each plan.commits as commit, commitIndex (`${commit.oid}:${commitIndex}`)}
                      <li><code>{commit.oid.slice(0, 8)}</code><span>{commit.summary}</span></li>
                    {/each}
                  </ul>
                {/if}
                {#if plan.files.length > 0}
                  <ul class="preview-detail-list" aria-label="受影响的文件">
                    {#each plan.files as file, fileIndex (`${file.path}:${fileIndex}`)}
                      <li><code>{file.status}</code><span>{file.originalPath ? file.originalPath + " → " : ""}{file.path}</span></li>
                    {/each}
                  </ul>
                {/if}
              </div>
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
  <div class="controls foot">
    <span role="status" class="foot-status">{busy || blockedReason || (stage === "list" ? "已选 " + selected.length + " 个位置" : stage === "preview" ? ready + " 项可执行" : "成功 " + completed + " · 失败 " + failed.length + " · 待核对 " + uncertain + " · 跳过 " + (plans.length - completed - failed.length - uncertain))}</span>
    {#if stage === "list"}
      <button type="button" class="btn btn-secondary btn-sm" title={disabledReason ?? "预览后确认获取"} disabled={!!disabledReason}
        onclick={() => void preview(selected, true)}>批量获取…</button>
      <button type="button" class="btn btn-primary btn-sm" title={disabledReason ?? "预览将带入的提交和文件"} disabled={!!disabledReason}
        onclick={() => void preview(selected, false)}>预览批量拉取</button>
    {:else}
      <button type="button" class="btn btn-secondary btn-sm" title={busy || "回到项目总览"} disabled={!!busy} onclick={back}>{stage === "preview" ? "取消" : "返回总览"}</button>
      {#if stage === "preview"}
        <button type="button" class="btn btn-primary btn-sm" title={busy || blockedReason || (!ready ? "没有可执行的项目" : undefined)} disabled={!!busy || !!blockedReason || !ready} onclick={() => void confirm()}>
          {fetch ? "确认获取" : "确认快进"} {ready} 项
        </button>
      {:else if failed.length}
        <button type="button" class="btn btn-secondary btn-sm" title={busy || blockedReason || "重新预览失败的仓库"} disabled={!!busy || !!blockedReason} onclick={() => void preview(failed, fetch)}>仅重试失败项…</button>
      {/if}
    {/if}
  </div>
</section>

<style>
  .overview {
    container-type: inline-size;
    container-name: overview;
    display: flex;
    flex-direction: column;
    height: min(650px, calc(100vh - 180px));
    min-height: 260px;
    min-width: 0;
    font-size: var(--text-sm);
    gap: var(--space-10);
  }
  .overview.is-workbench {
    flex: 1 1 0;
    height: 100%;
    min-height: 0;
    padding: var(--space-16) var(--space-20);
    background: var(--surface);
  }
  .overview-workbench-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-12);
    padding-bottom: var(--space-10);
    border-bottom: 1px solid var(--border);
  }
  .overview-workbench-titles {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }
  .overview-workbench-titles h2 {
    margin: 0;
    color: var(--fg);
    font-size: var(--text-lg);
    font-weight: var(--weight-semibold);
    letter-spacing: -0.015em;
  }
  .overview-workbench-titles p {
    margin: 0;
    color: var(--fg-muted);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }
  .controls {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-8);
    min-width: 0;
  }
  .overview-subbar {
    justify-content: space-between;
  }
  .overview-check-all {
    display: inline-flex;
    align-items: center;
    gap: var(--space-8);
    color: var(--fg);
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    cursor: pointer;
    user-select: none;
  }
  .field {
    flex: 1 1 180px;
    min-width: 0;
  }
  .overview :global(.overview-filter) {
    flex: none;
  }
  .rows {
    min-height: 0;
    flex: 1;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }
  .rows:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .location,
  .preview-row {
    border-bottom: 1px solid var(--border);
    padding: var(--space-10) var(--space-12);
    overflow-wrap: anywhere;
  }
  .location:last-child,
  .preview-row:last-child {
    border-bottom: 0;
  }
  .location {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-12);
    transition: var(--transition-colors);
  }
  .location:hover {
    background: var(--hover);
  }
  .location.chosen {
    background: var(--accent-soft);
  }
  .identity {
    display: flex;
    gap: var(--space-10);
    align-items: flex-start;
    min-width: 0;
    cursor: pointer;
  }
  .identity .checkbox {
    margin-top: var(--space-2);
  }
  .identity-copy {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }
  .identity-title {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    min-width: 0;
  }
  .identity-title strong {
    color: var(--fg);
    font-weight: var(--weight-semibold);
  }
  .location-status {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }
  .status-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    min-width: 0;
  }
  .status-head strong {
    color: var(--fg);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
  }
  .overview-sync {
    display: inline-flex;
    align-items: center;
    height: var(--control-pill);
    padding: 0 var(--space-6);
    border-radius: var(--radius-pill);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .status-meta {
    font-variant-numeric: tabular-nums;
  }
  small,
  .muted {
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  small {
    display: block;
    line-height: var(--leading-normal);
  }
  .overview-empty {
    margin: 0;
    padding: var(--space-20) var(--space-16);
    text-align: center;
  }
  .preview-row-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-6);
    min-width: 0;
  }
  .preview-path {
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
    overflow-wrap: anywhere;
  }
  .result {
    margin: var(--space-4) 0;
    color: var(--fg);
    font-size: var(--text-sm);
  }
  .danger {
    color: var(--danger-text);
    font-weight: var(--weight-medium);
  }
  .preview-details {
    margin-top: var(--space-6);
  }
  .preview-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    height: var(--control-h-24);
    padding: 0 var(--space-6);
    margin-left: calc(var(--space-6) * -1);
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--accent-text);
    font: inherit;
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: var(--transition-colors);
  }
  .preview-toggle:hover {
    background: var(--hover);
  }
  .preview-toggle:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -1px;
  }
  .preview-detail-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    margin-top: var(--space-6);
    padding: var(--space-8) var(--space-10);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .preview-detail-body[hidden] {
    display: none;
  }
  .preview-detail-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
  }
  .preview-detail-list li {
    display: flex;
    align-items: baseline;
    gap: var(--space-6);
    min-width: 0;
    color: var(--fg);
  }
  .preview-detail-list code {
    flex: none;
    padding: 0 var(--space-4);
    border-radius: var(--radius-xs);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-family: var(--mono);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .foot {
    padding-top: var(--space-2);
  }
  .foot-status {
    flex: 1 1 120px;
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  @container overview (max-width: 640px) {
    .location {
      grid-template-columns: minmax(0, 1fr);
      gap: var(--space-8);
    }
    .location > .btn {
      justify-self: start;
    }
  }
</style>
