/** 意见编辑器位于虚拟行之间，编辑、收起和换行都可能改变后面所有行的位置。 */
export function inlineCommentLayout(node: HTMLElement, {
  host,
  measure,
}: {
  host: () => HTMLElement | null;
  measure: (height: number) => void;
}) {
  let frame = 0;
  let last = 0;
  let reveal = false;

  function read() {
    if (!node.isConnected) return;
    const height = node.offsetHeight;
    if (height === last) return;
    if (height > last && node.contains(document.activeElement)) {
      reveal = true;
      schedule();
    }
    last = height;
    measure(height);
  }

  function layout() {
    frame = 0;
    read();
    const scroll = host();
    const active = document.activeElement;
    if (!reveal || !scroll || !active || !node.contains(active)) return;
    reveal = false;
    const area = scroll.getBoundingClientRect();
    const head = node.closest(".multi-file")?.querySelector<HTMLElement>(".multi-file-head");
    const top = area.top + (head?.offsetHeight ?? 0) + 8;
    const bottom = area.bottom - 16;
    if (bottom <= top) return;
    // 长线程只需露出当前编辑器。保留锚点行，并避免改动代码区域的横向位置。
    let target = node.getBoundingClientRect();
    if (target.height > bottom - top) {
      target = (active.closest(".inline-comment-editor") ?? active).getBoundingClientRect();
      if (target.height > bottom - top && active.matches("textarea")) target = active.getBoundingClientRect();
    }
    if (target.top < top || target.height > bottom - top) scroll.scrollTop += target.top - top;
    else if (target.bottom > bottom) scroll.scrollTop += target.bottom - bottom;
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(layout);
  }

  function onFocus() {
    reveal = true;
    schedule();
  }

  // 切换阅读/编辑时先在绘制前读一次。拖高文本框等 ResizeObserver 通知推到下一帧，
  // 避免在同一轮观察中改变多文件父容器的高度。
  const mutations = new MutationObserver(read);
  mutations.observe(node, { subtree: true, childList: true });
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
  resize?.observe(node);
  node.addEventListener("focusin", onFocus);
  schedule();
  return {
    destroy() {
      node.removeEventListener("focusin", onFocus);
      mutations.disconnect();
      resize?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    },
  };
}
