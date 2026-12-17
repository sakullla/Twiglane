import { stagedFiles } from "./labels";
import type { BranchInfo, DiffResponse, FileChange, OpenedRepository } from "./types";
import { checkoutKey } from "./workspaces";

// 每个工作树只保留当前比较基线的人工标记。这里不写入任务审阅、提交草稿或本机设置。
const sessions = new Map<string, { baseline: string; marks: Map<string, string> }>();

/** 审阅窗口关闭期间，取消暂存后再次加入的同一文件也从未审阅开始。 */
export function pruneStagedMarks(opened: OpenedRepository) {
  const { summary, snapshot, generation } = opened;
  if (generation !== snapshot.generation || !sessions.has(checkoutKey(summary.path))) return;
  stagedMarks(summary.path, snapshot.branch, stagedFiles(snapshot.files));
}

export function stagedMarks(repository: string, branch: BranchInfo, files: FileChange[]) {
  const key = checkoutKey(repository);
  const baseline = branch.unborn ? `unborn:${branch.name ?? ""}` : branch.headOid;
  if (!baseline) {
    sessions.delete(key);
    return null;
  }
  let session = sessions.get(key);
  if (session?.baseline !== baseline) {
    session = { baseline, marks: new Map() };
    sessions.set(key, session);
  }
  if (session.marks.size > 0) {
    const paths = new Set(files.map((file) => file.path));
    for (const path of session.marks.keys()) {
      if (!paths.has(path)) session.marks.delete(path);
    }
  }
  return session.marks;
}

/** 后端 snapshot 取自原始补丁（含对象、文件模式和路径），与翻到第几页无关。 */
export function stagedVersion(file: FileChange, diff: DiffResponse): string | null {
  if (!diff.staged || diff.path !== file.path || !diff.snapshot || diff.truncated || !diff.complete) return null;
  return JSON.stringify([file.staged, file.originalPath, diff.snapshot]);
}
