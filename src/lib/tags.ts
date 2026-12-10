import type { TagRecord, TagSortOrder } from "./types";

/** 标签类型：字段缺失（旧后端、旧远端组件）时为 unknown，不冒充附注标签。 */
export type TagKind = "annotated" | "lightweight" | "unknown";

/** 单个标签相对远程的状态；unknown 表示还没读到或读不到远程标签。 */
export type TagRemoteState = "pushed" | "unpushed" | "diverged" | "unknown";

/** 标签视图左栏的状态筛选。 */
export type TagFilter = "all" | "unpushed" | "diverged";

export interface TagFilterCounts {
  all: number;
  /** 远程状态未知时为 null（界面禁用该筛选并说明原因）。 */
  unpushed: number | null;
  diverged: number | null;
}

/**
 * 新建标签名称校验：镜像 src-tauri/src/git/tags.rs 的 validate_tag_name，
 * 补上 git check-ref-format refs/tags/<name> 的分段规则（/ 开头结尾、//、分段以 . 开头或以 .lock 结尾），
 * 并检查本地重名。
 * 通过时返回 null，否则返回给用户看的中文原因。
 */
export function validateTagName(name: string, existingNames: Iterable<string> = []): string | null {
  if (name === "") return "请输入标签名称。";
  if (name.startsWith("-")) return "标签名称不能以 - 开头。";
  if (/\s/u.test(name)) return "标签名称不能包含空格或其它空白字符。";
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(name)) return "标签名称不能包含控制字符。";
  const bad = [...name].find((character) => "~^:?*[\\".includes(character));
  if (bad !== undefined) return `标签名称不能包含 ${bad}。`;
  if (name.includes("..")) return "标签名称不能包含连续的 ..。";
  if (name.includes("@{")) return "标签名称不能包含 @{。";
  if (name.endsWith(".lock")) return "标签名称不能以 .lock 结尾。";
  if (name.endsWith(".")) return "标签名称不能以 . 结尾。";
  if (name.startsWith("/") || name.endsWith("/")) return "标签名称不能以 / 开头或结尾。";
  if (name.includes("//")) return "标签名称不能包含连续的 //。";
  for (const segment of name.split("/")) {
    if (segment.startsWith(".")) return "标签名称中以 / 分隔的每一段都不能以 . 开头。";
    if (segment.endsWith(".lock")) return "标签名称中以 / 分隔的每一段都不能以 .lock 结尾。";
  }
  for (const existing of existingNames) {
    if (existing === name) return `已有名为 ${name} 的标签。`;
  }
  return null;
}

const VERSION_PATTERN = /^(v?)(\d+)\.(\d+)\.(\d+)$/;

export interface VersionSuggestion {
  kind: "patch" | "minor" | "major";
  label: string;
  version: string;
}

/**
 * 下一个版本号候选：在形如 v?X.Y.Z 的标签里取版本最高者，
 * 依次给出补丁（Patch）、次版本（Minor）、主版本（Major）三个候选，保留 v 前缀。
 * 没有可识别的版本号时返回空数组。
 */
export function suggestNextVersions(tags: readonly Pick<TagRecord, "name">[]): VersionSuggestion[] {
  let best: { prefix: string; parts: [bigint, bigint, bigint] } | null = null;
  for (const tag of tags) {
    const match = VERSION_PATTERN.exec(tag.name);
    if (!match) continue;
    const parts: [bigint, bigint, bigint] = [BigInt(match[2]), BigInt(match[3]), BigInt(match[4])];
    if (!best || compareParts(parts, best.parts) > 0) best = { prefix: match[1], parts };
  }
  if (!best) return [];
  const [major, minor, patch] = best.parts;
  const { prefix } = best;
  return [
    { kind: "patch", label: "补丁", version: `${prefix}${major}.${minor}.${patch + 1n}` },
    { kind: "minor", label: "次版本", version: `${prefix}${major}.${minor + 1n}.0` },
    { kind: "major", label: "主版本", version: `${prefix}${major + 1n}.0.0` },
  ];
}

/**
 * 下一个版本号建议：在形如 v?X.Y.Z 的标签里取版本最高者，末位加 1，保留 v 前缀。
 * 版本相同时取列表中靠前的一个；没有可识别的版本号时返回 null。
 */
export function suggestNextVersion(tags: readonly Pick<TagRecord, "name">[]): string | null {
  return suggestNextVersions(tags)[0]?.version ?? null;
}

function compareParts(a: readonly bigint[], b: readonly bigint[]): number {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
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
 * 上一个标签：在当前排序下的标签列表中取当前标签紧邻的下一项。
 * 当前标签是最后一项或不在列表中时返回 null（变更区显示「自仓库起点」）。
 */
export function previousTag<T extends Pick<TagRecord, "name">>(tags: readonly T[], name: string): T | null {
  const index = tags.findIndex((tag) => tag.name === name);
  if (index < 0) return null;
  return tags[index + 1] ?? null;
}

/** 标签类型：只认后端给出的 annotated 字段，缺失时为 unknown。 */
export function tagKind(tag: Pick<TagRecord, "annotated">): TagKind {
  if (tag.annotated === true) return "annotated";
  if (tag.annotated === false) return "lightweight";
  return "unknown";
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
