import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  remoteSshSettings: vi.fn(),
  changeRequestInstances: vi.fn(),
  setKeybindings: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks,
  appVersion: () => Promise.resolve("0.3.71"),
  pickFile: vi.fn(),
}));

import { COMMANDS } from "../src/lib/commands";
import CommandPalette from "../src/lib/components/CommandPalette.svelte";
import SettingsModal from "../src/lib/components/SettingsModal.svelte";
import ShortcutHelpModal from "../src/lib/components/ShortcutHelpModal.svelte";
import StatusBar from "../src/lib/components/StatusBar.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";
import ViewSwitcher from "../src/lib/components/ViewSwitcher.svelte";
import {
  effectiveBinding,
  effectiveShortcutLabel,
  effectiveShortcutTokens,
  resetAllShortcutBindings,
  setShortcutBinding,
} from "../src/lib/shortcut-bindings.svelte";

function renderSettings(extra: Record<string, unknown> = {}) {
  return render(SettingsModal, {
    props: {
      theme: "dark",
      git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
      disabled: false,
      section: "shortcuts",
      modifierLabel: "Ctrl",
      onClose: vi.fn(),
      onTheme: vi.fn(),
      onRedetect: vi.fn(),
      onChooseGit: vi.fn(),
      onClearGit: vi.fn(),
      ...extra,
    } as never,
  });
}

beforeEach(() => {
  localStorage.clear();
  resetAllShortcutBindings();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.remoteSshSettings.mockResolvedValue({ enabled: false, targets: [] });
  mocks.changeRequestInstances.mockResolvedValue([]);
  mocks.setKeybindings.mockImplementation(async (next) => next);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  resetAllShortcutBindings();
  document.body.innerHTML = "";
});

describe("R7：SettingsModal 快捷键分区（搜索、录制、校验、冲突替换与恢复默认）", () => {
  it("section=shortcuts 直达快捷键分区，支持聚焦展示、设置搜索与命令内搜索", async () => {
    renderSettings({ section: "shortcuts" });
    const section = document.querySelector<HTMLElement>('[data-settings-section="shortcuts"]')!;
    const appearance = document.querySelector<HTMLElement>('[data-settings-section="appearance"]')!;
    expect(section).toBeTruthy();
    expect(section.hidden).toBe(false);
    expect(appearance.hidden).toBe(true);
    await waitFor(() => expect(section.contains(document.activeElement)).toBe(true));

    // 设置左侧搜索可精准命中快捷键分区；清空搜索后仍回到聚焦的快捷键分区。
    const settingsSearch = screen.getByLabelText("搜索设置");
    await fireEvent.input(settingsSearch, { target: { value: "快捷键" } });
    expect(section.hidden).toBe(false);
    expect(appearance.hidden).toBe(true);
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-settings-search-clear]")!);
    expect(section.hidden).toBe(false);
    expect(appearance.hidden).toBe(true);

    // 快捷键分区内按命令名搜索。
    const cmdSearch = screen.getByLabelText("搜索快捷键命令");
    await fireEvent.input(cmdSearch, { target: { value: "拉取" } });
    expect(document.querySelector('[data-shortcut-command="sync.pull"]')).toBeTruthy();
    expect(document.querySelector('[data-shortcut-command="view.history"]')).toBeNull();
  });

  it("录制拦截无修饰单键、IME 组合态与 Esc 取消（不关闭设置弹窗），合法键位立即生效并持久化", async () => {
    const onClose = vi.fn();
    const onKeybindings = vi.fn();
    renderSettings({ onClose, onKeybindings });

    const pullRow = document.querySelector<HTMLElement>('[data-shortcut-command="sync.pull"]')!;
    await fireEvent.click(within(pullRow).getByRole("button", { name: "录制" }));
    const recorder = document.querySelector<HTMLButtonElement>('[data-shortcut-recorder="sync.pull"]')!;
    expect(recorder).toBeTruthy();

    // 拦截单键无修饰符。
    await fireEvent.keyDown(recorder, { key: "a", code: "KeyA" });
    expect(document.querySelector("[data-shortcut-error]")?.textContent).toContain("修饰键");
    expect(mocks.setKeybindings).not.toHaveBeenCalled();

    // 拦截 IME 组合态。
    await fireEvent.keyDown(recorder, { key: "l", code: "KeyL", altKey: true, isComposing: true });
    expect(document.querySelector("[data-shortcut-error]")?.textContent).toContain("输入法");
    expect(mocks.setKeybindings).not.toHaveBeenCalled();

    // Esc 仅取消录制，绝不关闭 SettingsModal。
    await fireEvent.keyDown(recorder, { key: "Escape" });
    expect(document.querySelector('[data-shortcut-recorder="sync.pull"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 重新录制合法未冲突组合键 Alt+L -> 立即生效并持久化。
    await fireEvent.click(within(pullRow).getByRole("button", { name: "录制" }));
    const recorder2 = document.querySelector<HTMLButtonElement>('[data-shortcut-recorder="sync.pull"]')!;
    await fireEvent.keyDown(recorder2, { key: "l", code: "KeyL", altKey: true });

    await waitFor(() => expect(mocks.setKeybindings).toHaveBeenCalledWith({ "sync.pull": "Alt+L" }));
    expect(effectiveBinding("sync.pull")).toBe("Alt+L");
    expect(onKeybindings).toHaveBeenCalledWith({ "sync.pull": "Alt+L" });
    expect(pullRow.querySelector("[data-shortcut-customized]")).toBeTruthy();
    expect(document.querySelector('[data-shortcut-current="sync.pull"]')?.textContent).toContain("Alt");
    expect(document.querySelector('[data-shortcut-current="sync.pull"]')?.textContent).toContain("L");
  });

  it("录制冲突键位时高亮冲突命令名，确认替换后清除原绑定并支持单条清除/单条恢复/全部恢复默认", async () => {
    renderSettings();
    const pullRow = document.querySelector<HTMLElement>('[data-shortcut-command="sync.pull"]')!;
    await fireEvent.click(within(pullRow).getByRole("button", { name: "录制" }));
    const recorder = document.querySelector<HTMLButtonElement>('[data-shortcut-recorder="sync.pull"]')!;

    // Ctrl+K 已被「命令面板」占用：先展示冲突条，未确认前不写入。
    await fireEvent.keyDown(recorder, { key: "k", code: "KeyK", ctrlKey: true });
    const conflict = document.querySelector<HTMLElement>("[data-shortcut-conflict]")!;
    expect(conflict).toBeTruthy();
    expect(conflict.textContent).toContain("命令面板");
    expect(mocks.setKeybindings).not.toHaveBeenCalled();

    // 确认替换：sync.pull 获得 Mod+K，palette.open 原绑定被清空。
    await fireEvent.click(within(conflict).getByRole("button", { name: "替换原命令快捷键" }));
    await waitFor(() =>
      expect(mocks.setKeybindings).toHaveBeenCalledWith({
        "palette.open": null,
        "sync.pull": "Mod+K",
      }),
    );
    expect(effectiveBinding("sync.pull")).toBe("Mod+K");
    expect(effectiveBinding("palette.open")).toBeNull();

    // 单条清除 sync.pull。
    await fireEvent.click(within(pullRow).getByRole("button", { name: "清除" }));
    await waitFor(() => expect(effectiveBinding("sync.pull")).toBeNull());

    // 单条恢复默认 sync.pull。
    await fireEvent.click(within(pullRow).getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(effectiveBinding("sync.pull")).toBe("Mod+Shift+L"));

    // 全局全部恢复默认（同时还原 palette.open）。
    const resetAllBtn = document.querySelector<HTMLButtonElement>("[data-shortcuts-reset-all]")!;
    expect(resetAllBtn.disabled).toBe(false);
    await fireEvent.click(resetAllBtn);
    await waitFor(() => expect(effectiveBinding("palette.open")).toBe("Mod+K"));
    expect(resetAllBtn.disabled).toBe(true);
  });

  it("持久化失败时回滚内存快捷键映射并提示错误", async () => {
    mocks.setKeybindings.mockRejectedValueOnce({ code: "io", message: "磁盘只读，写入失败" });
    renderSettings();
    const pullRow = document.querySelector<HTMLElement>('[data-shortcut-command="sync.pull"]')!;
    await fireEvent.click(within(pullRow).getByRole("button", { name: "录制" }));
    const recorder = document.querySelector<HTMLButtonElement>('[data-shortcut-recorder="sync.pull"]')!;
    await fireEvent.keyDown(recorder, { key: "l", code: "KeyL", altKey: true });

    await waitFor(() => expect(document.querySelector("[data-shortcuts-message]")?.textContent).toContain("磁盘只读"));
    expect(effectiveBinding("sync.pull")).toBe("Mod+Shift+L");
  });
});

describe("R7：全导航与帮助组件动态读取同一份生效快捷键", () => {
  it("ShortcutHelpModal、CommandPalette、TitleBar、ViewSwitcher、StatusBar 实时反映自定义与清除后的键位", async () => {
    setShortcutBinding("view.history", "Alt+2");
    setShortcutBinding("palette.open", "Alt+K");
    setShortcutBinding("branch.switch", "Alt+B", { replaceConflict: true });
    setShortcutBinding("sync.pull", "Alt+L");
    setShortcutBinding("sync.push", null);
    setShortcutBinding("rail.toggle", "Alt+S");
    setShortcutBinding("terminal.toggle", "Alt+T");
    setShortcutBinding("dialog.shortcuts", "Alt+H");

    // 1. ShortcutHelpModal：显示自定义键帽、隐藏已清除项，且修改 dialog.shortcuts 后不再列出 ? 特例。
    render(ShortcutHelpModal, { props: { onClose: vi.fn(), modifierLabel: "Ctrl" } });
    expect(document.querySelector('[data-shortcut-id="sync.pull"]')?.textContent).toContain("Alt");
    expect(document.querySelector('[data-shortcut-id="sync.pull"]')?.textContent).toContain("L");
    expect(document.querySelector('[data-shortcut-id="sync.push"]')).toBeNull();
    expect(document.querySelector('[data-shortcut-id="dialog.shortcuts.question"]')).toBeNull();
    cleanup();

    // 2. CommandPalette：搜索框 kbd 与命令条目同步显示最新键位。
    render(CommandPalette, {
      props: {
        open: true,
        commands: COMMANDS.filter((c) => c.id === "sync.pull" || c.id === "sync.push").map((c) => ({
          id: c.id,
          group: c.group,
          title: c.title,
          hint: c.hint,
          shortcut: c.shortcut,
          run: vi.fn(),
        })),
        onClose: vi.fn(),
      },
    });
    const paletteCard = screen.getByRole("dialog", { name: "命令面板" });
    expect(paletteCard.querySelector(".palette-search kbd")?.textContent?.trim()).toBe(effectiveShortcutLabel("palette.open"));
    const pullOption = screen.getByRole("option", { name: /拉取/ });
    expect(pullOption.querySelector("kbd")?.textContent?.trim()).toBe(effectiveShortcutLabel("sync.pull"));
    const pushOption = screen.getByRole("option", { name: /推送/ });
    expect(pushOption.querySelector("kbd")).toBeNull();
    cleanup();

    // 3. TitleBar：分支按钮、命令面板触发按钮、同步菜单拉取/推送全部动态读取。
    render(TitleBar, {
      props: {
        repo: { name: "demo", path: "/repo" },
        branch: "main",
        theme: "dark",
        onPalette: vi.fn(),
        onRepo: vi.fn(),
        onBranch: vi.fn(),
        onFetch: vi.fn(),
        onPull: vi.fn(),
        onPush: vi.fn(),
        onRemote: vi.fn(),
        onTheme: vi.fn(),
        onSettings: vi.fn(),
      },
    });
    const branchBtn = screen.getByRole("button", { name: /当前分支 main/ });
    expect(branchBtn.getAttribute("title")).toContain(effectiveShortcutLabel("branch.switch")!);
    const paletteBtn = screen.getByRole("button", { name: "命令面板" });
    expect(paletteBtn.querySelector("kbd")?.textContent?.trim()).toBe(effectiveShortcutLabel("palette.open"));
    expect(paletteBtn.getAttribute("title")).not.toContain("或 ?");
    await fireEvent.click(screen.getByRole("button", { name: /同步/ }));
    const pullMenu = screen.getByRole("menuitem", { name: /拉取/ });
    expect(pullMenu.querySelector("kbd")?.textContent?.trim()).toBe(effectiveShortcutLabel("sync.pull"));
    const pushMenu = screen.getByRole("menuitem", { name: /推送/ });
    expect(pushMenu.querySelector("kbd")).toBeNull();
    cleanup();

    // 4. ViewSwitcher：视图切换提示同步显示自定义键位。
    render(ViewSwitcher, {
      props: { view: "changes", onView: vi.fn() },
    });
    const historyTab = screen.getByRole("button", { name: "提交历史" });
    expect(historyTab.getAttribute("title")).toContain(effectiveShortcutTokens("view.history").join("+"));
    cleanup();

    // 5. StatusBar：侧栏开关与底部终端提示同步显示自定义键位。
    render(StatusBar, {
      props: {
        hasRepo: true,
        sidebarHidden: false,
        onToggleSidebar: vi.fn(),
        onToggleTerminal: vi.fn(),
        onRefresh: vi.fn(),
      },
    });
    expect(screen.getByRole("button", { name: "隐藏侧栏" }).getAttribute("title")).toContain(
      effectiveShortcutTokens("rail.toggle").join("+"),
    );
    expect(screen.getByRole("button", { name: "展开终端" }).getAttribute("title")).toContain(
      effectiveShortcutTokens("terminal.toggle").join("+"),
    );
  });
});
