import { prefersReducedMotion } from "svelte/motion";

/**
 * 全局通知队列（R16）。
 *
 * - 同时最多显示 {@link TOAST_LIMIT} 条：新的排在最下方，超出时最早的一条暂时收起，
 *   前面的关闭后自动回到视野；收起期间非错误通知照常计时，过时的成功提示不会「复活」。
 * - 相同 dedupeKey 的通知合并为一条并累计次数，内容替换为最新一次，计时重新开始。
 * - error 默认不自动消失；success / info 6 秒，warn 10 秒；timeout 显式传 null 或 ≤0 表示常驻。
 * - 悬停或焦点在通知内时暂停计时，离开后按剩余时间继续，读到一半不会被收走。
 */
export type ToastTone = "info" | "success" | "warn" | "error";

export interface ToastAction {
  label: string;
  run: () => unknown;
  /** 不可用原因：有值时按钮保持可聚焦、aria-disabled，并以提示浮层说明原因，点击无效。 */
  disabledReason?: string | null;
  /** 执行后保留这条通知（默认执行前即关闭，防止重复触发）。 */
  keepOpen?: boolean;
  /** 主操作（如「撤销」）用次要按钮样式突出，其余为幽灵按钮。 */
  primary?: boolean;
}

export interface ToastInput {
  tone: ToastTone;
  message: string;
  /** 原始输出等辅助信息，收在「详情」里展开。 */
  detail?: string | null;
  actions?: ToastAction[];
  dedupeKey?: string | null;
  /** 毫秒；缺省按语气取默认值，null 或 ≤0 为常驻。 */
  timeout?: number | null;
}

export interface ToastItem {
  readonly id: number;
  tone: ToastTone;
  message: string;
  detail: string | null;
  actions: ToastAction[];
  dedupeKey: string | null;
  /** 同 dedupeKey 合并的累计次数，首条为 1。 */
  count: number;
  /** 本条生效的自动关闭时长；null 表示常驻。 */
  timeout: number | null;
  /** keepOpen 操作执行期间为该操作下标，防止重复点击。 */
  busyAction: number | null;
}

export type ToastPauseSource = "hover" | "focus" | (string & {});

export const TOAST_LIMIT = 3;

export const DEFAULT_TOAST_TIMEOUT: Readonly<Record<ToastTone, number | null>> = Object.freeze({
  success: 6000,
  info: 6000,
  warn: 10000,
  error: null,
});

/** 离场 / 位移过渡时长：用户要求减少动效时为 0（Svelte 过渡走 WAAPI，不受全局 CSS 规则约束）。 */
export function motionDuration(ms: number): number {
  return prefersReducedMotion.current ? 0 : ms;
}

function resolveTimeout(input: ToastInput): number | null {
  const raw = input.timeout === undefined ? DEFAULT_TOAST_TIMEOUT[input.tone] : input.timeout;
  return raw === null || !Number.isFinite(raw) || raw <= 0 ? null : raw;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message;
  return String(error);
}

interface Countdown {
  remaining: number;
  startedAt: number;
  handle: ReturnType<typeof setTimeout> | null;
}

export class ToastStore {
  items = $state<ToastItem[]>([]);
  readonly limit: number;

  #seq = 0;
  #countdowns = new Map<number, Countdown>();
  #pauses = new Map<number, Set<string>>();

  constructor(options: { limit?: number } = {}) {
    this.limit = Math.max(1, Math.floor(options.limit ?? TOAST_LIMIT));
  }

  /** 当前显示的通知：最新的 limit 条，按出现先后排列（最新在最后）。 */
  get visible(): ToastItem[] {
    return this.items.slice(-this.limit);
  }

  /** 暂时收起的较早通知条数。 */
  get hiddenCount(): number {
    return Math.max(0, this.items.length - this.limit);
  }

  /** 推送一条通知，返回其 id；与已有 dedupeKey 相同时合并并返回原 id。 */
  push(input: ToastInput): number {
    const timeout = resolveTimeout(input);
    const dedupeKey = input.dedupeKey || null;
    const existing = dedupeKey ? this.items.find((item) => item.dedupeKey === dedupeKey) : undefined;
    if (existing) {
      const merged: ToastItem = {
        ...existing,
        tone: input.tone,
        message: input.message,
        detail: input.detail ?? null,
        actions: input.actions ?? [],
        count: existing.count + 1,
        timeout,
        busyAction: null,
      };
      this.items = [...this.items.filter((item) => item.id !== existing.id), merged];
      this.#restart(existing.id, timeout);
      return existing.id;
    }
    const id = ++this.#seq;
    this.items = [
      ...this.items,
      { id, tone: input.tone, message: input.message, detail: input.detail ?? null, actions: input.actions ?? [], dedupeKey, count: 1, timeout, busyAction: null },
    ];
    this.#restart(id, timeout);
    return id;
  }

  success(message: string, extra: Omit<ToastInput, "tone" | "message"> = {}): number {
    return this.push({ ...extra, tone: "success", message });
  }

  info(message: string, extra: Omit<ToastInput, "tone" | "message"> = {}): number {
    return this.push({ ...extra, tone: "info", message });
  }

  warn(message: string, extra: Omit<ToastInput, "tone" | "message"> = {}): number {
    return this.push({ ...extra, tone: "warn", message });
  }

  error(message: string, extra: Omit<ToastInput, "tone" | "message"> = {}): number {
    return this.push({ ...extra, tone: "error", message });
  }

  /** 原地修改一条通知（如撤销条件失效后给按钮补上原因）；不重置计时与次数。 */
  update(id: number, patch: Partial<Pick<ToastItem, "tone" | "message" | "detail" | "actions">>): boolean {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    const next = [...this.items];
    next[index] = { ...next[index], ...patch };
    this.items = next;
    return true;
  }

  has(id: number): boolean {
    return this.items.some((item) => item.id === id);
  }

  dismiss(id: number): void {
    this.#stop(id);
    this.#countdowns.delete(id);
    this.#pauses.delete(id);
    if (this.has(id)) this.items = this.items.filter((item) => item.id !== id);
  }

  /** 按 dedupeKey 关闭（如同一操作重试成功后收起之前的失败通知）。 */
  dismissKey(dedupeKey: string): void {
    const item = this.items.find((entry) => entry.dedupeKey === dedupeKey);
    if (item) this.dismiss(item.id);
  }

  clear(): void {
    for (const id of this.#countdowns.keys()) this.#stop(id);
    this.#countdowns.clear();
    this.#pauses.clear();
    this.items = [];
  }

  /** 暂停自动关闭；悬停与焦点分别计数，两者都离开后才恢复。 */
  pause(id: number, source: ToastPauseSource = "hover"): void {
    if (!this.has(id)) return;
    const sources = this.#pauses.get(id) ?? new Set<string>();
    const wasRunning = sources.size === 0;
    sources.add(source);
    this.#pauses.set(id, sources);
    if (!wasRunning) return;
    const countdown = this.#countdowns.get(id);
    if (!countdown || countdown.handle === null) return;
    clearTimeout(countdown.handle);
    countdown.handle = null;
    countdown.remaining = Math.max(0, countdown.remaining - (Date.now() - countdown.startedAt));
  }

  resume(id: number, source: ToastPauseSource = "hover"): void {
    const sources = this.#pauses.get(id);
    if (!sources || !sources.delete(source) || sources.size > 0) return;
    this.#pauses.delete(id);
    this.#start(id);
  }

  isPaused(id: number): boolean {
    return (this.#pauses.get(id)?.size ?? 0) > 0;
  }

  /**
   * 执行通知上的操作：有不可用原因时不执行并返回 false。
   * 默认先关闭通知再执行；操作抛错或 Promise 拒绝时推送一条错误通知，不留下未处理的拒绝。
   */
  runAction(id: number, index: number): boolean {
    const item = this.items.find((entry) => entry.id === id);
    const action = item?.actions[index];
    if (!item || !action || action.disabledReason || item.busyAction !== null) return false;
    if (action.keepOpen) this.#setBusy(id, index);
    else this.dismiss(id);
    const fail = (error: unknown) => {
      this.push({ tone: "error", message: `${action.label}失败`, detail: errorText(error) });
    };
    const settle = () => {
      if (action.keepOpen) this.#setBusy(id, null);
    };
    try {
      const result = action.run();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        Promise.resolve(result).then(settle, (error: unknown) => {
          settle();
          fail(error);
        });
      } else {
        settle();
      }
    } catch (error) {
      settle();
      fail(error);
    }
    return true;
  }

  #setBusy(id: number, busyAction: number | null): void {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return;
    const next = [...this.items];
    next[index] = { ...next[index], busyAction };
    this.items = next;
  }

  #restart(id: number, timeout: number | null): void {
    this.#stop(id);
    if (timeout === null) {
      this.#countdowns.delete(id);
      return;
    }
    this.#countdowns.set(id, { remaining: timeout, startedAt: Date.now(), handle: null });
    if (!this.isPaused(id)) this.#start(id);
  }

  #start(id: number): void {
    const countdown = this.#countdowns.get(id);
    if (!countdown || countdown.handle !== null) return;
    countdown.startedAt = Date.now();
    countdown.handle = setTimeout(() => this.dismiss(id), countdown.remaining);
  }

  #stop(id: number): void {
    const countdown = this.#countdowns.get(id);
    if (countdown?.handle != null) {
      clearTimeout(countdown.handle);
      countdown.handle = null;
    }
  }
}

/** 应用级单例：App 与各组件共用同一条通知队列。 */
export const toasts = new ToastStore();
