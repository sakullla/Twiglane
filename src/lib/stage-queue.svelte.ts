import { normalizeError } from "./errors";
import { toasts as defaultToasts, type ToastStore } from "./toasts.svelte";
import type { AppFailure, StatusSnapshot } from "./types";

/**
 * 暂存队列与乐观状态（R15，ADR-U1）。
 *
 * - 暂存 / 取消暂存 / 批量请求按点击顺序入队、串行执行，每项完成后立即交给 onSnapshot；
 *   执行中再点的文件不会被丢弃。相邻同类请求在出队时合并成一次调用，连续勾选十个文件
 *   只需一两次写入；合并后的调用失败时拆回原请求逐个重试，只有真正失败的那几项回滚。
 * - 乐观状态：入队时按「最后一次点击」覆盖复选框显示（path → staged / unstaged），
 *   队列清空时与最终快照一并撤下；失败项立即回滚，并以 toast 提供「重试」。
 * - stale 表示这次什么都没写：收下新 generation 重试同一项，最多 {@link STAGE_STALE_RETRIES} 次。
 * - scope（通常是仓库路径）在入队时记下：执行前与写入返回后都核对，仓库已切换的请求直接作废，
 *   结果不会落到新仓库上；切换仓库时调用 {@link StageQueue.reset} 清空队列与乐观状态。
 * - 失败的「重试」绑定失败请求的 scope：仓库已切换时拒绝重试并说明原因，不会把相同的相对路径写到别的仓库；
 *   reset 同时收起本队列推送的失败通知。
 *
 * 队列只负责暂存类写入的先后；其他写操作仍受外壳的写锁约束，需要排在队列之后时用 {@link StageQueue.whenIdle}。
 */
export type StageKind = "stage" | "unstage";
export type OptimisticSide = "staged" | "unstaged";

/** 与后端 settle_read 相同的 stale 重试上限。 */
export const STAGE_STALE_RETRIES = 6;

/** 单次 IPC / 远端请求的路径上限：大批量全选自动分批，同时兼容既有远端组件的单次限额。 */
export const MAX_STAGE_BATCH = 200;

/** 写锁禁用态的呈现延迟：短于它的忙碌不把控件画成禁用，避免连续操作时闪烁（ADR-U1）。 */
export const WRITE_LOCK_DISPLAY_DELAY = 300;

export interface StageJobResult {
  kind: StageKind;
  paths: string[];
  ok: boolean;
  /** 仓库已切换或队列被重置：请求没有执行，或结果已作废。 */
  dropped: boolean;
  snapshot: StatusSnapshot | null;
  error: AppFailure | null;
}

export interface StageQueueSettled {
  /** 本轮成功写入的路径（按完成顺序，去重）。 */
  done: string[];
  /** 本轮失败的路径与原因。 */
  failed: { path: string; message: string }[];
  /** 本轮最后一次成功写入返回的快照。 */
  latest: StatusSnapshot | null;
}

export interface StageQueueOptions {
  /** 执行一次暂存或取消暂存，返回写入后的快照。 */
  run: (kind: StageKind, paths: string[], generation: number) => Promise<StatusSnapshot>;
  /** 外壳当前的 generation：每次执行前读取，与队列见过的最大值取大。 */
  generation: () => number;
  /** 每项成功后应用快照（迟到的旧快照由外壳按 generation 拒收）。 */
  onSnapshot: (snapshot: StatusSnapshot) => void;
  /** stale 时带回的新 generation。 */
  onGeneration?: (generation: number) => void;
  /** 请求归属（仓库路径）；返回值变化的请求作废。 */
  scope?: () => string | null;
  /** 队列由空变忙、由忙变空。 */
  onBusyChange?: (busy: boolean) => void;
  /** 队列清空时汇总本轮结果（作废的请求不计入）。 */
  onSettled?: (summary: StageQueueSettled) => void;
  /**
   * 失败通知；不传时推送带「重试」的错误 toast。retry 绑定失败请求所属的仓库：
   * 仓库已切换时不再入队，返回 false（并推送一条说明）。
   */
  onFailure?: (failure: AppFailure, kind: StageKind, paths: string[], retry: () => boolean) => void;
  toasts?: ToastStore;
  staleRetries?: number;
  /** 出队时合并相邻同类请求（默认开启）。 */
  merge?: boolean;
  /** 单次调用最多发送的路径数（默认 {@link MAX_STAGE_BATCH}）；超限时自动分片串行提交。 */
  maxBatchSize?: number;
}

interface Job {
  id: number;
  kind: StageKind;
  paths: string[];
  scope: string | null;
  resolve: (result: StageJobResult) => void;
}

function unique(paths: readonly string[]): string[] {
  return [...new Set(paths.filter((path) => path.length > 0))];
}

function verbOf(kind: StageKind): string {
  return kind === "stage" ? "暂存" : "取消暂存";
}

function sideOf(kind: StageKind): OptimisticSide {
  return kind === "stage" ? "staged" : "unstaged";
}

function describePaths(paths: readonly string[]): string {
  if (paths.length === 1) return paths[0];
  return `${paths[0]} 等 ${paths.length} 个文件`;
}

export class StageQueue {
  /** 乐观显示：path → 入队时期望的最终侧；队列清空时整体撤下。 */
  optimistic = $state.raw<ReadonlyMap<string, OptimisticSide>>(new Map());
  /** 尚未完成的请求数（含正在执行的一项）。 */
  size = $state(0);
  /** 正在执行的请求说明（供状态栏 / 读屏播报）。 */
  current = $state<{ kind: StageKind; paths: string[] } | null>(null);

  #options: StageQueueOptions;
  #jobs: Job[] = [];
  /** 已出队、正在执行（或等待拆分重试）的请求数。 */
  #inflight = 0;
  #running = false;
  #seq = 0;
  /** 每条路径最近一次入队的请求 id：失败回滚只撤销「仍是最后一次点击」的乐观值。 */
  #latest = new Map<string, number>();
  #knownGeneration = 0;
  #epoch = 0;
  #round: StageQueueSettled = { done: [], failed: [], latest: null };
  #idleWaiters: (() => void)[] = [];
  /** 本队列推送、可能仍在显示的失败通知 dedupeKey；reset 时收起。 */
  #failureKeys = new Set<string>();

  constructor(options: StageQueueOptions) {
    this.#options = options;
  }

  /** 队列非空：外壳据此冻结改动列表、把写锁标为 stage。 */
  get busy(): boolean {
    return this.size > 0;
  }

  /** 这条路径的乐观侧；没有在途请求时为 undefined。 */
  sideOf(path: string): OptimisticSide | undefined {
    return this.optimistic.get(path);
  }

  stage(paths: readonly string[]): Promise<StageJobResult> {
    return this.enqueue("stage", paths);
  }

  unstage(paths: readonly string[]): Promise<StageJobResult> {
    return this.enqueue("unstage", paths);
  }

  /** 入队；返回该请求最终的结果（合并执行时与同批请求一起完成）。 */
  enqueue(kind: StageKind, paths: readonly string[]): Promise<StageJobResult> {
    const list = unique(paths);
    if (list.length === 0) {
      return Promise.resolve({ kind, paths: [], ok: true, dropped: false, snapshot: null, error: null });
    }
    return new Promise<StageJobResult>((resolve) => {
      const job: Job = { id: ++this.#seq, kind, paths: list, scope: this.#scope(), resolve };
      const next = new Map(this.optimistic);
      for (const path of list) {
        next.set(path, sideOf(kind));
        this.#latest.set(path, job.id);
      }
      this.optimistic = next;
      this.#jobs.push(job);
      this.#sync();
      if (!this.#running) void this.#drain();
    });
  }

  /** 队列清空后 resolve；空闲时立即 resolve。其他写操作用它排在暂存之后。 */
  whenIdle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  /**
   * 作废全部排队请求与乐观状态（切换仓库、关闭仓库）。正在执行的一项无法撤回，
   * 但它返回后不会再应用快照。
   */
  reset(): void {
    this.#epoch += 1;
    const pending = this.#jobs.splice(0);
    for (const job of pending) job.resolve({ kind: job.kind, paths: job.paths, ok: false, dropped: true, snapshot: null, error: null });
    this.#latest.clear();
    this.#knownGeneration = 0;
    this.#round = { done: [], failed: [], latest: null };
    this.optimistic = new Map();
    this.current = null;
    this.#dismissFailures();
    this.#sync();
  }

  #store(): ToastStore {
    return this.#options.toasts ?? defaultToasts;
  }

  /** 收起本队列推送的失败通知（其中的「重试」属于旧仓库）。 */
  #dismissFailures(): void {
    if (this.#failureKeys.size === 0) return;
    const store = this.#store();
    for (const key of this.#failureKeys) store.dismissKey(key);
    this.#failureKeys.clear();
  }

  #scope(): string | null {
    return this.#options.scope?.() ?? null;
  }

  /** size = 排队数 + 在途数；忙闲变化时通知外壳并唤醒 whenIdle。 */
  #sync(): void {
    const wasBusy = this.size > 0;
    this.size = this.#jobs.length + this.#inflight;
    const busy = this.size > 0;
    if (wasBusy !== busy) this.#options.onBusyChange?.(busy);
    if (!busy) {
      const waiters = this.#idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  #generation(): number {
    return Math.max(this.#options.generation(), this.#knownGeneration);
  }

  #noteGeneration(generation: number | undefined): void {
    if (generation === undefined || generation <= this.#knownGeneration) return;
    this.#knownGeneration = generation;
    this.#options.onGeneration?.(generation);
  }

  #maxBatchSize(): number {
    const raw = this.#options.maxBatchSize;
    return raw !== undefined && raw >= 1 ? Math.floor(raw) : MAX_STAGE_BATCH;
  }

  /** 出队：取队首，并按需合并紧随其后、同类且同归属、合并后不超过单批上限的请求。 */
  #take(): Job[] {
    const first = this.#jobs.shift();
    if (!first) return [];
    const batch = [first];
    const cap = this.#maxBatchSize();
    const merged = new Set(first.paths);
    while (
      this.#options.merge !== false &&
      this.#jobs.length > 0 &&
      this.#jobs[0].kind === first.kind &&
      this.#jobs[0].scope === first.scope
    ) {
      const next = this.#jobs[0];
      let projected = merged.size;
      for (const path of next.paths) if (!merged.has(path)) projected += 1;
      if (projected > cap) break;
      this.#jobs.shift();
      batch.push(next);
      for (const path of next.paths) merged.add(path);
    }
    this.#inflight += batch.length;
    return batch;
  }

  async #drain(): Promise<void> {
    this.#running = true;
    const epoch = this.#epoch;
    try {
      while (this.#jobs.length > 0 && epoch === this.#epoch) {
        const batch = this.#take();
        if (batch.length === 0) break;
        const kind = batch[0].kind;
        const paths = unique(batch.flatMap((job) => job.paths));
        const cap = this.#maxBatchSize();
        if (paths.length > cap) {
          await this.#executeChunked(batch, kind, paths, cap, epoch);
          continue;
        }
        const outcome = await this.#execute(kind, paths, batch[0].scope, epoch);
        if (!outcome.ok && !outcome.dropped && batch.length > 1 && epoch === this.#epoch) {
          // 合并调用失败：拆回原请求逐个执行，只有真正失败的那几项回滚。
          for (const job of batch) {
            const single = epoch === this.#epoch
              ? await this.#execute(kind, job.paths, job.scope, epoch)
              : { kind, paths: job.paths, ok: false, dropped: true, snapshot: null, error: null };
            this.#finish([job], single, epoch);
          }
          continue;
        }
        this.#finish(batch, outcome, epoch);
      }
    } finally {
      this.#running = false;
      if (epoch === this.#epoch) {
        this.#settle();
      } else if (this.#jobs.length > 0) {
        // reset 之后又有新请求入队：接着执行新一轮。
        void this.#drain();
      } else {
        this.current = null;
        this.#sync();
      }
    }
  }

  /**
   * 超过单批上限的大批量请求（例如「全选暂存」500+ 文件）：按 cap 分片串行执行，
   * 每片成功后立即推进 generation 与快照；若中途失败，已成功的前置分片保持落盘，
   * 只回滚并重试尚未完成的分片。
   */
  async #executeChunked(batch: Job[], kind: StageKind, paths: string[], cap: number, epoch: number): Promise<void> {
    const scope = batch[0].scope;
    let latest: StatusSnapshot | null = null;
    for (let offset = 0; offset < paths.length; offset += cap) {
      const chunk = paths.slice(offset, offset + cap);
      const part = epoch === this.#epoch
        ? await this.#execute(kind, chunk, scope, epoch)
        : { kind, paths: chunk, ok: false, dropped: true, snapshot: null, error: null };
      if (epoch !== this.#epoch || part.dropped) {
        this.#inflight = Math.max(0, this.#inflight - batch.length);
        if (epoch === this.#epoch) this.#rollbackPaths(batch, paths.slice(offset));
        for (const job of batch) job.resolve({ kind, paths: job.paths, ok: false, dropped: true, snapshot: latest, error: null });
        if (this.#jobs.length + this.#inflight > 0 || epoch !== this.#epoch) this.#sync();
        return;
      }
      if (part.ok && part.snapshot) {
        latest = part.snapshot;
        this.#round.latest = part.snapshot;
        for (const path of part.paths) if (!this.#round.done.includes(path)) this.#round.done.push(path);
        this.#options.onSnapshot(part.snapshot);
        continue;
      }
      const remaining = paths.slice(offset);
      this.#inflight = Math.max(0, this.#inflight - batch.length);
      this.#rollbackPaths(batch, remaining);
      if (part.error) {
        for (const path of remaining) this.#round.failed.push({ path, message: part.error.message });
        this.#notifyFailure(kind, remaining, part.error, scope);
      }
      for (const job of batch) job.resolve({ kind, paths: job.paths, ok: false, dropped: false, snapshot: latest, error: part.error });
      if (this.#jobs.length + this.#inflight > 0) this.#sync();
      return;
    }
    this.#inflight = Math.max(0, this.#inflight - batch.length);
    for (const job of batch) job.resolve({ kind, paths: job.paths, ok: true, dropped: false, snapshot: latest, error: null });
    if (this.#jobs.length + this.#inflight > 0) this.#sync();
  }

  async #execute(kind: StageKind, paths: string[], scope: string | null, epoch: number): Promise<StageJobResult> {
    if (scope !== this.#scope()) return { kind, paths, ok: false, dropped: true, snapshot: null, error: null };
    this.current = { kind, paths };
    const limit = this.#options.staleRetries ?? STAGE_STALE_RETRIES;
    let retries = 0;
    while (true) {
      try {
        const snapshot = await this.#options.run(kind, paths, this.#generation());
        if (epoch !== this.#epoch || scope !== this.#scope()) {
          return { kind, paths, ok: false, dropped: true, snapshot: null, error: null };
        }
        this.#noteGeneration(snapshot.generation);
        return { kind, paths, ok: true, dropped: false, snapshot, error: null };
      } catch (error) {
        if (epoch !== this.#epoch || scope !== this.#scope()) {
          return { kind, paths, ok: false, dropped: true, snapshot: null, error: null };
        }
        const failure = normalizeError(error);
        this.#noteGeneration(failure.generation);
        if (failure.code === "stale" && failure.generation !== undefined && retries < limit) {
          retries += 1;
          continue;
        }
        const message = failure.code === "stale" && retries > 0
          ? `仓库状态持续变化，重试 ${retries} 次后停止`
          : failure.message;
        return { kind, paths, ok: false, dropped: false, snapshot: null, error: { ...failure, message } };
      }
    }
  }

  #finish(batch: Job[], outcome: StageJobResult, epoch: number): void {
    this.#inflight = Math.max(0, this.#inflight - batch.length);
    if (epoch !== this.#epoch) {
      // 队列已被重置：这批请求的结果作废，乐观值已随 reset 撤下。
      for (const job of batch) job.resolve({ ...outcome, paths: job.paths, ok: false, dropped: true, snapshot: null });
      this.#sync();
      return;
    }
    if (outcome.ok && outcome.snapshot) {
      this.#round.latest = outcome.snapshot;
      for (const path of outcome.paths) if (!this.#round.done.includes(path)) this.#round.done.push(path);
      this.#options.onSnapshot(outcome.snapshot);
    } else if (!outcome.dropped && outcome.error) {
      this.#rollback(batch);
      for (const path of outcome.paths) this.#round.failed.push({ path, message: outcome.error.message });
      this.#notifyFailure(outcome.kind, outcome.paths, outcome.error, batch[0].scope);
    } else {
      this.#rollback(batch);
    }
    for (const job of batch) job.resolve({ ...outcome, paths: job.paths });
    // 最后一项完成时不在这里转为空闲：由 #settle 同时撤下乐观值，列表解冻与最终快照一次到位。
    if (this.#jobs.length + this.#inflight > 0) this.#sync();
  }

  /** 撤下仍属于这些请求（之后没有再次点击）的乐观值。 */
  #rollback(batch: Job[]): void {
    this.#rollbackPaths(batch, batch.flatMap((job) => job.paths));
  }

  /** 只撤下指定路径中仍属于这批请求的乐观值（分片中途失败时保留已成功前置分片）。 */
  #rollbackPaths(batch: Job[], paths: readonly string[]): void {
    const ids = new Set(batch.map((job) => job.id));
    const next = new Map(this.optimistic);
    let changed = false;
    for (const path of paths) {
      const latest = this.#latest.get(path);
      if (latest === undefined || !ids.has(latest)) continue;
      this.#latest.delete(path);
      changed = next.delete(path) || changed;
    }
    if (changed) this.optimistic = next;
  }

  #notifyFailure(kind: StageKind, paths: string[], failure: AppFailure, scope: string | null): void {
    const key = `stage-queue:${scope ?? ""}:${kind}:${paths.join("\u0000")}`;
    // 重试绑定失败请求所在的仓库：切换后不再入队，避免把同样的相对路径写进另一个仓库。
    const retry = (): boolean => {
      this.#failureKeys.delete(key);
      if (scope !== this.#scope()) {
        this.#store().push({
          tone: "warn",
          message: `已切换仓库，没有重试${verbOf(kind)}：${describePaths(paths)}`,
          detail: scope ? `这次失败发生在 ${scope}，请回到该仓库后重新操作。` : null,
          dedupeKey: `stage-queue-retry-dropped:${key}`,
        });
        return false;
      }
      void this.enqueue(kind, paths);
      return true;
    };
    if (this.#options.onFailure) {
      this.#options.onFailure(failure, kind, paths, retry);
      return;
    }
    this.#failureKeys.add(key);
    this.#store().push({
      tone: "error",
      message: `${verbOf(kind)}失败：${describePaths(paths)}，已恢复原来的勾选状态`,
      detail: failure.message,
      dedupeKey: key,
      actions: [{ label: "重试", primary: true, run: () => void retry() }],
    });
  }

  /** 队列清空：撤下全部乐观值并汇总本轮。 */
  #settle(): void {
    if (this.#jobs.length > 0) {
      void this.#drain();
      return;
    }
    const round = this.#round;
    this.#round = { done: [], failed: [], latest: null };
    this.#latest.clear();
    this.optimistic = new Map();
    this.current = null;
    this.#sync();
    if (round.done.length > 0 || round.failed.length > 0) this.#options.onSettled?.(round);
  }
}

/** 在乐观状态下，一行改动的复选框是否显示为已暂存。 */
export function optimisticChecked(side: "staged" | "unstaged", optimistic: OptimisticSide | undefined): boolean {
  if (optimistic === "staged") return true;
  if (optimistic === "unstaged") return false;
  return side === "staged";
}

/**
 * 写锁禁用态的延迟呈现：变为忙碌后超过 delay 才报告 true，恢复空闲立即报告 false。
 * 初始即忙碌时直接呈现（组件挂载时没有「闪一下」的问题）。
 */
export class DelayedFlag {
  value = $state(false);
  #timer: ReturnType<typeof setTimeout> | null = null;
  #target = false;
  readonly delay: number;

  constructor(initial: boolean, delay = WRITE_LOCK_DISPLAY_DELAY) {
    this.delay = delay;
    this.#target = initial;
    this.value = initial;
  }

  set(next: boolean): void {
    if (next === this.#target) return;
    this.#target = next;
    this.#clear();
    if (!next) {
      this.value = false;
      return;
    }
    if (this.delay <= 0) {
      this.value = true;
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#target) this.value = true;
    }, this.delay);
  }

  dispose(): void {
    this.#clear();
  }

  #clear(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
