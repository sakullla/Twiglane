/**
 * happy-dom 的 Web Animations 兼容垫片（仅测试环境）。
 *
 * 原因：Web Animations 规范要求 `Animation.cancel()` 拒绝 `finished` promise 时把它标记为「已处理」，
 * 浏览器因此不会把它当成未处理的拒绝；happy-dom 没有遵循这一点。Svelte 的 `out:` / `animate:` 过渡
 * 在中途被打断（例如测试结束卸载组件、通知被替换）时会调用 `cancel()`，于是在 vitest 里冒出
 * 「Unhandled Rejection: AbortError: The animation was canceled.」，与被测行为无关。
 *
 * 做法：只给 `Element.prototype.animate()` 返回对象的 `finished` 挂一个处理器，且只吞掉 `AbortError`；
 * 其他拒绝原样重新抛出，仍按未处理的拒绝冒泡，不掩盖真实错误。
 */
const proto = globalThis.Element?.prototype as (Element & { animate?: Element["animate"] }) | undefined;
const originalAnimate = proto?.animate;

if (proto && typeof originalAnimate === "function") {
  proto.animate = function patchedAnimate(this: Element, ...args: Parameters<Element["animate"]>): Animation {
    const animation = originalAnimate.apply(this, args);
    const finished = animation?.finished as Promise<Animation> | undefined;
    if (finished && typeof finished.then === "function") {
      finished.then(undefined, (error: unknown) => {
        if ((error as { name?: unknown } | null)?.name === "AbortError") return;
        throw error;
      });
    }
    return animation;
  };
}
