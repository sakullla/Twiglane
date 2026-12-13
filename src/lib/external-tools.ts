import type {
  ConfiguredExternalTool,
  DetectedExternalTool,
  ExternalToolDefaults,
  ExternalToolEntry,
  ExternalToolKind,
  ExternalToolLaunchRequest,
  ExternalToolsConfig,
} from "./types";

/**
 * 外部工具前端模型（R11–R14）：多工具列表、全局默认与仓库默认的解析，菜单文案与不可用原因。
 *
 * 与后端 `external_tools.rs` 的约定保持一致：
 * - 旧单槽位配置（`editor/terminal/diffTool/mergeTool`）在 `tools` 为空时视为 `legacy-<类别>` 工具并作为该类别全局默认；
 * - 启动解析顺序：显式 `toolId` → 仓库默认 → 全局默认 → 该类别第一个工具；
 * - 仓库默认的键就是仓库路径（`opened.summary.path`，即后端 repo_key 规范化根路径）。
 */

export const EXTERNAL_TOOL_KINDS: readonly ExternalToolKind[] = Object.freeze(["editor", "terminal", "diffTool", "mergeTool"]);

/** 类别名（用于「未配置外部编辑器」「外部工具设置」等文案）。 */
export const EXTERNAL_TOOL_KIND_LABELS: Readonly<Record<ExternalToolKind, string>> = Object.freeze({
  editor: "外部编辑器",
  terminal: "外部终端",
  diffTool: "外部对比工具",
  mergeTool: "外部合并工具",
});

/** 远端（SSH）仓库下外部本机工具不可用的统一原因。 */
export const EXTERNAL_TOOL_REMOTE_REASON = "外部本机工具仅支持本地仓库";

/** 「外部工具设置…」菜单项文案。 */
export const EXTERNAL_TOOL_SETTINGS_LABEL = "外部工具设置…";

/** 旧单槽位迁移后的工具 id（与后端 LEGACY_TOOL_IDS 一致）。 */
export const LEGACY_TOOL_IDS: Readonly<Record<ExternalToolKind, string>> = Object.freeze({
  editor: "legacy-editor",
  terminal: "legacy-terminal",
  diffTool: "legacy-diff-tool",
  mergeTool: "legacy-merge-tool",
});

/** 已不推荐的旧预设：保留用户配置，只在设置页给出说明。 */
export const RETIRED_PRESETS: Readonly<Record<string, string>> = Object.freeze({
  nvim: "该预设已不推荐：Neovim 需要终端，直接启动无法使用。建议改用终端预设或其他编辑器。",
  idea: "该预设已不推荐：已由 JetBrains 全家桶探测取代，建议重新探测后加入对应版本。",
});

const JETBRAINS_PRODUCTS: Readonly<Record<string, string>> = Object.freeze({
  idea: "IntelliJ IDEA",
  "idea-ce": "IntelliJ IDEA CE",
  webstorm: "WebStorm",
  pycharm: "PyCharm",
  "pycharm-ce": "PyCharm CE",
  goland: "GoLand",
  clion: "CLion",
  rider: "Rider",
  rustrover: "RustRover",
  phpstorm: "PhpStorm",
  rubymine: "RubyMine",
  datagrip: "DataGrip",
  dataspell: "DataSpell",
  "android-studio": "Android Studio",
});

/** 预设友好名（chip 与迁移后的显示名）；同一产品的 diff / merge 预设与编辑器同名。 */
const PRESET_NAMES: Readonly<Record<string, string>> = Object.freeze({
  vscode: "Visual Studio Code",
  vscodium: "VSCodium",
  cursor: "Cursor",
  windsurf: "Windsurf",
  zed: "Zed",
  sublime: "Sublime Text",
  "visual-studio": "Visual Studio",
  notepadpp: "Notepad++",
  xcode: "Xcode",
  emacsclient: "Emacs (emacsclient)",
  emacs: "Emacs",
  "windows-terminal": "Windows Terminal",
  pwsh: "PowerShell 7",
  "git-bash": "Git Bash",
  iterm2: "iTerm2",
  ghostty: "Ghostty",
  wezterm: "WezTerm",
  "macos-terminal": "Terminal",
  kitty: "Kitty",
  alacritty: "Alacritty",
  "gnome-terminal": "GNOME Terminal",
  konsole: "Konsole",
  bcompare: "Beyond Compare",
  winmerge: "WinMerge",
  meld: "Meld",
  kdiff3: "KDiff3",
  p4merge: "P4Merge",
  kaleidoscope: "Kaleidoscope",
  idea: "IntelliJ IDEA",
  nvim: "Neovim",
});

const VSCODE_EDITOR_ARGS = ["{repo}", "--goto", "{file}:{line}:{col}"];
const VSCODE_DIFF_ARGS = ["--diff", "{local}", "{remote}"];
const VSCODE_MERGE_ARGS = ["--merge", "{remote}", "{local}", "{base}", "{merged}"];
const SIMPLE_EDITOR_ARGS = ["{repo}", "{file}:{line}:{col}"];
// JetBrains `--column` 从 0 起算，用 `{col0}`（与后端 jetbrains.rs 一致）。
const JETBRAINS_EDITOR_ARGS = ["{repo}", "--line", "{line}", "--column", "{col0}", "{file}"];
const JETBRAINS_DIFF_ARGS = ["diff", "{local}", "{remote}"];
const JETBRAINS_MERGE_ARGS = ["merge", "{local}", "{remote}", "{base}", "{merged}"];

/**
 * 跨平台参数一致的预设默认参数（「恢复预设参数」的离线兜底）；与平台相关的预设（终端、部分对比工具）
 * 以本次探测结果的 defaultArgs 为准。
 */
const PRESET_ARGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  vscode: VSCODE_EDITOR_ARGS,
  vscodium: VSCODE_EDITOR_ARGS,
  cursor: VSCODE_EDITOR_ARGS,
  windsurf: VSCODE_EDITOR_ARGS,
  "vscode-diff": VSCODE_DIFF_ARGS,
  "vscodium-diff": VSCODE_DIFF_ARGS,
  "vscode-merge": VSCODE_MERGE_ARGS,
  "vscodium-merge": VSCODE_MERGE_ARGS,
  zed: SIMPLE_EDITOR_ARGS,
  sublime: SIMPLE_EDITOR_ARGS,
  "visual-studio": ["/Edit", "{file}"],
  // 与后端 presets.rs 一致：无文件打开仓库时以文件夹工作区打开，而不是一次打开目录下全部文件。
  notepadpp: ["-openFoldersAsWorkspace", "-n{line}", "-c{col}", "{file}"],
  xcode: ["--line", "{line}", "{file}"],
  emacsclient: ["-n", "+{line}:{col}", "{file}"],
  emacs: ["+{line}:{col}", "{file}"],
});

function presetBase(presetId: string): string {
  return presetId.replace(/-(diff|merge)$/, "");
}

/** 预设友好名；未知预设返回 null。 */
export function presetDisplayName(presetId: string | null | undefined): string | null {
  const id = presetId?.trim();
  if (!id) return null;
  if (id.startsWith("jetbrains-")) return JETBRAINS_PRODUCTS[presetBase(id.slice("jetbrains-".length))] ?? null;
  return PRESET_NAMES[id] ?? PRESET_NAMES[presetBase(id)] ?? null;
}

/** 预设是否已不推荐（返回说明文案）。 */
export function retiredPresetNote(presetId: string | null | undefined): string | null {
  const id = presetId?.trim();
  return id ? (RETIRED_PRESETS[id] ?? null) : null;
}

/** 预设默认参数：优先本次探测结果，其次跨平台一致的内置表；都没有时返回 null。 */
export function presetDefaultArgs(
  presetId: string | null | undefined,
  detected: readonly DetectedExternalTool[] = [],
): string[] | null {
  const id = presetId?.trim();
  if (!id) return null;
  const hit = detected.find((tool) => tool.presetId === id);
  if (hit) return [...hit.defaultArgs];
  if (id.startsWith("jetbrains-")) {
    if (id.endsWith("-diff")) return [...JETBRAINS_DIFF_ARGS];
    if (id.endsWith("-merge")) return [...JETBRAINS_MERGE_ARGS];
    return [...JETBRAINS_EDITOR_ARGS];
  }
  const args = PRESET_ARGS[id];
  return args ? [...args] : null;
}

function executableStem(executable: string): string {
  const base = executable.trim().split(/[\\/]/).pop() ?? "";
  return base.replace(/\.(exe|app)$/i, "");
}

function legacyName(entry: ExternalToolEntry, kind: ExternalToolKind): string {
  return presetDisplayName(entry.presetId) ?? (executableStem(entry.executable) || EXTERNAL_TOOL_KIND_LABELS[kind]);
}

/**
 * 归一化后的工具列表：`tools` 非空时原样使用；否则把旧单槽位迁移为 `legacy-<类别>` 工具（与后端迁移同规则）。
 */
export function configuredTools(config: ExternalToolsConfig | null | undefined): ConfiguredExternalTool[] {
  if (!config) return [];
  if (config.tools && config.tools.length > 0) return config.tools;
  const tools: ConfiguredExternalTool[] = [];
  for (const kind of EXTERNAL_TOOL_KINDS) {
    const entry = config[kind];
    if (!entry || !entry.executable?.trim()) continue;
    tools.push({
      id: LEGACY_TOOL_IDS[kind],
      kind,
      presetId: entry.presetId ?? null,
      name: legacyName(entry, kind),
      executable: entry.executable,
      args: [...(entry.args ?? [])],
      version: null,
    });
  }
  return tools;
}

/** 归一化后的全局默认：迁移旧槽位时，迁移出的工具即该类别默认。 */
export function globalDefaults(config: ExternalToolsConfig | null | undefined): ExternalToolDefaults {
  if (!config) return {};
  if (config.tools && config.tools.length > 0) return config.defaults ?? {};
  const defaults: ExternalToolDefaults = {};
  for (const tool of configuredTools(config)) defaults[tool.kind] = tool.id;
  return defaults;
}

/** 某类别的全部工具（保持配置顺序）。 */
export function toolsOfKind(config: ExternalToolsConfig | null | undefined, kind: ExternalToolKind): ConfiguredExternalTool[] {
  return configuredTools(config).filter((tool) => tool.kind === kind);
}

function slot(defaults: ExternalToolDefaults | null | undefined, kind: ExternalToolKind): string | null {
  const value = defaults?.[kind]?.trim();
  return value ? value : null;
}

/** 仓库默认工具 id（未设置时 null）。 */
export function repoDefaultId(
  config: ExternalToolsConfig | null | undefined,
  kind: ExternalToolKind,
  repoKey: string | null | undefined,
): string | null {
  if (!config || !repoKey) return null;
  return slot(config.repoDefaults?.[repoKey], kind);
}

/** 全局默认工具 id（未设置时 null）。 */
export function globalDefaultId(config: ExternalToolsConfig | null | undefined, kind: ExternalToolKind): string | null {
  return slot(globalDefaults(config), kind);
}

/**
 * 解析本次使用的工具：显式 toolId → 仓库默认 → 全局默认 → 该类别第一个工具。
 * 显式 toolId 不存在或类别不符时返回 null（与后端一致，不悄悄换工具）；默认项悬空时回落到下一级。
 */
export function resolveTool(
  config: ExternalToolsConfig | null | undefined,
  kind: ExternalToolKind,
  repoKey?: string | null,
  toolId?: string | null,
): ConfiguredExternalTool | null {
  const tools = toolsOfKind(config, kind);
  const find = (id: string | null) => (id ? (tools.find((tool) => tool.id === id) ?? null) : null);
  const explicit = toolId?.trim();
  if (explicit) return find(explicit);
  return find(repoDefaultId(config, kind, repoKey)) ?? find(globalDefaultId(config, kind)) ?? tools[0] ?? null;
}

/** 工具显示名：名称 → 预设友好名 → 可执行文件名 → 类别名。 */
export function toolDisplayName(tool: Pick<ConfiguredExternalTool, "name" | "presetId" | "executable" | "kind">): string {
  return tool.name?.trim() || presetDisplayName(tool.presetId) || executableStem(tool.executable ?? "") || EXTERNAL_TOOL_KIND_LABELS[tool.kind];
}

/** 工具显示名（带版本，用于设置页与「用…打开」子菜单区分同产品的多个版本）。 */
export function toolLabelWithVersion(tool: ConfiguredExternalTool): string {
  const name = toolDisplayName(tool);
  const version = tool.version?.trim();
  return version && !name.includes(version) ? `${name} ${version}` : name;
}

/** 入口作用对象：文件 / 目录 / 整个仓库，决定菜单文案的宾语。 */
export type ExternalToolTarget = "file" | "dir" | "repo";

/** 未配置或配置未知时的通用文案（与历史入口文案保持一致）。 */
function genericLabel(kind: ExternalToolKind, target: ExternalToolTarget): string {
  const suffix = target === "repo" ? "仓库" : "";
  switch (kind) {
    case "editor":
      return `在外部编辑器中打开${suffix}`;
    case "terminal":
      return `在外部终端中打开${suffix}`;
    case "diffTool":
      return "用外部对比工具查看";
    case "mergeTool":
      return "用外部合并工具解决";
  }
}

/** 给定工具名时的文案：「在 <工具名> 中打开」「用 <工具名> 对比」。 */
export function labelForTool(kind: ExternalToolKind, name: string, target: ExternalToolTarget = "file"): string {
  const suffix = target === "repo" ? "仓库" : "";
  switch (kind) {
    case "editor":
    case "terminal":
      return `在 ${name} 中打开${suffix}`;
    case "diffTool":
      return `用 ${name} 对比`;
    case "mergeTool":
      return `用 ${name} 合并`;
  }
}

/**
 * 入口主文案：配置已知且解析到工具时为「在 <工具名> 中打开」，否则回落到通用文案
 * （配置尚未读到时不猜测工具名，也不判为未配置）。
 */
export function externalToolLabel(
  kind: ExternalToolKind,
  config: ExternalToolsConfig | null | undefined,
  repoKey?: string | null,
  target: ExternalToolTarget = "file",
): string {
  const tool = resolveTool(config, kind, repoKey);
  return tool ? labelForTool(kind, toolDisplayName(tool), target) : genericLabel(kind, target);
}

/** 「用其他…打开」子菜单标题（仅在同类别配置了 3 个及以上工具时用于收起其余工具）。 */
export function openWithToolLabel(kind: ExternalToolKind): string {
  if (kind === "diffTool") return "用其他工具对比";
  if (kind === "mergeTool") return "用其他工具合并";
  if (kind === "terminal") return "用其他终端打开";
  return "用其他编辑器打开";
}

/** 未配置该类别工具的原因；配置未知（null）时返回 null。 */
export function unconfiguredReason(config: ExternalToolsConfig | null | undefined, kind: ExternalToolKind): string | null {
  if (!config) return null;
  return toolsOfKind(config, kind).length === 0 ? `未配置${EXTERNAL_TOOL_KIND_LABELS[kind]}` : null;
}

/** 入口不可用原因：远端仓库 → 外部原因（例如文件已删除）→ 未配置。 */
export function externalToolDisabledReason(options: {
  kind: ExternalToolKind;
  config: ExternalToolsConfig | null | undefined;
  remote?: boolean;
  reason?: string | null;
}): string | null {
  if (options.remote) return EXTERNAL_TOOL_REMOTE_REASON;
  if (options.reason) return options.reason;
  return unconfiguredReason(options.config, options.kind);
}

/** 生成新工具 id：`<预设或类别>-<序号>`，只含后端允许的字符且不与已有 id 冲突。 */
export function newToolId(tools: readonly ConfiguredExternalTool[], base: string): string {
  const stem = (base || "tool").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "tool";
  const taken = new Set(tools.map((tool) => tool.id));
  if (!taken.has(stem)) return stem;
  for (let index = 2; ; index += 1) {
    const candidate = `${stem}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 以多工具结构返回配置的深拷贝：旧槽位迁移为 tools + defaults，旧字段写空（保存即为新结构）。 */
export function normalizeExternalTools(config: ExternalToolsConfig | null | undefined): ExternalToolsConfig {
  const empty = (): ExternalToolEntry => ({ presetId: null, executable: "", args: [] });
  const tools = configuredTools(config).map((tool) => ({ ...tool, args: [...tool.args] }));
  const defaults = { ...globalDefaults(config) };
  const repoDefaults: Record<string, ExternalToolDefaults> = {};
  for (const [key, value] of Object.entries(config?.repoDefaults ?? {})) repoDefaults[key] = { ...value };
  return { editor: empty(), terminal: empty(), diffTool: empty(), mergeTool: empty(), tools, defaults, repoDefaults };
}

/** 设置 / 清除某仓库某类别的默认工具（返回新配置；全部为空的仓库条目会被移除）。 */
export function withRepoDefault(
  config: ExternalToolsConfig | null | undefined,
  repoKey: string,
  kind: ExternalToolKind,
  toolId: string | null,
): ExternalToolsConfig {
  const next = normalizeExternalTools(config);
  const current: ExternalToolDefaults = { ...(next.repoDefaults?.[repoKey] ?? {}) };
  if (toolId) current[kind] = toolId;
  else delete current[kind];
  const repoDefaults = { ...(next.repoDefaults ?? {}) };
  if (EXTERNAL_TOOL_KINDS.some((item) => slot(current, item))) repoDefaults[repoKey] = current;
  else delete repoDefaults[repoKey];
  return { ...next, repoDefaults };
}

/**
 * 保存草稿时合并仓库默认：草稿相对 base（打开草稿时的已保存配置）改过的项以草稿为准，
 * 没改的项跟随 latest（例如期间在仓库菜单「设为本仓库默认」写入的新值），避免整体写回旧值覆盖它。
 * 指向已不存在工具的项一律丢弃。
 */
export function mergeRepoDefaults(
  base: ExternalToolsConfig["repoDefaults"],
  mine: ExternalToolsConfig["repoDefaults"],
  latest: ExternalToolsConfig["repoDefaults"],
  toolIds: ReadonlySet<string>,
): NonNullable<ExternalToolsConfig["repoDefaults"]> {
  const keys = new Set([...Object.keys(base ?? {}), ...Object.keys(mine ?? {}), ...Object.keys(latest ?? {})]);
  const out: NonNullable<ExternalToolsConfig["repoDefaults"]> = {};
  for (const key of keys) {
    const merged: ExternalToolDefaults = {};
    for (const kind of EXTERNAL_TOOL_KINDS) {
      const before = base?.[key]?.[kind] ?? null;
      const edited = mine?.[key]?.[kind] ?? null;
      const value = edited !== before ? edited : (latest?.[key]?.[kind] ?? null);
      if (value && toolIds.has(value)) merged[kind] = value;
    }
    if (EXTERNAL_TOOL_KINDS.some((kind) => merged[kind])) out[key] = merged;
  }
  return out;
}

/** 设置某类别的全局默认工具（返回新配置）。 */
export function withGlobalDefault(
  config: ExternalToolsConfig | null | undefined,
  kind: ExternalToolKind,
  toolId: string | null,
): ExternalToolsConfig {
  const next = normalizeExternalTools(config);
  const defaults: ExternalToolDefaults = { ...(next.defaults ?? {}) };
  if (toolId) defaults[kind] = toolId;
  else delete defaults[kind];
  return { ...next, defaults };
}

/** 组件上报给外壳的启动请求（外壳补上 repoPath 后调用 api.openExternalTool）。 */
export type ExternalToolRequest = Omit<ExternalToolLaunchRequest, "repoPath">;

/**
 * 组件需要的外部工具上下文：配置（null 表示尚未读到）、当前仓库键（仓库默认）、打开设置的入口。
 * 由外壳统一传入，组件只用它生成菜单文案、子菜单与不可用原因。
 */
export interface ExternalToolContext {
  config: ExternalToolsConfig | null;
  repoKey?: string | null;
  onOpenSettings?: (() => void) | null;
}

/** 文件所在目录（仓库相对路径，根目录为空串）。 */
export function parentDirectory(relative: string): string {
  const index = relative.lastIndexOf("/");
  return index > 0 ? relative.slice(0, index) : "";
}
