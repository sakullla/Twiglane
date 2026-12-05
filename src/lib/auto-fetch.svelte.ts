/**
 * 后台自动获取（R1）的调度器。
 *
 * - 只在窗口可见且聚焦、已打开仓库、间隔大于 0 时计时；失焦或隐藏即暂停。
 * - 重新聚焦时，如果距上次获取（成功或尝试）已超过间隔，立即补一次；否则按剩余时间继续。
 * - 每轮开始前由 `canRun` 判断写入/手动同步是否在途：在途就跳过本轮，不排队。
 * - 失败只记录在 `failure`（同步按钮据此显示标记），不弹通知、不弹登录；
 *   下一次成功（自动或手动，经 `noteSuccess`）清除。
 */

export interface AutoFetchFailure {
  code: string;
  message: string;
  at: number;
}

export type AutoFetchResult = "fetched" | "skipped";

export interface AutoFetchOptions {
  /** 这一轮是否可以开始：没有打开仓库、写入或手动同步在途时返回 false，本轮跳过。 */
  canRun: () => boolean;
  /** 执行一次后台获取；抛错表示失败（跳过类错误码由调度器识别）。 */
  run: () => Promise<AutoFetchResult | void>;
  /** 窗口是否可见且聚焦。缺省读取 document。 */
  isActive?: () => boolean;
  now?: () => number;
}

/** 这些错误码表示「这一轮没有做」，不是获取失败：不显示失败标记。 */
const SKIP_CODES = new Set([
  "busy_skipped",
  "duplicate",
  "stale",
  "stale_state",
  "cancelled",
  "write_locked",
  "no_remote",
  "busy",
]);

export const AUTO_FETCH_CHOICES: readonly number[] = [0, 5, 10, 15, 30, 60];

function documentActive(): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState === "hidden") return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

function failureOf(error: unknown): { code: string; message: string } {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown };
    const code = typeof record.code === "string" ? record.code : "unknown";
    const message = typeof record.message === "string" && record.message ? record.message : "自动获取没有完成。";
    return { code, message };
  }
  return { code: "unknown", message: typeof error === "string" && error ? error : "自动获取没有完成。" };
}

export class AutoFetchScheduler {
  /** 最近一次自动获取失败；成功后清除。 */
  failure = $state<AutoFetchFailure | null>(null);
  /** 一轮后台获取正在进行。 */
  running = $state(false);

  private minutes = 0;
  private repo: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** 计时基准：上次成功、上次尝试、开启或切换仓库的时刻中最晚的一个。 */
  private baseline = 0;
  private inflight: Promise<void> | null = null;
  private listening = false;
  private readonly canRun: () => boolean;
  private readonly runOnce: () => Promise<AutoFetchResult | void>;
  private readonly isActive: () => boolean;
  private readonly now: () => number;

  constructor(options: AutoFetchOptions) {
    this.canRun = options.canRun;
    this.runOnce = options.run;
    this.isActive = options.isActive ?? documentActive;
    this.now = options.now ?? (() => Date.now());
  }

  get intervalMs(): number {
    return this.minutes * 60_000;
  }

  /** 开始监听窗口聚焦与可见性。返回停止函数。 */
  start(): () => void {
    if (!this.listening && typeof window !== "undefined") {
      window.addEventListener("focus", this.onActivity);
      window.addEventListener("blur", this.onActivity);
      document.addEventListener("visibilitychange", this.onActivity);
      this.listening = true;
    }
    this.schedule();
    return () => this.stop();
  }

  stop() {
    this.clear();
    if (this.listening && typeof window !== "undefined") {
      window.removeEventListener("focus", this.onActivity);
      window.removeEventListener("blur", this.onActivity);
      document.removeEventListener("visibilitychange", this.onActivity);
    }
    this.listening = false;
  }

  /** 设置间隔（分钟，0 关闭）。开启或改变间隔都从现在重新计时，不立即获取。 */
  configure(minutes: number) {
    const next = Number.isFinite(minutes) && minutes > 0 ? Math.floor(minutes) : 0;
    if (next === this.minutes) return;
    this.minutes = next;
    this.baseline = this.now();
    if (next === 0) this.failure = null;
    this.schedule();
  }

  /** 当前仓库变化：失败标记属于旧仓库，清除；从现在重新计时。 */
  setRepo(repo: string | null) {
    if (repo === this.repo) return;
    this.repo = repo;
    this.failure = null;
    this.baseline = this.now();
    this.schedule();
  }

  /** 手动获取/拉取成功：清除失败标记，并把它算作一次获取，重新计时。 */
  noteSuccess(fetched = true) {
    this.failure = null;
    if (fetched) {
      this.baseline = this.now();
      this.schedule();
    }
  }

  /** 等待在途的一轮结束。手动操作的让行由 api 层统一处理（见 api.ts 的后台获取让行），这里只供调用方观察。 */
  async idle(): Promise<void> {
    while (this.inflight) await this.inflight;
  }

  private readonly onActivity = () => {
    this.schedule();
  };

  private clear() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 按当前状态重排计时器：不活跃或关闭时只清掉；到期则立即执行一轮。 */
  private schedule() {
    this.clear();
    if (this.minutes === 0 || !this.repo || this.inflight || !this.isActive()) return;
    const remaining = this.baseline + this.intervalMs - this.now();
    if (remaining <= 0) {
      void this.tick();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.schedule();
    }, remaining);
  }

  /** 执行一轮：在途写入/同步时跳过本轮（不排队），失败只记录。 */
  async tick(): Promise<void> {
    if (this.inflight || this.minutes === 0 || !this.repo) return;
    this.baseline = this.now();
    if (!this.canRun()) {
      this.schedule();
      return;
    }
    const repo = this.repo;
    this.running = true;
    const round = (async () => {
      try {
        const result = await this.runOnce();
        if (this.repo !== repo) return;
        if (result !== "skipped") {
          this.failure = null;
          this.baseline = this.now();
        }
      } catch (error) {
        if (this.repo !== repo) return;
        const { code, message } = failureOf(error);
        if (SKIP_CODES.has(code)) return;
        this.failure = { code, message, at: this.now() };
      }
    })();
    this.inflight = round;
    try {
      await round;
    } finally {
      this.inflight = null;
      this.running = false;
      this.schedule();
    }
  }
}
