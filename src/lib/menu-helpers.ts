import type { ContextMenuEntry, ContextMenuItem } from "./components/ContextMenu.svelte";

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
  onCopyRelative?: () => void;
  onCopyAbsolute?: () => void;
  onCopyName?: () => void;
  leading?: readonly ContextMenuEntry[];
  trailing?: readonly ContextMenuEntry[];
}

/** 构造统一的「复制 ▸」路径与变体子菜单。 */
export function copyPathSubmenu(options: CopyPathSubmenuOptions): ContextMenuItem {
  const submenu: ContextMenuEntry[] = [];
  if (options.leading?.length) submenu.push(...options.leading);
  if (options.onCopyRelative) {
    submenu.push({ id: "copy-rel", label: "复制相对路径", icon: "copy", run: options.onCopyRelative });
  }
  if (options.onCopyAbsolute) {
    submenu.push({ id: "copy-abs", label: "复制完整路径", icon: "link", run: options.onCopyAbsolute });
  }
  if (options.onCopyName) {
    submenu.push({ id: "copy-name", label: "复制文件名", icon: "copy", run: options.onCopyName });
  }
  if (options.trailing?.length) submenu.push(...options.trailing);
  return {
    id: options.id ?? "copy-submenu",
    label: options.label ?? "复制",
    icon: "copy",
    submenu,
  };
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

export interface IgnoreSubmenuOptions {
  id?: string;
  label?: string;
  disabledReason?: string;
  gitignoreLabel?: string;
  localLabel?: string;
  onIgnoreGitignore: () => void;
  onIgnoreLocal: () => void;
}

/** 构造统一的「忽略 ▸」子菜单（仅用于未跟踪文件，已跟踪文件由调用方直接省略）。 */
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
  onCopyShortSummary?: () => void;
  onCopySummary?: () => void;
  onCopyFullMessage?: () => void;
  extra?: readonly ContextMenuEntry[];
}

/** 构造提交历史专用的「复制 ▸」子菜单（提交哈希、短哈希与摘要、提交说明、完整提交说明）。 */
export function copyCommitSubmenu(options: CopyCommitSubmenuOptions): ContextMenuItem {
  const submenu: ContextMenuEntry[] = [];
  if (options.onCopyHash) {
    submenu.push({ id: "hash", label: "提交哈希", icon: "copy", run: options.onCopyHash });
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
