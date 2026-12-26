import { normalizeError } from "./errors";
import { checkoutKey, projectLocationRepo, type Project, type WorkspaceCheckout } from "./workspaces";
import type { BatchSyncPreview, BatchSyncSession, RemoteProjectHost, WorktreeItem } from "./types";

export interface ProjectLocation {
  key: string;
  name: string;
  host: string;
  displayPath: string;
  path?: string;
  projectHostId?: string;
  workspaceId?: string;
  repositoryId?: string;
  favorite?: boolean;
  projectError?: string | null;
}

export interface BatchItem {
  location: ProjectLocation;
  plan?: BatchSyncPreview;
  session?: BatchSyncSession;
  state: "ready" | "skipped" | "running" | "done" | "failed" | "uncertain";
  message: string;
  sharedWith?: string;
}

export function projectLocations(
  project: Project, hostId: string, hosts: readonly RemoteProjectHost[], checkout: WorkspaceCheckout | null,
): ProjectLocation[] {
  const items = new Map<string, ProjectLocation>();
  for (const repo of project.manifest.repositories) {
    for (const location of repo.locations) {
      const key = JSON.stringify([location.hostId, checkoutKey(location.path)]);
      if (items.has(key)) continue;
      const row = projectLocationRepo(location, repo.name, hostId, hosts, checkout);
      items.set(key, {
        key, name: repo.name, displayPath: location.path,
        workspaceId: project.manifest.workspaceId, repositoryId: repo.id,
        favorite: project.favorites?.includes(repo.id), projectError: project.error,
        host: location.hostId === hostId ? "本机" : row?.host ? "SSH · " + row.host : "未关联主机 · " + location.hostId,
        path: row?.path, projectHostId: row?.projectHostId,
      });
    }
  }
  return [...items.values()];
}

export function batchMatches(item: WorktreeItem | undefined, filter: string): boolean {
  if (filter === "all") return true;
  if (filter === "unknown") return item?.status !== "ready" || item.dirty === null
    || item.remoteCheckStale || !item.remoteCheckedAtMs
    || Boolean(item.upstream && (item.ahead === null || item.behind === null));
  if (!item || item.status !== "ready") return false;
  if (filter === "dirty") return Boolean(item.dirty);
  if (filter === "conflict") return Boolean(item.conflicted);
  return Boolean(item.ahead || item.behind);
}

export async function closeBatch(items: BatchItem[]): Promise<void> {
  // 关闭临时会话彼此独立。释放一个连接失败不应中止后续目标，或覆盖已经收到的写入回执。
  await Promise.allSettled(items.map(async (item) => {
    const session = item.session;
    item.session = undefined;
    await session?.close();
  }));
}

export async function prepareBatch(
  locations: ProjectLocation[], fetch: boolean,
  connect: (path: string, projectHostId?: string) => Promise<BatchSyncSession>,
  nextId: () => number, progress: (index: number) => void, cancelled: () => boolean,
): Promise<BatchItem[]> {
  const result: BatchItem[] = [];
  const owners = new Map<string, ProjectLocation>();
  for (const [index, location] of locations.entries()) {
    if (cancelled()) break;
    progress(index);
    const item: BatchItem = { location, state: "ready", message: "" };
    result.push(item);
    try {
      if (!location.path) throw new Error("位置未关联，请在项目成员中重新关联。");
      item.session = await connect(location.path, location.projectHostId);
      if (cancelled()) break;
      const plan = item.plan = await item.session.preview(fetch, nextId());
      if (cancelled()) break;
      if (!plan.commonId || (!plan.blocker && (!plan.token || (!fetch && (!plan.targetOid || !plan.commits.length))))) {
        throw new Error("预览不完整，请重新核对。");
      }
      const common = JSON.stringify([location.projectHostId ?? null, plan.commonId]);
      const owner = owners.get(common);
      if (plan.blocker) {
        item.state = "skipped";
        item.message = plan.blocker;
      } else if (fetch && owner) {
        item.state = "skipped";
        item.message = "与 " + owner.displayPath + " 共用远程引用，仅获取一次。";
        item.sharedWith = owner.key;
      } else {
        owners.set(common, location);
        item.message = fetch ? "将获取全部远程，不修改本地分支或文件。" : "可以快进";
      }
    } catch (error) {
      item.state = "failed";
      item.message = normalizeError(error).message;
    }
    if (item.state !== "ready") await closeBatch([item]);
  }
  if (cancelled()) {
    await closeBatch(result);
    return [];
  }
  return result;
}

/** 同一工作树的快进必须按预览版本执行。未知写入只能在单仓核对，不能放进自动重试。 */
export async function executeBatch(
  items: BatchItem[], fetch: boolean, nextId: () => number,
  notify: () => void, blocked: () => string | null,
): Promise<void> {
  for (const item of items) {
    if (item.state !== "ready" || !item.plan || !item.session) continue;
    const reason = blocked();
    if (reason) {
      item.state = "skipped";
      item.message = reason;
    } else {
      item.state = "running";
      notify();
      try {
        await item.session.apply(fetch, item.plan, nextId());
        item.state = "done";
        item.message = fetch ? "已获取" : "已快进至 " + item.plan.targetOid?.slice(0, 8);
      } catch (error) {
        const failure = normalizeError(error);
        const unknown = ["write_pending", "operation_pending", "batch_unverified", "batch_ff_failed",
          "remote_disconnected", "cancelled", "timeout", "unknown"].includes(failure.code);
        item.state = unknown ? "uncertain" : "failed";
        item.message = unknown ? "待核对 · " + failure.message : failure.message;
      }
    }
    await closeBatch([item]);
    notify();
  }
}
