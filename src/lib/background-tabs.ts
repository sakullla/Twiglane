import { isRemoteRepositoryKey } from "./remote-worktree";
import { tabKeyFor, type RepoTab, type RepoTabsStore } from "./repo-tabs.svelte";
import type { WorktreeOverview } from "./types";

// worktree_overview / tab_status_poll 的单次枚举预算。总览和后台标签使用相同的上限。
export const WORKTREE_GROUP_LIMIT = 64;
export const DEFAULT_BASE_POLL_MS = 30_000;
export const DEFAULT_MAX_POLL_MS = 120_000;
export const DEFAULT_BACKOFF_FACTOR = 2;

export type BackgroundTabsReader = (paths: string[], id: number) => Promise<WorktreeOverview>;

export interface BackgroundTabsOptions {
  /** 正常轮询间隔（毫秒），默认 30_000（30s）。 */
  baseIntervalMs?: number;
  /** 连续无变化退避上限（毫秒），默认 120_000（120s）。 */
  maxIntervalMs?: number;
  /** 退避倍率，默认 2（30s -> 60s -> 120s）。 */
  backoffFactor?: number;
}

interface Attempt {
  started: number;
  checked: number | null;
}

interface TabSnapshot {
  branch: string | null;
  detached: string | null;
  dirtyCount: number | null;
  conflictCount: number | null;
  ahead: number | null;
  behind: number | null;
  missing: boolean;
  note: string | null;
  linked: boolean;
  mainPath: string | null;
}

function captureStatus(tab: RepoTab): TabSnapshot {
  return {
    branch: tab.branch,
    detached: tab.detached,
    dirtyCount: tab.dirtyCount,
    conflictCount: tab.conflictCount,
    ahead: tab.ahead,
    behind: tab.behind,
    missing: tab.missing,
    note: tab.note,
    linked: tab.linked,
    mainPath: tab.mainPath,
  };
}

function statusChanged(before: TabSnapshot, after: RepoTab): boolean {
  return (
    before.branch !== after.branch ||
    before.detached !== after.detached ||
    before.dirtyCount !== after.dirtyCount ||
    before.conflictCount !== after.conflictCount ||
    before.ahead !== after.ahead ||
    before.behind !== after.behind ||
    before.missing !== after.missing ||
    before.note !== after.note ||
    before.linked !== after.linked ||
    before.mainPath !== after.mainPath
  );
}

/** 复用总览/轻量化轮询的本机读取。请求只拥有开始时的标签实例，不能认领同路径新开的标签。 */
export class BackgroundTabs {
  #attempts = new WeakMap<RepoTab, Attempt>();
  #polling = false;
  #nextPoll = 0;
  #generation = 0;
  #idlePolls = 0;
  #lastActiveKey: string | null;
  #tabs: RepoTabsStore;
  #read: BackgroundTabsReader;
  readonly #baseIntervalMs: number;
  readonly #maxIntervalMs: number;
  readonly #backoffFactor: number;

  constructor(tabs: RepoTabsStore, read: BackgroundTabsReader, options: BackgroundTabsOptions = {}) {
    this.#tabs = tabs;
    this.#read = read;
    this.#lastActiveKey = tabs.activeKey;
    const base = options.baseIntervalMs ?? DEFAULT_BASE_POLL_MS;
    this.#baseIntervalMs = Number.isFinite(base) && base > 0 ? Math.floor(base) : DEFAULT_BASE_POLL_MS;
    const max = options.maxIntervalMs ?? DEFAULT_MAX_POLL_MS;
    this.#maxIntervalMs = Number.isFinite(max) && max >= this.#baseIntervalMs
      ? Math.floor(max)
      : Math.max(this.#baseIntervalMs, DEFAULT_MAX_POLL_MS);
    const factor = options.backoffFactor ?? DEFAULT_BACKOFF_FACTOR;
    this.#backoffFactor = Number.isFinite(factor) && factor >= 1 ? factor : DEFAULT_BACKOFF_FACTOR;
  }

  /** 当前生效的轮询间隔（随连续无变化温和退避，上限 maxIntervalMs）。 */
  get intervalMs(): number {
    return Math.min(
      this.#maxIntervalMs,
      Math.round(this.#baseIntervalMs * (this.#backoffFactor ** this.#idlePolls)),
    );
  }

  /** 连续观测到零状态变化的完整后台轮询次数。 */
  get idlePolls(): number {
    return this.#idlePolls;
  }

  /** 允许外壳按需替换为轻量化本机轮询命令（如 tab_status_poll）。 */
  setReader(read: BackgroundTabsReader): void {
    this.#read = read;
  }

  /** 立即恢复正常轮询节拍（标签切换、手动刷新、批量同步或观测到状态变化时调用）。 */
  resetBackoff(): void {
    this.#idlePolls = 0;
    this.#nextPoll = 0;
  }

  invalidate(): void {
    this.#generation++;
    this.#lastActiveKey = this.#tabs.activeKey;
    this.resetBackoff();
  }

  #localTabs(): RepoTab[] {
    return this.#tabs.tabs.filter((tab) => tab.key !== this.#tabs.activeKey && !tab.remote && !isRemoteRepositoryKey(tab.key));
  }

  async #runReadLocal(paths: string[], id: number, outcome?: { changed: boolean }): Promise<WorktreeOverview> {
    const keys = new Set(paths.map(tabKeyFor));
    if ([...keys].some(isRemoteRepositoryKey)) throw new Error("后台刷新仅支持本机仓库");
    const generation = this.#generation;
    const started = Date.now();
    const selected = new Map<RepoTab, Attempt>();
    for (const tab of this.#localTabs()) {
      if (!keys.has(tab.key)) continue;
      const attempt = { started, checked: tab.checkedAtMs };
      selected.set(tab, attempt);
      this.#attempts.set(tab, attempt);
    }
    let result: WorktreeOverview | undefined;
    try {
      result = await this.#read(paths, id);
      return result;
    } finally {
      if (selected.size && generation === this.#generation) {
        const requested = new Set<RepoTab>();
        const before = new Map<RepoTab, TabSnapshot>();
        for (const [tab, attempt] of selected) {
          if (this.#attempts.get(tab) === attempt && tab.checkedAtMs === attempt.checked) {
            requested.add(tab);
            before.set(tab, captureStatus(tab));
          }
        }
        if (requested.size) {
          this.#tabs.updateFromWorktreeItems(result?.items ?? [], { requested });
          let changed = false;
          for (const [tab, snapshot] of before) {
            if (statusChanged(snapshot, tab)) {
              changed = true;
              break;
            }
          }
          if (outcome) outcome.changed = changed;
          if (changed) this.#idlePolls = 0;
        }
      }
    }
  }

  readLocal: BackgroundTabsReader = async (paths, id) => {
    const keys = new Set(paths.map(tabKeyFor));
    if ([...keys].some(isRemoteRepositoryKey)) throw new Error("后台刷新仅支持本机仓库");
    this.#lastActiveKey = this.#tabs.activeKey;
    this.resetBackoff();
    return this.#runReadLocal(paths, id);
  };

  async poll(nextId: () => number): Promise<void> {
    if (this.#tabs.activeKey !== this.#lastActiveKey) {
      this.#lastActiveKey = this.#tabs.activeKey;
      this.resetBackoff();
    }
    const now = Date.now();
    if (this.#polling || now < this.#nextPoll) return;
    const interval = this.intervalMs;
    // 未读优先，随后按最近一次尝试轮转。即使整批失败，后面的标签也照常获得读取机会。
    const last = (tab: RepoTab) => this.#attempts.get(tab)?.started ?? -Infinity;
    const eligible = this.#localTabs()
      .filter((tab) => now - last(tab) >= interval)
      .sort((a, b) => last(a) - last(b));
    const paths = eligible.slice(0, WORKTREE_GROUP_LIMIT).map((tab) => tab.path);
    if (!paths.length) return;
    const generation = this.#generation;
    const outcome = { changed: false };
    this.#polling = true;
    this.#nextPoll = now + interval;
    try {
      await this.#runReadLocal(paths, nextId(), outcome);
    } catch {
      // 读取失败由相应标签就地显示，不打断当前仓库工作。
    } finally {
      this.#polling = false;
      if (generation === this.#generation) {
        if (outcome.changed) {
          this.#idlePolls = 0;
        } else if (eligible.length <= WORKTREE_GROUP_LIMIT && this.intervalMs < this.#maxIntervalMs) {
          this.#idlePolls += 1;
        }
        this.#nextPoll = now + this.intervalMs;
      }
    }
  }
}
