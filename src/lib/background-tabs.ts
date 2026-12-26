import { isRemoteRepositoryKey } from "./remote-worktree";
import { tabKeyFor, type RepoTab, type RepoTabsStore } from "./repo-tabs.svelte";
import type { WorktreeOverview } from "./types";

// worktree_overview 的单次枚举预算。总览和后台标签使用相同的上限。
export const WORKTREE_GROUP_LIMIT = 64;
const MIN_POLL_MS = 15_000;

type ReadLocal = (paths: string[], id: number) => Promise<WorktreeOverview>;
interface Attempt {
  started: number;
  checked: number | null;
}

/** 复用总览的本机读取。请求只拥有开始时的标签实例，不能认领同路径新开的标签。 */
export class BackgroundTabs {
  #attempts = new WeakMap<RepoTab, Attempt>();
  #polling = false;
  #nextPoll = 0;
  #generation = 0;
  #tabs: RepoTabsStore;
  #read: ReadLocal;

  constructor(tabs: RepoTabsStore, read: ReadLocal) {
    this.#tabs = tabs;
    this.#read = read;
  }

  invalidate() {
    this.#generation++;
  }

  #localTabs() {
    return this.#tabs.tabs.filter((tab) => tab.key !== this.#tabs.activeKey && !tab.remote && !isRemoteRepositoryKey(tab.key));
  }

  readLocal: ReadLocal = async (paths, id) => {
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
        for (const [tab, attempt] of selected) {
          if (this.#attempts.get(tab) === attempt && tab.checkedAtMs === attempt.checked) requested.add(tab);
        }
        if (requested.size) this.#tabs.updateFromWorktreeItems(result?.items ?? [], { requested });
      }
    }
  };

  async poll(nextId: () => number) {
    const now = Date.now();
    if (this.#polling || now < this.#nextPoll) return;
    // 未读优先，随后按最近一次尝试轮转。即使整批失败，后面的标签也照常获得读取机会。
    const last = (tab: RepoTab) => this.#attempts.get(tab)?.started ?? -Infinity;
    const paths = this.#localTabs()
      .filter((tab) => now - last(tab) >= MIN_POLL_MS)
      .sort((a, b) => last(a) - last(b))
      .slice(0, WORKTREE_GROUP_LIMIT)
      .map((tab) => tab.path);
    if (!paths.length) return;
    this.#polling = true;
    this.#nextPoll = now + MIN_POLL_MS;
    try {
      await this.readLocal(paths, nextId());
    } catch {
      // 读取失败由相应标签就地显示，不打断当前仓库工作。
    } finally {
      this.#polling = false;
    }
  }
}
