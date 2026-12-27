import { baseName, normalizeRepoPath, pathDivergence, repeatedNames } from "./recent";
import { queryTokens } from "./palette-match";
import { isRemoteRepositoryKey, parseRemoteRepositoryKey, repositoryBaseName } from "./remote-worktree";
import type { RecentRepo, RepoHead, StatusSnapshot, WorktreeItem } from "./types";

export const OPEN_TABS_STORAGE_KEY = "twiglane.openTabs";
export const PINNED_TABS_STORAGE_KEY = "twiglane.pinnedTabs";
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
  pinned?: boolean;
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
  pinned?: boolean;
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

export interface TabGitMark {
  kind: "missing" | "conflicts" | "unknown" | "dirty" | "sync";
  text: string;
  label: string;
}

/** 标签只容得下一个 Git 状态：冲突或缺失、未知、改动、待同步依次取第一个，其余由提示列出。 */
export function tabGitMark(tab: RepoTab): TabGitMark | null {
  if (tab.missing) return { kind: "missing", text: "缺失", label: "仓库目录缺失" };
  if (tab.conflictCount) return { kind: "conflicts", text: "!" + tab.conflictCount, label: `${tab.conflictCount} 个冲突文件` };
  if (tab.dirtyCount === null || (tab.note && tab.checkedAtMs === null)) return { kind: "unknown", text: "?", label: "状态待核对" };
  if (tab.dirtyCount > 0) return { kind: "dirty", text: String(tab.dirtyCount), label: `${tab.dirtyCount} 个未提交改动` };
  const { ahead, behind } = tab;
  if (!ahead && !behind) return null;
  return {
    kind: "sync",
    text: (ahead ? "↑" + ahead : "") + (behind ? "↓" + behind : ""),
    label: [ahead && `待推送 ${ahead} 个提交`, behind && `待拉取 ${behind} 个提交`].filter(Boolean).join("，"),
  };
}

/** 远端只展示用户认识的主机与工作树路径，不渲染内部连接键。 */
export function tabLocation(tab: RepoTab): string {
  if (!tab.remote) return tab.path;
  const path = tab.remotePath ?? parseRemoteRepositoryKey(tab.path)?.path ?? "";
  return tab.host ? `${tab.host}:${path}` : `SSH · ${path}`;
}

export function filterRepoTabs(tabs: readonly RepoTab[], query: string, hints: ReadonlyMap<string, string>) {
  const tokens = queryTokens(query);
  if (!tokens.length) return tabs;
  return tabs.filter((tab) => {
    const fields = [
      tab.name, tabLocation(tab), tab.branch, tab.detached, hints.get(tab.key),
      tab.remote ? "ssh 远端" : "本机", tab.linked ? "worktree 工作树" : null,
      tab.pinned ? "固定 pinned" : null,
      tab.missing ? "缺失" : tab.note && tab.checkedAtMs === null ? "未知 待核对" : null, tab.hasUnsavedEdits ? "未保存 编辑" : null,
      tab.hasActiveTerminal ? "终端" : null, tab.conflictCount ? "冲突" : null,
      tab.dirtyCount ? "改动" : null, tab.behind ? "待拉取" : null, tab.ahead ? "待推送" : null,
    ].join("\n").toLowerCase();
    return tokens.every((token) => fields.includes(token));
  });
}

/**
 * 判断标签是否处于“干净且可安全批量关闭”的状态：
 * 必须已读取到状态（非缺失/未知/报错）、无未提交改动、无冲突、无待推拉提交、
 * 无未保存草稿、无活跃终端，且未被固定。
 */
export function isTabClean(tab: RepoTab): boolean {
  if (tab.pinned || tab.missing || tab.note) return false;
  if (tab.hasUnsavedEdits || tab.hasActiveTerminal) return false;
  if (tab.dirtyCount === null) return false;
  return (
    tab.dirtyCount === 0 &&
    (tab.conflictCount ?? 0) === 0 &&
    (tab.ahead ?? 0) === 0 &&
    (tab.behind ?? 0) === 0
  );
}

export class RepoTabsStore {
  #storage: StorageLike | null;
  #hydrating = false;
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

  get pinnedCount(): number {
    return this.#tabs.reduce((count, tab) => count + (tab.pinned ? 1 : 0), 0);
  }

  #persist(): void {
    if (this.#hydrating || !this.#storage) return;
    try {
      const paths = this.#tabs.map((tab) => tab.path).filter(isSafePersistedTabPath);
      this.#storage.setItem(OPEN_TABS_STORAGE_KEY, JSON.stringify(paths));
    } catch {
      // 忽略私密模式或配额限制引起的存储写入失败，保持内存状态一致。
    }
  }

  #persistPinned(): void {
    if (this.#hydrating || !this.#storage) return;
    try {
      const pinnedPaths = this.#tabs.filter((tab) => tab.pinned).map((tab) => tab.path).filter(isSafePersistedTabPath);
      this.#storage.setItem(PINNED_TABS_STORAGE_KEY, JSON.stringify(pinnedPaths));
    } catch {
      // 忽略存储写入异常，保持内存状态一致。
    }
  }

  #recordClosed(items: { tab: RepoTab; index: number }[]): void {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const { tab, index } = items[i];
      this.#closedStack = [
        {
          path: tab.path,
          name: tab.name,
          remote: tab.remote,
          host: tab.host,
          remotePath: tab.remotePath,
          linked: tab.linked,
          mainPath: tab.mainPath,
          index,
          closedAtMs: Date.now(),
        },
        ...this.#closedStack.filter((entry) => tabKeyFor(entry.path) !== tab.key),
      ].slice(0, CLOSED_TABS_LIMIT);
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

    // 只有真正打开成功才消费关闭记录，并在原位置插入。
    const prior = this.#closedStack.find((item) => tabKeyFor(item.path) === key);
    if (prior) this.#closedStack = this.#closedStack.filter((item) => item !== prior);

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
      // 路径没变。更新分支、统计或激活状态无需重写磁盘中的路径清单。
      return existing;
    }

    const tab: RepoTab = {
      key,
      path: input.path,
      name: inferTabName(input.path, input.remotePath, input.name),
      remote,
      host: input.host ?? null,
      remotePath: input.remotePath ?? null,
      linked: input.linked ?? prior?.linked ?? false,
      mainPath: input.mainPath ?? (input.linked === false ? null : prior?.mainPath ?? null),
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
      pinned: input.pinned ?? false,
    };

    const next = [...this.#tabs];
    const pinnedCount = this.pinnedCount;
    const insertIndex = tab.pinned
      ? pinnedCount
      : prior
        ? Math.max(pinnedCount, Math.min(prior.index, next.length))
        : next.length;
    next.splice(insertIndex, 0, tab);
    this.#tabs = next;
    if (activate) {
      this.#activeKey = tab.key;
      this.#overviewActive = false;
    }
    this.#persist();
    if (tab.pinned) this.#persistPinned();
    return tab;
  }

  /** 固定/取消固定标签：固定标签始终分组靠左，并排除在批量关闭操作之外。 */
  togglePinTab(pathOrKey: string): RepoTab | null {
    const key = tabKeyFor(pathOrKey);
    const index = this.#tabs.findIndex((tab) => tab.key === key);
    if (index < 0) return null;
    const next = [...this.#tabs];
    const [tab] = next.splice(index, 1);
    const nextPinned = !tab.pinned;
    tab.pinned = nextPinned;
    const remainingPinned = next.reduce((count, item) => count + (item.pinned ? 1 : 0), 0);
    // 固定时放到已固定分组末尾；取消固定时放到未固定分组首位。
    next.splice(remainingPinned, 0, tab);
    this.#tabs = next;
    this.#persist();
    this.#persistPinned();
    return tab;
  }

  /** 只改变顺序。保留检出实例、在途读取与总览焦点，移动成功后一次性保存路径。 */
  moveTab(pathOrKey: string, destination: number): boolean {
    if (!Number.isInteger(destination) || destination < 0 || destination >= this.#tabs.length) return false;
    const key = tabKeyFor(pathOrKey);
    const index = this.#tabs.findIndex((tab) => tab.key === key);
    if (index < 0 || index === destination) return false;
    const tab = this.#tabs[index];
    const pinnedCount = this.pinnedCount;
    // 固定标签与普通标签各自在分区内排序，确保固定标签始终聚合在左侧。
    if (tab.pinned && destination >= pinnedCount) return false;
    if (!tab.pinned && destination < pinnedCount) return false;
    const next = [...this.#tabs];
    const [moved] = next.splice(index, 1);
    next.splice(destination, 0, moved);
    this.#tabs = next;
    this.#persist();
    return true;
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

  /** 关闭标签不隐式连接 SSH。优先相邻的本地仓库，回退到左边。 */
  localReplacement(pathOrKey: string): RepoTab | null {
    const key = tabKeyFor(pathOrKey);
    const index = this.#tabs.findIndex((tab) => tab.key === key);
    if (index < 0) return null;
    for (let distance = 1; distance < this.#tabs.length; distance++) {
      for (const candidate of [this.#tabs[index + distance], this.#tabs[index - distance]]) {
        if (candidate && !candidate.remote && !candidate.missing) return candidate;
      }
    }
    return null;
  }

  deactivate(): void {
    this.#activeKey = null;
  }

  closeTab(pathOrKey: string): CloseTabResult {
    const key = tabKeyFor(pathOrKey);
    const index = this.#tabs.findIndex((tab) => tab.key === key);
    if (index < 0) return { closed: null, nextActive: this.activeTab };

    const replacement = this.#activeKey === key ? this.localReplacement(key) : null;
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
      this.#activeKey = replacement?.key ?? null;
    }

    this.#persist();
    if (closed.pinned) this.#persistPinned();
    return { closed, nextActive: this.activeTab };
  }

  /** 从最近使用移除和关闭标签不同，前者不能通过“恢复最近关闭”重新出现。 */
  forgetTab(pathOrKey: string): void {
    const key = tabKeyFor(pathOrKey);
    this.closeTab(key);
    this.#closedStack = this.#closedStack.filter((tab) => tabKeyFor(tab.path) !== key);
  }

  closeOtherTabs(keepPathOrKey: string): RepoTab[] {
    const keepKey = tabKeyFor(keepPathOrKey);
    const target = this.#tabs.find((tab) => tab.key === keepKey);
    if (!target) return [];
    const removedWithIndex: { tab: RepoTab; index: number }[] = [];
    const kept: RepoTab[] = [];
    this.#tabs.forEach((item, index) => {
      if (item.key === keepKey || item.pinned) kept.push(item);
      else removedWithIndex.push({ tab: item, index });
    });
    if (removedWithIndex.length === 0) return [];
    this.#recordClosed(removedWithIndex);
    this.#tabs = kept;
    if (this.#activeKey && !kept.some((item) => item.key === this.#activeKey)) this.deactivate();
    this.#persist();
    return removedWithIndex.map((entry) => entry.tab);
  }

  /** 关闭指定标签右侧的所有未固定标签。 */
  closeTabsToRight(pathOrKey: string): RepoTab[] {
    const key = tabKeyFor(pathOrKey);
    const anchorIndex = this.#tabs.findIndex((tab) => tab.key === key);
    if (anchorIndex < 0 || anchorIndex >= this.#tabs.length - 1) return [];
    const removedWithIndex: { tab: RepoTab; index: number }[] = [];
    const kept: RepoTab[] = [];
    this.#tabs.forEach((item, index) => {
      if (index > anchorIndex && !item.pinned) removedWithIndex.push({ tab: item, index });
      else kept.push(item);
    });
    if (removedWithIndex.length === 0) return [];
    this.#recordClosed(removedWithIndex);
    this.#tabs = kept;
    if (this.#activeKey && !kept.some((item) => item.key === this.#activeKey)) {
      const replacement = [...kept].reverse().find((item) => !item.remote && !item.missing) ?? null;
      this.#activeKey = replacement?.key ?? null;
    }
    this.#persist();
    return removedWithIndex.map((entry) => entry.tab);
  }

  /** 关闭所有已核对、干净、无活跃草稿/终端且未固定的标签。 */
  closeCleanTabs(): RepoTab[] {
    const removedWithIndex: { tab: RepoTab; index: number }[] = [];
    const kept: RepoTab[] = [];
    this.#tabs.forEach((item, index) => {
      if (isTabClean(item)) removedWithIndex.push({ tab: item, index });
      else kept.push(item);
    });
    if (removedWithIndex.length === 0) return [];
    this.#recordClosed(removedWithIndex);
    this.#tabs = kept;
    if (this.#activeKey && !kept.some((item) => item.key === this.#activeKey)) {
      const replacement = kept.find((item) => !item.remote && !item.missing) ?? null;
      this.#activeKey = replacement?.key ?? null;
    }
    this.#persist();
    return removedWithIndex.map((entry) => entry.tab);
  }

  reopenLastClosed(): RepoTab | null {
    const latest = this.#closedStack[0];
    return latest ? this.openTab(latest) : null;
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
  updateFromWorktreeItems(items: readonly WorktreeItem[], options: {
    includeActive?: boolean;
    verifiedBatch?: boolean;
    requested?: ReadonlySet<RepoTab>;
  } = {}): void {
    const byKey = new Map(items.map((item) => [tabKeyFor(item.path), item]));
    for (const tab of this.#tabs) {
      if (options.requested && !options.requested.has(tab)) continue;
      if ((tab.remote || isRemoteRepositoryKey(tab.key)) && (!options.verifiedBatch || !isRemoteRepositoryKey(tab.path))) continue;
      if (!options.includeActive && tab.key === this.#activeKey) continue;
      const item = byKey.get(tab.key);
      if (!item) {
        if (options.requested) {
          this.#applyStatus(tab, {
            dirtyCount: null, conflictCount: null, ahead: null, behind: null,
            checkedAtMs: null, note: "未读到状态，打开仓库重新核对",
          });
        }
        continue;
      }
      const unknown = item.status === "unknown";
      const unavailable = unknown || item.missing || item.status === "missing";
      tab.linked = item.linked;
      tab.mainPath = item.mainPath;
      this.#applyStatus(tab, {
        branch: item.branch,
        detached: item.detached,
        dirtyCount: unavailable ? null : item.changed,
        conflictCount: unavailable ? null : item.conflicted,
        ahead: unavailable ? null : item.ahead,
        behind: unavailable ? null : item.behind,
        missing: item.missing || item.status === "missing",
        checkedAtMs: unavailable ? null : item.checkedAtMs,
        note: item.note || (unknown ? "状态未知，打开仓库重新核对" : null),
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

    const pinnedKeys = new Set<string>();
    let hadPersistedPinned = false;
    try {
      const rawPinned = this.#storage.getItem(PINNED_TABS_STORAGE_KEY);
      if (rawPinned) {
        hadPersistedPinned = true;
        const parsedPinned = JSON.parse(rawPinned);
        if (Array.isArray(parsedPinned)) {
          for (const item of parsedPinned) {
            if (typeof item === "string" && isSafePersistedTabPath(item)) {
              pinnedKeys.add(tabKeyFor(item));
            }
          }
        }
      }
    } catch {
      // 忽略损坏的固定标签存储。
    }

    const recentByKey = new Map(recent.map((item) => [tabKeyFor(item.path), item]));
    this.#hydrating = true;
    try {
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
            pinned: pinnedKeys.has(key),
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
    } finally {
      this.#hydrating = false;
    }
    this.#persist();
    if (hadPersistedPinned) this.#persistPinned();
    return this.#tabs;
  }

  reset(): void {
    const hadPinned = this.pinnedCount > 0;
    this.#tabs = [];
    this.#activeKey = null;
    this.#overviewActive = false;
    this.#closedStack = [];
    this.#persist();
    if (hadPinned) this.#persistPinned();
  }
}

export function createRepoTabsStore(storage?: StorageLike | null): RepoTabsStore {
  return new RepoTabsStore(storage === undefined ? defaultStorage() : storage);
}

export const repoTabs = createRepoTabsStore();
