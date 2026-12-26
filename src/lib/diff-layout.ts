/** 代码行维持用户设置的密度。块标题和展开操作需容得下可点击的按钮。 */
export const HUNK_ROW_HEIGHT = 30;
export const EXPAND_ROW_HEIGHT = 26;

type Kind = string | null | undefined;

export function diffLineHeight(kind: Kind, base: number): number {
  if (kind === "hunk") return Math.max(base, HUNK_ROW_HEIGHT);
  if (kind === "expand") return Math.max(base, EXPAND_ROW_HEIGHT);
  return base;
}

interface ExtraHeight {
  row: number;
  top: number;
  height: number;
  cumulative: number;
}

/**
 * 只索引高于普通代码的行。渲染和滚动时均可二分查找，不必遍历整个补丁。
 * toUniform 把视觉像素换成等高行坐标，保留行内进度供块导航和虚拟列表使用。
 * 内联评论的实测高度单独处理，输入一条评论不用重建索引。
 */
export function diffLayout(kinds: readonly Kind[], base: number) {
  const extra: ExtraHeight[] = [];
  let cumulative = 0;
  for (let row = 0; row < kinds.length; row++) {
    const height = diffLineHeight(kinds[row], base);
    if (height <= base) continue;
    const top = row * base + cumulative;
    cumulative += height - base;
    extra.push({ row, top, height, cumulative });
  }

  function before(value: number, by: "row" | "top"): ExtraHeight | undefined {
    let lo = 0;
    let hi = extra.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (extra[mid][by] < value) lo = mid + 1;
      else hi = mid;
    }
    return extra[lo - 1];
  }

  function top(index: number) {
    return index * base + (before(index, "row")?.cumulative ?? 0);
  }

  function toUniform(y: number) {
    const previous = before(y, "top");
    if (!previous) return y;
    const within = y - previous.top;
    if (within >= previous.height) return y - previous.cumulative;
    return previous.row * base + (within / previous.height) * base;
  }

  return { top, toUniform, height: kinds.length * base + cumulative };
}
