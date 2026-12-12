import type { GitConfigSnapshot, IdentityProfile, IdentityProfilesState, IdentityRule } from "./types";

/**
 * 应用内身份档案的纯逻辑（R9）：匹配规则、提示抑制与界面展示文案。
 *
 * 匹配只用于「打开仓库后提示应用哪个身份」，从不自动写入：
 * 当前仓库的 local user.email 未设置、规则命中（远程主机或仓库路径前缀）、且该仓库没被选过「不再提示」，
 * 才返回候选档案。档案按列表顺序取第一个命中的，同一档案内规则按顺序取第一个命中的作为原因。
 */

/** 「不再提示」仓库键的上限，超过时淘汰最早的。 */
export const IDENTITY_DISMISSED_LIMIT = 500;

export interface IdentityProfileMatch {
  profile: IdentityProfile;
  /** 命中的规则。 */
  rule: IdentityRule;
  /** 规则命中的具体对象：远程主机名或仓库路径。 */
  matched: string;
}

export interface IdentityMatchOptions {
  /** 用来展开路径前缀规则里的 `~`；不给时含 `~` 的前缀不参与匹配。 */
  homeDir?: string | null;
}

/**
 * 从远程 URL 取主机名（小写、去端口与用户名）：支持 `scheme://[user@]host[:port]/…`
 * 与 scp 写法 `[user@]host:path`；本机路径（含 Windows 盘符路径）返回 null。
 */
export function remoteUrlHost(url: string): string | null {
  const value = url.trim();
  if (!value) return null;
  const scheme = value.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i);
  if (scheme) {
    if (/^file:/i.test(value)) return null;
    const authority = scheme[1].replace(/^[^@]*@/, "");
    const bracketed = authority.match(/^\[([^\]]+)\]/);
    const host = bracketed ? bracketed[1] : authority.replace(/:\d*$/, "");
    return host ? host.toLowerCase() : null;
  }
  if (/^[a-z]:[\\/]/i.test(value) || value.startsWith("/") || value.startsWith(".") || value.startsWith("\\")) return null;
  const scp = value.match(/^(?:[^@/:\s]+@)?(\[[^\]]+\]|[^:/\s]+):(?!\/\/)/);
  if (!scp) return null;
  const host = scp[1].replace(/^\[|\]$/g, "");
  // 单个字母的「主机」实际是 Windows 盘符（C:foo）。
  if (host.length <= 1) return null;
  return host.toLowerCase();
}

/** 主机规则：大小写不敏感；`*` 匹配任意字符（`*.corp.example` 命中各级子域，不含 corp.example 本身）。 */
export function hostMatches(pattern: string, host: string): boolean {
  const needle = pattern.trim().toLowerCase();
  const target = host.trim().toLowerCase();
  if (!needle || !target) return false;
  if (!needle.includes("*")) return needle === target;
  const body = needle
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`).test(target);
}

function normalizePath(value: string): string {
  let normalized = value.trim().replace(/\\/g, "/");
  const unc = normalized.startsWith("//");
  normalized = normalized.replace(/\/{2,}/g, "/");
  if (unc) normalized = `/${normalized}`;
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized)) normalized = normalized.replace(/\/+$/, "");
  return normalized;
}

function isWindowsPath(value: string): boolean {
  return /^[a-z]:\//i.test(value) || value.startsWith("//");
}

/**
 * 路径前缀规则：按路径段匹配（`/work` 命中 `/work/app`，不命中 `/workspace`），
 * 分隔符 `\` 与 `/` 等价；Windows 路径大小写不敏感。
 */
export function pathPrefixMatches(prefix: string, repoPath: string, options: IdentityMatchOptions = {}): boolean {
  let rawPrefix = prefix.trim();
  if (!rawPrefix || !repoPath.trim()) return false;
  if (rawPrefix === "~" || rawPrefix.startsWith("~/") || rawPrefix.startsWith("~\\")) {
    if (!options.homeDir) return false;
    rawPrefix = `${options.homeDir}${rawPrefix.slice(1)}`;
  }
  let base = normalizePath(rawPrefix);
  let target = normalizePath(repoPath);
  if (isWindowsPath(base) || isWindowsPath(target)) {
    base = base.toLowerCase();
    target = target.toLowerCase();
  }
  if (target === base) return true;
  const withSlash = base.endsWith("/") ? base : `${base}/`;
  return target.startsWith(withSlash);
}

const SOURCE_LABEL = { local: "本仓库", global: "全局", system: "系统" } as const;

/** 「不再提示」列表使用的仓库键：分隔符统一为 `/`、去掉末尾斜杠。 */
export function identityRepoKey(repoPath: string): string {
  return normalizePath(repoPath);
}

/** 与给定仓库是否同一个键：Windows 路径大小写不敏感（与路径前缀规则一致）。 */
function sameRepoKey(repoPath: string): (other: string) => boolean {
  const key = identityRepoKey(repoPath);
  const caseless = isWindowsPath(key);
  return (other: string) => {
    const normalized = identityRepoKey(other);
    return caseless ? normalized.toLowerCase() === key.toLowerCase() : normalized === key;
  };
}

/** 档案的第一条命中规则；都不命中时返回 null。 */
export function profileRuleMatch(
  profile: IdentityProfile,
  repoPath: string,
  remoteUrls: readonly string[],
  options: IdentityMatchOptions = {},
): { rule: IdentityRule; matched: string } | null {
  const hosts = remoteUrls.map(remoteUrlHost).filter((host): host is string => Boolean(host));
  for (const rule of profile.rules) {
    if (rule.kind === "remoteHost") {
      const host = hosts.find((candidate) => hostMatches(rule.pattern, candidate));
      if (host) return { rule, matched: host };
    } else if (rule.kind === "pathPrefix" && pathPrefixMatches(rule.pattern, repoPath, options)) {
      return { rule, matched: repoPath };
    }
  }
  return null;
}

/**
 * 打开仓库时应提示的身份档案：local user.email 已设置（非空）、仓库已在 dismissed 中、
 * 或没有任何规则命中时返回 null。纯函数，不读写任何状态。
 */
export function matchProfile(
  repoPath: string,
  remoteUrls: readonly string[],
  localEmail: string | null | undefined,
  dismissed: readonly string[],
  profiles: readonly IdentityProfile[],
  options: IdentityMatchOptions = {},
): IdentityProfileMatch | null {
  if (!repoPath.trim()) return null;
  if (localEmail != null && localEmail.trim() !== "") return null;
  const same = sameRepoKey(repoPath);
  if (dismissed.some(same)) return null;
  for (const profile of profiles) {
    const hit = profileRuleMatch(profile, repoPath, remoteUrls, options);
    if (hit) return { profile, rule: hit.rule, matched: hit.matched };
  }
  return null;
}

/** 把仓库加入「不再提示」：已存在则移到末尾（最近），超过上限淘汰最早的。 */
export function dismissIdentityPrompt(state: IdentityProfilesState, repoPath: string): IdentityProfilesState {
  const key = identityRepoKey(repoPath);
  const same = sameRepoKey(repoPath);
  const rest = state.promptDismissed.filter((entry) => !same(entry));
  const promptDismissed = [...rest, key].slice(-IDENTITY_DISMISSED_LIMIT);
  return { ...state, promptDismissed };
}

/** 档案应用到仓库时会写入的 local 配置（与后端 identity_profile_apply 顺序一致）。 */
export function identityConfigEntries(profile: IdentityProfile): [string, string][] {
  const entries: [string, string][] = [
    ["user.name", profile.userName],
    ["user.email", profile.userEmail],
  ];
  if (profile.signingFormat) entries.push(["gpg.format", profile.signingFormat]);
  if (profile.signingKey) entries.push(["user.signingkey", profile.signingKey]);
  if (profile.signCommits != null) entries.push(["commit.gpgsign", profile.signCommits ? "true" : "false"]);
  return entries;
}

/** 档案可能写入的签名相关键。 */
export const IDENTITY_SIGNING_KEYS = ["gpg.format", "user.signingkey", "commit.gpgsign"] as const;

/**
 * 应用档案后仍留在本仓库 local 配置里的签名设置：档案没有设置这些键（不会写入也不会清除），
 * 但仓库里已有 local 值（例如来自之前应用的另一个档案），提交时会与新身份混用。
 * 返回 `[键, local 值]`，顺序同 IDENTITY_SIGNING_KEYS。
 */
export function leftoverLocalSigning(profile: IdentityProfile, snapshot: GitConfigSnapshot | null | undefined): [string, string][] {
  if (!snapshot) return [];
  const written = new Set(identityConfigEntries(profile).map(([key]) => key));
  const leftovers: [string, string][] = [];
  for (const key of IDENTITY_SIGNING_KEYS) {
    if (written.has(key)) continue;
    const entry = snapshot.entries.find((item) => item.key.toLowerCase() === key);
    if (entry?.localValue != null) leftovers.push([key, entry.localValue]);
  }
  return leftovers;
}

/**
 * 签名密钥写入失败时的提醒：档案声明了 user.signingkey 却没写进去，提交签名会沿用仓库里原有的密钥（local 旧值或全局 / 系统值）。
 * 如果 commit.gpgsign=true 仍写入或已生效，会用旧密钥签名；没有任何密钥时签名会失败。未失败时返回 null。
 */
export function signingKeyFailureWarning(
  profile: IdentityProfile,
  failedKeys: readonly string[],
  snapshot: GitConfigSnapshot | null | undefined,
): string | null {
  if (!profile.signingKey || !failedKeys.includes("user.signingkey")) return null;
  const entry = (key: string) => snapshot?.entries.find((item) => item.key.toLowerCase() === key);
  const key = entry("user.signingkey");
  const signing = entry("commit.gpgsign")?.effectiveValue?.trim().toLowerCase();
  const signs = signing === "true" || signing === "yes" || signing === "on" || signing === "1";
  const current = key?.effectiveValue;
  const source = key && key.source !== "unset" ? SOURCE_LABEL[key.source] : null;
  const lead = signs ? "签名密钥没有写入，但提交仍会默认签名" : "签名密钥没有写入";
  if (current) return `${lead}：签名可能使用旧密钥 ${current}${source ? `（来自${source}配置）` : ""}，而不是档案里的密钥。`;
  return `${lead}：当前没有可用的签名密钥，签名可能改用 Git 的默认密钥或直接失败。`;
}

export function identityRuleLabel(rule: IdentityRule): string {
  return rule.kind === "remoteHost" ? `远程主机 ${rule.pattern}` : `路径前缀 ${rule.pattern}`;
}

/** 档案的一行摘要：`名字 <邮箱>`。 */
export function identityDisplay(name: string | null | undefined, email: string | null | undefined): string {
  const who = name?.trim() || "未设置名字";
  const mail = email?.trim();
  return mail ? `${who} <${mail}>` : who;
}


export interface EffectiveIdentity {
  name: string | null;
  email: string | null;
  /** user.email 的来源（没有邮箱时取 user.name 的来源）。 */
  source: "local" | "global" | "system" | "unset";
  /** `名字 <邮箱> · 来源`；都没设置时为「未设置提交身份」。 */
  label: string;
}

/** 从配置快照得到当前生效的提交身份（标题栏、提交区显示）。 */
export function effectiveIdentity(snapshot: GitConfigSnapshot | null | undefined): EffectiveIdentity {
  const entry = (key: string) => snapshot?.entries.find((item) => item.key.toLowerCase() === key);
  const name = entry("user.name");
  const email = entry("user.email");
  const nameValue = name?.effectiveValue ?? null;
  const emailValue = email?.effectiveValue ?? null;
  const source = email && email.source !== "unset" ? email.source : name?.source ?? "unset";
  if (!nameValue && !emailValue) return { name: null, email: null, source: "unset", label: "未设置提交身份" };
  const label = source === "unset" ? identityDisplay(nameValue, emailValue) : `${identityDisplay(nameValue, emailValue)} · ${SOURCE_LABEL[source]}`;
  return { name: nameValue, email: emailValue, source, label };
}

/** 基本邮箱格式（与后端 is_basic_email 一致）：恰好一个 @，两侧非空，不含空白、尖括号与逗号。 */
export function isBasicEmail(value: string): boolean {
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@") || at === value.length - 1) return false;
  const domain = value.slice(at + 1);
  if (domain.startsWith(".") || domain.endsWith(".")) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\s<>,\u0000-\u001f\u007f]/.test(value);
}

export type IdentityDraftErrors = Partial<Record<"label" | "userName" | "userEmail" | `rule-${number}`, string>>;

/** 档案草稿的就地校验（后端还会再校验一次，并拒绝私钥内容）。 */
export function validateIdentityDraft(profile: IdentityProfile): IdentityDraftErrors {
  const errors: IdentityDraftErrors = {};
  if (!profile.label.trim()) errors.label = "请填写档案名称";
  if (!profile.userName.trim()) errors.userName = "请填写提交作者名";
  const email = profile.userEmail.trim();
  if (!email) errors.userEmail = "请填写提交邮箱";
  else if (!isBasicEmail(email)) errors.userEmail = "邮箱格式不正确，应形如 name@example.com";
  profile.rules.forEach((rule, index) => {
    const pattern = rule.pattern.trim();
    if (!pattern) errors[`rule-${index}`] = "请填写匹配内容，或删除这条规则";
    else if (rule.kind === "remoteHost" && (/\s/.test(pattern) || pattern.includes("/") || pattern.includes("@"))) {
      errors[`rule-${index}`] = "只填写主机名，例如 github.com 或 *.corp.example";
    }
  });
  return errors;
}

/** 新档案标识：只含字母、数字、- 与 _（后端校验要求）。 */
export function newIdentityProfileId(existing: readonly IdentityProfile[] = []): string {
  const taken = new Set(existing.map((profile) => profile.id));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const random = Math.random().toString(36).slice(2, 10);
    const id = `profile-${Date.now().toString(36)}-${random}`;
    if (!taken.has(id)) return id;
  }
  return `profile-${taken.size + 1}-${Date.now()}`;
}
