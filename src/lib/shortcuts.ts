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

import { matchShortcutCommand, type KeyLike } from "./shortcut-bindings.svelte";

/**
 * 返回当前生效快捷键映射对应的命令 id；不是生效组合键、处于 IME 组合态或焦点在文本输入区时返回 null。
 */
export function shortcutCommand(event: KeyLike): string | null {
  return matchShortcutCommand(event);
}
