/**
 * 差异显示与比对规则偏好（本机）：
 * - 显示不可见字符（空格、制表符、CRLF/LF、BOM、零宽字符）
 * - 空白与换行符忽略模式（精确 / 忽略 CRLF↔LF / 忽略行尾空白 / 忽略空白数量变化 / 忽略所有空白）
 * - 忽略纯空行增删、忽略大小写差异
 *
 * 与 syntax/prefs 一样只做容错读写：localStorage 不可用或内容坏掉时退回默认值，
 * 之后的修改仍然在当前会话里生效。真实差异、snapshot、hunk.index 和暂存内容都不经过这里，
 * 这些偏好只决定「怎么显示与过滤」。
 */

import type { DiffContextLines } from "./types";

export type { DiffContextLines };

const STORAGE_KEY = "twiglane.diffPrefs";
/** 存储格式版本：2 起默认忽略换行符差异。旧版本里的 "none" 只是当时的默认值，读取时迁到新默认。 */
const STORAGE_VERSION = 2;

export type WhitespaceIgnoreMode = "none" | "eol" | "trailing" | "change" | "all";

/** 差异上下文行数可选档位（默认 3）。 */
export const DIFF_CONTEXT_CHOICES: readonly DiffContextLines[] = [1, 3, 6, 15] as const;
export const DEFAULT_CONTEXT_LINES: DiffContextLines = 3;

const VALID_MODES = new Set<WhitespaceIgnoreMode>(["none", "eol", "trailing", "change", "all"]);
const VALID_CONTEXT_LINES = new Set<number>(DIFF_CONTEXT_CHOICES);

interface Stored {
  /** 把空格、制表符、换行符与不可见字符画成可见标记。 */
  showWhitespace: boolean;
  /** 隐藏只改了空白的改动块（兼容旧开关，与 whitespaceMode === "all" 同步）。 */
  hideWhitespaceOnly: boolean;
  /** 空白与换行符比对规则。 */
  whitespaceMode: WhitespaceIgnoreMode;
  /** 忽略只增删纯空行的改动块。 */
  ignoreBlankLines: boolean;
  /** 忽略仅大小写变化的改动块。 */
  ignoreCase: boolean;
  /** 差异上下文行数（1 / 3 / 6 / 15，默认 3）。 */
  contextLines: DiffContextLines;
}

/**
 * 默认忽略 CRLF ↔ LF：跨平台协作里纯换行符变化几乎都是编辑器或 autocrlf 带进来的噪声，
 * 默认就把它们收起来；需要逐字节比对时在「比对规则」里关掉，或点「已隐藏 N 处」显示全部。
 */
const DEFAULTS: Stored = {
  showWhitespace: false,
  hideWhitespaceOnly: false,
  whitespaceMode: "eol",
  ignoreBlankLines: false,
  ignoreCase: false,
  contextLines: DEFAULT_CONTEXT_LINES,
};

/** 解析本机存下的值：缺字段、类型不对或整段坏掉都退回默认，不让一条脏数据卡住差异视图。 */
export function parseStoredDiffPrefs(raw: string | null | undefined): Stored {
  if (!raw) return { ...DEFAULTS };
  try {
    const parsed = JSON.parse(raw) as Partial<Stored> & { version?: unknown };
    const legacyHide = parsed.hideWhitespaceOnly === true;
    const current = parsed.version === STORAGE_VERSION;
    let mode: WhitespaceIgnoreMode =
      typeof parsed.whitespaceMode === "string" && VALID_MODES.has(parsed.whitespaceMode as WhitespaceIgnoreMode)
        ? (parsed.whitespaceMode as WhitespaceIgnoreMode)
        : legacyHide
          ? "all"
          : DEFAULTS.whitespaceMode;
    if (!current && mode === "none") mode = DEFAULTS.whitespaceMode;
    const contextLines: DiffContextLines =
      typeof parsed.contextLines === "number" && VALID_CONTEXT_LINES.has(parsed.contextLines)
        ? (parsed.contextLines as DiffContextLines)
        : DEFAULTS.contextLines;
    return {
      showWhitespace: parsed.showWhitespace === true,
      hideWhitespaceOnly: mode === "all",
      whitespaceMode: mode,
      ignoreBlankLines: parsed.ignoreBlankLines === true,
      ignoreCase: parsed.ignoreCase === true,
      contextLines,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

/** 默认的空白比对模式：关掉某条空白规则时回到它，而不是回到逐字节比对。 */
export const DEFAULT_WHITESPACE_MODE: WhitespaceIgnoreMode = DEFAULTS.whitespaceMode;

function load(): Stored {
  try {
    return parseStoredDiffPrefs(globalThis.localStorage?.getItem(STORAGE_KEY));
  } catch {
    return { ...DEFAULTS };
  }
}

export const diffPrefs = $state<Stored>(load());

function save() {
  try {
    globalThis.localStorage?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        version: STORAGE_VERSION,
        showWhitespace: diffPrefs.showWhitespace,
        hideWhitespaceOnly: diffPrefs.hideWhitespaceOnly,
        whitespaceMode: diffPrefs.whitespaceMode,
        ignoreBlankLines: diffPrefs.ignoreBlankLines,
        ignoreCase: diffPrefs.ignoreCase,
        contextLines: diffPrefs.contextLines,
      }),
    );
  } catch {
    // 存储不可用时只在本次会话里生效。
  }
}

export function setShowWhitespace(next: boolean): void {
  diffPrefs.showWhitespace = next;
  save();
}

export function setWhitespaceMode(mode: WhitespaceIgnoreMode): void {
  diffPrefs.whitespaceMode = mode;
  diffPrefs.hideWhitespaceOnly = mode === "all";
  save();
}

export function setHideWhitespaceOnly(next: boolean): void {
  diffPrefs.hideWhitespaceOnly = next;
  diffPrefs.whitespaceMode = next ? "all" : diffPrefs.whitespaceMode === "all" ? DEFAULTS.whitespaceMode : diffPrefs.whitespaceMode;
  save();
}

export function setIgnoreBlankLines(next: boolean): void {
  diffPrefs.ignoreBlankLines = next;
  save();
}

export function setIgnoreCase(next: boolean): void {
  diffPrefs.ignoreCase = next;
  save();
}

export function setContextLines(next: DiffContextLines): void {
  if (!VALID_CONTEXT_LINES.has(next)) return;
  diffPrefs.contextLines = next;
  save();
}

export function toggleShowWhitespace(): void {
  setShowWhitespace(!diffPrefs.showWhitespace);
}

export function toggleHideWhitespaceOnly(): void {
  setHideWhitespaceOnly(!diffPrefs.hideWhitespaceOnly);
}

export function toggleIgnoreEol(): void {
  setWhitespaceMode(diffPrefs.whitespaceMode === "eol" ? "none" : "eol");
}

export function toggleIgnoreBlankLines(): void {
  setIgnoreBlankLines(!diffPrefs.ignoreBlankLines);
}

export function toggleIgnoreCase(): void {
  setIgnoreCase(!diffPrefs.ignoreCase);
}

/** 比对规则与上下文行数恢复默认（保留显示空白字符偏好）。 */
export function clearDiffFilterRules(): void {
  diffPrefs.whitespaceMode = DEFAULTS.whitespaceMode;
  diffPrefs.hideWhitespaceOnly = DEFAULTS.whitespaceMode === "all";
  diffPrefs.ignoreBlankLines = DEFAULTS.ignoreBlankLines;
  diffPrefs.ignoreCase = DEFAULTS.ignoreCase;
  diffPrefs.contextLines = DEFAULTS.contextLines;
  save();
}

/** 关闭全部过滤规则、逐字节显示所有差异（「已隐藏 N 处 → 显示全部」用）。 */
export function showAllDiffChanges(): void {
  diffPrefs.whitespaceMode = "none";
  diffPrefs.hideWhitespaceOnly = false;
  diffPrefs.ignoreBlankLines = false;
  diffPrefs.ignoreCase = false;
  save();
}

/** 是否有任何过滤规则在起作用（含默认的忽略换行符）：决定要不要计算被隐藏的改动块。 */
export function hasActiveDiffFilters(prefs: Pick<Stored, "whitespaceMode" | "ignoreBlankLines" | "ignoreCase"> = diffPrefs): boolean {
  return prefs.whitespaceMode !== "none" || prefs.ignoreBlankLines || prefs.ignoreCase;
}

/** 比对规则或上下文行数是否偏离默认：只有偏离时才在工具条上提示，默认状态不打扰。 */
export function hasCustomDiffFilters(
  prefs: Pick<Stored, "whitespaceMode" | "ignoreBlankLines" | "ignoreCase"> & { contextLines?: DiffContextLines } = diffPrefs,
): boolean {
  return prefs.whitespaceMode !== DEFAULTS.whitespaceMode
    || prefs.ignoreBlankLines !== DEFAULTS.ignoreBlankLines
    || prefs.ignoreCase !== DEFAULTS.ignoreCase
    || (prefs.contextLines !== undefined && prefs.contextLines !== DEFAULTS.contextLines);
}

/** 测试用：恢复默认偏好。 */
export function resetDiffPrefs(): void {
  diffPrefs.showWhitespace = DEFAULTS.showWhitespace;
  diffPrefs.hideWhitespaceOnly = DEFAULTS.hideWhitespaceOnly;
  diffPrefs.whitespaceMode = DEFAULTS.whitespaceMode;
  diffPrefs.ignoreBlankLines = DEFAULTS.ignoreBlankLines;
  diffPrefs.ignoreCase = DEFAULTS.ignoreCase;
  diffPrefs.contextLines = DEFAULTS.contextLines;
  save();
}
