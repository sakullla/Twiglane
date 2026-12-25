import { baseName, normalizeRepoPath, pathDivergence, repeatedNames } from "./recent";
import { isRemoteRepositoryKey, repositoryBaseName } from "./remote-worktree";
import type { RecentRepo, RepoHead, StatusSnapshot, WorkspaceView, WorktreeItem } from "./types";

export const OPEN_TABS_STORAGE_KEY = "twiglane.openTabs";
export const CLOSED_TABS_LIMIT = 20;

export interface RepoTabStatus {
  branch?: string | null;
  detached?: string | null;
  dirtyCount?: number | null;
  conflictCount?: number | null;
  ahead?: number | null;
  behind?: number | null;
  missing?: boolean;
  checkedAtMs?: number | null;
  note?: string | null;
}

export interface RepoTabViewState {
  view: WorkspaceView;
  scrollTop: number;
  selectedPath: string | null;
  selectedSide: "staged" | "unstaged" | null;
}

export interface RepoTab {
  /** 规范化唯一标识：本地为 checkoutKey，远端为稳定的 ssh://hostId/path 键。 */
  key: string;
  /** 传给 api.openRepo / 后端命令的原始仓库路径或远端键。 */
  path: string;
  name: string;
  remote: boolean;
  /** 仅驻留内存用于展示，绝不写入 localStorage。 */
  host: string | null;
  /** 仅驻留内存用于展示，绝不写入 localStorage。 */
  remotePath: string | null;
  linked: boolean;
  mainPath: string | null;
  branch: string | null;
  detached: string | null;
  dirtyCount: number | null;
  conflictCount: number | null;
  ahead: number | null;
  behind: number | null;
  missing: boolean;
  checkedAtMs: number | null;
  note: string | null;
  hasUnsavedEdits: boolean;
  hasActiveTerminal: boolean;
  viewState: RepoTabViewState;
}

export interface ClosedRepoTab {
  path: string;
  name: string;
  remote: boolean;
  host: string | null;
  remotePath: string | null;
  linked: boolean;
  mainPath: string | null;
  index: number;
  closedAtMs: number;
}

export interface OpenTabInput {
  path: string;
  name?: string;
  host?: string | null;
  remotePath?: string | null;
  linked?: boolean;
  mainPath?: string | null;
  status?: RepoTabStatus;
}

export interface CloseTabResult {
  closed: RepoTab | null;
  nextActive: RepoTab | null;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** 计算标签去重键：SSH 远端键原样保真，本机路径按平台规则归一化。 */
export function tabKeyFor(path: string): string {
  const trimmed = path.trim();
  return isRemoteRepositoryKey(trimmed) ? trimmed : normalizeRepoPath(trimmed);
}

/** 仅允许持久化本机路径或不含凭据/主机地址的稳定 ssh://hostId/... 仓库键。 */
export function isSafePersistedTabPath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(trimmed)) return false;
  if (trimmed.includes("://")) {
    return isRemoteRepositoryKey(trimmed) && !trimmed.includes("@");
  }
  return true;
}

function defaultViewState(): RepoTabViewState {
  return {
    view: "changes",
    scrollTop: 0,
    selectedPath: null,
    selectedSide: null,
  };
}

function inferTabName(path: string, remotePath?: string | null, explicit?: string): string {
  const clean = explicit?.trim();
  if (clean) return clean;
  if (remotePath?.trim()) return baseName(remotePath.trim()) || remotePath.trim();
  if (isRemoteRepositoryKey(path)) return repositoryBaseName(path);
  return baseName(path) || path;
}

function assignDivergenceClues(group: readonly RepoTab[], target: Map<string, string>): void {
  if (group.length < 2) return;
  const displayPaths = group.map((tab) => tab.remotePath ?? tab.path);
  const diff = pathDivergence(displayPaths);
  const byClue = new Map<string, RepoTab[]>();

  for (let index = 0; index < group.length; index += 1) {
    const tab = group[index];
    const part = diff.get(displayPaths[index]);
    const clue = part?.diverge || (tab.remote && tab.host ? tab.host : "");
    if (!clue) continue;
    target.set(tab.key, clue);
    let bucket = byClue.get(clue);
    if (!bucket) {
      bucket = [];
      byClue.set(clue, bucket);
    }
    bucket.push(tab);
  }

  // 若仍有多个标签落到同一差异段（如 /work/alpha/app、/work/beta/app 与 /other/app），
  // 对冲突子组继续细分，直到各标签拿到真正可区分彼此的路径段。
  for (const subgroup of byClue.values()) {
    if (subgroup.length > 1 && subgroup.length < group.length) {
      assignDivergenceClues(subgroup, target);
    }
  }
}

/**
 * 为同名仓库与附属工作树计算精简辨识线索（R3）：
 * - 同名标签优先在本机/远端各自集合内提取路径公共前缀后的差异段；
 * - 附属工作树标注 worktree / 分支线索，不把整条长路径挤进窄标签。
 */
export function tabDisplayHints(tabs: readonly RepoTab[]): Map<string, string> {
  const hints = new Map<string, string>();
  const duplicates = repeatedNames(tabs);
  const byName = new Map<string, RepoTab[]>();
  for (const tab of tabs) {
    if (!duplicates.has(tab.name)) continue;
    let group = byName.get(tab.name);
    if (!group) {
      group = [];
      byName.set(tab.name, group);
    }
    group.push(tab);
  }

  const divergenceByKey = new Map<string, string>();
  for (const group of byName.values()) {
    const localTabs = group.filter((tab) => !tab.remote);
    const remoteTabs = group.filter((tab) => tab.remote);
    if (localTabs.length >= 2) {
      assignDivergenceClues(localTabs, divergenceByKey);
    } else if (localTabs.length === 1 && remoteTabs.length > 0) {
      divergenceByKey.set(localTabs[0].key, "本机");
    }
    if (remoteTabs.length >= 2) {
      assignDivergenceClues(remoteTabs, divergenceByKey);
    }
  }

  for (const tab of tabs) {
    const parts: string[] = [];
    if (tab.linked) {
      parts.push(tab.branch ? `worktree · ${tab.branch}` : "worktree");
    }
    const diffClue = divergenceByKey.get(tab.key);
    if (diffClue && !parts.some((item) => item.includes(diffClue))) {
      parts.push(diffClue);
    } else if (tab.remote && tab.host && duplicates.has(tab.name)) {
      parts.push(tab.host);
    }
    if (parts.length > 0) hints.set(tab.key, parts.join(" · "));
  }
  return hints;
}

export class RepoTabsStore {
  #storage: StorageLike | null;
  #tabs = $state<RepoTab[]>([]);
  #activeKey = $state<string | null>(null);
  #overviewActive = $state(false);
  #closedStack = $state<ClosedRepoTab[]>([]);

  constructor(storage: StorageLike | null = defaultStorage()) {
    this.#storage = storage;
  }

  get tabs(): RepoTab[] {
    return this.#tabs;
  }

  get activeKey(): string | null {
    return this.#activeKey;
  }

  get activeTab(): RepoTab | null {
    if (!this.#activeKey) return null;
    return this.#tabs.find((tab) => tab.key === this.#activeKey) ?? null;
  }

  get activePath(): string | null {
    return this.activeTab?.path ?? null;
  }

  get overviewActive(): boolean {
    return this.#overviewActive;
  }

  get closedStack(): ClosedRepoTab[] {
    return this.#closedStack;
  }

  get canReopenClosed(): boolean {
    return this.#closedStack.length > 0;
  }

  get dirtyTabs(): RepoTab[] {
    return this.#tabs.filter((tab) => tab.hasUnsavedEdits);
  }

  get backgroundDirtyTabs(): RepoTab[] {
    return this.#tabs.filter((tab) => tab.hasUnsavedEdits && tab.key !== this.#activeKey);
  }

  #persist(): void {
    if (!this.#storage) return;
    try {
      const paths = this.#tabs.map((tab) => tab.path).filter(isSafePersistedTabPath);
      this.#storage.setItem(OPEN_TABS_STORAGE_KEY, JSON.stringify(paths));
    } catch {
      // 忽略私密模式或配额限制引起的存储写入失败，保持内存状态一致。
    }
  }

  findTab(pathOrKey: string): RepoTab | null {
    const key = tabKeyFor(pathOrKey);
    return this.#tabs.find((tab) => tab.key === key) ?? null;
  }

  openTab(input: OpenTabInput, options: { activate?: boolean } = {}): RepoTab {
    const activate = options.activate !== false;
    const key = tabKeyFor(input.path);
    const remote = isRemoteRepositoryKey(input.path) || Boolean(input.host || input.remotePath);
    const existing = this.#tabs.find((tab) => tab.key === key);

    // 若重新打开了最近关闭列表中的同一仓库，从恢复栈中去重移除。
    this.#closedStack = this.#closedStack.filter((item) => tabKeyFor(item.path) !== key);

    if (existing) {
      if (input.name?.trim()) existing.name = input.name.trim();
      if (input.host !== undefined) existing.host = input.host;
      if (input.remotePath !== undefined) existing.remotePath = input.remotePath;
      if (input.linked !== undefined) existing.linked = input.linked;
      if (input.mainPath !== undefined) existing.mainPath = input.mainPath;
      if (input.status) this.#applyStatus(existing, input.status);
      if (activate) {
        this.#activeKey = existing.key;
        this.#overviewActive = false;
      }
      this.#persist();
      return existing;
    }

    const tab: RepoTab = {
      key,
      path: input.path,
      name: inferTabName(input.path, input.remotePath, input.name),
      remote,
      host: input.host ?? null,
      remotePath: input.remotePath ?? null,
      linked: Boolean(input.linked),
      mainPath: input.mainPath ?? null,
      branch: input.status?.branch ?? null,
      detached: input.status?.detached ?? null,
      dirtyCount: input.status?.dirtyCount ?? null,
      conflictCount: input.status?.conflictCount ?? null,
      ahead: input.status?.ahead ?? null,
      behind: input.status?.behind ?? null,
      missing: input.status?.missing ?? false,
      checkedAtMs: input.status?.checkedAtMs ?? null,
      note: input.status?.note ?? null,
      hasUnsavedEdits: false,
      hasActiveTerminal: false,
      viewState: defaultViewState(),
    };

    this.#tabs = [...this.#tabs, tab];
    if (activate || this.#activeKey === null) {
      this.#activeKey = tab.key;
      if (activate) this.#overviewActive = false;
    }
    this.#persist();
    return tab;
  }

  activateTab(pathOrKey: string): RepoTab | null {
    const tab = this.findTab(pathOrKey);
    if (!tab) return null;
    this.#activeKey = tab.key;
    this.#overviewActive = false;
    return tab;
  }

  /** `Alt+1..9` 快捷切签：1–8 对应前 8 个标签，9 在标签超过 9 个时跳到最后一个标签。 */
  activateByShortcut(digit: number): RepoTab | null {
    if (!Number.isInteger(digit) || digit < 1 || digit > 9 || this.#tabs.length === 0) return null;
    const index = digit === 9 && this.#tabs.length > 9 ? this.#tabs.length - 1 : digit - 1;
    const target = this.#tabs[index];
    if (!target) return null;
    this.#activeKey = target.key;
    this.#overviewActive = false;
    return target;
  }

  activateRelative(delta: 1 | -1): RepoTab | null {
    if (this.#tabs.length === 0) return null;
    const currentIndex = this.#activeKey ? this.#tabs.findIndex((tab) => tab.key === this.#activeKey) : -1;
    const nextIndex =
      currentIndex < 0
        ? delta === 1
          ? 0
          : this.#tabs.length - 1
        : (currentIndex + delta + this.#tabs.length) % this.#tabs.length;
    const target = this.#tabs[nextIndex];
    if (!target) return null;
    this.#activeKey = target.key;
    this.#overviewActive = false;
    return target;
  }

  openOverview(): void {
    this.#overviewActive = true;
  }

  closeOverview(): void {
    this.#overviewActive = false;
  }

  closeTab(pathOrKey: string): CloseTabResult {
    const key = tabKeyFor(pathOrKey);
    const index = this.#tabs.findIndex((tab) => tab.key === key);
    if (index < 0) return { closed: null, nextActive: this.activeTab };

    const [closed] = this.#tabs.splice(index, 1);
    this.#tabs = [...this.#tabs];

    const record: ClosedRepoTab = {
      path: closed.path,
      name: closed.name,
      remote: closed.remote,
      host: closed.host,
      remotePath: closed.remotePath,
      linked: closed.linked,
      mainPath: closed.mainPath,
      index,
      closedAtMs: Date.now(),
    };
    this.#closedStack = [
      record,
      ...this.#closedStack.filter((item) => tabKeyFor(item.path) !== closed.key),
    ].slice(0, CLOSED_TABS_LIMIT);

    if (this.#activeKey === closed.key) {
      const replacement = this.#tabs[index] ?? this.#tabs[index - 1] ?? null;
      this.#activeKey = replacement?.key ?? null;
    }

    this.#persist();
    return { closed, nextActive: this.activeTab };
  }

  closeOtherTabs(keepPathOrKey: string): RepoTab[] {
    const keepKey = tabKeyFor(keepPathOrKey);
    const target = this.#tabs.find((tab) => tab.key === keepKey);
    if (!target) return [];
    const removed = this.#tabs.filter((tab) => tab.key !== keepKey);
    for (let index = removed.length - 1; index >= 0; index -= 1) {
      const item = removed[index];
      this.#closedStack = [
        {
          path: item.path,
          name: item.name,
          remote: item.remote,
          host: item.host,
          remotePath: item.remotePath,
          linked: item.linked,
          mainPath: item.mainPath,
          index,
          closedAtMs: Date.now(),
        },
        ...this.#closedStack.filter((entry) => tabKeyFor(entry.path) !== item.key),
      ].slice(0, CLOSED_TABS_LIMIT);
    }
    this.#tabs = [target];
    this.#activeKey = target.key;
    this.#overviewActive = false;
    this.#persist();
    return removed;
  }

  reopenLastClosed(): RepoTab | null {
    const [latest, ...rest] = this.#closedStack;
    if (!latest) return null;
    this.#closedStack = rest;
    const key = tabKeyFor(latest.path);
    const existing = this.#tabs.find((tab) => tab.key === key);
    if (existing) {
      this.#activeKey = existing.key;
      this.#overviewActive = false;
      return existing;
    }
    const restored: RepoTab = {
      key,
      path: latest.path,
      name: latest.name,
      remote: latest.remote,
      host: latest.host,
      remotePath: latest.remotePath,
      linked: latest.linked,
      mainPath: latest.mainPath,
      branch: null,
      detached: null,
      dirtyCount: null,
      conflictCount: null,
      ahead: null,
      behind: null,
      missing: false,
      checkedAtMs: null,
      note: null,
      hasUnsavedEdits: false,
      hasActiveTerminal: false,
      viewState: defaultViewState(),
    };
    const insertAt = Math.min(Math.max(0, latest.index), this.#tabs.length);
    const next = [...this.#tabs];
    next.splice(insertAt, 0, restored);
    this.#tabs = next;
    this.#activeKey = restored.key;
    this.#overviewActive = false;
    this.#persist();
    return restored;
  }

  #applyStatus(tab: RepoTab, status: RepoTabStatus): void {
    if (status.branch !== undefined) tab.branch = status.branch;
    if (status.detached !== undefined) tab.detached = status.detached;
    if (status.dirtyCount !== undefined) tab.dirtyCount = status.dirtyCount;
    if (status.conflictCount !== undefined) tab.conflictCount = status.conflictCount;
    if (status.ahead !== undefined) tab.ahead = status.ahead;
    if (status.behind !== undefined) tab.behind = status.behind;
    if (status.missing !== undefined) tab.missing = status.missing;
    if (status.checkedAtMs !== undefined) tab.checkedAtMs = status.checkedAtMs;
    if (status.note !== undefined) tab.note = status.note;
  }

  /** 从活动仓库的 StatusSnapshot 同步标签状态，不触发额外 I/O。 */
  updateFromSnapshot(
    path: string,
    snapshot: StatusSnapshot,
    meta?: { name?: string; host?: string | null; remotePath?: string | null; linked?: boolean; mainPath?: string | null },
  ): void {
    const tab = this.findTab(path);
    if (!tab) return;
    if (meta?.name?.trim()) tab.name = meta.name.trim();
    if (meta?.host !== undefined) tab.host = meta.host;
    if (meta?.remotePath !== undefined) tab.remotePath = meta.remotePath;
    if (meta?.linked !== undefined) tab.linked = meta.linked;
    if (meta?.mainPath !== undefined) tab.mainPath = meta.mainPath;
    const conflictCount = snapshot.files.reduce((sum, file) => sum + (file.unmerged ? 1 : 0), 0);
    this.#applyStatus(tab, {
      branch: snapshot.branch.name,
      detached: snapshot.branch.detached ? snapshot.branch.headOid : null,
      dirtyCount: snapshot.files.length,
      conflictCount,
      ahead: snapshot.branch.ahead,
      behind: snapshot.branch.behind,
      missing: false,
      checkedAtMs: Date.now(),
      note: null,
    });
  }

  /**
   * 常规轮询只更新本机。显式同步后的读回允许按完整 SSH 键匹配后台标签。
   * 不打开新标签，也不抢占活动标签的实时快照或写锁。
   */
  updateFromWorktreeItems(items: readonly WorktreeItem[], options: { includeActive?: boolean; verifiedBatch?: boolean } = {}): void {
    const byKey = new Map(items.map((item) => [tabKeyFor(item.path), item]));
    for (const tab of this.#tabs) {
      if (tab.remote && (!options.verifiedBatch || !isRemoteRepositoryKey(tab.path))) continue;
      if (!options.includeActive && tab.key === this.#activeKey) continue;
      const item = byKey.get(tab.key);
      if (!item) continue;
      tab.linked = item.linked;
      tab.mainPath = item.mainPath;
      this.#applyStatus(tab, {
        branch: item.branch,
        detached: item.detached,
        dirtyCount: item.changed,
        conflictCount: item.conflicted,
        ahead: item.ahead,
        behind: item.behind,
        missing: item.missing,
        checkedAtMs: item.checkedAtMs,
        note: item.note || null,
      });
    }
  }

  updateTabFlags(
    pathOrKey: string,
    flags: Partial<Pick<RepoTab, "hasUnsavedEdits" | "hasActiveTerminal" | "linked" | "mainPath">>,
  ): void {
    const tab = this.findTab(pathOrKey);
    if (!tab) return;
    if (flags.hasUnsavedEdits !== undefined) tab.hasUnsavedEdits = flags.hasUnsavedEdits;
    if (flags.hasActiveTerminal !== undefined) tab.hasActiveTerminal = flags.hasActiveTerminal;
    if (flags.linked !== undefined) tab.linked = flags.linked;
    if (flags.mainPath !== undefined) tab.mainPath = flags.mainPath;
  }

  updateViewState(pathOrKey: string, patch: Partial<RepoTabViewState>): void {
    const tab = this.findTab(pathOrKey);
    if (!tab) return;
    tab.viewState = { ...tab.viewState, ...patch };
  }

  /** 从 localStorage 恢复上次打开的标签路径清单；损坏数据自动忽略，不阻断启动。 */
  hydrateFromStorage(
    recent: readonly RecentRepo[] = [],
    heads: ReadonlyMap<string, RepoHead> = new Map(),
  ): RepoTab[] {
    if (!this.#storage) return this.#tabs;
    let parsed: unknown;
    try {
      const raw = this.#storage.getItem(OPEN_TABS_STORAGE_KEY);
      if (!raw) return this.#tabs;
      parsed = JSON.parse(raw);
    } catch {
      return this.#tabs;
    }
    if (!Array.isArray(parsed)) return this.#tabs;

    const recentByKey = new Map(recent.map((item) => [tabKeyFor(item.path), item]));
    for (const item of parsed) {
      if (typeof item !== "string" || !isSafePersistedTabPath(item)) continue;
      const key = tabKeyFor(item);
      const known = recentByKey.get(key);
      const head = heads.get(key) ?? heads.get(item);
      this.openTab(
        {
          path: known?.path ?? item,
          name: known?.name,
          host: known?.host ?? null,
          remotePath: known?.remotePath ?? null,
          linked: head?.worktree ?? false,
          mainPath: head?.mainPath ?? null,
          status: head
            ? {
                branch: head.branch,
                detached: head.detached,
                missing: head.missing,
              }
            : undefined,
        },
        { activate: false },
      );
    }
    return this.#tabs;
  }

  reset(): void {
    this.#tabs = [];
    this.#activeKey = null;
    this.#overviewActive = false;
    this.#closedStack = [];
    this.#persist();
  }
}

export function createRepoTabsStore(storage?: StorageLike | null): RepoTabsStore {
  return new RepoTabsStore(storage === undefined ? defaultStorage() : storage);
}

export const repoTabs = createRepoTabsStore();
