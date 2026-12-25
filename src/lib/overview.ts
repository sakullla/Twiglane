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
  uncertain?: string[];
  result?: { fetch: boolean; items: BatchItem[] };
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

export function matchOverview(row: ProjectLocation, status: WorktreeItem | undefined, words: string[]) {
  const text = [row.name, row.host, row.displayPath, status?.branch, status?.detached,
    status?.linked ? "工作树 worktree" : ""].join(" ").toLocaleLowerCase();
  return words.every((word) => text.includes(word));
}

export function priority(status?: WorktreeItem) {
  if (status?.conflicted) return 5;
  if (status?.status !== "ready" || status.dirty === null) return 4;
  if (status.dirty) return 3;
  if (status.ahead || status.behind) return 2;
  if (!status.remoteCheckedAtMs || status.remoteCheckStale) return 1;
  return 0;
}
