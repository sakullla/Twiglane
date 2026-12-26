import { WORKTREE_GROUP_LIMIT as GROUP_LIMIT } from "./background-tabs";
import { SvelteMap } from "svelte/reactivity";
import { api } from "./api";
import type { ProjectLocation } from "./batch-sync";
import { normalizeError } from "./errors";
import { localLocation } from "./overview";
import { isRemoteRepositoryKey } from "./remote-worktree";
import type { WorktreeItem } from "./types";
import { checkoutKey } from "./workspaces";

// 与 git/gate.rs 远程记录时效一致。
const FRESH_MS = 10 * 60 * 1000;

interface ReadOptions {
  readLocal?: typeof api.worktreeOverview;
  scope: "local" | "selected";
  nextId: () => number;
  onRead: (row: ProjectLocation) => void;
  onProgress?: (done: number, total: number, remote?: ProjectLocation) => void;
}

/** 每次挂载独享读取结果。后台批次只访问本机，SSH 只能由明确的单行或已执行目标传入。 */
export class OverviewReader {
  readonly statuses = new SvelteMap<string, WorktreeItem>();
  readonly errors = new SvelteMap<string, string>();
  private sequence = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private fetched = new Map<string, number>();

  dispose() {
    this.sequence++;
    clearTimeout(this.timer);
  }

  markFetched(row: ProjectLocation) {
    this.fetched.set(row.key, Date.now());
  }

  private checkedStatus(key: string, item: WorktreeItem): WorktreeItem {
    // 短期会话的获取时间可能还未进入本机缓存。仅用确切成功的获取结果补齐。
    const fetched = this.fetched.get(key);
    if (fetched && fetched > (item.remoteCheckedAtMs ?? 0)) {
      return { ...item, remoteCheckedAtMs: fetched, remoteCheckStale: Date.now() - fetched > FRESH_MS };
    }
    this.fetched.delete(key);
    return item;
  }

  private scheduleExpiry() {
    clearTimeout(this.timer);
    const now = Date.now();
    let expiry = Infinity;
    for (const [key, item] of this.statuses) {
      if (!item.remoteCheckedAtMs || item.remoteCheckStale) continue;
      const due = item.remoteCheckedAtMs + FRESH_MS + 1;
      if (now >= due) this.statuses.set(key, { ...item, remoteCheckStale: true });
      else expiry = Math.min(expiry, due);
    }
    if (Number.isFinite(expiry)) {
      this.timer = setTimeout(() => this.scheduleExpiry(), Math.min(expiry - now, FRESH_MS));
    }
  }

  async read(rows: ProjectLocation[], { scope, nextId, onRead, onProgress, readLocal = api.worktreeOverview }: ReadOptions) {
    const request = ++this.sequence;
    const current = () => this.sequence === request;
    const local = rows.filter(localLocation);
    const remote = scope === "selected" ? rows.filter(row => row.projectHostId && isRemoteRepositoryKey(row.path)) : [];
    const verified: WorktreeItem[] = [];
    const inspect = async (group: ProjectLocation[], ssh?: ProjectLocation) => {
      let session;
      try {
        if (ssh) {
          session = await api.projectBatchSession(ssh.path!, ssh.projectHostId);
          if (!current()) return;
        }
        const overview = session
          ? await session.overview(nextId())
          : await readLocal(group.map((row) => row.path!), nextId());
        if (!current()) return;
        const byPath = new Map(overview.items.map((item) => [checkoutKey(item.path), item]));
        for (const row of group) {
          const status = byPath.get(checkoutKey(row.path!));
          if (status) {
            const item = this.checkedStatus(row.key, status);
            this.statuses.set(row.key, item);
            if (item.status === "ready" && !item.missing) verified.push(item);
            this.errors.delete(row.key);
          } else {
            this.statuses.delete(row.key);
            this.errors.set(row.key, "未读到此位置的状态");
          }
          onRead(row);
        }
      } catch (error) {
        if (!current()) return;
        for (const row of group) {
          this.statuses.delete(row.key);
          this.errors.set(row.key, normalizeError(error).message);
          onRead(row);
        }
      } finally {
        await session?.close();
      }
    };
    const total = local.length + remote.length;
    for (let i = 0; current() && i < local.length; i += GROUP_LIMIT) {
      if (total > GROUP_LIMIT) onProgress?.(i, total);
      await inspect(local.slice(i, i + GROUP_LIMIT));
    }
    for (const [index, row] of remote.entries()) {
      if (!current()) return [];
      onProgress?.(local.length + index, total, row);
      await inspect([row], row);
    }
    if (!current()) return [];
    this.scheduleExpiry();
    return verified;
  }
}
