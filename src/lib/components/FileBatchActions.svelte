<script lang="ts">
  import type { Snippet } from "svelte";
  import { BUSY_REASON } from "../ui";
  import Icon from "./Icon.svelte";

  let {
    stageCount, unstageCount, discardCount, conflictCount,
    disabled, stageDisabled = disabled, onStage, onUnstage, onDiscard, children,
  }: {
    stageCount: number;
    unstageCount: number;
    discardCount: number;
    conflictCount: number;
    disabled: boolean;
    stageDisabled?: boolean;
    onStage?: () => void;
    onUnstage?: () => void;
    onDiscard?: () => void;
    children?: Snippet;
  } = $props();

  const exclusions = $derived(conflictCount ? `（已排除 ${conflictCount} 个冲突文件）` : "");
</script>

<div class="file-batch-actions" role="group" aria-label="批量操作">
  {#if stageCount && onStage}
    <button
      type="button"
      class="btn btn-ghost btn-sm"
      disabled={stageDisabled}
      aria-label={`暂存 ${stageCount} 个文件`}
      title={stageDisabled ? BUSY_REASON : `暂存选中的 ${stageCount} 个未暂存文件${exclusions}`}
      onclick={onStage}
    ><Icon name="plus" size={14} /><span>暂存</span></button>
  {/if}
  {#if unstageCount && onUnstage}
    <button
      type="button"
      class="btn btn-ghost btn-sm"
      disabled={stageDisabled}
      aria-label={`取消暂存 ${unstageCount} 个文件`}
      title={stageDisabled ? BUSY_REASON : `取消暂存选中的 ${unstageCount} 个已暂存文件${exclusions}`}
      onclick={onUnstage}
    ><Icon name="minus" size={14} /><span>取消暂存</span></button>
  {/if}
  {@render children?.()}
  {#if discardCount && onDiscard}
    <button
      type="button"
      class="btn btn-ghost btn-sm discard"
      {disabled}
      aria-label={`放弃 ${discardCount} 个文件的更改`}
      title={disabled ? BUSY_REASON : `放弃 ${discardCount} 个文件的更改，先查看影响范围${exclusions}`}
      onclick={onDiscard}
    ><Icon name="undo" size={13} /><span>放弃</span></button>
  {/if}
</div>

<style>
  .file-batch-actions {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
  }

  .file-batch-actions :global(.btn) {
    height: var(--control-h-26);
    min-width: var(--control-h-26);
    padding-inline: var(--space-6);
    font-size: var(--text-xs);
    gap: var(--space-4);
  }

  .discard {
    color: var(--danger-text);
    margin-left: auto;
  }

  .discard:hover:not(:disabled) {
    background: var(--danger-soft);
    color: var(--danger-text);
  }

  @container file-selection (max-width: 388px) {
    .file-batch-actions :global(.secondary-action span) { display: none; }
  }

  @container file-selection (max-width: 288px) {
    .file-batch-actions :global(.btn) { padding-inline: var(--space-4); }
    .file-batch-actions .discard span { display: none; }
  }

  @container file-selection (max-width: 236px) {
    .file-batch-actions:has(button:nth-child(5)) .btn span { display: none; }
  }

  @container diff (max-width: 760px) {
    .file-batch-actions .btn span { display: none; }
  }
</style>
