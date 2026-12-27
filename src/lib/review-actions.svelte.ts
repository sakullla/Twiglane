/**
 * 审查相关的处理函数（从 App.svelte 迁出，行为不变）。
 *
 * App 只负责接线：把当前仓库、任务范围、提示与确认等能力以 host 的形式交进来，
 * 这里集中保存意见 CRUD、准备送回、审阅进度重验、来源选择/关闭/返回以及来源菜单的
 * 文案与排序。所有防护（代次、序号、来源核对、写锁）逐条照搬原实现。
 */
import { api } from "./api";
import { normalizeError } from "./errors";
import {
  clioraBaseline,
  clioraReturnNotice,
  clioraReturnOutcome,
  clioraReview,
  clioraSourceEpoch,
  clioraSourceMatches,
  forgetClioraReview,
  hydrateClioraReviews,
  selectClioraSource,
  type ClioraReviewSource,
} from "./cliora-review.svelte";
import {
  addComment as addCommentRecord,
  adoptCommentScope,
  commentDraft,
  commentDraftCount,
  commentScopeKey,
  commentsIn,
  deleteComment as deleteCommentRecord,
  editComment as editCommentRecord,
  feedbackComments,
  forgetComments,
  hasCommentDraft,
  previewComments,
  recordPreparedComments,
  snapshotPreparedComments,
  staleBatches,
  unsentComments,
  type CommentScope,
  type ReviewCommentAnchor,
} from "./review-comments.svelte";
import { tick } from "svelte";
import { failureReason, type ReviewHandoffState, type ReviewReturnState, type ReviewWorktreeState } from "./review-completion";
import {
  applyReviewReverificationIn,
  forgetReviewScopeIn,
  localReviewScope,
  reviewTokens,
  type ReviewTarget,
} from "./review-progress.svelte";
import {
  closeLocalReview,
  isLocalReviewId,
  type LocalReviewSession,
} from "./local-review.svelte";
import { forgetWorkbenchState } from "./review-workbench.svelte";
import { hueOf } from "./ui";
import { checkoutKey, projectInitial, type Projects } from "./workspaces";
import type { FileChange, OpenedRepository } from "./types";

/**
 * 这次失败或未知结果的具体原因是否已经写在眼前的完成栏上。按实际画面判断：审查视图没打开、来源已切换、
 * 范围已前进、被弹窗或追溯窗口盖住、或常驻的是另一条状态时都返回 false，由调用方弹出提示。
 */
export async function shownOnBar(id: "handoff" | "return", tone: "error" | "warn", text: string): Promise<boolean> {
  if (typeof document === "undefined") return false;
  await tick();
  const item = document.querySelector<HTMLElement>(
    `.workbench-view[data-active="true"] .review-completion-status [data-status="${id}"][data-tone="${tone}"]`,
  );
  if (!item || !item.textContent?.includes(text)) return false;
  if (document.querySelector("[data-modal-backdrop], .modal-backdrop, .blame-layer")) return false;
  return item.checkVisibility?.({ visibilityProperty: true }) ?? true;
}

/**
 * 为本地独立 worktree 审阅（SSH 远端仓库或 unborn 仓库）生成单文件快照 token：
 * 兼容部分暂存文件（同时读取 staged 与 unstaged 两侧快照，任一侧变化即触发已审阅失效）。
 */
export async function worktreeFallbackToken(
  worktree: string,
  file: FileChange,
  generation: number,
  nextId: () => number,
): Promise<string | null> {
  const hasStaged = file.staged !== "none";
  const hasUnstaged = file.unstaged !== "none" || file.untracked || file.unmerged;
  const parts: string[] = [];
  if (hasStaged) {
    const stagedDiff = await api.loadDiff(worktree, file.path, true, generation, nextId(), file.originalPath ?? null, 0, 1);
    if (!stagedDiff.snapshot) return null;
    parts.push(`staged:${stagedDiff.snapshot}`);
  }
  if (hasUnstaged || !hasStaged) {
    const unstagedDiff = await api.loadDiff(worktree, file.path, false, generation, nextId(), file.originalPath ?? null, 0, 1);
    if (!unstagedDiff.snapshot) return null;
    parts.push(`unstaged:${unstagedDiff.snapshot}`);
  }
  return parts.length > 0 ? parts.join("|") : null;
}

/**
 * 任务页报告的已解析范围。`generation` 是这次读取被校验过的仓库代次：起点、HEAD 与
 * 未提交状态的形状都没变、只有已修改文件的内容被改写时，rangeVersion 不变而代次前进。
 * 任务快照 token、审阅进度与行意见都以它为身份，旧结论不会挂到已经变化的内容上。
 */
export interface TaskScopeSnapshot {
  worktree: string;
  baselineOid: string;
  headOid: string;
  rangeVersion: string;
  generation: number;
}

/** App 交给审查处理函数的能力：全部是读取当前值的函数，保证 await 之后读到的是最新状态。 */
export interface ReviewActionsHost {
  opened(): OpenedRepository | null;
  taskScope(): TaskScopeSnapshot | null;
  taskTarget(): ReviewTarget | null;
  commentScope(): CommentScope | null;
  commentScopeOutdated(): boolean;
  nextId(): number;
  notice(message: string, tone?: "ok" | "warn"): void;
  showError(error: unknown): void;
  setTaskReviewNote(message: string): void;
  /**
   * 任务范围重验后被自动撤销的文件与逐文件原因：工作台在队列行上说明「内容变化 / 路径消失 /
   * 无法确认」。可选；不接线时只有汇总说明。
   */
  setTaskReviewInvalidations?(items: { path: string; reason: string; kind: "changed" | "missing" | "unconfirmed" }[]): void;
  confirmEditorLeave(purpose: string): Promise<boolean>;
  /**
   * 当前来源有写了内容的意见草稿时，切换来源、返回 Cliora 与准备送回之前先确认（可取消）。
   * 草稿不会随送回或返回发出；切换来源时草稿仍留在原来源。可选；不接线时不拦截。
   */
  confirmCommentDraft?(purpose: CommentDraftPurpose): Promise<boolean>;
  refresh(): Promise<boolean>;
  switchBlocked(): boolean;
  openRecent(path: string): Promise<unknown>;
  openTaskReview(baseline: string | null): void;
  closeTask(): void;
  closeReviewManager(refocus: boolean): void;
  clearSourcesNotice(): void;
  /** 当前来源被关闭：撤下任务范围，工作台转到「没有审查来源」状态。不自动选择其他来源。 */
  clearTaskReview?(): void;
}

/** 需要先确认意见草稿的动作。 */
export type CommentDraftPurpose = "switch" | "return" | "feedback";

/** 来源本身的问题：已失效（原生不再认识）或协议版本不兼容。工作台据此显示整页状态。 */
export interface ReviewSourceIssue {
  kind: "expired" | "version";
  message: string;
}

/** 关闭某个来源会丢掉的内容：未送回的意见与意见草稿。 */
export interface ReviewCloseImpact {
  reviewId: string;
  unsent: number;
  drafts: number;
  /** 可复制的文字：未送回意见的预览与草稿正文。 */
  text: string;
}

const SOURCE_EXPIRED_CODES = new Set(["source_expired"]);
const SOURCE_VERSION_CODES = new Set(["unsupported_version"]);

function samePath(a: string, b: string): boolean {
  return checkoutKey(a) === checkoutKey(b);
}

export class ReviewActions {
  /** 正在准备送回意见：防重入，界面据此禁用按钮。 */
  feedbackPreparing = $state(false);
  /**
   * 每个来源最近一次准备送回的结论（成功或失败），连同当时的意见范围键：只在同一来源、
   * 同一范围里展示；切到别的来源或范围前进（提交、合入、内容改写）后不再显示。
   * 新增/编辑/删除意见时收起。
   */
  private feedbackNotices = $state<Record<string, { key: string; text: string }>>({});
  /** 交接状态是在哪个意见范围里产生的：范围前进后这次交接不再代表当前批次。 */
  private handoffKeys = $state<Record<string, string>>({});
  /** 正在返回 Cliora：防重入，准备与返回互斥。 */
  returning = $state(false);
  /** 按 reviewId 保存的交接、返回与来源问题：迟到的响应只写回自己的来源，不覆盖新来源。 */
  handoffs = $state<Record<string, ReviewHandoffState>>({});
  returns = $state<Record<string, ReviewReturnState>>({});
  returnedWorktree = $state<Record<string, ReviewWorktreeState>>({});
  sourceIssues = $state<Record<string, ReviewSourceIssue>>({});
  /** 每个来源最近一次生效的意见范围：非当前来源关闭时据此计算未送回的意见。 */
  private scopes = $state<Record<string, CommentScope>>({});
  private returnCounts: Record<string, number> = {};
  private taskReviewSerial = 0;

  constructor(private readonly host: ReviewActionsHost) {}

  handoffOf(reviewId: string | null | undefined): ReviewHandoffState {
    return (reviewId && this.handoffs[reviewId]) || { state: "idle" };
  }

  returnOf(reviewId: string | null | undefined): ReviewReturnState {
    return (reviewId && this.returns[reviewId]) || { state: "idle" };
  }

  /** 当前来源当前范围的交接结论；别的来源或已经前进的范围返回 null。 */
  feedbackNoticeFor(scope: CommentScope | null | undefined): string | null {
    if (!scope) return null;
    const notice = this.feedbackNotices[scope.reviewId];
    return notice && notice.key === commentScopeKey(scope) ? notice.text : null;
  }

  /**
   * 当前范围里的交接状态：交接产生之后范围前进了（提交、合入、内容改写），那一批意见已整体
   * 失效，这次交接不再代表当前批次，按 idle 处理；准备中的状态照常显示。
   */
  handoffIn(reviewId: string | null | undefined, scope: CommentScope | null | undefined): ReviewHandoffState {
    const handoff = this.handoffOf(reviewId);
    if (!reviewId || handoff.state === "idle" || handoff.state === "preparing") return handoff;
    const key = this.handoffKeys[reviewId];
    if (key === undefined) return handoff;
    return scope && scope.reviewId === reviewId && commentScopeKey(scope) === key ? handoff : { state: "idle" };
  }

  /** 范围前进前已经准备好的批次号（只用于详情说明是否发送以 Cliora 为准）；没有则为 null。 */
  earlierHandoff(reviewId: string | null | undefined, scope: CommentScope | null | undefined): string | null {
    const handoff = this.handoffOf(reviewId);
    if (!reviewId || handoff.state !== "prepared") return null;
    return this.handoffIn(reviewId, scope).state === "idle" ? handoff.feedbackId : null;
  }

  private setFeedbackNotice(scope: CommentScope, text: string): void {
    this.feedbackNotices = { ...this.feedbackNotices, [scope.reviewId]: { key: commentScopeKey(scope), text } };
  }

  private clearFeedbackNotice(reviewId: string | null | undefined): void {
    if (!reviewId || !Object.hasOwn(this.feedbackNotices, reviewId)) return;
    const next = { ...this.feedbackNotices };
    delete next[reviewId];
    this.feedbackNotices = next;
  }

  issueOf(reviewId: string | null | undefined): ReviewSourceIssue | null {
    return (reviewId && this.sourceIssues[reviewId]) || null;
  }

  /** 有写了内容的意见草稿时先问一次；没有草稿或没接线时直接放行。 */
  private async draftCleared(reviewId: string | null | undefined, purpose: CommentDraftPurpose): Promise<boolean> {
    if (!reviewId || !hasCommentDraft(reviewId) || !this.host.confirmCommentDraft) return true;
    return this.host.confirmCommentDraft(purpose);
  }

  /** 记住来源的当前意见范围（App 在 commentScope 变化时调用）。 */
  rememberScope(scope: CommentScope | null): void {
    if (!scope) return;
    const known = this.scopes[scope.reviewId];
    if (known && commentScopeKey(known) === commentScopeKey(scope)) return;
    this.scopes = { ...this.scopes, [scope.reviewId]: scope };
  }

  /** 某来源当前批次的意见数与未送回数；没有读到过范围时都是 0。 */
  commentCounts(reviewId: string): { comments: number; unsent: number } {
    const scope = this.scopes[reviewId];
    if (!scope) return { comments: 0, unsent: 0 };
    return { comments: commentsIn(scope).length, unsent: unsentComments(scope).length };
  }

  /** 关闭前的影响：未送回意见与草稿。两者都为 0 时关闭不需要确认。 */
  closeImpact(reviewId: string): ReviewCloseImpact {
    const scope = this.scopes[reviewId];
    const unsent = scope ? unsentComments(scope) : [];
    const drafts = commentDraftCount(reviewId);
    const parts: string[] = [];
    if (unsent.length > 0) parts.push(previewComments(unsent));
    const draft = commentDraft(reviewId);
    if (drafts > 0 && draft) parts.push("（草稿）" + (draft.anchor ? draft.anchor.path + "\n" : "") + draft.body.trim());
    return { reviewId, unsent: unsent.length, drafts, text: parts.join("\n\n") };
  }

  private forgetLocal(reviewId: string): void {
    const drop = <T>(record: Record<string, T>): Record<string, T> => {
      if (!Object.hasOwn(record, reviewId)) return record;
      const next = { ...record };
      delete next[reviewId];
      return next;
    };
    this.handoffs = drop(this.handoffs);
    this.handoffKeys = drop(this.handoffKeys);
    this.feedbackNotices = drop(this.feedbackNotices);
    this.returns = drop(this.returns);
    this.returnedWorktree = drop(this.returnedWorktree);
    this.sourceIssues = drop(this.sourceIssues);
    this.scopes = drop(this.scopes);
    delete this.returnCounts[reviewId];
  }

  /** 失败码说明来源本身不再成立时，记到这个来源上，工作台显示整页状态。 */
  private noteSourceIssue(reviewId: string, error: unknown): void {
    const failure = normalizeError(error);
    const kind = SOURCE_EXPIRED_CODES.has(failure.code) ? "expired" : SOURCE_VERSION_CODES.has(failure.code) ? "version" : null;
    if (!kind) return;
    this.sourceIssues = { ...this.sourceIssues, [reviewId]: { kind, message: failure.message } };
  }

  /**
   * 任务范围的重验：只重验已标记路径，token 相同保留；内容、暂存、未跟踪、冲突或
   * 删除状态变化只撤销受影响的那条，其他进度、草稿与真实暂存都不动。
   */
  async reverifyTaskReviewed(): Promise<void> {
    const host = this.host;
    const scope = host.taskScope();
    const target = host.taskTarget();
    if (!scope || !target) return;
    // compare 模式是不可变提交范围，无需按工作区 token 重验；unborn 仓库走工作区 diff 快照重验。
    if (scope.rangeVersion.startsWith("compare:")) return;
    const marked = Object.keys(reviewTokens(target));
    if (marked.length === 0) return;
    const serial = ++this.taskReviewSerial;
    const results: { path: string; token: string | null; reason?: string }[] = [];
    /** 逐文件的撤销分类：token 变化 = 内容变化；不再有净改动或已删除 = 路径消失；其余 = 无法确认。 */
    const kinds = new Map<string, "changed" | "missing" | "unconfirmed">();
    const isWorktreeFallback =
      scope.rangeVersion.startsWith("worktree:") || scope.baselineOid === "unborn" || scope.headOid === "unborn";
    for (const path of marked) {
      try {
        if (isWorktreeFallback) {
          const file = host.opened()?.snapshot.files.find((entry) => entry.path === path);
          if (!file) {
            results.push({ path, token: null, reason: "工作区中不再存在该改动文件" });
            kinds.set(path, "missing");
          } else {
            const snap = await worktreeFallbackToken(scope.worktree, file, host.opened()?.generation ?? 0, () => host.nextId());
            results.push({
              path,
              token: snap,
              reason: snap ? "文件内容或改动已变化" : "无法确认文件快照",
            });
            kinds.set(path, snap ? "changed" : "unconfirmed");
          }
        } else {
          const result = await api.taskReviewToken(
            scope.worktree,
            scope.baselineOid,
            scope.headOid,
            path,
            host.opened()?.generation ?? 0,
            host.nextId(),
          );
          results.push({
            path,
            token: result.state === "current" ? result.token : null,
            reason: result.message,
          });
          kinds.set(
            path,
            result.state === "current" ? "changed" : result.state === "missing" || result.state === "unchanged" ? "missing" : "unconfirmed",
          );
        }
      } catch (error) {
        const failure = normalizeError(error);
        if (failure.code === "stale") return;
        results.push({ path, token: null, reason: `无法确认快照：${failure.message}` });
        kinds.set(path, "unconfirmed");
      }
      const latest = host.taskScope();
      if (
        serial !== this.taskReviewSerial ||
        latest?.worktree !== scope.worktree ||
        latest?.baselineOid !== scope.baselineOid ||
        latest?.headOid !== scope.headOid
      ) {
        return;
      }
    }
    const invalidations = applyReviewReverificationIn(target, results);
    if (invalidations.length > 0) {
      host.setTaskReviewNote(`${invalidations.length} 个文件的快照已变化，已撤销对应的已审阅标记。`);
      host.setTaskReviewInvalidations?.(
        invalidations.map((item) => ({ path: item.path, reason: item.reason, kind: kinds.get(item.path) ?? "unconfirmed" })),
      );
    }
  }

  /**
   * 任务页报告新范围之后（App 已写入 taskScope）：范围或读取代次变了，上一批意见整体失效，
   * 不猜新行号；范围清空时收起交接结论；有范围就重验已标记路径。
   */
  afterTaskScope(scope: TaskScopeSnapshot | null): void {
    const comment = this.host.commentScope();
    if (scope && comment) adoptCommentScope(comment);
    if (scope) void this.reverifyTaskReviewed();
  }

  /** 新增一条行意见：只写当前运行期内存，不改 Git、不发送提示词。 */
  addComment(anchor: ReviewCommentAnchor, body: string): void {
    const scope = this.host.commentScope();
    if (!scope) throw new Error("当前没有任务范围，这条意见没有保存。");
    // 读取代次落后时先别往过期批次里写：那批意见马上会整体失效，写了也会丢。
    // 不可变的 compare: 提交范围不受工作区代次推进影响，与 reverifyTaskReviewed 保持同一不变量。
    if (!scope.rangeVersion.startsWith("compare:") && this.host.commentScopeOutdated()) {
      throw new Error("工作区在这次读取之后又变化了，先重新读取任务再写意见。");
    }
    addCommentRecord(scope, anchor, body);
    this.clearFeedbackNotice(scope.reviewId);
  }

  editComment(id: string, body: string): void {
    const scope = this.host.commentScope();
    if (!scope) throw new Error("当前没有任务范围，这条意见没有保存。");
    if (!editCommentRecord(scope, id, body)) throw new Error("这条意见已经不在当前批次里，请重新读取任务。");
    this.clearFeedbackNotice(scope.reviewId);
  }

  deleteComment(id: string): void {
    const scope = this.host.commentScope();
    if (scope) deleteCommentRecord(scope, id);
    this.clearFeedbackNotice(scope?.reviewId);
  }

  /**
   * 显式准备送回原任务：原生校验来源、结果版本、工作树与任务起点，写私有一次性文件并回读
   * 核对后才打开只带标识与 digest 的深链。失败时不唤起 Cliora，意见与原任务都保留。
   */
  async prepareFeedback(): Promise<void> {
    const host = this.host;
    let scope = host.commentScope();
    if (scope && isLocalReviewId(scope.reviewId)) {
      host.notice("本地独立审阅不会向 Cliora 发送意见，请使用复制或导出 Markdown。", "warn");
      return;
    }
    const source = clioraReview.source;
    if (!scope || !source) {
      host.notice("当前没有可送回的任务来源。", "warn");
      return;
    }
    if (this.feedbackPreparing || this.returning) return;
    // 写了一半的草稿不会随这批送出：先确认；取消就什么都不做，草稿与意见原样保留。
    if (hasCommentDraft(source.reviewId)) {
      if (!(await this.draftCleared(source.reviewId, "feedback"))) return;
      scope = host.commentScope();
      if (!scope || clioraReview.source?.reviewId !== source.reviewId) return;
    }
    const comments = feedbackComments(scope);
    // 与送出内容同一时刻取签名：等待原生准备期间新增或改过的意见不算已送回。
    const sentSignature = snapshotPreparedComments(scope);
    if (comments.length === 0) {
      // 失效的批次不会回到当前范围里：这里要如实说「已经失效」，不能让用户以为只是没写。
      const invalidated = staleBatches(source.reviewId).length > 0;
      host.notice(
        invalidated
          ? "上一批意见已经失效，不会送回；请按当前任务内容重新写一批。"
          : "先写一条意见，再准备送回原任务。",
        "warn",
      );
      return;
    }
    // 任务页还没按最新代次重读：这批意见锚的行可能已经变了，绝不把过期批次送出去。
    if (host.commentScopeOutdated()) {
      host.notice("工作区在这次任务读取之后又变化了，先重新读取任务再准备送回；这批意见不会送出。", "warn");
      return;
    }
    if (this.feedbackPreparing || this.returning) return;
    this.feedbackPreparing = true;
    const reviewId = source.reviewId;
    const sentScope = scope;
    this.clearFeedbackNotice(reviewId);
    this.handoffs = { ...this.handoffs, [reviewId]: { state: "preparing" } };
    this.handoffKeys = { ...this.handoffKeys, [reviewId]: commentScopeKey(sentScope) };
    let failed: { error: unknown; message: string } | null = null;
    try {
      const prepared = await api.prepareReviewFeedback({
        reviewId: source.reviewId,
        sessionId: source.sessionId,
        // 结果版本以这条来源最近一次 returned 的序号为准；从未返回过就是 0。
        resultRevision: clioraReview.lastReturn?.revision ?? 0,
        worktreePath: scope.worktree,
        rangeVersion: scope.rangeVersion,
        baselineOid: scope.baselineOid,
        headOid: scope.headOid,
        comments,
      });
      // 记下这次成功准备的意见签名：之后新增或改过的意见才算「未送回」。
      recordPreparedComments(scope, sentSignature);
      this.handoffs = { ...this.handoffs, [reviewId]: { state: "prepared", feedbackId: prepared.feedbackId, commentCount: prepared.commentCount } };
      const text = "已准备 " + prepared.commentCount + " 条意见（批次 " + prepared.feedbackId.slice(0, 8) + "）。到 Cliora 里确认预览后再发送，这里没有发送任何内容。";
      this.setFeedbackNotice(sentScope, text);
      host.notice(text);
    } catch (error) {
      // 失败不打开 cliora：意见、原任务与所有草稿都保留，用户可以重新准备。
      // 具体原因由完成栏常驻；完成栏不在眼前时才弹出提示。
      const { message } = normalizeError(error);
      this.handoffs = { ...this.handoffs, [reviewId]: { state: "failed", message } };
      this.noteSourceIssue(reviewId, error);
      failed = { error, message };
    } finally {
      this.feedbackPreparing = false;
    }
    if (failed && !(await shownOnBar("handoff", "error", failureReason(failed.message)))) host.showError(failed.error);
  }

  /** 从原生重新读取本进程的来源快照；失败时保留现有来源，不凭空制造结果。 */
  async refreshClioraSources(): Promise<void> {
    const epoch = clioraSourceEpoch();
    try {
      const snapshot = await api.clioraReviewSources();
      if (snapshot && Array.isArray(snapshot.sources)) hydrateClioraReviews(snapshot.sources, epoch);
    } catch { /* Keep current sources; a failed refresh cannot invent a new result. */ }
  }

  /**
   * 返回发起这次审查的 cliora 会话：只回送最新结果，不执行任何 Git 写入，也不关闭仓库、
   * 不清空草稿。没有来源时按钮不显示，这里再挡一次。
   */
  async returnToCliora(): Promise<void> {
    const host = this.host;
    const source = clioraReview.source;
    const opened = host.opened();
    if (!source || !opened || !clioraSourceMatches(opened.summary.path)) return;
    // 防重入：返回或准备送回进行中时再次点击不产生第二次交接。
    if (this.returning || this.feedbackPreparing) return;
    const reviewId = source.reviewId;
    this.returning = true;
    const previous = this.returnOf(reviewId);
    this.returns = { ...this.returns, [reviewId]: { state: "returning" } };
    let settled = false;
    let failed: { error: unknown; message: string } | null = null;
    let unknown: { text: string; revision: number } | null = null;
    try {
      // 返回来源前未保存的草稿必须有结论：保存只写工作区，不会变成提交或合入结果。
      if (!(await host.confirmEditorLeave("返回 cliora"))) return;
      if (clioraReview.source?.reviewId !== reviewId) return;
      // 意见草稿不会随返回发出，返回后也仍保留：有草稿时先确认，取消就停在这里。
      if (!(await this.draftCleared(reviewId, "return"))) return;
      if (clioraReview.source?.reviewId !== reviewId) return;
      const { outcome, headOid } = clioraReturnOutcome();
      // 工作区声明由后端按来源工作树读取真实 Git 状态填写，前端不声明。这里刷新一次只为
      // 后端没给出结果时提示仍按真实快照说明；当前仓库已不是来源工作树就当作没读到。
      const fresh = await host.refresh().catch(() => false);
      if (clioraReview.source?.reviewId !== reviewId) return;
      const current = host.opened();
      const localUncommitted =
        fresh && current && clioraSourceMatches(current.summary.path) ? current.snapshot.files.length : null;
      try {
        const sent = await api.clioraReviewReturn(source.reviewId, source.sessionId, outcome, headOid);
        await this.refreshClioraSources();
        const count = (this.returnCounts[reviewId] ?? 0) + 1;
        this.returnCounts[reviewId] = count;
        const revision = clioraReview.source?.reviewId === reviewId ? Math.max(clioraReview.lastReturn?.revision ?? 0, count) : count;
        // 迟到的响应只写回发起它的来源：按 reviewId 保存，切到新来源不会被覆盖。
        this.returns = { ...this.returns, [reviewId]: { state: "returned", revision } };
        if (sent && (sent.worktreeState === "clean" || sent.worktreeState === "dirty" || sent.worktreeState === "unknown")) {
          const worktree: ReviewWorktreeState =
            sent.worktreeState === "dirty" ? { state: "dirty", count: sent.uncommitted ?? null } : { state: sent.worktreeState };
          this.returnedWorktree = { ...this.returnedWorktree, [reviewId]: worktree };
        } else {
          // 这次没有后端结果：不留上一次返回的状态冒充这一次。
          const { [reviewId]: _previous, ...rest } = this.returnedWorktree;
          this.returnedWorktree = rest;
        }
        settled = true;
        // 普通保存不制造提交或合入结果；工作区还有未提交修改时如实说出来，不再说「只做了浏览」。
        const text = clioraReturnNotice(outcome, sent, localUncommitted);
        if (sent?.worktreeState === "unknown" || (!sent?.worktreeState && localUncommitted === null)) unknown = { text, revision };
        else host.notice(text);
      } catch (error) {
        if (normalizeError(error).code === "source_result_changed") {
          await this.refreshClioraSources();
        }
        const { message } = normalizeError(error);
        this.returns = { ...this.returns, [reviewId]: { state: "failed", message } };
        this.noteSourceIssue(reviewId, error);
        settled = true;
        failed = { error, message };
      }
    } finally {
      this.returning = false;
      // 用户取消或来源已切走：恢复发起前的返回状态，不留下「正在返回」。
      if (!settled && this.returns[reviewId]?.state === "returning") {
        this.returns = { ...this.returns, [reviewId]: previous };
      }
    }
    // 返回成功但工作区未知：完成栏常驻原因与下一步，不再弹出成功样式的提示；不在眼前时用警告样式弹出。
    if (unknown && !(await shownOnBar("return", "warn", `第 ${unknown.revision} 次`))) host.notice(unknown.text, "warn");
    if (failed && !(await shownOnBar("return", "error", failureReason(failed.message)))) host.showError(failed.error);
  }

  async chooseClioraReview(reviewId: string): Promise<void> {
    const host = this.host;
    const current = clioraReview.source?.reviewId ?? null;
    // 切走之前：当前来源的意见草稿会留在原来源（切回来还在），但先让用户知道并可以取消。
    if (current && current !== reviewId && !host.switchBlocked()) {
      if (!(await this.draftCleared(current, "switch"))) return;
      if (clioraReview.source?.reviewId !== current) return;
    }
    if (!reviewId) { selectClioraSource(null); host.closeTask(); host.clearTaskReview?.(); return; }
    const source = clioraReview.sources.find((item) => item.reviewId === reviewId);
    if (!source || host.switchBlocked()) return;
    let opened = host.opened();
    if (!opened || !samePath(opened.summary.path, source.worktreePath)) await host.openRecent(source.worktreePath);
    opened = host.opened();
    if (!opened || !samePath(opened.summary.path, source.worktreePath)) return;
    if (selectClioraSource(reviewId)) host.openTaskReview(clioraBaseline());
  }

  async closeClioraReview(reviewId = clioraReview.source?.reviewId): Promise<void> {
    const host = this.host;
    const source = clioraReview.sources.find((item) => item.reviewId === reviewId);
    if (!source || host.switchBlocked()) return;
    const wasActive = clioraReview.source?.reviewId === source.reviewId;
    const outcome = await this.forgetSource(source.reviewId, source.sessionId);
    if (outcome.kind === "failed") { host.showError(outcome.error); return; }
    if (wasActive) {
      host.closeTask();
      host.clearTaskReview?.();
    }
    host.notice(outcome.kind === "expired"
      ? "来源已失效，已从列表移除；仓库与阅读记录已保留。需要审查时从 Cliora 重新发起。"
      : "已关闭此审查来源；仓库与阅读记录已保留。需要审查时从 Cliora 重新发起。");
  }

  /**
   * 请原生忘记来源后清除本地记录、意见与工作台状态。原生已不认识的来源（source_expired）
   * 没有可撤回的原生状态，仍从本地移除，否则失效页的「关闭此来源」永远无法生效；
   * 其他失败保留来源并交给调用方报错。整个过程不做 Git 写入。
   */
  private async forgetSource(reviewId: string, sessionId: string): Promise<{ kind: "closed" | "expired" } | { kind: "failed"; error: unknown }> {
    let kind: "closed" | "expired" = "closed";
    try {
      await api.clioraReviewForget(reviewId, sessionId);
    } catch (error) {
      if (!SOURCE_EXPIRED_CODES.has(normalizeError(error).code)) return { kind: "failed", error };
      kind = "expired";
    }
    forgetClioraReview(reviewId);
    forgetComments(reviewId);
    forgetWorkbenchState(reviewId);
    this.forgetLocal(reviewId);
    return { kind };
  }

  /**
   * 完全关闭 Cliora 审查：关闭全部来源并收起审查栏。仓库、阅读记录和草稿都保留；
   * 某个来源关闭失败时其余照常关闭，失败的原因如实说明。
   */
  async closeAllClioraReviews(): Promise<void> {
    const host = this.host;
    if (host.switchBlocked()) return;
    const sources = [...clioraReview.sources];
    const wasActive = Boolean(clioraReview.source);
    host.closeReviewManager(false);
    let failure: unknown = null;
    let expired = 0;
    for (const source of sources) {
      const outcome = await this.forgetSource(source.reviewId, source.sessionId);
      if (outcome.kind === "failed") failure ??= outcome.error;
      else if (outcome.kind === "expired") expired += 1;
    }
    host.clearSourcesNotice();
    if (wasActive) {
      host.closeTask();
      host.clearTaskReview?.();
    }
    if (failure) host.showError(failure);
    else if (sources.length > 0) {
      host.notice((expired > 0 ? `已关闭全部审查来源（其中 ${expired} 个来源已失效，已从列表移除）` : "已关闭全部审查来源") +
        "；仓库与阅读记录已保留。需要审查时从 Cliora 重新发起。");
    }
  }

  /**
   * 显式关闭一条本地独立审阅会话：仅清理该会话的本地审阅进度、内存批注与界面状态，
   * 绝不触碰 Cliora 来源，也不执行任何 Git 写入或远端调用。
   */
  closeLocalSession(reviewId?: string | null): LocalReviewSession | null {
    const closed = closeLocalReview(reviewId);
    if (!closed) return null;
    forgetComments(closed.reviewId);
    forgetWorkbenchState(closed.reviewId);
    forgetReviewScopeIn({ worktree: closed.repoPath, scope: localReviewScope(closed.reviewId) });
    this.forgetLocal(closed.reviewId);
    this.host.notice("已关闭本地独立审阅，仓库状态与 Cliora 审查来源均未受影响。");
    return closed;
  }
}

export function createReviewActions(host: ReviewActionsHost): ReviewActions {
  return new ReviewActions(host);
}

/* ------------------------------------------------------------------ *
 * 来源菜单的文案与排序（纯函数）
 * ------------------------------------------------------------------ */

export type ClioraSourceRanks = Map<string, { order: number; total: number }>;

/** 审查来源的仓库名：工作区路径最后一段，比整条路径好认。 */
export function clioraRepoName(source: ClioraReviewSource): string {
  return source.worktreePath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || source.worktreePath;
}

/**
 * 同一会话对同一工作树重复发起时，行文字原本完全一样；这里按到达顺序给出序号，
 * 供「最新 / 较早第 N 次」标签使用。
 */
export function clioraSourceRanks(sources: readonly ClioraReviewSource[]): ClioraSourceRanks {
  const groups = new Map<string, string[]>();
  for (const source of sources) {
    const key = source.sessionId + "\u0000" + checkoutKey(source.worktreePath);
    groups.set(key, [...(groups.get(key) ?? []), source.reviewId]);
  }
  const ranks: ClioraSourceRanks = new Map();
  for (const ids of groups.values()) ids.forEach((id, index) => ranks.set(id, { order: index + 1, total: ids.length }));
  return ranks;
}

export function clioraRepeatLabel(source: ClioraReviewSource, ranks: ClioraSourceRanks): string | null {
  const rank = ranks.get(source.reviewId);
  if (!rank || rank.total < 2) return null;
  return rank.order === rank.total ? "最新发起" : `第 ${rank.order} 次发起`;
}

export function clioraSourceText(source: ClioraReviewSource, ranks: ClioraSourceRanks): string {
  const repeat = clioraRepeatLabel(source, ranks);
  return clioraRepoName(source) + (repeat ? ` · ${repeat}` : "");
}

export function clioraProjectLabel(source: ClioraReviewSource, projects: Projects): string {
  if (!source.workspaceId) return "独立仓库";
  const project = projects.projects.find((item) => item.manifest.workspaceId === source.workspaceId);
  const membership = project && source.repositoryId && project.manifest.repositories.some((repo) => repo.id === source.repositoryId);
  return (source.workspaceName ?? project?.manifest.name ?? source.workspaceId.slice(0, 8)) + (!project ? "（项目未关联）" : !membership ? "（仓库未关联）" : "");
}

/** 来源菜单里的一项：人类可读信息在前，ID、路径与协议版本放在详情里。 */
export interface ReviewSourceEntry {
  reviewId: string;
  repoName: string;
  projectLabel: string;
  /** 当前正在审查的来源。 */
  active: boolean;
  /** 来源工作树就是当前打开的仓库。 */
  inCurrentRepo: boolean;
  /** 「最新发起 / 较早发起」：只有多个来源时才有。 */
  order: "最新发起" | "较早发起" | null;
  /** 接受时间的相对文字；原生没给时间（旧快照）时为 null。 */
  acceptedLabel: string | null;
  acceptedAt: number | null;
  comments: number;
  unsent: number;
  drafts: number;
  /** 已审阅文件数；total 只有当前来源已读到任务时才知道。 */
  reviewed: number;
  total: number | null;
  hue: number;
  badge: string;
  details: { label: string; value: string }[];
}

export interface ReviewSourceEntryInfo {
  acceptedAt(reviewId: string): number | null;
  comments(reviewId: string): { comments: number; unsent: number; drafts: number };
  progress(source: ClioraReviewSource): { reviewed: number; total: number | null };
  relative(ms: number): string;
}

/**
 * 来源菜单：当前来源在最前，其余按接受时间从新到旧（没有时间的按到达顺序排在后面）。
 * 只有一个来源时不标「最新 / 较早」；多个来源时接受时间最新的一项是「最新发起」。
 */
export function reviewSourceEntries(
  sources: readonly ClioraReviewSource[],
  activeId: string | null,
  currentPath: string | null,
  projects: Projects,
  info: ReviewSourceEntryInfo,
): ReviewSourceEntry[] {
  const arrival = new Map(sources.map((source, index) => [source.reviewId, index]));
  const stamp = (source: ClioraReviewSource) => info.acceptedAt(source.reviewId);
  const newestFirst = [...sources].sort((a, b) => {
    const left = stamp(a);
    const right = stamp(b);
    if (left !== null && right !== null && left !== right) return right - left;
    if (left !== null && right === null) return -1;
    if (left === null && right !== null) return 1;
    return (arrival.get(b.reviewId) ?? 0) - (arrival.get(a.reviewId) ?? 0);
  });
  const newest = newestFirst[0]?.reviewId ?? null;
  const ordered = [
    ...newestFirst.filter((source) => source.reviewId === activeId),
    ...newestFirst.filter((source) => source.reviewId !== activeId),
  ];
  return ordered.map((source) => {
    const accepted = stamp(source);
    const counts = info.comments(source.reviewId);
    const progress = info.progress(source);
    const details = [
      { label: "工作树", value: source.worktreePath },
      { label: "任务起点", value: source.baseline ?? "无起点" },
      { label: "会话 ID", value: source.sessionId },
      { label: "审查 ID", value: source.reviewId },
      { label: "协议版本", value: `v${source.protocolVersion}` },
    ];
    return {
      reviewId: source.reviewId,
      repoName: clioraRepoName(source),
      projectLabel: clioraProjectLabel(source, projects),
      active: source.reviewId === activeId,
      inCurrentRepo: currentPath !== null && samePath(source.worktreePath, currentPath),
      order: sources.length < 2 ? null : source.reviewId === newest ? "最新发起" : "较早发起",
      acceptedAt: accepted,
      acceptedLabel: accepted !== null ? info.relative(accepted) : null,
      comments: counts.comments,
      unsent: counts.unsent,
      drafts: counts.drafts,
      reviewed: progress.reviewed,
      total: progress.total,
      hue: hueOf(source.worktreePath),
      badge: projectInitial(clioraRepoName(source)),
      details,
    };
  });
}
