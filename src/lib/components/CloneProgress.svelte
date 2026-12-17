<script lang="ts">
  import type { CloneTask } from "../clone-task.svelte";
  import Icon from "./Icon.svelte";

  let { task, onOpen, onDismiss }: {
    task: CloneTask;
    onOpen?: (key: string) => void;
    onDismiss?: () => void;
  } = $props();

  let now = $state(performance.now());
  let elapsed = $derived(Math.max(0, Math.floor(((task.ended ?? now) - task.started) / 1000)));
  let directory = $derived(task.progress?.path || task.directory);
  $effect(() => {
    if (task.ended !== null) return;
    const timer = window.setInterval(() => now = performance.now(), 1000);
    return () => window.clearInterval(timer);
  });
</script>

<section class="clone-progress" data-clone-running={!task.outcome || undefined} aria-label={`克隆到 ${task.host}`}>
  <div class="clone-row">
    <Icon name="download" size={15} />
    <strong>{task.host}</strong>
    <span class="clone-path" title={directory}>{directory}</span>
    <span class="elapsed" role="timer">{elapsed} 秒</span>
  </div>
  <div class="clone-row">
    {#if !task.outcome && task.percent === null}<span class="spinner" aria-hidden="true"></span>{/if}
    <span role="status">{task.label}</span>
    {#if task.percent !== null}
      <progress max="100" value={task.percent} aria-label={task.label}></progress>
      <span>{task.percent}%</span>
    {/if}
    <span class="spacer"></span>
    {#if !task.outcome && task.progress?.phase !== "unsupported"}
      <button class="btn btn-secondary" type="button" disabled={!task.canCancel}
        title={task.canCancel ? "仅停止这个克隆任务" : task.label}
        onclick={() => void task.cancel()}>{task.cancelError ? "重试取消" : "取消克隆"}</button>
    {/if}
    {#if task.check}
      <button class="btn btn-primary" type="button" onclick={task.check}>重连核对</button>
    {/if}
    {#if task.openKey && onOpen}
      <button class="btn btn-primary" type="button" onclick={() => onOpen?.(task.openKey)}>打开仓库</button>
    {/if}
    {#if task.outcome && onDismiss && task.outcome !== "pending"}
      <button class="btn btn-ghost" type="button" onclick={onDismiss}>移除记录</button>
    {/if}
  </div>
  {#if !task.outcome && task.progress?.phase === "unsupported"}
    <p class="hint">当前远端组件不支持克隆进度与取消，可在后台继续。升级组件后可用。</p>
  {/if}
  {#if task.cancelError}<p class="hint" role="alert">{task.cancelError}</p>{/if}
  {#if task.message}<p class="hint">{task.message}</p>{/if}
</section>

<style>
  .clone-progress { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-md); min-width: 0; }
  .clone-row { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: var(--text-sm); }
  .clone-path, .elapsed { font-size: var(--text-xs); color: var(--fg-muted); }
  .clone-path, strong { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  strong { max-width: 35%; }
  .elapsed { margin-left: auto; font-variant-numeric: tabular-nums; flex-shrink: 0; }
  progress { flex: 2; min-width: 24px; height: 6px; accent-color: var(--accent); }
  p { overflow-wrap: anywhere; margin: 0; }
</style>
