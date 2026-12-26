import { refNameIssue } from "./ref-name";
import type { BranchRecord, BranchTrack } from "./types";

/** 同名远程分支不占用本地分支名称。 */
export function branchNameIssue(name: string, branches: readonly BranchRecord[]): string | null {
  if (name === "HEAD") return "分支名称不能是 HEAD。";
  return refNameIssue(name, "分支")
    ?? (branches.some((item) => !item.remote && item.name === name) ? `本地已有分支 ${name}。` : null);
}

export function filterBranches(branches: BranchRecord[], query: string): BranchRecord[] {
  const needle = query.trim().toLowerCase();
  const matched = needle
    ? branches.filter((branch) => branch.name.toLowerCase().includes(needle))
    : branches.slice();
  return matched;
}

export function branchLists(branches: BranchRecord[]): { local: BranchRecord[]; remote: BranchRecord[] } {
  return {
    local: branches.filter((branch) => !branch.remote),
    remote: branches.filter((branch) => branch.remote),
  };
}

export interface BranchGroup {
  prefix: string;
  branches: BranchRecord[];
}

export interface BranchBuckets {
  top: BranchRecord[];
  groups: BranchGroup[];
}

/** 只标本地分支，远程同名跟踪分支不带这枚徽章。 */
export function isDefaultBranch(branch: BranchRecord, defaultName: string | null | undefined): boolean {
  return !!defaultName && !branch.remote && branch.name === defaultName;
}

/** 按名称里的第一个 / 分组。没有 / 的留在顶层，组内保持原顺序。 */
export function bucketBranches(branches: BranchRecord[]): BranchBuckets {
  const top: BranchRecord[] = [];
  const groups: BranchGroup[] = [];
  const byPrefix = new Map<string, BranchGroup>();
  for (const branch of branches) {
    const slash = branch.name.indexOf("/");
    if (slash <= 0) {
      top.push(branch);
      continue;
    }
    const prefix = branch.name.slice(0, slash);
    let group = byPrefix.get(prefix);
    if (!group) {
      group = { prefix, branches: [] };
      byPrefix.set(prefix, group);
      groups.push(group);
    }
    group.branches.push(branch);
  }
  return { top, groups };
}

/** 只有名字的列表（原生下拉框）同样按第一个 / 分组，用于 <optgroup>。 */
export function bucketNames(names: string[]): { top: string[]; groups: { prefix: string; names: string[] }[] } {
  const buckets = bucketBranches(names.map((name) => ({ name }) as BranchRecord));
  return {
    top: buckets.top.map((branch) => branch.name),
    groups: buckets.groups.map((group) => ({ prefix: group.prefix, names: group.branches.map((branch) => branch.name) })),
  };
}

/**
 * 手动记录优先。没有记录时，只有包含当前分支的组展开。
 * key 要带上本地/远程，避免同名的另一侧被一起打开。
 */
export function groupIsOpen(
  branches: BranchRecord[],
  currentName: string | null,
  overrides: Readonly<Record<string, boolean>>,
  key: string,
): boolean {
  if (Object.hasOwn(overrides, key)) return overrides[key] === true;
  return branches.some((branch) => branch.current || (currentName !== null && !branch.remote && branch.name === currentName));
}

/**
 * 主干分支：本地默认分支和它的远程对应分支（后端给出的 mergeBases，例如 main 与 origin/main）。
 * 后端没给时只认本地默认分支。列表里用星标代替普通的分支图标。
 */
export function mainBranchNames(state: { defaultBranch?: string | null; mergeBases?: string[] } | null | undefined): Set<string> {
  if (!state) return new Set();
  if (state.mergeBases && state.mergeBases.length > 0) return new Set(state.mergeBases);
  return state.defaultBranch ? new Set([state.defaultBranch]) : new Set();
}

/**
 * 远程分支的短名已被另一个本地分支占用（例如 upstream/main 与跟踪 origin/main 的 main）时，
 * 给它一个不冲突的本地名：`upstream-main`，再冲突就加序号。
 */
export function trackNameFor(remoteBranch: string, branches: BranchRecord[]): string {
  const slash = remoteBranch.indexOf("/");
  const remote = slash > 0 ? remoteBranch.slice(0, slash) : "remote";
  const short = slash > 0 ? remoteBranch.slice(slash + 1) : remoteBranch;
  const taken = new Set(branches.filter((branch) => !branch.remote).map((branch) => branch.name));
  const base = `${remote}-${short}`;
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export interface TrackingSummary {
  /** 落后上游、可以拉取的本地分支数。 */
  pull: number;
  /** 领先上游、可以推送的本地分支数。 */
  push: number;
  /** 上游已被删除的分支数。 */
  gone: number;
}

/** 汇总领先/落后：只数分支，不列明细；几百个分支也只是一次遍历。 */
export function trackingSummary(tracks: readonly BranchTrack[] | null | undefined): TrackingSummary {
  const summary: TrackingSummary = { pull: 0, push: 0, gone: 0 };
  for (const track of tracks ?? []) {
    if (track.gone) summary.gone += 1;
    if (track.behind > 0) summary.pull += 1;
    if (track.ahead > 0) summary.push += 1;
  }
  return summary;
}

/** 汇总成一句短提示；都为 0 时返回 null。 */
export function trackingSummaryText(summary: TrackingSummary): string | null {
  const parts: string[] = [];
  if (summary.pull > 0) parts.push(`${summary.pull} 个分支需要拉取`);
  if (summary.push > 0) parts.push(`${summary.push} 个分支需要推送`);
  return parts.length ? parts.join(" · ") : null;
}

export function trackingMap(tracks: readonly BranchTrack[] | null | undefined): Map<string, BranchTrack> {
  return new Map((tracks ?? []).map((track) => [track.name, track]));
}

export type LocalBranchStatusFilter = "all" | "merged" | "gone" | "sync";

function toTrackingMap(
  tracking: ReadonlyMap<string, BranchTrack> | readonly BranchTrack[] | null | undefined,
): ReadonlyMap<string, BranchTrack> {
  if (!tracking) return new Map();
  return tracking instanceof Map ? tracking : trackingMap(tracking as readonly BranchTrack[]);
}

/**
 * 按状态筛选本地分支（R3）：
 * - `all`：全部本地分支；
 * - `merged`：已完整合入默认主干；
 * - `gone`：配置了上游但上游远程分支已删除；
 * - `sync`：相对上游有领先或落后（ahead > 0 || behind > 0）。
 * 始终自动过滤掉远程分支并保持原顺序。
 */
export function filterLocalBranchesByStatus(
  branches: readonly BranchRecord[],
  tracking: ReadonlyMap<string, BranchTrack> | readonly BranchTrack[] | null | undefined,
  statusFilter: LocalBranchStatusFilter,
): BranchRecord[] {
  const local = branches.filter((branch) => !branch.remote);
  if (statusFilter === "all") return local;
  if (statusFilter === "merged") return local.filter((branch) => branch.merged === true);
  const byName = toTrackingMap(tracking);
  if (statusFilter === "gone") return local.filter((branch) => byName.get(branch.name)?.gone === true);
  return local.filter((branch) => {
    const track = byName.get(branch.name);
    return track !== undefined && (track.ahead > 0 || track.behind > 0);
  });
}

export interface BranchCleanupCandidate {
  branch: BranchRecord;
  name: string;
  targetOid: string | null;
  upstream: string | null;
  merged: boolean;
  gone: boolean;
  ahead: number;
  behind: number;
  /** 上游已删除但尚未合入主干：默认安全删除 (-d) 会被 Git 拦截，清理确认页须明确警示。 */
  unmergedGoneWarning: boolean;
}

export interface ExcludedCleanupBranches {
  current: BranchRecord[];
  main: BranchRecord[];
  worktree: BranchRecord[];
}

export interface BranchCleanupClassification {
  candidates: BranchCleanupCandidate[];
  excluded: ExcludedCleanupBranches;
}

/**
 * 分类批量清理候选本地分支（R3）：
 * 强制保护并排除当前检出分支、主干分支（mainNames）以及被附属 worktree 占用的分支，
 * 远程分支绝不进入清理候选。
 */
export function classifyBranchCleanupCandidates(
  branches: readonly BranchRecord[],
  tracking: ReadonlyMap<string, BranchTrack> | readonly BranchTrack[] | null | undefined,
  mainNames: ReadonlySet<string> | readonly string[] | null | undefined,
): BranchCleanupClassification {
  const byName = toTrackingMap(tracking);
  const protectedMain: ReadonlySet<string> =
    mainNames instanceof Set ? mainNames : new Set(mainNames ?? []);

  const candidates: BranchCleanupCandidate[] = [];
  const excluded: ExcludedCleanupBranches = {
    current: [],
    main: [],
    worktree: [],
  };

  for (const branch of branches) {
    if (branch.remote) continue;
    const isCurrent = branch.current === true;
    const isMain = protectedMain.has(branch.name);
    const hasWorktree = Boolean(branch.worktree);

    if (isCurrent) excluded.current.push(branch);
    if (isMain) excluded.main.push(branch);
    if (hasWorktree) excluded.worktree.push(branch);
    if (isCurrent || isMain || hasWorktree) continue;

    const track = byName.get(branch.name);
    const merged = branch.merged === true;
    const gone = track?.gone === true;
    const ahead = track?.ahead ?? 0;
    const behind = track?.behind ?? 0;

    candidates.push({
      branch,
      name: branch.name,
      targetOid: branch.targetOid ?? null,
      upstream: branch.upstream ?? track?.upstream ?? null,
      merged,
      gone,
      ahead,
      behind,
      unmergedGoneWarning: gone && !merged,
    });
  }

  return { candidates, excluded };
}

/** 快捷预设：全部已合并候选分支名。 */
export function selectMergedCleanupNames(candidates: readonly BranchCleanupCandidate[]): string[] {
  return candidates.filter((item) => item.merged).map((item) => item.name);
}

/** 快捷预设：全部上游已删除候选分支名。 */
export function selectGoneCleanupNames(candidates: readonly BranchCleanupCandidate[]): string[] {
  return candidates.filter((item) => item.gone).map((item) => item.name);
}
