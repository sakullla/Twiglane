/**
 * 提交说明结构化互转与写作辅助纯函数（R6）。
 *
 * 对外持久化草稿仍为完整的标准 Git 提交说明字符串（`摘要\n\n正文`），
 * 界面通过 {@link splitCommitMessage} 与 {@link combineCommitMessage}
 * 在单行摘要输入框与按需展开的正文多行框之间无损往返，兼容旧草稿、
 * `commit.template`、最近提交复用、惯例提交前缀与 `Co-authored-by` 尾行。
 */

export const SUMMARY_SOFT_LIMIT = 50;
export const SUMMARY_HARD_LIMIT = 72;

export const DEFAULT_CONVENTIONAL_PREFIXES = [
  "feat:",
  "fix:",
  "refactor:",
  "docs:",
  "test:",
  "chore:",
] as const;

const CONVENTIONAL_PREFIX_RE = /^\s*([a-z][a-z0-9-]{1,15})(?:\([^)]+\))?:\s*/i;

export interface CommitMessageParts {
  summary: string;
  body: string;
}

export interface CommitMessageRecentLike {
  summary?: string;
  message?: string;
}

export interface SummaryMetrics {
  length: number;
  softLimit: number;
  hardLimit: number;
  tone: "" | "near" | "over";
}

function normalizeNewlines(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

/**
 * 将完整 Git 提交说明拆分为单行摘要与正文。
 *
 * 规则：
 * - 第一行作为 `summary`（不裁剪前后空白，保留用户正在输入的前缀空格）。
 * - 首个换行后若紧跟一个标准空行分隔符（`\n\n`），仅剥离这一条分隔空行，
 *   保留正文里额外的空行与缩进，确保与 {@link combineCommitMessage} 无损互转。
 * - 若旧草稿或模板使用单换行（`summary\nbody`），同样把后续内容平滑归入 `body`。
 */
export function splitCommitMessage(raw: string): CommitMessageParts {
  if (!raw) return { summary: "", body: "" };
  const normalized = normalizeNewlines(raw);
  const newline = normalized.indexOf("\n");
  if (newline === -1) return { summary: normalized, body: "" };
  const summary = normalized.slice(0, newline);
  const rest = normalized.slice(newline + 1);
  const body = rest.startsWith("\n") ? rest.slice(1) : rest;
  return { summary, body };
}

/**
 * 将单行摘要与正文合并为标准 Git 提交说明字符串（`summary\n\nbody`）。
 *
 * - 正文为空时直接返回摘要，不附加多余空行。
 * - 摘要为空而正文非空（例如先添加了共同作者尾行或模板仅有正文）时，
 *   保留前导 `\n\n` 以便 `hasCommitSummary` 正确识别缺少摘要并允许后续补写摘要。
 */
export function combineCommitMessage(summary: string, body: string): string {
  const cleanSummary = summary.replace(/\r\n?|\n/g, " ");
  const normalizedBody = normalizeNewlines(body);
  if (normalizedBody.length === 0) return cleanSummary;
  if (cleanSummary.length === 0) return `\n\n${normalizedBody}`;
  return `${cleanSummary}\n\n${normalizedBody}`;
}

export function hasCommitBody(raw: string): boolean {
  return splitCommitMessage(raw).body.length > 0;
}

export function summaryMetrics(raw: string): SummaryMetrics {
  const { summary } = splitCommitMessage(raw);
  const length = [...summary].length;
  const tone = length > SUMMARY_HARD_LIMIT ? "over" : length > SUMMARY_SOFT_LIMIT ? "near" : "";
  return {
    length,
    softLimit: SUMMARY_SOFT_LIMIT,
    hardLimit: SUMMARY_HARD_LIMIT,
    tone,
  };
}

/** 从近期提交中提取最常用的惯例提交前缀，不足时按默认顺序补齐。 */
export function extractConventionalPrefixes(
  messages: readonly CommitMessageRecentLike[],
  limit = 5,
): string[] {
  const counts = new Map<string, number>();
  for (const item of messages) {
    const firstLine = (item.summary || item.message || "").split(/\r?\n/)[0] ?? "";
    const match = firstLine.match(CONVENTIONAL_PREFIX_RE);
    if (!match) continue;
    const prefix = `${match[1].toLowerCase()}:`;
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([prefix]) => prefix);
  const result: string[] = [];
  for (const prefix of [...ranked, ...DEFAULT_CONVENTIONAL_PREFIXES]) {
    if (!result.includes(prefix)) result.push(prefix);
    if (result.length >= limit) break;
  }
  return result;
}

/** 在摘要首行插入或替换惯例提交前缀，保留其余摘要文本与正文内容。 */
export function applyConventionalPrefix(current: string, prefix: string): string {
  const { summary, body } = splitCommitMessage(current);
  const nextSummary = CONVENTIONAL_PREFIX_RE.test(summary)
    ? summary.replace(CONVENTIONAL_PREFIX_RE, `${prefix} `)
    : `${prefix} ${summary.trimStart()}`;
  return combineCommitMessage(nextSummary, body);
}

/** 按 Git 尾行规范插入 `Co-authored-by: Name <email>`，已存在同条时不重复追加。 */
export function appendCoAuthor(current: string, name: string, email: string): string {
  const cleanName = name.trim();
  const cleanEmail = email.trim().replace(/^<|>$/g, "");
  if (!cleanName || !cleanEmail) return current;
  const trailer = `Co-authored-by: ${cleanName} <${cleanEmail}>`;
  const normalized = normalizeNewlines(current);
  const lines = normalized.split("\n");
  if (lines.some((line) => line.trim().toLowerCase() === trailer.toLowerCase())) {
    return current;
  }
  const trimmedEnd = normalized.replace(/\s+$/u, "");
  if (!trimmedEnd) return `\n\n${trailer}`;
  const trimmedLines = trimmedEnd.split("\n");
  const lastLine = trimmedLines[trimmedLines.length - 1] ?? "";
  // 只有不在首行（首行可能是 `feat: ...` 等惯例前缀）且符合 Git trailer 形态时，才紧跟上一行续写；否则空一行开启 trailer 段。
  const looksLikeTrailer = trimmedLines.length > 1 && /^[A-Za-z][A-Za-z0-9-]+:\s+\S/.test(lastLine.trim());
  return looksLikeTrailer ? `${trimmedEnd}\n${trailer}` : `${trimmedEnd}\n\n${trailer}`;
}

/** 在摘要首行生成或替换规范 `fixup!` / `squash!` 前缀（配合交互式变基 autosquash）。 */
export function applyFixupPrefix(current: string, kind: "fixup!" | "squash!", targetSummary: string): string {
  const cleanTarget = targetSummary.trim().replace(/^(?:fixup!|squash!)\s+/i, "");
  if (!cleanTarget) return current;
  const { body } = splitCommitMessage(current);
  return combineCommitMessage(`${kind} ${cleanTarget}`, body);
}

/** 将选中的最近提交说明替换或追加到当前草稿。 */
export function mergeRecentCommitMessage(
  current: string,
  recentText: string,
  mode: "replace" | "append",
): string {
  const cleanRecent = normalizeNewlines(recentText).trim();
  if (!cleanRecent) return current;
  if (mode === "replace" || current.trim() === "") return cleanRecent;
  return `${normalizeNewlines(current).replace(/\s+$/u, "")}\n\n${cleanRecent}`;
}

/**
 * 在单行摘要输入框粘贴包含换行的文本时，自动拆分为摘要与正文，
 * 避免多行粘贴内容被单行 `<input>` 压扁成一行丢失结构。
 */
export function applyPastedToSummary(
  currentSummary: string,
  currentBody: string,
  pasted: string,
  selectionStart?: number,
  selectionEnd?: number,
): CommitMessageParts {
  const pastedParts = splitCommitMessage(pasted);
  const start = selectionStart ?? currentSummary.length;
  const end = selectionEnd ?? start;
  const nextSummary = `${currentSummary.slice(0, start)}${pastedParts.summary}${currentSummary.slice(end)}`;
  if (!pastedParts.body) {
    return { summary: nextSummary, body: currentBody };
  }
  const nextBody = currentBody
    ? `${pastedParts.body}\n\n${currentBody}`
    : pastedParts.body;
  return { summary: nextSummary, body: nextBody };
}
