import { tick } from "svelte";
import { isImeComposing } from "../shortcut-bindings.svelte";

export interface SidebarList {
  length: number;
  /** 虚拟列表在聚焦前先把这一项放进渲染窗口。 */
  reveal?: (index: number) => void;
  group?: (index: number) => boolean;
}

interface Navigation {
  search?: HTMLInputElement;
  clear: () => void;
  lists: Record<string, SidebarList>;
}

const ITEM = ".wb-group-row, .wb-row-shell";

/** 一套方向键贯穿所有可见分组。检出、暂存、子模块更新等写入不由搜索框触发。 */
export function sidebarKeys(root: HTMLElement, read: () => Navigation) {
  let serial = 0;

  async function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented || isImeComposing(event) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !root.contains(target)) return;
    const section = target.closest<HTMLElement>("[data-sidebar-section]");
    const { search, lists, clear } = read();
    const fromSearch = target === search;
    if ((!section && !fromSearch) || target.closest('[role="menu"]')) return;
    const key = event.key;
    if (key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      if (!fromSearch) search?.focus();
      else if (search?.value) clear();
      else search?.blur();
      return;
    }
    if (fromSearch && !["ArrowDown", "ArrowUp", "Enter"].includes(key)) return;
    if (!fromSearch && !["ArrowDown", "ArrowUp", "Home", "End", "ArrowRight", "ArrowLeft"].includes(key)) return;
    if (key === "Enter" && !search?.value.trim()) return;

    const sections = [...root.querySelectorAll<HTMLElement>("[data-sidebar-section]:not([hidden])")];
    const listFor = (el: HTMLElement) => lists[el.dataset.sidebarSection ?? ""];
    const size = (el: HTMLElement) => el.querySelector(".wb-list") ? listFor(el)?.length ?? 0 : 0;
    const heading = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".wb-section-toggle");
    const item = target.closest<HTMLElement>(ITEM);
    const down = key !== "ArrowUp";
    let index = section ? sections.indexOf(section) : down ? 0 : sections.length - 1;
    let row = -1;
    if (index < 0 || !sections.length) return;
    event.preventDefault();
    const sequence = ++serial;
    if (fromSearch) {
      for (; sections[index]; index += down ? 1 : -1) {
        const list = listFor(sections[index]);
        const length = size(sections[index]);
        row = down ? 0 : length - 1;
        while (row >= 0 && row < length && list?.group?.(row)) row += down ? 1 : -1;
        if (row >= 0 && row < length) break;
      }
      if (!sections[index]) {
        heading(sections[0])?.focus();
        return;
      }
    } else if (section) {
      const toggle = item?.classList.contains("wb-group-row") ? item : !item ? heading(section) : null;
      if (key === "ArrowLeft" || key === "ArrowRight") {
        const expand = key === "ArrowRight";
        if (toggle && toggle.getAttribute("aria-expanded") !== String(expand)) {
          toggle.click();
          return;
        }
        if (!expand) {
          heading(section)?.focus();
          return;
        }
        if (!toggle) return;
      }
      const current = !item ? -1 : item.dataset.rowIndex !== undefined
        ? Number(item.dataset.rowIndex)
        : [...section.querySelectorAll(ITEM)].indexOf(item);
      if (key === "Home") row = size(section) ? 0 : -1;
      else if (key === "End") row = size(section) - 1;
      else row = current + (down ? 1 : -1);
      if (row < -1) {
        if (index === 0) {
          search?.focus();
          return;
        }
        row = size(sections[--index]) - 1;
      } else if (row >= size(section)) {
        if (index === sections.length - 1) return;
        index++;
        row = -1;
      }
    }
    const next = sections[index];
    if (!next) return;
    if (row < 0) {
      heading(next)?.focus();
      return;
    }
    const list = listFor(next);
    if (list?.reveal) {
      list.reveal(row);
      await tick();
      if (sequence !== serial || !next.isConnected) return;
    }
    const node = list?.reveal
      ? next.querySelector<HTMLElement>(`[data-row-index="${row}"]`)
      : next.querySelectorAll<HTMLElement>(ITEM)[row];
    const button = node?.matches("button") ? node : node?.querySelector<HTMLElement>(".wb-row-main:not(:disabled), .wb-row-more");
    button?.focus({ preventScroll: true });
    button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (key === "Enter" && node?.matches("[data-branch-row], [data-remote-branch-row], [data-stash-item], [data-tag-item]")) {
      button?.click();
    }
  }

  root.addEventListener("keydown", onKey);
  return { destroy() { serial++; root.removeEventListener("keydown", onKey); } };
}
