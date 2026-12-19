import { stagedFiles } from "./labels";
import type { BranchInfo, DiffResponse, FileChange, OpenedRepository } from "./types";
import { checkoutKey } from "./workspaces";

/** 阅读位置和人工标记共用比较基线，切换 HEAD 后不能用旧文件的位置或进度。 */
export interface StagedReading {
  key: string;
  path: string | null;
  listQuery: string;
  search: string;
  unread: boolean;
  collapsed: string[];
  pages: Map<string, { snapshot: string; length: number }>;
}

interface StagedSession {
  baseline: string;
  marks: Map<string, string>;
  reading: StagedReading;
}

// 仅驻留当前会话，不写入任务审查、提交草稿或本机设置。
const sessions = new Map<string, StagedSession>();

/** 审阅窗口关闭期间，取消暂存后再次加入的同一文件也从未审阅开始。 */
export function pruneStagedMarks(opened: OpenedRepository) {
  const { summary, snapshot, generation } = opened;
  if (generation !== snapshot.generation || !sessions.has(checkoutKey(summary.path))) return;
  stagedSession(summary.path, snapshot.branch, stagedFiles(snapshot.files));
}

export function stagedSession(repository: string, branch: BranchInfo, files: FileChange[]) {
  const key = checkoutKey(repository);
  const baseline = branch.unborn ? `unborn:${branch.name ?? ""}` : branch.headOid;
  if (!baseline) {
    sessions.delete(key);
    return null;
  }
  let session = sessions.get(key);
  if (session?.baseline !== baseline) {
    session = {
      baseline, marks: new Map(),
      reading: {
        key: JSON.stringify([key, "staged-review", baseline]), path: null,
        listQuery: "", search: "", unread: false, collapsed: [], pages: new Map(),
      },
    };
    sessions.set(key, session);
  }
  const { reading, marks } = session;
  if (reading.path || marks.size || reading.pages.size) {
    const paths = new Set(files.map((file) => file.path));
    if (reading.path && !paths.has(reading.path)) reading.path = null;
    for (const path of marks.keys()) if (!paths.has(path)) marks.delete(path);
    for (const path of reading.pages.keys()) if (!paths.has(path)) reading.pages.delete(path);
  }
  return session;
}

/** 后端 snapshot 取自原始补丁（含对象、文件模式和路径），与翻到第几页无关。 */
export function stagedVersion(file: FileChange, diff: DiffResponse): string | null {
  if (!diff.staged || diff.path !== file.path || !diff.snapshot || diff.truncated || !diff.complete) return null;
  return JSON.stringify([file.staged, file.originalPath, diff.snapshot]);
}
