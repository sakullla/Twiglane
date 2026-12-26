import { onDestroy, untrack } from "svelte";

const MIN_HEIGHT = 140;
// 给标题、工具栏、工作区和提交入口留出空间。需要更多高度时可直接最大化。
const WORKBENCH_RESERVE = 304;

function readHeight(storageKey: string) {
  try {
    const value = Number(localStorage.getItem(storageKey));
    return Number.isFinite(value) && value >= MIN_HEIGHT ? value : null;
  } catch {
    return null;
  }
}

function viewportHeight() {
  return typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 720;
}

/** 终端与活动日志共用高度计算、拖动预览、偏好存储和通知避让。缩小窗口不改写偏好。 */
export function createDrawerSize(
  storageKey: string,
  getPanel: () => HTMLElement | null,
  isOpen: () => boolean,
  isMaximized: () => boolean,
  onHeight: (height: number) => void,
) {
  let viewport = $state(viewportHeight());
  let preference = $state(readHeight(storageKey));
  let preview = $state<number | null>(null);
  const max = $derived(Math.max(MIN_HEIGHT, viewport - WORKBENCH_RESERVE));
  const fit = (value: number) => Math.round(Math.min(max, Math.max(MIN_HEIGHT, value)));
  const natural = $derived(Math.min(320, viewport <= 660 ? viewport * 0.3 : viewport * 0.34));
  const height = $derived(fit(preview ?? preference ?? natural));
  let reported = -1;

  function report(value: number) {
    if (value === reported) return;
    reported = value;
    onHeight(value);
  }

  function measure() {
    const panel = getPanel();
    if (!isOpen() || !panel) return report(0);
    const actual = Math.round(panel.getBoundingClientRect().height);
    const fallback = isMaximized() ? viewport - 66 : height;
    report(Math.min(actual || fallback, Math.max(0, viewport - 180)));
  }

  // 观察者只随面板开合挂载，拖动过程中不反复注册监听器。
  $effect(() => {
    const panel = getPanel();
    if (!isOpen() || !panel) return;
    const resize = () => {
      viewport = viewportHeight();
      measure();
    };
    viewport = viewportHeight();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(panel);
    window.addEventListener("resize", resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", resize);
    };
  });

  $effect(() => {
    void height;
    isOpen();
    getPanel();
    isMaximized();
    untrack(measure);
  });
  onDestroy(() => report(0));

  return {
    get height() { return height; },
    get min() { return MIN_HEIGHT; },
    get max() { return max; },
    fit,
    resize(value: number) { preview = fit(value); },
    cancel() { preview = null; },
    commit() {
      if (preview === null) return;
      preference = height;
      preview = null;
      try {
        localStorage.setItem(storageKey, String(preference));
      } catch {
        // 存储不可用时仍保留本次窗口中的选择。
      }
    },
  };
}
