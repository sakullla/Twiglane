import {
  addCandidates,
  checkoutKey,
  type Project,
  type WorkspaceCandidate,
  type WorkspaceManifest,
} from "./workspaces";

/** 预览与移除确认仅对当时的清单有效。收藏和分支读取没有改变成员范围。 */
export function membershipKey(project: Project): string {
  const { sourcePath, digest, manifest } = project;
  return JSON.stringify([sourcePath, digest, manifest]);
}

export interface MembershipReview {
  key: string;
  hostId: string;
  remoteKey: string | null;
  repairId: string | null;
  candidates: WorkspaceCandidate[];
  replacedPaths: string[];
  memberName: string | null;
}

/** 与保存使用相同的主机和路径规则，列表计数不会包含重复位置或已纳入的目录。 */
export function reviewMembership(
  project: Project,
  candidates: readonly WorkspaceCandidate[],
  hostId: string,
  remoteKey: string | null,
  repairId: string | null,
): MembershipReview {
  const members = project.manifest.repositories;
  const member = members.find((item) => item.id === repairId);
  if (repairId && !member) throw new Error("此成员已移除，请重新查看项目。");
  const paths = new Map<string, string>();
  const ids = new Set(members.map((item) => item.id));
  for (const item of members) {
    for (const location of item.locations) {
      if (location.hostId === hostId) paths.set(checkoutKey(location.path), item.name);
    }
  }
  const unique = new Map<string, WorkspaceCandidate>();
  for (const candidate of candidates) {
    const key = checkoutKey(candidate.path);
    const seen = unique.get(key);
    if (seen && !seen.error) continue;
    let error = candidate.error;
    if (!error && paths.has(key)) error = `此位置已在项目中（${paths.get(key)}）`;
    if (!error && repairId && candidate.repositoryId && candidate.repositoryId !== repairId
        && (remoteKey || ids.has(candidate.repositoryId))) error = "此位置属于另一个项目仓库。";
    unique.set(key, error ? { ...candidate, error } : candidate);
  }
  return {
    key: membershipKey(project),
    hostId,
    remoteKey,
    repairId,
    memberName: member?.name ?? null,
    candidates: [...unique.values()],
    replacedPaths: member?.locations.filter((item) => item.hostId === hostId).map((item) => item.path) ?? [],
  };
}

export function applyMembership(
  manifest: WorkspaceManifest,
  review: MembershipReview,
  selectedPaths: ReadonlySet<string>,
  replacedPath: string | null,
): WorkspaceManifest {
  const selected = review.candidates.filter((item) => !item.error && selectedPaths.has(item.path));
  const { repairId, hostId, replacedPaths } = review;
  if (selected.length === 0) throw new Error("请先选择一个可用位置。");
  if (!repairId) return addCandidates(manifest, selected, hostId);
  if (selected.length !== 1) throw new Error("每次只能重新关联一个位置。");
  const member = manifest.repositories.find((item) => item.id === repairId);
  if (!member) throw new Error("此成员已移除，请重新查看项目。");
  const index = member.locations.findIndex((item) => item.hostId === hostId && item.path === replacedPath);
  if (replacedPaths.length && index < 0) throw new Error("请选择要替换的原位置。");
  const locations = [...member.locations];
  // 同仓库可以有多个关联工作树。只更新明确选中的旧位置，保留其他工作树与其他主机。
  locations[index < 0 ? locations.length : index] = { hostId, path: selected[0].path };
  return {
    ...manifest,
    repositories: manifest.repositories.map((item) => item === member ? { ...item, locations } : item),
  };
}
