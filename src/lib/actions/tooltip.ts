import { mount, unmount } from "svelte";
import Kbd, { commandShortcutTokens } from "../components/Kbd.svelte";

/**
 * 主题化提示浮层（R18）：`use:tooltip={"说明"}` 或 `use:tooltip={{ text, shortcut: commandId }}`。
 *
 * - 指针悬停 400ms 后出现；键盘聚焦立即出现（指针点击带来的聚焦走悬停节奏，不闪一下）。
 * - 浮层与触发控件以 aria-describedby 关联，保留控件原有的 describedby；浮层可被指针悬停，
 *   Esc、按下指针、失焦或离开都会收起（WCAG 1.4.13）。
 * - 携带 shortcut 时以 Kbd 渲染该命令的当前生效键位，用户改绑后浮层内容随之更新。
 * - 用于 aria-disabled 控件的不可用原因：控件保持可聚焦，原因可被悬停与聚焦读到。
 * 浮层挂在 document.body 上、以 CSSOM 设置样式（不依赖全局样式表，也不受 style-src 限制）。
 */
export interface TooltipOptions {
  text?: string | null;
  /** 命令 ID：浮层末尾显示该命令当前的快捷键。 */
  shortcut?: string | null;
  placement?: "top" | "bottom";
  /** 悬停延迟（毫秒），默认 {@link TOOLTIP_DELAY}。 */
  delay?: number;
  /** 暂时停用（不显示也不关联描述）。 */
  disabled?: boolean;
}

export type TooltipParam = string | null | undefined | TooltipOptions;

export const TOOLTIP_DELAY = 400;
/** 离开控件后留给指针移到浮层上的时间。 */
const HIDE_GRACE = 120;
const GAP = 6;
const MARGIN = 8;

let sequence = 0;

function normalize(param: TooltipParam): Required<Omit<TooltipOptions, "shortcut" | "text">> & { text: string; shortcut: string | null } {
  const options: TooltipOptions = typeof param === "string" ? { text: param } : (param ?? {});
  return {
    text: (options.text ?? "").trim(),
    shortcut: options.shortcut || null,
    placement: options.placement ?? "bottom",
    delay: Math.max(0, options.delay ?? TOOLTIP_DELAY),
    disabled: options.disabled ?? false,
  };
}

function pointerModality(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.input === "pointer";
}

function styleTip(tip: HTMLElement): void {
  Object.assign(tip.style, {
    position: "fixed",
    top: "0px",
    left: "0px",
    zIndex: "calc(var(--z-toast, 60) + 1)",
    maxWidth: "min(320px, calc(100vw - 16px))",
    padding: "var(--space-4, 4px) var(--space-8, 8px)",
    borderRadius: "var(--radius-sm, 6px)",
    background: "var(--surface, #fff)",
    color: "var(--fg, #15161c)",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "var(--border-strong, #d5d7de)",
    boxShadow: "var(--shadow-md, 0 4px 12px rgba(0, 0, 0, 0.12))",
    font: "var(--weight-normal, 400) var(--text-sm, 12px) / var(--leading-normal, 1.45) var(--font, sans-serif)",
    whiteSpace: "pre-line",
    overflowWrap: "anywhere",
    display: "none",
    alignItems: "center",
    gap: "var(--space-8, 8px)",
    pointerEvents: "auto",
  } satisfies Partial<CSSStyleDeclaration>);
}

export function tooltip(node: HTMLElement, param: TooltipParam) {
  let options = normalize(param);
  const id = `tooltip-${++sequence}`;
  let tip: HTMLDivElement | null = null;
  let textNode: HTMLSpanElement | null = null;
  let kbdHost: HTMLSpanElement | null = null;
  let kbd: ReturnType<typeof mount> | null = null;
  let kbdCommand: string | null = null;
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let visible = false;

  const hasContent = () =>
    !options.disabled && (options.text.length > 0 || (options.shortcut !== null && commandShortcutTokens(options.shortcut).length > 0));

  function describe(on: boolean) {
    const tokens = (node.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((token) => token && token !== id);
    if (on) tokens.push(id);
    if (tokens.length > 0) node.setAttribute("aria-describedby", tokens.join(" "));
    else node.removeAttribute("aria-describedby");
  }

  function ensureTip(): HTMLDivElement {
    if (tip) return tip;
    tip = document.createElement("div");
    tip.id = id;
    tip.setAttribute("role", "tooltip");
    tip.dataset.tooltip = "";
    tip.hidden = true;
    styleTip(tip);
    textNode = document.createElement("span");
    tip.append(textNode);
    tip.addEventListener("mouseenter", cancelHide);
    tip.addEventListener("mouseleave", () => scheduleHide());
    document.body.append(tip);
    return tip;
  }

  function render() {
    if (!tip || !textNode) return;
    textNode.textContent = options.text;
    textNode.hidden = options.text.length === 0;
    if (kbdCommand === options.shortcut) return;
    if (kbd) {
      void unmount(kbd);
      kbd = null;
    }
    kbdHost?.remove();
    kbdHost = null;
    kbdCommand = options.shortcut;
    if (!options.shortcut) return;
    kbdHost = document.createElement("span");
    kbdHost.dataset.tooltipShortcut = "";
    tip.append(kbdHost);
    kbd = mount(Kbd, { target: kbdHost, props: { command: options.shortcut } });
  }

  function position() {
    if (!tip) return;
    const anchor = node.getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
    const below = anchor.bottom + GAP;
    const above = anchor.top - GAP - height;
    let top = options.placement === "top" ? above : below;
    if (options.placement === "top" && top < MARGIN) top = below;
    else if (options.placement === "bottom" && below + height > viewportHeight - MARGIN && above >= MARGIN) top = above;
    let left = anchor.left + anchor.width / 2 - width / 2;
    left = Math.min(Math.max(MARGIN, left), Math.max(MARGIN, viewportWidth - MARGIN - width));
    tip.style.top = `${Math.round(Math.max(MARGIN, top))}px`;
    tip.style.left = `${Math.round(left)}px`;
  }

  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape") hide();
  }

  function show() {
    clearTimers();
    if (!hasContent() || !node.isConnected) return;
    ensureTip();
    render();
    describe(true);
    tip!.hidden = false;
    tip!.style.display = "flex";
    position();
    if (!visible) {
      visible = true;
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("scroll", hide, true);
      window.addEventListener("resize", hide);
    }
  }

  function hide() {
    clearTimers();
    if (tip) {
      tip.hidden = true;
      tip.style.display = "none";
    }
    if (!visible) return;
    visible = false;
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", hide, true);
    window.removeEventListener("resize", hide);
  }

  function clearTimers() {
    if (showTimer) clearTimeout(showTimer);
    if (hideTimer) clearTimeout(hideTimer);
    showTimer = null;
    hideTimer = null;
  }

  function cancelHide() {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
  }

  function scheduleShow() {
    if (visible) {
      cancelHide();
      return;
    }
    if (showTimer) clearTimeout(showTimer);
    showTimer = setTimeout(show, options.delay);
  }

  function scheduleHide() {
    if (showTimer) clearTimeout(showTimer);
    showTimer = null;
    if (!visible) return;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, HIDE_GRACE);
  }

  function onFocus() {
    if (pointerModality()) scheduleShow();
    else show();
  }

  function onBlur() {
    hide();
  }

  node.addEventListener("mouseenter", scheduleShow);
  node.addEventListener("mouseleave", scheduleHide);
  node.addEventListener("focus", onFocus);
  node.addEventListener("blur", onBlur);
  node.addEventListener("pointerdown", hide);

  /** 先建好浮层再关联描述：辅助技术聚焦控件时就能读到说明，即使浮层尚未显示。 */
  function sync() {
    if (hasContent()) {
      ensureTip();
      render();
      describe(true);
      if (visible) position();
    } else {
      hide();
      describe(false);
    }
  }
  sync();

  return {
    update(next: TooltipParam) {
      options = normalize(next);
      sync();
    },
    destroy() {
      hide();
      describe(false);
      node.removeEventListener("mouseenter", scheduleShow);
      node.removeEventListener("mouseleave", scheduleHide);
      node.removeEventListener("focus", onFocus);
      node.removeEventListener("blur", onBlur);
      node.removeEventListener("pointerdown", hide);
      if (kbd) void unmount(kbd);
      kbd = null;
      tip?.remove();
      tip = null;
    },
  };
}
