/**
 * 审查完成栏的纯函数模型（R6）。
 *
 * 输入当前来源、意见、交接、Git 结果、工作区与返回状态，输出主次动作、状态分项、
 * 详情与色调。所有文案集中在这里：
 * - 交接只是「已准备、等待 Cliora 确认」，从不声称已发送给 Agent、已执行或修复完成；
 * - Git 结果与工作区状态分开成项，unknown 绝不说成干净；
 * - 阅读进度不等于批准，这里不出现「批准」。
 */

export type ReviewSourceKind = "local" | "remote" | "standalone" | "none";

export type ReviewHandoffState =
  | { state: "idle" }
  | { state: "preparing" }
  | { state: "prepared"; feedbackId: string; commentCount: number }
  | { state: "failed"; message: string };

export type ReviewGitResult =
  | { kind: "none" }
  | { kind: "committed"; oid: string }
  | { kind: "merged"; oid: string };

export type ReviewWorktreeState =
  | { state: "clean" }
  | { state: "dirty"; count: number | null }
  | { state: "unknown" };

export type ReviewReturnState =
  | { state: "idle" }
  | { state: "returning" }
  | { state: "returned"; revision: number }
  | { state: "failed"; message: string };

export interface ReviewCompletionInput {
  source: ReviewSourceKind;
  /** 当前批次里的意见数。 */
  commentCount: number;
  /** 当前批次里还没送回的意见数（省略时视为全部未送回）。 */
  unsentCount?: number;
  draftCount: number;
  /** 已失效、不会送回的意见数。 */
  staleCount: number;
  handoff: ReviewHandoffState;
  gitResult: ReviewGitResult;
  /** 当前工作区的实时状态：返回之后仍按真实工作区显示，不冻结成返回时的快照。 */
  worktree: ReviewWorktreeState;
  returnState: ReviewReturnState;
  /** 最近一次返回时带给 Cliora 的工作区状态：只在详情里作为「上次返回时」的说明。 */
  returnedWorktree?: ReviewWorktreeState | null;
  /** 范围前进（提交、合入、内容改写）之前已经准备好的交接批次号：只在详情里说明，不算当前交接。 */
  earlierFeedbackId?: string | null;
  writeLocked: boolean;
  writeLockedReason?: string | null;
  /** 当前能否准备送回（例如范围已读取、代次未落后）。 */
  canFeedback: boolean;
  feedbackBlockedReason?: string | null;
  /** 本地独立审阅（standalone）的展示范围与进度信息。 */
  reviewLabel?: string | null;
  reviewedCount?: number;
  totalFiles?: number;
  exportBusy?: boolean;
}

export type ReviewCompletionTone = "neutral" | "info" | "success" | "warn" | "error";

export interface ReviewCompletionAction {
  id: "feedback" | "return" | "copy-markdown" | "export-markdown";
  label: string;
  disabled: boolean;
  /** 禁用原因或动作说明（用作 title）。 */
  reason: string | null;
}

export interface ReviewCompletionStatusItem {
  id: "comments" | "drafts" | "stale" | "handoff" | "git" | "worktree" | "return" | "source";
  label: string;
  tone: ReviewCompletionTone;
}

export interface ReviewCompletionModel {
  primary: ReviewCompletionAction | null;
  secondary: ReviewCompletionAction | null;
  statusItems: ReviewCompletionStatusItem[];
  detailItems: string[];
  tone: ReviewCompletionTone;
}

/** 说明行固定保留：交接与返回都需要 Cliora 侧确认/复核。 */
export const COMPLETION_CONFIRM_NOTE = "先在 Cliora 确认";
export const COMPLETION_VERIFY_NOTE = "结果待 Cliora 复核";

const DEFAULT_LOCK_REASON = "当前有操作正在进行，稍后再试。";
const REMOTE_FEEDBACK_REASON = "远程审查来源暂不支持送回意见，可以直接返回 Cliora。";

/** 失败原因并进一句话里：去掉句末标点，空原因给出可读的兜底。 */
export function failureReason(message: string): string {
  return message.trim().replace(/[。.；;\s]+$/u, "") || "没有给出原因";
}

function shortOid(oid: string): string {
  return oid.slice(0, 7);
}

function gitItem(result: ReviewGitResult): ReviewCompletionStatusItem {
  if (result.kind === "committed") return { id: "git", label: `已提交 ${shortOid(result.oid)}（待复核）`, tone: "neutral" };
  if (result.kind === "merged") return { id: "git", label: `已合入 ${shortOid(result.oid)}（待复核）`, tone: "neutral" };
  return { id: "git", label: "本次没有提交或合入", tone: "neutral" };
}

function returnedWorktreeText(worktree: ReviewWorktreeState): string {
  if (worktree.state === "clean") return "上次返回时工作区没有未提交的改动";
  if (worktree.state === "dirty") {
    return worktree.count !== null && worktree.count > 0
      ? `上次返回时工作区有 ${worktree.count} 个未提交的改动`
      : "上次返回时工作区有未提交的改动";
  }
  return "上次返回时没有读到工作区状态";
}

function worktreeItem(worktree: ReviewWorktreeState): ReviewCompletionStatusItem {
  if (worktree.state === "clean") return { id: "worktree", label: "工作区没有未提交的改动", tone: "neutral" };
  if (worktree.state === "dirty") {
    const label = worktree.count !== null && worktree.count > 0 ? `工作区还有 ${worktree.count} 个未提交的改动` : "工作区还有未提交的改动";
    return { id: "worktree", label, tone: "warn" };
  }
  return { id: "worktree", label: "没有读到工作区状态（按未知处理）", tone: "warn" };
}

export function reviewCompletion(input: ReviewCompletionInput): ReviewCompletionModel {
  if (input.source === "none") {
    return {
      primary: null,
      secondary: null,
      statusItems: [{ id: "source", label: "没有审查来源", tone: "neutral" }],
      detailItems: ["从 Cliora 发起审查，或在改动视图/对比中启动本地独立审阅后，这里会显示可用动作。"],
      tone: "neutral",
    };
  }

  if (input.source === "standalone") {
    const comments = Math.max(0, input.commentCount);
    const drafts = Math.max(0, input.draftCount);
    const stale = Math.max(0, input.staleCount);
    const exporting = Boolean(input.exportBusy);

    const statusItems: ReviewCompletionStatusItem[] = [];
    if (comments > 0) {
      statusItems.push({ id: "comments", label: `${comments} 条行内批注`, tone: "neutral" });
    } else {
      statusItems.push({ id: "comments", label: "还没有行内批注", tone: "neutral" });
    }
    if (drafts > 0) statusItems.push({ id: "drafts", label: `${drafts} 条草稿未保存`, tone: "warn" });
    if (stale > 0) statusItems.push({ id: "stale", label: `${stale} 条批注已过期，仅保留作参考`, tone: "warn" });
    statusItems.push({ id: "source", label: "本地独立审阅（只读 · 不发送至 Cliora）", tone: "neutral" });

    const detailItems: string[] = [
      "本地独立审阅全程只读，不会修改工作区、暂存区或提交历史，也不向 Cliora 发送任何回执。",
      "已审阅进度与行内批注仅保存在当前应用会话内存中，可通过复制或导出 Markdown 留存。",
    ];
    if (input.reviewLabel) detailItems.push(`当前审阅范围：${input.reviewLabel}`);
    if (typeof input.totalFiles === "number" && typeof input.reviewedCount === "number") {
      detailItems.push(`阅读进度：已看 ${input.reviewedCount} / ${input.totalFiles} 个文件`);
    }

    const exportAction: ReviewCompletionAction = {
      id: "export-markdown",
      label: exporting ? "正在导出…" : "导出 Markdown…",
      disabled: exporting,
      reason: exporting ? "正在保存 Markdown 审阅意见…" : "将当前审阅范围、文件清单、进度与全部行内批注保存为 Markdown 文件",
    };
    const copyAction: ReviewCompletionAction = {
      id: "copy-markdown",
      label: "复制 Markdown",
      disabled: exporting,
      reason: exporting ? "正在导出，请稍候。" : "将当前审阅意见整理为 Markdown 并复制到剪贴板",
    };

    const tone: ReviewCompletionTone = exporting ? "info" : drafts > 0 || stale > 0 ? "warn" : "neutral";
    return {
      primary: exportAction,
      secondary: copyAction,
      statusItems,
      detailItems,
      tone,
    };
  }

  const comments = Math.max(0, input.commentCount);
  const unsent = Math.min(comments, Math.max(0, input.unsentCount ?? comments));
  const drafts = Math.max(0, input.draftCount);
  const stale = Math.max(0, input.staleCount);
  const preparing = input.handoff.state === "preparing";
  const returning = input.returnState.state === "returning";
  const busy = preparing || returning;
  const remote = input.source === "remote";
  /** 返回成功但带回的工作区状态未知：不是单纯的成功，常驻那一句要说明原因与下一步。 */
  const returnedUnknown =
    input.returnState.state === "returned" && (input.returnedWorktree ?? input.worktree).state === "unknown";

  const lockReason = input.writeLocked ? input.writeLockedReason || DEFAULT_LOCK_REASON : null;
  const busyReason = preparing ? "正在准备意见交接，请稍候。" : returning ? "正在返回 Cliora，请稍候。" : null;

  // 送回意见：远程来源不可用；没有意见时不作为动作出现。
  let feedback: ReviewCompletionAction | null = null;
  if (comments > 0) {
    const blocked = remote
      ? REMOTE_FEEDBACK_REASON
      : busyReason ?? lockReason ?? (input.canFeedback ? null : input.feedbackBlockedReason || "当前不能准备送回意见。");
    const label = preparing
      ? "正在准备…"
      : input.handoff.state === "failed"
        ? `重试送回 ${comments} 条意见`
        : unsent === 0
          ? `再次送回 ${comments} 条意见`
          : `送回 ${comments} 条意见`;
    feedback = {
      id: "feedback",
      label,
      disabled: blocked !== null,
      reason: blocked ?? `准备这 ${comments} 条意见并打开 Cliora 预览；${COMPLETION_CONFIRM_NOTE}后才会发送。`,
    };
  }

  const returnBlocked = busyReason ?? lockReason;
  const returnAction: ReviewCompletionAction = {
    id: "return",
    label: returning ? "正在返回…" : input.returnState.state === "failed" ? "重试返回 Cliora" : "返回 Cliora",
    disabled: returnBlocked !== null,
    reason: returnBlocked ?? `把 Git 结果与工作区状态带回 Cliora；${COMPLETION_VERIFY_NOTE}。`,
  };

  // 有尚未送回的意见（且本地来源）时，送回是主动作；否则返回是主动作。
  const feedbackFirst = feedback !== null && !remote && unsent > 0;
  const primary = feedbackFirst ? feedback : returnAction;
  const secondary = feedbackFirst ? returnAction : feedback;

  const statusItems: ReviewCompletionStatusItem[] = [];
  if (comments > 0) {
    statusItems.push({
      id: "comments",
      label: unsent > 0 && unsent < comments ? `${comments} 条意见（${unsent} 条未送回）` : `${comments} 条意见`,
      tone: "neutral",
    });
  } else if (!remote) {
    statusItems.push({ id: "comments", label: "没有待送回的意见", tone: "neutral" });
  }
  if (drafts > 0) statusItems.push({ id: "drafts", label: `${drafts} 条草稿未保存`, tone: "warn" });
  if (stale > 0) statusItems.push({ id: "stale", label: `${stale} 条意见已失效，不会送回`, tone: "warn" });

  if (input.handoff.state === "preparing") {
    statusItems.push({ id: "handoff", label: "正在准备意见交接…", tone: "info" });
  } else if (input.handoff.state === "prepared") {
    statusItems.push({
      id: "handoff",
      label: `已准备 ${input.handoff.commentCount} 条意见，已打开 Cliora 等待确认`,
      tone: "success",
    });
  } else if (input.handoff.state === "failed") {
    statusItems.push({ id: "handoff", label: `意见没有准备好：${failureReason(input.handoff.message)}。Cliora 没有被唤起，意见仍保留，可以重试送回`, tone: "error" });
  }

  statusItems.push(gitItem(input.gitResult));
  statusItems.push(worktreeItem(input.worktree));

  if (input.returnState.state === "returning") {
    statusItems.push({ id: "return", label: "正在返回 Cliora…", tone: "info" });
  } else if (input.returnState.state === "returned" && returnedUnknown) {
    const times = `已返回 Cliora（第 ${input.returnState.revision} 次）`;
    statusItems.push({
      id: "return",
      label: remote
        ? `${times}，但没有读到远端工作区状态。请在 Cliora 复核工作区`
        : `${times}，但这次没有读到工作区状态${input.returnedWorktree?.state === "unknown" ? "，已按未知发送" : ""}。请在 Cliora 复核，或刷新仓库后再次返回`,
      tone: "warn",
    });
  } else if (input.returnState.state === "returned") {
    statusItems.push({ id: "return", label: `已返回 Cliora（第 ${input.returnState.revision} 次），${COMPLETION_VERIFY_NOTE}`, tone: "success" });
  } else if (input.returnState.state === "failed") {
    statusItems.push({ id: "return", label: `没有返回 Cliora：${failureReason(input.returnState.message)}。意见与草稿仍保留，可以重试返回`, tone: "error" });
  }

  const detailItems: string[] = [COMPLETION_CONFIRM_NOTE, COMPLETION_VERIFY_NOTE];
  if (input.handoff.state === "prepared") detailItems.push(`交接批次 ${input.handoff.feedbackId.slice(0, 8)}，只在 Cliora 预览里确认后才会发送。`);
  if (input.earlierFeedbackId) {
    detailItems.push(`范围变化前准备的批次 ${input.earlierFeedbackId.slice(0, 8)} 不属于当前批次；是否发送以 Cliora 预览为准。`);
  }
  if (input.returnState.state === "returned" && input.returnedWorktree) {
    detailItems.push(`${returnedWorktreeText(input.returnedWorktree)}（以 Cliora 复核为准；上面显示的是当前工作区）。`);
  }
  if (remote) detailItems.push(REMOTE_FEEDBACK_REASON);
  if (input.gitResult.kind !== "none") detailItems.push(`完整提交 ${input.gitResult.oid}`);
  if (lockReason) detailItems.push(lockReason);
  if (!remote && comments > 0 && !input.canFeedback && input.feedbackBlockedReason) detailItems.push(input.feedbackBlockedReason);

  const tone: ReviewCompletionTone =
    input.handoff.state === "failed" || input.returnState.state === "failed"
      ? "error"
      : busy
        ? "info"
        : drafts > 0 || stale > 0 || returnedUnknown
          ? "warn"
          : input.handoff.state === "prepared" || input.returnState.state === "returned"
            ? "success"
            : "neutral";

  return { primary, secondary, statusItems, detailItems, tone };
}

/**
 * 完成栏只占一行：从模型的状态分项里挑一条最关键的作为常驻状态，其余全部进详情。
 *
 * 优先级（高 → 低）：交接/返回失败 > 进行中（准备交接、正在返回） > 已返回但工作区未知 > 草稿未保存 > 意见已失效
 * > 已准备交接 / 已返回 > 意见数 > Git 结果（有提交或合入时） > 工作区有改动或未知
 * > 「没有待送回的意见」 > 其他（工作区干净、本次没有提交）。
 * 只是挑选，不改任何一条的文案或色调：措辞约束仍由 reviewCompletion 保证。
 */
export function primaryStatus(model: ReviewCompletionModel): ReviewCompletionStatusItem | null {
  const items = model.statusItems;
  if (items.length === 0) return null;
  const isFlow = (item: ReviewCompletionStatusItem) => item.id === "handoff" || item.id === "return";
  const rank = (item: ReviewCompletionStatusItem): number => {
    if (isFlow(item) && item.tone === "error") return 0;
    if (isFlow(item) && item.tone === "info") return 1;
    if (isFlow(item) && item.tone === "warn") return 1.5;
    if (item.id === "drafts") return 2;
    if (item.id === "stale") return 3;
    if (isFlow(item)) return 4;
    const none = item.label.startsWith("没有") || item.label.startsWith("本次没有") || item.label.startsWith("还没有");
    if (item.id === "comments" && !none) return 5;
    if (item.id === "git" && !none) return 6;
    if (item.id === "worktree" && item.tone !== "neutral") return 7;
    if (item.id === "comments") return 8;
    return 9;
  };
  let best = items[0];
  for (const item of items) if (rank(item) < rank(best)) best = item;
  return best;
}

/** 常驻那一句之外还有几条警告或失败：完成栏给出数量，它们不会无声地留在详情里。 */
export function hiddenAlerts(model: ReviewCompletionModel): number {
  const shown = primaryStatus(model);
  return model.statusItems.filter((item) => item !== shown && (item.tone === "warn" || item.tone === "error")).length;
}

/** 完成栏全部可见文案（测试与审计用）。 */
export function completionTexts(model: ReviewCompletionModel): string[] {
  return [
    model.primary?.label,
    model.primary?.reason,
    model.secondary?.label,
    model.secondary?.reason,
    ...model.statusItems.map((item) => item.label),
    ...model.detailItems,
  ].filter((text): text is string => typeof text === "string" && text !== "");
}
