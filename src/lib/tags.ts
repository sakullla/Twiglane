import { refNameIssue } from "./ref-name";
import type { HistoryCommit, TagRecord, TagSortOrder, TagVerifyResult } from "./types";

/** 标签类型：字段缺失（旧后端、旧远端组件）时为 unknown，不冒充附注标签。 */
export type TagKind = "annotated" | "lightweight" | "unknown";

/** 单个标签相对远程的状态；unknown 表示还没读到或读不到远程标签。 */
export type TagRemoteState = "pushed" | "unpushed" | "diverged" | "unknown";

/** 标签视图左栏的状态筛选；remoteOnly 列出只在远程存在的标签（不是本地标签）。 */
export type TagFilter = "all" | "unpushed" | "diverged" | "remoteOnly";

/** 只保存窗口内的阅读位置和草稿，不带回写操作、多选范围或远程清单。 */
export interface TagReading {
  query: string;
  selectedName: string | null;
  series: string | null;
  scrollTop: number;
  draft: {
    expanded: boolean;
    name: string;
    nameTouched: boolean;
    target: string;
    targetSummary: string | null;
    message: string;
    sign: boolean;
  } | null;
}

/** 仅在清单变化时建立索引。哈希按前缀匹配，其余字段允许跨字段组合多个关键词。 */
export function tagSearchEntry(tag: TagRecord) {
  return {
    oid: tag.targetOid.toLowerCase(),
    object: tag.objectOid?.toLowerCase(),
    text: [tag.name, tag.message, tag.body, tag.tagger, tag.commitAuthor, tag.commitSubject].join("\u0000").toLowerCase(),
  };
}

export function matchesTag(entry: ReturnType<typeof tagSearchEntry>, words: readonly string[]) {
  return words.every((word) => entry.oid.startsWith(word) || entry.object?.startsWith(word) || entry.text.includes(word));
}

export interface TagFilterCounts {
  all: number;
  /** 远程状态未知时为 null（界面禁用该筛选并说明原因）。 */
  unpushed: number | null;
  diverged: number | null;
}

/** 标签识别出的版本规划形态（覆盖三段 SemVer、两段、四段、CalVer 日期型、递增构建号与非版本命名）。 */
export type TagVersionScheme = "semver3" | "version2" | "version4" | "calver" | "counter" | "other";

export interface TagIdentity {
  name: string;
  /** 所属系列/命名空间（如 "plugin-sdk"、"@scope/pkg"、"frontend" 或后缀变体 "his"）；无系列根版本为 ""。 */
  series: string;
  /** 系列出现的位置：前缀（pkg/v1.0.0、pkg@1.0.0、pkg-1.0.0）、后缀（2.1.71-his）或无。 */
  seriesPosition: "prefix" | "suffix" | "none";
  /** 系列与版本号之间的分隔符。 */
  separator: "/" | "@" | "-" | "";
  /** 去掉系列前缀或后缀后的短名（如 "v0.12.0"、"2.1.71"、"2026-12-10"）。 */
  shortName: string;
  scheme: TagVersionScheme;
  /** 版本前的字母前缀（如 "v"、"V"、"r" 或 ""）。 */
  versionPrefix: string;
  /** 数字版本段（BigInt 数组，避免超大构建号丢精度）。 */
  numbers: bigint[];
  /** 预发布标记（如 "rc.1"、"beta.2"）；正式版为 null。 */
  prerelease: string | null;
  /** CalVer 日期分隔符。 */
  dateSeparator?: "-" | "." | "";
}

export interface TagSeriesSummary {
  /** 系列 ID；根系列为 ""。 */
  id: string;
  /** 展示名；根系列显示为 "主版本"（或无前缀系列名）。 */
  label: string;
  count: number;
}

export interface VersionSuggestion {
  kind: "patch" | "minor" | "major" | "revision" | "date" | "next";
  label: string;
  version: string;
}

export interface CommitTypeGroup {
  id: "breaking" | "feat" | "fix" | "perf" | "docs" | "chore" | "other";
  label: string;
  commits: HistoryCommit[];
}

/**
 * 新建标签名称校验：镜像 src-tauri/crates/twiglane-git/src/tags.rs 的 validate_tag_name，
 * 补上 git check-ref-format refs/tags/<name> 的分段规则（/ 开头结尾、//、分段以 . 开头或以 .lock 结尾），
 * 并检查本地重名。
 * 通过时返回 null，否则返回给用户看的中文原因。
 */
export function validateTagName(name: string, existingNames: Iterable<string> = []): string | null {
  const issue = refNameIssue(name, "标签");
  if (issue) return issue;
  for (const existing of existingNames) {
    if (existing === name) return `已有名为 ${name} 的标签。`;
  }
  return null;
}

const CALVER_DELIMITED = /^([vV]?)(19\d{2}|20\d{2})([.-])(0[1-9]|1[0-2])\3(0[1-9]|[12]\d|3[01])(?:[.-](\d+))?$/;
const CALVER_COMPACT = /^([vV]?)(19\d{2}|20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:\.(\d+))?$/;
const VER4_PATTERN = /^([vVrR]?)(\d+)\.(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const VER3_PATTERN = /^([vVrR]?)(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const VER2_PATTERN = /^([vVrR]?)(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const COUNTER_PATTERN = /^([vVrR]?)(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const VERSION_LIKE_HEAD = /^[vVrR]?\d+(?:[._]\d+)*$/;
const HYPHEN_PREFIX_PATTERN = /^([A-Za-z][A-Za-z0-9._-]*?)-((?:[vVrR]?\d+(?:[.-]\d+)*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const AT_PREFIX_PATTERN = /^(.+)@([vVrR]?\d.*)$/;
/** 常见 SemVer 预发布后缀（如 rc.1、beta.2、alpha、canary.1、snapshot、纯数字 0/1 等）。 */
const PRERELEASE_SUFFIX_PATTERN =
  /^(?:(?:alpha|beta|rc|pre|preview|dev|next|canary|nightly|snapshot|insiders?|exp(?:erimental)?|stage|staging|test|draft|wip)(?:[._-]?\d[\w.-]*|[._-][0-9A-Za-z.-]+)?|\d+(?:\.[0-9A-Za-z.-]+)?)$/i;
/** 排除 git describe 风格的短提交哈希后缀（如 -g1a2b3c4）。 */
const GIT_DESCRIBE_HASH_PATTERN = /^g[0-9a-f]{7,}$/i;
/** 后缀型产品/渠道系列（如 2.1.71-his、2.0.82-hiselectron、1.1.19-hisapp、1.0.0-linux-arm64）。 */
const SUFFIX_SERIES_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*$/;
const SUFFIX_FLAVOR_WITH_PRE_PATTERN = /^([A-Za-z][A-Za-z0-9_]*)[.-]([0-9A-Za-z.-]+)$/;

function splitSuffixSeries(rawSuffix: string): { series: string; prerelease: string | null } | null {
  if (PRERELEASE_SUFFIX_PATTERN.test(rawSuffix) || GIT_DESCRIBE_HASH_PATTERN.test(rawSuffix)) {
    return null;
  }
  const combined = SUFFIX_FLAVOR_WITH_PRE_PATTERN.exec(rawSuffix);
  if (combined) {
    const [, flavor, rest] = combined;
    if (!PRERELEASE_SUFFIX_PATTERN.test(flavor) && !GIT_DESCRIBE_HASH_PATTERN.test(flavor) && PRERELEASE_SUFFIX_PATTERN.test(rest)) {
      return { series: flavor, prerelease: rest };
    }
  }
  if (SUFFIX_SERIES_PATTERN.test(rawSuffix)) {
    return { series: rawSuffix, prerelease: null };
  }
  return null;
}

function splitSeries(name: string): {
  series: string;
  seriesPosition: "prefix" | "none";
  separator: "/" | "@" | "-" | "";
  shortName: string;
} {
  // 1. Changesets / npm 包风格：@scope/pkg@1.2.0 或 web@2.1.0（需先于 '/' 判断，避免 @scope/pkg@1.2.0 误按 '/' 切开）
  const atMatch = AT_PREFIX_PATTERN.exec(name);
  if (atMatch) {
    return { series: atMatch[1], seriesPosition: "prefix", separator: "@", shortName: atMatch[2] };
  }
  // 2. 路径命名空间风格：plugin-sdk/v0.12.0、apps/web/2026-12-10、release/1.2
  const slash = name.lastIndexOf("/");
  if (slash > 0 && slash < name.length - 1) {
    return { series: name.slice(0, slash), seriesPosition: "prefix", separator: "/", shortName: name.slice(slash + 1) };
  }
  // 3. 连字符前缀风格：frontend-v1.2.0、build-108、release-2026-12-10（排除 v1.5.0-rc.1 等版本号本身带连字符的情况）
  const hyphenMatch = HYPHEN_PREFIX_PATTERN.exec(name);
  if (hyphenMatch && !VERSION_LIKE_HEAD.test(hyphenMatch[1])) {
    return { series: hyphenMatch[1], seriesPosition: "prefix", separator: "-", shortName: hyphenMatch[2] };
  }
  return { series: "", seriesPosition: "none", separator: "", shortName: name };
}

function parseShortVersion(shortName: string): Pick<TagIdentity, "scheme" | "versionPrefix" | "numbers" | "prerelease" | "dateSeparator"> {
  const calDelim = CALVER_DELIMITED.exec(shortName);
  if (calDelim) {
    const numbers = [BigInt(calDelim[2]), BigInt(calDelim[4]), BigInt(calDelim[5])];
    if (calDelim[6] !== undefined) numbers.push(BigInt(calDelim[6]));
    return {
      scheme: "calver",
      versionPrefix: calDelim[1],
      numbers,
      prerelease: null,
      dateSeparator: calDelim[3] as "-" | ".",
    };
  }
  const calCompact = CALVER_COMPACT.exec(shortName);
  if (calCompact) {
    const numbers = [BigInt(calCompact[2]), BigInt(calCompact[3]), BigInt(calCompact[4])];
    if (calCompact[5] !== undefined) numbers.push(BigInt(calCompact[5]));
    return {
      scheme: "calver",
      versionPrefix: calCompact[1],
      numbers,
      prerelease: null,
      dateSeparator: "",
    };
  }
  const v4 = VER4_PATTERN.exec(shortName);
  if (v4) {
    return {
      scheme: "version4",
      versionPrefix: v4[1],
      numbers: [BigInt(v4[2]), BigInt(v4[3]), BigInt(v4[4]), BigInt(v4[5])],
      prerelease: v4[6] ?? null,
    };
  }
  const v3 = VER3_PATTERN.exec(shortName);
  if (v3) {
    return {
      scheme: "semver3",
      versionPrefix: v3[1],
      numbers: [BigInt(v3[2]), BigInt(v3[3]), BigInt(v3[4])],
      prerelease: v3[5] ?? null,
    };
  }
  const v2 = VER2_PATTERN.exec(shortName);
  if (v2) {
    return {
      scheme: "version2",
      versionPrefix: v2[1],
      numbers: [BigInt(v2[2]), BigInt(v2[3])],
      prerelease: v2[4] ?? null,
    };
  }
  const counter = COUNTER_PATTERN.exec(shortName);
  if (counter) {
    return {
      scheme: "counter",
      versionPrefix: counter[1],
      numbers: [BigInt(counter[2])],
      prerelease: counter[3] ?? null,
    };
  }
  return {
    scheme: "other",
    versionPrefix: "",
    numbers: [],
    prerelease: null,
  };
}

/**
 * 解析标签的命名空间（系列）与版本规划形态：
 * 同时支持三段 SemVer、两段/四段版本、CalVer 日期型、单段递增号，
 * 以及前缀系列（`/`、`@`、`-`）和后缀变体系列（如 `2.1.71-his`、`2.0.82-hiselectron`、`1.1.19-hisapp`）。
 * 只有常见预发布标识（`rc`/`beta`/`alpha`/`canary`/`next`/`dev`/`preview`/`snapshot` 等）才标记为预发布。
 */
export function parseTagIdentity(name: string): TagIdentity {
  const { series, seriesPosition, separator, shortName } = splitSeries(name);
  const version = parseShortVersion(shortName);
  if (seriesPosition === "none" && version.scheme !== "other" && version.prerelease !== null) {
    const suffixSeries = splitSuffixSeries(version.prerelease);
    if (suffixSeries) {
      const stripped = shortName.slice(0, shortName.length - version.prerelease.length - 1);
      return {
        name,
        series: suffixSeries.series,
        seriesPosition: "suffix",
        separator: "-",
        shortName: suffixSeries.prerelease ? `${stripped}-${suffixSeries.prerelease}` : stripped,
        ...version,
        prerelease: suffixSeries.prerelease,
      };
    }
  }
  return {
    name,
    series,
    seriesPosition,
    separator,
    shortName,
    ...version,
  };
}

/**
 * 统计仓库标签中的不同系列（命名空间）。
 * 当仓库同时存在多个独立版本线（如 `v1.5.0` 与 `plugin-sdk/v0.12.0`）时，用于在界面上提供系列筛选。
 */
export function tagSeriesList(tags: readonly Pick<TagRecord, "name">[]): TagSeriesSummary[] {
  const map = new Map<string, number>();
  for (const tag of tags) {
    const { series } = parseTagIdentity(tag.name);
    map.set(series, (map.get(series) ?? 0) + 1);
  }
  const result: TagSeriesSummary[] = [];
  for (const [id, count] of map) {
    result.push({ id, label: id === "" ? "主版本" : id, count });
  }
  // 根系列优先排在最前，其余按数量降序、名称升序
  result.sort((a, b) => {
    if (a.id === "" && b.id !== "") return -1;
    if (b.id === "" && a.id !== "") return 1;
    return b.count - a.count || a.label.localeCompare(b.label);
  });
  return result;
}

const STRICT_SEMVER3_PATTERN = /^(v?)(\d+)\.(\d+)\.(\d+)$/;

function formatVersion(
  identity: Pick<TagIdentity, "series" | "seriesPosition" | "separator" | "versionPrefix">,
  core: string,
): string {
  if (identity.series && identity.seriesPosition === "suffix") {
    return `${identity.versionPrefix}${core}${identity.separator}${identity.series}`;
  }
  return `${identity.series}${identity.separator}${identity.versionPrefix}${core}`;
}

function compareParts(a: readonly bigint[], b: readonly bigint[]): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index] ?? 0n;
    const right = b[index] ?? 0n;
    if (left !== right) return left > right ? 1 : -1;
  }
  return 0;
}

function suggestForCalver(best: TagIdentity, existingNames: Set<string>, now: Date): VersionSuggestion[] {
  const sep = best.dateSeparator ?? "-";
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const todayCore = `${year}${sep}${month}${sep}${day}`;
  const todayBase = formatVersion(best, todayCore);
  const suggestions: VersionSuggestion[] = [];
  if (!existingNames.has(todayBase)) {
    suggestions.push({ kind: "date", label: "今日日期", version: todayBase });
  } else {
    const revSep = sep === "" ? "." : sep;
    let seq = 1;
    while (existingNames.has(formatVersion(best, `${todayCore}${revSep}${seq}`))) seq += 1;
    suggestions.push({ kind: "date", label: "今日修订", version: formatVersion(best, `${todayCore}${revSep}${seq}`) });
  }
  if (best.numbers.length >= 4) {
    const [y, m, d, rev] = best.numbers;
    const revSep = sep === "" ? "." : sep;
    const nextRev = formatVersion(best, `${y}${sep}${String(m).padStart(2, "0")}${sep}${String(d).padStart(2, "0")}${revSep}${rev + 1n}`);
    if (nextRev !== suggestions[0]?.version && !existingNames.has(nextRev)) {
      suggestions.push({ kind: "revision", label: "递增修订", version: nextRev });
    }
  }
  return suggestions;
}

/**
 * 下一个版本号候选：智能适配当前系列的实际版本规划，不局限于三段 SemVer：
 * - 三段 SemVer（`v1.5.0`、`plugin-sdk/v0.12.0`、`pkg@1.0.0`）：提供补丁 / 次版本 / 主版本；
 * - 两段版本（`v1.5`、`release/2.1`）：提供次版本 / 主版本；
 * - 四段版本（`v1.2.3.4`）：提供修订 / 补丁 / 次版本；
 * - 日期 CalVer（`2026-12-10`、`2026.12.10`、`20261210`）：提供今日日期或今日修订；
 * - 单段递增号（`v5`、`r42`、`build-108`）：提供下一递增号。
 * 若传入 `series`，只基于该系列内的标签计算建议并保留其系列前缀与分隔符。
 */
export function suggestNextVersions(
  tags: readonly Pick<TagRecord, "name">[],
  options: { series?: string | null; now?: Date } = {},
): VersionSuggestion[] {
  const { series = null, now = new Date() } = options;
  const scoped = series === null ? tags : tags.filter((tag) => parseTagIdentity(tag.name).series === series);
  const existingNames = new Set(tags.map((tag) => tag.name));

  // 当未指定系列且仓库存在多个系列时，优先采用根系列（无前缀）；根系列为空则回退全量
  const identities = scoped.map((tag) => parseTagIdentity(tag.name));
  const pool =
    series === null && identities.some((item) => item.series === "")
      ? identities.filter((item) => item.series === "")
      : identities;

  // 统计稳定版（非预发布）各形态，优先采用主流版本规划（三段 SemVer 优先于其他杂项，除非该系列本身以其他形态为主）
  const stable = pool.filter((item) => item.scheme !== "other" && item.prerelease === null);
  if (stable.length === 0) return [];

  const counts = new Map<TagVersionScheme, number>();
  for (const item of stable) counts.set(item.scheme, (counts.get(item.scheme) ?? 0) + 1);
  // 形态优先级：数量最多优先；数量相同时 semver3 > calver > version2 > version4 > counter
  const priority: Record<TagVersionScheme, number> = {
    semver3: 5,
    calver: 4,
    version2: 3,
    version4: 2,
    counter: 1,
    other: 0,
  };
  let targetScheme: TagVersionScheme = "semver3";
  let bestScore = -1;
  for (const [scheme, count] of counts) {
    const score = count * 10 + priority[scheme];
    if (score > bestScore) {
      bestScore = score;
      targetScheme = scheme;
    }
  }

  let best: TagIdentity | null = null;
  for (const item of stable) {
    if (item.scheme !== targetScheme) continue;
    if (!best || compareParts(item.numbers, best.numbers) > 0) best = item;
  }
  if (!best) return [];

  if (targetScheme === "semver3") {
    const [major, minor, patch] = best.numbers;
    return [
      { kind: "patch", label: "补丁", version: formatVersion(best, `${major}.${minor}.${patch + 1n}`) },
      { kind: "minor", label: "次版本", version: formatVersion(best, `${major}.${minor + 1n}.0`) },
      { kind: "major", label: "主版本", version: formatVersion(best, `${major + 1n}.0.0`) },
    ];
  }
  if (targetScheme === "version2") {
    const [major, minor] = best.numbers;
    return [
      { kind: "minor", label: "次版本", version: formatVersion(best, `${major}.${minor + 1n}`) },
      { kind: "major", label: "主版本", version: formatVersion(best, `${major + 1n}.0`) },
    ];
  }
  if (targetScheme === "version4") {
    const [major, minor, patch, rev] = best.numbers;
    return [
      { kind: "revision", label: "修订", version: formatVersion(best, `${major}.${minor}.${patch}.${rev + 1n}`) },
      { kind: "patch", label: "补丁", version: formatVersion(best, `${major}.${minor}.${patch + 1n}.0`) },
      { kind: "minor", label: "次版本", version: formatVersion(best, `${major}.${minor + 1n}.0.0`) },
    ];
  }
  if (targetScheme === "calver") {
    return suggestForCalver(best, existingNames, now);
  }
  if (targetScheme === "counter") {
    const [num] = best.numbers;
    return [{ kind: "next", label: "下一版本", version: formatVersion(best, `${num + 1n}`) }];
  }
  return [];
}

/**
 * 下一个版本号建议：
 * 优先在形如 `v?X.Y.Z` 的标准三段标签里取版本最高者末位加 1（保持对既有调用方与语义的稳定兼容）；
 * 当仓库采用多前缀系列或非三段版本规划（两段、四段、CalVer、递增号）时，可配合 `suggestNextVersions` 给出对应建议。
 */
export function suggestNextVersion(tags: readonly Pick<TagRecord, "name">[]): string | null {
  let best: { prefix: string; parts: [bigint, bigint, bigint] } | null = null;
  for (const tag of tags) {
    const match = STRICT_SEMVER3_PATTERN.exec(tag.name);
    if (!match) continue;
    const parts: [bigint, bigint, bigint] = [BigInt(match[2]), BigInt(match[3]), BigInt(match[4])];
    if (!best || compareParts(parts, best.parts) > 0) best = { prefix: match[1], parts };
  }
  if (!best) return null;
  const [major, minor, patch] = best.parts;
  return `${best.prefix}${major}.${minor}.${patch + 1n}`;
}

/**
 * 标签用于排序与展示的有效时间戳（秒）：优先打标签时间 taggedAt，缺失时回落 createdAt。
 * 缺失、非有限数或非正数统一归为 0。
 */
export function tagTimestamp(tag: Pick<TagRecord, "createdAt" | "taggedAt">): number {
  const raw = tag.taggedAt ?? tag.createdAt;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/**
 * 按指定方式稳定排序标签列表（默认按时间倒序）：
 * - `version`：保持输入顺序（后端 `-version:refname` 版本降序），不修改原数组；
 * - `time`：有效时间戳（> 0）排在前并按时间降序，缺失或 0 时间戳置后，同时间按原下标保序（版本倒序兜底）。
 */
export function sortTags<T extends Pick<TagRecord, "createdAt" | "taggedAt">>(
  tags: readonly T[],
  order: TagSortOrder = "time",
): T[] {
  if (order === "version") return [...tags];
  return tags
    .map((tag, index) => ({ tag, index, time: tagTimestamp(tag) }))
    .sort((a, b) => {
      if (a.time !== b.time) {
        if (a.time === 0) return 1;
        if (b.time === 0) return -1;
        return b.time - a.time;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.tag);
}

/**
 * 上一个标签（同系列感知）：
 * - 在当前排序下的标签列表中，优先在**同一命名空间/系列**中寻找紧邻的上一标签，避免 Monorepo 中
 *   `v1.5.0` 误与子包 `plugin-sdk/v0.12.0` 对比；
 * - 若当前标签是正式版（非预发布），在同系列中优先对齐上一个正式版（跳过同系列更早的 `-rc`/`-beta` 预发布）；
 *   若后面没有正式版，再回退到同系列紧邻的标签；
 * - 当前标签是该系列中最早的标签或不在列表中时返回 null（变更区显示「自仓库起点」）。
 */
export function previousTag<T extends Pick<TagRecord, "name">>(tags: readonly T[], name: string): T | null {
  const index = tags.findIndex((tag) => tag.name === name);
  if (index < 0) return null;
  const current = parseTagIdentity(name);
  let fallbackSameSeries: T | null = null;
  for (let i = index + 1; i < tags.length; i += 1) {
    const candidate = tags[i];
    const parsed = parseTagIdentity(candidate.name);
    if (parsed.series !== current.series) continue;
    if (!fallbackSameSeries) fallbackSameSeries = candidate;
    if (current.prerelease === null && parsed.prerelease !== null) continue;
    return candidate;
  }
  return fallbackSameSeries;
}

/** 标签类型：只认后端给出的 annotated 字段，缺失时为 unknown。 */
export function tagKind(tag: Pick<TagRecord, "annotated">): TagKind {
  if (tag.annotated === true) return "annotated";
  if (tag.annotated === false) return "lightweight";
  return "unknown";
}

/**
 * 判断附注内容是否仅为标签名的无信息量重复（例如 `git tag -a v1.5.0 -m "v1.5.0"`、
 * `"release v1.5.1"` 或 `"plugin-sdk v0.12.0"`），用于在列表与详情里避免噪音重复。
 */
export function isRedundantTagNote(tag: Pick<TagRecord, "name" | "message" | "body">): boolean {
  const body = (tag.body ?? "").trim();
  if (body.length > 0) return false;
  const msg = tag.message.trim();
  if (!msg) return true;
  const normalizedMsg = msg.toLowerCase().replace(/^[:：\s]+|[:：\s]+$/g, "");
  const normalizedName = tag.name.toLowerCase();
  if (normalizedMsg === normalizedName) return true;
  const parsed = parseTagIdentity(tag.name);
  const shortLower = parsed.shortName.toLowerCase();
  if (normalizedMsg === shortLower) return true;
  if (parsed.series && normalizedMsg === `${parsed.series.toLowerCase()} ${shortLower}`) return true;
  if (normalizedMsg === `release ${normalizedName}` || normalizedMsg === `release ${shortLower}`) return true;
  if (normalizedMsg === `tag ${normalizedName}` || normalizedMsg === `version ${normalizedName}`) return true;
  return false;
}

/** 标签在列表中展示的有效副标题：附注有实质内容时展示附注，否则优先展示提交标题。 */
export function tagRowSummary(tag: Pick<TagRecord, "name" | "annotated" | "message" | "body" | "commitSubject">): {
  text: string;
  isCommit: boolean;
} {
  const kind = tagKind(tag);
  if (kind === "annotated") {
    if (!isRedundantTagNote(tag)) return { text: tag.message.trim(), isCommit: false };
    if (tag.commitSubject) return { text: tag.commitSubject, isCommit: true };
    return { text: tag.message.trim(), isCommit: false };
  }
  if (kind === "lightweight") {
    return { text: tag.commitSubject || "", isCommit: true };
  }
  if (tag.commitSubject && isRedundantTagNote(tag)) {
    return { text: tag.commitSubject, isCommit: true };
  }
  return { text: tag.message.trim() || tag.commitSubject || "", isCommit: !tag.message.trim() && Boolean(tag.commitSubject) };
}

/** 标签相对远程的状态；remoteTags 为 null 表示远程状态未知。 */
export function tagRemoteState(
  tag: Pick<TagRecord, "name" | "targetOid">,
  remoteTags: ReadonlyMap<string, string> | null,
): TagRemoteState {
  if (!remoteTags) return "unknown";
  const oid = remoteTags.get(tag.name);
  if (oid === undefined) return "unpushed";
  return oid === tag.targetOid ? "pushed" : "diverged";
}

/** 标签是否落在某个状态筛选里；远程状态未知时只有「全部」能命中。 */
export function matchesTagFilter(
  tag: Pick<TagRecord, "name" | "targetOid">,
  filter: TagFilter,
  remoteTags: ReadonlyMap<string, string> | null,
): boolean {
  if (filter === "all") return true;
  if (filter === "remoteOnly") return false;
  return tagRemoteState(tag, remoteTags) === filter;
}

/** 三个状态筛选的数量；远程状态未知时未推送与远程不同为 null。 */
export function filterCounts(
  tags: readonly Pick<TagRecord, "name" | "targetOid">[],
  remoteTags: ReadonlyMap<string, string> | null,
): TagFilterCounts {
  if (!remoteTags) return { all: tags.length, unpushed: null, diverged: null };
  let unpushed = 0;
  let diverged = 0;
  for (const tag of tags) {
    const state = tagRemoteState(tag, remoteTags);
    if (state === "unpushed") unpushed += 1;
    else if (state === "diverged") diverged += 1;
  }
  return { all: tags.length, unpushed, diverged };
}

const MERGE_COMMIT_PATTERN = /^Merge (?:pull request|branch|remote-tracking branch|tag)\b/i;
const CONVENTIONAL_PATTERN = /^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/;

/** 判断是否为常见自动合并提交（如 Merge pull request / Merge branch）。 */
export function isMergeCommitSummary(summary: string): boolean {
  return MERGE_COMMIT_PATTERN.test(summary.trim());
}

/** 将提交列表按 Conventional Commits 类型分组，方便发布审阅与生成变更日志。 */
export function groupCommitsByType(commits: readonly HistoryCommit[]): CommitTypeGroup[] {
  const buckets: Record<CommitTypeGroup["id"], HistoryCommit[]> = {
    breaking: [],
    feat: [],
    fix: [],
    perf: [],
    docs: [],
    chore: [],
    other: [],
  };
  for (const commit of commits) {
    const match = CONVENTIONAL_PATTERN.exec(commit.summary.trim());
    if (!match) {
      buckets.other.push(commit);
      continue;
    }
    const type = match[1].toLowerCase();
    const breaking = Boolean(match[3]);
    if (breaking) {
      buckets.breaking.push(commit);
    } else if (type === "feat") {
      buckets.feat.push(commit);
    } else if (type === "fix" || type === "revert") {
      buckets.fix.push(commit);
    } else if (type === "perf" || type === "refactor") {
      buckets.perf.push(commit);
    } else if (type === "docs") {
      buckets.docs.push(commit);
    } else if (type === "chore" || type === "build" || type === "ci" || type === "test" || type === "style") {
      buckets.chore.push(commit);
    } else {
      buckets.other.push(commit);
    }
  }
  const meta: { id: CommitTypeGroup["id"]; label: string }[] = [
    { id: "breaking", label: "破坏性变更" },
    { id: "feat", label: "新功能" },
    { id: "fix", label: "问题修复" },
    { id: "perf", label: "性能与重构" },
    { id: "docs", label: "文档" },
    { id: "chore", label: "工程与维护" },
    { id: "other", label: "其他提交" },
  ];
  return meta.filter((item) => buckets[item.id].length > 0).map((item) => ({ ...item, commits: buckets[item.id] }));
}

/** 生成简洁的 Markdown 变更日志，便于直接粘贴为 Release Notes。 */
export function formatChangelogMarkdown(
  commits: readonly HistoryCommit[],
  title: string,
  grouped = true,
): string {
  const lines: string[] = [`## ${title}`, ""];
  if (grouped) {
    for (const group of groupCommitsByType(commits)) {
      lines.push(`### ${group.label} (${group.commits.length})`);
      for (const commit of group.commits) {
        lines.push(`- ${commit.summary} (\`${commit.oid.slice(0, 7)}\`)`);
      }
      lines.push("");
    }
  } else {
    for (const commit of commits) {
      lines.push(`- ${commit.summary} (\`${commit.oid.slice(0, 7)}\`)`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

/* ------------------------------------------------------------------ *
 * R3 远程标签同步、R5 签名验证、R6 变更日志导出（纯函数，供 TagManager / TagDetail 使用）
 * ------------------------------------------------------------------ */

/** 只在远程存在、本地没有同名的标签。 */
export interface RemoteOnlyTag {
  name: string;
  /** 解引用后的提交 oid。 */
  oid: string;
  /** 远程引用本身的值（附注标签为标签对象）；旧后端缺省为 null。 */
  objectOid: string | null;
}

/** 标签名的版本感知倒序（v10 在 v9 之前），用于没有时间信息的仅远程标签。 */
export function compareTagNamesDesc(left: string, right: string): number {
  return right.localeCompare(left, undefined, { numeric: true, sensitivity: "base" });
}

/**
 * 仅远程存在的标签：远程列表中本地没有同名的项，按版本号倒序。
 * remote 为 null（远程状态未知）时返回空数组。
 */
export function remoteOnlyTags(
  local: readonly Pick<TagRecord, "name">[],
  remote: readonly { name: string; oid: string; objectOid?: string | null }[] | null,
): RemoteOnlyTag[] {
  if (!remote) return [];
  const names = new Set(local.map((tag) => tag.name));
  return remote
    .filter((tag) => !names.has(tag.name))
    .map((tag) => ({ name: tag.name, oid: tag.oid, objectOid: tag.objectOid ?? null }))
    .sort((left, right) => compareTagNamesDesc(left.name, right.name));
}

/** 本地多余的标签：远程状态已知时，本地有而远程没有的标签（即未推送）。 */
export function localOnlyTags<T extends Pick<TagRecord, "name" | "targetOid">>(
  local: readonly T[],
  remoteTags: ReadonlyMap<string, string> | null,
): T[] {
  if (!remoteTags) return [];
  return local.filter((tag) => !remoteTags.has(tag.name));
}

/** 签名验证在列表 / 详情中的显示。tone 与 .chip 的语气类名一致。 */
export interface TagVerifyView {
  label: string;
  tone: "neutral" | "ok" | "danger" | "warn";
  title: string;
  /** 已完成验证（不是「已签名、未验证」的中性状态）。 */
  verified: boolean;
  /** 签名者（有效时）；没有时为 null。 */
  signer?: string | null;
  /** 无效 / 无法验证的原因说明；有效或未验证时为 null。 */
  reason?: string | null;
  /** 验证环境说明：远端仓库注明按远端主机的密钥环境验证；本机仓库为 null。 */
  environment?: string | null;
}

/** 远端（SSH）仓库的签名验证在远端主机上执行：用的是远端主机的 gpg / ssh-keygen 与密钥。 */
export const TAG_VERIFY_REMOTE_NOTE = "远端仓库：按远端主机上的 gpg / ssh-keygen 与密钥环境验证";

const VERIFY_REASONS: Readonly<Record<string, string>> = Object.freeze({
  missing_key: "本机没有签名者的公钥，无法验证",
  no_allowed_signers: "没有配置 gpg.ssh.allowedSignersFile，无法验证 SSH 签名",
  tool_missing: "本机找不到 gpg 或 ssh-keygen，无法验证",
  expired_key: "签名密钥已过期",
  revoked_key: "签名密钥已被吊销",
  bad_signature: "签名与标签内容不符，可能已被篡改",
  remote_unsupported: "当前远端组件不支持验证签名，请升级远端组件",
});

/**
 * SSH 签名的 bad_signature 覆盖面更宽：ssh-keygen 在内容被改动、密钥不匹配、密钥已吊销（gpg.ssh.revocationFile）
 * 或 allowed signers 限制了签名命名空间时都只报「Could not verify signature」，不能一律说成篡改。
 */
const SSH_BAD_SIGNATURE = "SSH 签名验证未通过：可能是内容被改动、密钥不匹配、密钥已被吊销，或该密钥不允许用于 Git 签名";

/** 验证失败 / 无法验证的原因说明；未知原因原样返回（或用 note）。 */
export function tagVerifyReasonText(reason: string | null | undefined, note?: string | null, remote = false, format?: string | null): string {
  const known = reason === "bad_signature" && format === "ssh" ? SSH_BAD_SIGNATURE : reason ? VERIFY_REASONS[reason] : undefined;
  const text = known ?? (note?.trim() || reason || "原因未知");
  // 远端仓库在远端主机上验证：说明里的「本机」指远端主机。
  return remote ? text.replace(/本机/g, "远端主机") : text;
}

/**
 * 标签签名的显示：未验证前带签名的标签只显示中性的「已签名」，
 * 验证后显示有效 / 无效 / 无法验证及原因与签名者。没有签名且没有验证结果时返回 null。
 */
export function tagVerifyView(
  result: Pick<TagVerifyResult, "status" | "reason" | "signer" | "note"> & Partial<Pick<TagVerifyResult, "format">> | null | undefined,
  signed: boolean | undefined,
  options: { remote?: boolean } = {},
): TagVerifyView | null {
  const remote = options.remote === true;
  const environment = remote ? TAG_VERIFY_REMOTE_NOTE : null;
  /** 远端仓库的结论都附上验证环境，避免把远端主机的密钥状态当成本机的。 */
  const withEnvironment = (text: string) => (environment ? `${text}（${environment}）` : text);
  if (!result) {
    return signed
      ? { label: "已签名", tone: "neutral", title: "带有签名，尚未验证；点「验证签名」检查签名是否有效", verified: false, signer: null, reason: null, environment }
      : null;
  }
  if (result.status === "valid") {
    const signer = result.signer?.trim() || null;
    return { label: "签名有效", tone: "ok", title: withEnvironment(signer ? `签名有效 · 签名者：${signer}` : "签名有效"), verified: true, signer, reason: null, environment };
  }
  if (result.status === "invalid") {
    const reason = tagVerifyReasonText(result.reason ?? "bad_signature", result.note, remote, result.format);
    return { label: "签名无效", tone: "danger", title: withEnvironment(`签名无效：${reason}`), verified: true, signer: result.signer?.trim() || null, reason, environment };
  }
  if (result.status === "unverifiable") {
    const reason = tagVerifyReasonText(result.reason, result.note, remote);
    return { label: "无法验证", tone: "warn", title: withEnvironment(`无法验证签名：${reason}`), verified: true, signer: result.signer?.trim() || null, reason, environment };
  }
  return signed ? { label: "已签名", tone: "neutral", title: "带有签名，尚未验证", verified: false, signer: null, reason: null, environment } : null;
}

/** 签名验证结果的缓存键：同名标签被移动后（标签对象变化）结果失效。 */
export function tagVerifyKey(tag: Pick<TagRecord, "name" | "targetOid" | "objectOid">): string {
  return `${tag.name}\u0000${tag.objectOid ?? tag.targetOid}`;
}

/** 剪贴板目标的提交数上限（与后端 changelog::CLIPBOARD_MAX_COMMITS 一致）。 */
export const CHANGELOG_CLIPBOARD_MAX_COMMITS = 5000;

/** 复制到剪贴板不可用的原因；规模未知或在上限内时返回 null。 */
export function changelogClipboardBlockedReason(total: number | null | undefined): string | null {
  if (total == null || total <= CHANGELOG_CLIPBOARD_MAX_COMMITS) return null;
  return `区间共 ${total} 个提交，超过剪贴板上限 ${CHANGELOG_CLIPBOARD_MAX_COMMITS} 个，请保存为文件`;
}

/** 导出文件的默认文件名：CHANGELOG-<标签>.md（标签名里的 / 等换成 -）。 */
export function changelogFileName(tagName: string, format: "markdown" | "text" = "markdown"): string {
  const safe = tagName.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "") || "tag";
  return `CHANGELOG-${safe}.${format === "markdown" ? "md" : "txt"}`;
}
