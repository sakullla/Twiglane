/**
 * SSH 远端仓库的连接状态与自动重连（R7）。
 *
 * - 状态只有三种：connected（已连接）、reconnecting（正在重连或等待下一次重试）、
 *   disconnected（已停止自动重连，保留手动“重新连接”）。
 * - 断线且错误码可重试时，按 1s、2s、5s、10s、30s 依次重试，共 5 次；全部失败后停止。
 * - 不可重试的错误码（主机密钥不受信、对端或工作树身份变化、主机停用、总开关关闭、
 *   组件需要重新安装、会话已关闭）不自动重连，只保留手动入口。
 * - 实际重连（含先核对待确认写入、核对前写入禁用、再刷新）由注入的 `reconnect` 完成，
 *   这里只负责调度与展示状态。
 */

export type RemoteConnectionStatus = "connected" | "reconnecting" | "disconnected";

/** 自动重连的等待间隔（毫秒），长度即自动重试次数。 */
export const RECONNECT_DELAYS_MS: readonly number[] = [1000, 2000, 5000, 10000, 30000];

/**
 * 自动重连成功后，连接要保持这么久才算稳定；期间再断开时沿用上一轮的重试计数，
 * 避免“连上又立刻断开”的主机绕开 5 次上限无限重连。
 */
export const RECONNECT_STABLE_MS = 10_000;

/** 与后端 `remote_worktree.rs` 测试里的列表一致：重试也不会好转的错误码。 */
export const RECONNECT_FINAL_CODES: ReadonlySet<string> = new Set([
  "ssh_host_key_untrusted",
  "ssh_host_key_lookup_unavailable",
  "ssh_peer_unverified",
  "target_changed",
  "worktree_changed",
  "target_unavailable",
  "remote_ssh_disabled",
  "agent_install_required",
  "remote_session_closed",
]);

/** 外壳喂给监视器的远端仓库连接状态（取自 `remoteRepositoryState`）。 */
export interface RemoteConnectionInput {
  connected: boolean;
  disconnectCode: string | null;
  reconnecting?: boolean;
}

export interface RemoteConnectionFailure {
  code: string;
  message: string;
}

export interface RemoteConnectionOptions<R = void> {
  /** 原地重连一次；抛错表示这次没有连上（包括连上后刷新时又断开）。 */
  reconnect: (key: string) => Promise<R>;
  /** 重连成功（会话已恢复为已连接）后通知外壳，带上重连结果（例如待确认写入的核对结果）。 */
  onReconnected?: (key: string, result: R) => void;
  now?: () => number;
}

function failureOf(error: unknown): RemoteConnectionFailure {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown };
    return {
      code: typeof record.code === "string" ? record.code : "unknown",
      message: typeof record.message === "string" && record.message ? record.message : "重新连接没有完成。",
    };
  }
  return { code: "unknown", message: typeof error === "string" && error ? error : "重新连接没有完成。" };
}

export function reconnectRetryable(code: string | null | undefined): boolean {
  return !code || !RECONNECT_FINAL_CODES.has(code);
}

export class RemoteConnectionMonitor<R = void> {
  /** 当前远端仓库的连接状态；没有远端仓库时为 connected 且 key 为 null。 */
  status = $state<RemoteConnectionStatus>("connected");
  key = $state<string | null>(null);
  /** 本轮断线已经发起的自动重连次数。 */
  attempt = $state(0);
  /** 正在执行重连请求（而不是在等待下一次重试）。 */
  running = $state(false);
  /** 下一次自动重连的时间点（`now()` 的时基）；没有排定时为 null。 */
  nextRetryAt = $state<number | null>(null);
  /** 最近一次断线或重连失败的原因。 */
  failure = $state<RemoteConnectionFailure | null>(null);
  /** 断线原因或重连失败不可重试：只保留手动重连。 */
  final = $state(false);

  readonly maxAttempts = RECONNECT_DELAYS_MS.length;

  #options: RemoteConnectionOptions<R>;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #epoch = 0;
  #disposed = false;
  /** 最近一次自动重连成功的时间与当时已用的重试次数。 */
  #recovered: { at: number; attempts: number } | null = null;

  constructor(options: RemoteConnectionOptions<R>) {
    this.#options = options;
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.nextRetryAt = null;
  }

  #reset(key: string | null): void {
    this.#clearTimer();
    this.#epoch += 1;
    this.key = key;
    this.status = "connected";
    this.attempt = 0;
    this.running = false;
    this.failure = null;
    this.final = false;
    this.#recovered = null;
  }

  /**
   * 同步当前仓库的连接状态。切换仓库重置计数；首次发现断线时按错误码决定自动重连或停止。
   * 重连进行中（running 或已排定下一次）时不重复调度。
   */
  update(key: string | null, input: RemoteConnectionInput | null): void {
    if (this.#disposed) return;
    if (key !== this.key) this.#reset(key);
    if (!key || !input) {
      if (this.status !== "connected") this.#reset(key);
      return;
    }
    // 重连请求在途：中间状态（例如刚恢复、刷新时又断开）只由这次请求的结果决定，
    // 不能在这里把计数清零或另起一轮，否则“又断开”的主机会被无限重连。
    if (this.running) return;
    if (input.connected) {
      if (this.status !== "connected") {
        this.#clearTimer();
        this.status = "connected";
        this.attempt = 0;
        this.failure = null;
        this.final = false;
      }
      return;
    }
    if (this.status !== "connected" || input.reconnecting) return;
    const code = input.disconnectCode ?? "remote_disconnected";
    this.failure = { code, message: "远端连接已断开。" };
    if (!reconnectRetryable(code)) {
      this.status = "disconnected";
      this.final = true;
      return;
    }
    this.final = false;
    const recent = this.#recovered;
    this.#recovered = null;
    this.attempt = recent && this.#now() - recent.at < RECONNECT_STABLE_MS ? recent.attempts : 0;
    this.#schedule();
  }

  #schedule(): void {
    const delay = RECONNECT_DELAYS_MS[this.attempt];
    if (delay === undefined) {
      this.status = "disconnected";
      return;
    }
    this.status = "reconnecting";
    this.#clearTimer();
    const epoch = this.#epoch;
    this.nextRetryAt = this.#now() + delay;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.nextRetryAt = null;
      if (epoch === this.#epoch) void this.#run(epoch);
    }, delay);
  }

  async #run(epoch: number, manual = false): Promise<void> {
    const key = this.key;
    if (!key || this.running) return;
    this.running = true;
    this.status = "reconnecting";
    if (!manual) this.attempt += 1;
    try {
      const result = await this.#options.reconnect(key);
      if (epoch !== this.#epoch || this.#disposed) return;
      this.running = false;
      this.status = "connected";
      this.#recovered = manual ? null : { at: this.#now(), attempts: this.attempt };
      this.attempt = 0;
      this.failure = null;
      this.final = false;
      this.#options.onReconnected?.(key, result);
    } catch (error) {
      if (epoch !== this.#epoch || this.#disposed) return;
      this.running = false;
      const failure = failureOf(error);
      this.failure = failure;
      if (!reconnectRetryable(failure.code)) {
        this.final = true;
        this.status = "disconnected";
        return;
      }
      if (manual || this.attempt >= this.maxAttempts) {
        this.status = "disconnected";
        return;
      }
      this.#schedule();
    }
  }

  /** 手动“重新连接”：立即尝试一次，失败后停在已断开并保留按钮。 */
  async reconnectNow(): Promise<void> {
    if (this.#disposed || !this.key || this.running) return;
    this.#clearTimer();
    this.#epoch += 1;
    this.final = false;
    await this.#run(this.#epoch, true);
  }

  /** 停止自动重连（例如用户取消）：保留已断开状态与手动入口。 */
  stop(): void {
    this.#clearTimer();
    this.#epoch += 1;
    this.running = false;
    if (this.status !== "connected") this.status = "disconnected";
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearTimer();
    this.#epoch += 1;
  }

  /** 状态栏与提示条共用的简短文案。 */
  get label(): string {
    if (this.status === "connected") return "已连接";
    if (this.status === "reconnecting") {
      return this.running
        ? `正在重连（第 ${Math.max(this.attempt, 1)}/${this.maxAttempts} 次）…`
        : `正在重连 · 第 ${this.attempt + 1}/${this.maxAttempts} 次即将开始`;
    }
    return this.final ? "已断开 · 需要处理后重新连接" : "已断开";
  }
}
