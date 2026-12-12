import { fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmptyState from "../src/lib/components/EmptyState.svelte";
import Kbd, { spokenShortcut, staticShortcutTokens } from "../src/lib/components/Kbd.svelte";
import { tooltip, TOOLTIP_DELAY } from "../src/lib/actions/tooltip";
import { resetAllShortcutBindings, setShortcutBinding } from "../src/lib/shortcut-bindings.svelte";

function keycaps(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".kbd-keys kbd")].map((node) => node.textContent ?? "");
}

describe("Kbd 快捷键提示", () => {
  afterEach(() => {
    resetAllShortcutBindings();
    document.body.innerHTML = "";
  });

  it("按命令渲染当前生效绑定，用户改绑后立即更新，清除绑定后不渲染", async () => {
    const { container } = render(Kbd, { command: "sync.pull", modifierLabel: "Ctrl" });
    expect(keycaps(container)).toEqual(["Ctrl", "⇧", "L"]);
    expect(container.querySelector(".kbd-spoken")?.textContent).toBe("Ctrl+Shift+L");
    expect(container.querySelector(".kbd-keys")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector("[data-kbd-command]")?.getAttribute("data-kbd-command")).toBe("sync.pull");

    expect(setShortcutBinding("sync.pull", "Mod+Alt+P").ok).toBe(false);
    expect(setShortcutBinding("sync.pull", "Alt+Shift+P").ok).toBe(true);
    await tick();
    expect(keycaps(container)).toEqual(["Alt", "⇧", "P"]);

    setShortcutBinding("sync.pull", null);
    await tick();
    expect(container.querySelector(".kbd-combo")).toBeNull();
  });

  it("macOS 修饰键按平台符号显示，朗读文本使用按键名", () => {
    const { container } = render(Kbd, { command: "commit.local", modifierLabel: "⌘" });
    expect(keycaps(container)).toEqual(["⌘", "↵"]);
    expect(container.querySelector(".kbd-spoken")?.textContent).toBe("Command+Enter");
  });

  it("固定键静态渲染：单键、键帽数组与可解析的绑定串", () => {
    expect(staticShortcutTokens("Esc")).toEqual(["Esc"]);
    expect(staticShortcutTokens("+")).toEqual(["+"]);
    expect(staticShortcutTokens(["Alt", "↑"])).toEqual(["Alt", "↑"]);
    expect(staticShortcutTokens("Shift+F10", "Ctrl")).toEqual(["⇧", "F10"]);
    expect(staticShortcutTokens("Mod+Enter", "Ctrl")).toEqual(["Ctrl", "↵"]);
    expect(staticShortcutTokens("")).toEqual([]);
    expect(spokenShortcut(["⌥", "↓"])).toBe("Option+下方向键");

    const { container } = render(Kbd, { keys: "Esc" });
    expect(keycaps(container)).toEqual(["Esc"]);
  });
});

describe("use:tooltip 提示浮层", () => {
  let button: HTMLButtonElement;
  let action: ReturnType<typeof tooltip> | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    button = document.createElement("button");
    button.textContent = "推送";
    button.setAttribute("aria-describedby", "existing-hint");
    document.body.append(button);
  });

  afterEach(() => {
    action?.destroy();
    action = null;
    vi.useRealTimers();
    resetAllShortcutBindings();
    delete document.documentElement.dataset.input;
    document.body.innerHTML = "";
  });

  const tip = () => document.querySelector<HTMLElement>('[role="tooltip"]');
  const shown = () => {
    const node = tip();
    return Boolean(node && !node.hidden && node.style.display !== "none");
  };

  it("以 aria-describedby 关联浮层并保留控件原有描述；更新与销毁时正确增删", () => {
    action = tooltip(button, "当前分支没有上游");
    const ids = button.getAttribute("aria-describedby")!.split(" ");
    expect(ids[0]).toBe("existing-hint");
    expect(ids).toHaveLength(2);
    expect(document.getElementById(ids[1])?.textContent).toBe("当前分支没有上游");
    expect(shown()).toBe(false);

    action.update(null);
    expect(button.getAttribute("aria-describedby")).toBe("existing-hint");
    action.update({ text: "正在推送" });
    expect(button.getAttribute("aria-describedby")!.split(" ")).toHaveLength(2);
    action.destroy();
    action = null;
    expect(button.getAttribute("aria-describedby")).toBe("existing-hint");
    expect(tip()).toBeNull();
  });

  it("悬停 400ms 后显示，离开后收起；移到浮层上时保持显示", async () => {
    action = tooltip(button, "拉取远程更新");
    await fireEvent.mouseEnter(button);
    vi.advanceTimersByTime(TOOLTIP_DELAY - 1);
    expect(shown()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(shown()).toBe(true);

    await fireEvent.mouseLeave(button);
    await fireEvent.mouseEnter(tip()!);
    vi.advanceTimersByTime(1000);
    expect(shown()).toBe(true);
    await fireEvent.mouseLeave(tip()!);
    vi.advanceTimersByTime(1000);
    expect(shown()).toBe(false);
  });

  it("悬停未到时间就离开不显示", async () => {
    action = tooltip(button, "拉取远程更新");
    await fireEvent.mouseEnter(button);
    vi.advanceTimersByTime(200);
    await fireEvent.mouseLeave(button);
    vi.advanceTimersByTime(1000);
    expect(shown()).toBe(false);
  });

  it("键盘聚焦立即显示，Esc 与失焦收起；指针点击带来的聚焦按悬停节奏", async () => {
    action = tooltip(button, "提交已推送，无法撤销");
    await fireEvent.focus(button);
    expect(shown()).toBe(true);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(shown()).toBe(false);
    await fireEvent.focus(button);
    expect(shown()).toBe(true);
    await fireEvent.blur(button);
    expect(shown()).toBe(false);

    document.documentElement.dataset.input = "pointer";
    await fireEvent.focus(button);
    expect(shown()).toBe(false);
    vi.advanceTimersByTime(TOOLTIP_DELAY);
    expect(shown()).toBe(true);
    await fireEvent.pointerDown(button);
    expect(shown()).toBe(false);
  });

  it("携带命令时以 Kbd 渲染当前快捷键，并随改绑更新；命令无绑定且无文字时不显示", async () => {
    action = tooltip(button, { text: "拉取", shortcut: "sync.pull" });
    await fireEvent.focus(button);
    const node = tip()!;
    expect(node.textContent).toContain("拉取");
    expect(node.querySelector("[data-kbd-command='sync.pull']")).not.toBeNull();
    const before = [...node.querySelectorAll(".kbd-keys kbd")].map((kbd) => kbd.textContent);
    expect(before.at(-1)).toBe("L");

    setShortcutBinding("sync.pull", "Alt+Shift+P");
    flushSync();
    expect([...node.querySelectorAll(".kbd-keys kbd")].map((kbd) => kbd.textContent).at(-1)).toBe("P");

    action.destroy();
    action = null;
    setShortcutBinding("sync.pull", null);
    action = tooltip(button, { shortcut: "sync.pull" });
    await fireEvent.focus(button);
    expect(shown()).toBe(false);
    expect(button.getAttribute("aria-describedby")).toBe("existing-hint");
  });

  it("disabled 选项停用浮层", async () => {
    action = tooltip(button, { text: "说明", disabled: true });
    await fireEvent.focus(button);
    expect(shown()).toBe(false);
    expect(button.getAttribute("aria-describedby")).toBe("existing-hint");
  });

  it("在组件里以 use:tooltip 使用时随组件卸载清理浮层与描述", () => {
    vi.useRealTimers();
    const { unmount } = render(EmptyState, {
      title: "没有可推送的提交",
      action: { label: "立即推送", run: () => {}, disabledReason: "当前分支没有上游" },
    });
    const push = screen.getByRole("button", { name: "立即推送" });
    const describedBy = push.getAttribute("aria-describedby")!;
    expect(document.getElementById(describedBy)?.textContent).toBe("当前分支没有上游");
    unmount();
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
  });
});
