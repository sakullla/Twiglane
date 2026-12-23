/** 下拉菜单的通用键盘行为：触发按钮按上下键打开，菜单内上下 / Home / End 循环移动，Tab 离开。 */
const modified = (event: KeyboardEvent) => event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;

export function menuTriggerKey(
  event: KeyboardEvent,
  open: boolean,
  items: () => HTMLElement[],
  toggle: (edge: "first" | "last") => void,
): void {
  if (modified(event) || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
  event.preventDefault();
  const edge = event.key === "ArrowDown" ? "first" : "last";
  if (!open) toggle(edge);
  else (edge === "first" ? items()[0] : items().at(-1))?.focus();
}

/** 返回 "leave" 表示按了 Tab：由调用方收起菜单并把焦点还给触发按钮。 */
export function menuListKey(event: KeyboardEvent, items: () => HTMLElement[]): "leave" | void {
  if (event.key === "Tab") return "leave";
  if (modified(event) || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const list = items();
  if (list.length === 0) return;
  if (event.key === "Home") return list[0].focus();
  if (event.key === "End") return list[list.length - 1].focus();
  const at = list.indexOf(document.activeElement as HTMLElement);
  const step = event.key === "ArrowDown" ? 1 : -1;
  list[at === -1 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length].focus();
}
