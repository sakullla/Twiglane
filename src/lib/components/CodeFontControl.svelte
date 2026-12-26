<script lang="ts">
  import { tick } from "svelte";
  import {
    CODE_FONT_DEFAULT, CODE_FONT_MAX, CODE_FONT_MIN, codePrefs,
    resetCodeFontSize, stepCodeFontSize,
  } from "../code-prefs.svelte";
  import Icon from "./Icon.svelte";

  let { compact = false }: { compact?: boolean } = $props();
  let decrease = $state<HTMLButtonElement | null>(null);
  let increase = $state<HTMLButtonElement | null>(null);

  async function change(trigger: HTMLButtonElement, step: -1 | 0 | 1) {
    const focused = document.activeElement === trigger;
    if (step === 0) resetCodeFontSize();
    else stepCodeFontSize(step);
    await tick();
    if (focused && trigger.disabled) (step === 1 ? decrease : increase)?.focus({ preventScroll: true });
  }
</script>

<div class="settings-stepper" class:compact role="group" aria-label="代码与差异字号"
  data-settings-code-font={!compact ? "" : undefined} data-code-font-control>
  <button
    type="button"
    class="icon-btn sm"
    aria-label="减小代码字号"
    title={codePrefs.fontSize <= CODE_FONT_MIN ? "已是最小字号" : "减小字号"}
    disabled={codePrefs.fontSize <= CODE_FONT_MIN}
    bind:this={decrease}
    onclick={(event) => void change(event.currentTarget, -1)}
  >
    <Icon name="minus" size={13} />
  </button>
  <output aria-live="polite" aria-label="代码字号">{codePrefs.fontSize} px</output>
  <button
    type="button"
    class="icon-btn sm"
    aria-label="增大代码字号"
    title={codePrefs.fontSize >= CODE_FONT_MAX ? "已是最大字号" : "增大字号"}
    disabled={codePrefs.fontSize >= CODE_FONT_MAX}
    bind:this={increase}
    onclick={(event) => void change(event.currentTarget, 1)}
  >
    <Icon name="plus" size={13} />
  </button>
  <button
    type="button"
    class={compact ? "icon-btn sm" : "btn btn-ghost btn-sm"}
    aria-label={compact ? "恢复默认代码字号" : undefined}
    title={codePrefs.fontSize === CODE_FONT_DEFAULT ? `当前已是默认字号（${CODE_FONT_DEFAULT} px）` : `恢复默认字号（${CODE_FONT_DEFAULT} px）`}
    disabled={codePrefs.fontSize === CODE_FONT_DEFAULT}
    onclick={(event) => void change(event.currentTarget, 0)}
  >
    {#if compact}<Icon name="rotate-ccw" size={13} />{:else}恢复默认{/if}
  </button>
</div>

<style>
  .compact {
    flex: none;
    padding-inline-start: var(--space-6);
    border-inline-start: 1px solid var(--border);
    gap: var(--space-2);
    font-size: var(--text-sm);
  }
</style>
