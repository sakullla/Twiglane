<script lang="ts">
  import { SvelteSet } from "svelte/reactivity";
  import type { BatchItem, ProjectLocation } from "../batch-sync";
  import BatchPlanDetails from "./BatchPlanDetails.svelte";
  import Icon from "./Icon.svelte";

  let {
    stage, plans, busy, fetch, visible, excluded, onToggle, canOpen, onOpen, checkedTime,
  }: {
    stage: "preview" | "result";
    plans: BatchItem[];
    busy: string;
    fetch: boolean;
    visible: Set<string>;
    excluded: ReadonlySet<string>;
    onToggle?: (key: string) => void;
    canOpen: (row: ProjectLocation) => boolean;
    onOpen?: (row: ProjectLocation) => void;
    checkedTime: (key: string) => string;
  } = $props();

  let list = $state<HTMLElement>();
  const expandedPlans = new SvelteSet<string>();
  let problemsOnly = $state(false);
  const issues = $derived(plans.filter((item) => item.state === "failed" || item.state === "uncertain" || item.state === "skipped"));
  const outside = $derived(plans.filter((item) => !visible.has(item.location.key)).length);

  export function focusList() {
    problemsOnly = false;
    expandedPlans.clear();
    list?.focus();
    if (list) list.scrollTop = 0;
  }

  function versionRange(from: string | null, to: string) {
    let width = 8;
    while (from && width < to.length && from.slice(0, width) === to.slice(0, width)) width++;
    return (from?.slice(0, width) ?? "未知") + " → " + to.slice(0, width);
  }
</script>

<div class="controls overview-stage-head">
  <strong>{fetch ? "批量获取" : "批量拉取（仅快进）"} · {stage === "preview" ? "预览" : "执行结果"}</strong>
  <span class="muted">{fetch ? "共用远程引用的工作树只获取一次。" :
    stage === "result" ? "仅快进到预览时核对的提交。" : "使用本地记录的上游版本。如需最新版本，请先获取。"}
    {#if onToggle}可取消勾选，缩小本次快进范围。{/if}
  </span>
  {#if stage === "preview" && outside}
    <span class="scope-warning"><Icon name="alert" size={13} />包含 {outside} 个筛选外位置</span>
  {:else if stage === "result" && issues.length && issues.length < plans.length}
    <button class="btn btn-secondary btn-sm" type="button" aria-pressed={problemsOnly} onclick={() => { problemsOnly = !problemsOnly; if (list) list.scrollTop = 0; }}>
      <Icon name="filter" size={13} />{problemsOnly ? "显示全部 " + plans.length + " 项" : "只看未完成 " + issues.length + " 项"}
    </button>
  {/if}
</div>
<div class="rows" tabindex="-1" bind:this={list} aria-label={stage === "preview" ? "已核对的操作范围" : "逐项执行结果"}>
  {#each (problemsOnly ? issues : plans) as item (item.location.key)}
    {@const plan = item.plan}
    {@const detailOpen = expandedPlans.has(item.location.key)}
    {@const omitted = excluded.has(item.location.key)}
    <div class="preview-row" class:omitted data-state={item.state}>
      <div class="preview-row-head">
        {#if item.state === "ready" && onToggle}
          <label class="plan-status" class:omitted>
            <input type="checkbox" class="checkbox" checked={!omitted} disabled={!!busy}
              title={busy || (omitted ? "加入本次快进" : "从本次快进中排除")}
              aria-label={"本次快进 " + item.location.name + " · " + item.location.host + " " + item.location.displayPath}
              onchange={() => onToggle?.(item.location.key)} />
            {omitted ? "已排除" : "已选"}
          </label>
        {:else}
          <span class="plan-status"><Icon size={13} name={item.state === "done" ? "check-circle" : item.state === "skipped" ? "skip-forward" : item.state === "ready" ? "check" : item.state === "running" ? "refresh" : "alert-circle"} />
            {{ ready: "可执行", skipped: "跳过", done: "成功", failed: "失败", running: "执行中", uncertain: "待核对" }[item.state]}</span>
        {/if}
        <strong>{item.location.name}</strong>
        {#if stage === "preview" && !visible.has(item.location.key)}<span class="warning">筛选外</span>{/if}
        {#if item.state === "uncertain" && onOpen && canOpen(item.location)}
          <button type="button" class="btn btn-secondary btn-sm" title={busy || "请到单仓核对写入结果"} disabled={!!busy} onclick={() => onOpen?.(item.location)}>到单仓核对</button>
        {/if}
        <span class="chip">{item.location.host}</span>
        <code class="preview-path">{item.location.displayPath}</code>
      </div>
      {#if fetch || item.state !== "ready"}
        <div class="result" class:danger={item.state === "failed" || item.state === "uncertain"}>
          {item.state === "running" ? "正在执行…" : item.message}
        </div>
      {/if}
      {#if !fetch && plan?.targetOid && plan.token && !plan.blocker}
        <div class="status-meta">
          <span class="branches"><Icon name="branch" size={13} />{plan.branch} ← {plan.upstream}</span>
          <code title={(plan.headOid ?? "未知") + " → " + plan.targetOid}>{versionRange(plan.headOid, plan.targetOid)}</code>
          <span>{checkedTime(item.location.key)}</span>
        </div>
        {#key plan}
          <BatchPlanDetails {plan} planned={stage === "preview" && item.state === "ready" && !omitted} open={detailOpen}
            onToggle={() => (detailOpen ? expandedPlans.delete(item.location.key) : expandedPlans.add(item.location.key))} />
        {/key}
      {/if}
    </div>
  {/each}
</div>

<style>
  .rows { min-height: 0; flex: 1; overflow: auto; overscroll-behavior: contain; }
  .rows:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  :global(:root[data-input="pointer"]) .rows:focus-visible { outline: none; }
  .muted, .status-meta { font-size: var(--text-xs); color: var(--fg-muted); font-variant-numeric: tabular-nums; }
  .status-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    column-gap: var(--space-12);
    row-gap: var(--space-4);
    margin-top: var(--space-6);
    user-select: text;
  }
  .branches {
    display: inline-flex;
    align-items: center;
    gap: var(--space-4);
    color: var(--fg);
    font-family: var(--mono);
    font-weight: var(--weight-medium);
  }
  .warning { color: var(--warning-text); }
  .preview-row { padding: var(--space-12) var(--space-16) var(--space-12) 92px; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; }
  .preview-row-head { display: flex; flex-wrap: wrap; gap: var(--space-6); align-items: center; }
  .preview-path { font-size: var(--text-xs); color: var(--fg-muted); overflow-wrap: anywhere; }
  .overview-stage-head { border-bottom: 1px solid var(--border); padding: var(--space-12) var(--space-16); display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-8); }
  .overview-stage-head > strong { font-size: var(--text-md); }
  .scope-warning, .plan-status { display: inline-flex; align-items: center; gap: var(--space-4); font-weight: var(--weight-medium); }
  .scope-warning { color: var(--warning-text); }
  .overview-stage-head .muted { flex: 1; min-width: 144px; font-size: var(--text-sm); }
  .preview-row-head strong { font-size: var(--text-base); }
  .preview-path { user-select: text; }
  .preview-row.omitted { background: var(--surface-2); }
  label.plan-status { min-height: var(--control-h-24); cursor: pointer; }
  label.plan-status.omitted { color: var(--fg-muted); }
  .plan-status { margin-left: -76px; width: 70px; flex: none; color: var(--fg-subtle); }
  [data-state="done"] .plan-status { color: var(--success-text); }
  [data-state="ready"] .plan-status, [data-state="running"] .plan-status { color: var(--accent-text); }
  [data-state="failed"] .plan-status, [data-state="uncertain"] .plan-status { color: var(--danger-text); }
  .preview-row[data-state="running"] { background: var(--accent-softer); box-shadow: inset 3px 0 var(--accent); }
  .preview-row[data-state="uncertain"] { background: var(--warning-soft); }
  .result {
    margin: var(--space-4) 0;
    color: var(--fg);
    font-size: var(--text-sm);
  }
  .danger {
    color: var(--danger-text);
    font-weight: var(--weight-medium);
  }
</style>
