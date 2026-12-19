/** 用补丁两侧的文件行号定位，不把显示行下标当文件行号。 */
export interface DiffAnchor {
  newNo: number | null;
  oldNo: number | null;
  text: string;
}

/** 文件换布局或中间块消失后，从仍存在的代码行中选最近的一行。
 * 同侧优先，行号偏移小时优先保留上下文。无同侧候选时允许退到另一侧。 */
export function nearestAnchorPosition(
  anchor: DiffAnchor, count: number, lineAt: (index: number) => DiffAnchor | undefined,
): number | null {
  const target = anchor.newNo ?? anchor.oldNo;
  if (target == null) return null;
  let best: number | null = null;
  let minimum = Infinity;
  for (let i = 0; i < count; i++) {
    const line = lineAt(i);
    if (!line) continue;
    const sameSide = anchor.newNo == null ? line.oldNo : line.newNo;
    const number = sameSide ?? line.newNo ?? line.oldNo;
    if (number == null) continue;
    const distance = Math.abs(number - target);
    const score = distance + (sameSide == null ? Number.MAX_SAFE_INTEGER / 2 : 0)
      + (line.text === anchor.text ? 0 : 3);
    if (score < minimum) {
      best = i;
      minimum = score;
      if (score === 0) break;
    }
  }
  return best;
}
