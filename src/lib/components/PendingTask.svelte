<script lang="ts">
  import { untrack } from "svelte";
  import type { PendingPanel } from "../task-panels.svelte";
  import Modal from "./Modal.svelte";

  interface Props {
    panel: PendingPanel;
    returnFocus: HTMLElement | null;
    onClose: () => void;
  }

  let { panel, returnFocus, onClose }: Props = $props();
  // 宿主以 panel 为键挂载。只重试加载组件，不重新调用打开任务的命令。
  let request = $state.raw(untrack(() => panel.load()));
</script>

{#await request}
  <Modal title="正在加载界面" titleId="waiting-task-title" size="sm" {returnFocus} {onClose}>
    <div class="pending-task" role="status">
      <span class="spinner"></span>正在打开{panel.title}…
    </div>
  </Modal>
{:catch}
  <Modal title={`无法打开${panel.title}`} titleId="failed-task-title" icon="alert-circle" tone="danger" size="sm" {returnFocus} {onClose}>
    <p role="alert">界面资源加载失败。可以重新加载，或关闭窗口返回原来的位置。</p>
    {#snippet footer()}
      <span class="spacer"></span>
      <button type="button" class="btn btn-secondary" onclick={onClose}>关闭</button>
      <button type="button" class="btn btn-primary" onclick={() => (request = panel.load())}>重新加载</button>
    {/snippet}
  </Modal>
{/await}

<style>
  .pending-task { display: flex; align-items: center; gap: var(--space-8); color: var(--fg-muted); }
  /* 本地组件通常一帧内就绪。立刻隔离背景，仅在确实需要等待时显示加载层。 */
  :global(.modal-backdrop:has(> .modal-card .pending-task)) {
    animation: pending-appear 100ms step-end;
  }
  @keyframes pending-appear {
    from { opacity: 0; }
    to { opacity: 1; }
  }
</style>
