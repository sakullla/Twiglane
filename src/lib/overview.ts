import { SvelteMap } from "svelte/reactivity";
import { isRemoteRepositoryKey } from "./remote-worktree";
import { checkoutKey } from "./workspaces";
import type { BatchItem, ProjectLocation } from "./batch-sync";
import type { WorktreeItem } from "./types";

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
  const text = [row.name, row.host, row.displayPath, status?.branch, status?.detached, status?.upstream,
    row.favorite ? "收藏" : "", status?.linked ? "工作树 worktree" : "", status?.detached ? "游离" : "",
    review ? "待核对 结果不明" : "", !row.path ? "未关联" : "",
    status?.missing ? "缺失" : status?.status === "unknown" ? "读取失败" : "",
    status?.conflicted ? "有冲突" : "", status?.dirty ? "有改动" : status?.dirty === false ? "干净" : "",
    status?.ahead ? "待推送" : "", status?.behind ? "待拉取" : "",
    status?.ahead && status.behind ? "分叉" : "", status?.remoteCheckStale ? "过期" : "",
    status?.status === "ready" && !status.upstream ? "无上游" : "",
  ].join("\n").toLowerCase();
  return words.every((word) => text.includes(word));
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
