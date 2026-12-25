<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { api } from "../api";
  import { batchMatches, closeBatch, executeBatch, prepareBatch, type BatchItem, type ProjectLocation } from "../batch-sync";
  import { normalizeError } from "../errors";
  import type { WorktreeItem } from "../types";
  import { hueOf, relativeTime, repoBadgeLetter } from "../ui";
  import { checkoutKey } from "../workspaces";
  import { matchOverview, overviewIdentity, priority, type OverviewMemory } from "../overview";
  import OverviewInspector from "./OverviewInspector.svelte";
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
    memory,
    onManage,
    onFavorite,
    favoriteBusy = false,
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
    memory?: OverviewMemory;
    onManage?: (row?: ProjectLocation) => void;
    onFavorite?: (row: ProjectLocation) => void;
    favoriteBusy?: boolean;
    onOpenRepo?: (path: string, projectHostId?: string) => void;
    onBack?: () => void;
    onWriting: (writing: boolean) => void;
    onEnd?: (items: WorktreeItem[]) => void;
  } = $props();

  const saved = untrack(() => memory ?? {});
  let query = $state(saved.query ?? "");
  let filter = $state(saved.filter ?? "all");
  let order = $state(saved.order ?? "default");
  let focus = $state(saved.focus ?? "");
  let scroll = saved.scroll ?? 0;
  let width = $state(0);
  let detail = $state<boolean | null>(null);
  let selectionOpen = $state(false);
  let stage = $state<"list" | "preview" | "result">("list");
  let fetch = $state(false);
  let busy = $state("");
  let writing = $state(false);
  let plans = $state.raw<BatchItem[]>([]);
  let result = $state.raw(saved.result);
  let list = $state<HTMLElement>();
  let rows = $state<HTMLElement>();
  let search = $state<HTMLInputElement>();
  let alive = true;
  let removed = $state(0);
  let queryChanged = false;
  let panel = $state<HTMLElement>();
  let selectionButton = $state<HTMLButtonElement>();
  const targets = $derived(new Map(locations.map((row) => [overviewIdentity(row), row])));
  const checked = new SvelteSet(saved.checked ?? []);
  const uncertainKeys = new SvelteSet(saved.uncertain ?? []);
  const expandedPlans = new SvelteSet<string>();
  const statuses = new SvelteMap<string, WorktreeItem>();
  const errors = new SvelteMap<string, string>();
  // 临时会话的获取时间可能没有写入总览缓存。新读数优先，时效与 git/gate.rs 一致。
  const fetched = new Map<string, number>();
  const freshMs = 10 * 60 * 1000;
  function checkedStatus(key: string, item: WorktreeItem): WorktreeItem {
    const local = fetched.get(key);
    if (local && local > (item.remoteCheckedAtMs ?? 0)) {
      return { ...item, remoteCheckedAtMs: local, remoteCheckStale: Date.now() - local > freshMs };
    }
    fetched.delete(key);
    return item;
  }

  $effect(() => {
    let expiry = Infinity;
    for (const item of statuses.values()) {
      if (item.remoteCheckedAtMs && !item.remoteCheckStale) expiry = Math.min(expiry, item.remoteCheckedAtMs + freshMs + 1);
    }
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => {
      for (const [key, item] of statuses) {
        if (item.remoteCheckedAtMs && !item.remoteCheckStale && Date.now() - item.remoteCheckedAtMs > freshMs) {
          statuses.set(key, { ...item, remoteCheckStale: true });
        }
      }
    }, Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  });
  const words = $derived(query.trim().toLocaleLowerCase().split(/\s+/));
  const searched = $derived(locations.filter((row) => matchOverview(row, statuses.get(row.key), words)));
  const repoCount = $derived(new Set(locations.map((row) => row.repositoryId ?? row.key)).size);
  const wide = $derived(width >= 932 && layout === "workbench");
  const showInspector = $derived(!selectionOpen && (detail ?? wide));
  const filters = $derived(FILTER_OPTIONS.map(({ value, label }) => ({
    value, label: value === "unknown" ? "待核对" : value === "all" ? "全部" : label,
    count: searched.filter((row) => inFilter(row, value)).length,
  })));
  const matches = $derived.by(() => {
    const items = searched.filter((row) => inFilter(row, filter));
    if (order === "name") items.sort((a, b) => a.name.localeCompare(b.name));
    if (order === "priority") items.sort((a, b) => score(b) - score(a));
    return items;
  });
  const active = $derived(matches.find((row) => row.key === focus) ?? matches[0]);
  const visible = $derived(new Set(matches.map((row) => row.key)));
  const selectable = $derived(matches.filter(canSelect));
  const all = $derived(selectable.length > 0 && selectable.every((row) => checked.has(overviewIdentity(row))));
  const selected = $derived(locations.filter((row) => checked.has(overviewIdentity(row))));
  const hidden = $derived(selected.filter((row) => !visible.has(row.key)).length);
  const invalidSelection = $derived(selected.some((row) => !canSelect(row)));
  const disabledReason = $derived(busy || blockedReason || (invalidSelection ? "请重新核对不可用的位置" : selected.length ? null : "请先勾选仓库"));
  const ready = $derived(plans.filter((item) => item.state === "ready").length);
  const skipped = $derived(plans.filter((item) => item.state === "skipped").length);
  const completed = $derived(plans.filter((item) => item.state === "done").length);
  const failed = $derived(plans.filter((item) => item.state === "failed").map((item) => item.location));
  const uncertain = $derived(plans.filter((item) => item.state === "uncertain").length);

  function score(row: ProjectLocation) {
    return uncertainKeys.has(row.key) ? 6 : priority(statuses.get(row.key));
  }

  function inFilter(row: ProjectLocation, value: string) {
    const status = statuses.get(row.key);
    if (value === "unknown" && uncertainKeys.has(row.key)) return true;
    return batchMatches(status, value);
  }

  function canSelect(row: ProjectLocation) {
    const status = statuses.get(row.key);
    return !!row.path && !row.projectError && !uncertainKeys.has(row.key)
      && !errors.has(row.key) && status?.status === "ready" && !status.missing;
  }

  function forget(row: ProjectLocation) {
    if (checked.delete(overviewIdentity(row))) removed++;
    if (checked.size === 0) selectionOpen = false;
  }

  function toggle(row: ProjectLocation) {
    if (busy || !canSelect(row)) return;
    const key = overviewIdentity(row);
    if (!checked.delete(key)) checked.add(key);
    if (!wide) detail = false;
  }

  function chooseFilter(value: string) {
    queryChanged = true;
    filter = value;
    focus = "";
    if (rows) rows.scrollTop = 0;
    if (!wide) detail = false;
  }

  function open(row: ProjectLocation) {
    if (!busy && row.path && !statuses.get(row.key)?.missing) {
      focus = row.key;
      onOpenRepo?.(row.path, row.projectHostId);
    }
  }

  async function focusRow() {
    await tick();
    const node = rows?.querySelector<HTMLElement>(".location.focused .inspect");
    node?.focus({ preventScroll: true });
    node?.scrollIntoView?.({ block: "nearest" });
  }

  async function showDetails(row: ProjectLocation) {
    focus = row.key;
    selectionOpen = false;
    detail = true;
    await tick();
    if (!wide) panel?.querySelector<HTMLElement>("button")?.focus();
  }

  function closeSelection() {
    selectionOpen = false;
    selectionButton?.focus();
  }

  function panelKeys(event: KeyboardEvent) {
    if (event.isComposing || event.key !== "Escape") return;
    if (selectionOpen) closeSelection();
    else {
      detail = false;
      void focusRow();
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function navigate(event: KeyboardEvent, row?: ProjectLocation) {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const index = row ? matches.indexOf(row) : -1;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      focus = matches[Math.max(0, Math.min(matches.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))]?.key ?? "";
      void focusRow();
    } else if (event.key === "Enter" && active) open(row ?? active);
    else if (row && event.key === " ") {
      focus = row.key;
      toggle(row);
    }
    else if (row && event.key === "ArrowRight") void showDetails(row);
    else if (row && event.key === "/") search?.focus();
    else if (event.key === "Escape" && (selectionOpen || showInspector)) {
      selectionOpen = false;
      detail = false;
      void focusRow();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function time(value?: number | null) {
    return value ? new Date(value).toLocaleString() : "未核对";
  }

  // 本地一次合并读取。只有点了刷新 SSH 或明确选中远端进行批量操作，才打开对应 SSH 位置。
  async function refresh(rows: ProjectLocation[], verified?: WorktreeItem[]) {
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
            const item = checkedStatus(row.key, status);
            statuses.set(row.key, item);
            if (item.status === "ready") verified?.push(item);
            errors.delete(row.key);
            if (!canSelect(row)) forget(row);
          } else {
            statuses.delete(row.key);
            errors.set(row.key, "未读到此位置的状态");
            forget(row);
          }
        }
      } catch (error) {
        if (!alive) return;
        for (const row of group) {
          statuses.delete(row.key);
          errors.set(row.key, normalizeError(error).message);
          forget(row);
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

  async function load(target?: ProjectLocation) {
    if (busy) return;
    busy = target ? "正在核对 " + target.name : "正在读取本机";
    try {
      await refresh(target ? [target] : locations.filter((row) => !row.projectHostId));
    } finally {
      busy = "";
    }
  }

  function liveRow(row: ProjectLocation) {
    return targets.get(overviewIdentity(row));
  }

  async function preview(rows: ProjectLocation[], doFetch: boolean) {
    if (busy || blockedReason || !rows.length || !rows.every((row) => {
      const current = liveRow(row);
      return current && canSelect(current);
    })) return;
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
    let progress = 0;
    const verified: WorktreeItem[] = [];
    writing = true;
    onWriting(true);
    busy = "正在执行";
    try {
      const runningPlans = plans;
      await executeBatch(runningPlans, fetch, nextId, () => {
        plans = runningPlans.map((item) => ({ ...item }));
        const running = plans.find((item) => item.state === "running");
        if (running) busy = (fetch ? "获取 " : "快进 ") + (++progress) + "/" + count + " · " + running.location.name;
      }, () => {
        if (!alive) return "已停止";
        if (runningPlans.some((item) => !liveRow(item.location) || liveRow(item.location)?.projectError)) {
          return "项目位置已变化，请重新核对";
        }
        return blockedReason;
      });
      stage = "result";
      for (const item of plans) {
        if (item.state === "uncertain") uncertainKeys.add(item.location.key);
        if (item.state !== "failed") checked.delete(overviewIdentity(item.location));
      }
      if (!checked.size) selectionOpen = false;
      result = { fetch, items: plans.map(({ location, state, message, sharedWith }) =>
        ({ location, state, message, sharedWith })) };
      const successful = new Set(plans.filter((item) => item.state === "done").map((item) => item.location.key));
      if (fetch) {
        for (const item of plans) {
          if (successful.has(item.sharedWith ?? item.location.key)) fetched.set(item.location.key, Date.now());
        }
      }
      await tick();
      list?.focus();
      busy = "正在刷新状态";
      const affected = plans.filter((item) => successful.has(item.sharedWith ?? item.location.key));
      await refresh(affected.map((item) => item.location), verified);
    } finally {
      writing = false;
      onWriting(false);
      busy = "";
      onEnd?.(verified);
    }
  }

  function back() {
    if (busy) return;
    void closeBatch(plans);
    plans = [];
    stage = "list";
    void restoreList();
  }

  async function restoreList() {
    await tick();
    if (rows) rows.scrollTop = scroll;
    if (focus && active && visible.has(focus)) await focusRow();
    else if (focus && rows && active) {
      const first = rows.querySelector<HTMLElement>(".location");
      const index = first?.offsetHeight ? Math.ceil(scroll / first.offsetHeight) : 0;
      focus = matches[Math.min(index, matches.length - 1)].key;
      await focusRow();
    }
    else search?.focus();
  }

  function showResult() {
    if (!result || busy) return;
    fetch = result.fetch;
    plans = result.items;
    stage = "result";
    void tick().then(() => list?.focus());
  }

  onMount(() => {
    // 返回时只自动复核本机；之前的 SSH 选择不能让下一次本机批次隐式连接。
    const valid = new Set(locations.filter((row) => row.path && !row.projectHostId && !row.projectError).map(overviewIdentity));
    for (const key of checked) if (!valid.has(key)) {
      checked.delete(key);
      removed++;
    }
    if (!focus) search?.focus();
    void load().then(() => {
      if (alive && saved.focus && !queryChanged) void restoreList();
    });
  });
  onDestroy(() => {
    alive = false;
    Object.assign(saved, {
      query, order, filter, focus: active?.key ?? focus, scroll, checked: [...checked],
      uncertain: [...uncertainKeys], result,
    });
    if (!writing) void closeBatch(plans);
  });
</script>

<section class="overview" class:is-workbench={layout === "workbench"} data-overview-layout={layout}
  aria-label="项目仓库总览" bind:clientWidth={width}>
  {#if stage === "list"}
    <header class="overview-head controls">
      {#if onBack}
        <button type="button" class="btn btn-ghost btn-sm" onclick={onBack}><Icon name="arrow-left" size={13} />项目成员</button>
      {/if}
      <div class="titles">
        {#if layout === "workbench"}<h2 title={title}>{title}</h2>{/if}
        <small>{repoCount} 个仓库 · {locations.length} 个位置</small>
      </div>
      {#if result}
        <button type="button" class="btn btn-ghost btn-sm" title={busy || "查看上一次同步结果"} disabled={!!busy} onclick={showResult}><Icon name="history" size={14} />上次结果</button>
      {/if}
      <button type="button" class="btn btn-secondary btn-sm" title="仅读取本机工作区和已有的上游记录" disabled={!!busy} onclick={() => void load()}><Icon name="refresh" size={13} />刷新本机</button>
      {#if onManage}
        <button type="button" class="btn btn-primary btn-sm" title={busy || "管理项目成员"} disabled={!!busy} onclick={() => onManage?.()}><Icon name="plus" size={14} />添加仓库</button>
      {/if}
    </header>
    <div class="controls tools">
      <div class="filters" role="group" aria-label="仓库状态">
        {#each filters as option (option.value)}
          <button type="button" aria-pressed={filter === option.value} onclick={() => chooseFilter(option.value)}>
            {option.label}<span>{option.count}</span>
          </button>
        {/each}
      </div>
      <SelectMenu class="overview-filter" variant="chip" label="筛选仓库状态"
        value={filter} options={FILTER_OPTIONS} width={180} onChange={chooseFilter} />
      <div class="field sm">
        <Icon name="search" size={14} />
        <input bind:this={search} aria-label="搜索仓库或分支" bind:value={query} placeholder="仓库、主机、路径或分支"
          oninput={() => chooseFilter(filter)} onkeydown={(event) => navigate(event)} />
        {#if query}
          <button type="button" class="field-clear" aria-label="清除搜索" onclick={() => { query = ""; search?.focus(); }}><Icon name="x" size={12} /></button>
        {/if}
      </div>
      <SelectMenu label="排列仓库" variant="chip" value={order} width={160}
        options={[{ value: "default", label: "默认排序" }, { value: "priority", label: "异常优先" }, { value: "name", label: "按名称" }]}
        onChange={(value) => { order = value; if (rows) rows.scrollTop = 0; }} />
      <button type="button" class="icon-btn sm" aria-label="切换仓库详情" title={active ? "仓库详情" : "当前没有可查看的位置"} aria-pressed={showInspector}
        disabled={!active} onclick={() => { detail = !showInspector; selectionOpen = false; }}><Icon name="sidebar" size={15} /></button>
    </div>
    <div class="surface">
      <div class="table">
        <div class="columns labels">
          <input type="checkbox" class="checkbox" aria-label={"全选筛选内的 " + selectable.length + " 个可用位置"}
            title="仅切换当前筛选内的可用位置" checked={all}
            indeterminate={!all && selectable.some((row) => checked.has(overviewIdentity(row)))}
            disabled={!!busy || !selectable.length} onchange={() => {
              const remove = all;
              for (const row of selectable) if (remove) checked.delete(overviewIdentity(row)); else checked.add(overviewIdentity(row));
              if (!checked.size) selectionOpen = false;
              if (!wide) detail = false;
            }} />
          <span>仓库 / 位置</span><span>分支</span><span>工作区</span><span title="相对已有的上游记录">↑ 推 ↓ 拉</span><span class="age">远程核对</span>
        </div>
        <div class="rows" bind:this={rows} onscroll={(event) => scroll = event.currentTarget.scrollTop}>
          {#each matches as row (row.key)}
            {@const status = statuses.get(row.key)}
            {@const chosen = checked.has(overviewIdentity(row))}
            {@const current = !!row.path && !!currentPath && checkoutKey(row.path) === checkoutKey(currentPath)}
            {@const note = errors.get(row.key) ?? (status?.note || (status?.missing ? "位置缺失" : !row.path ? "位置未关联" : row.projectHostId ? "SSH 尚未核对" : "状态未知"))}
            <div class="location columns" class:chosen class:focused={active === row} class:current>
              <input type="checkbox" class="checkbox" aria-label={"选择 " + row.name + " " + row.displayPath}
                checked={chosen} disabled={!!busy || !canSelect(row)}
                title={busy || (canSelect(row) ? "勾选用于批量同步" : row.projectError || (uncertainKeys.has(row.key) ? "请先到单仓核对结果" : note))}
                onchange={() => toggle(row)} />
              <button type="button" class="inspect" tabindex={active === row ? 0 : -1} aria-label={"查看 " + row.name + " " + row.host + " " + row.displayPath}
                title={row.name + " · " + row.host + " · " + row.displayPath}
                onkeydown={(event) => navigate(event, row)}
                onclick={() => void showDetails(row)}
                ondblclick={() => open(row)}>
                <span class="identity">
                  <span class="repo-badge" style={`--hue:${hueOf(row.path ?? row.displayPath)}`} aria-hidden="true">{repoBadgeLetter(row.name, [row.name])}</span>
                  <span class="identity-copy">
                    <strong>{row.name}</strong>
                    <small>{#if current}当前 · {/if}{#if status?.linked}工作树 · {/if}{#if row.host !== "本机"}{row.host} · {/if}<bdi>{row.displayPath}</bdi></small>
                  </span>
                </span>
                {#if status?.status === "ready"}
                  <span class="branch mono" title={status.branch ?? status.detached ?? "未检出分支"}><Icon name="branch" size={12} /><span>{status.branch ?? status.detached ?? "未检出分支"}</span></span>
                  <span class="fact" title={"读取于 " + time(status.checkedAtMs)}>
                    {#if uncertainKeys.has(row.key)}<span class="danger">结果待核对</span>
                    {:else if status.conflicted}<span class="danger"><Icon name="alert-circle" size={12} /> {status.conflicted} 冲突</span>
                    {:else if status.dirty === null}改动未知
                    {:else if status.dirty}<span class="warning">{status.changed ?? "?"} 个改动</span>
                    {:else}<Icon name="check" size={12} /> 干净{/if}
                  </span>
                  <span class="mono tracking" class:ahead={!!status.upstream && !!(status.ahead || status.behind)} title={status.upstream ?? "无上游"}>
                    {status.upstream ? "↑" + (status.ahead ?? "?") + " ↓" + (status.behind ?? "?") : "无上游"}
                  </span>
                  <small class="age" class:warning={status.remoteCheckStale} title={"远程 " + time(status.remoteCheckedAtMs)}>
                    {status.remoteCheckStale ? "已过期" : status.remoteCheckedAtMs ? relativeTime(status.remoteCheckedAtMs / 1000) : "未核对"}
                  </small>
                {:else}
                  <span class="note" title={note}>{note}</span>
                {/if}
              </button>
              {#if onFavorite && row.repositoryId}
                <button type="button" class="icon-btn sm favorite" class:starred={row.favorite}
                  aria-label={(row.favorite ? "取消收藏 " : "收藏 ") + row.name + " " + row.displayPath}
                  title={row.favorite ? "取消收藏" : "收藏仓库"} aria-pressed={!!row.favorite} disabled={!!busy || favoriteBusy}
                  onclick={() => onFavorite?.(row)}><Icon name="star" size={14} /></button>
              {:else if onOpenRepo && row.path}
                <button type="button" class="btn btn-ghost btn-sm" disabled={!!busy || status?.missing || (layout === "modal" && current)}
                  title={status?.missing ? note : row.displayPath} onclick={() => open(row)}>{current ? "当前" : "打开"}</button>
              {/if}
            </div>
          {:else}
            <div class="empty">
              {#if !locations.length}
                <Icon name="layers" size={20} /><strong>这里还没有仓库</strong>
                {#if onManage}<button type="button" class="btn btn-secondary btn-sm" onclick={() => onManage?.()}>管理项目</button>{/if}
              {:else}
                <strong>{busy || "没有匹配的仓库位置"}</strong>
                <button type="button" class="btn btn-secondary btn-sm" onclick={() => { query = ""; chooseFilter("all"); search?.focus(); }}>清除搜索与筛选</button>
              {/if}
            </div>
          {/each}
        </div>
      </div>
      {#if selectionOpen}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <aside class="inspector selection" aria-label="已选位置清单" onkeydown={panelKeys} bind:this={panel}>
          <header class="controls"><strong>已选 {selected.length} 个位置</strong>
            <button type="button" class="icon-btn sm" aria-label="关闭清单" onclick={closeSelection}><Icon name="x" size={14} /></button>
          </header>
          {#each selected as row (row.key)}
            <div class="selected-row">
              <strong>{row.name}</strong>
              <small>{row.host}{visible.has(row.key) ? "" : " · 筛选外"}</small>
              <small class="mono">{row.displayPath}</small>
              <button type="button" class="btn btn-ghost btn-sm" title={busy || "从已选位置移除"} disabled={!!busy} onclick={() => { toggle(row); if (!checked.size) selectionOpen = false; }}>取消勾选</button>
            </div>
          {/each}
        </aside>
      {:else if showInspector && active}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="inspector" bind:this={panel} onkeydown={panelKeys}>
          {#key active.key}
            <OverviewInspector row={active} status={statuses.get(active.key)} {nextId}
              error={active.projectError || blockedReason || (uncertainKeys.has(active.key) ? "上次写入结果不明，请打开仓库核对。" : errors.get(active.key))}
              busy={!!busy} current={!!currentPath && !!active.path && checkoutKey(active.path) === checkoutKey(currentPath)}
              onClose={() => { detail = false; void focusRow(); }}
              onOpen={() => open(active)} onRefresh={() => void load(active)}
              onManage={() => onManage ? onManage(active) : onBack?.()}
              onFetch={() => void preview([active], true)} onFastForward={() => void preview([active], false)} />
          {/key}
        </div>
      {/if}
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
            {#if stage === "preview" && !visible.has(item.location.key)}<span class="warning">筛选外</span>{/if}
            <span class="chip">{{ ready: "可执行", skipped: "跳过", done: "成功", failed: "失败", running: "执行中", uncertain: "待核对" }[item.state]}</span>
            {#if item.state === "uncertain" && onOpenRepo && liveRow(item.location)?.path}
              <button type="button" class="btn btn-secondary btn-sm" title={busy || "请到单仓核对写入结果"} disabled={!!busy} onclick={() => open(item.location)}>到单仓核对</button>
            {/if}
            <span class="chip">{item.location.host}</span>
            <code class="preview-path">{item.location.displayPath}</code>
          </div>
          <div class="result" class:danger={item.state === "failed" || item.state === "uncertain"}>
            {item.state === "running" ? "正在执行…" : item.message}
          </div>
          {#if !fetch && plan?.targetOid && plan.token && !plan.blocker}
            <small class="status-meta mono">{plan.branch} ← {plan.upstream} · {plan.headOid?.slice(0, 8)} → {plan.targetOid.slice(0, 8)}
              · 上次获取或核对 {time(statuses.get(item.location.key)?.remoteCheckedAtMs)}</small>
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
    {#if stage === "list" && selected.length}
      <button type="button" class="btn btn-ghost btn-sm" class:warning={hidden > 0} aria-expanded={selectionOpen} bind:this={selectionButton}
        onclick={() => {
          selectionOpen = !selectionOpen;
          if (selectionOpen) void tick().then(() => panel?.querySelector<HTMLElement>("button")?.focus());
        }}>
        已选 {selected.length} 个位置{hidden ? " · " + hidden + " 个在筛选外" : ""}
      </button>
      <button type="button" class="btn btn-ghost btn-sm" title={busy || "取消全部勾选"} disabled={!!busy} onclick={() => { checked.clear(); selectionOpen = false; }}>清空</button>
    {/if}
    <span role="status" class="foot-status">{busy || (stage === "result"
      ? "成功 " + completed + " · 失败 " + failed.length + " · 待核对 " + uncertain + " · 跳过 " + skipped
      : blockedReason || (stage === "preview" ? plans.length + " 个位置 · " + ready + " 项可执行 · 跳过 " + skipped + (failed.length ? " · 失败 " + failed.length : "") :
        removed ? removed + " 个位置失效，已取消勾选" : selected.length ? "" : matches.length + " 个位置 · " + selectable.length + " 个可选"))}</span>
    {#if stage === "list"}
      <button type="button" class="btn btn-secondary btn-sm" title={disabledReason ?? "预览后确认获取"} disabled={!!disabledReason}
        onclick={() => void preview(selected, true)}>预览批量获取</button>
      <button type="button" class="btn btn-primary btn-sm" title={disabledReason ?? "预览将带入的提交和文件"} disabled={!!disabledReason}
        onclick={() => void preview(selected, false)}>预览批量拉取（仅快进）</button>
    {:else}
      <button type="button" class="btn btn-secondary btn-sm" title={busy || "回到项目总览"} disabled={!!busy} onclick={back}>{stage === "preview" ? "取消" : "返回总览"}</button>
      {#if stage === "preview"}
        <button type="button" class="btn btn-primary btn-sm" title={busy || blockedReason || (!ready ? "没有可执行的项目" : undefined)} disabled={!!busy || !!blockedReason || !ready} onclick={() => void confirm()}>
          {fetch ? "确认获取" : "确认快进"} {ready} 项
        </button>
      {:else if failed.length && failed.every((item) => { const row = liveRow(item); return row && canSelect(row); })}
        <button type="button" class="btn btn-secondary btn-sm" title={busy || blockedReason || "重新预览失败的仓库"} disabled={!!busy || !!blockedReason} onclick={() => void preview(failed, fetch)}>仅重试失败项…</button>
      {/if}
    {/if}
  </div>
</section>


<style>
  .overview {
    container: overview / inline-size;
    flex: 1;
    display: flex;
    flex-direction: column;
    height: min(650px, calc(100vh - 180px));
    min-height: 260px;
    min-width: 0;
    font-size: var(--text-sm);
    color: var(--fg);
    background: var(--surface);
  }
  .overview.is-workbench { height: 100%; min-height: 0; }
  .controls, .filters, .identity, .branch, .fact {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }
  .controls { flex-wrap: wrap; }
  .overview-head, .tools, .overview-stage-head, .foot {
    padding: var(--space-10) var(--space-16);
    flex: none;
  }
  .overview-head { padding-top: var(--space-16); }
  .titles { flex: 1; min-width: 0; }
  .titles h2 { margin: 0 0 var(--space-2); font-size: var(--text-xl); font-weight: var(--weight-semibold); }
  .titles h2, .identity-copy > *, .branch span, .note, .age {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  small, .muted, .labels, .note, .tracking, .branch, .fact, .foot-status {
    font-size: var(--text-xs);
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
  }
  small, .identity-copy strong { display: block; }
  .tools { padding-top: var(--space-4); }
  .field { min-width: 130px; flex: 1 1 150px; max-width: 350px; }
  .filters { gap: var(--space-2); margin-right: auto; }
  .filters button, .inspect {
    border: 0;
    background: transparent;
    font: inherit;
    text-align: left;
    cursor: pointer;
    color: var(--fg);
    padding: 0;
    min-width: 0;
  }
  .filters button {
    display: inline-flex; align-items: center; gap: var(--space-6);
    border-radius: var(--radius-sm);
    height: var(--control-h-28); padding: 0 var(--space-8);
    color: var(--fg-subtle); font-size: var(--text-xs);
  }
  .filters button:hover, .location:hover { background: var(--hover); }
  .filters button[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-text); font-weight: var(--weight-semibold); }
  .filters button span { font-variant-numeric: tabular-nums; }
  .surface { position: relative; display: flex; flex: 1; min-height: 0; border-top: 1px solid var(--border); }
  .table { flex: 1; min-width: 0; display: flex; flex-direction: column; container: locations / inline-size; }
  .rows { flex: 1; overflow: auto; min-height: 0; overscroll-behavior: contain; }
  .rows:focus-visible, .inspect:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  .columns {
    display: grid;
    grid-template-columns: 18px minmax(145px, 1.6fr) minmax(98px, 1fr) 88px 72px 78px 48px;
    align-items: center;
    gap: var(--space-8);
    padding: 0 var(--space-12);
    border-bottom: 1px solid var(--border);
  }
  .labels { flex: none; height: var(--control-h-32); background: var(--surface-2); }
  .inspect {
    grid-column: 2 / -2;
    display: grid;
    grid-template-columns: subgrid;
    align-items: center;
    height: 100%;
  }
  .location { height: 55px; }
  .location.chosen { background: var(--surface-2); }
  .location.focused { background: var(--accent-soft); box-shadow: inset 3px 0 var(--accent); }
  .identity-copy { min-width: 0; }
  .identity-copy small { margin-top: var(--space-2); direction: rtl; text-align: left; }
  .identity-copy strong { font-weight: var(--weight-semibold); }
  .current .identity-copy strong, .ahead { color: var(--accent-text); }
  .note { grid-column: 2 / -1; }
  .branch, .fact { gap: var(--space-4); color: var(--fg-subtle); }
  .fact > span { display: inline-flex; align-items: center; gap: var(--space-4); white-space: nowrap; }
  .warning, .favorite.starred { color: var(--warning-text); }
  .favorite.starred :global(svg) { fill: currentColor; }
  .favorite { justify-self: end; }
  .inspector {
    background: var(--surface-2);
    border-left: 1px solid var(--border);
    flex: none;
    width: clamp(274px, 27%, 338px);
    overflow: hidden;
    min-height: 0;
  }
  .selection { padding: var(--space-12); overflow: auto; }
  .selection header { justify-content: space-between; }
  .selected-row { overflow-wrap: anywhere; padding: var(--space-10) 0; border-bottom: 1px solid var(--border); }
  .empty { display: grid; justify-items: center; gap: var(--space-12); padding: var(--space-32); }
  .preview-row { padding: var(--space-12) var(--space-16); border-bottom: 1px solid var(--border); overflow-wrap: anywhere; }
  .preview-row-head { display: flex; flex-wrap: wrap; gap: var(--space-6); align-items: center; }
  .preview-path { font-size: var(--text-xs); color: var(--fg-muted); overflow-wrap: anywhere; }
  .foot { border-top: 1px solid var(--border); }
  .foot-status { flex: 1; overflow-wrap: anywhere; }
  .foot-status:empty { flex-basis: 0; }
  .overview-stage-head { border-bottom: 1px solid var(--border); }
  @container overview (min-width: 701px) {
    .tools :global(.overview-filter) { display: none; }
  }
  @container overview (max-width: 700px) {
    .filters { display: none; }
    .field { max-width: none; }
  }
  @container overview (max-width: 931px) {
    .inspector {
      position: absolute;
      inset: 0 0 0 auto;
      width: min(332px, 100%);
      z-index: 2;
      box-shadow: var(--shadow-lg);
    }
    .controls { padding-inline: var(--space-10); gap: var(--space-4); }
    .filters button { padding-inline: var(--space-6); }
  }
  .overview:not(.is-workbench) .inspector {
    position: absolute; inset: 0 0 0 auto; width: min(332px, 100%); z-index: 2;
    box-shadow: var(--shadow-lg);
  }
  @container locations (max-width: 730px) {
    .columns { grid-template-columns: 16px minmax(140px, 1.45fr) minmax(80px, 1fr) 82px 70px 44px; gap: var(--space-6); }
    .age { display: none; }
  }
  @container locations (max-width: 540px) {
    .columns { grid-template-columns: 16px minmax(110px, 1.3fr) minmax(60px, 1fr) 75px 58px 44px; padding-inline: var(--space-6); }
    .repo-badge { display: none; }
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
</style>
