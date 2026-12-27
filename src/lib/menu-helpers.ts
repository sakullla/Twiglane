import { isItem, type ContextMenuEntry, type ContextMenuItem } from "./components/ContextMenu.svelte";
import type { DiffTools } from "./diff";
import {
  EXTERNAL_TOOL_KINDS,
  EXTERNAL_TOOL_KIND_LABELS,
  EXTERNAL_TOOL_REMOTE_REASON,
  EXTERNAL_TOOL_SETTINGS_LABEL,
  externalToolLabel,
  labelForTool,
  openWithToolLabel,
  repoDefaultId,
  resolveTool,
  toolDisplayName,
  toolLabelWithVersion,
  toolsOfKind,
  unconfiguredReason,
  type ExternalToolContext,
  type ExternalToolTarget,
} from "./external-tools";
import type { IconName } from "./icons";
import type { ExternalToolKind } from "./types";

/** 检测当前平台是否为 macOS / Apple 平台；支持传入 platform 便于跨平台单测。 */
export function isMacPlatform(platform?: string): boolean {
  const value = platform ?? (typeof navigator === "undefined" ? "" : (navigator.platform ?? ""));
  return /Mac|iPhone|iPad/i.test(value);
}

/**
 * 统一系统文件管理器文案：
 * - macOS：「在访达中显示」
 * - Windows / Linux：「在资源管理器中显示」
 * - 远端仓库：按是否已删除分别提示「在文件树中显示所在目录」或「在本机显示临时副本」
 */
export function revealInSystemLabel(remote: boolean, deleted = false, platform?: string): string {
  if (remote) return deleted ? "在文件树中显示所在目录" : "在本机显示临时副本";
  return isMacPlatform(platform) ? "在访达中显示" : "在资源管理器中显示";
}

/** 统一系统默认程序打开文案。 */
export function openWithDefaultLabel(remote: boolean): string {
  return remote ? "用本机默认程序打开临时副本" : "用默认程序打开";
}

/**
 * 按分组拼接菜单条目：自动跳过空分组与 null/undefined 条目，只在相邻非空分组之间插入一条分隔线，
 * 避免调用方手写条件分隔线时漏判或产生连续/首尾分隔线。
 */
export function joinMenuGroups(
  ...groups: readonly (readonly (ContextMenuEntry | null | undefined)[] | null | undefined)[]
): ContextMenuEntry[] {
  const result: ContextMenuEntry[] = [];
  for (const group of groups) {
    if (!group) continue;
    const entries = group.filter((entry): entry is ContextMenuEntry => Boolean(entry));
    if (entries.length === 0) continue;
    if (result.length > 0) {
      const last = result[result.length - 1];
      if (!("separator" in last) && !("separator" in entries[0])) {
        result.push({ separator: true });
      }
    }
    result.push(...entries);
  }
  while (result.length > 0 && "separator" in result[0]) result.shift();
  while (result.length > 0 && "separator" in result[result.length - 1]) result.pop();
  return result;
}

export interface CopyPathSubmenuOptions {
  id?: string;
  label?: string;
  /** 名称项文案：文件默认为「文件名」，目录可传「目录名」。 */
  nameLabel?: string;
  onCopyRelative?: () => void;
  onCopyAbsolute?: () => void;
  onCopyName?: () => void;
  leading?: readonly ContextMenuEntry[];
  trailing?: readonly ContextMenuEntry[];
}

/** 按仓库根路径风格拼接绝对路径（Windows 仅含反斜杠时用反斜杠，否则用斜杠）。 */
export function repoAbsolutePath(root: string, relative: string): string {
  if (!relative) return root;
  const cleanRoot = root.replace(/[\\/]+$/, "") || (root.startsWith("/") ? "/" : root);
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return `${cleanRoot === "/" ? "" : cleanRoot}${separator}${relative.split("/").join(separator)}`;
}

/** 构造统一的「复制 ▸」路径与变体子菜单（子项不再重复「复制」前缀）。 */
export function copyPathSubmenu(options: CopyPathSubmenuOptions): ContextMenuItem {
  const submenu: ContextMenuEntry[] = [];
  if (options.leading?.length) submenu.push(...options.leading);
  if (options.onCopyRelative) {
    submenu.push({ id: "copy-rel", label: "相对路径", icon: "copy", run: options.onCopyRelative });
  }
  if (options.onCopyAbsolute) {
    submenu.push({ id: "copy-abs", label: "完整路径", icon: "link", run: options.onCopyAbsolute });
  }
  if (options.onCopyName) {
    submenu.push({ id: "copy-name", label: options.nameLabel ?? "文件名", icon: "copy", run: options.onCopyName });
  }
  if (options.trailing?.length) submenu.push(...options.trailing);
  return {
    id: options.id ?? "copy-submenu",
    label: options.label ?? "复制",
    icon: "copy",
    submenu,
  };
}

/**
 * 构造路径复制条目：只有 1 个动作时直接平铺（带「复制…」前缀），避免出现单项子菜单；
 * 2 个及以上动作时收进统一的「复制 ▸」子菜单。
 */
export function copyPathEntries(options: CopyPathSubmenuOptions): ContextMenuEntry[] {
  const sub = copyPathSubmenu(options);
  const items = (sub.submenu ?? []).filter(isItem);
  if (items.length === 0) return [];
  if (items.length === 1) {
    const only = items[0];
    const label = only.label.startsWith("复制") ? only.label : `复制${only.label}`;
    return [{ ...only, label }];
  }
  return [sub];
}

export interface OpenWithAction {
  label?: string;
  disabledReason?: string;
  run: () => void;
}

export interface OpenWithSubmenuOptions {
  id?: string;
  label?: string;
  remote?: boolean;
  deleted?: boolean;
  platform?: string;
  externalEditor?: OpenWithAction | null;
  defaultApp?: OpenWithAction | null;
  reveal?: OpenWithAction | null;
  externalTerminal?: OpenWithAction | null;
  extra?: readonly ContextMenuEntry[];
}

/**
 * 构造统一的「打开方式 ▸」子菜单（外部编辑器、默认程序、系统文件管理器、外部终端）。
 * 当所有动作均未提供时返回 null，避免渲染空子菜单。
 */
export function openWithSubmenu(options: OpenWithSubmenuOptions): ContextMenuItem | null {
  const remote = Boolean(options.remote);
  const deleted = Boolean(options.deleted);
  const submenu: ContextMenuEntry[] = [];
  if (options.externalEditor) {
    submenu.push({
      id: "external-editor",
      label: options.externalEditor.label ?? "在外部编辑器中打开",
      icon: "code",
      disabledReason: options.externalEditor.disabledReason,
      run: options.externalEditor.run,
    });
  }
  if (options.defaultApp) {
    submenu.push({
      id: "open-default",
      label: options.defaultApp.label ?? openWithDefaultLabel(remote),
      icon: "file",
      disabledReason:
        options.defaultApp.disabledReason ?? (deleted ? "文件已删除，工作区里没有它" : undefined),
      run: options.defaultApp.run,
    });
  }
  if (options.reveal) {
    submenu.push({
      id: "reveal",
      label: options.reveal.label ?? revealInSystemLabel(remote, deleted, options.platform),
      icon: "folder-open",
      disabledReason: options.reveal.disabledReason,
      run: options.reveal.run,
    });
  }
  if (options.externalTerminal) {
    submenu.push({
      id: "external-terminal",
      label: options.externalTerminal.label ?? "在外部终端中打开",
      icon: "terminal",
      disabledReason: options.externalTerminal.disabledReason,
      run: options.externalTerminal.run,
    });
  }
  if (options.extra?.length) submenu.push(...options.extra);
  if (submenu.length === 0) return null;
  return {
    id: options.id ?? "open-with",
    label: options.label ?? "打开方式",
    icon: "folder-open",
    submenu,
  };
}

/* ---- 外部工具与统一「打开方式 ▸」：高频直达 + 单层子菜单，绝不重复「外部工具设置…」或套 3 层 ---- */

export interface ExternalToolMenuOptions {
  kind: ExternalToolKind;
  /** 菜单项 id；多工具子菜单为 `<id>-with`，单个工具为 `<id>-tool-<工具 id>`。 */
  id: string;
  icon?: IconName;
  /** 作用对象：repo 时文案为「在 <工具名> 中打开仓库」。 */
  target?: ExternalToolTarget;
  /** 外部不可用原因（远端仓库、文件已删除、写锁）：优先于「未配置」，有值时不展开多工具项。 */
  disabledReason?: string | null;
  /** 未解析到工具（配置未知）时的文案；缺省按类别给出通用文案。 */
  fallbackLabel?: string;
  /**
   * 未配置该类别工具时是否仍显示灰显占位项与「外部工具设置…」（默认 false：未配置时不占顶层位置，
   * 设置入口由统一的「打开方式 ▸」或设置页承载）。
   */
  showWhenUnconfigured?: boolean;
  /** 多工具子菜单（≥3 个工具）底部是否附带「外部工具设置…」（默认 true）。 */
  includeSettings?: boolean;
  /** toolId 为 null 表示按「仓库默认 → 全局默认」解析。 */
  run: (toolId: string | null) => void;
}

function toolIcon(kind: ExternalToolKind): IconName {
  if (kind === "terminal") return "terminal";
  if (kind === "diffTool") return "git-compare";
  if (kind === "mergeTool") return "merge";
  return "code";
}

function settingsEntry(context: ExternalToolContext | null | undefined, id = "external-tool-settings"): ContextMenuItem | null {
  const open = context?.onOpenSettings;
  return open ? { id, label: EXTERNAL_TOOL_SETTINGS_LABEL, icon: "settings", run: open } : null;
}

function externalToolItems(context: ExternalToolContext | null | undefined, options: ExternalToolMenuOptions): ContextMenuEntry[] {
  const config = context?.config ?? null;
  const repoKey = context?.repoKey ?? null;
  const icon = options.icon ?? toolIcon(options.kind);
  const target = options.target ?? "file";
  const resolved = resolveTool(config, options.kind, repoKey);
  const tools = toolsOfKind(config, options.kind);
  const blocked = options.disabledReason || null;
  const unconfigured = unconfiguredReason(config, options.kind);

  // 配置已知但未配置该类别工具：默认静默省略，不再在顶层平铺灰显占位项。
  if (unconfigured && !options.showWhenUnconfigured) return [];

  const label = resolved
    ? labelForTool(options.kind, toolDisplayName(resolved), target)
    : (options.fallbackLabel ?? externalToolLabel(options.kind, null, null, target));
  const reason = blocked ?? unconfigured;
  const items: ContextMenuEntry[] = [
    { id: options.id, label, icon, disabledReason: reason ?? undefined, run: () => options.run(null) },
  ];

  // 0 或 1 个工具、或受阻时只留主项；2 个工具直接平铺第 2 个（绝不出单项子菜单）；≥3 个工具才收进子菜单。
  if (!blocked && tools.length >= 2) {
    const others = resolved ? tools.filter((tool) => tool.id !== resolved.id) : tools.slice(1);
    if (others.length === 1) {
      const other = others[0];
      items.push({
        id: `${options.id}-tool-${other.id}`,
        label: labelForTool(options.kind, toolLabelWithVersion(other), target),
        icon,
        title: other.executable,
        run: () => options.run(other.id),
      });
    } else if (others.length >= 2) {
      const submenu: ContextMenuEntry[] = others.map((tool) => ({
        id: `${options.id}-tool-${tool.id}`,
        label: toolLabelWithVersion(tool),
        icon,
        title: tool.executable,
        run: () => options.run(tool.id),
      }));
      const settings = options.includeSettings === false ? null : settingsEntry(context, `${options.id}-settings`);
      if (settings) submenu.push({ separator: true }, settings);
      items.push({ id: `${options.id}-with`, label: openWithToolLabel(options.kind), icon, submenu });
    }
  }
  return items;
}

/**
 * 一组独立外部工具入口（如历史/对比/暂存里的对比工具、代码区编辑器）：
 * - 未配置时默认省略（不占顶层）；若显式开启 `showWhenUnconfigured`，在组末最多追加 1 条「外部工具设置…」。
 * - 1 个工具只出 1 条主项；2 个工具平铺；≥3 个工具用 1 层「用其他…打开 ▸」收起其余工具。
 */
export function externalToolMenuGroup(
  context: ExternalToolContext | null | undefined,
  items: readonly ExternalToolMenuOptions[],
): ContextMenuEntry[] {
  const entries = items.flatMap((item) => externalToolItems(context, item));
  const needsSettings = items.some(
    (item) => item.showWhenUnconfigured && !item.disabledReason && unconfiguredReason(context?.config ?? null, item.kind),
  );
  const settings = needsSettings ? settingsEntry(context) : null;
  if (settings) entries.push(settings);
  return entries;
}

/** 单个类别的外部工具入口。 */
export function externalToolMenuEntries(
  context: ExternalToolContext | null | undefined,
  options: ExternalToolMenuOptions,
): ContextMenuEntry[] {
  return externalToolMenuGroup(context, [options]);
}

export interface OpenTargetsMenuOptions {
  context?: ExternalToolContext | null;
  /** 作用对象：file / dir / repo。 */
  target: ExternalToolTarget;
  remote?: boolean;
  deleted?: boolean;
  platform?: string;
  /** 外部工具外部禁用原因（优先于远端与已删除判断；未配置不算外部禁用）。 */
  externalEditorDisabledReason?: string | null;
  externalTerminalDisabledReason?: string | null;
  /** 是否在顶层显示高频直达的默认编辑器（默认 true）。 */
  promoteDefaultEditor?: boolean;
  /** 是否在顶层显示高频直达的默认终端（仓库菜单开启，默认 false）。 */
  promoteDefaultTerminal?: boolean;
  /** 外部编辑器启动回调；不传则不包含编辑器项。 */
  onOpenEditor?: ((toolId: string | null) => void) | null;
  /** 外部终端启动回调；不传则不包含外部终端项。 */
  onOpenTerminal?: ((toolId: string | null) => void) | null;
  /** 系统默认程序打开回调（仅文件适用）。 */
  onOpenDefault?: (() => void) | null;
  /** 系统文件管理器定位回调。 */
  onReveal?: (() => void) | null;
  /** 系统文件管理器自定义文案（如远端仓库的「在远端文件树中显示」）。 */
  revealLabel?: string;
  /** 收入「打开方式 ▸」系统组的附加打开/定位条目（例如「插入路径到终端」）。 */
  extraInSubmenu?: readonly ContextMenuEntry[];
  /** 仓库菜单专用：设为本仓库默认回调（仅当至少一个类别有 ≥2 个已配置工具时显示）。 */
  onSetRepoDefault?: ((kind: ExternalToolKind, toolId: string | null) => void) | null;
  repoDefaultDisabledReason?: string | null;
  /** 菜单项 id 前缀，便于同一页面区分不同入口。 */
  idPrefix?: string;
}

/**
 * 统一的文件 / 目录 / 仓库「高频直达 + 单层打开方式 ▸」菜单构造器：
 * - 顶层：若已配置默认编辑器（及仓库菜单的默认终端），给出 1 条一键直达；未配置时不占顶层。
 * - 「打开方式 ▸」（严格单层，绝不套 3 层）：其余已配置编辑器 / 外部终端 / 默认程序 / 系统文件管理器 / 附加项 / 底部 1 条「外部工具设置…」。
 * - 自动拍平：若「打开方式 ▸」里只有 1 个真实条目，直接平铺到顶层，绝不渲染单项子菜单。
 */
export function openTargetsMenuEntries(options: OpenTargetsMenuOptions): ContextMenuEntry[] {
  const config = options.context?.config ?? null;
  const repoKey = options.context?.repoKey ?? null;
  const remote = Boolean(options.remote);
  const deleted = Boolean(options.deleted);
  const prefix = options.idPrefix ? `${options.idPrefix}-` : "";
  const promoteEditor = options.promoteDefaultEditor !== false;
  const promoteTerminal = Boolean(options.promoteDefaultTerminal);

  const editorBlocked =
    options.externalEditorDisabledReason ??
    (remote ? EXTERNAL_TOOL_REMOTE_REASON : deleted ? "文件已删除，工作区里没有它" : null);
  const terminalBlocked =
    options.externalTerminalDisabledReason ??
    (remote ? EXTERNAL_TOOL_REMOTE_REASON : deleted ? "目标已从工作区删除" : null);

  const editors = options.onOpenEditor && !editorBlocked ? toolsOfKind(config, "editor") : [];
  const terminals = options.onOpenTerminal && !terminalBlocked ? toolsOfKind(config, "terminal") : [];
  const defaultEditor = editors.length > 0 ? resolveTool(config, "editor", repoKey) : null;
  const defaultTerminal = terminals.length > 0 ? resolveTool(config, "terminal", repoKey) : null;

  const top: ContextMenuEntry[] = [];
  if (promoteEditor && options.onOpenEditor && !editorBlocked) {
    if (defaultEditor) {
      top.push({
        id: `${prefix}external-editor`,
        label: labelForTool("editor", toolDisplayName(defaultEditor), options.target),
        icon: "code",
        run: () => options.onOpenEditor?.(null),
      });
    } else if (config === null) {
      top.push({
        id: `${prefix}external-editor`,
        label: externalToolLabel("editor", null, null, options.target),
        icon: "code",
        run: () => options.onOpenEditor?.(null),
      });
    }
  }
  if (promoteTerminal && options.onOpenTerminal && !terminalBlocked) {
    if (defaultTerminal) {
      top.push({
        id: `${prefix}external-terminal`,
        label: labelForTool("terminal", toolDisplayName(defaultTerminal), options.target),
        icon: "terminal",
        run: () => options.onOpenTerminal?.(null),
      });
    } else if (config === null) {
      top.push({
        id: `${prefix}external-terminal`,
        label: externalToolLabel("terminal", null, null, options.target),
        icon: "terminal",
        run: () => options.onOpenTerminal?.(null),
      });
    }
  }

  const remainingEditors = promoteEditor && defaultEditor
    ? editors.filter((tool) => tool.id !== defaultEditor.id)
    : editors;
  const editorGroup: ContextMenuEntry[] = remainingEditors.map((tool) => ({
    id: `${prefix}open-editor-${tool.id}`,
    label: `${toolLabelWithVersion(tool)}${!promoteEditor && editors.length >= 2 && tool.id === defaultEditor?.id ? "（默认）" : ""}`,
    icon: "code",
    title: tool.executable,
    run: () => options.onOpenEditor?.(tool.id),
  }));

  const remainingTerminals = promoteTerminal && defaultTerminal
    ? terminals.filter((tool) => tool.id !== defaultTerminal.id)
    : terminals;
  const terminalGroup: ContextMenuEntry[] = remainingTerminals.map((tool) => ({
    id: `${prefix}open-terminal-${tool.id}`,
    label: `${toolLabelWithVersion(tool)}${!promoteTerminal && terminals.length >= 2 && tool.id === defaultTerminal?.id ? "（默认）" : ""}`,
    icon: "terminal",
    title: tool.executable,
    run: () => options.onOpenTerminal?.(tool.id),
  }));

  const systemGroup: ContextMenuEntry[] = [];
  if (options.onOpenDefault && !deleted) {
    systemGroup.push({
      id: `${prefix}open-default`,
      label: openWithDefaultLabel(remote),
      icon: "file",
      run: options.onOpenDefault,
    });
  }
  if (options.onReveal) {
    systemGroup.push({
      id: `${prefix}reveal`,
      label: options.revealLabel ?? revealInSystemLabel(remote, deleted, options.platform),
      icon: "folder-open",
      run: options.onReveal,
    });
  }
  if (options.extraInSubmenu?.length) systemGroup.push(...options.extraInSubmenu);

  const settings =
    !remote && (options.onOpenEditor || options.onOpenTerminal)
      ? settingsEntry(options.context, `${prefix}external-tool-settings`)
      : null;
  const settingsGroup: ContextMenuEntry[] = settings ? [settings] : [];

  const submenu = joinMenuGroups(editorGroup, terminalGroup, systemGroup, settingsGroup);
  const actionItems = submenu.filter(isItem);
  if (actionItems.length === 1) {
    const only = actionItems[0];
    // 如果只剩「外部工具设置…」且顶层已有直达入口，就不必单独露一条设置项占位置。
    if (only.id !== `${prefix}external-tool-settings` || top.length === 0) {
      top.push(only);
    }
  } else if (actionItems.length >= 2) {
    top.push({
      id: `${prefix}open-with`,
      label: "打开方式",
      icon: "folder-open",
      submenu,
    });
  }

  if (options.onSetRepoDefault && !remote && repoKey) {
    const defaults = repoDefaultSubmenu({
      context: options.context,
      repoKey,
      onSetRepoDefault: options.onSetRepoDefault,
      disabledReason: options.repoDefaultDisabledReason,
      includeSettings: false,
    });
    if (defaults) top.push(defaults);
  }

  return top;
}

export interface RepoDefaultSubmenuOptions {
  context: ExternalToolContext | null | undefined;
  repoKey: string;
  kinds?: readonly ExternalToolKind[];
  /** toolId 为 null 表示清除仓库默认（跟随全局默认）。 */
  onSetRepoDefault: (kind: ExternalToolKind, toolId: string | null) => void;
  id?: string;
  label?: string;
  disabledReason?: string | null;
  /** 底部是否附带「外部工具设置…」（当同菜单已有「打开方式 ▸」包含设置入口时传 false 避免重复）。 */
  includeSettings?: boolean;
}

/**
 * 仓库菜单「设为本仓库默认」：只列出已配置 ≥2 个工具的类别（单工具无需单独设默认）；
 * 没有任何可切换类别时返回 null。
 */
export function repoDefaultSubmenu(options: RepoDefaultSubmenuOptions): ContextMenuItem | null {
  const config = options.context?.config ?? null;
  const submenu: ContextMenuEntry[] = [];
  for (const kind of options.kinds ?? EXTERNAL_TOOL_KINDS) {
    const tools = toolsOfKind(config, kind);
    if (tools.length < 2) continue;
    const current = repoDefaultId(config, kind, options.repoKey);
    if (submenu.length > 0) submenu.push({ separator: true });
    submenu.push({ heading: EXTERNAL_TOOL_KIND_LABELS[kind] });
    submenu.push({
      id: `repo-default-${kind}-global`,
      label: "跟随全局默认",
      checked: !current,
      disabledReason: options.disabledReason ?? undefined,
      run: () => options.onSetRepoDefault(kind, null),
    });
    for (const tool of tools) {
      submenu.push({
        id: `repo-default-${kind}-${tool.id}`,
        label: toolLabelWithVersion(tool),
        checked: current === tool.id,
        disabledReason: options.disabledReason ?? undefined,
        run: () => options.onSetRepoDefault(kind, tool.id),
      });
    }
  }
  if (submenu.length === 0) return null;
  const settings = options.includeSettings === false ? null : settingsEntry(options.context);
  if (settings) submenu.push({ separator: true }, settings);
  return { id: options.id ?? "repo-default-tools", label: options.label ?? "设为本仓库默认", icon: "star", submenu };
}

export interface IgnoreSubmenuOptions {
  id?: string;
  label?: string;
  disabledReason?: string;
  gitignoreLabel?: string;
  localLabel?: string;
  onIgnoreGitignore: () => void;
  onIgnoreLocal: () => void;
}

/** 构造统一的「忽略 ▸」子菜单（仅用于未跟踪/未忽略条目，已跟踪或已忽略条目由调用方直接省略）。 */
export function ignoreSubmenu(options: IgnoreSubmenuOptions): ContextMenuItem {
  return {
    id: options.id ?? "ignore-submenu",
    label: options.label ?? "忽略",
    icon: "eye",
    disabledReason: options.disabledReason,
    submenu: [
      {
        id: "ignore-git",
        label: options.gitignoreLabel ?? "加入 .gitignore",
        icon: "eye",
        disabledReason: options.disabledReason,
        run: options.onIgnoreGitignore,
      },
      {
        id: "ignore-local",
        label: options.localLabel ?? "仅本机忽略",
        icon: "eye",
        disabledReason: options.disabledReason,
        run: options.onIgnoreLocal,
      },
    ],
  };
}

export interface CopyCommitSubmenuOptions {
  id?: string;
  label?: string;
  onCopyHash?: () => void;
  onCopyShortHash?: () => void;
  shortHashLabel?: string;
  onCopyShortSummary?: () => void;
  onCopySummary?: () => void;
  onCopyFullMessage?: () => void;
  extra?: readonly ContextMenuEntry[];
}

/** 构造提交历史专用的「复制 ▸」子菜单（提交哈希、短哈希、短哈希与摘要、提交说明、完整提交说明）。 */
export function copyCommitSubmenu(options: CopyCommitSubmenuOptions): ContextMenuItem {
  const submenu: ContextMenuEntry[] = [];
  if (options.onCopyHash) {
    submenu.push({ id: "hash", label: "提交哈希", icon: "copy", run: options.onCopyHash });
  }
  if (options.onCopyShortHash) {
    submenu.push({ id: "short-hash", label: options.shortHashLabel ?? "短哈希", icon: "copy", run: options.onCopyShortHash });
  }
  if (options.onCopyShortSummary) {
    submenu.push({
      id: "short-summary",
      label: "短哈希与摘要",
      icon: "copy",
      run: options.onCopyShortSummary,
    });
  }
  if (options.onCopySummary) {
    submenu.push({ id: "summary", label: "提交说明", icon: "copy", run: options.onCopySummary });
  }
  if (options.onCopyFullMessage) {
    submenu.push({
      id: "full-message",
      label: "完整提交说明",
      icon: "copy",
      run: options.onCopyFullMessage,
    });
  }
  if (options.extra?.length) submenu.push(...options.extra);
  return {
    id: options.id ?? "copy-commit",
    label: options.label ?? "复制",
    icon: "copy",
    submenu,
  };
}

/** 构造提交历史平铺模式专用的一级复制条目（每项均带「复制…」前缀，避免平铺后语义含糊）。 */
export function copyCommitFlatItems(options: CopyCommitSubmenuOptions): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = [];
  if (options.onCopyHash) {
    items.push({ id: "hash", label: "复制提交哈希", icon: "copy", run: options.onCopyHash });
  }
  if (options.onCopyShortHash) {
    items.push({ id: "short-hash", label: `复制${options.shortHashLabel ?? "短哈希"}`, icon: "copy", run: options.onCopyShortHash });
  }
  if (options.onCopyShortSummary) {
    items.push({
      id: "short-summary",
      label: "复制短哈希与摘要",
      icon: "copy",
      run: options.onCopyShortSummary,
    });
  }
  if (options.onCopySummary) {
    items.push({ id: "summary", label: "复制提交说明", icon: "copy", run: options.onCopySummary });
  }
  if (options.onCopyFullMessage) {
    items.push({
      id: "full-message",
      label: "复制完整提交说明",
      icon: "copy",
      run: options.onCopyFullMessage,
    });
  }
  if (options.extra?.length) items.push(...options.extra);
  return items;
}

/** 多文件差异「更多」菜单里的布局与换行。 */
export function diffDisplayEntries(tools: DiffTools): ContextMenuEntry[] {
  const entries: ContextMenuEntry[] = [];
  if (tools.unified) entries.push({ id: "layout-unified", label: "统一视图", icon: "rows", checked: tools.unified.on, run: tools.unified.run });
  if (tools.split) entries.push({ id: "layout-split", label: "并排视图", icon: "split", checked: tools.split.on, run: tools.split.run });
  if (tools.wrap) entries.push({ id: "word-wrap", label: "自动换行", icon: "wrap-text", checked: tools.wrap.on, run: tools.wrap.run });
  return entries;
}
