import type { SubmoduleChange, SubmoduleDiff, SubmoduleEntry, SubmoduleState } from "./types";
import { joinPath } from "./worktree-path";
import { isRemoteRepositoryKey, parseRemoteRepositoryKey, remoteRepositoryKey } from "./remote-worktree";

/** 子模块状态的界面文字。 */
export const SUBMODULE_STATE_LABEL: Record<SubmoduleState, string> = {
  uninitialized: "未初始化",
  checkedOut: "已检出",
  pointerChanged: "指针变化",
  conflict: "冲突",
};

/** 需要「初始化 / 更新」的子模块：未初始化，或检出的提交与记录不同。 */
export function submoduleNeedsUpdate(entry: SubmoduleEntry): boolean {
  return entry.state === "uninitialized" || entry.state === "pointerChanged";
}

/** 按钮文字：未初始化的是「初始化」，其余是「更新」。 */
export function submoduleActionLabel(entry: SubmoduleEntry): string {
  return entry.state === "uninitialized" ? "初始化" : "更新";
}

/** 改动列表里子模块行的状态说明（来自 porcelain v2 的 S 字段）。 */
export function submoduleChangeLabel(change: SubmoduleChange, entry?: SubmoduleEntry | null): string {
  const parts: string[] = [];
  if (entry?.state === "uninitialized") parts.push("未初始化");
  if (change.commitChanged) parts.push("指针变化");
  if (change.modified) parts.push("内有修改");
  if (change.untracked) parts.push("内有未跟踪文件");
  return parts.length ? `子模块 · ${parts.join("、")}` : "子模块";
}

/**
 * 子模块提交的说明：指针变化时 `oid` 是子模块当前检出的提交，`recordedOid` 是仓库记录、
 * 更新会检出的提交，两者分开写；其他状态的 `oid` 就是仓库记录的提交。
 */
export function submoduleCommitDetail(entry: SubmoduleEntry, length = 8): string {
  const short = (oid: string) => oid.slice(0, length);
  if (entry.state === "pointerChanged") {
    const current = `当前检出 ${short(entry.oid)}`;
    return entry.recordedOid ? `${current} · 仓库记录 ${short(entry.recordedOid)}` : current;
  }
  if (entry.state === "conflict") return "仓库记录的提交有冲突";
  return `仓库记录 ${short(entry.oid)}`;
}

export function submoduleMap(entries: readonly SubmoduleEntry[] | null | undefined): Map<string, SubmoduleEntry> {
  return new Map((entries ?? []).map((entry) => [entry.path, entry]));
}

/**
 * 子模块作为独立仓库打开时的位置：本机仓库按目录自己的分隔符拼接，
 * SSH 远端仓库保持同一台主机，只换远端路径。
 */
export function submoduleRepositoryPath(repository: string, relative: string): string | null {
  const local: string = repository;
  if (isRemoteRepositoryKey(repository)) {
    const parsed = parseRemoteRepositoryKey(repository);
    if (!parsed) return null;
    const base = parsed.path.replace(/[\\/]+$/, "");
    const separator = /^[A-Za-z]:/.test(base) ? "\\" : "/";
    return remoteRepositoryKey(parsed.hostId, `${base}${separator}${relative.split("/").join(separator)}`);
  }
  const separator = local.includes("\\") && !local.includes("/") ? "\\" : "/";
  return joinPath(local, relative.split("/").join(separator));
}

/** 与后端 `submodule_diff` 同一规则：头部有 160000 模式，正文是 `Subproject commit <oid>`。 */
export function submoduleDiffFromPatch(text: string): SubmoduleDiff | null {
  const lines = text.split("\n");
  const firstHunk = lines.findIndex((line) => line.startsWith("@@"));
  const header = firstHunk < 0 ? lines : lines.slice(0, firstHunk);
  const gitlink = header.some((line) =>
    (line.startsWith("index ") && line.endsWith(" 160000"))
    || line === "new file mode 160000"
    || line === "deleted file mode 160000"
    || line === "old mode 160000"
    || line === "new mode 160000");
  if (!gitlink) return null;
  let oldOid: string | null = null;
  let newOid: string | null = null;
  let dirty = false;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("-Subproject commit ")) {
      oldOid = line.slice("-Subproject commit ".length).trim().replace(/-dirty$/, "");
    } else if (line.startsWith("+Subproject commit ")) {
      const value = line.slice("+Subproject commit ".length).trim();
      dirty ||= value.endsWith("-dirty");
      newOid = value.replace(/-dirty$/, "");
    }
  }
  return oldOid === null && newOid === null ? null : { oldOid, newOid, dirty };
}
