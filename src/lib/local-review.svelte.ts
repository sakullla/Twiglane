/**
 * 本地独立审阅会话（R11）：解除审阅工作台仅由 Cliora 深链激活的限制。
 *
 * - 支持「当前工作区改动（worktree）」与「任意两引用/提交范围（compare）」两种只读审阅；
 * - 所有 reviewId 固定以 `local:` 前缀开头，与 Cliora UUID 来源彻底隔离，绝不向 Cliora 发送任何回执；
 * - 批注与已审阅进度仅驻留当前应用会话内存，按仓库隔离；留存/分享通过结构化 Markdown 导出完成。
 */
import { api, saveMarkdownFile } from "./api";
import { sameWorktreePath } from "./cliora-review.svelte";
import { shortOid } from "./history";
import { anchorLabel, type ReviewComment, type StaleCommentBatch } from "./review-comments.svelte";
import { checkoutKey } from "./workspaces";

export const LOCAL_REVIEW_PREFIX = "local:";

export type LocalReviewKind = "worktree" | "compare";

export interface LocalReviewSession {
  /** 唯一标识，固定以 `local:` 开头。 */
  reviewId: string;
  /** 规范仓库键（本地路径或 ssh://hostId/path）。 */
  repoPath: string;
  kind: LocalReviewKind;
  /** 面向用户的范围摘要（例如「工作区改动」或「main..feature」）。 */
  label: string;
  /** compare 模式下的基线提交（worktree 模式为 null）。 */
  baseOid: string | null;
  /** compare 模式下的目标提交（worktree 模式为 null）。 */
  headOid: string | null;
  /** compare 模式下可选的可读基线/目标标签。 */
  baseLabel: string | null;
  headLabel: string | null;
  createdAt: number;
}

export interface LocalReviewMarkdownFile {
  path: string;
  status: string;
  additions?: number | null;
  deletions?: number | null;
  reviewed: boolean;
}

export interface LocalReviewMarkdownInput {
  session: LocalReviewSession;
  repoName: string;
  branchLabel?: string | null;
  files: readonly LocalReviewMarkdownFile[];
  comments: readonly ReviewComment[];
  staleComments?: readonly StaleCommentBatch[];
  exportedAt?: Date;
}

export interface LocalReviewMarkdownExportResult {
  saved: boolean;
  path?: string;
  byteLen?: number;
  markdown: string;
}

export function isLocalReviewId(reviewId: string | null | undefined): boolean {
  return typeof reviewId === "string" && reviewId.startsWith(LOCAL_REVIEW_PREFIX) && reviewId.length > LOCAL_REVIEW_PREFIX.length;
}

let seq = 0;

const store = $state({
  sessions: {} as Record<string, LocalReviewSession>,
  /** checkoutKey(repoPath) -> 当前激活的本地审阅 reviewId（关闭后删除）。 */
  activeByRepo: {} as Record<string, string>,
  currentPath: null as string | null,
});

export const localReview = {
  /** 当前仓库激活的本地独立审阅会话；未打开或当前仓库无本地审阅时为 null。 */
  get session(): LocalReviewSession | null {
    if (!store.currentPath) return null;
    const id = store.activeByRepo[checkoutKey(store.currentPath)];
    return id ? (store.sessions[id] ?? null) : null;
  },
  /** 当前内存会话中全部尚未关闭的本地独立审阅会话。 */
  get sessions(): LocalReviewSession[] {
    return Object.values(store.sessions);
  },
  /** 当前激活本地审阅的 reviewId。 */
  get activeId(): string | null {
    return this.session?.reviewId ?? null;
  },
};

export function localReviewMatches(path: string): boolean {
  return localReview.session !== null && sameWorktreePath(localReview.session.repoPath, path);
}

/** 切换活跃仓库时同步本地审阅上下文：其他仓库的会话保留在内存，绝不串到当前仓库。 */
export function selectLocalReviewRepo(path: string | null): void {
  store.currentPath = path;
}

/** 获取某个仓库当前记录的本地独立审阅会话（无论是否是当前仓库）。 */
export function localReviewForRepo(path: string): LocalReviewSession | null {
  const id = store.activeByRepo[checkoutKey(path)];
  return id ? (store.sessions[id] ?? null) : null;
}

/** 在指定仓库启动（或复用同一范围）工作区改动本地独立审阅。 */
export function startLocalWorktreeReview(repoPath: string, label = "工作区改动"): LocalReviewSession {
  const key = checkoutKey(repoPath);
  const existing = localReviewForRepo(repoPath);
  if (existing && existing.kind === "worktree") {
    store.currentPath = repoPath;
    return existing;
  }
  const reviewId = `${LOCAL_REVIEW_PREFIX}worktree-${++seq}`;
  const session: LocalReviewSession = {
    reviewId,
    repoPath,
    kind: "worktree",
    label: label.trim() || "工作区改动",
    baseOid: null,
    headOid: null,
    baseLabel: null,
    headLabel: null,
    createdAt: Date.now(),
  };
  const nextSessions = { ...store.sessions };
  if (existing) delete nextSessions[existing.reviewId];
  nextSessions[reviewId] = session;
  store.sessions = nextSessions;
  store.activeByRepo = { ...store.activeByRepo, [key]: reviewId };
  store.currentPath = repoPath;
  return session;
}

/** 在指定仓库启动（或复用同一范围）两引用/提交范围本地独立审阅。 */
export function startLocalCompareReview(input: {
  repoPath: string;
  baseOid: string;
  headOid: string;
  baseLabel?: string | null;
  headLabel?: string | null;
  label?: string | null;
}): LocalReviewSession {
  const baseOid = input.baseOid.trim();
  const headOid = input.headOid.trim();
  if (!baseOid || !headOid) {
    throw new Error("启动范围审阅需要有效的基线与目标提交。");
  }
  const key = checkoutKey(input.repoPath);
  const existing = localReviewForRepo(input.repoPath);
  if (existing && existing.kind === "compare" && existing.baseOid === baseOid && existing.headOid === headOid) {
    store.currentPath = input.repoPath;
    return existing;
  }
  const baseLabel = input.baseLabel?.trim() || shortOid(baseOid);
  const headLabel = input.headLabel?.trim() || shortOid(headOid);
  const label = input.label?.trim() || `${baseLabel}..${headLabel}`;
  const reviewId = `${LOCAL_REVIEW_PREFIX}compare-${++seq}`;
  const session: LocalReviewSession = {
    reviewId,
    repoPath: input.repoPath,
    kind: "compare",
    label,
    baseOid,
    headOid,
    baseLabel,
    headLabel,
    createdAt: Date.now(),
  };
  const nextSessions = { ...store.sessions };
  if (existing) delete nextSessions[existing.reviewId];
  nextSessions[reviewId] = session;
  store.sessions = nextSessions;
  store.activeByRepo = { ...store.activeByRepo, [key]: reviewId };
  store.currentPath = input.repoPath;
  return session;
}

/** 显式关闭一条本地独立审阅会话；返回被关闭的会话（供调用方一并清理批注与已审阅记录）。 */
export function closeLocalReview(reviewId?: string | null): LocalReviewSession | null {
  const id = reviewId ?? localReview.activeId;
  if (!id) return null;
  const session = store.sessions[id] ?? null;
  if (!session) return null;
  const nextSessions = { ...store.sessions };
  delete nextSessions[id];
  store.sessions = nextSessions;

  const repoKey = checkoutKey(session.repoPath);
  if (store.activeByRepo[repoKey] === id) {
    const nextActive = { ...store.activeByRepo };
    delete nextActive[repoKey];
    store.activeByRepo = nextActive;
  }
  return session;
}

/** 测试用：清空所有内存态本地独立审阅会话。 */
export function resetLocalReview(): void {
  seq = 0;
  store.sessions = {};
  store.activeByRepo = {};
  store.currentPath = null;
}

function formatLineStat(file: LocalReviewMarkdownFile): string {
  const parts: string[] = [];
  if (file.status) parts.push(file.status);
  if (typeof file.additions === "number" || typeof file.deletions === "number") {
    parts.push(`+${file.additions ?? 0} / -${file.deletions ?? 0}`);
  }
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function formatRangeLine(session: LocalReviewSession, branchLabel?: string | null): string {
  if (session.kind === "compare") {
    const base = session.baseLabel ? `${session.baseLabel} (\`${shortOid(session.baseOid ?? "")}\`)` : `\`${shortOid(session.baseOid ?? "")}\``;
    const head = session.headLabel ? `${session.headLabel} (\`${shortOid(session.headOid ?? "")}\`)` : `\`${shortOid(session.headOid ?? "")}\``;
    return `范围对比：${base} .. ${head}`;
  }
  return branchLabel ? `工作区改动（分支：${branchLabel}）` : "工作区改动";
}

function escapeQuoteLines(quote: string): string {
  return quote
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => `> \`${line}\``)
    .join("\n");
}

/** 将当前本地独立审阅的范围、文件清单、审阅进度与全部行内批注整理为结构化 Markdown。 */
export function formatLocalReviewMarkdown(input: LocalReviewMarkdownInput): string {
  const { session, repoName, branchLabel, files, comments, staleComments = [], exportedAt = new Date() } = input;
  const reviewedCount = files.filter((file) => file.reviewed).length;
  const lines: string[] = [
    `# 本地代码审阅：${session.label}`,
    "",
    `- **仓库**：${repoName} (\`${session.repoPath}\`)`,
    `- **审阅范围**：${formatRangeLine(session, branchLabel)}`,
    `- **审阅进度**：已审阅 ${reviewedCount} / ${files.length} 个文件`,
    `- **行内批注**：${comments.length} 条`,
    `- **导出时间**：${exportedAt.toISOString()}`,
    "",
    "## 文件清单",
    "",
  ];

  if (files.length === 0) {
    lines.push("_当前审阅范围内没有文件差异。_");
  } else {
    for (const file of files) {
      lines.push(`- [${file.reviewed ? "x" : " "}] \`${file.path}\`${formatLineStat(file)}`);
    }
  }

  lines.push("", "## 行内批注", "");
  if (comments.length === 0) {
    lines.push("_暂无行内批注。_");
  } else {
    const grouped = new Map<string, ReviewComment[]>();
    for (const comment of comments) {
      const list = grouped.get(comment.anchor.path);
      if (list) list.push(comment);
      else grouped.set(comment.anchor.path, [comment]);
    }
    for (const [path, items] of grouped) {
      lines.push(`### \`${path}\``, "");
      for (const comment of items) {
        lines.push(`- **${anchorLabel(comment.anchor)}**`);
        if (comment.anchor.quote.trim()) {
          lines.push(escapeQuoteLines(comment.anchor.quote.trim()));
        }
        for (const bodyLine of comment.body.replace(/\r\n?/g, "\n").split("\n")) {
          lines.push(`  ${bodyLine}`);
        }
        lines.push("");
      }
    }
  }

  const staleCount = staleComments.reduce((sum, batch) => sum + batch.comments.length, 0);
  if (staleCount > 0) {
    lines.push("## 已过期批注（仅供参考）", "");
    for (const batch of staleComments) {
      if (batch.comments.length === 0) continue;
      lines.push(`> 原因：${batch.reason}`, "");
      for (const comment of batch.comments) {
        lines.push(`- \`${comment.anchor.path}\`（${anchorLabel(comment.anchor)}）：${comment.body.replace(/\r?\n/g, " ")}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n").trimEnd() + "\n";
}

function defaultExportFileName(session: LocalReviewSession, repoName: string): string {
  const safeRepo = repoName.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
  const suffix = session.kind === "compare" ? "compare" : "worktree";
  return `${safeRepo}-review-${suffix}.md`;
}

/** 弹出本机保存对话框并调用受控后端命令原子写出审阅意见 Markdown（不开启 fs:* 权限）。 */
export async function exportLocalReviewMarkdownFile(
  input: LocalReviewMarkdownInput,
  defaultPath?: string,
): Promise<LocalReviewMarkdownExportResult> {
  const markdown = formatLocalReviewMarkdown(input);
  const dest = await saveMarkdownFile(defaultPath ?? defaultExportFileName(input.session, input.repoName));
  if (!dest) return { saved: false, markdown };
  const result = await api.saveReviewMarkdown(dest, markdown);
  return { saved: true, path: result.path, byteLen: result.byteLen, markdown };
}
