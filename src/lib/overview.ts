import { SvelteMap } from "svelte/reactivity";
import { baseName, pathDivergence } from "./recent";
import { isRemoteRepositoryKey } from "./remote-worktree";
import { checkoutKey } from "./workspaces";
import type { BatchItem, ProjectLocation } from "./batch-sync";
import type { WorktreeItem } from "./types";

export const OVERVIEW_DENSITY_STORAGE_KEY = "twiglane.overviewDensity";
export type OverviewDensity = "compact" | "comfortable";
export const OVERVIEW_GROUPING_STORAGE_KEY = "twiglane.overviewGrouping";
export type OverviewGrouping = "flat" | "branch";

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem">;

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function readOverviewDensity(storage: StorageReader | null = defaultStorage()): OverviewDensity {
  if (!storage) return "comfortable";
  try {
    return storage.getItem(OVERVIEW_DENSITY_STORAGE_KEY) === "compact" ? "compact" : "comfortable";
  } catch {
    return "comfortable";
  }
}

export function saveOverviewDensity(density: OverviewDensity, storage: StorageWriter | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(OVERVIEW_DENSITY_STORAGE_KEY, density);
  } catch {
    // 忽略存储配额或私密模式写入失败，保留当前会话密度设置。
  }
}

export function readOverviewGrouping(storage: StorageReader | null = defaultStorage()): OverviewGrouping {
  if (!storage) return "flat";
  try {
    return storage.getItem(OVERVIEW_GROUPING_STORAGE_KEY) === "branch" ? "branch" : "flat";
  } catch {
    return "flat";
  }
}

export function saveOverviewGrouping(grouping: OverviewGrouping, storage: StorageWriter | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(OVERVIEW_GROUPING_STORAGE_KEY, grouping);
  } catch {
    // 忽略存储写入异常，保留当前会话分组模式。
  }
}

/**
 * 按路径段边界截断长路径，避免 CSS 左截断把目录名拦腰斩断（如 ...usiness-platform/...）。
 * 优先保留末尾完整路径段（至少保留最后一段），完整路径仍通过 title 提示展示。
 */
export function formatOverviewPath(displayPath: string, maxLength = 38): string {
  const trimmed = displayPath.trim();
  if (!trimmed || trimmed.length <= maxLength) return trimmed;
  const separator = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 1) return trimmed;

  const prefix = `…${separator}`;
  const kept: string[] = [parts[parts.length - 1]];
  let length = prefix.length + kept[0].length;
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    const candidate = parts[index];
    const nextLength = length + 1 + candidate.length;
    if (nextLength > maxLength) break;
    kept.unshift(candidate);
    length = nextLength;
  }
  if (kept.length === parts.length) return trimmed;
  return prefix + kept.join(separator);
}

/**
 * 紧凑单行模式路径格式化：若末段目录名与仓库展示名一致，仅展示父目录（如 …/independent-services），
 * 避免长仓库名与重复路径同时截断成不可读的残片。
 */
export function formatCompactOverviewPath(name: string, displayPath: string, maxLength = 28): string {
  const trimmed = displayPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const leaf = baseName(trimmed);
  if (leaf && name.trim() && leaf.toLocaleLowerCase() === name.trim().toLocaleLowerCase()) {
    const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    if (cut > 0) {
      const parent = trimmed.slice(0, cut);
      return formatOverviewPath(parent, maxLength);
    }
  }
  return formatOverviewPath(trimmed, maxLength);
}

/** 提取路径最后一段之前的父目录名，用于同名仓库的紧凑辨识。 */
export function parentSegment(displayPath: string): string {
  const parts = displayPath.trim().split(/[\\/]+/).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : "";
}

/**
 * 为同名或同末段目录的收藏仓库计算精简辨识提示：
 * - 跨 favorites 与 allLocations（当前项目/工作台全部位置）联合检测同名或同末段目录，
 *   确保即便只收藏了其中一个同名仓库（如 demo），依然显示父目录/差异段提示；
 * - 远端收藏在需要时保留主机名提示，避免本机与远端同名仓库混淆。
 */
export function favoriteDisambiguationHints(
  favorites: readonly ProjectLocation[],
  allLocations: readonly ProjectLocation[] = [],
): Map<string, string> {
  const hints = new Map<string, string>();
  const favoriteKeys = new Set(favorites.map((row) => row.key));
  const poolByKey = new Map<string, ProjectLocation>();
  for (const row of favorites) poolByKey.set(row.key, row);
  for (const row of allLocations) {
    if (!poolByKey.has(row.key)) poolByKey.set(row.key, row);
  }

  const byGroup = new Map<string, ProjectLocation[]>();
  for (const row of poolByKey.values()) {
    const label = (row.name.trim() || baseName(row.displayPath)).toLocaleLowerCase();
    const base = baseName(row.displayPath).toLocaleLowerCase();
    const keys = label && base && label !== base ? [label, base] : [label || base];
    for (const groupKey of keys) {
      if (!groupKey) continue;
      let list = byGroup.get(groupKey);
      if (!list) {
        list = [];
        byGroup.set(groupKey, list);
      }
      if (!list.includes(row)) list.push(row);
    }
  }

  for (const group of byGroup.values()) {
    if (group.length < 2) continue;
    const parts = pathDivergence(group.map((row) => row.displayPath));
    for (const row of group) {
      if (!favoriteKeys.has(row.key) || hints.has(row.key)) continue;
      const part = parts.get(row.displayPath);
      const normalizedName = row.name.trim().toLocaleLowerCase();
      const leaf = baseName(row.displayPath);
      const validDiverge =
        part?.diverge &&
        !/^[a-z]:$/i.test(part.diverge) &&
        part.diverge.toLocaleLowerCase() !== normalizedName;
      let rawClue = "";
      if (validDiverge && part) {
        rawClue = part.diverge + (part.tail && part.tail.split(/[\\/]+/).filter(Boolean).length > 1 ? part.tail : "");
      } else if (leaf && normalizedName && leaf.toLocaleLowerCase() !== normalizedName) {
        const parent = parentSegment(row.displayPath);
        rawClue = parent && !/^[a-z]:$/i.test(parent) ? `${parent}/${leaf}` : leaf;
      } else {
        rawClue = parentSegment(row.displayPath) || formatOverviewPath(row.displayPath, 28);
      }
      const clue = rawClue.replace(/^[\\/]+|[\\/]+$/g, "");
      if (row.host !== "本机") {
        hints.set(row.key, clue ? `${row.host} · ${clue}` : row.host);
      } else if (clue) {
        hints.set(row.key, clue);
      }
    }
  }

  return hints;
}

export interface OverviewBranchGroup {
  key: string;
  label: string;
  kind: "branch" | "detached" | "other";
  rows: ProjectLocation[];
}

/** 将总览行按当前分支聚合（就绪分支按仓库数降序，其次游离 HEAD，最后未读取/异常）。 */
export function groupLocationsByBranch(
  rows: readonly ProjectLocation[],
  statuses: ReadonlyMap<string, WorktreeItem>,
): OverviewBranchGroup[] {
  const byKey = new Map<string, OverviewBranchGroup>();
  for (const row of rows) {
    const status = statuses.get(row.key);
    const ready = status?.status === "ready" && !status.missing && !row.projectError && Boolean(row.path);
    let key: string;
    let label: string;
    let kind: OverviewBranchGroup["kind"];
    if (ready && status?.branch) {
      key = `branch:${status.branch}`;
      label = status.branch;
      kind = "branch";
    } else if (ready && status?.detached) {
      key = "__detached__";
      label = "分离头指针";
      kind = "detached";
    } else {
      key = "__other__";
      label = "未读取 / 异常";
      kind = "other";
    }
    let group = byKey.get(key);
    if (!group) {
      group = { key, label, kind, rows: [] };
      byKey.set(key, group);
    }
    group.rows.push(row);
  }
  const rank: Record<OverviewBranchGroup["kind"], number> = { branch: 0, detached: 1, other: 2 };
  return [...byKey.values()].sort((a, b) =>
    rank[a.kind] - rank[b.kind] ||
    b.rows.length - a.rows.length ||
    a.label.localeCompare(b.label, undefined, { numeric: true }),
  );
}

// 仅在当前窗口中使用。不得缓存会话、预览令牌或可再次提交的计划。
export interface OverviewMemory {
  query?: string;
  filter?: string;
  order?: string;
  focus?: string;
  scroll?: number;
  checked?: string[];
  inspector?: boolean;
  focusIndex?: number;
  result?: { fetch: boolean; items: Pick<BatchItem, "location" | "state" | "message" | "sharedWith">[] };
}

/** 每个窗口、每个范围单独保留阅读位置。换范围时不能带回以前的批量目标。 */
export class OverviewHistory {
  private scopes = new Map<string, OverviewMemory>();
  private lastScope: string | undefined;

  enter(scope: string): OverviewMemory {
    const memory = this.scopes.get(scope) ?? {};
    if (this.lastScope !== scope) delete memory.checked;
    this.lastScope = scope;
    this.scopes.delete(scope);
    this.scopes.set(scope, memory);
    if (this.scopes.size > 32) this.scopes.delete(this.scopes.keys().next().value!);
    return memory;
  }
}

/** 同一检出可能出现在项目、收藏、最近和管理弹窗中。写入结果不明时，所有入口共用一个标记。
 * 只记录路径和是否曾进入单仓。浏览或自动轮询本身不能算作用户已确认。 */
export class OverviewVerification {
  private pending = new SvelteMap<string, boolean>();

  require(path: string) { this.pending.set(checkoutKey(path), false); }
  needed(path?: string) { return !!path && this.pending.has(checkoutKey(path)); }
  visit(path: string) {
    const key = checkoutKey(path);
    if (this.pending.get(key) === false) this.pending.set(key, true);
  }
  visited(path?: string) { return !!path && this.pending.get(checkoutKey(path)) === true; }
  acknowledge(path: string) {
    return this.visited(path) && this.pending.delete(checkoutKey(path));
  }
}

export function localLocation(row: ProjectLocation) {
  return !!row.path && !row.projectHostId && !isRemoteRepositoryKey(row.path);
}

export function overviewIdentity(row: ProjectLocation): string {
  return JSON.stringify([row.key, row.path, row.projectHostId, row.workspaceId, row.repositoryId]);
}

export function favoriteLocations(rows: ProjectLocation[]): ProjectLocation[] {
  const favorites = new Map<string, ProjectLocation>();
  for (const row of rows) {
    if (row.favorite && !favorites.has(row.key)) favorites.set(row.key, row);
  }
  return [...favorites.values()];
}

export function matchOverview(row: ProjectLocation, status: WorktreeItem | undefined, words: string[], review = false) {
  if (!words.length) return true;
  const readyBranch = status?.status === "ready" && !status.missing && !row.projectError;
  const branchText = readyBranch ? [status?.branch, status?.detached].filter(Boolean).join("\n").toLowerCase() : "";
  const text = [row.name, row.host, row.displayPath, status?.branch, status?.detached, status?.upstream,
    row.favorite ? "收藏" : "", status?.linked ? "工作树 worktree" : "", status?.detached ? "游离" : "",
    review ? "待核对 结果不明" : "", !row.path ? "未关联" : "",
    status?.missing ? "缺失" : status?.status === "unknown" ? "读取失败" : "",
    status?.conflicted ? "有冲突" : "", status?.dirty ? "有改动" : status?.dirty === false ? "干净" : "",
    status?.ahead ? "待推送" : "", status?.behind ? "待拉取" : "",
    status?.ahead && status.behind ? "分叉" : "", status?.remoteCheckStale ? "过期" : "",
    status?.status === "ready" && !status.upstream ? "无上游" : "",
  ].join("\n").toLowerCase();
  return words.every((word) => {
    if (word.startsWith("branch:")) {
      const needle = word.slice("branch:".length);
      return !needle || branchText.includes(needle);
    }
    return text.includes(word);
  });
}

export function locationIssue(row: ProjectLocation, status?: WorktreeItem, error?: string) {
  if (row.projectError) return { label: "项目异常", reason: row.projectError, problem: true };
  if (!row.path || (!row.projectHostId && isRemoteRepositoryKey(row.path))) {
    return { label: "位置未关联", reason: "在项目中关联主机和目录", problem: true };
  }
  if (status?.missing || status?.status === "missing") {
    return { label: "位置缺失", reason: status.note || "原目录已移动或删除", problem: true };
  }
  if (error || status?.status === "unknown") {
    return { label: "读取失败", reason: error || status?.note || "请在详情中重新读取", problem: true };
  }
  if (status?.status === "ready") return null;
  return row.projectHostId ? { label: "SSH 尚未核对", reason: "在详情中连接并核对", problem: false }
    : { label: "待读取", reason: "", problem: false };
}

/** 推拉数字仅与本地已有的上游记录比较。即使两者相等也不能据此断言远程最新。 */
export function trackingLabel(item: WorktreeItem) {
  if (!item.upstream) return "无上游";
  const { ahead, behind } = item;
  if (ahead === 0 && behind === 0) return "一致";
  if (ahead == null && behind == null) return "未知";
  return [ahead !== 0 && "↑" + (ahead ?? "?"), behind !== 0 && "↓" + (behind ?? "?")].filter(Boolean).join(" ");
}

export function priority(status?: WorktreeItem) {
  if (status?.conflicted) return 5;
  if (status?.status !== "ready" || status.dirty === null) return 4;
  if (status.dirty) return 3;
  if (status.ahead || status.behind) return 2;
  if (!status.remoteCheckedAtMs || status.remoteCheckStale) return 1;
  return 0;
}
