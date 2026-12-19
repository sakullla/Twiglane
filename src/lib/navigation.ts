export interface BlamePosition {
  path: string;
  revision: string | null;
  line: number | null;
  label: string | null;
}

export interface FilePosition {
  path: string;
  line: number | null;
  blame: BlamePosition | null;
}

export interface NavigationControls {
  backReason: string | null;
  forwardReason: string | null;
  run: (direction: "back" | "forward") => void;
}

/** Only explicit jumps create entries. Keep metadata, never patches or commit pages. */
export interface Trail<T> {
  back: readonly T[];
  forward: readonly T[];
}

export function emptyTrail<T>(): Trail<T> {
  return { back: [], forward: [] };
}

const append = <T>(stack: readonly T[], point: T) => [...stack.slice(-49), point];

export function leavePoint<T>(trail: Trail<T>, point: T): Trail<T> {
  return { back: append(trail.back, point), forward: [] };
}

export function travel<T>(trail: Trail<T>, direction: keyof Trail<T>, current: T, valid: (point: T) => boolean) {
  const stack = trail[direction];
  let index = stack.length - 1;
  while (index >= 0 && !valid(stack[index])) index--;
  const other = direction === "back" ? "forward" : "back";
  const next = { ...trail, [direction]: stack.slice(0, Math.max(0, index)) };
  if (index >= 0) next[other] = append(trail[other], current);
  return { trail: next, point: stack[index], skipped: stack.length - 1 - index };
}
