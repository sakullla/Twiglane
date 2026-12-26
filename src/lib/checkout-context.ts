import { checkoutKey } from "./workspaces";

export const DEFAULT_CHECKOUT_CONTEXT_LIMIT = 16;

/** Session-only reading state. No Git snapshots or private credentials enter shared manifests. */
export class CheckoutContexts<T> {
  private contexts = new Map<string, T>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_CHECKOUT_CONTEXT_LIMIT) {
    this.maxEntries = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : DEFAULT_CHECKOUT_CONTEXT_LIMIT;
  }

  get size(): number {
    return this.contexts.size;
  }

  has(path: string): boolean {
    return this.contexts.has(checkoutKey(path));
  }

  save(path: string, context: T): void {
    const key = checkoutKey(path);
    this.contexts.delete(key);
    if (this.maxEntries <= 0) return;
    this.contexts.set(key, context);
    while (this.contexts.size > this.maxEntries) {
      const oldest = this.contexts.keys().next().value;
      if (oldest === undefined) break;
      this.contexts.delete(oldest);
    }
  }

  restore(path: string): T | undefined {
    const key = checkoutKey(path);
    if (!this.contexts.has(key)) return undefined;
    const context = this.contexts.get(key) as T;
    this.contexts.delete(key);
    this.contexts.set(key, context);
    return context;
  }

  evict(path: string): boolean {
    return this.contexts.delete(checkoutKey(path));
  }

  clear(): void {
    this.contexts.clear();
  }
}

interface ScrollPosition { top: number; left: number }

// 每条差异都可能有独立的键，只保留最近真正滚动过的内容。位置只驻留当前窗口。
const positions = new Map<string, ScrollPosition>();
const MAX_POSITIONS = 512;

/** 文件树和差异的行异步挂载。仅在等待恢复期间观察内容，避免每次虚拟列表更新都排下一帧。 */
export function rememberScroll(node: HTMLElement, initialKey: string | null) {
  let key: string | null = null;
  let pending: ScrollPosition | undefined;
  let frame: number | null = null;
  let resize: ResizeObserver | undefined;
  let mutation: MutationObserver | undefined;

  function save() {
    if (!key || pending || node.clientHeight === 0) return;
    const { scrollTop: top, scrollLeft: left } = node;
    positions.delete(key);
    if (top === 0 && left === 0) return;
    positions.set(key, { top, left });
    if (positions.size > MAX_POSITIONS) {
      const oldest = positions.keys().next().value;
      if (oldest !== undefined) positions.delete(oldest);
    }
  }

  function stopWaiting() {
    pending = undefined;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    resize?.disconnect();
    mutation?.disconnect();
    node.removeEventListener("wheel", stopWaiting);
    node.removeEventListener("pointerdown", stopWaiting);
    node.removeEventListener("keydown", stopWaiting);
  }

  function restore() {
    frame = null;
    if (!pending || !node.clientHeight) return;
    const maxTop = node.scrollHeight - node.clientHeight;
    const maxLeft = node.scrollWidth - node.clientWidth;
    if ((pending.top && maxTop <= 0) || (pending.left && maxLeft <= 0 && maxTop <= 0)) return;
    node.scrollTop = Math.min(pending.top, Math.max(0, maxTop));
    node.scrollLeft = Math.min(pending.left, Math.max(0, maxLeft));
    stopWaiting();
    node.dispatchEvent(new Event("scroll"));
  }

  function schedule() {
    if (pending && frame === null) frame = requestAnimationFrame(restore);
  }

  function update(next: string | null) {
    if (next === key) return;
    save();
    stopWaiting();
    const previous = key;
    key = next;
    pending = next ? positions.get(next) : undefined;
    if (pending) {
      if (typeof ResizeObserver !== "undefined") {
        resize ??= new ResizeObserver(schedule);
        resize.observe(node);
      }
      if (typeof MutationObserver !== "undefined") {
        mutation ??= new MutationObserver(schedule);
        mutation.observe(node, { childList: true, subtree: true });
      }
      node.addEventListener("wheel", stopWaiting, { passive: true });
      node.addEventListener("pointerdown", stopWaiting);
      node.addEventListener("keydown", stopWaiting);
      schedule();
    } else if (next && previous) {
      node.scrollTop = 0;
      node.scrollLeft = 0;
      node.dispatchEvent(new Event("scroll"));
    }
  }

  node.addEventListener("scroll", save, { passive: true });
  update(initialKey);
  return {
    update,
    destroy() {
      save();
      stopWaiting();
      node.removeEventListener("scroll", save);
    },
  };
}
