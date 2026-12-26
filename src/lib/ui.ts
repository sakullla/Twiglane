import type { DiffHunk, DiffResponse, FileChange, FileRow, FileSelection } from "./types";
import { filterRows, groupFiles, rowLabel } from "./labels";

/** 控件因为读写在途而不可用时的统一原因，写进 title（R12）。 */
export const BUSY_REASON = "正在读取或写入，稍后再试";

/**
 * 给人看的路径：去掉 Windows 扩展长度前缀（`\\?\E:\x` → `E:\x`，`\\?\UNC\srv\share` → `\\srv\share`）。
 * 只用于显示；打开、比较和传给后端仍用原路径。
 */
export function displayPath(path: string): string {
  if (path.startsWith("\\\\?\\UNC\\")) return "\\\\" + path.slice(8);
  if (/^\\\\\?\\[A-Za-z]:/.test(path)) return path.slice(4);
  return path;
}

/** 由字符串得到稳定的色相，用于仓库徽标和作者头像。 */
export function hueOf(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

/** 取名称的首个可见字符。作者头像用它；仓库徽标用 repoBadgeLetters。 */
export function initialOf(value: string): string {
  const trimmed = value.trim().replace(/^[._\-\s]+/, "");
  const first = [...trimmed][0] ?? "?";
  return first.toUpperCase();
}

function badgeGlyphs(name: string): string[] {
  return Array.from(name.trim().replace(/^[._\-\s]+/, ""), (char) => char.toUpperCase());
}

function commonPrefix(left: string[], right: string[]): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

/** 排序后，最长公共前缀一定出现在相邻的两个不同名称之间。同名项共用结果。 */
export function repoBadgeLetters(names: readonly string[]): string[] {
  const sorted = names.map((name, index) => ({ glyphs: badgeGlyphs(name), index }));
  sorted.sort((a, b) => {
    const at = commonPrefix(a.glyphs, b.glyphs);
    if (at === Math.min(a.glyphs.length, b.glyphs.length)) return a.glyphs.length - b.glyphs.length;
    return a.glyphs[at] < b.glyphs[at] ? -1 : 1;
  });
  const letters = new Array<string>(names.length);
  let previousPrefix = 0;
  for (let start = 0; start < sorted.length;) {
    const glyphs = sorted[start].glyphs;
    let end = start + 1;
    let nextPrefix = 0;
    while (end < sorted.length) {
      const next = sorted[end].glyphs;
      nextPrefix = commonPrefix(glyphs, next);
      if (nextPrefix !== glyphs.length || nextPrefix !== next.length) break;
      end += 1;
    }
    if (end === sorted.length) nextPrefix = 0;
    const letter = glyphs[Math.max(previousPrefix, nextPrefix)] ?? glyphs[0] ?? "?";
    for (let index = start; index < end; index += 1) letters[sorted[index].index] = letter;
    previousPrefix = nextPrefix;
    start = end;
  }
  return letters;
}

/** 标题栏只需要当前仓库的徽标，扫描一次即可。 */
export function repoBadgeLetter(name: string, names: readonly string[]): string {
  const glyphs = badgeGlyphs(name);
  let longest = 0;
  for (const other of names) {
    if (other === name) continue;
    const candidate = badgeGlyphs(other);
    const prefix = commonPrefix(glyphs, candidate);
    if (prefix !== glyphs.length || prefix !== candidate.length) longest = Math.max(longest, prefix);
  }
  return glyphs[longest] ?? glyphs[0] ?? "?";
}

/** 把路径拆成目录与文件名，用于“文件名在前、目录弱化”的展示。 */
export function splitPath(path: string): { dir: string; name: string } {
  const normalized = path.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return { dir: "", name: normalized };
  return { dir: normalized.slice(0, slash), name: normalized.slice(slash + 1) };
}

/** 字节数的人读写法：1023 B、1.5 KB、12 KB、3.4 MB。与后端 format_size 同一口径。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
  return `${text} ${units[unit]}`;
}

/**
 * 文档来源的展示名：工作区、暂存区或某个固定提交。
 * 消费方按实际读取来源显示，不用当前工作区冒充历史内容。
 */
export function documentSourceLabel(source: { revision: string }, abbrevLength = 0): string {
  if (source.revision === "worktree") return "工作区";
  if (source.revision === "index") return "暂存区";
  if (/^[0-9a-f]{40}$/i.test(source.revision) || /^[0-9a-f]{64}$/i.test(source.revision)) {
    const length = abbrevLength >= 4 && abbrevLength <= source.revision.length ? abbrevLength : 7;
    return `提交 ${source.revision.slice(0, length)}`;
  }
  if (source.revision === "HEAD") return "当前提交";
  return "未知版本";
}

/** 二进制改动的大小说明：前后都有时写「A → B」，新增只写新大小，删除写原大小；都不知道时为空。 */
export function binarySizeText(oldSize: number | null | undefined, newSize: number | null | undefined): { text: string; label: string } | null {
  const before = oldSize ?? null;
  const after = newSize ?? null;
  if (before !== null && after !== null) {
    return { text: `${formatBytes(before)} → ${formatBytes(after)}`, label: `二进制文件，大小由 ${formatBytes(before)} 变为 ${formatBytes(after)}` };
  }
  if (after !== null) return { text: formatBytes(after), label: `二进制文件，${formatBytes(after)}` };
  if (before !== null) return { text: formatBytes(before), label: `二进制文件已删除，原为 ${formatBytes(before)}` };
  return null;
}

/** 大小变化的一句补充：「增大 1.7 KB」「减小 300 B」「大小不变」。 */
export function sizeDelta(oldSize: number, newSize: number): string {
  if (newSize === oldSize) return "大小不变";
  return newSize > oldSize ? `增大 ${formatBytes(newSize - oldSize)}` : `减小 ${formatBytes(oldSize - newSize)}`;
}

const relativeUnits = [
  { until: 3600, size: 60, label: "分钟" },
  { until: 86400, size: 3600, label: "小时" },
  { until: 30 * 86400, size: 86400, label: "天" },
];

/** 下次显示文字变化的毫秒时间戳。固定日期和未知时间不需要刷新。 */
export function nextRelativeTimeChange(seconds: number, nowMs: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return Infinity;
  const diff = Math.round(nowMs / 1000 - seconds);
  const unit = relativeUnits.find((unit) => diff < unit.until);
  if (!unit) return Infinity;
  const next = diff < 45 ? 45 : Math.min(unit.until, (Math.round(diff / unit.size) + 0.5) * unit.size);
  // relativeTime 先把时差四舍五入到整秒。
  return (seconds + next - 0.5) * 1000;
}

/** 相对时间（秒级时间戳）。超过 30 天显示日期。 */
export function relativeTime(seconds: number, nowMs = Date.now()): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "未知时间";
  const diff = Math.round(nowMs / 1000 - seconds);
  if (diff < 45) return "刚刚";
  const unit = relativeUnits.find((unit) => diff < unit.until);
  if (unit) return `${Math.round(diff / unit.size)} ${unit.label}前`;
  const date = new Date(seconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 文件状态的单字母标记与样式。完整文字仍作为可访问名称和提示。 */
export function statusMark(label: string): { letter: string; tone: string } {
  switch (label) {
    case "新增":
      return { letter: "A", tone: "st-add" };
    case "未跟踪":
      return { letter: "U", tone: "st-new" };
    case "修改":
      return { letter: "M", tone: "st-mod" };
    case "删除":
      return { letter: "D", tone: "st-del" };
    case "重命名":
      return { letter: "R", tone: "st-ren" };
    case "复制":
      return { letter: "C", tone: "st-ren" };
    case "类型变化":
      return { letter: "T", tone: "st-mod" };
    case "冲突":
      return { letter: "!", tone: "st-con" };
    default:
      return { letter: "?", tone: "" };
  }
}

export function rowMark(row: FileRow): { letter: string; tone: string; label: string } {
  const label = rowLabel(row);
  return { ...statusMark(label), label };
}

/** 提交说明首行长度提示：超过 72 个字符时提醒。 */
export function summaryLength(message: string): number {
  return [...(message.split("\n")[0] ?? "")].length;
}

/**
 * 提交说明是否可提交：首行（摘要）必须有内容。只写了详细说明、首行为空时，Git 会把正文顶成
 * 摘要，结果与界面上看到的不一致，因此提交区、命令面板与快捷键都按这一条判断。
 */
export function hasCommitSummary(message: string): boolean {
  const newline = message.indexOf("\n");
  const first = newline === -1 ? message : message.slice(0, newline);
  return first.trim().length > 0;
}

/** 提交区、快捷键与命令面板共用这份前置条件。允许空提交也不能绕过未合并的索引。 */
export function commitBlocker(message: string, staged: number, allowEmpty = false, conflicts = false): string {
  if (conflicts) return "先解决文件冲突再提交";
  if (!staged && !allowEmpty) return "先暂存要提交的文件";
  return hasCommitSummary(message) ? "" : "填写提交说明后即可提交";
}

/** 列表的展示顺序：冲突、未暂存、已暂存。文件列表、上一个/下一个和多选堆叠都按这一份走（R20）。 */
export function orderedRows(files: FileChange[], query = ""): FileRow[] {
  const groups = groupFiles(files);
  return [
    ...filterRows(groups.conflicted, query),
    ...filterRows(groups.unstaged, query),
    ...filterRows(groups.staged, query),
  ];
}

/** 同一路径可以同时出现在未暂存和已暂存里，选中身份必须是 path+side。 */
export function selectionKey(item: FileSelection): string {
  return `${item.side}:${item.path}`;
}

export function sameSelection(left: FileSelection | null, right: FileSelection | null): boolean {
  return Boolean(left && right && left.path === right.path && left.side === right.side);
}

/** ⌘/Ctrl+点击：已选的移除，未选的加入。 */
export function toggleSelection(base: FileSelection[], item: FileSelection): FileSelection[] {
  return base.some((entry) => sameSelection(entry, item))
    ? base.filter((entry) => !sameSelection(entry, item))
    : [...base, item];
}

/** Shift+点击：锚点到目标之间的连续范围，方向不限；锚点不在列表里时从目标自身算起。 */
export function rangeSelection(rows: FileSelection[], anchor: FileSelection | null, target: FileSelection): FileSelection[] {
  const end = rows.findIndex((row) => sameSelection(row, target));
  if (end < 0) return [];
  const found = rows.findIndex((row) => sameSelection(row, anchor));
  const start = found < 0 ? end : found;
  return rows.slice(Math.min(start, end), Math.max(start, end) + 1).map(({ path, side }) => ({ path, side }));
}

/** 把选中集合排回列表顺序；已经不在列表里的条目随之消失。 */
export function rowsInSelection(rows: FileRow[], set: FileSelection[]): FileRow[] {
  const keys = new Set(set.map(selectionKey));
  return rows.filter((row) => keys.has(selectionKey(row)));
}

/** 批量动作的精确目标：冲突文件一律排除，同一路径两侧都选中时放弃只算一次。 */
export function batchTargets(rows: FileRow[]): { stage: string[]; unstage: string[]; discard: string[]; conflicts: number } {
  const free = rows.filter((row) => !row.unmerged);
  return {
    stage: free.filter((row) => row.side === "unstaged").map((row) => row.path),
    unstage: free.filter((row) => row.side === "staged").map((row) => row.path),
    discard: [...new Set(free.map((row) => row.path))],
    conflicts: new Set(rows.filter((row) => row.unmerged).map((row) => row.path)).size,
  };
}

/** 批量写入的结论：写清哪些成功保留、哪个文件为什么失败、哪些没有处理。 */
export function batchSummary(
  verb: string,
  done: number,
  failed: { path: string; message: string }[],
  skipped: number,
): string {
  const parts = [done > 0 ? `已${verb} ${done} 个文件，成功的改动已保留` : `没有文件被${verb}`];
  // 后端原因常以句号结尾，拼进来会出现「。；」「。。」。
  const shown = failed.slice(0, 3).map((item) => `${item.path}：${item.message.replace(/[。.\s]+$/u, "")}`);
  if (failed.length > 3) shown.push(`另有 ${failed.length - 3} 个文件失败`);
  if (shown.length > 0) parts.push(`失败 ${shown.join("；")}`);
  if (skipped > 0) parts.push(`${skipped} 个文件未处理`);
  return `${parts.join("。")}。`;
}

/** 本次会话的打开历史：路径 + 行，供后退/前进与最近打开使用。 */
export interface FileVisit {
  path: string;
  line: number | null;
}

/** 文件视图的返回/前进：只有文件视图提供，其它视图的 nav 不带这个字段。 */
export interface FileHistoryNav {
  backReason: string | null;
  forwardReason: string | null;
  onBack: () => void;
  onForward: () => void;
  recent: FileVisit[];
  onOpen: (path: string, line: number | null) => void;
}

/** 上一个/下一个文件：工具栏按钮与 file.prev、file.next 命令共用的状态。 */
export interface FileNavState {
  index: number;
  total: number;
  /** 不可用的原因；可用时为 null。 */
  prevReason: string | null;
  nextReason: string | null;
  onPrev: () => void;
  onNext: () => void;
  /** 文件视图额外提供：最近打开与后退/前进；其它视图不设置。 */
  history?: FileHistoryNav;
}

export function fileNavState<T>(items: T[], index: number, go: (item: T) => void, noun = "文件"): FileNavState {
  const prev = index > 0 ? items[index - 1] : undefined;
  const next = index < 0 ? items[0] : items[index + 1];
  const empty = items.length === 0 ? `没有可切换的${noun}` : null;
  return {
    index,
    total: items.length,
    prevReason: empty ?? (index < 0 ? `当前${noun}不在列表里` : index === 0 ? `已经是第一个${noun}` : null),
    nextReason: empty ?? (index >= items.length - 1 ? `已经是最后一个${noun}` : null),
    onPrev: () => {
      if (prev !== undefined) go(prev);
    },
    onNext: () => {
      if (next !== undefined) go(next);
    },
  };
}

/** 每块的累计顶部位置；最后一项是总高度加一个间距，渲染窗口的前后占位都由它算。 */
export function blockTops(heights: number[], gap: number): number[] {
  const tops = [0];
  for (const height of heights) tops.push(tops[tops.length - 1] + height + gap);
  return tops;
}

/** 给定像素位置处的文件块。tops 末项为总高，留白区沿用最后一个块。 */
export function blockIndexAt(tops: readonly number[], y: number): number {
  let first = 0;
  let last = tops.length - 2;
  while (first < last) {
    const mid = first + Math.floor((last - first + 1) / 2);
    if (tops[mid] <= y) first = mid;
    else last = mid - 1;
  }
  return first;
}

/** 与视口（含上下余量）相交的块。视口尚未测出时只放少量块，选 100 个文件也不会全部挂载。 */
export function blockWindow(
  tops: number[],
  scrollTop: number,
  viewport: number,
  overscan: number,
  fallback = 6,
): { start: number; end: number; before: number; after: number } {
  const count = tops.length - 1;
  let start = 0;
  let end = Math.min(count, fallback);
  if (viewport > 0 && count > 0) {
    const low = scrollTop - overscan;
    const high = scrollTop + viewport + overscan;
    start = blockIndexAt(tops, low);
    end = start;
    while (end < count && tops[end] < high) end += 1;
    end = Math.max(end, Math.min(count, start + 1));
  }
  return { start, end, before: tops[start] ?? 0, after: count > 0 ? tops[count] - tops[end] : 0 };
}

/** 续读的一页拼到已读内容后面：块标题下标按已读行数平移。 */
export function appendDiffPage(current: DiffResponse, page: DiffResponse): DiffResponse {
  const base = current.lines.length;
  const hunks = new Map<number, DiffHunk>(current.hunks.map((hunk) => [hunk.index, hunk]));
  for (const hunk of page.hunks) {
    if (!hunks.has(hunk.index)) hunks.set(hunk.index, { ...hunk, startLine: hunk.startLine + base });
  }
  return { ...page, offset: current.offset, lines: [...current.lines, ...page.lines], hunks: [...hunks.values()], totalLines: page.totalLines };
}
/** 连续审阅队列的三种空状态：文案由命令、按钮与空状态共用，四处不会各说一句。 */
export const NO_MORE_UNREVIEWED = "没有更多未看文件";
export const ALL_REVIEWED = "所有文件都已审阅";
export const NO_REVIEW_FILES = "没有可审阅的文件";
export const FIRST_UNREVIEWED = "已经是第一个未看文件";

/**
 * 上一/下一未审阅文件：任务与改动共用同一套队列语义。
 *
 * - 队列按给定顺序（冲突、未暂存、已暂存）去重：同一路径的 staged / unstaged 只算一个文件；
 * - 只有未审阅路径进入队列，到队尾不回到开头，避免误操作跳过没看过的文件；
 * - 当前文件不在队列里（已审阅或未选中）时，next 从第一个开始、prev 从最后一个开始。
 */
export interface ReviewQueueState {
  /** 去重后的范围文件总数。 */
  total: number;
  reviewed: number;
  remaining: number;
  /** 当前文件在未审阅队列里的下标；-1 表示当前文件不用再看。 */
  index: number;
  prevReason: string | null;
  nextReason: string | null;
  onPrev: () => void;
  onNext: () => void;
}

export function reviewQueue<T extends FileSelection>(
  rows: readonly T[],
  reviewed: ReadonlySet<string>,
  current: FileSelection | null,
  go: (row: T) => void,
): ReviewQueueState {
  const unique: T[] = [];
  const known = new Set<string>();
  for (const row of rows) {
    if (known.has(row.path)) continue;
    known.add(row.path);
    unique.push(row);
  }
  const total = unique.length;
  const queue = unique.filter((row) => !reviewed.has(row.path));
  const remaining = queue.length;
  const index = current ? queue.findIndex((row) => row.path === current.path) : -1;
  const prev = index > 0 ? queue[index - 1] : index < 0 ? queue[remaining - 1] : undefined;
  const next = index < 0 ? queue[0] : queue[index + 1];
  return {
    total,
    reviewed: total - remaining,
    remaining,
    index,
    prevReason:
      total === 0
        ? NO_REVIEW_FILES
        : remaining === 0
          ? ALL_REVIEWED
          : index === 0
            ? FIRST_UNREVIEWED
            : null,
    nextReason:
      total === 0
        ? NO_REVIEW_FILES
        : remaining === 0
          ? ALL_REVIEWED
          : index >= remaining - 1
            ? NO_MORE_UNREVIEWED
            : null,
    onPrev: () => {
      if (prev) go(prev);
    },
    onNext: () => {
      if (next) go(next);
    },
  };
}

/* ---------- 审查目录（R4）：已看与「跳到下一个未看」 ----------
   没有筛选段：目录始终是全部任务文件（只受文件名搜索影响），已看只是打勾并折叠。 */

/** 勾完最后一个未看文件时的就地说明：只表示人工阅读进度，不是批准或完成。 */
export const ALL_VIEWED = "已全部看完（仅表示阅读进度）";

/** 勾选的文件之后没有未看文件、但前面还有：停在原处，不回到开头。 */
export function noMoreUnviewedAfter(remaining: number): string {
  return `后面没有未看的文件了；前面还有 ${remaining} 个未看，不会自动回到开头`;
}

/**
 * 勾选已看后的下一站：目录里排在这个文件之后的第一个未看文件（这个文件本身除外）。
 * 文件不在目录里时从头找；找不到返回 null，调用方就地说明，不循环。
 */
export function nextUnreviewedAfter<T extends FileSelection>(
  rows: readonly T[],
  current: string | null,
  reviewed: ReadonlySet<string>,
): T | null {
  const index = current === null ? -1 : rows.findIndex((row) => row.path === current);
  for (let at = index + 1; at < rows.length; at += 1) {
    const row = rows[at];
    if (row.path !== current && !reviewed.has(row.path)) return row;
  }
  return null;
}

/** 审查工作台宽度三档：≥1100 宽、720–1100 中、<720 窄（0 表示尚未测量，按宽处理）。 */
export type ReviewLayoutTier = "wide" | "medium" | "narrow";

export function reviewLayoutTier(width: number): ReviewLayoutTier {
  if (width <= 0 || width >= 1100) return "wide";
  return width >= 720 ? "medium" : "narrow";
}
