type MoveTab = (path: string, index: number) => void;

interface Drag {
  pointer: number;
  start: number;
  grab: number;
  scroll: number;
  x: number;
  y: number;
  active: boolean;
  source: HTMLElement;
  button: HTMLButtonElement;
  original: HTMLElement[];
  marker?: HTMLElement;
}

/**
 * 原生 WebView 会把 HTML 拖放交给窗口的文件接收逻辑。标签只使用指针，
 * 松手前 DOM 顺序和仓库状态不变，关闭、禁用或切换窗口都能撤销手势。
 */
export function tabReorder(node: HTMLElement, move?: MoveTab) {
  let drag: Drag | null = null;
  let frame: number | null = null;
  let suppressClick = false;
  let listeners: AbortController | null = null;

  function end(applied = false) {
    const current = drag;
    if (!current) return;
    drag = null;
    listeners?.abort();
    listeners = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (current.active) {
      suppressClick = true;
      node.removeAttribute("data-reordering");
      current.marker?.removeAttribute("data-insert");
      current.source.removeAttribute("data-lifted");
      current.source.style.removeProperty("--tab-offset");
      if (!applied) node.scrollLeft = current.scroll;
    }
    if (current.button.hasPointerCapture?.(current.pointer)) current.button.releasePointerCapture(current.pointer);
  }

  function start(event: PointerEvent) {
    if (event.button !== 0 || event.isPrimary === false || event.pointerType === "touch") return;
    end();
    suppressClick = false;
    if (!move || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey ||
        node.children.length < 2 || !(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("[data-tab-index]");
    const source = button?.parentElement;
    if (!button || button.disabled || !source?.dataset.repoTab || source.parentElement !== node) return;

    drag = {
      pointer: event.pointerId, start: event.clientX, grab: event.clientX - source.getBoundingClientRect().left,
      x: event.clientX, y: event.clientY, scroll: node.scrollLeft, source, button, active: false,
      original: Array.from(node.querySelectorAll<HTMLElement>("[data-repo-tab]")),
    };
    listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    window.addEventListener("pointermove", update, options);
    window.addEventListener("pointerup", finish, options);
    window.addEventListener("pointercancel", cancel, options);
    window.addEventListener("blur", () => end(), { signal: listeners.signal });
    window.addEventListener("keydown", key, options);
    button.addEventListener("lostpointercapture", cancel, options);
  }

  function update(event: PointerEvent) {
    if (!drag || drag.pointer !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!drag.active) {
      if (Math.abs(drag.x - drag.start) < 6) return;
      drag.active = true;
      drag.button.setPointerCapture?.(drag.pointer);
      node.setAttribute("data-reordering", "");
      drag.source.setAttribute("data-lifted", "");
    }
    event.preventDefault();
    if (frame === null) frame = requestAnimationFrame(draw);
  }

  // 以邻居中点决定插入位置。变换只作用于按钮，外框始终可以用于测量。
  function destination(current: Drag, box: DOMRect) {
    const { x, y, original, source } = current;
    if (x < box.left - 12 || x > box.right + 12 || y < box.top - 20 || y > box.bottom + 20 ||
        current.button.disabled || original.length !== node.children.length ||
        original.some((el, index) => node.children[index] !== el)) return -1;
    let index = 0;
    for (const el of original) {
      if (el === source) continue;
      const rect = el.getBoundingClientRect();
      if (x < rect.left + rect.width / 2) break;
      index++;
    }
    return index;
  }

  function draw() {
    frame = null;
    if (!drag) return;
    const box = node.getBoundingClientRect();
    const index = destination(drag, box);
    const rect = drag.source.getBoundingClientRect();
    const left = Math.max(box.left, Math.min(box.right - rect.width, drag.x - drag.grab));
    drag.source.style.setProperty("--tab-offset", (left - rect.left) + "px");
    const marker = drag.original[index];
    if (drag.marker !== marker) drag.marker?.removeAttribute("data-insert");
    drag.marker = marker;
    if (index < 0) return;
    if (marker !== drag.source) {
      marker.setAttribute("data-insert", index < drag.original.indexOf(drag.source) ? "before" : "after");
    }
    const speed = drag.x < box.left + 24 ? -8 : drag.x > box.right - 24 ? 8 : 0;
    if (speed) {
      const previous = node.scrollLeft;
      node.scrollLeft += speed;
      if (node.scrollLeft !== previous) frame = requestAnimationFrame(draw);
    }
  }

  function finish(event: PointerEvent) {
    if (!drag || drag.pointer !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    const path = drag.source.dataset.repoTab;
    const index = drag.active ? destination(drag, node.getBoundingClientRect()) : -1;
    const changed = index >= 0 && drag.original[index] !== drag.source;
    end(changed);
    if (path && changed) move?.(path, index);
  }

  function cancel(event: PointerEvent) {
    if (drag?.pointer === event.pointerId) end();
  }

  function key(event: KeyboardEvent) {
    if (!drag?.active || ["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    end();
  }

  function click(event: MouseEvent) {
    // 浏览器在 pointerup 后仍会派发 click。键盘激活（detail 为零）和下一次按下不受影响。
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  node.addEventListener("pointerdown", start);
  node.addEventListener("click", click, true);
  return {
    update(next?: MoveTab) {
      if (!next) end();
      move = next;
    },
    destroy() {
      end();
      node.removeEventListener("pointerdown", start);
      node.removeEventListener("click", click, true);
    },
  };
}
