<script lang="ts">
  import {
    classifyContextTarget,
    copyText,
    editActions,
    editableEntries,
    saveSelection,
    selectionEntries,
  } from "../app-context-menu";
  import { toasts } from "../toasts.svelte";
  import ContextMenu, { pointFor, type ContextMenuRequest } from "./ContextMenu.svelte";

  /**
   * 全局右键兜底（见 app-context-menu.ts）：挂在 window 冒泡阶段，组件自己的右键菜单与终端先处理；
   * 没人处理的右键不再弹出 WebView 原生菜单，输入框与选中文字换成应用自己的编辑菜单。
   */
  let menu = $state<ContextMenuRequest | null>(null);
  /**
   * 打开菜单之前的焦点位置：菜单关闭后要还回这里，否则下一次 Tab 得从文档开头重新走一遍。
   */
  let opener = $state<HTMLElement | null>(null);
  /**
   * 按下那一刻的焦点。右键点在不可聚焦的内容上时，浏览器在按下阶段就把焦点落到 body，
   * 等到 contextmenu 再读 activeElement 已经晚了，所以按下时（捕获阶段）先记一份。
   */
  let pressedFocus: HTMLElement | null = null;
  let pressedAt = -Infinity;

  function focusedElement(): HTMLElement | null {
    const active = typeof document === "undefined" ? null : document.activeElement;
    return active instanceof HTMLElement && active !== document.body ? active : null;
  }

  function rememberFocus(): void {
    pressedFocus = focusedElement();
    pressedAt = typeof performance !== "undefined" ? performance.now() : 0;
  }

  function point(event: MouseEvent): { x: number; y: number } {
    // 菜单键 / Shift+F10 唤起时没有指针坐标，按目标元素定位。
    if (event.clientX === 0 && event.clientY === 0 && event.target instanceof Element) return pointFor(event.target);
    return { x: event.clientX, y: event.clientY };
  }

  function clipboardWarning(message: string) {
    toasts.warn(message, { dedupeKey: "clipboard-unavailable" });
  }

  function onContextMenu(event: MouseEvent): void {
    const target = classifyContextTarget(event);
    if (target.kind === "pass") return;
    event.preventDefault();
    if (target.kind === "suppress") {
      menu = null;
      return;
    }
    // 焦点还在（输入框、菜单键唤起）就直接用；已经落到 body 就用同一次手势里记下的位置。
    const fromPress = typeof performance !== "undefined" && performance.now() - pressedAt < 1000 && pressedFocus?.isConnected ? pressedFocus : null;
    pressedFocus = null;
    opener = focusedElement() ?? fromPress;
    if (target.kind === "editable") {
      const actions = editActions(target.element, saveSelection(target.element), document, clipboardWarning);
      menu = { ...point(event), entries: editableEntries(target.element, actions), label: "编辑菜单" };
      return;
    }
    const text = target.text;
    menu = { ...point(event), entries: selectionEntries(() => void copyText(text).then((copied) => {
      if (!copied) clipboardWarning("复制失败，请使用系统复制快捷键。");
    })), label: "文本菜单" };
  }

  $effect(() => {
    window.addEventListener("contextmenu", onContextMenu);
    // 捕获阶段：比浏览器处理按下（改焦点）更早，记下的才是右键之前的焦点位置。
    window.addEventListener("pointerdown", rememberFocus, true);
    window.addEventListener("mousedown", rememberFocus, true);
    return () => {
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("pointerdown", rememberFocus, true);
      window.removeEventListener("mousedown", rememberFocus, true);
    };
  });
</script>

{#if menu}{#key menu}<ContextMenu request={menu} returnFocus={opener} onClose={() => (menu = null)} />{/key}{/if}
