import { api } from "./api";
import type { ChangeRequestDraft, ChangeRequestPrepare, MergePreview } from "./types";

export type TrackingPreview = MergePreview & { sourceOid: string; baseOid: string };

export async function readTrackingPreview(
  path: string,
  request: ChangeRequestPrepare,
  targetBranch: string,
  generation: number,
  nextId: () => number,
): Promise<{ draft: ChangeRequestDraft; preview: TrackingPreview | null }> {
  const { remote, sourceBranch } = request;
  if (typeof api.mergePreview !== "function") {
    return { draft: await api.changeRequestDraft(path, remote, sourceBranch, targetBranch, generation, nextId()), preview: null };
  }
  const prefix = "refs/remotes/" + remote + "/";
  const source = prefix + sourceBranch;
  const target = prefix + targetBranch;
  const result = await api.mergePreview(path, source, target, generation, nextId());
  if (result.generation !== generation || result.source !== source || result.target !== target) {
    throw new Error("比较范围已变化，请重新读取。");
  }
  const { baseOid, sourceOid } = result;
  if (result.blocker !== "tracking_preview" || result.canStart || !baseOid || !sourceOid) {
    throw new Error("当前组件无法预览远程跟踪分支。使用 SSH 时请升级远端组件。");
  }
  // 生成说明与文件清单来自同一次版本读取。只按已固定的提交号补读单条正文。
  const commits = result.commits.map((item) => ({ subject: item.summary, body: "" }));
  if (result.incoming === 1 && commits.length === 1 && typeof api.commitDetail === "function") {
    const oid = result.commits[0].oid;
    try {
      const detail = await api.commitDetail(path, oid, null, generation, nextId());
      if (detail.generation === generation && detail.commit.oid === oid) commits[0].body = detail.body;
    } catch {
      // 正文读取失败不丢掉已核对的文件与提交标题。
    }
  }
  return {
    draft: { commits, truncated: result.incoming > commits.length },
    preview: { ...result, baseOid, sourceOid },
  };
}
