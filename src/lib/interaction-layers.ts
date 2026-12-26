import { openModalCount } from "./components/Modal.svelte";

/** 原生菜单、窗口快捷键和仓库标签都要让当前弹层先处理输入。 */
export function hasInteractionLayer(): boolean {
  if (openModalCount() > 0) return true;
  if (typeof document === "undefined") return false;
  return document.querySelector(
    ".menu, .popover, .review-source-menu, .review-source-pop, [data-floating-panel], [role='menu'], " +
    "[role='dialog'][aria-modal='true'], [role='alertdialog'][aria-modal='true']",
  ) !== null;
}
