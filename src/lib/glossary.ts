/**
 * 界面术语表（R20）：每个概念只用一个规范写法，列出的变体不应出现在用户可见文案中。
 *
 * 组件用 {@link TERMS} 取规范写法；源码约束测试用 {@link findGlossaryViolations}
 * 在去掉注释（{@link stripSourceComments}）后的源码里查找变体。
 * 命令面板的搜索别名（commands.ts 的关键词表）故意收录同义词，便于按旧叫法搜到命令，不在约束范围内。
 */
export interface GlossaryEntry {
  /** 规范写法。 */
  term: string;
  /** 禁用变体（区分大小写）。 */
  variants: readonly string[];
  note: string;
}

export const GLOSSARY: readonly GlossaryEntry[] = Object.freeze([
  { term: "哈希", variants: ["Hash"], note: "提交 / 对象标识统一称哈希（短哈希、完整哈希、目标哈希）。" },
  { term: "清除筛选", variants: ["清空筛选", "重置筛选"], note: "清掉列表筛选条件的按钮与提示。" },
  { term: "清除搜索", variants: ["清空搜索", "重置搜索"], note: "清掉搜索框关键词的按钮与提示。" },
  { term: "撤销", variants: ["撤消"], note: "撤销提交、撤销暂存等可逆操作。" },
  { term: "检出", variants: ["签出"], note: "git checkout / switch。" },
  { term: "变基", variants: ["衍合"], note: "git rebase。" },
]);

/** 常用规范术语，供组件直接引用，避免各处手写出现变体。 */
export const TERMS = Object.freeze({
  hash: "哈希",
  clearFilter: "清除筛选",
  clearSearch: "清除搜索",
  undo: "撤销",
  checkout: "检出",
  rebase: "变基",
} as const);

export interface GlossaryViolation {
  variant: string;
  term: string;
  /** 在输入文本中的偏移。 */
  index: number;
  /** 1 起的行号。 */
  line: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 变体的匹配规则：含 ASCII 字母的变体按标识符边界整词匹配，
 * 这样 `contentHash`、`HashMap`、`.Hash` 之类代码标识符不算违规；中文变体直接子串匹配。
 */
function variantPattern(variant: string): RegExp {
  const body = escapeRegExp(variant);
  return /[A-Za-z]/.test(variant) ? new RegExp(`(?<![A-Za-z0-9_$.])${body}(?![A-Za-z0-9_$])`, "g") : new RegExp(body, "g");
}

const PATTERNS = GLOSSARY.flatMap((entry) => entry.variants.map((variant) => ({ entry, variant, pattern: variantPattern(variant) })));

/** 变体对应的规范写法；不是已登记的变体时返回 null。 */
export function canonicalTerm(variant: string): string | null {
  return GLOSSARY.find((entry) => entry.variants.includes(variant))?.term ?? null;
}

/** 在文本中查找全部禁用变体，按出现位置排序。 */
export function findGlossaryViolations(text: string): GlossaryViolation[] {
  const found: GlossaryViolation[] = [];
  for (const { entry, variant, pattern } of PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      found.push({ variant, term: entry.term, index, line: text.slice(0, index).split("\n").length });
    }
  }
  return found.sort((left, right) => left.index - right.index);
}

/**
 * 去掉源码注释（HTML `<!-- -->`、块注释、行注释），保留换行以维持行号。
 * 行注释只认行首或前面是空白 / 标点的 `//`，`http://` 这类 URL 不受影响。
 */
export function stripSourceComments(source: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  return source
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[\s;{}(),])\/\/[^\n]*/g, (match, lead: string) => lead + blank(match.slice(lead.length)));
}
