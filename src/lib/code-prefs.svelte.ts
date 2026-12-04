/**
 * 代码与差异显示偏好（本机）：
 * - 差异布局（统一 / 并排）
 * - 差异自动换行、轻量文本编辑器自动换行
 * - 代码与差异字号（10–20 px，默认 12 px）及由此派生的行号字号与固定行高
 *
 * 与 diff-prefs 一样只做容错读写：localStorage 不可用或内容坏掉/越界时安全钳位回默认，
 * 之后的修改仍然在当前会话里生效；不改动后端持久化配置结构。
 */

export const CODE_PREFS_STORAGE_KEY = "twiglane.codePrefs";
export const CODE_FONT_MIN = 10;
export const CODE_FONT_MAX = 20;
export const CODE_FONT_DEFAULT = 12;

export type DiffLayoutMode = "unified" | "split";

export interface CodePrefs {
  diffLayout: DiffLayoutMode;
  diffWrap: boolean;
  editorWrap: boolean;
  fontSize: number;
}

const DEFAULTS: CodePrefs = {
  diffLayout: "unified",
  diffWrap: false,
  editorWrap: false,
  fontSize: CODE_FONT_DEFAULT,
};

export function clampCodeFontSize(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return CODE_FONT_DEFAULT;
  return Math.min(CODE_FONT_MAX, Math.max(CODE_FONT_MIN, Math.round(value)));
}

/** 差异视图固定行高（默认 12px → 18px，维持 1280×840 默认 ≥40 行密度）。 */
export function diffRowHeight(fontSize: number = codePrefs.fontSize): number {
  const size = clampCodeFontSize(fontSize);
  return Math.max(16, Math.round(size * 1.5));
}

/** 只读文件预览、轻量编辑器与逐行追溯（Blame）固定行高（默认 12px → 20px）。 */
export function codeRowHeight(fontSize: number = codePrefs.fontSize): number {
  const size = clampCodeFontSize(fontSize);
  return Math.max(18, Math.round(size * 1.5) + 2);
}

/** 行号与边栏辅字字号（默认 12px → 11px，下限 10px）。 */
export function gutterFontSize(fontSize: number = codePrefs.fontSize): number {
  const size = clampCodeFontSize(fontSize);
  return Math.max(10, size - 1);
}

/** 解析本机存下的偏好：缺字段、类型不对、越界或整段 JSON 损坏时安全钳位/回退默认。 */
export function parseStoredCodePrefs(raw: string | null | undefined): CodePrefs {
  if (!raw) return { ...DEFAULTS };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULTS };
    const record = parsed as Partial<Record<keyof CodePrefs, unknown>>;
    const diffLayout: DiffLayoutMode =
      record.diffLayout === "unified" || record.diffLayout === "split" ? record.diffLayout : DEFAULTS.diffLayout;
    const diffWrap = record.diffWrap === true;
    const editorWrap = record.editorWrap === true;
    const fontSize = typeof record.fontSize === "number" ? clampCodeFontSize(record.fontSize) : DEFAULTS.fontSize;
    return { diffLayout, diffWrap, editorWrap, fontSize };
  } catch {
    return { ...DEFAULTS };
  }
}

function load(): CodePrefs {
  try {
    return parseStoredCodePrefs(globalThis.localStorage?.getItem(CODE_PREFS_STORAGE_KEY));
  } catch {
    return { ...DEFAULTS };
  }
}

export const codePrefs = $state<CodePrefs>(load());

function save(): void {
  try {
    globalThis.localStorage?.setItem(
      CODE_PREFS_STORAGE_KEY,
      JSON.stringify({
        diffLayout: codePrefs.diffLayout,
        diffWrap: codePrefs.diffWrap,
        editorWrap: codePrefs.editorWrap,
        fontSize: codePrefs.fontSize,
      }),
    );
  } catch {
    // 存储不可用时只在本次会话里生效。
  }
}

/** 将当前代码字号与派生行高同步写入根元素 CSS 变量，供样式层与虚拟滚动同源引用。 */
export function syncCodePrefsCss(
  fontSize: number = codePrefs.fontSize,
  root: HTMLElement | null | undefined = typeof document === "undefined" ? null : document.documentElement,
): void {
  if (!root) return;
  const size = clampCodeFontSize(fontSize);
  root.style.setProperty("--code-font-size", `${size}px`);
  root.style.setProperty("--code-gutter-font-size", `${gutterFontSize(size)}px`);
  root.style.setProperty("--diff-row-height", `${diffRowHeight(size)}px`);
  root.style.setProperty("--code-row-height", `${codeRowHeight(size)}px`);
}

export function setDiffLayout(layout: DiffLayoutMode): void {
  if (layout !== "unified" && layout !== "split") return;
  codePrefs.diffLayout = layout;
  save();
}

export function setDiffWrap(next: boolean): void {
  codePrefs.diffWrap = Boolean(next);
  save();
}

export function toggleDiffWrap(): void {
  setDiffWrap(!codePrefs.diffWrap);
}

export function setEditorWrap(next: boolean): void {
  codePrefs.editorWrap = Boolean(next);
  save();
}

export function toggleEditorWrap(): void {
  setEditorWrap(!codePrefs.editorWrap);
}

export function setCodeFontSize(next: number): void {
  codePrefs.fontSize = clampCodeFontSize(next);
  save();
  syncCodePrefsCss(codePrefs.fontSize);
}

export function stepCodeFontSize(delta: number): void {
  setCodeFontSize(codePrefs.fontSize + delta);
}

export function resetCodeFontSize(): void {
  setCodeFontSize(CODE_FONT_DEFAULT);
}

/** 测试用：恢复全部默认偏好并同步 CSS 变量。 */
export function resetCodePrefs(): void {
  codePrefs.diffLayout = DEFAULTS.diffLayout;
  codePrefs.diffWrap = DEFAULTS.diffWrap;
  codePrefs.editorWrap = DEFAULTS.editorWrap;
  codePrefs.fontSize = DEFAULTS.fontSize;
  save();
  syncCodePrefsCss(codePrefs.fontSize);
}
