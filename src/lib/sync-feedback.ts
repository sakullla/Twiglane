/** Persist only the failure category. The full redacted error belongs to the current operation. */
export function syncAdvice(input: {
  detached: boolean;
  upstreamMissing: boolean;
  ahead: number;
  behind: number;
  failure?: string | null;
  live: boolean;
}): string {
  const { failure, ahead, behind } = input;
  if (failure === "push") return "提交已完成，回到改动视图核对推送结果，重试时只推送。";
  if (failure === "offline") return "远程连接已断开，重新连接后请获取最新状态。";
  if (failure === "diverged") return "已分叉，拉取时可预览双方提交，再选择合并或变基。";
  if (failure === "auth") return "认证失败，重试原操作时可重新登录。";
  if (failure === "write_pending" || failure === "pull_unverified") return "写入结果待核对，请先重新连接并刷新仓库。";
  if (failure === "conflict" || failure === "unmerged") return "请先在改动视图处理冲突。";
  if (failure === "push_rejected") return "推送被拒，请先获取更新并检查远程提交。";
  if (failure === "network" || failure === "timeout") return "连接失败，请检查网络后重新获取。";
  if (input.detached) return "先切换到本地分支，再拉取或推送。";
  if (input.upstreamMissing) return "可发布当前分支，或在远程管理中关联上游。";
  if (failure) return "上次同步失败，请检查远程设置并重新获取。";
  if (ahead && behind) return "已分叉，拉取时可先预览双方提交，再选择合并或变基。";
  if (!input.live) return "先获取更新，核对远程记录。";
  if (behind) return "可拉取上游提交，快进前请确认本地改动。";
  if (ahead) return "推送前可在下方核对待推送提交。";
  return "";
}
