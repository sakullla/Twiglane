<script lang="ts">
  import { clampWidth, MAX_PANEL_WIDTH, MIN_PANEL_WIDTH, nudgeWidth } from "../layout";

  /**
   * 左栏右沿的拖动条，改动和历史共用。value 是当前渲染宽度：窗口窄时它可能小于已保存宽度，
   * 所以只有松手时渲染宽度相对按下时真的变了才回写。点一下、顶着窗口上限继续调宽、
   * 拖走再拖回原位，都不会把收紧后的值存成偏好。
   */
  interface Props {
    value: number;
    /** 已保存的宽度：拖动净变化为 0 时恢复它。 */
    saved: number;
    label: string;
    /** 把想要的宽度换算成实际渲染宽度。 */
    fit: (width: number) => number;
    onResize: (width: number) => void;
    onCommit: () => void;
    /** 双击分隔条恢复到的默认宽度；不传时双击不做事。 */
    reset?: number;
  }

  let { value, saved, label, fit, onResize, onCommit, reset }: Props = $props();
  let dragging = $state(false);

  /**
   * 拖动期间整页统一显示列宽光标、禁止选中文字：指针一离开 11px 的热区，
   * 光标不会闪回箭头，划过的文字和代码也不会被顺手选中。
   */
  function setGlobalDrag(on: boolean) {
    dragging = on;
    document.documentElement.classList.toggle("is-resizing-col", on);
  }

  function restore() {
    if (reset === undefined) return;
    const next = clampWidth(reset);
    if (fit(next) !== value || next !== saved) {
      onResize(next);
      onCommit();
    }
  }

  function start(event: PointerEvent) {
    const target = event.currentTarget;
    if (!(target instanceof HTMLElement)) return;
    // 只响应主键：右键、中键不该开始拖动。
    if (event.button !== 0) return;
    event.preventDefault();
    setGlobalDrag(true);
    const startX = event.clientX;
    const startValue = value;
    const startSaved = saved;
    let moved = false;
    target.setPointerCapture?.(event.pointerId);
    const move = (pointer: PointerEvent) => {
      const next = clampWidth(startValue + pointer.clientX - startX);
      if (fit(next) === value) return;
      moved = true;
      onResize(next);
    };
    const stop = () => {
      setGlobalDrag(false);
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", stop);
      target.removeEventListener("pointercancel", stop);
      if (!moved) return;
      if (value === startValue) onResize(startSaved);
      else onCommit();
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", stop);
    target.addEventListener("pointercancel", stop);
  }

  function key(event: KeyboardEvent) {
    const next = event.key === "Home" ? MIN_PANEL_WIDTH : event.key === "End" ? MAX_PANEL_WIDTH : nudgeWidth(value, event.key);
    if (next === null) return;
    event.preventDefault();
    if (fit(next) === value) return;
    onResize(next);
    onCommit();
  }
</script>

<!-- 窗格分隔条按 ARIA 可聚焦 separator 语义：纵向分隔左右两栏，valuenow 为左栏宽度，方向键 / Home / End 调整。
     可聚焦的 separator 在 ARIA 中是交互控件（window splitter 模式），Svelte 的静态检查按非交互角色判定，这里显式豁免。 -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="resizer"
  role="separator"
  tabindex="0"
  aria-orientation="vertical"
  aria-label={label}
  aria-valuemin={MIN_PANEL_WIDTH}
  aria-valuemax={MAX_PANEL_WIDTH}
  aria-valuenow={value}
  class:dragging
  title={reset !== undefined ? "拖动调整宽度，双击恢复默认" : undefined}
  onpointerdown={start}
  ondblclick={restore}
  onkeydown={key}
></div>
