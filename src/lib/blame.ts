/**
 * 逐行追溯的纯计算：把 blame 区间整理成「连续同一提交」的段、按新旧排出色阶、
 * 找出某一行在提交版本里的行号，以及从提交差异里截出改动这一行的那一小段。
 * 组件只负责渲染与交互，这里的结果都可以单独测试。
 */

import type { BlameCommit, BlameOptions, DiffLine, DiffResponse, FileBlame } from "./types";

/** 连续归属同一提交的一段行（1 起算，含首尾）。相邻的多个区间只要提交相同就合成一段。 */
export interface BlameGroup {
  start: number;
  end: number;
  commit: number;
}

export function blameGroups(blame: FileBlame | null | undefined): BlameGroup[] {
  const out: BlameGroup[] = [];
  if (!blame) return out;
  const ranges = [...blame.ranges].sort((a, b) => a.start - b.start);
  for (const range of ranges) {
    if (range.count <= 0) continue;
    const end = range.start + range.count - 1;
    const last = out[out.length - 1];
    if (last && last.commit === range.commit && last.end + 1 === range.start) last.end = end;
    else out.push({ start: range.start, end, commit: range.commit });
  }
  return out;
}

/** 每一行属于哪一段（下标）；没有归属的行为 -1。数组按行号索引，0 号位不用。 */
export function lineOwners(groups: BlameGroup[], total: number): Int32Array {
  const owner = new Int32Array(total + 2).fill(-1);
  groups.forEach((group, index) => {
    for (let no = group.start; no <= Math.min(group.end, total); no += 1) owner[no] = index;
  });
  return owner;
}

/**
 * 新旧色阶：按提交时间的名次而不是线性时间排，最近的提交 1、最早的 0。
 * 线性时间在「一次很早的初始化 + 最近几周的修改」这种常见分布下会把所有近期提交挤成同一个颜色。
 * 未提交的行固定最热。
 */
export function commitHeat(commits: BlameCommit[]): number[] {
  const times = [...new Set(commits.filter((commit) => !commit.uncommitted && commit.authorTime > 0).map((commit) => commit.authorTime))].sort((a, b) => a - b);
  const rank = new Map(times.map((time, index) => [time, index]));
  return commits.map((commit) => {
    if (commit.uncommitted) return 1;
    const at = rank.get(commit.authorTime);
    if (at === undefined) return 0;
    return times.length > 1 ? at / (times.length - 1) : 1;
  });
}

/** 这一行在该提交版本里的行号：区间的 origStart 加上行在区间里的偏移。 */
export function originalLine(blame: FileBlame, no: number): number | null {
  for (const range of blame.ranges) {
    if (no >= range.start && no < range.start + range.count) return range.origStart + (no - range.start);
  }
  return null;
}

/** 区间在本文件里一共多少行来自这个提交。 */
export function linesFromCommit(blame: FileBlame, commit: number): number {
  return blame.ranges.reduce((sum, range) => (range.commit === commit ? sum + range.count : sum), 0);
}

export interface BlameAuthor {
  key: string;
  name: string;
  lines: number;
}

/** 作者按行数排序；同名不同邮箱算两个人，没有邮箱时按名字合并。 */
export function blameAuthors(blame: FileBlame | null | undefined): BlameAuthor[] {
  if (!blame) return [];
  const counts = new Map<string, BlameAuthor>();
  for (const range of blame.ranges) {
    const commit = blame.commits[range.commit];
    if (!commit || commit.uncommitted) continue;
    const name = commit.author || "未知作者";
    const key = (commit.authorMail || name).toLowerCase();
    const entry = counts.get(key) ?? { key, name, lines: 0 };
    entry.lines += range.count;
    counts.set(key, entry);
  }
  return [...counts.values()].sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name));
}

/** 「3 天前」「2 个月前」；超过一年给日期。now 可注入，便于测试。 */
export function relativeTime(seconds: number, now = Date.now() / 1000): string {
  if (!seconds) return "";
  const diff = Math.max(0, now - seconds);
  const day = 86_400;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;
  if (diff < 365 * day) return `${Math.floor(diff / (30 * day))} 个月前`;
  return shortDate(seconds);
}

export function shortDate(seconds: number): string {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function fullDate(seconds: number): string {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${shortDate(seconds)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 名字的稳定色相：头像与作者条同色。 */
export function nameHue(text: string): number {
  let value = 0;
  for (const char of text) value = (value * 31 + char.charCodeAt(0)) % 360;
  return value;
}

export function initialOf(name: string): string {
  return [...(name.trim() || "?")][0]?.toUpperCase() ?? "?";
}

/**
 * 代码行的显示宽度（以等宽字符计）：制表符按 4 列推进，CJK 等全角字符算 2 列。
 * 只用来撑开横向滚动区域，不参与渲染。
 */
export function displayColumns(text: string, tabSize = 4): number {
  let columns = 0;
  for (const char of text) {
    if (char === "\t") columns += tabSize - (columns % tabSize);
    else columns += isWide(char.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return columns;
}

function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

/**
 * 从提交的文件差异里截出「改动这一行」的那一小段：找到新侧行号等于 line 的那一行，
 * 往前往后各带几行，但不越过所在的 hunk。找不到（行号超出、差异截断）时返回 null。
 */
export function changeExcerpt(diff: DiffResponse | null | undefined, line: number, around = 4): DiffLine[] | null {
  if (!diff || diff.binary) return null;
  const lines = diff.lines;
  const at = lines.findIndex((item) => item.newNo === line && (item.kind === "add" || item.kind === "context"));
  if (at < 0) return null;
  let start = at;
  let end = at;
  const hunk = lines[at].hunkIndex;
  const inside = (index: number) => index >= 0 && index < lines.length && lines[index].hunkIndex === hunk && lines[index].kind !== "hunk" && lines[index].kind !== "meta";
  // 先把紧挨着的删除行带上（它们就是「改之前」），再按上下文补足。
  while (inside(start - 1) && (lines[start - 1].kind === "del" || lines[start - 1].kind === "add")) start -= 1;
  for (let step = 0; step < around && inside(start - 1); step += 1) start -= 1;
  while (inside(end + 1) && (lines[end + 1].kind === "del" || lines[end + 1].kind === "add")) end += 1;
  for (let step = 0; step < around && inside(end + 1); step += 1) end += 1;
  const slice = lines.slice(start, end + 1);
  // 太长时（大段新增）只留目标行附近。
  const limit = around * 2 + 9;
  if (slice.length <= limit) return slice;
  const offset = at - start;
  const from = Math.max(0, Math.min(offset - around - 2, slice.length - limit));
  return slice.slice(from, from + limit);
}

export const DEFAULT_BLAME_OPTIONS: BlameOptions = { ignoreWhitespace: false, detectMoves: false, ignoreRevs: true };

const OPTIONS_KEY = "twiglane.blame.options";

export function readBlameOptions(): BlameOptions {
  try {
    const raw = globalThis.localStorage?.getItem(OPTIONS_KEY);
    if (!raw) return { ...DEFAULT_BLAME_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<BlameOptions>;
    return {
      ignoreWhitespace: parsed.ignoreWhitespace === true,
      detectMoves: parsed.detectMoves === true,
      ignoreRevs: parsed.ignoreRevs !== false,
    };
  } catch {
    return { ...DEFAULT_BLAME_OPTIONS };
  }
}

export function saveBlameOptions(options: BlameOptions): void {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // 存不下就只在本次会话里生效。
  }
}
