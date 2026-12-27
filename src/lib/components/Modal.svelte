<script module lang="ts">
  /**
   * 单槽 modal 约定的共享登记表。
   *
   * 约定：任一时刻只有一个任务 modal 处于打开状态（由持有 TaskModal 槽位的容器保证，
   * 本任务只提供七个入口的载体）。这里记录当前打开的层，使最上层 modal 独占背景
   * inert 与初始焦点；下层（例如任务 modal 之上的破坏性确认对话框）不会重复接管背景。
   */
  let nextLayerId = 1;
  const openLayers: number[] = [];

  export function claimModalLayer(): number {
    const id = nextLayerId++;
    openLayers.push(id);
    return id;
  }

  export function releaseModalLayer(id: number): void {
    const index = openLayers.indexOf(id);
    if (index >= 0) openLayers.splice(index, 1);
  }

  export function topModalLayer(): number | null {
    return openLayers.length > 0 ? openLayers[openLayers.length - 1] : null;
  }

  /**
   * 当前打开的 modal 层数（不是「任务槽位」的计数）。
   *
   * 一个任务 modal 打开期间通常是 1，但危险确认层可以叠在它上面（例如放弃修改确认），
   * 此时层数会变成 2。所以「同一时刻只有一个任务 modal」的断言必须数
   * `[data-task-modal]` 节点，不能数这个层数；层数只用来判断最上层由谁接管背景 inert。
   */
  export function openModalCount(): number {
    return openLayers.length;
  }
</script>

<script lang="ts">
  import { onMount, tick, type Snippet } from "svelte";
  import { isolateDialog } from "../dialog-background";
  import Icon from "./Icon.svelte";
  import type { IconName } from "../icons";

  interface Props {
    title: string;
    titleId: string;
    /** 只在 danger / warning 弹窗的标题前显示；普通弹窗只用文字标题。 */
    icon?: IconName;
    tone?: "default" | "danger" | "warning";
    size?: "sm" | "md" | "lg" | "xl";
    /** 覆盖默认档宽，用于接近全宽的合并 modal。 */
    width?: string;
    /** 占满视口高度：正文不滚动，由内容自己分区滚动（用于合并冲突这类大面板）。 */
    fill?: boolean;
    /** 任务 modal 标识（stash / merge / branch / remote / settings / scope / publish）。 */
    task?: string;
    description?: string;
    /**
     * 写入在途：此刻关闭会让界面看起来已经放弃，结果却还会落地。
     * 为真时 Esc、点背板和右上角关闭都不生效，写入结束后恢复。
     */
    locked?: boolean;
    lockedAction?: string;
    /**
     * 关闭后焦点去处：调用方在打开前记下的有效触发点。
     *
     * 需要它的场景是「弹窗不是由某个控件直接打开」：例如从命令面板执行任务命令时，
     * 面板与弹窗在同一批更新里换位，onMount 抓到的 activeElement 是随即卸载的搜索框，
     * 交回焦点就落到了 body，只能由调用方把面板打开前的焦点传进来。
     * 不传时仍按原语义退回 onMount 抓到的元素。
     */
    returnFocus?: HTMLElement | null;
    /** 有未保存表单时先询问，取消后仍由当前对话框持有焦点与背景。 */
    beforeClose?: () => boolean | Promise<boolean>;
    onClose: () => void;
    children: Snippet;
    footer?: Snippet;
    /** 标题行里的扩展内容，排在标题之后，宽度不依赖标题长度。 */
    headExtra?: Snippet;
  }

  let {
    title,
    titleId,
    icon,
    tone = "default",
    size = "md",
    width = "",
    fill = false,
    task,
    description = "",
    locked = false,
    lockedAction = "写入",
    returnFocus = null,
    beforeClose,
    onClose,
    children,
    footer,
    headExtra,
  }: Props = $props();

  let card = $state<HTMLDivElement | null>(null);
  let backdrop = $state<HTMLDivElement | null>(null);

  /**
   * 对话框描述由「说明」与「写入锁定原因」组成：锁定时关闭按钮不可聚焦，
   * 原因不能只挂在它的 title 上，必须随对话框一起被读到。
   */

  const FOCUSABLE =
    'button:not([disabled]), [href], input:not([disabled]):not([readonly]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  const layer = claimModalLayer();
  let previous: HTMLElement | null = null;
  let releaseBackground: (() => void) | null = null;

  let closing = false;

  function dropBackground(): void {
    releaseBackground?.();
    releaseBackground = null;
  }

  async function close(): Promise<void> {
    if (locked || closing) return;
    if (beforeClose) {
      closing = true;
      try {
        if (!(await beforeClose())) return;
        await tick();
        if (locked || !card?.isConnected || topModalLayer() !== layer) return;
      } finally {
        closing = false;
      }
    }
    const target = previous;
    dropBackground();
    onClose();
    if (target?.isConnected && !target.closest("[inert]")) target.focus({ preventScroll: true });
  }

  onMount(() => {
    // 调用方显式指定且仍在文档里时以它为准；否则退回打开瞬间的 activeElement。
    const explicit = returnFocus instanceof HTMLElement && returnFocus.isConnected ? returnFocus : null;
    previous = explicit ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const body = card?.querySelector<HTMLElement>(".modal-body");
    const first = (selector: string) => [...(body?.querySelectorAll<HTMLElement>(selector) ?? [])]
      .find((element) => !element.closest("[hidden], [inert]") && !element.matches(":disabled"));
    (first("[data-autofocus]") ?? first(FOCUSABLE) ?? card)?.focus();
    if (backdrop && topModalLayer() === layer) releaseBackground = isolateDialog(backdrop);
    // 监听挂在 document：按钮在途被禁用后焦点会落到 body，绑在背板上的键盘处理就收不到按键了。
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      dropBackground();
      releaseModalLayer(layer);
      if (previous?.isConnected && !previous.closest("[inert]")) previous.focus({ preventScroll: true });
      previous = null;
    };
  });

  function focusableItems(): HTMLElement[] {
    if (!card) return [];
    return [...card.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((item) => item.tabIndex >= 0 && item.offsetParent !== null && !item.closest("[hidden], [inert]"));
  }

  /**
   * 只有最上层 modal 响应。内层处理过的按键（确认区、浮层、IME 组字）不再上浮到这里：
   * 它们要么 stopPropagation，要么 preventDefault，所以这里先看 defaultPrevented。
   */
  function onKey(event: KeyboardEvent) {
    if (topModalLayer() !== layer || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void close();
      return;
    }
    if (event.key !== "Tab" || !card) return;
    const items = focusableItems();
    const active = document.activeElement;
    // 焦点不在卡片里（落到 body，或停在通知上）：Tab 先把它拉回来，不让它走到背景。
    if (!(active instanceof Node) || !card.contains(active)) {
      event.preventDefault();
      ((event.shiftKey ? items[items.length - 1] : items[0]) ?? card).focus();
      return;
    }
    if (items.length === 0) {
      event.preventDefault();
      card.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function onBackdrop(event: MouseEvent) {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    void close();
  }
</script>

<div
  class="modal-backdrop"
  role="presentation"
  data-modal-backdrop=""
  bind:this={backdrop}
  onmousedown={onBackdrop}
>
  <div
    class={`modal-card modal-${size} tone-${tone}`}
    class:modal-fill={fill}
    role="dialog"
    aria-modal="true"
    aria-labelledby={titleId}
    aria-describedby={description
      ? `${titleId}-description${locked ? ` ${titleId}-lock` : ""}`
      : locked
        ? `${titleId}-lock`
        : undefined}
    tabindex="-1"
    data-task-modal={task}
    data-modal-tone={tone}
    style={width ? `width:${width}` : undefined}
    bind:this={card}
  >
    <header class="modal-head">
      {#if icon && tone !== "default"}
        <span class={`modal-icon tone-${tone}`}><Icon name={icon} size={18} /></span>
      {/if}
      <div class="modal-titles">
        <h2 id={titleId}>{title}</h2>
        {#if description}<p class="modal-desc" id={`${titleId}-description`}>{description}</p>{/if}
      </div>
      {#if headExtra}{@render headExtra()}{/if}
      {#if locked}
        <span class="modal-lock" id={`${titleId}-lock`} role="status" title={`${lockedAction}进行中，完成后才能关闭`}>
          <span class="spinner" aria-hidden="true"></span>{lockedAction}中<span class="sr-only">，完成后才能关闭</span>
        </span>
      {/if}
      <button
        type="button"
        class="icon-btn"
        aria-label="关闭对话框"
        title={locked ? `${lockedAction}完成后才能关闭` : "关闭（Esc）"}
        disabled={locked}
        onclick={close}
      >
        <Icon name="x" />
      </button>
    </header>
    <div class="modal-body">
      {@render children()}
    </div>
    {#if footer}
      <footer class="modal-foot">
        {@render footer()}
      </footer>
    {/if}
  </div>
</div>
