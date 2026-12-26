import { isImeComposing } from "../shortcut-bindings.svelte";
import { placePopover } from "../popover";

interface PanelOptions {
  anchor: HTMLElement;
  width: number;
  maxHeight: number;
  onClose: () => void;
  align?: "start" | "end";
  prefer?: "up" | "down";
  initialFocus?: "field" | "panel";
}

/** 包含表单控件的非模态小窗。保留原有 DOM 顺序，输入法和内层选择器先处理 Esc。 */
export function floatingPanel(panel: HTMLElement, options: PanelOptions) {
  const { anchor, onClose } = options;
  panel.setAttribute("data-floating-panel", "");
  const position = () => {
    const p = placePopover(anchor.getBoundingClientRect(), window, options);
    Object.assign(panel.style, {
      position: "fixed",
      top: p.top === null ? "auto" : p.top + "px",
      bottom: p.bottom === null ? "auto" : p.bottom + "px",
      left: p.left + "px",
      width: p.width + "px",
      maxHeight: p.maxHeight + "px",
    });
  };

  const leave = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Node) || panel.contains(target) || anchor.contains(target)) return;
    if (target instanceof Element && target.closest(".context-menu, [data-modal-backdrop]")) return;
    onClose();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return;
    if (!(event.target instanceof Node) || !panel.contains(event.target)) return;
    if (panel.querySelector(".popover") || document.querySelector(".context-menu, [data-modal-backdrop]")) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
    anchor.focus({ preventScroll: true });
  };
  position();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
  observer?.observe(anchor);
  if (anchor.parentElement) observer?.observe(anchor.parentElement);
  // Svelte 的委托事件先交给输入框与嵌套菜单处理，避免同一次 Esc 关闭两层。
  window.addEventListener("keydown", key);
  window.addEventListener("resize", position);
  window.addEventListener("scroll", position, true);
  window.addEventListener("pointerdown", leave, true);
  window.addEventListener("focusin", leave, true);
  queueMicrotask(() => {
    if (!panel.isConnected) return;
    position();
    const first = options.initialFocus === "panel" ? panel : panel.querySelector<HTMLElement>("[data-initial-focus]:not(:disabled), input:not(:disabled)");
    (first ?? panel).focus({ preventScroll: true });
  });

  return {
    destroy() {
      panel.removeAttribute("data-floating-panel");
      observer?.disconnect();
      window.removeEventListener("keydown", key);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("pointerdown", leave, true);
      window.removeEventListener("focusin", leave, true);
    },
  };
}
