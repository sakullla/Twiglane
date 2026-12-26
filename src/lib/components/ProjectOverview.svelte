<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { api } from "../api";
  import { batchMatches, closeBatch, executeBatch, prepareBatch, type BatchItem, type ProjectLocation } from "../batch-sync";
  import { normalizeError } from "../errors";
  import type { WorktreeItem } from "../types";
  import { relativeTime } from "../ui";
  import { queryTokens } from "../palette-match";
  import { isImeComposing } from "../shortcut-bindings.svelte";
  import { isRemoteRepositoryKey } from "../remote-worktree";
  import { pathDivergence, repeatedNames } from "../recent";
  import { OverviewReader } from "../overview-reader";
  import { checkoutKey } from "../workspaces";
  import {
    localLocation, locationIssue, matchOverview, overviewIdentity, OverviewVerification,
    priority, trackingLabel, type OverviewMemory,
  } from "../overview";
  import OverviewBatchReview from "./OverviewBatchReview.svelte";
  import OverviewInspector from "./OverviewInspector.svelte";
  import Icon from "./Icon.svelte";
  import SelectMenu, { type SelectMenuOption } from "./SelectMenu.svelte";

  const FILTER_OPTIONS: SelectMenuOption[] = [
    { value: "all", label: "全部状态" },
    { value: "dirty", label: "有改动" },
    { value: "conflict", label: "有冲突" },
    { value: "sync", label: "待同步" },
    { value: "issues", label: "异常" },
    { value: "unknown", label: "待核对" },
  ];

  let {
    locations,
    nextId,
    readLocal,
    blockedReason,
    currentPath,
    layout = "modal",
    title = "多仓项目总览",
    memory,
    verification = new OverviewVerification(),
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
    readLocal?: typeof api.worktreeOverview;
    blockedReason: string | null;
    currentPath: string | null;
    layout?: "modal" | "workbench";
    title?: string;
    memory?: OverviewMemory;
    verification?: OverviewVerification;
    onManage?: (row?: ProjectLocation) => void;
    onFavorite?: (row: ProjectLocation) => void;
    favoriteBusy?: boolean;
    onOpenRepo?: (path: string, projectHostId?: string) => void;
    onBack?: () => void;
    onWriting: (writing: boolean) => void;
    onEnd?: (items: WorktreeItem[]) => void;
  } = $props();

  const instanceId = $props.id();
  const saved = untrack(() => memory ?? {});
  let query = $state(saved.query ?? "");
  let filter = $state(saved.filter ?? "all");
  let order = $state(saved.order ?? "default");
  let focus = $state(saved.focus ?? "");
  // 打开仓库可能在同一轮更新中卸载总览。销毁回调能读到的响应式焦点仍可能是上一行。
  let openingFocus = "";
  let scroll = $state(saved.scroll ?? 0);
  let listHeight = $state(0);
  let shiftAnchor = "";
  const focusIndex = saved.focusIndex ?? 0;
  let info = $state("");
  let progress = $state(0);
  let totalSteps = $state(0);
  let width = $state(0);
  let docked = $state(saved.inspector ?? true);
  let floating = $state(false);
  let selectionOpen = $state(false);
  let stage = $state<"list" | "preview" | "result">("list");
  let fetch = $state(false);
  let busy = $state("");
  let writing = $state(false);
  let preparing = $state(false);
  let cancelRequested = $state(false);
  let plans = $state.raw<BatchItem[]>([]);
  // 仅在一次快进预览内缩小已核对的范围。取消后保留总览勾选，重新预览必须重新核对。
  const excluded = new SvelteSet<string>();
  let result = $state.raw(saved.result);
  let batchReview = $state<ReturnType<typeof OverviewBatchReview>>();
  let rows = $state<HTMLElement>();
  let search = $state<HTMLInputElement>();
  let alive = true;
  let removed = $state(0);
  let interacted = false;
  let panel = $state<HTMLElement>();
  let selectionButton = $state<HTMLButtonElement>();
  const targets = $derived(new Map(locations.map((row) => [overviewIdentity(row), row])));
  const checked = new SvelteSet(saved.checked ?? []);
  let detailButton = $state<HTMLButtonElement>();
  let returnToToggle = false;
  const reader = new OverviewReader();
  const { statuses, errors } = reader;
  const words = $derived(queryTokens(query));
  const searched = $derived(locations.filter((row) => matchOverview(row, statuses.get(row.key), words, verification.needed(row.path))));
  const repoCount = $derived(new Set(locations.map((row) => row.repositoryId ?? row.key)).size);
  const wide = $derived(width >= 932 && layout === "workbench");
  const showInspector = $derived(!selectionOpen && (wide ? docked : floating));
  const duplicates = $derived.by(() => {
    const hints = new Map<string, string>();
    for (const name of repeatedNames(locations)) {
      const group = locations.filter((row) => row.name === name);
      const paths = pathDivergence(group.map((row) => row.displayPath));
      for (const row of group) {
        const part = paths.get(row.displayPath);
        if (row.displayPath.length > 32 && part?.head && part.diverge) hints.set(row.key, "…" + part.head.at(-1) + part.diverge + part.tail);
      }
    }
    return hints;
  });
  const filters = $derived(FILTER_OPTIONS.map(({ value, label }) => ({
    value, label: value === "all" ? "全部" : label,
    count: searched.filter((row) => inFilter(row, value)).length,
  })));
  const matches = $derived.by(() => {
    const items = searched.filter((row) => inFilter(row, filter));
    if (order === "name") items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.displayPath.localeCompare(b.displayPath));
    if (order === "priority") items.sort((a, b) => score(b) - score(a));
    return items;
  });
  const active = $derived(matches.find((row) => row.key === focus) ?? matches[0]);
  const activeIndex = $derived(active ? matches.indexOf(active) : -1);
  // 小清单直接呈现。长清单保留当前焦点节点，滚动及跨页跳转时不让键盘焦点掉到页面上。
  const rowHeight = 54;
  const virtual = $derived(matches.length > 100 && listHeight > 0);
  const rendered = $derived.by(() => {
    if (!virtual) return matches.map((row, index) => ({ row, index }));
    const first = Math.max(0, Math.floor(scroll / rowHeight) - 6);
    const last = Math.min(matches.length, Math.ceil((scroll + listHeight) / rowHeight) + 6);
    const items = matches.slice(first, last).map((row, index) => ({ row, index: first + index }));
    if (active && (activeIndex < first || activeIndex >= last)) items.push({ row: active, index: activeIndex });
    return items;
  });
  const visible = $derived(new Set(matches.map((row) => row.key)));
  const selectable = $derived(matches.filter(canSelect));
  const all = $derived(selectable.length > 0 && selectable.every((row) => checked.has(overviewIdentity(row))));
  const selected = $derived(locations.filter((row) => checked.has(overviewIdentity(row))));
  const hidden = $derived(selected.filter((row) => !visible.has(row.key)).length);
  const invalidSelection = $derived(selected.some((row) => !canSelect(row)));
  const disabledReason = $derived(busy || blockedReason || (invalidSelection ? "请重新核对不可用的位置" : selected.length ? null : "请先勾选仓库"));
  const eligible = $derived(plans.filter((item) => item.state === "ready"));
  const ready = $derived(eligible.filter((item) => !excluded.has(item.location.key)).length);
  const skipped = $derived(plans.filter((item) => item.state === "skipped").length);
  const completed = $derived(plans.filter((item) => item.state === "done").length);
  const failed = $derived(plans.filter((item) => item.state === "failed").map((item) => item.location));
  const uncertain = $derived(plans.filter((item) => item.state === "uncertain").length);

  function score(row: ProjectLocation) {
    if (verification.needed(row.path)) return 7;
    const status = statuses.get(row.key);
    if (locationIssue(row, status, errors.get(row.key))?.problem) return 5;
    return status?.conflicted ? 6 : status ? priority(status) : 1;
  }

  function inFilter(row: ProjectLocation, value: string) {
    const status = statuses.get(row.key);
    if (value === "issues" || value === "unknown") {
      if (verification.needed(row.path) || locationIssue(row, status, errors.get(row.key))?.problem) return true;
      if (value === "issues") return false;
    }
    return batchMatches(status, value);
  }

  function canSelect(row: ProjectLocation) {
    const status = statuses.get(row.key);
    return !!row.path && (localLocation(row) || !!row.projectHostId && isRemoteRepositoryKey(row.path))
      && !row.projectError && !verification.needed(row.path)
      && !errors.has(row.key) && status?.status === "ready" && !status.missing;
  }

  function forget(row: ProjectLocation) {
    if (checked.delete(overviewIdentity(row))) removed++;
    if (checked.size === 0) selectionOpen = false;
  }

  function toggle(row: ProjectLocation, range = false) {
    if (busy) return;
    const key = overviewIdentity(row);
    const remove = checked.has(key);
    if (!remove && !canSelect(row)) return;
    const from = range && shiftAnchor ? matches.findIndex((item) => item.key === shiftAnchor) : -1;
    const to = matches.indexOf(row);
    if (from >= 0 && to >= 0) {
      for (const item of matches.slice(Math.min(from, to), Math.max(from, to) + 1)) {
        if (remove) checked.delete(overviewIdentity(item));
        else if (canSelect(item)) checked.add(overviewIdentity(item));
      }
    } else if (remove) checked.delete(key);
    else checked.add(key);
    shiftAnchor = row.key;
    removed = 0;
    info = "";
    floating = false;
    if (!checked.size && selectionOpen) {
      selectionOpen = false;
      void focusRow();
    }
  }

  function selectVisible(remove = false) {
    if (busy) return;
    for (const row of selectable) {
      if (remove) checked.delete(overviewIdentity(row));
      else checked.add(overviewIdentity(row));
    }
    shiftAnchor = "";
    removed = 0;
    info = "";
    if (!checked.size) selectionOpen = false;
    floating = false;
  }

  function clearChecked(hiddenOnly = false) {
    if (busy) return;
    for (const row of selected) {
      if (!hiddenOnly || !visible.has(row.key)) checked.delete(overviewIdentity(row));
    }
    shiftAnchor = "";
    if (!checked.size) selectionOpen = false;
    removed = 0;
    void tick().then(() => {
      if (selectionOpen) panel?.querySelector<HTMLElement>("button")?.focus();
      else if (active) void focusRow();
      else search?.focus();
    });
  }

  function chooseFilter(value: string) {
    interacted = true;
    info = "";
    filter = value;
    focus = "";
    shiftAnchor = "";
    scroll = 0;
    if (rows) rows.scrollTop = 0;
    floating = false;
  }

  function clearSearch() {
    query = "";
    chooseFilter(filter);
    search?.focus();
  }

  function changeOrder(value: string) {
    order = value;
    shiftAnchor = "";
    interacted = true;
    if (focus && visible.has(focus)) void focusRow(false);
    else if (rows) rows.scrollTop = 0;
  }

  function open(row: ProjectLocation) {
    const current = liveRow(row);
    if (busy || !current || !onOpenRepo) return;
    focus = row.key;
    if (!current.path || statuses.get(row.key)?.missing || (!current.projectHostId && !localLocation(current))) {
      void showDetails(current);
      return;
    }
    openingFocus = row.key;
    onOpenRepo(current.path, current.projectHostId);
    void tick().then(() => openingFocus = "");
  }

  async function focusRow(moveFocus = true) {
    await tick();
    if (!alive) return;
    const node = rows?.querySelector<HTMLElement>(".location.focused .inspect");
    if (moveFocus) (node ?? search)?.focus({ preventScroll: true });
    node?.scrollIntoView?.({ block: "nearest" });
  }

  async function showDetails(row: ProjectLocation, viaToggle = false) {
    focus = row.key;
    selectionOpen = false;
    returnToToggle = viaToggle;
    if (wide) docked = true;
    else floating = true;
    await tick();
    if (!wide) panel?.querySelector<HTMLElement>("button:enabled")?.focus({ preventScroll: true });
  }

  function closeDetail() {
    if (wide) docked = false;
    floating = false;
    if (returnToToggle) detailButton?.focus();
    else void focusRow();
  }

  function closeSelection() {
    selectionOpen = false;
    if (selectionButton?.isConnected) selectionButton.focus();
    else void focusRow();
  }

  function panelKeys(event: KeyboardEvent) {
    if (isImeComposing(event) || event.defaultPrevented) return;
    if (event.key === "Escape" || (event.key === "ArrowLeft" && !selectionOpen)) {
      if (selectionOpen) closeSelection();
      else closeDetail();
    } else if (width < 640 && event.key === "Tab" && panel) {
      const items = panel.querySelectorAll<HTMLElement>("button:enabled");
      if (!items.length) return;
      const last = items[items.length - 1];
      if (event.shiftKey && event.target === items[0]) last.focus();
      else if (!event.shiftKey && event.target === last) items[0].focus();
      else return;
    } else if (!selectionOpen && active && (event.key === "ArrowDown" || event.key === "ArrowUp")
        && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
      const next = matches[activeIndex + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) {
        focus = next.key;
        void focusRow(false);
        void tick().then(() => panel?.querySelector<HTMLElement>("button:enabled")?.focus({ preventScroll: true }));
      }
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function navigate(event: KeyboardEvent, row?: ProjectLocation) {
    if (isImeComposing(event) || event.defaultPrevented || event.altKey) return;
    if (preparing && event.key === "Escape") return;
    const key = event.key;
    const index = row ? matches.indexOf(row) : -1;
    if (event.ctrlKey || event.metaKey) {
      if (!row || key.toLowerCase() !== "a" || event.shiftKey) return;
      selectVisible();
    } else if (row && key === " ") {
      focus = row.key;
      toggle(row, event.shiftKey);
    } else if (event.shiftKey) return;
    else if (key === "ArrowDown" || key === "ArrowUp" ||
        (row && ["PageDown", "PageUp", "Home", "End"].includes(key))) {
      const by = key.startsWith("Page") ? Math.max(1, Math.floor(listHeight / rowHeight) - 1) : 1;
      const next = key === "Home" ? 0 : key === "End" ? matches.length - 1 :
        index < 0 ? key === "ArrowUp" ? matches.length - 1 : 0 :
        index + (key.endsWith("Down") ? by : -by);
      focus = matches[Math.max(0, Math.min(matches.length - 1, next))]?.key ?? "";
      interacted = true;
      void focusRow();
    } else if (key === "Enter" && active) open(row ?? active);
    else if (row && key === "ArrowRight") void showDetails(row);
    else if (row && key === "/") search?.focus();
    else if (key === "Escape" && !row && query) clearSearch();
    else if (key === "Escape" && selectionOpen) closeSelection();
    else if (key === "Escape" && showInspector && active) closeDetail();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function stageKeys(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event) || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (preparing) cancelPreview();
    else back();
  }

  function time(value?: number | null) {
    return value ? new Date(value).toLocaleString() : "未核对";
  }

  function refresh(rows: ProjectLocation[], scope: "local" | "selected") {
    return reader.read(rows, {
      scope, nextId, readLocal,
      onRead: (row) => { if (!canSelect(row)) forget(row); },
      onProgress: (count, total, ssh) => {
        busy = ssh ? "正在核对 " + ssh.name : "已读取本机 " + count + "/" + total;
      },
    });
  }

  export function commandStatus() {
    const refreshBlocked = stage !== "list"
      ? "返回总览列表后可以刷新"
      : busy || (!locations.some(localLocation) ? "没有可刷新的本机仓库" : null);
    return { refreshBlocked, searchable: stage === "list" };
  }

  export function refreshLocal() {
    if (!commandStatus().refreshBlocked) void load();
  }

  async function load(target?: ProjectLocation) {
    if (busy || stage !== "list") return;
    const rowFocused = !!rows?.contains(document.activeElement);
    info = "";
    busy = target ? "正在核对 " + target.name : "正在读取本机";
    try {
      await refresh(target ? [target] : locations, target ? "selected" : "local");
    } catch (error) {
      info = normalizeError(error).message;
    } finally {
      busy = "";
      if (alive && rowFocused && rows?.contains(document.activeElement)) void focusRow(false);
    }
  }

  function acknowledge(row: ProjectLocation) {
    if (busy || !row.path || !verification.acknowledge(row.path)) return;
    void load(row);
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
    info = "";
    preparing = true;
    cancelRequested = false;
    progress = 0;
    totalSteps = rows.length;
    try {
      await closeBatch(plans);
      const next = await prepareBatch(rows, fetch, api.projectBatchSession, nextId,
        (index) => {
          progress = index;
          busy = "正在核对 " + (index + 1) + "/" + rows.length + " · " + rows[index].name;
        }, () => !alive || cancelRequested);
      if (!alive || cancelRequested) {
        await closeBatch(next);
        info = "已取消预览";
        return;
      }
      excluded.clear();
      plans = next;
      stage = "preview";
      await tick();
      batchReview?.focusList();
    } catch (error) {
      info = normalizeError(error).message;
    } finally {
      busy = "";
      preparing = false;
    }
  }

  function cancelPreview() {
    cancelRequested = true;
    busy = "正在结束当前读取…";
  }

  function togglePlan(key: string) {
    if (stage !== "preview" || fetch || busy || eligible.length < 2 ||
        !eligible.some((item) => item.location.key === key)) return;
    if (excluded.has(key)) excluded.delete(key);
    else excluded.add(key);
  }

  async function confirm() {
    if (busy || blockedReason || stage !== "preview" || !ready) return;
    const count = ready;
    progress = 0;
    totalSteps = count;
    const verified: WorktreeItem[] = [];
    writing = true;
    onWriting(true);
    busy = "正在执行";
    try {
      // 先固定执行范围，排除项仍出现在结果里。共享引用的获取计划不可逐工作树拆分。
      const runningPlans = plans;
      for (const item of runningPlans) {
        if (item.state === "ready" && excluded.has(item.location.key)) {
          item.state = "skipped";
          item.message = "本次未勾选，已跳过快进。";
        }
      }
      excluded.clear();
      await executeBatch(runningPlans, fetch, nextId, () => {
        plans = runningPlans.map((item) => ({ ...item }));
        const running = plans.find((item) => item.state === "running");
        if (running) busy = (fetch ? "获取 " : "快进 ") + (++progress) + "/" + count + " · " + running.location.name;
      }, () => {
        if (!alive) return "已停止";
        if (runningPlans.some((item) => !liveRow(item.location) || liveRow(item.location)?.projectError || verification.needed(item.location.path))) {
          return "项目位置已变化，请重新核对";
        }
        return blockedReason;
      });
      stage = "result";
      const unknown = new Set(plans.filter((item) => item.state === "uncertain").map((item) => item.location.key));
      for (const item of plans) {
        if (item.location.path && unknown.has(item.sharedWith ?? item.location.key)) verification.require(item.location.path);
        if (item.state !== "failed") checked.delete(overviewIdentity(item.location));
      }
      if (!checked.size) selectionOpen = false;
      result = { fetch, items: plans.map(({ location, state, message, sharedWith }) =>
        ({ location, state, message, sharedWith })) };
      const successful = new Set(plans.filter((item) => item.state === "done").map((item) => item.location.key));
      if (fetch) {
        for (const item of plans) {
          if (successful.has(item.sharedWith ?? item.location.key)) reader.markFetched(item.location);
        }
      }
      await tick();
      batchReview?.focusList();
      busy = "正在刷新状态";
      const affected = plans.filter((item) => successful.has(item.sharedWith ?? item.location.key));
      verified.push(...await refresh(affected.map((item) => item.location), "selected"));
    } catch (error) {
      info = normalizeError(error).message;
    } finally {
      await closeBatch(plans);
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
    excluded.clear();
    stage = "list";
    selectionOpen = false;
    floating = false;
    void restoreList();
  }

  async function restoreList(returning = false) {
    await tick();
    if (!alive || returning && interacted) return;
    if (rows) rows.scrollTop = scroll;
    if (focus && active && visible.has(focus)) {
      // 选择行后可能继续滚动到了别处。保留详情所指的仓库和阅读位置，避免焦点拉回屏幕外。
      if (returning && rows && rows.clientHeight > 0 &&
          ((activeIndex + 1) * rowHeight <= rows.scrollTop || activeIndex * rowHeight >= rows.scrollTop + rows.clientHeight)) {
        search?.focus({ preventScroll: true });
      } else await focusRow();
    } else if (focus && active) {
      focus = matches[Math.min(focusIndex, matches.length - 1)].key;
      if (!removed) info = "原来的位置已不在列表中，已定位到相邻仓库";
      await focusRow();
    }
    else search?.focus();
  }

  function showResult() {
    if (!result || busy) return;
    info = "";
    fetch = result.fetch;
    plans = result.items;
    stage = "result";
    void tick().then(() => batchReview?.focusList());
  }

  onMount(() => {
    // 返回时只自动复核本机；之前的 SSH 选择不能让下一次本机批次隐式连接。
    const valid = new Set(locations.filter((row) => localLocation(row) && !row.projectError && !verification.needed(row.path)).map(overviewIdentity));
    for (const key of checked) if (!valid.has(key)) {
      checked.delete(key);
      removed++;
    }
    if (!focus) search?.focus();
    void load().then(() => {
      if (alive && (saved.focus || saved.scroll) && !interacted) void restoreList(true);
    });
  });
  onDestroy(() => {
    alive = false;
    reader.dispose();
    Object.assign(saved, {
      query, order, filter, focus: openingFocus || focus, scroll, checked: [...checked],
      inspector: docked, focusIndex: Math.max(0, activeIndex), result,
    });
    if (!writing) void closeBatch(plans);
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="overview"
  onpointerdowncapture={() => interacted = true}
  onwheelcapture={() => interacted = true}
  onkeydowncapture={() => interacted = true}
  onkeydown={(event) => { if (stage !== "list" || preparing) stageKeys(event); }} class:is-workbench={layout === "workbench"} data-overview-layout={layout}
  aria-label="项目仓库总览" bind:clientWidth={width}>
  {#if stage === "list"}
    <header class="overview-head controls">
      {#if onBack}
        <button type="button" class="btn btn-ghost btn-sm" onclick={onBack}><Icon name="arrow-left" size={13} />项目成员</button>
      {/if}
      <div class="titles">
        {#if layout === "workbench"}<h2 title={title}>{title}</h2>{/if}
        <small>{repoCount} 个仓库{#if repoCount !== locations.length} · {locations.length} 个位置{/if}</small>
      </div>
      {#if result}
        <button type="button" class="btn btn-ghost btn-sm" title={busy || "查看上一次同步结果"} disabled={!!busy} onclick={showResult}><Icon name="history" size={14} />上次结果</button>
      {/if}
      <button type="button" class="btn btn-secondary btn-sm" title={commandStatus().refreshBlocked ?? "仅读取本机工作区和已有的上游记录"} disabled={!!commandStatus().refreshBlocked} onclick={refreshLocal}><Icon name="refresh" size={13} />刷新本机</button>
      {#if onManage}
        <button type="button" class="btn btn-primary btn-sm" title={busy || "管理项目成员"} disabled={!!busy} onclick={() => onManage?.()}><Icon name="plus" size={14} />添加仓库</button>
      {/if}
    </header>
    <div class="controls tools">
      <div class="filters" role="group" aria-label="仓库状态">
        {#each filters as option (option.value)}
          <button type="button" class:problem-count={option.value === "issues" && option.count > 0} class:conflict-count={option.value === "conflict" && option.count > 0} aria-pressed={filter === option.value} onclick={() => chooseFilter(option.value)}>
            {option.label}<span>{option.count}</span>
          </button>
        {/each}
      </div>
      <SelectMenu class="overview-filter" variant="chip" label="筛选仓库状态"
        value={filter} options={FILTER_OPTIONS} width={180} onChange={chooseFilter} />
      <div class="field sm">
        <Icon name="search" size={14} />
        <input data-overview-search bind:this={search} aria-label="搜索仓库或分支" bind:value={query} placeholder="搜索仓库、分支或状态" title="多个关键词用空格分开，可搜索路径、主机、分支、上游或状态"
          oninput={() => chooseFilter(filter)} onkeydown={(event) => navigate(event)} />
        {#if query}
          <button type="button" class="field-clear" aria-label="清除搜索" onclick={clearSearch}><Icon name="x" size={12} /></button>
        {/if}
      </div>
      <SelectMenu label="排列仓库" variant="chip" value={order} width={160}
        options={[{ value: "default", label: "默认排序" }, { value: "priority", label: "异常优先" }, { value: "name", label: "按名称" }]}
        onChange={changeOrder} />
      <button type="button" class="icon-btn sm" bind:this={detailButton} aria-label="切换仓库详情" title={active ? "仓库详情" : "当前没有可查看的位置"} aria-pressed={showInspector && !!active}
        disabled={!active} onclick={() => { if (showInspector) { returnToToggle = true; closeDetail(); } else if (active) void showDetails(active, true); }}><Icon name="sidebar" size={15} /></button>
    </div>
    <div class="surface">
      <div class="table">
        <div class="columns labels">
          <input type="checkbox" class="checkbox" aria-label={"全选筛选内的 " + selectable.length + " 个可用位置"}
            title="仅切换当前筛选内的可用位置" checked={all}
            indeterminate={!all && selectable.some((row) => checked.has(overviewIdentity(row)))}
            disabled={!!busy || !selectable.length} onchange={() => selectVisible(all)} />
          <span>仓库 / 位置</span><span>分支</span><span>工作区</span><span title="相对已有的上游记录，↑ 待推送，↓ 待拉取">上游差异</span><span class="age">远程核对</span>
        </div>
        <div class="rows" bind:this={rows} bind:clientHeight={listHeight} onscroll={(event) => scroll = event.currentTarget.scrollTop}>
          <div class="row-content" role="list" aria-label="仓库位置" class:virtual style:height={virtual ? matches.length * rowHeight + "px" : undefined}>
          {#each rendered as { row, index } (row.key)}
            {@const status = statuses.get(row.key)}
            {@const chosen = checked.has(overviewIdentity(row))}
            {@const current = !!row.path && !!currentPath && checkoutKey(row.path) === checkoutKey(currentPath)}
            {@const issue = locationIssue(row, status, errors.get(row.key))}
            {@const unverified = verification.needed(row.path)}
            {@const note = unverified ? "请先到单仓核对结果" : issue ? [issue.label, issue.reason].filter(Boolean).join(" · ") : ""}
            {@const ref = status?.branch ?? status?.detached ?? "未检出分支"}
            <div class="location columns" role="listitem" aria-posinset={index + 1} aria-setsize={matches.length}
              style:height={rowHeight + "px"} style:top={virtual ? index * rowHeight + "px" : undefined}
              class:chosen class:focused={active === row} class:current>
              <input type="checkbox" class="checkbox" aria-label={"选择 " + row.name + " " + row.displayPath}
                tabindex={active === row ? 0 : -1} checked={chosen} disabled={!!busy || !canSelect(row)}
                title={busy || (canSelect(row) ? "加入批量同步，按住 Shift 连选" : note)}
                onclick={(event) => toggle(row, event.shiftKey)} />
              <button type="button" class="inspect" tabindex={active === row ? 0 : -1} aria-label={"查看 " + row.name + " " + row.host + " " + row.displayPath}
                aria-current={active === row ? "true" : undefined}
                aria-describedby={instanceId + "-status-" + index}
                title={row.name + " · " + row.host + " · " + row.displayPath + (status?.missing || !row.path ? "" : "\n双击打开仓库")}
                onkeydown={(event) => navigate(event, row)}
                onclick={() => void showDetails(row)}
                ondblclick={() => open(row)}>
                <span class="sr-only" id={instanceId + "-status-" + index}>{note || (status ? [ref,
                  status.conflicted ? status.conflicted + " 个冲突" : status.dirty == null ? "改动未知" : status.dirty ? "有改动" : "干净",
                  status.upstream ? "本地上游记录，待推送 " + (status.ahead ?? "未知") + "，待拉取 " + (status.behind ?? "未知") : "无上游"].join(" · ") : "")}</span>
                <span class="identity">
                  <span class="location-mark" class:remote={!!row.projectHostId} class:problem={issue?.problem} aria-hidden="true">
                    <Icon name={issue?.problem ? "alert-circle" : row.projectHostId ? "cloud" : status?.linked ? "layers" : current ? "folder-open" : "folder"} size={16} />
                  </span>
                  <span class="identity-copy">
                    <strong>{row.name}</strong>
                    <small>
                      {#if current}<span>当前</span>{/if}
                      {#if status?.linked}<span>工作树</span>{/if}
                      {#if row.host !== "本机"}<span>{row.host}</span>{/if}
                      <span class="path-label" class:distinct={duplicates.has(row.key)}><bdi>{duplicates.get(row.key) ?? row.displayPath}</bdi></span>
                    </small>
                  </span>
                </span>
                {#if status?.status === "ready" && !issue}
                  <span class="branch mono" title={status.detached ? "游离 HEAD · " + ref : ref}><Icon name={status.detached ? "commit" : "branch"} size={13} /><span>{ref}</span></span>
                  <span class="fact" title={"读取于 " + time(status.checkedAtMs)}>
                    {#if unverified}<span class="danger">结果待核对</span>
                    {:else if status.conflicted}<span class="conflicts"><Icon name="alert-circle" size={12} />{status.conflicted} 冲突</span>
                    {:else if status.dirty == null}<span class="warning">改动未知</span>
                    {:else if status.dirty}<span class="warning">{status.changed ?? "?"} 个改动</span>
                    {:else}<Icon name="check" size={12} />干净{/if}
                  </span>
                  <span class="tracking" class:ahead={!!status.upstream && !!(status.ahead || status.behind)}
                    class:diverged={!!(status.upstream && status.ahead && status.behind)}
                    title={status.upstream ? status.upstream + " · 本地上游记录 · 待推送 " + (status.ahead ?? "?") + " · 待拉取 " + (status.behind ?? "?") : "无上游"}>
                    {trackingLabel(status)}
                  </span>
                  <small class="age" class:warning={status.remoteCheckStale} title={"远程 " + time(status.remoteCheckedAtMs)}>
                    {status.remoteCheckStale ? "已过期" : status.remoteCheckedAtMs ? relativeTime(status.remoteCheckedAtMs / 1000) : "未核对"}
                  </small>
                {:else}
                  <span class="note" title={note}><span class:warning={issue?.problem || unverified}>{unverified ? "结果待核对" : issue?.label}</span><span>{unverified ? "请先到单仓核对结果" : issue?.reason}</span></span>
                {/if}
              </button>
              {#if onFavorite && row.repositoryId}
                <button type="button" class="icon-btn sm favorite" class:starred={row.favorite} tabindex={active === row ? 0 : -1}
                  aria-label={(row.favorite ? "取消收藏 " : "收藏 ") + row.name + " " + row.displayPath}
                  title={row.favorite ? "取消收藏" : "收藏仓库"} aria-pressed={!!row.favorite} disabled={!!busy || favoriteBusy}
                  onclick={() => onFavorite?.(row)}><Icon name="star" size={14} /></button>
              {:else if onOpenRepo && row.path}
                <button type="button" class="btn btn-ghost btn-sm" tabindex={active === row ? 0 : -1} disabled={!!busy || status?.missing || (layout === "modal" && current)}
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
      </div>
      {#if selectionOpen}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <aside class="inspector selection" aria-label="已选位置清单" onkeydown={panelKeys} bind:this={panel}>
          <header class="controls"><strong>已选 {selected.length} 个位置</strong>
            <button type="button" class="icon-btn sm" aria-label="关闭清单" onclick={closeSelection}><Icon name="x" size={14} /></button>
          </header>
          {#if hidden}
            <div class="hidden-selection">
              <span>{hidden} 个位置在筛选外</span>
              <button type="button" class="btn btn-ghost btn-sm" disabled={!!busy} title={busy || "保留当前列表中的勾选"} onclick={() => clearChecked(true)}>移除筛选外</button>
            </div>
          {/if}
          {#each selected as row (row.key)}
            <div class="selected-row" class:outside={!visible.has(row.key)}>
              <strong>{row.name}</strong>
              <small>{row.host}{visible.has(row.key) ? "" : " · 筛选外"}</small>
              <small class="mono">{row.displayPath}</small>
              <button type="button" class="btn btn-ghost btn-sm" title={busy || "从已选位置移除"} disabled={!!busy} onclick={() => toggle(row)}>取消勾选</button>
            </div>
          {/each}
        </aside>
      {:else if showInspector && active}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="inspector" bind:this={panel} onkeydown={panelKeys}>
          {#key active.key}
            <OverviewInspector row={active} status={statuses.get(active.key)} {nextId}
              error={active.projectError || errors.get(active.key)}
              {blockedReason}
              unverified={verification.needed(active.path)}
              onAcknowledge={verification.visited(active.path) ? () => acknowledge(active) : undefined}
              busy={!!busy} current={!!currentPath && !!active.path && checkoutKey(active.path) === checkoutKey(currentPath)}
              onClose={closeDetail}
              onOpen={() => open(active)} onRefresh={() => void load(active)}
              onManage={() => onManage ? onManage(active) : onBack?.()}
              onFetch={() => void preview([active], true)} onFastForward={() => void preview([active], false)} />
          {/key}
        </div>
      {/if}
    </div>

  {:else}
    <OverviewBatchReview bind:this={batchReview} {stage} {plans} {busy} {fetch} {visible} {excluded}
      onToggle={!fetch && !writing && stage === "preview" && eligible.length > 1 ? togglePlan : undefined}
      canOpen={(row) => !!liveRow(row)?.path} onOpen={onOpenRepo ? open : undefined}
      checkedTime={(key) => {
        const status = statuses.get(key);
        return status?.remoteCheckedAtMs
          ? (status.remoteCheckStale ? "核对已过期 · " : "上次获取或核对 ") + time(status.remoteCheckedAtMs)
          : "尚未核对远程";
      }} />
  {/if}
  <div class="controls foot" class:selecting={stage === "list" && !!selected.length}>
    {#if stage === "list" && selected.length}
      <button type="button" class="btn btn-ghost btn-sm" class:warning={hidden > 0} aria-expanded={selectionOpen} bind:this={selectionButton}
        onclick={() => {
          selectionOpen = !selectionOpen;
          if (selectionOpen) void tick().then(() => panel?.querySelector<HTMLElement>("button")?.focus());
        }}>
        已选 {selected.length} 个位置{hidden ? " · " + hidden + " 个在筛选外" : ""}
      </button>
      <button type="button" class="btn btn-ghost btn-sm" title={busy || "取消全部勾选"} disabled={!!busy} onclick={() => clearChecked()}>清空</button>
    {/if}
    {#if preparing || writing}
      <progress aria-label={busy} value={progress} max={Math.max(1, totalSteps)}></progress>
    {/if}
    <span role="status" class="foot-status" title={busy || info || blockedReason || undefined}>{busy || info || (stage === "result"
      ? "成功 " + completed + " · 失败 " + failed.length + " · 待核对 " + uncertain + " · 跳过 " + skipped
      : blockedReason || (stage === "preview" ? plans.length + " 个位置 · " + ready + " 项可执行 · 跳过 " + skipped + (excluded.size ? " · 排除 " + excluded.size : "") + (failed.length ? " · 失败 " + failed.length : "") :
        removed ? removed + " 个位置失效，已取消勾选" : selected.length ? "" : matches.length + " 个位置 · " + selectable.length + " 个可选"))}</span>
    {#if preparing}
      <button type="button" class="btn btn-secondary btn-sm" disabled={cancelRequested} title={cancelRequested ? busy : undefined} onclick={cancelPreview}>停止预览</button>
    {:else if stage === "list"}
      <button type="button" class="btn btn-secondary btn-sm" title={disabledReason ?? "预览后确认获取"} disabled={!!disabledReason}
        onclick={() => void preview(selected, true)}>预览批量获取</button>
      <button type="button" class="btn btn-primary btn-sm" title={disabledReason ?? "预览将带入的提交和文件"} disabled={!!disabledReason}
        onclick={() => void preview(selected, false)}>预览批量拉取（仅快进）</button>
    {:else}
      <button type="button" class="btn btn-secondary btn-sm" title={busy || "回到项目总览"} disabled={!!busy} onclick={back}>{stage === "preview" ? "取消" : "返回总览"}</button>
      {#if stage === "preview"}
        <button type="button" class="btn btn-primary btn-sm" title={busy || blockedReason || (!ready ? excluded.size ? "请至少勾选一个快进目标" : "没有可执行的项目" : undefined)} disabled={!!busy || !!blockedReason || !ready} onclick={() => void confirm()}>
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
  .overview-head, .tools, .foot {
    padding: var(--space-10) var(--space-16);
    flex: none;
  }
  .overview-head { padding-top: var(--space-16); }
  .is-workbench .titles { display: flex; align-items: baseline; gap: var(--space-10); }
  .titles small { flex: none; color: var(--fg-subtle); font-size: var(--text-sm); }
  .titles { flex: 1; min-width: 0; }
  .titles h2 { margin: 0; font-size: var(--text-xl); font-weight: var(--weight-semibold); }
  .titles h2, .identity-copy > *, .identity-copy small > *, .branch span, .note, .note > span, .age, .foot-status {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  small, .labels, .note, .tracking, .branch, .fact, .foot-status {
    font-size: var(--text-xs);
    color: var(--fg-muted);
    font-variant-numeric: tabular-nums;
  }
  small, .identity-copy strong { display: block; }
  .tools { padding-top: var(--space-6); }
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
    color: var(--fg-muted); font-size: var(--text-sm);
    transition: var(--transition-colors);
  }
  .filters button:hover, .location:hover { background: var(--hover); }
  .filters button[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-text); font-weight: var(--weight-semibold); }
  .filters button span { font-variant-numeric: tabular-nums; font-size: var(--text-xs); font-weight: var(--weight-medium); }
  .filters .conflict-count:not([aria-pressed="true"]) span { color: var(--danger-text); }
  .filters .problem-count:not([aria-pressed="true"]) span { color: var(--warning-text); }
  .row-content { position: relative; }
  .virtual .location { position: absolute; inset-inline: 0; }
  .surface { position: relative; display: flex; flex: 1; min-height: 0; border-top: 1px solid var(--border); }
  .table { flex: 1; min-width: 0; display: flex; flex-direction: column; container: locations / inline-size; }
  .rows { flex: 1; overflow: auto; min-height: 0; overscroll-behavior: contain; }
  .rows:focus-visible, .inspect:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  .columns {
    display: grid;
    grid-template-columns: 18px minmax(150px, 1.55fr) minmax(105px, 1fr) minmax(82px, .5fr) 74px 76px 44px;
    align-items: center;
    gap: var(--space-8);
    padding: 0 var(--space-12);
    border-bottom: 1px solid var(--border);
  }
  .labels { flex: none; height: var(--control-h-32); background: var(--surface-list); font-weight: var(--weight-medium); }
  .location { border-bottom-color: color-mix(in srgb, var(--border) 65%, transparent); }
  .location-mark { display: inline-flex; color: var(--fg-subtle); flex: none; }
  .location-mark.remote { color: var(--accent-text); }
  .location-mark.problem { color: var(--warning-text); }
  .inspect {
    grid-column: 2 / -2;
    display: grid;
    grid-template-columns: subgrid;
    align-items: center;
    height: 100%;
  }
  .location.chosen { background: var(--accent-softer); }
  .location.chosen:hover { background: var(--accent-soft); }
  .location.focused { background: var(--accent-soft); box-shadow: inset 3px 0 var(--accent); }
  .identity-copy { min-width: 0; }
  .identity-copy small { display: flex; gap: var(--space-6); margin-top: var(--space-2); color: var(--fg-subtle); }
  .identity-copy small > span:not(.path-label) { max-width: 55%; flex: none; color: var(--accent-text); }
  .identity-copy .path-label { direction: rtl; text-align: left; }
  .identity-copy .path-label.distinct { direction: ltr; }
  .identity-copy strong { font-size: var(--text-base); font-weight: var(--weight-semibold); }
  .current .identity-copy strong, .current .location-mark, .ahead { color: var(--accent-text); }
  .branch, .fact, .tracking, .note, .age { font-size: var(--text-sm); }
  .tracking, .fact, .age { color: var(--fg-subtle); }
  .tracking { white-space: nowrap; }
  .tracking.ahead { font-weight: var(--weight-semibold); color: var(--accent-text); font-family: var(--mono); }
  .tracking.diverged { color: var(--warning-text); }
  .note { display: flex; align-items: baseline; gap: var(--space-12); grid-column: 2 / -1; }
  .note > span:first-child { flex: none; font-weight: var(--weight-medium); }
  .note > span + span { font-size: var(--text-xs); color: var(--fg-subtle); }
  .branch, .fact { gap: var(--space-6); }
  .branch { color: var(--fg-muted); }
  .fact > span { display: inline-flex; align-items: center; gap: var(--space-4); white-space: nowrap; }
  .conflicts {
    background: var(--danger-soft);
    color: var(--danger-text);
    font-weight: var(--weight-medium);
    padding: var(--space-2) var(--space-6);
    border-radius: var(--radius-sm);
  }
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
  .selection { background: var(--surface-list); overflow: auto; overscroll-behavior: contain; }
  .selection header, .hidden-selection {
    justify-content: space-between;
    align-items: center;
    padding: var(--space-8) var(--space-12);
  }
  .selection header { position: sticky; top: 0; background: var(--surface-list); border-bottom: 1px solid var(--border); font-size: var(--text-base); }
  .hidden-selection { display: flex; background: var(--warning-soft); color: var(--warning-text); }
  .selected-row { overflow-wrap: anywhere; padding: var(--space-10) var(--space-12); border-bottom: 1px solid var(--border); }
  .selected-row small { margin-block: var(--space-2); user-select: text; }
  .selected-row.outside small:first-of-type { color: var(--warning-text); }
  .empty { display: grid; justify-items: center; gap: var(--space-12); padding: var(--space-32); }
  .foot { border-top: 1px solid var(--border); position: relative; }
  .foot progress {
    position: absolute; top: -2px; left: 0; width: 100%; height: 2px;
    appearance: none; border: 0; background: var(--border); accent-color: var(--accent);
  }
  .foot progress::-webkit-progress-bar { background: var(--border); }
  .foot progress::-webkit-progress-value { background: var(--accent); }
  .foot.selecting { background: var(--surface-list); }
  .foot-status { flex: 1; font-size: var(--text-sm); }
  .foot-status:empty { flex-basis: 0; }
  @container overview (max-width: 850px) {
    .filters button { padding-inline: var(--space-6); gap: var(--space-4); }
    .filters { gap: 0; }
    .foot.selecting .foot-status:not(:empty) { flex-basis: 100%; order: -1; }
    .foot.selecting > .btn:first-child { margin-right: auto; }
  }
  @container overview (min-width: 704px) {
    .tools :global(.overview-filter) { display: none; }
  }
  @container overview (max-width: 703px) {
    .filters { display: none; }
    .field { max-width: none; }
  }
  @container overview (max-width: 931px) {
    .controls { padding-inline: var(--space-10); gap: var(--space-4); }
    .filters button { padding-inline: var(--space-6); }
    .inspector { width: min(310px, 42%); }
  }
  @container overview (max-width: 639px) {
    .inspector {
      position: absolute;
      inset: 0 0 0 auto;
      width: min(332px, 100%);
      z-index: 2;
      box-shadow: var(--shadow-lg);
    }
  }
  @container locations (max-width: 730px) {
    .columns { grid-template-columns: 16px minmax(140px, 1.45fr) minmax(80px, 1fr) 82px 70px 44px; gap: var(--space-6); }
    .age { display: none; }
  }
  @container locations (max-width: 540px) {
    .columns { grid-template-columns: 16px minmax(110px, 1.3fr) minmax(60px, 1fr) 75px 58px 44px; padding-inline: var(--space-6); }
    .location-mark { display: none; }
  }
  @container locations (max-width: 478px) {
    .columns { grid-template-columns: 16px minmax(100px, 1.6fr) minmax(64px, 1fr) 72px 42px; }
    .tracking, .labels > span:nth-child(5) { display: none; }
    .branch { gap: 0; }
    .branch :global(svg) { display: none; }
  }
  @container locations (max-width: 375px) {
    .columns { grid-template-columns: 16px minmax(100px, 1fr) 72px 42px; }
    .branch, .labels > span:nth-child(3) { display: none; }
  }
  .danger {
    color: var(--danger-text);
    font-weight: var(--weight-medium);
  }
</style>
