import { LatestReadQueue } from "./latest-read";
import type { BranchListing, StashRecord, TagRecord, WorktreeItem } from "./types";

export type SidebarSource = "branches" | "tags" | "worktrees" | "stashes";
export type ReadPhase = "idle" | "loading" | "ready" | "failed";
export type SidebarPhases = Partial<Record<SidebarSource, ReadPhase>>;

/** epoch 代表一次打开。即使 A → B → A 的路径和代次恰好相同，也不共用在途响应。 */
export interface ObjectScope {
  repo: string;
  epoch: number;
  generation: number;
}

interface ReadState<T> {
  scope: ObjectScope;
  phase: ReadPhase;
  value: T | null;
}

function sameSession(a: ObjectScope, b: ObjectScope) {
  return a.repo === b.repo && a.epoch === b.epoch;
}

/**
 * 只读清单各自排队、分别完成。刷新失败保留同一次打开的上次结果，禁止旧仓库
 * 或旧代次的响应修改当前清单。这里不接收 Git 快照，也不推进写入代次。
 */
export class ObjectList<T> {
  #state = $state.raw<ReadState<T> | null>(null);
  #queue = new LatestReadQueue();
  #sequence = 0;

  view(scope: ObjectScope | null) {
    if (!scope || !this.#state || !sameSession(this.#state.scope, scope)) return null;
    return this.#state;
  }

  async load(scope: ObjectScope, read: () => Promise<T>, isCurrent: () => boolean) {
    const previous = this.view(scope);
    if (previous?.phase === "loading" && previous.scope.generation === scope.generation) return;
    const sequence = ++this.#sequence;
    const value = previous?.value ?? null;
    this.#state = { scope, phase: "loading", value };
    try {
      const result = await this.#queue.run(read);
      if (sequence !== this.#sequence || !isCurrent()) return;
      if (result == null) throw new Error("未返回对象清单");
      this.#state = { scope, phase: "ready", value: result };
      return result;
    } catch {
      if (sequence === this.#sequence && isCurrent()) this.#state = { scope, phase: "failed", value };
    } finally {
      if (sequence === this.#sequence && this.#state?.phase === "loading") this.#state = null;
    }
  }

  reset() {
    this.#sequence += 1;
    this.#queue.cancelPending();
    this.#state = null;
  }
}

export function createWorkbenchObjects() {
  const branches = new ObjectList<BranchListing>();
  const tags = new ObjectList<TagRecord[]>();
  const worktrees = new ObjectList<WorktreeItem[]>();
  const legacyStashes = new ObjectList<StashRecord[]>();

  return {
    branches,
    tags,
    worktrees,
    legacyStashes,
    reset() {
      for (const list of [branches, tags, worktrees, legacyStashes]) list.reset();
    },
  };
}
