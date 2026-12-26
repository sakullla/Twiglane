export type HistorySplitMode = "top-bottom" | "left-right";

const SPLIT = "twiglane.historySplit";
const HEIGHT = "twiglane.historySplitHeight";
const WIDTH = "twiglane.historySplitWidth";
const DEFAULT_HEIGHT = 336;
const DEFAULT_WIDTH = 520;

function stored(key: string) {
  try { return globalThis.localStorage?.getItem(key) ?? null; }
  catch { return null; }
}

function save(key: string, value: string | number) {
  try { globalThis.localStorage?.setItem(key, String(value)); }
  catch { /* 保留当前窗口内的选择。 */ }
}

function initialSize(key: string, min: number) {
  const storedSize = Number(stored(key));
  return Number.isFinite(storedSize) && storedSize >= min ? Math.round(storedSize) : null;
}

/** 保证缩小窗口或展开终端时两边都有可用空间。容器尚未测量时用稳定的默认上下限。 */
export function splitBounds(horizontal: boolean, total: number) {
  const size = total > 0 ? total : horizontal ? 800 : 1000;
  const minimum = horizontal ? 150 : 300;
  const detail = horizontal ? 200 : 340;
  const min = Math.min(minimum, Math.floor(size * 0.47));
  const max = Math.max(min, size - detail - 1);
  return { min, max };
}

/** 横向和纵向独立记忆。临时展开任一侧或容器变窄时不回写偏好。 */
export function createHistorySplit(bounds: () => { width: number; height: number }) {
  let mode = $state<HistorySplitMode>(stored(SPLIT) === "left-right" ? "left-right" : "top-bottom");
  let height = $state(initialSize(HEIGHT, 150));
  let width = $state(initialSize(WIDTH, 300));
  // 拖动预览与用户设置分开，取消拖动后仍然能随窗口自适应。
  let preview = $state<number | null>(null);
  const horizontal = $derived(mode === "top-bottom");
  const total = $derived(horizontal ? bounds().height : bounds().width);
  const limits = $derived(splitBounds(horizontal, total));
  const fit = (value: number) => Math.max(limits.min, Math.min(Math.round(value), limits.max));
  const saved = $derived(horizontal ? height : width);
  const shown = $derived.by(() => {
    if (preview !== null) return fit(preview);
    if (saved !== null) return fit(saved);
    if (total > 0 && horizontal) {
      // 表头与工具栏合计约 68px，默认露出完整的提交行。
      const rows = Math.max(1, Math.round((total * 0.43 - 68) / 30));
      return fit(Math.min(DEFAULT_HEIGHT, rows * 30 + 68));
    }
    if (total > 0 && !horizontal) {
      return fit(Math.min(DEFAULT_WIDTH, total * 0.44));
    }
    return fit(horizontal ? DEFAULT_HEIGHT : DEFAULT_WIDTH);
  });

  return {
    get mode() { return mode; },
    get value() { return shown; },
    get min() { return limits.min; },
    get max() { return limits.max; },
    fit,
    resize(value: number) { preview = Math.round(value); },
    cancel() { preview = null; },
    commit() {
      if (preview === null) return;
      if (horizontal) height = preview;
      else width = preview;
      save(horizontal ? HEIGHT : WIDTH, preview);
      preview = null;
    },
    reset() {
      preview = null;
      if (horizontal) height = null;
      else width = null;
      try { globalThis.localStorage?.removeItem(horizontal ? HEIGHT : WIDTH); }
      catch { /* 保留当前窗口内的选择。 */ }
    },
    select(next: HistorySplitMode) {
      preview = null;
      mode = next;
      save(SPLIT, next);
    },
  };
}
