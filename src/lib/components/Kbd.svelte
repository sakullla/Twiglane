<script lang="ts" module>
  import { MODIFIER_LABEL } from "../brand";
  import { effectiveShortcutTokens, formatShortcutTokens, parseShortcutBinding } from "../shortcut-bindings.svelte";

  const SPOKEN: Readonly<Record<string, string>> = {
    "⌘": "Command",
    "⌥": "Option",
    "⇧": "Shift",
    "↵": "Enter",
    "⌫": "Backspace",
    "↑": "上方向键",
    "↓": "下方向键",
    "←": "左方向键",
    "→": "右方向键",
  };

  /** 键帽数组的朗读文本：符号换成按键名，用「+」连接（如 `Ctrl+Shift+L`）。 */
  export function spokenShortcut(tokens: readonly string[]): string {
    return tokens.map((token) => SPOKEN[token] ?? token).join("+");
  }

  /**
   * 固定键位的键帽：数组原样使用；含「+」且能解析的绑定串（`Mod+Enter`、`Shift+F10`）按平台格式化，
   * 其余字符串视为单个键（`Esc`、`Enter`）。
   */
  export function staticShortcutTokens(
    keys: string | readonly string[] | null | undefined,
    modifierLabel: string = MODIFIER_LABEL,
  ): string[] {
    if (!keys) return [];
    if (typeof keys !== "string") return keys.filter((key) => key.length > 0);
    const trimmed = keys.trim();
    if (!trimmed) return [];
    if (trimmed.length > 1 && trimmed.includes("+") && parseShortcutBinding(trimmed)) {
      return formatShortcutTokens(trimmed, modifierLabel);
    }
    return [trimmed];
  }

  /** 命令的当前生效键帽（随用户改绑响应式更新）；未绑定时为空数组。 */
  export function commandShortcutTokens(commandId: string, modifierLabel: string = MODIFIER_LABEL): string[] {
    return effectiveShortcutTokens(commandId, modifierLabel);
  }
</script>

<script lang="ts">
  /**
   * 快捷键提示的统一写法（R18）：
   * - `command`：按命令 ID 读取当前生效绑定，用户在设置里改绑后立即更新；未绑定时不渲染。
   * - `keys`：组件局部固定键（Esc、Enter、↑↓）静态渲染。
   * 视觉上逐键显示键帽，辅助技术读到的是一段完整的按键名（如「Ctrl+Shift+L」）。
   */
  interface Props {
    command?: string | null;
    keys?: string | readonly string[] | null;
    /** 平台修饰键文案；默认按当前平台，测试或预览可显式指定。 */
    modifierLabel?: string;
    class?: string;
  }

  let { command = null, keys = null, modifierLabel = MODIFIER_LABEL, class: extra = "" }: Props = $props();

  let tokens = $derived(command ? commandShortcutTokens(command, modifierLabel) : staticShortcutTokens(keys, modifierLabel));
  let spoken = $derived(spokenShortcut(tokens));
</script>

{#if tokens.length > 0}
  <span class="kbd-combo {extra}" data-kbd-command={command || undefined}>
    <span class="kbd-spoken">{spoken}</span>
    <span class="kbd-keys" aria-hidden="true">{#each tokens as token, index (index)}<kbd>{token}</kbd>{/each}</span>
  </span>
{/if}

<style>
  .kbd-combo {
    display: inline-flex;
    align-items: center;
    flex: none;
    vertical-align: baseline;
  }
  .kbd-keys {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
  }
  .kbd-spoken {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    border: 0;
    white-space: nowrap;
  }
</style>
