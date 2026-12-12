import { normalizeError } from "./errors";
import type { AppFailure, HttpCredential } from "./types";

/* ------------------------------------------------------------------ *
 * R4 标签多选与批量执行（纯逻辑，不依赖组件）。
 *
 * - 选择模型：Ctrl/Cmd 切换、Shift 区间、Ctrl+A 全选、Space 切换当前项；
 * - 批量执行器：按块串行调用单项命令（推送 / 删除本地 / 删除远程为 1 个一块，拉取与验证按批），
 *   支持取消（停止后续，已完成的保留）、认证失败暂停（交给就地登录，登录后从同一块继续）、
 *   结束后给出逐条结果，失败项可单独重试。
 * ------------------------------------------------------------------ */

export interface TagSelection {
  /** 已选中的标签名。 */
  selected: ReadonlySet<string>;
  /** Shift 区间选择的锚点。 */
  anchor: string | null;
}

export const EMPTY_SELECTION: TagSelection = Object.freeze({ selected: new Set<string>(), anchor: null });

export interface SelectionModifiers {
  /** Ctrl / Cmd：切换单项，不影响其它已选项。 */
  toggle?: boolean;
  /** Shift：从锚点到当前项的区间。 */
  range?: boolean;
}

/**
 * 点击 / 键盘选择一项后的新选择。names 为当前可见顺序。
 * - 普通点击：只选这一项，锚点移到这里；
 * - toggle：切换这一项，锚点移到这里；
 * - range：锚点到这一项的连续区间（锚点不在可见列表时从这一项开始），与 toggle 同按时并入已有选择。
 */
export function selectTag(
  state: TagSelection,
  names: readonly string[],
  name: string,
  modifiers: SelectionModifiers = {},
): TagSelection {
  if (modifiers.range) {
    const anchor = state.anchor !== null && names.includes(state.anchor) ? state.anchor : name;
    const from = names.indexOf(anchor);
    const to = names.indexOf(name);
    if (from < 0 || to < 0) return { selected: new Set([name]), anchor: name };
    const [start, end] = from <= to ? [from, to] : [to, from];
    const span = names.slice(start, end + 1);
    const selected = modifiers.toggle ? new Set([...state.selected, ...span]) : new Set(span);
    return { selected, anchor };
  }
  if (modifiers.toggle) {
    const selected = new Set(state.selected);
    if (selected.has(name)) selected.delete(name);
    else selected.add(name);
    return { selected, anchor: name };
  }
  return { selected: new Set([name]), anchor: name };
}

/** Ctrl+A：选中全部可见项；已全选时保持不变（再按 Esc 清除）。 */
export function selectAllTags(names: readonly string[], anchor: string | null = null): TagSelection {
  return { selected: new Set(names), anchor: anchor ?? names[0] ?? null };
}

/** 只保留仍然可见的已选项（筛选、刷新后）。没有变化时原样返回，避免无谓的重渲染。 */
export function pruneSelection(state: TagSelection, names: readonly string[]): TagSelection {
  if (state.selected.size === 0) return state;
  const live = new Set(names);
  let changed = false;
  const selected = new Set<string>();
  for (const name of state.selected) {
    if (live.has(name)) selected.add(name);
    else changed = true;
  }
  const anchor = state.anchor !== null && live.has(state.anchor) ? state.anchor : null;
  if (!changed && anchor === state.anchor) return state;
  return { selected, anchor };
}

/** 按可见顺序列出已选项。 */
export function orderedSelection(state: TagSelection, names: readonly string[]): string[] {
  return names.filter((name) => state.selected.has(name));
}

export type TagBatchAction = "push" | "deleteLocal" | "deleteRemote" | "fetch" | "verify";

export type TagBatchStatus = "ok" | "failed" | "skipped" | "cancelled";

export interface TagBatchResult {
  name: string;
  status: TagBatchStatus;
  /** 失败原因或补充说明（如拉取冲突、验证结论）。 */
  reason?: string;
}

/** 一块的执行结果：返回逐项结果；返回 void 表示整块全部成功。 */
export type TagBatchStep = (
  names: string[],
  credential: HttpCredential | null,
) => Promise<{ name: string; ok: boolean; reason?: string }[] | void>;

export type TagBatchOutcome =
  | { kind: "done" }
  | { kind: "cancelled" }
  /** 认证失败暂停：withCredential 为真表示带着凭据仍被拒（交回登录框让用户改正）。 */
  | { kind: "auth"; failure: AppFailure; withCredential: boolean };

export const TAG_BATCH_LABELS: Readonly<Record<TagBatchAction, { verb: string; done: string; skipped: string }>> = Object.freeze({
  push: { verb: "推送", done: "已推送", skipped: "未推送" },
  deleteLocal: { verb: "删除本地标签", done: "已删除", skipped: "未删除" },
  deleteRemote: { verb: "删除远程标签", done: "已删除", skipped: "未删除" },
  fetch: { verb: "拉取", done: "已拉取", skipped: "未拉取" },
  verify: { verb: "验证签名", done: "已验证", skipped: "未验证" },
});

/** 各动作每块的标签数：拉取按批（后端每批 ≤200 个 refspec），验证按批，其余逐个。 */
export const TAG_BATCH_CHUNK: Readonly<Record<TagBatchAction, number>> = Object.freeze({
  push: 1,
  deleteLocal: 1,
  deleteRemote: 1,
  fetch: 200,
  verify: 50,
});

function chunked(names: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
  const step = Math.max(1, Math.floor(size));
  for (let index = 0; index < names.length; index += step) chunks.push(names.slice(index, index + step));
  return chunks;
}

/**
 * 串行批量执行器。run() 从队首逐块执行，直到全部完成、被取消或遇到认证失败；
 * 认证暂停后再次 run(credential) 从同一块继续。结果按执行顺序累积在 results。
 */
export class TagBatchRunner {
  readonly action: TagBatchAction;
  readonly total: number;
  readonly results: TagBatchResult[] = [];
  private readonly queue: string[][];
  private readonly step: TagBatchStep;
  private cancelRequested = false;
  private running = false;

  constructor(action: TagBatchAction, names: readonly string[], step: TagBatchStep, chunkSize = TAG_BATCH_CHUNK[action]) {
    this.action = action;
    this.total = names.length;
    this.queue = chunked(names, chunkSize);
    this.step = step;
  }

  /** 已处理（成功、失败、跳过）的标签数。 */
  get done(): number {
    return this.results.length;
  }

  /** 还没处理的标签。 */
  get pending(): string[] {
    return this.queue.flat();
  }

  get isRunning(): boolean {
    return this.running;
  }

  get cancelled(): boolean {
    return this.cancelRequested;
  }

  /** 请求取消：当前块完成后停止，剩余标签记为「已取消」。 */
  cancel(): void {
    this.cancelRequested = true;
  }

  /** 不再继续（例如用户关闭了登录框）：剩余标签记为 skipped。 */
  skipRemaining(reason?: string): void {
    for (const name of this.queue.flat()) this.results.push({ name, status: "skipped", ...(reason ? { reason } : {}) });
    this.queue.length = 0;
  }

  async run(credential: HttpCredential | null = null, onProgress?: (done: number, total: number) => void): Promise<TagBatchOutcome> {
    if (this.running) return { kind: "done" };
    this.running = true;
    try {
      onProgress?.(this.done, this.total);
      while (this.queue.length > 0) {
        if (this.cancelRequested) {
          for (const name of this.queue.flat()) this.results.push({ name, status: "cancelled", reason: "已取消" });
          this.queue.length = 0;
          onProgress?.(this.done, this.total);
          return { kind: "cancelled" };
        }
        const chunk = this.queue[0];
        try {
          const outcome = await this.step(chunk, credential);
          this.queue.shift();
          const byName = new Map((outcome ?? []).map((item) => [item.name, item]));
          for (const name of chunk) {
            const item = byName.get(name);
            if (!item || item.ok) this.results.push({ name, status: "ok", ...(item?.reason ? { reason: item.reason } : {}) });
            else this.results.push({ name, status: "failed", reason: item.reason ?? "失败" });
          }
        } catch (error) {
          const failure = normalizeError(error);
          if (failure.code === "auth" && failure.authTarget) {
            return { kind: "auth", failure, withCredential: credential !== null };
          }
          this.queue.shift();
          for (const name of chunk) this.results.push({ name, status: "failed", reason: failure.message });
        }
        onProgress?.(this.done, this.total);
      }
      return this.cancelRequested && this.results.some((item) => item.status === "cancelled") ? { kind: "cancelled" } : { kind: "done" };
    } finally {
      this.running = false;
    }
  }
}

export interface TagBatchSummary {
  ok: number;
  failed: number;
  skipped: number;
  cancelled: number;
}

export function summarizeBatch(results: readonly TagBatchResult[]): TagBatchSummary {
  const summary: TagBatchSummary = { ok: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const item of results) {
    if (item.status === "ok") summary.ok += 1;
    else if (item.status === "failed") summary.failed += 1;
    else if (item.status === "skipped") summary.skipped += 1;
    else summary.cancelled += 1;
  }
  return summary;
}

/** 用一次重试的结果替换同名标签原来的那一条。 */
export function replaceBatchResult(results: readonly TagBatchResult[], next: TagBatchResult): TagBatchResult[] {
  return results.map((item) => (item.name === next.name ? next : item));
}
