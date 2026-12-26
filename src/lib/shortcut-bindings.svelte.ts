import { ALT_LABEL, MODIFIER_LABEL } from "./brand";
import type { KeybindingOverrides } from "./types";

/**
 * 全局快捷键自定义单一事实源（R7）。
 *
 * 约定：
 * - 内部与持久化均使用规范化绑定串（如 `Mod+Shift+L`、`Alt+ArrowLeft`、`Mod+1`、`Mod+/`），
 *   修饰键固定按 `Mod` → `Alt` → `Shift` 排列；
 * - 展示层按平台动态格式化为 `⌘`/`⌥`/`⇧`（macOS）或 `Ctrl`/`Alt`/`⇧`（Win/Linux）；
 * - 键盘匹配统一经 `matchShortcutCommand` 执行，强制隔离 IME 组合输入（`isComposing` / `keyCode === 229`）
 *   与文本输入控件（`isTextEntry`）；
 * - 启动加载持久化配置时自动过滤未知命令 ID、非法键位与冲突重复项，回退到默认绑定而不覆写文件。
 */
export interface KeyLike {
  key: string;
  /** 物理键位置（KeyboardEvent.code）：macOS ⌥+字母会产生组合字符，只有它稳定。 */
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  /** 输入法组合态（IME）：组合期间一律不触发全局快捷键。 */
  isComposing?: boolean;
  /** 旧浏览器 / WebView IME 占位键码（229）：与 isComposing 共同拦截。 */
  keyCode?: number;
  /** 可选事件目标，供 matchShortcutCommand 校验文本输入与终端隔离。 */
  target?: EventTarget | null;
}

export interface ParsedShortcut {
  mod: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export type ShortcutValidationResult =
  | { ok: true; binding: string }
  | { ok: false; code: string; reason: string };

export type SetShortcutResult =
  | { ok: true; overrides: KeybindingOverrides; clearedConflictId: string | null }
  | { ok: false; code: string; reason: string; conflictId?: string };

/** 出厂内置 `?` 帮助特例：非输入态按 `?` 打开快捷键一览，保留给帮助，不允许分配给其他命令。 */
export const FACTORY_HELP_KEY = "?";

/** 出厂默认全局快捷键映射（规范化绑定串）。 */
export const DEFAULT_SHORTCUT_BINDINGS: Readonly<Record<string, string>> = Object.freeze({
  "view.changes": "Mod+1",
  "view.history": "Mod+2",
  "view.files": "Mod+3",
  "view.review": "Mod+4",
  "view.tags": "Mod+5",
  "file.prev": "Alt+ArrowLeft",
  "file.next": "Alt+ArrowRight",
  "review.prev": "Alt+Shift+ArrowLeft",
  "review.next": "Alt+Shift+ArrowRight",
  "review.toggle": "Alt+M",
  "diff.hunk.prev": "Alt+ArrowUp",
  "diff.hunk.next": "Alt+ArrowDown",
  "view.find": "Mod+F",
  "files.quickOpen": "Mod+P",
  "files.search": "Mod+Shift+F",
  "file.blame": "Alt+B",
  "file.back": "Mod+Shift+ArrowLeft",
  "file.forward": "Mod+Shift+ArrowRight",
  "commit.local": "Mod+Enter",
  "sync.pull": "Mod+Shift+L",
  "sync.push": "Mod+Shift+U",
  "branch.switch": "Mod+Shift+B",
  "view.refresh": "Mod+R",
  "rail.toggle": "Mod+B",
  "view.focus": "Mod+Shift+M",
  "workbench.overview": "Mod+0",
  "workbench.reopen": "Mod+Shift+T",
  "workbench.closeTab": "Mod+W",
  "workbench.prevTab": "Mod+[",
  "workbench.nextTab": "Mod+]",
  "workbench.pinTab": "Alt+P",
  "palette.open": "Mod+K",
  "dialog.shortcuts": "Mod+/",
  "terminal.toggle": "Mod+`",
  "terminal.new": "Mod+Shift+`",
  /*
   * R18 补齐的高频动作：Alt+字母沿用 Alt+B / Alt+M 的先例（按物理键位匹配，macOS ⌥ 组合字符不影响）；
   * 不用 Mod+Shift+A：文件树、历史与标签列表的 Ctrl/⌘+A 全选不区分 Shift，会与「全部暂存」同时触发。
   */
  "sync.fetch": "Alt+F",
  "task.stash": "Alt+S",
  "stage.all": "Alt+A",
  "branch.create": "Alt+N",
  "external.openEditor": "Mod+Shift+E",
  "history.jumpHead": "Alt+H",
});

/**
 * 升级后才加入的出厂默认键：老用户可能早已把同一键位绑给了别的命令（升级前它没被占用，属于合法绑定）。
 * 加载时与已保存的用户绑定冲突则由用户绑定胜出，这条新默认键让位（记为显式清除，设置页可见并可恢复默认）。
 */
export const LATE_DEFAULT_COMMAND_IDS: ReadonlySet<string> = new Set([
  "view.focus",
  "workbench.overview",
  "workbench.reopen",
  "workbench.closeTab",
  "workbench.prevTab",
  "workbench.nextTab",
  "workbench.pinTab",
  "sync.fetch",
  "task.stash",
  "stage.all",
  "branch.create",
  "external.openEditor",
  "history.jumpHead",
]);

const MODIFIER_ONLY_KEYS = new Set([
  "control",
  "ctrl",
  "meta",
  "cmd",
  "command",
  "super",
  "os",
  "alt",
  "option",
  "altgraph",
  "shift",
  "capslock",
  "numlock",
  "scrolllock",
]);

const ALLOWED_PUNCTUATION_KEYS = new Set([
  "/",
  "`",
  "-",
  "=",
  "[",
  "]",
  "\\",
  ";",
  "'",
  ",",
  ".",
]);

const ALLOWED_NAMED_KEYS: Readonly<Record<string, string>> = {
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  "←": "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  "→": "ArrowRight",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  "↑": "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  "↓": "ArrowDown",
  enter: "Enter",
  return: "Enter",
  "↵": "Enter",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  backspace: "Backspace",
  delete: "Delete",
};

const RESERVED_KEYS: Readonly<Record<string, string>> = {
  escape: "Esc",
  esc: "Esc",
  tab: "Tab",
  " ": "Space",
  space: "Space",
  spacebar: "Space",
};

const DISPLAY_KEY_LABELS: Readonly<Record<string, string>> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Enter: "↵",
};

const MAX_BINDING_CHARS = 64;

/** 已注册的静态命令 ID 集合（由 commands.ts 在模块加载时同步注册，避免循环依赖）。 */
const knownCommandIds = new Set<string>(Object.keys(DEFAULT_SHORTCUT_BINDINGS));

export function registerShortcutCommandIds(ids: Iterable<string>): void {
  for (const id of ids) {
    if (typeof id === "string" && id.trim() === id && id.length > 0) {
      knownCommandIds.add(id);
    }
  }
}

/** 响应式用户自定义覆盖表：仅保存与默认值不同的项（null 表示显式清除默认绑定）。 */
let overridesState = $state<KeybindingOverrides>({});

/**
 * 文字输入控件：Alt+←/→ 在这里按单词移动光标，也不能拿 Esc 去清多选。差异区是只读 textbox，不算。
 * xterm 的输入目标是 `.xterm-helper-textarea`，但 IME 组合与粘贴期间事件目标可能落在终端容器里，
 * 所以整棵 `.xterm` 都算输入区：字符、方向键、Ctrl+C 与输入法都由终端处理，不落到背景快捷键。
 */
export function isTextEntry(target: EventTarget | null): boolean {
  const element = target as Partial<HTMLElement> | null;
  if (
    element?.tagName === "INPUT" ||
    element?.tagName === "TEXTAREA" ||
    element?.tagName === "SELECT" ||
    element?.isContentEditable === true
  ) {
    return true;
  }
  return element?.closest?.(".xterm") != null;
}

/**
 * IME 组合输入态判定：
 * - 标准 `event.isComposing === true`；
 * - 旧版/WebView 兼容 `event.keyCode === 229` 或 `event.key === "Process"`。
 * 注意：不把 `Dead` 当成 IME，避免误伤 macOS ⌥ 组合键。
 */
export function isImeComposing(event: KeyLike): boolean {
  return event.isComposing === true || event.keyCode === 229 || event.key === "Process";
}

function canonicalizeKeyToken(rawKey: string): string | null {
  if (!rawKey) return null;
  const trimmed = rawKey === " " ? " " : rawKey.trim();
  if (!trimmed) return null;
  if (ALLOWED_PUNCTUATION_KEYS.has(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (ALLOWED_NAMED_KEYS[lower]) return ALLOWED_NAMED_KEYS[lower];
  if (trimmed.length === 1) {
    if (/^[a-zA-Z]$/.test(trimmed)) return trimmed.toUpperCase();
    if (/^[0-9]$/.test(trimmed)) return trimmed;
    return null;
  }
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase();
  return null;
}

/**
 * 解析绑定串（接受 `Mod+Shift+L`、`Ctrl+Shift+L`、`⌘+K`、`Alt+ArrowLeft` 等形式）。
 * 不做合法性门禁（保留给 `validateShortcutBinding`），仅做结构解析。
 */
export function parseShortcutBinding(raw: string): ParsedShortcut | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BINDING_CHARS || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return null;
  }
  if (trimmed === FACTORY_HELP_KEY) {
    return { mod: false, alt: false, shift: false, key: FACTORY_HELP_KEY };
  }
  const parts = trimmed.split("+").map((part) => part.trim());
  if (parts.some((part) => part.length === 0)) return null;

  let mod = false;
  let alt = false;
  let shift = false;
  let primary: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "mod" || lower === "ctrl" || lower === "control" || lower === "meta" || lower === "cmd" || lower === "command" || part === "⌘") {
      mod = true;
      continue;
    }
    if (lower === "alt" || lower === "option" || part === "⌥") {
      alt = true;
      continue;
    }
    if (lower === "shift" || part === "⇧") {
      shift = true;
      continue;
    }
    if (primary !== null) return null;
    primary = part;
  }

  if (primary === null) return null;
  const canonical = canonicalizeKeyToken(primary);
  if (!canonical) return null;
  return { mod, alt, shift, key: canonical };
}

function serializeParsed(parsed: ParsedShortcut): string {
  const parts: string[] = [];
  if (parsed.mod) parts.push("Mod");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  parts.push(parsed.key);
  return parts.join("+");
}

/** 规范化有效快捷键串；无法解析时返回 null。 */
export function normalizeShortcutBinding(raw: string): string | null {
  const parsed = parseShortcutBinding(raw);
  return parsed ? serializeParsed(parsed) : null;
}

/**
 * 校验用户输入的全局快捷键绑定是否合法：
 * - 拒绝空串、控制字符、过长串；
 * - 拒绝仅修饰键；
 * - 保留 `?` 给内置快捷键一览帮助，不允许重新绑定；
 * - 拒绝 `Escape` / `Tab` / `Space`；
 * - 拒绝无 `Mod`/`Alt` 修饰键的单键或仅 `Shift+键`；
 * - 拒绝同时使用 `Mod` 与 `Alt`（避免与 Windows AltGr / 系统输入法冲突）。
 */
export function validateShortcutBinding(raw: string): ShortcutValidationResult {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, code: "empty_binding", reason: "快捷键不能为空。" };
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_BINDING_CHARS || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, code: "invalid_format", reason: "快捷键格式无效或包含控制字符。" };
  }

  const rawParts = trimmed.split("+").map((part) => part.trim());
  if (rawParts.some((part) => part.length === 0)) {
    return { ok: false, code: "invalid_format", reason: "快捷键格式无效。" };
  }
  const nonModifiers = rawParts.filter((part) => {
    const lower = part.toLowerCase();
    return (
      lower !== "mod" &&
      lower !== "ctrl" &&
      lower !== "control" &&
      lower !== "meta" &&
      lower !== "cmd" &&
      lower !== "command" &&
      part !== "⌘" &&
      lower !== "alt" &&
      lower !== "option" &&
      part !== "⌥" &&
      lower !== "shift" &&
      part !== "⇧"
    );
  });

  if (nonModifiers.length === 0) {
    return { ok: false, code: "modifier_only", reason: "请按下修饰键加主键，不能只绑定修饰键。" };
  }
  if (nonModifiers.length > 1) {
    return { ok: false, code: "invalid_format", reason: "一次只能绑定一个主键。" };
  }

  const primaryRaw = nonModifiers[0];
  const primaryLower = primaryRaw.toLowerCase();
  if (MODIFIER_ONLY_KEYS.has(primaryLower)) {
    return { ok: false, code: "modifier_only", reason: "请按下修饰键加主键，不能只绑定修饰键。" };
  }
  if (primaryRaw === FACTORY_HELP_KEY) {
    return { ok: false, code: "reserved_help", reason: "「?」保留用于快速打开快捷键一览，不能分配给其他命令。" };
  }
  if (RESERVED_KEYS[primaryLower]) {
    const label = RESERVED_KEYS[primaryLower];
    return {
      ok: false,
      code: "reserved_key",
      reason: `「${label}」保留用于弹层关闭或系统导航，不能设为全局快捷键。`,
    };
  }

  const parsed = parseShortcutBinding(trimmed);
  if (!parsed) {
    return { ok: false, code: "unsupported_key", reason: "不支持将该按键设为全局快捷键。" };
  }
  if (parsed.mod && parsed.alt) {
    return {
      ok: false,
      code: "invalid_modifiers",
      reason: "为避免与系统输入法或 AltGr 冲突，不能同时组合 Ctrl/⌘ 与 Alt/⌥。",
    };
  }
  if (!parsed.mod && !parsed.alt) {
    return {
      ok: false,
      code: "missing_modifier",
      reason: "全局快捷键必须包含 Ctrl/⌘ 或 Alt/⌥ 修饰键，不能绑定单键。",
    };
  }
  return { ok: true, binding: serializeParsed(parsed) };
}

const CODE_PUNCTUATION_FALLBACK: Readonly<Record<string, string>> = {
  Backquote: "`",
  Slash: "/",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
};

function eventCodeFallbackKey(code: string | undefined, allowShiftedSymbols: boolean): string | null {
  if (!code) return null;
  if (code === "Backquote") return "`";
  if (code.length === 4 && code.startsWith("Key")) {
    const letter = code.slice(3);
    if (/^[A-Z]$/.test(letter)) return letter;
  }
  // macOS 的 ⌥ 加数字也会产生符号。让用户为数字录制的命令优先于按序号切签。
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (allowShiftedSymbols) {
    if (CODE_PUNCTUATION_FALLBACK[code]) return CODE_PUNCTUATION_FALLBACK[code];
  }
  return null;
}

/**
 * 将录制中的键盘事件转换为并校验规范化绑定串。
 * 供 SettingsModal 快捷键录制器使用：自动拦截 IME 组合态、处理 macOS ⌥+字母与 Shift+` 物理键兜底。
 */
export function keyEventToBinding(event: KeyLike): ShortcutValidationResult {
  if (isImeComposing(event)) {
    return { ok: false, code: "ime_composing", reason: "输入法组合输入期间无法录制快捷键。" };
  }
  const mod = Boolean(event.metaKey || event.ctrlKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);

  if (MODIFIER_ONLY_KEYS.has(event.key.toLowerCase())) {
    return { ok: false, code: "modifier_only", reason: "请按下修饰键加主键，不能只绑定修饰键。" };
  }
  if (!mod && !alt && event.key === FACTORY_HELP_KEY) {
    return { ok: false, code: "reserved_help", reason: "「?」保留用于快速打开快捷键一览，不能分配给其他命令。" };
  }
  const reserved = RESERVED_KEYS[event.key.toLowerCase()];
  if (reserved) {
    return {
      ok: false,
      code: "reserved_key",
      reason: `「${reserved}」保留用于弹层关闭或系统导航，不能设为全局快捷键。`,
    };
  }

  let key = canonicalizeKeyToken(event.key);
  if (!key || (event.code === "Backquote" && shift)) {
    const fallback = eventCodeFallbackKey(event.code, shift);
    if (fallback) key = fallback;
  } else if (alt && event.code && /^(Key|Digit)/.test(event.code)) {
    const fallback = eventCodeFallbackKey(event.code, false);
    if (fallback) key = fallback;
  }

  if (!key) {
    return { ok: false, code: "unsupported_key", reason: "不支持将该按键设为全局快捷键。" };
  }

  const candidate = serializeParsed({ mod, alt, shift, key });
  return validateShortcutBinding(candidate);
}

/** 将规范化绑定串格式化为平台键帽数组（例如 `["⌘", "⇧", "L"]` 或 `["Ctrl", "⇧", "L"]`）。 */
export function formatShortcutTokens(
  binding: string | null | undefined,
  modifierLabel = MODIFIER_LABEL,
): string[] {
  if (!binding) return [];
  const parsed = parseShortcutBinding(binding);
  if (!parsed) return [];
  const altLabel = modifierLabel === "⌘" ? "⌥" : modifierLabel === "Ctrl" ? "Alt" : ALT_LABEL;
  const tokens: string[] = [];
  if (parsed.mod) tokens.push(modifierLabel);
  if (parsed.alt) tokens.push(altLabel);
  if (parsed.shift) tokens.push("⇧");
  tokens.push(DISPLAY_KEY_LABELS[parsed.key] ?? parsed.key);
  return tokens;
}

/** 将规范化绑定串格式化为空格分隔的平台展示文案（例如 `"Ctrl ⇧ L"` / `"⌘ ⇧ L"`）。 */
export function formatShortcutLabel(
  binding: string | null | undefined,
  modifierLabel = MODIFIER_LABEL,
): string | undefined {
  const tokens = formatShortcutTokens(binding, modifierLabel);
  return tokens.length > 0 ? tokens.join(" ") : undefined;
}

/** 返回命令的出厂默认规范化绑定串；默认无快捷键的命令返回 null。 */
export function defaultBinding(commandId: string): string | null {
  return DEFAULT_SHORTCUT_BINDINGS[commandId] ?? null;
}

/** 响应式读取命令当前生效的规范化绑定串（null 表示未绑定或已显式清除）。 */
export function effectiveBinding(commandId: string): string | null {
  if (Object.prototype.hasOwnProperty.call(overridesState, commandId)) {
    return overridesState[commandId] ?? null;
  }
  return DEFAULT_SHORTCUT_BINDINGS[commandId] ?? null;
}

/** 命令是否已自定义（与出厂默认不同）。 */
export function isCustomizedBinding(commandId: string): boolean {
  return Object.prototype.hasOwnProperty.call(overridesState, commandId);
}

/** 是否存在任何自定义快捷键覆盖。 */
export function hasAnyCustomBindings(): boolean {
  return Object.keys(overridesState).length > 0;
}

/** 响应式读取命令当前生效的键帽数组。 */
export function effectiveShortcutTokens(
  commandId: string,
  modifierLabel = MODIFIER_LABEL,
): string[] {
  return formatShortcutTokens(effectiveBinding(commandId), modifierLabel);
}

/** 响应式读取命令当前生效的平台快捷键标签。 */
export function effectiveShortcutLabel(
  commandId: string,
  modifierLabel = MODIFIER_LABEL,
): string | undefined {
  return formatShortcutLabel(effectiveBinding(commandId), modifierLabel);
}

/** 返回当前自定义覆盖表的浅拷贝（用于传递给 `api.setKeybindings` 持久化）。 */
export function getShortcutOverrides(): KeybindingOverrides {
  return { ...overridesState };
}

/** 列出当前所有生效绑定（`commandId -> canonicalBinding`），不包含已清除或无绑定的命令。 */
export function allEffectiveBindings(commandIds?: Iterable<string>): Record<string, string> {
  const ids = new Set<string>(Object.keys(DEFAULT_SHORTCUT_BINDINGS));
  for (const id of Object.keys(overridesState)) ids.add(id);
  if (commandIds) {
    for (const id of commandIds) ids.add(id);
  }
  const map: Record<string, string> = {};
  for (const id of ids) {
    const binding = effectiveBinding(id);
    if (binding) map[id] = binding;
  }
  return map;
}

/**
 * 冲突检测：检查指定键位是否已被其他命令占用。
 * 返回冲突命令 ID；无冲突或键位无效时返回 null。
 */
export function findShortcutConflict(
  rawBinding: string,
  excludeCommandId?: string,
): string | null {
  const normalized = normalizeShortcutBinding(rawBinding);
  if (!normalized) return null;
  const effective = allEffectiveBindings();
  for (const [id, binding] of Object.entries(effective)) {
    if (id === excludeCommandId) continue;
    if (binding === normalized) return id;
  }
  return null;
}

function pruneOverride(next: KeybindingOverrides, commandId: string, value: string | null): void {
  const fallback = defaultBinding(commandId);
  if (value === fallback) {
    delete next[commandId];
  } else {
    next[commandId] = value;
  }
}

/**
 * 从持久化设置加载自定义覆盖表（遇到未知命令 ID、非法键位或冲突重复项时安全忽略，回退默认）。
 */
export function loadShortcutOverrides(
  raw: KeybindingOverrides | null | undefined,
  validIds?: ReadonlySet<string>,
): KeybindingOverrides {
  if (!raw || typeof raw !== "object") {
    overridesState = {};
    return {};
  }
  const allowedIds = validIds ?? knownCommandIds;
  const sanitized: KeybindingOverrides = {};
  const clearedIds = new Set<string>();

  // 第一轮：先接受合法的显式清除（null）与合法的自定义绑定，忽略未知 ID 与非法绑定串。
  let pendingAssigns: Array<[string, string]> = [];
  for (const [id, value] of Object.entries(raw)) {
    if (!allowedIds.has(id)) continue;
    if (value === null) {
      clearedIds.add(id);
      pruneOverride(sanitized, id, null);
      continue;
    }
    if (typeof value !== "string") continue;
    const checked = validateShortcutBinding(value);
    if (!checked.ok) continue;
    pendingAssigns.push([id, checked.binding]);
  }

  // 迭代收敛：若某条自定义绑定因冲突被拒绝，该命令会回退到其默认绑定；
  // 下一轮重新用所有未清除、未留在 pending 的默认绑定占位，消除任意长度的冲突链，
  // 保证最终生效映射（默认值 + 自定义覆盖）绝不出现一绑定多命令。
  // 升级后新增的默认键不参与预占：与它冲突的用户绑定照常保留，新默认键在收敛后让位。
  let claimed = new Map<string, string>();
  while (true) {
    claimed = new Map<string, string>();
    const pendingIds = new Set<string>(pendingAssigns.map(([id]) => id));
    for (const [id, binding] of Object.entries(DEFAULT_SHORTCUT_BINDINGS)) {
      if (!clearedIds.has(id) && !pendingIds.has(id) && !LATE_DEFAULT_COMMAND_IDS.has(id)) {
        claimed.set(binding, id);
      }
    }
    const nextPending: Array<[string, string]> = [];
    for (const [id, binding] of pendingAssigns) {
      if (claimed.has(binding) && claimed.get(binding) !== id) {
        continue;
      }
      claimed.set(binding, id);
      nextPending.push([id, binding]);
    }
    if (nextPending.length === pendingAssigns.length) {
      break;
    }
    pendingAssigns = nextPending;
  }

  for (const [id, binding] of pendingAssigns) {
    pruneOverride(sanitized, id, binding);
  }

  const finalPendingIds = new Set<string>(pendingAssigns.map(([id]) => id));
  for (const id of LATE_DEFAULT_COMMAND_IDS) {
    if (clearedIds.has(id) || finalPendingIds.has(id)) continue;
    const fallback = DEFAULT_SHORTCUT_BINDINGS[id];
    if (!fallback) continue;
    const owner = claimed.get(fallback);
    if (owner !== undefined && owner !== id) {
      pruneOverride(sanitized, id, null);
    } else {
      claimed.set(fallback, id);
    }
  }

  overridesState = sanitized;
  return { ...overridesState };
}

/**
 * 修改或清除单条命令的快捷键绑定：
 * - `rawBinding === null`：显式清除（该命令不再响应快捷键）；
 * - 若目标键位与另一条命令冲突：
 *   - 默认拒绝并返回 `{ ok: false, code: "shortcut_conflict", conflictId }`；
 *   - 传入 `{ replaceConflict: true }` 时自动清除原冲突命令绑定并完成替换。
 */
export function setShortcutBinding(
  commandId: string,
  rawBinding: string | null,
  options: { replaceConflict?: boolean } = {},
): SetShortcutResult {
  if (!commandId || !commandId.trim() || commandId !== commandId.trim()) {
    return { ok: false, code: "invalid_command", reason: "快捷键命令标识无效。" };
  }
  const next: KeybindingOverrides = { ...overridesState };
  if (rawBinding === null) {
    pruneOverride(next, commandId, null);
    overridesState = next;
    return { ok: true, overrides: { ...overridesState }, clearedConflictId: null };
  }

  const checked = validateShortcutBinding(rawBinding);
  if (!checked.ok) return checked;

  const conflictId = findShortcutConflict(checked.binding, commandId);
  if (conflictId && !options.replaceConflict) {
    return {
      ok: false,
      code: "shortcut_conflict",
      reason: `该快捷键已被其他命令占用（${conflictId}）。`,
      conflictId,
    };
  }

  if (conflictId) {
    pruneOverride(next, conflictId, null);
  }
  pruneOverride(next, commandId, checked.binding);
  overridesState = next;
  return {
    ok: true,
    overrides: { ...overridesState },
    clearedConflictId: conflictId,
  };
}

/** 将单条命令恢复为出厂默认快捷键（若默认键位当前被其他自定义命令占用，自动清除对方的占用避免重复）。 */
export function resetShortcutBinding(commandId: string): KeybindingOverrides {
  const next: KeybindingOverrides = { ...overridesState };
  const fallback = defaultBinding(commandId);
  if (fallback) {
    const conflictId = findShortcutConflict(fallback, commandId);
    if (conflictId) {
      pruneOverride(next, conflictId, null);
    }
  }
  delete next[commandId];
  overridesState = next;
  return { ...overridesState };
}

/** 将全部快捷键恢复为出厂默认。 */
export function resetAllShortcutBindings(): KeybindingOverrides {
  overridesState = {};
  return {};
}

function candidateBindingsFromEvent(event: KeyLike): string[] {
  const mod = Boolean(event.metaKey || event.ctrlKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);
  if (mod && alt) return [];
  if (!mod && !alt) return [];

  const keys: string[] = [];
  const pushKey = (candidate: string | null) => {
    if (candidate && !keys.includes(candidate)) keys.push(candidate);
  };

  // Shift+Backquote 在不同键盘布局下 key 可能是 ~ 等字符，按物理键 Backquote 归一到 `。
  if (event.code === "Backquote" && shift) {
    pushKey("`");
  }
  pushKey(canonicalizeKeyToken(event.key));
  // macOS ⌥+字母产生组合字符（如 ⌥M -> µ、⌥B -> ∫）；Shift 按下时同步放行数字与标点物理键兜底，
  // 与 keyEventToBinding 保持完全一致（非 Shift 的 Alt 兜底字母、数字与 Backquote）。
  if (alt && !mod) {
    pushKey(eventCodeFallbackKey(event.code, shift));
  } else if (mod && !alt && shift) {
    pushKey(eventCodeFallbackKey(event.code, true));
  }

  const bindings = keys.map((key) => serializeParsed({ mod, alt, shift, key }));
  // 部分键盘布局里回车需要 Shift：若 Mod+Shift+Enter 未绑定，回退匹配 Mod+Enter。
  if (mod && !alt && shift && keys.includes("Enter")) {
    bindings.push(serializeParsed({ mod: true, alt: false, shift: false, key: "Enter" }));
  }
  return bindings;
}

/**
 * 全局键盘匹配单一入口：
 * 1. 强制隔离 IME 组合输入（`event.isComposing` / `event.keyCode === 229` / `Process`）；
 * 2. 若事件带有 `target` 且位于文本输入控件或终端内（`isTextEntry`），直接让位返回 `null`；
 * 3. 按当前生效快捷键映射（默认 + 用户自定义覆盖）解析命令 ID；
 * 4. 保留出厂非输入态 `?` 帮助特例（当 `dialog.shortcuts` 未被覆盖/清除时生效）。
 */
export function matchShortcutCommand(event: KeyLike): string | null {
  if (isImeComposing(event)) return null;
  if (event.target && isTextEntry(event.target)) return null;

  const mod = Boolean(event.metaKey || event.ctrlKey);
  const alt = Boolean(event.altKey);

  // 出厂 `?` 帮助特例：非输入态按 `?` 打开快捷键一览；若用户修改或清除了 dialog.shortcuts，不再幽灵触发。
  if (!mod && !alt && event.key === FACTORY_HELP_KEY) {
    if (!isCustomizedBinding("dialog.shortcuts")) {
      return "dialog.shortcuts";
    }
    return null;
  }

  const candidates = candidateBindingsFromEvent(event);
  if (candidates.length === 0) return null;

  const effective = allEffectiveBindings();
  const byBinding = new Map<string, string>();
  for (const [id, binding] of Object.entries(effective)) {
    if (!byBinding.has(binding)) byBinding.set(binding, id);
  }

  for (const candidate of candidates) {
    const matched = byBinding.get(candidate);
    if (matched) return matched;
  }
  return null;
}
