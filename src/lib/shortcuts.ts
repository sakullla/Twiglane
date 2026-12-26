/**
 * 键盘层：把一次按键翻译成注册表里的命令 id。
 *
 * 所有默认映射、用户自定义覆盖、平台物理键兜底与 IME / 文本输入隔离均收敛在
 * `shortcut-bindings.svelte.ts` 单一事实源中；本模块只提供面向外壳与测试的薄封装，
 * 不判断命令是否可用、也不执行（可用性由 commands.ts 提供，执行由外壳的 runCommand 负责）。
 * Escape 不在这里：它属于「关掉最上面那一层」，由命令面板、modal 与外壳各管自己那一层。
 */
export {
  isImeComposing,
  isTextEntry,
  matchShortcutCommand,
  type KeyLike,
} from "./shortcut-bindings.svelte";

import { allEffectiveBindings, matchShortcutCommand, type KeyLike } from "./shortcut-bindings.svelte";

/**
 * 返回当前生效快捷键映射对应的命令 id；不是生效组合键、处于 IME 组合态或焦点在文本输入区时返回 null。
 */
export function shortcutCommand(event: KeyLike): string | null {
  return matchShortcutCommand(event);
}

/** 所有视图统一按键名、符号与组合键查找，不依赖界面展示的平台键帽。 */
const SEARCH_KEYS: Record<string, string> = {
  "⌘": "mod", cmd: "mod", command: "mod", control: "mod", ctrl: "mod",
  "⌥": "alt", option: "alt", opt: "alt", "⇧": "shift",
  "↵": "enter", return: "enter", escape: "esc", "空格": "space",
  "↑": "up", arrowup: "up", "↓": "down", arrowdown: "down",
  "←": "left", arrowleft: "left", "→": "right", arrowright: "right",
};

function keyName(value: string): string {
  const name = value.toLowerCase();
  return Object.hasOwn(SEARCH_KEYS, name) ? SEARCH_KEYS[name] : name;
}

/** 仅列出未被用户改绑的仓库序号，例如 1–3、5–9。 */
export function availableTabDigits(): string {
  const used = new Set(Object.values(allEffectiveBindings()));
  const ranges: string[] = [];
  for (let digit = 1; digit <= 9; digit++) {
    if (used.has("Alt+" + digit)) continue;
    const first = digit;
    while (digit < 9 && !used.has("Alt+" + (digit + 1))) digit++;
    ranges.push(first === digit ? String(first) : first + "–" + digit);
  }
  return ranges.join("、");
}

function matchesKey(group: string[], name: string) {
  if (group.includes(name)) return true;
  if (!/^[1-9]$/.test(name)) return false;
  return group.some((token) => token.split("、").some((range) =>
    range === name || (/^[1-9]–[1-9]$/.test(range) && name >= range[0] && name <= range[2]),
  ));
}

export function shortcutMatcher(query: string) {
  const parts = query.trim().toLowerCase().replace(/([⌘⌥⇧↵↑↓←→])/g, " $1 ").split(/[+\s]+/).filter(Boolean);
  const names = parts.map(keyName);
  const hasModifier = names.some((name) => name === "mod" || name === "alt" || name === "shift");
  const gesture = hasModifier && (query.includes("+") || /[⌘⌥⇧]/.test(query) || names.some((name) => name.length === 1));
  return (description: string, groups: readonly string[][]) => {
    if (!parts.length) return true;
    const keys = groups.map((group) => group.map(keyName));
    if (gesture) {
      // 不能把“Ctrl+点击”和“Shift+点击”两种替代操作拼成一次 Ctrl+Shift+点击。
      const complete = names.some((name) => !["mod", "alt", "shift"].includes(name));
      return keys.some((group) => (!complete || names.length === group.length) &&
        names.every((name) => matchesKey(group, name)));
    }
    const text = description.toLowerCase();
    return parts.every((term, index) => text.includes(term) || keys.some((group) => matchesKey(group, names[index])));
  };
}
