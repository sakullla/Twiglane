/** 标签栏溢出时才拦截竖向滚轮。触控板横滑、缩放与无法继续滚动的方向交还宿主。 */
export function tabStrip(node: HTMLElement) {
  let frame: number | null = null;
  let reveal = false;
  let previousActive: Element | null = null;
  let wasVisible = true;

  function updateEdges() {
    const extra = node.scrollWidth - node.clientWidth;
    node.toggleAttribute("data-clipped-start", node.scrollLeft > 1);
    node.toggleAttribute("data-clipped-end", extra - node.scrollLeft > 1);
    if (previousActive) {
      const tab = previousActive.getBoundingClientRect();
      const strip = node.getBoundingClientRect();
      wasVisible = tab.left >= strip.left - 1 && tab.right <= strip.right + 1;
    }
  }

  function layout() {
    frame = null;
    const active = node.querySelector('[data-opening]') ?? node.querySelector('[data-active="true"]');
    const navigating = node.hasAttribute("data-reordering") ||
      (node.contains(document.activeElement) && !active?.contains(document.activeElement));
    if (active && (active !== previousActive || (reveal && wasVisible && !navigating))) {
      active.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
    previousActive = active;
    reveal = false;
    updateEdges();
  }

  function schedule(contentChanged = false) {
    reveal ||= contentChanged;
    if (frame === null) frame = requestAnimationFrame(layout);
  }

  function wheel(event: WheelEvent) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.deltaX || !event.deltaY) return;
    const available = node.scrollWidth - node.clientWidth;
    if (available < 1) return;
    const scale = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? node.clientWidth : 1;
    const next = Math.min(available, Math.max(0, node.scrollLeft + event.deltaY * scale));
    if (next === node.scrollLeft) return;
    event.preventDefault();
    node.scrollLeft = next;
  }

  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => schedule(true));
  const content = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => schedule(true));
  const scroll = () => schedule();
  resize?.observe(node);
  content?.observe(node, {
    childList: true, characterData: true, subtree: true, attributeFilter: ["data-active", "data-opening"],
  });
  node.addEventListener("wheel", wheel, { passive: false });
  node.addEventListener("scroll", scroll, { passive: true });
  schedule(true);
  return {
    destroy() {
      resize?.disconnect();
      content?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      node.removeEventListener("wheel", wheel);
      node.removeEventListener("scroll", scroll);
    },
  };
}
