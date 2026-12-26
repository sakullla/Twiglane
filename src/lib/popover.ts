interface Anchor { left: number; right: number; top: number; bottom: number }
interface PlacementOptions {
  width: number;
  maxHeight: number;
  align?: "start" | "end";
  prefer?: "up" | "down";
  origin?: { left: number; top: number; bottom: number };
}

const MARGIN = 8;
const GAP = 6;

/** 在弹层渲染前算好朝向，加载内容时保持与触发按钮相邻的边固定。 */
export function placePopover(
  anchor: Anchor,
  viewport: { innerWidth: number; innerHeight: number },
  { width, maxHeight, align = "start", prefer = "down", origin = { left: 0, top: 0, bottom: 0 } }: PlacementOptions,
) {
  const fit = Math.min(width, Math.max(0, viewport.innerWidth - MARGIN * 2));
  const x = align === "end" ? anchor.right - fit : anchor.left;
  const left = Math.max(MARGIN, Math.min(x, viewport.innerWidth - fit - MARGIN));
  const below = viewport.innerHeight - anchor.bottom - GAP - MARGIN;
  const above = anchor.top - GAP - MARGIN;
  const threshold = Math.min(maxHeight, 280);
  const up = prefer === "up" ? above >= threshold || above >= below : below < threshold && above > below;
  return {
    top: up ? null : anchor.bottom + GAP - origin.top,
    bottom: up ? viewport.innerHeight - anchor.top + GAP - origin.bottom : null,
    left: left - origin.left,
    width: fit,
    maxHeight: Math.max(0, Math.min(maxHeight, up ? above : below)),
  };
}
