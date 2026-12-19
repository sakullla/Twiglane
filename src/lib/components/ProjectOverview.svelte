<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { api } from "../api";
  import { batchMatches, closeBatch, executeBatch, prepareBatch, type BatchItem, type ProjectLocation } from "../batch-sync";
  import { normalizeError } from "../errors";
  import type { WorktreeItem } from "../types";
  import { checkoutKey } from "../workspaces";
  import Icon from "./Icon.svelte";

  let { locations, nextId, blockedReason, currentPath, onOpenRepo, onBack, onWriting, onEnd }: {
    locations: ProjectLocation[];
    nextId: () => number;
    blockedReason: string | null;
    currentPath: string | null;
    onOpenRepo?: (path: string, projectHostId?: string) => void;
    onBack: () => void;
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

<section class="overview" aria-label="项目仓库总览">
  {#if stage === "list"}
    <div class="controls">
      <button type="button" class="btn btn-ghost btn-sm" onclick={onBack}><Icon name="arrow-left" size={13} />项目成员</button>
      <div class="field sm"><Icon name="search" size={14} />
        <input bind:this={search} aria-label="搜索仓库或分支" bind:value={query} placeholder="仓库、主机、路径或分支" />
      </div>
      <select class="input" aria-label="筛选仓库状态" value={filter} onchange={(event) => filter = event.currentTarget.value}>
        <option value="all">全部状态</option>
        <option value="dirty">有改动</option>
        <option value="conflict">有冲突</option>
        <option value="sync">待同步</option>
        <option value="unknown">异常或未核对</option>
      </select>
      <button class="btn btn-secondary btn-sm" title={busy || "重新读取本机所有成员状态"} disabled={!!busy} onclick={() => void load(false)}><Icon name="refresh" size={13} />刷新本机</button>
      {#if containsRemote}
        <button class="btn btn-secondary btn-sm" title={busy || "使用已关联 SSH 主机读取远端工作树状态"} disabled={!!busy} onclick={() => void load(true)}>连接并刷新 SSH</button>
      {/if}
    </div>
    <div class="controls">
      <label><input type="checkbox" checked={all} title={busy || (!selectable.length ? "筛选结果中没有可选择的位置" : undefined)} disabled={!!busy || !selectable.length} onchange={() => {
        const remove = all;
        for (const row of selectable) if (remove) checked.delete(row.key); else checked.add(row.key);
      }} /> 选择筛选内的 {selectable.length} 个位置</label>
      <span class="muted">↑ 待推送 · ↓ 待拉取 · 刷新只读已有记录</span>
    </div>
    <div class="rows">
      {#each matches as row (row.key)}
        {@const status = statuses.get(row.key)}
        {@const fresh = fetched.get(row.key)}
        <div class="location" class:chosen={checked.has(row.key)}>
          <label class="identity">
            <input type="checkbox" aria-label={"选择 " + row.name + " " + row.displayPath}
              checked={checked.has(row.key)} title={busy || (!row.path ? "位置未关联" : status?.missing ? "仓库位置缺失" : undefined)} disabled={!!busy || !row.path || status?.missing}
              onchange={() => checked.has(row.key) ? checked.delete(row.key) : checked.add(row.key)} />
            <span><strong>{row.name}</strong> · {row.host}{status?.linked ? " · 工作树" : ""}<small>{row.displayPath}</small></span>
          </label>
          <div>
            {#if status?.status === "ready"}
              <strong>{status.branch ?? status.detached ?? "未检出分支"}</strong>
              {#if status.upstream}<span> ↑{status.ahead ?? "?"} ↓{status.behind ?? "?"}</span>{:else} · 无上游{/if}
              <small>{status.dirty === null ? "改动未知" : status.dirty ? status.changed + " 个改动" : "干净"}
                {#if status.conflicted}<b class="danger"> · {status.conflicted} 个冲突</b>{/if}
                · 读取 {time(status.checkedAtMs)}</small>
              <small>远程 {fresh ? "获取于 " + time(fresh) : (status.remoteCheckStale ? "过期 · " : "") + time(status.remoteCheckedAtMs)}</small>
            {:else}
              <span class="muted">{errors.get(row.key) ?? (status?.note || (status?.missing ? "位置缺失" : !row.path ? "位置未关联" : row.projectHostId ? "SSH 尚未核对" : "状态未知"))}</span>
            {/if}
          </div>
          {#if onOpenRepo && row.path}
            <button class="btn btn-ghost btn-sm" title={busy || (status?.missing ? "仓库位置缺失" : row.path === currentPath ? "当前已打开此位置" : row.displayPath)} disabled={!!busy || status?.missing || row.path === currentPath}
              onclick={() => row.path && onOpenRepo?.(row.path, row.projectHostId)}>{row.path === currentPath ? "当前" : "打开"}</button>
          {/if}
        </div>
      {:else}
        <p class="hint">没有匹配的仓库位置。</p>
      {/each}
    </div>
  {:else}
    <div class="controls">
      <strong>{fetch ? "批量获取" : "批量拉取（仅快进）"} · {stage === "preview" ? "预览" : "执行结果"}</strong>
      <span class="muted">{fetch ? "共享工作树只获取一次。" : "只整合本地记录的上游版本，需要最新版本时请先批量获取。"}</span>
    </div>
    <div class="rows" tabindex="-1" bind:this={list}>
      {#each plans as item (item.location.key)}
        {@const plan = item.plan}
        <div class="preview-row">
          <strong>{item.location.name}</strong> · {item.location.host} · {item.location.displayPath}
          <div class="result" class:danger={item.state === "failed" || item.state === "uncertain"}>
            {item.state === "running" ? "正在执行…" : item.message}
          </div>
          {#if !fetch && plan?.targetOid && plan.token}
            <small>{plan.branch} ← {plan.upstream} · {plan.headOid?.slice(0, 8)} → {plan.targetOid.slice(0, 8)}
              · 上次获取或核对 {time(fetched.get(item.location.key) ?? statuses.get(item.location.key)?.remoteCheckedAtMs)}</small>
            <details><summary>{plan.commits.length} 个提交 · {plan.files.length} 个文件</summary>
              {#each plan.commits as commit}
                <div><code>{commit.oid.slice(0, 8)}</code> {commit.summary}</div>
              {/each}
              {#each plan.files as file}
                <div><code>{file.status}</code> {file.originalPath ? file.originalPath + " → " : ""}{file.path}</div>
              {/each}
            </details>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
  <div class="controls foot">
    <span role="status">{busy || blockedReason || (stage === "list" ? "已选 " + selected.length + " 个位置" : stage === "preview" ? ready + " 项可执行" : "成功 " + completed + " · 失败 " + failed.length + " · 待核对 " + uncertain + " · 跳过 " + (plans.length - completed - failed.length - uncertain))}</span>
    {#if stage === "list"}
      <button class="btn btn-secondary btn-sm" title={disabledReason ?? "预览后确认获取"} disabled={!!disabledReason}
        onclick={() => void preview(selected, true)}>批量获取…</button>
      <button class="btn btn-primary btn-sm" title={disabledReason ?? "预览将带入的提交和文件"} disabled={!!disabledReason}
        onclick={() => void preview(selected, false)}>预览批量拉取</button>
    {:else}
      <button class="btn btn-secondary btn-sm" title={busy || "回到项目总览"} disabled={!!busy} onclick={back}>{stage === "preview" ? "取消" : "返回总览"}</button>
      {#if stage === "preview"}
        <button class="btn btn-primary btn-sm" title={busy || blockedReason || (!ready ? "没有可执行的项目" : undefined)} disabled={!!busy || !!blockedReason || !ready} onclick={() => void confirm()}>
          {fetch ? "确认获取" : "确认快进"} {ready} 项
        </button>
      {:else if failed.length}
        <button class="btn btn-secondary btn-sm" title={busy || blockedReason || "重新预览失败的仓库"} disabled={!!busy || !!blockedReason} onclick={() => void preview(failed, fetch)}>仅重试失败项…</button>
      {/if}
    {/if}
  </div>
</section>

<style>
  .overview { display: flex; flex-direction: column; height: min(650px, calc(100vh - 180px)); min-height: 260px; font-size: var(--text-sm); gap: 10px; }
  .controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
  .field { flex: 1 1 170px; min-width: 0; }
  select.input { width: auto; }
  .rows { min-height: 0; flex: 1; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-lg); }
  .location, .preview-row { border-bottom: 1px solid var(--border); padding: 10px 12px; overflow-wrap: anywhere; }
  .location:last-child, .preview-row:last-child { border-bottom: 0; }
  .location { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; align-items: center; gap: 12px; }
  .location:hover { background: var(--hover); }
  .location.chosen { background: var(--accent-soft); }
  .identity { display: flex; gap: 10px; align-items: center; cursor: pointer; }
  input[type=checkbox] { accent-color: var(--accent); }
  small, .muted { font-size: var(--text-xs); color: var(--fg-muted); }
  small { display: block; margin-top: 3px; }
  .result { margin: 4px 0; }
  .danger { color: var(--danger); }
  details { padding-top: 5px; line-height: 1.6; }
  summary { color: var(--accent); cursor: pointer; }
  .foot > span { flex: 1 1 120px; overflow-wrap: anywhere; }
</style>
