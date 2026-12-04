<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import Icon from "../Icon.svelte";
  import { openModalCount } from "../Modal.svelte";
  import type { IconName } from "../../icons";

  /**
   * 审查工作台里的「详情」浮层：一个触发按钮 + 一块按需展开的只读面板。
   * 头部（任务范围、来源身份）与完成栏（全部状态与说明）共用它：主行只放一句话，
   * 其余信息点开才看。点外面、Esc 关闭；Esc 关闭时焦点回到按钮。
   */
  interface Props {
    /** 面板 id：按钮的 aria-controls 指向它。 */
    id: string;
    /** 面板的可访问名称。 */
    label: string;
    /** 按钮文字；不给时只显示图标。 */
    text?: string;
    /** 按钮的可访问名称与提示（只有图标时必须给）。 */
    buttonLabel?: string;
    title?: string;
    icon?: IconName;
    /** 额外的按钮 class（定位用）。 */
    buttonClass?: string;
    /** 面板向上展开（完成栏在底部）。 */
    up?: boolean;
    /** 面板贴右对齐。 */
    alignEnd?: boolean;
    children: Snippet<[() => void]>;
  }

  let { id, label, text, buttonLabel, title, icon = "info", buttonClass = "", up = false, alignEnd = false, children }: Props = $props();

  let open = $state(false);
  let trigger = $state<HTMLButtonElement | null>(null);
  let panel = $state<HTMLDivElement | null>(null);

  function close(refocus: boolean): void {
    if (!open) return;
    open = false;
    if (refocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
  }

  function toggle(): void {
    if (open) {
      close(false);
      return;
    }
    open = true;
    void tick().then(() => panel?.focus({ preventScroll: true }));
  }

  $effect(() => {
    if (!open || typeof window === "undefined") return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || panel?.contains(target) || trigger?.contains(target)) return;
      // 确认对话框等上层弹窗里的点击不算「点外面」。
      if ((target as Element).closest?.("[data-modal-backdrop], .modal-backdrop, .modal-card")) return;
      close(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if ((panel ?? trigger)?.closest?.('[inert], .workbench-view[data-active="false"]')) return;
      // 存在上层确认弹窗时让出 Esc 给最上层弹窗消费。
      if (openModalCount() > 0 || document.querySelector("[data-modal-backdrop], .modal-backdrop")) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("keydown", onKey, true);
    };
  });
</script>

<span class="review-popover-anchor">
  <button
    type="button"
    class={`btn btn-ghost btn-sm review-popover-trigger ${buttonClass}`}
    aria-expanded={open}
    aria-controls={id}
    aria-label={buttonLabel}
    title={title ?? buttonLabel ?? text}
    bind:this={trigger}
    onclick={toggle}
  >
    <Icon name={icon} size={13} />{#if text}<span>{text}</span>{/if}
  </button>
  {#if open}
    <div
      {id}
      class="review-popover"
      class:up
      class:end={alignEnd}
      role="dialog"
      aria-label={label}
      tabindex="-1"
      bind:this={panel}
    >
      {@render children(() => close(true))}
    </div>
  {/if}
</span>
