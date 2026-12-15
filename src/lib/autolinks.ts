/**
 * 提交说明自动链接规则匹配引擎（R5）：
 * - 支持前缀简写（如 `#`、`PROJ-`）与受限正则表达式（长度 ≤ 200，防 ReDoS 嵌套量词/反向引用/前瞻后瞻/超大重复）；
 * - 目标 URL 模板仅允许不含凭据的 `http://` / `https://`，所有占位符（`{num}` / `{id}` / `{0}` / `{1}`..`{9}`）做百分号编码并二次校验；
 * - 支持从 GitHub / GitLab / Gitea（含自托管 HTTP(S) 与 SSH 远程）URL 生成推荐规则预设（绝不泄露 URL 中的凭据）；
 * - 提供与搜索高亮共存的分段结果 `buildAutolinkRenderRuns`，运行期任何异常均兜底回退为纯文本。
 */

export const MAX_AUTOLINK_RULES = 50;
export const MAX_AUTOLINK_PATTERN_LENGTH = 200;
export const MAX_AUTOLINK_URL_LENGTH = 8192;
export const MAX_AUTOLINK_MATCHES_PER_TEXT = 200;
export const MAX_AUTOLINK_SCAN_LENGTH = 32_768;

const MAX_REGEX_GROUP_DEPTH = 8;
const MAX_REGEX_REPEAT_BOUND = 100;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;
const PLACEHOLDER_RE = /\{(num|id|[0-9])\}/g;

export interface AutolinkRule {
  id: string;
  pattern: string;
  urlTemplate: string;
  enabled: boolean;
}

export type AutolinkPatternMode = "prefix" | "regex";

export interface AutolinkRuleValidation {
  valid: boolean;
  patternError: string | null;
  urlTemplateError: string | null;
  mode: AutolinkPatternMode | null;
}

export type AutolinkSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; url: string; ruleId: string };

export interface AutolinkTextPart {
  text: string;
  hit: boolean;
}

export type AutolinkRenderRun =
  | { kind: "text"; parts: AutolinkTextPart[] }
  | { kind: "link"; text: string; url: string; ruleId: string; parts: AutolinkTextPart[] };

export type AutolinkPresetProvider = "github" | "gitlab" | "gitea";

export interface AutolinkPreset {
  provider: AutolinkPresetProvider;
  label: string;
  description: string;
  pattern: string;
  urlTemplate: string;
  sample: string;
}

interface CompiledAutolinkRule {
  id: string;
  mode: AutolinkPatternMode;
  prefix: string;
  regex: RegExp;
  urlTemplate: string;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 判定模式为前缀简写还是正则表达式。不含正则元字符视为前缀简写（如 `#`、`PROJ-`）。 */
export function detectAutolinkPatternMode(pattern: string): AutolinkPatternMode {
  return REGEX_META_RE.test(pattern) ? "regex" : "prefix";
}

/**
 * 严格校验目标网页 URL（与后端 `validate_web_url` 口径一致）：
 * - 仅允许 `http://` 或 `https://`；
 * - 主机名非空；
 * - 禁止内嵌用户名/密码凭据；
 * - 禁止控制字符与空白，长度 ≤ 8192。
 */
export function validateAutolinkUrl(url: string): string | null {
  if (!url || url.length > MAX_AUTOLINK_URL_LENGTH || CONTROL_CHAR_RE.test(url) || /\s/.test(url)) {
    return "目标链接地址无效或包含非法字符。";
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "目标链接地址格式无效。";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "只允许 http:// 或 https:// 链接地址。";
  }
  if (!parsed.hostname) {
    return "目标链接地址缺少有效主机名。";
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return "目标链接地址不能包含用户名或密码凭据。";
  }
  return null;
}

/** 校验 URL 模板：必须以 http(s):// 开头，占位符替换后须通过严格 URL 校验。 */
export function validateAutolinkUrlTemplate(template: string): string | null {
  const trimmed = template.trim();
  if (!trimmed) return "请填写目标 URL 模板。";
  if (trimmed.length > MAX_AUTOLINK_URL_LENGTH) {
    return `目标 URL 模板长度不能超过 ${MAX_AUTOLINK_URL_LENGTH} 字符。`;
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return "目标 URL 模板不能包含控制字符。";
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return "目标 URL 模板必须以 http:// 或 https:// 开头。";
  }
  const sample = trimmed.replace(PLACEHOLDER_RE, "123");
  const urlError = validateAutolinkUrl(sample);
  if (urlError) return urlError;
  return null;
}

interface GroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  entryOpenUnbounded: boolean;
  openUnbounded: boolean;
  entryWildcardUnbounded: number;
  wildcardUnbounded: number;
}

function startsQuantifierAt(pattern: string, index: number): boolean {
  const ch = pattern[index];
  if (ch === "*" || ch === "+" || ch === "?") return true;
  if (ch === "{") return /^\{\d+(?:,\d*)?\}/.test(pattern.slice(index));
  return false;
}

/** 静态扫描受限正则表达式，拦截灾难性回溯（ReDoS）与多项式回溯风险构造。 */
function checkRegexSafety(pattern: string): string | null {
  const root: GroupFrame = {
    hasQuantifier: false,
    hasAlternation: false,
    entryOpenUnbounded: false,
    openUnbounded: false,
    entryWildcardUnbounded: 0,
    wildcardUnbounded: 0,
  };
  const stack: GroupFrame[] = [root];
  let inCharClass = false;
  let lastToken: "none" | "atom" | "group" | "quantifier" | "quantifier_lazy" | "alternation" = "none";
  let lastAtomWildcard = false;
  let lastGroup: GroupFrame | null = null;

  const currentFrame = () => stack[stack.length - 1];

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return "正则表达式末尾存在未转义的反斜杠。";
      if (!inCharClass && ((next >= "1" && next <= "9") || next === "k")) {
        return "不支持正则反向引用（存在回溯安全风险）。";
      }
      i += 1;
      if (!inCharClass) {
        lastToken = "atom";
        lastAtomWildcard = false;
        lastGroup = null;
        if (next !== "b" && next !== "B" && !startsQuantifierAt(pattern, i + 1)) {
          currentFrame().openUnbounded = false;
        }
      }
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        lastToken = "atom";
        lastAtomWildcard = false;
        lastGroup = null;
        if (!startsQuantifierAt(pattern, i + 1)) {
          currentFrame().openUnbounded = false;
        }
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      continue;
    }

    if (ch === "(") {
      if (stack.length - 1 >= MAX_REGEX_GROUP_DEPTH) {
        return `正则分组嵌套不能超过 ${MAX_REGEX_GROUP_DEPTH} 层。`;
      }
      if (pattern[i + 1] === "?") {
        const two = pattern.slice(i + 1, i + 3);
        const three = pattern.slice(i + 1, i + 4);
        if (two === "?=" || two === "?!" || three === "?<=" || three === "?<!") {
          return "不支持正则前瞻或后瞻断言（存在回溯安全风险）。";
        }
        if (two === "?:") {
          i += 2;
        } else if (two === "?<") {
          const close = pattern.indexOf(">", i + 3);
          if (close < 0) return "正则表达式命名分组语法无效。";
          i = close;
        }
      }
      const parent = currentFrame();
      stack.push({
        hasQuantifier: false,
        hasAlternation: false,
        entryOpenUnbounded: parent.openUnbounded,
        openUnbounded: parent.openUnbounded,
        entryWildcardUnbounded: parent.wildcardUnbounded,
        wildcardUnbounded: parent.wildcardUnbounded,
      });
      lastToken = "none";
      lastAtomWildcard = false;
      lastGroup = null;
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) return "正则表达式括号不匹配。";
      const closed = stack.pop()!;
      const parent = currentFrame();
      if (closed.hasQuantifier) parent.hasQuantifier = true;
      if (closed.hasAlternation) parent.hasAlternation = true;
      parent.openUnbounded = closed.openUnbounded;
      parent.wildcardUnbounded = Math.max(parent.wildcardUnbounded, closed.wildcardUnbounded);
      lastToken = "group";
      lastAtomWildcard = false;
      lastGroup = closed;
      continue;
    }

    if (ch === "|") {
      const top = currentFrame();
      top.hasAlternation = true;
      top.openUnbounded = top.entryOpenUnbounded;
      top.wildcardUnbounded = top.entryWildcardUnbounded;
      lastToken = "alternation";
      lastAtomWildcard = false;
      lastGroup = null;
      continue;
    }

    if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      let repeatsMultiple = false;
      let isUnbounded = false;
      let isQuantifier = true;
      let nextIndex = i;

      if (ch === "?") {
        if (lastToken === "quantifier") {
          lastToken = "quantifier_lazy";
          continue;
        }
        repeatsMultiple = false;
      } else if (ch === "*" || ch === "+") {
        repeatsMultiple = true;
        isUnbounded = true;
      } else {
        const rest = pattern.slice(i);
        const brace = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
        if (!brace) {
          isQuantifier = false;
        } else {
          const min = Number(brace[1]);
          const hasComma = brace[0].includes(",");
          const max = brace[2] === undefined || brace[2] === "" ? undefined : Number(brace[2]);
          if (min > MAX_REGEX_REPEAT_BOUND || (max !== undefined && max > MAX_REGEX_REPEAT_BOUND)) {
            return `正则重复次数上限不能超过 ${MAX_REGEX_REPEAT_BOUND}。`;
          }
          if (max !== undefined && max < min) {
            return "正则重复次数范围无效。";
          }
          repeatsMultiple = hasComma ? max === undefined || max > 1 : min > 1;
          isUnbounded = hasComma && max === undefined;
          nextIndex = i + brace[0].length - 1;
        }
      }

      if (!isQuantifier) {
        lastToken = "atom";
        lastAtomWildcard = false;
        lastGroup = null;
        if (!startsQuantifierAt(pattern, i + 1)) {
          currentFrame().openUnbounded = false;
        }
        continue;
      }

      if (lastToken === "quantifier" || lastToken === "quantifier_lazy") {
        return "不允许连续叠加量词（存在回溯安全风险）。";
      }
      if (lastToken === "none" || lastToken === "alternation") {
        return "正则表达式量词缺少匹配对象。";
      }
      if (lastToken === "group" && lastGroup && repeatsMultiple && (lastGroup.hasQuantifier || lastGroup.hasAlternation)) {
        return "检测到嵌套量词或重复分支（存在 ReDoS 回溯风险），请简化正则模式。";
      }

      const frame = currentFrame();
      if (isUnbounded) {
        if (frame.openUnbounded) {
          return "检测到相邻无界量词（存在多项式回溯风险），请用明确分隔符隔开或改用有限重复次数。";
        }
        frame.openUnbounded = true;
        if (lastToken === "atom" && lastAtomWildcard) {
          frame.wildcardUnbounded += 1;
          if (frame.wildcardUnbounded > 1) {
            return "同一分支不允许出现多个无界通配量词（.* / .+），请收紧匹配范围。";
          }
        }
      }

      for (let s = 1; s < stack.length; s += 1) {
        stack[s].hasQuantifier = true;
      }
      i = nextIndex;
      lastToken = "quantifier";
      lastAtomWildcard = false;
      lastGroup = null;
      continue;
    }

    lastToken = "atom";
    lastAtomWildcard = ch === ".";
    lastGroup = null;
    if (ch !== "." && ch !== "^" && ch !== "$" && !startsQuantifierAt(pattern, i + 1)) {
      currentFrame().openUnbounded = false;
    }
  }

  if (inCharClass) return "正则表达式字符类缺少闭合括号 ]。";
  if (stack.length > 1) return "正则表达式分组缺少闭合括号 )。";
  return null;
}

/** 校验并编译单条自动链接规则（忽略 enabled 状态）。 */
export function validateAutolinkRule(
  rule: Pick<AutolinkRule, "pattern" | "urlTemplate">,
): AutolinkRuleValidation {
  const urlTemplateError = validateAutolinkUrlTemplate(rule.urlTemplate ?? "");
  const rawPattern = rule.pattern ?? "";
  const trimmedPattern = rawPattern.trim();

  let patternError: string | null = null;
  let mode: AutolinkPatternMode | null = null;

  if (!trimmedPattern) {
    patternError = "请填写匹配前缀或正则表达式。";
  } else if (trimmedPattern.length > MAX_AUTOLINK_PATTERN_LENGTH) {
    patternError = `匹配模式长度不能超过 ${MAX_AUTOLINK_PATTERN_LENGTH} 字符。`;
  } else if (CONTROL_CHAR_RE.test(trimmedPattern)) {
    patternError = "匹配模式不能包含控制字符。";
  } else {
    mode = detectAutolinkPatternMode(trimmedPattern);
    if (mode === "regex") {
      patternError = checkRegexSafety(trimmedPattern);
      if (!patternError) {
        try {
          const compiled = new RegExp(trimmedPattern, "g");
          if (compiled.test("")) {
            patternError = "正则表达式不能匹配空字符串。";
          }
        } catch {
          patternError = "正则表达式语法无效。";
        }
      }
    }
  }

  return {
    valid: patternError === null && urlTemplateError === null,
    patternError,
    urlTemplateError,
    mode,
  };
}

function compileRule(rule: AutolinkRule): CompiledAutolinkRule | null {
  if (!rule.enabled) return null;
  const check = validateAutolinkRule(rule);
  if (!check.valid || !check.mode) return null;

  const trimmedPattern = rule.pattern.trim();
  const trimmedTemplate = rule.urlTemplate.trim();
  try {
    const regex =
      check.mode === "prefix"
        ? new RegExp(`${escapeRegExp(trimmedPattern)}(\\d+)(?![A-Za-z0-9_])`, "g")
        : new RegExp(trimmedPattern, "g");
    return {
      id: rule.id,
      mode: check.mode,
      prefix: trimmedPattern,
      regex,
      urlTemplate: trimmedTemplate,
    };
  } catch {
    return null;
  }
}

function isPrefixBoundaryValid(text: string, start: number, prefix: string): boolean {
  if (start <= 0) return true;
  const prev = text[start - 1];
  if (/^[A-Za-z0-9_]/.test(prefix)) {
    return !/[A-Za-z0-9_]/.test(prev);
  }
  return !/[A-Za-z0-9_/]/.test(prev);
}

function expandUrlTemplate(template: string, match: RegExpExecArray): string | null {
  const full = match[0] ?? "";
  const primary = match[1] !== undefined ? match[1] : full;
  const expanded = template.replace(PLACEHOLDER_RE, (_token, key: string) => {
    if (key === "num" || key === "id") return encodeURIComponent(primary);
    const index = Number(key);
    const captured = index === 0 ? full : (match[index] ?? "");
    return encodeURIComponent(captured);
  });
  return validateAutolinkUrl(expanded) === null ? expanded : null;
}

interface RawMatch {
  start: number;
  end: number;
  text: string;
  url: string;
  ruleId: string;
  ruleOrder: number;
}

/**
 * 按规则将提交说明拆分为纯文本与安全外链段。
 * 任何规则非法或运行期异常均安全跳过，保证原文完整呈现。
 */
export function applyAutolinks(
  text: string,
  rules: readonly AutolinkRule[] | null | undefined,
): AutolinkSegment[] {
  if (!text) return [];
  if (!rules || rules.length === 0) return [{ kind: "text", text }];

  const compiled: CompiledAutolinkRule[] = [];
  for (const rule of rules.slice(0, MAX_AUTOLINK_RULES)) {
    const item = compileRule(rule);
    if (item) compiled.push(item);
  }
  if (compiled.length === 0) return [{ kind: "text", text }];

  const scanText = text.length > MAX_AUTOLINK_SCAN_LENGTH ? text.slice(0, MAX_AUTOLINK_SCAN_LENGTH) : text;
  const candidates: RawMatch[] = [];

  for (let order = 0; order < compiled.length; order += 1) {
    const rule = compiled[order];
    try {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      let ruleMatches = 0;
      while ((match = rule.regex.exec(scanText)) !== null) {
        const matchedText = match[0];
        if (!matchedText) {
          rule.regex.lastIndex += 1;
          continue;
        }
        const start = match.index;
        const end = start + matchedText.length;
        if (rule.mode === "prefix" && !isPrefixBoundaryValid(scanText, start, rule.prefix)) {
          continue;
        }
        const url = expandUrlTemplate(rule.urlTemplate, match);
        if (!url) continue;
        candidates.push({
          start,
          end,
          text: matchedText,
          url,
          ruleId: rule.id,
          ruleOrder: order,
        });
        ruleMatches += 1;
        if (ruleMatches >= MAX_AUTOLINK_MATCHES_PER_TEXT) break;
      }
    } catch {
      // 单条规则异常不影响其他规则与纯文本渲染。
    }
  }

  if (candidates.length === 0) return [{ kind: "text", text }];

  candidates.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.ruleOrder !== b.ruleOrder) return a.ruleOrder - b.ruleOrder;
    return b.end - a.end;
  });

  const segments: AutolinkSegment[] = [];
  let cursor = 0;
  let accepted = 0;

  for (const item of candidates) {
    if (item.start < cursor) continue;
    if (accepted >= MAX_AUTOLINK_MATCHES_PER_TEXT) break;
    if (item.start > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, item.start) });
    }
    segments.push({
      kind: "link",
      text: item.text,
      url: item.url,
      ruleId: item.ruleId,
    });
    cursor = item.end;
    accepted += 1;
  }

  if (cursor < text.length) {
    segments.push({ kind: "text", text: text.slice(cursor) });
  }

  return segments;
}

/** 预览单条规则（忽略其 enabled 开关），供设置界面实时展示匹配效果。 */
export function previewAutolinkRule(
  rule: Pick<AutolinkRule, "pattern" | "urlTemplate">,
  sampleText: string,
): AutolinkSegment[] {
  return applyAutolinks(sampleText, [
    {
      id: "__preview__",
      pattern: rule.pattern,
      urlTemplate: rule.urlTemplate,
      enabled: true,
    },
  ]);
}

function findHighlightIntervals(text: string, query: string): [number, number][] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const lower = text.toLowerCase();
  // 与 history.ts#matchParts 一致：小写化改变长度时放弃加亮，避免索引错位。
  if (lower.length !== text.length) return [];
  const spans: [number, number][] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, from)) {
    spans.push([at, at + needle.length]);
    from = at + needle.length;
  }
  return spans;
}

function sliceHighlights(
  text: string,
  segStart: number,
  segEnd: number,
  spans: readonly [number, number][],
): AutolinkTextPart[] {
  if (spans.length === 0) return [{ text: text.slice(segStart, segEnd), hit: false }];
  const parts: AutolinkTextPart[] = [];
  let cursor = segStart;
  for (const [hitStart, hitEnd] of spans) {
    if (hitEnd <= segStart) continue;
    if (hitStart >= segEnd) break;
    const overlapStart = Math.max(segStart, hitStart);
    const overlapEnd = Math.min(segEnd, hitEnd);
    if (overlapStart > cursor) {
      parts.push({ text: text.slice(cursor, overlapStart), hit: false });
    }
    if (overlapEnd > overlapStart) {
      parts.push({ text: text.slice(overlapStart, overlapEnd), hit: true });
      cursor = overlapEnd;
    }
  }
  if (cursor < segEnd) {
    parts.push({ text: text.slice(cursor, segEnd), hit: false });
  }
  return parts.length > 0 ? parts : [{ text: text.slice(segStart, segEnd), hit: false }];
}

/**
 * 将自动链接与搜索高亮（大小写不敏感字面匹配）合并为渲染段列表，
 * 支持搜索命中位于纯文本、链接内部或跨边界的场景。
 */
export function buildAutolinkRenderRuns(
  text: string,
  rules: readonly AutolinkRule[] | null | undefined,
  query = "",
): AutolinkRenderRun[] {
  if (!text) return [];
  const segments = applyAutolinks(text, rules);
  const spans = findHighlightIntervals(text, query);
  const runs: AutolinkRenderRun[] = [];
  let offset = 0;

  for (const segment of segments) {
    const start = offset;
    const end = offset + segment.text.length;
    offset = end;
    const parts = sliceHighlights(text, start, end, spans);
    if (segment.kind === "link") {
      runs.push({
        kind: "link",
        text: segment.text,
        url: segment.url,
        ruleId: segment.ruleId,
        parts,
      });
    } else {
      runs.push({ kind: "text", parts });
    }
  }

  return runs;
}

interface ParsedRemoteRepo {
  origin: string;
  hostname: string;
  repoPath: string;
}

function normalizeRepoPath(rawPath: string): string | null {
  const cleaned = rawPath
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (!cleaned) return null;
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  if (parts.some((part) => part === "." || part === ".." || CONTROL_CHAR_RE.test(part))) {
    return null;
  }
  return parts.join("/");
}

function parseRemoteRepoUrl(rawUrl: string): ParsedRemoteRepo | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;

  // 1. HTTP(S) 远程（保留协议与自定义端口，强制剥离内嵌凭据）。
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return null;
      const repoPath = normalizeRepoPath(parsed.pathname);
      if (!repoPath) return null;
      const origin = `${parsed.protocol}//${parsed.host}`;
      return {
        origin,
        hostname: parsed.hostname.toLowerCase(),
        repoPath,
      };
    } catch {
      return null;
    }
  }

  // 2. ssh://[user@]host[:port]/owner/repo(.git)（Web 地址默认使用 https://host，不复用 SSH 端口）。
  if (/^ssh:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return null;
      const repoPath = normalizeRepoPath(parsed.pathname);
      if (!repoPath) return null;
      const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
      return {
        origin: `https://${host}`,
        hostname: parsed.hostname.toLowerCase(),
        repoPath,
      };
    } catch {
      return null;
    }
  }

  // 3. SCP 风格 SSH：git@github.com:owner/repo.git
  const scp = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+):([^\s]+)$/.exec(trimmed);
  if (scp) {
    const hostname = scp[1].toLowerCase();
    const repoPath = normalizeRepoPath(scp[2]);
    if (!repoPath) return null;
    return {
      origin: `https://${hostname}`,
      hostname,
      repoPath,
    };
  }

  return null;
}

function detectPresetProvider(hostname: string): AutolinkPresetProvider | null {
  if (hostname === "github.com" || hostname.endsWith(".github.com") || hostname.includes("github")) {
    return "github";
  }
  if (hostname === "gitlab.com" || hostname.endsWith(".gitlab.com") || hostname.includes("gitlab")) {
    return "gitlab";
  }
  if (
    hostname === "gitea.com" ||
    hostname === "codeberg.org" ||
    hostname.includes("gitea") ||
    hostname.includes("forgejo")
  ) {
    return "gitea";
  }
  return null;
}

/**
 * 从当前仓库远程 URL 列表推导 GitHub / GitLab / Gitea 推荐自动链接预设。
 * 仅返回建议列表，不自动启用或保存；所有生成的 URL 模板均剥离凭据并通过安全校验。
 */
export function suggestAutolinkPresets(remoteUrls: readonly string[]): AutolinkPreset[] {
  const presets: AutolinkPreset[] = [];
  const seen = new Set<string>();

  const pushUnique = (preset: AutolinkPreset) => {
    if (validateAutolinkUrlTemplate(preset.urlTemplate) !== null) return;
    const key = `${preset.pattern}\0${preset.urlTemplate}`;
    if (seen.has(key)) return;
    seen.add(key);
    presets.push(preset);
  };

  for (const raw of remoteUrls) {
    const parsed = parseRemoteRepoUrl(raw);
    if (!parsed) continue;
    const provider = detectPresetProvider(parsed.hostname);
    if (!provider) continue;

    if (provider === "github") {
      pushUnique({
        provider: "github",
        label: `GitHub Issues / PR (${parsed.repoPath})`,
        description: "将 #123 链接到 GitHub Issue / PR 页面",
        pattern: "#",
        urlTemplate: `${parsed.origin}/${parsed.repoPath}/issues/{num}`,
        sample: "fix: resolve crash (#123)",
      });
    } else if (provider === "gitlab") {
      pushUnique({
        provider: "gitlab",
        label: `GitLab Issues (${parsed.repoPath})`,
        description: "将 #123 链接到 GitLab Issue 页面",
        pattern: "#",
        urlTemplate: `${parsed.origin}/${parsed.repoPath}/-/issues/{num}`,
        sample: "fix: resolve crash (#123)",
      });
      pushUnique({
        provider: "gitlab",
        label: `GitLab Merge Requests (${parsed.repoPath})`,
        description: "将 !123 链接到 GitLab 合并请求页面",
        pattern: "!",
        urlTemplate: `${parsed.origin}/${parsed.repoPath}/-/merge_requests/{num}`,
        sample: "merge: apply review (!42)",
      });
    } else {
      pushUnique({
        provider: "gitea",
        label: `Gitea Issues (${parsed.repoPath})`,
        description: "将 #123 链接到 Gitea Issue / PR 页面",
        pattern: "#",
        urlTemplate: `${parsed.origin}/${parsed.repoPath}/issues/{num}`,
        sample: "fix: resolve crash (#123)",
      });
    }
  }

  return presets;
}

/** 从推荐预设生成一条规则对象，供用户显式点击添加。 */
export function createAutolinkRuleFromPreset(preset: AutolinkPreset, id?: string): AutolinkRule {
  return {
    id: id ?? `autolink-${preset.provider}-${preset.pattern}-${Date.now().toString(36)}`,
    pattern: preset.pattern,
    urlTemplate: preset.urlTemplate,
    enabled: true,
  };
}
