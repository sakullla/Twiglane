interface BackgroundState {
  inert: string | null;
  hidden: string | null;
  users: number;
}

// 两个弹窗可能在同一次更新中交接。最后一层卸载才归还原始属性，
// 避免下层先消失时提前激活背景，或上层把下层的 inert 永久留下。
const locks = new WeakMap<HTMLElement, BackgroundState>();

export function isolateDialog(host: HTMLElement): () => void {
  const held = new Set<HTMLElement>();
  for (let node: HTMLElement | null = host; node && node !== document.body; node = node.parentElement) {
    if (!node.parentElement) break;
    for (const sibling of Array.from(node.parentElement.children)) {
      if (sibling === node || !(sibling instanceof HTMLElement)) continue;
      // 通知及独立的固定定位浮层不随背景禁用，嵌套对话框的背板仍需禁用。
      if (!sibling.hasAttribute("data-modal-backdrop") && getComputedStyle(sibling).position === "fixed") continue;
      held.add(sibling);
      const state = locks.get(sibling);
      if (state) {
        state.users += 1;
        continue;
      }
      locks.set(sibling, {
        inert: sibling.getAttribute("inert"),
        hidden: sibling.getAttribute("aria-hidden"),
        users: 1,
      });
      sibling.setAttribute("inert", "");
      sibling.setAttribute("aria-hidden", "true");
    }
  }
  return () => {
    for (const element of held) {
      const state = locks.get(element);
      if (!state || --state.users > 0) continue;
      locks.delete(element);
      if (state.inert === null) element.removeAttribute("inert");
      else element.setAttribute("inert", state.inert);
      if (state.hidden === null) element.removeAttribute("aria-hidden");
      else element.setAttribute("aria-hidden", state.hidden);
    }
    held.clear();
  };
}
