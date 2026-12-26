<script lang="ts">
  import { onDestroy } from "svelte";
  import { MAX_PANEL_WIDTH, MIN_PANEL_WIDTH } from "../layout";

  /**
   * value 是当前渲染尺寸，可能小于已保存的尺寸。只有松手时相对于按下时真的有变化才回写。
   * 单击、窗口收紧、取消拖动或拖回原位均不应覆盖偏好。
   */
  interface Props {
    value: number;
    /** 已保存的宽度：拖动净变化为 0 时恢复它。 */
    saved?: number;
    label: string;
    /** 把想要的宽度换算成实际渲染宽度。 */
    fit: (width: number) => number;
    onResize: (width: number) => void;
    onCommit: () => void;
    /** 双击分隔条恢复到的默认宽度；不传时双击不做事。 */
    reset?: number | (() => void);
    /** 宿主维护独立预览值时，由它取消预览、保留已保存的尺寸。 */
    onCancel?: () => void;
    orientation?: "vertical" | "horizontal";
    min?: number;
    max?: number;
    step?: number;
    /** 调整分隔条右侧或下侧的窗格。 */
    reverse?: boolean;
    title?: string;
    class?: string;
  }

  let {
    value, saved, label, fit, onResize, onCommit, reset, onCancel, orientation = "vertical",
    min = MIN_PANEL_WIDTH, max = MAX_PANEL_WIDTH, step = 16, reverse = false, title, class: className = "",
  }: Props = $props();
  const horizontal = $derived(orientation === "horizontal");
  const clamp = (value: number) => Math.round(Math.max(min, Math.min(max, value)));
  let dragging = $state(false);
  let cancelDrag: (() => void) | null = null;
  onDestroy(() => cancelDrag?.());

  function restore() {
    if (reset === undefined || dragging) return;
    if (typeof reset === "function") return reset();
    const next = reset;
    if (fit(next) !== value || next !== saved) {
      onResize(next);
      onCommit();
    }
  }

  function start(event: PointerEvent) {
    const target = event.currentTarget;
    if (!(target instanceof HTMLElement)) return;
    // 只响应主键：右键、中键不该开始拖动。
    if (event.button !== 0 || dragging) return;
    event.preventDefault();
    const row = horizontal;
    dragging = true;
    const dragClass = row ? "is-resizing-row" : "is-resizing-col";
    document.documentElement.classList.add(dragClass);
    const position = (pointer: PointerEvent) => (row ? pointer.clientY : pointer.clientX) * (reverse ? -1 : 1);
    const initial = position(event);
    const startValue = value;
    const startSaved = saved ?? value;
    let moved = false;
    try {
      target.setPointerCapture?.(event.pointerId);
    } catch {
      // 快速松手时 WebView 可能已经释放指针，不能让全局光标卡在拖动状态。
      document.documentElement.classList.remove(dragClass);
      dragging = false;
      return;
    }
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== event.pointerId) return;
      const next = fit(clamp(startValue + position(pointer) - initial));
      if (next === value) return;
      moved = true;
      onResize(next);
    };
    const finish = (cancel: boolean) => {
      cancelDrag = null;
      dragging = false;
      document.documentElement.classList.remove(dragClass);
      window.removeEventListener("blur", cancelPointer);
      window.removeEventListener("keydown", escape, true);
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", stop);
      target.removeEventListener("pointercancel", stop);
      target.removeEventListener("lostpointercapture", stop);
      if (target.hasPointerCapture?.(event.pointerId)) target.releasePointerCapture(event.pointerId);
      if (!moved) return;
      if (cancel || value === startValue) {
        if (onCancel) onCancel();
        else onResize(startSaved);
      } else onCommit();
    };
    const stop = (pointer: PointerEvent) => {
      if (pointer.pointerId === event.pointerId) finish(pointer.type !== "pointerup");
    };
    const cancelPointer = () => finish(true);
    const escape = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || key.isComposing) return;
      key.preventDefault();
      key.stopPropagation();
      cancelPointer();
    };
    cancelDrag = cancelPointer;
    window.addEventListener("blur", cancelPointer);
    window.addEventListener("keydown", escape, true);
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", stop);
    target.addEventListener("pointercancel", stop);
    target.addEventListener("lostpointercapture", stop);
  }

  function key(event: KeyboardEvent) {
    if (dragging || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Enter" && reset !== undefined) {
      event.preventDefault();
      restore();
      return;
    }
    const by = (event.shiftKey ? 48 : step) * (reverse ? -1 : 1);
    const next = event.key === "Home" ? min : event.key === "End" ? max :
      event.key === (horizontal ? "ArrowUp" : "ArrowLeft") ? clamp(value - by) :
      event.key === (horizontal ? "ArrowDown" : "ArrowRight") ? clamp(value + by) : null;
    if (next === null) return;
    event.preventDefault();
    const fitted = fit(next);
    if (fitted === value) return;
    onResize(fitted);
    onCommit();
  }
</script>

<!-- 窗格分隔条由方向键 / Home / End 调整左侧或上侧尺寸。
     可聚焦的 separator 在 ARIA 中是交互控件（window splitter 模式），Svelte 的静态检查按非交互角色判定，这里显式豁免。 -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class={["resizer", className]}
  class:horizontal
  class:vertical={!horizontal}
  role="separator"
  tabindex="0"
  aria-orientation={orientation}
  aria-label={label}
  aria-valuemin={fit(min)}
  aria-valuemax={fit(max)}
  aria-valuenow={value}
  aria-valuetext={`${value} 像素`}
  class:dragging
  title={title ?? (reset !== undefined ? (horizontal ? "拖动调整高度，双击恢复默认 · Enter" : "拖动调整宽度，双击恢复默认 · Enter") : undefined)}
  onpointerdown={start}
  ondblclick={restore}
  onkeydown={key}
></div>
