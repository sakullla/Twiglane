import { api } from "./api";
import { normalizeError } from "./errors";
import type { BranchState } from "./types";

/* ------------------------------------------------------------------ *
 * R3 本地分支安全批量清理执行器（纯逻辑，对标 tag-batch.ts）。
 *
 * - 按所选本地分支逐个串行调用 `api.deleteBranch(repo, name, false, generation, nextId())`：
 *   硬编码 `force = false`（绝不静默升级 `-D`，绝不删除远程分支）；
 * - 每步成功推进 `generation` 并通过 `onState` 同步最新 `BranchState`；
 * - 遇到 `branch_unmerged` 明确映射为「分支含未合入提交，未强制删除」；
 * - 支持执行期取消（当前步结束后停止，剩余分支标为 cancelled）；
 * - 支持失败项单独重试（同样严格 `force = false`）。
 * ------------------------------------------------------------------ */

export const BRANCH_UNMERGED_SAFE_MESSAGE = "分支含未合入提交，未强制删除";

export type BranchCleanupStatus = "ok" | "failed" | "cancelled";

export interface BranchCleanupResult {
  name: string;
  status: BranchCleanupStatus;
  /** 失败或取消说明。 */
  reason?: string;
  /** 归一化错误码（仅失败时存在）。 */
  code?: string;
}

export interface BranchCleanupSummary {
  ok: number;
  failed: number;
  cancelled: number;
}

/** 严格限制 confirmUnmerged 恒为 false，编译期与运行期双保险防误升级强删。 */
export type BranchCleanupDeleteFn = (
  repoPath: string,
  name: string,
  confirmUnmerged: false,
  generation: number,
  requestId: number,
) => Promise<BranchState>;

export interface BranchCleanupOptions {
  repoPath: string;
  names: readonly string[];
  generation: number;
  nextRequestId: () => number;
  /** 默认调用 `api.deleteBranch`，测试或调用方可注入替身，始终以 `confirmUnmerged = false` 调用。 */
  deleteBranch?: BranchCleanupDeleteFn;
  /** 每删除一条分支并拿到新 `BranchState` 后的回调。 */
  onState?: (state: BranchState) => void;
}

export type BranchCleanupOutcome =
  | { kind: "done"; generation: number; lastState: BranchState | null; results: BranchCleanupResult[] }
  | { kind: "cancelled"; generation: number; lastState: BranchState | null; results: BranchCleanupResult[] };

export interface BranchCleanupRetryOptions {
  repoPath: string;
  name: string;
  generation: number;
  nextRequestId: () => number;
  deleteBranch?: BranchCleanupDeleteFn;
  onState?: (state: BranchState) => void;
}

export interface BranchCleanupRetryOutcome {
  result: BranchCleanupResult;
  generation: number;
  state: BranchState | null;
}

const defaultDeleteBranch: BranchCleanupDeleteFn = (repoPath, name, confirmUnmerged, generation, requestId) =>
  api.deleteBranch(repoPath, name, confirmUnmerged, generation, requestId);

/** 归一化单条删除失败：未合并拦截给出固定安全说明，其余保留后端真实错误。 */
export function formatBranchCleanupFailure(error: unknown): { code: string; reason: string; generation?: number } {
  const failure = normalizeError(error);
  const reason = failure.code === "branch_unmerged" ? BRANCH_UNMERGED_SAFE_MESSAGE : failure.message;
  return {
    code: failure.code,
    reason,
    ...(typeof failure.generation === "number" ? { generation: failure.generation } : {}),
  };
}

function dedupeNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * 串行安全清理本地分支执行器。
 */
export class BranchCleanupRunner {
  readonly total: number;
  readonly results: BranchCleanupResult[] = [];

  readonly #repoPath: string;
  readonly #queue: string[];
  readonly #nextRequestId: () => number;
  readonly #deleteBranch: BranchCleanupDeleteFn;
  readonly #onState?: (state: BranchState) => void;
  #generation: number;
  #lastState: BranchState | null = null;
  #cancelRequested = false;
  #running = false;

  constructor(options: BranchCleanupOptions) {
    const names = dedupeNames(options.names);
    this.total = names.length;
    this.#repoPath = options.repoPath;
    this.#queue = names;
    this.#generation = options.generation;
    this.#nextRequestId = options.nextRequestId;
    this.#deleteBranch = options.deleteBranch ?? defaultDeleteBranch;
    this.#onState = options.onState;
  }

  get done(): number {
    return this.results.length;
  }

  get pending(): string[] {
    return [...this.#queue];
  }

  get isRunning(): boolean {
    return this.#running;
  }

  get cancelled(): boolean {
    return this.#cancelRequested;
  }

  get generation(): number {
    return this.#generation;
  }

  get lastState(): BranchState | null {
    return this.#lastState;
  }

  /** 请求取消：当前正在删除的分支完成后停止，剩余分支标为 cancelled。 */
  cancel(): void {
    this.#cancelRequested = true;
  }

  async run(
    onProgress?: (done: number, total: number, currentName: string | null) => void,
  ): Promise<BranchCleanupOutcome> {
    if (this.#running) {
      return {
        kind: this.#cancelRequested ? "cancelled" : "done",
        generation: this.#generation,
        lastState: this.#lastState,
        results: [...this.results],
      };
    }
    this.#running = true;
    try {
      onProgress?.(this.done, this.total, null);
      while (this.#queue.length > 0) {
        if (this.#cancelRequested) {
          for (const rest of this.#queue) {
            this.results.push({ name: rest, status: "cancelled", reason: "已取消" });
          }
          this.#queue.length = 0;
          onProgress?.(this.done, this.total, null);
          return {
            kind: "cancelled",
            generation: this.#generation,
            lastState: this.#lastState,
            results: [...this.results],
          };
        }

        const name = this.#queue.shift()!;
        onProgress?.(this.done, this.total, name);
        try {
          const state = await this.#deleteBranch(
            this.#repoPath,
            name,
            false,
            this.#generation,
            this.#nextRequestId(),
          );
          this.#generation = state.generation;
          this.#lastState = state;
          this.#onState?.(state);
          this.results.push({ name, status: "ok" });
        } catch (error) {
          const formatted = formatBranchCleanupFailure(error);
          if (typeof formatted.generation === "number" && formatted.generation > this.#generation) {
            this.#generation = formatted.generation;
          }
          this.results.push({
            name,
            status: "failed",
            code: formatted.code,
            reason: formatted.reason,
          });
        }
        onProgress?.(this.done, this.total, null);
      }

      const wasCancelled = this.results.some((item) => item.status === "cancelled");
      return {
        kind: wasCancelled ? "cancelled" : "done",
        generation: this.#generation,
        lastState: this.#lastState,
        results: [...this.results],
      };
    } finally {
      this.#running = false;
    }
  }

  /** 对结果中指定的失败项（或已取消项）执行单条安全重试，原地替换结果并推进 generation。 */
  async retryItem(name: string): Promise<BranchCleanupResult> {
    const outcome = await retryBranchCleanupItem({
      repoPath: this.#repoPath,
      name,
      generation: this.#generation,
      nextRequestId: this.#nextRequestId,
      deleteBranch: this.#deleteBranch,
      onState: (state) => {
        this.#lastState = state;
        this.#onState?.(state);
      },
    });
    this.#generation = outcome.generation;
    if (outcome.state) this.#lastState = outcome.state;
    const index = this.results.findIndex((item) => item.name === name);
    if (index >= 0) this.results[index] = outcome.result;
    else this.results.push(outcome.result);
    return outcome.result;
  }
}

/** 单条失败分支的安全重试（同样强制 `force = false`）。 */
export async function retryBranchCleanupItem(
  options: BranchCleanupRetryOptions,
): Promise<BranchCleanupRetryOutcome> {
  const deleteBranch = options.deleteBranch ?? defaultDeleteBranch;
  try {
    const state = await deleteBranch(
      options.repoPath,
      options.name,
      false,
      options.generation,
      options.nextRequestId(),
    );
    options.onState?.(state);
    return {
      result: { name: options.name, status: "ok" },
      generation: state.generation,
      state,
    };
  } catch (error) {
    const formatted = formatBranchCleanupFailure(error);
    const nextGen =
      typeof formatted.generation === "number" && formatted.generation > options.generation
        ? formatted.generation
        : options.generation;
    return {
      result: {
        name: options.name,
        status: "failed",
        code: formatted.code,
        reason: formatted.reason,
      },
      generation: nextGen,
      state: null,
    };
  }
}

export function summarizeBranchCleanup(results: readonly BranchCleanupResult[]): BranchCleanupSummary {
  const summary: BranchCleanupSummary = { ok: 0, failed: 0, cancelled: 0 };
  for (const item of results) {
    if (item.status === "ok") summary.ok += 1;
    else if (item.status === "failed") summary.failed += 1;
    else summary.cancelled += 1;
  }
  return summary;
}

/** 用单条重试结果替换列表中对应分支的原记录。 */
export function replaceBranchCleanupResult(
  results: readonly BranchCleanupResult[],
  next: BranchCleanupResult,
): BranchCleanupResult[] {
  return results.map((item) => (item.name === next.name ? next : item));
}
