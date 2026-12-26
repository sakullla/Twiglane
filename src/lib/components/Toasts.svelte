<script lang="ts">
  import { flip } from "svelte/animate";
  import { fly } from "svelte/transition";
  import Icon from "./Icon.svelte";
  import { tooltip } from "../actions/tooltip";
  import { motionDuration, toasts as defaultStore, type ToastItem, type ToastStore, type ToastTone } from "../toasts.svelte";

  /**
   * 通知队列的渲染层（R16）：沿用 .toasts / .toast 的定位与外观。
   * 悬停、焦点在通知内时暂停计时；Esc 关闭焦点所在的通知；离场与位移过渡在减少动效下为 0。
   */
  interface Props {
    store?: ToastStore;
    class?: string;
  }

  let { store = defaultStore, class: extra = "" }: Props = $props();

  const TONE_CLASS: Record<ToastTone, string> = { success: "ok", info: "info", warn: "warn", error: "error" };
  const TONE_ICON = { success: "check-circle", info: "info", warn: "alert", error: "alert-circle" } as const;

  function onFocusOut(event: FocusEvent, toast: ToastItem) {
    const next = event.relatedTarget;
    if (next instanceof Node && (event.currentTarget as HTMLElement).contains(next)) return;
    store.resume(toast.id, "focus");
  }

  function onKeydown(event: KeyboardEvent, toast: ToastItem) {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    store.dismiss(toast.id);
  }
</script>

<div class="toasts {extra}" data-toasts>
  {#if store.hiddenCount > 0}
    <p class="toast-more" role="status">另有 {store.hiddenCount} 条较早的通知，关闭上方通知后显示</p>
  {/if}
  {#each store.visible as toast (toast.id)}
    <div
      class="toast {TONE_CLASS[toast.tone]}"
      role={toast.tone === "error" ? "alert" : "status"}
      data-toast-id={toast.id}
      data-toast-tone={toast.tone}
      animate:flip={{ duration: motionDuration(160) }}
      out:fly={{ x: 24, duration: motionDuration(160) }}
      onmouseenter={() => store.pause(toast.id, "hover")}
      onmouseleave={() => store.resume(toast.id, "hover")}
      onfocusin={() => store.pause(toast.id, "focus")}
      onfocusout={(event) => onFocusOut(event, toast)}
      onkeydown={(event) => onKeydown(event, toast)}
    >
      <span class="toast-icon"><Icon name={TONE_ICON[toast.tone]} size={16} /></span>
      <div class="toast-text">
        <span class="toast-message">{toast.message}</span>
        {#if toast.count > 1}
          <span class="toast-count"><span aria-hidden="true">×{toast.count}</span><span class="toast-count-spoken">（已出现 {toast.count} 次）</span></span>
        {/if}
        {#if toast.detail}
          <details class="toast-detail"><summary>详情</summary><span class="toast-detail-text">{toast.detail}</span></details>
        {/if}
        {#if toast.actions.length > 0}
          <div class="toast-actions">
            {#each toast.actions as action, index (index)}
              <button
                type="button"
                class="btn btn-sm {action.primary ? 'btn-secondary' : 'btn-ghost'}"
                aria-disabled={action.disabledReason || toast.busyAction !== null ? "true" : undefined}
                aria-busy={toast.busyAction === index ? "true" : undefined}
                use:tooltip={action.disabledReason ?? null}
                onclick={() => store.runAction(toast.id, index)}
              >{action.label}</button>
            {/each}
          </div>
        {/if}
      </div>
      <button type="button" class="icon-btn sm toast-dismiss" aria-label="关闭通知" onclick={() => store.dismiss(toast.id)}><Icon name="x" size={14} /></button>
    </div>
  {/each}
</div>

<style>
  .toast.info {
    border-color: color-mix(in srgb, var(--info) 32%, var(--border-strong));
    box-shadow: inset 3px 0 0 var(--info), var(--shadow-lg);
  }
  .toast.info .toast-icon {
    color: var(--info);
  }
  .toast-dismiss {
    flex: none;
    margin-top: -2px;
  }
  .toast-dismiss:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .toast-message {
    overflow-wrap: anywhere;
  }
  .toast-more {
    pointer-events: auto;
    align-self: flex-end;
    padding: var(--space-2) var(--space-8);
    border-radius: var(--radius-pill);
    background: var(--surface-glass);
    border: 1px solid var(--border-strong);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .toast-count {
    display: inline-block;
    margin-left: var(--space-6);
    padding: 0 var(--space-6);
    border-radius: var(--radius-pill);
    background: var(--surface-3);
    color: var(--fg-muted);
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .toast-count-spoken {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
  }
  .toast-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-6);
    margin-top: var(--space-6);
    white-space: normal;
  }
  .toast-actions .btn[aria-disabled="true"] {
    cursor: not-allowed;
    opacity: var(--opacity-disabled);
  }
</style>
