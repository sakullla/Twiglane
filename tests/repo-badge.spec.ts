import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isTextEntry, shortcutCommand } from "../src/lib/shortcuts";
import type { RecentRepo } from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  setPullIntegration: vi.fn(),
  setBranchGroups: vi.fn(),
  setFilesView: vi.fn(),
  setTagsView: vi.fn(),
  setTitlebarNavigation: vi.fn(),
  setTagSort: vi.fn(),
  setHistoryMenuMode: vi.fn(),
  setTheme: vi.fn(),
  setPanelWidths: vi.fn(),
  openRepository: vi.fn(),
  mergeSession: vi.fn(),
  refreshStatus: vi.fn(),
  cancelReads: vi.fn(),
  loadDiff: vi.fn(),
  commitChanges: vi.fn(),
  measureProbe: vi.fn(),
  measureSample: vi.fn(),
  measureFinish: vi.fn(),
  measureWait: vi.fn(),
  listenEvent: vi.fn(),
  pickDirectory: vi.fn(),
  pickFile: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: { ...mocks },
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

afterEach(() => {
  cleanup();
});

const webPath = "/work/kite-web";
const apiPath = "/work/kite-api";

function repo(name: string, path: string, openedAtMs = 1): RecentRepo {
  return { name, path, openedAtMs };
}

const pair = [repo("kite-web", webPath, 2), repo("kite-api", apiPath, 1)];

function emptySnapshot() {
  return {
    generation: 1,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: null,
      ahead: 0,
      behind: 0,
      liveRemoteChecked: false,
      remoteCheckedAtMs: null,
      remoteCheckStale: false,
    },
    files: [],
  };
}

const snapshot = emptySnapshot();

const savedSettings = {
  theme: "dark",
  panelWidths: { sidebar: 256, files: 360 },
  git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 可用" },
  recent: pair,
  settingsWarning: null,
  pullIntegration: "rebase" as const,
  branchGroups: false,
};

function key(target: EventTarget, name: string, mods: { ctrl?: boolean; meta?: boolean } = {}) {
  const event = new KeyboardEvent("keydown", {
    key: name,
    ctrlKey: mods.ctrl ?? false,
    metaKey: mods.meta ?? false,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

describe("外壳接线", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listenEvent.mockResolvedValue(() => {});
    mocks.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
    mocks.getSettings.mockResolvedValue(savedSettings);
    mocks.setPullIntegration.mockResolvedValue(undefined);
    mocks.setBranchGroups.mockResolvedValue(undefined);
    mocks.setTheme.mockResolvedValue(undefined);
    mocks.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
    mocks.cancelReads.mockResolvedValue(undefined);
    mocks.openRepository.mockResolvedValue({
      summary: { name: "kite-web", path: webPath },
      generation: 1,
      snapshot,
      draft: "",
      watchDegraded: false,
    });
    mocks.mergeSession.mockResolvedValue({
      generation: 1,
      operation: "none",
      canContinue: false,
      canAbort: false,
      source: null,
      target: null,
      headOid: null,
      conflicts: [],
      unresolved: 0,
      note: "",
      snapshot,
    });
    mocks.refreshStatus.mockResolvedValue(snapshot);
    mocks.loadDiff.mockResolvedValue(null);
    mocks.commitChanges.mockResolvedValue(null);
  });

  it("文本框、终端与输入法里不触发背景快捷键", async () => {
    await runSteps([
      ["不把全选、复制、剪切、粘贴和撤销当成已登记命令", () => {
        for (const key of ["a", "c", "x", "v", "z"]) {
          expect(shortcutCommand({ key, ctrlKey: true })).toBeNull();
          expect(shortcutCommand({ key, metaKey: true })).toBeNull();
        }
        expect(shortcutCommand({ key: "k", ctrlKey: true })).toBe("palette.open");
        expect(shortcutCommand({ key: "Enter", metaKey: true })).toBe("commit.local");
      }],
      ["xterm 的输入区被当作文本输入：字符、方向键、Ctrl+C 与输入法不会翻成背景快捷键", () => {
        const terminal = document.createElement("div");
        terminal.className = "xterm";
        const helper = document.createElement("textarea");
        helper.className = "xterm-helper-textarea";
        terminal.appendChild(helper);
        document.body.appendChild(terminal);
        try {
          expect(isTextEntry(helper)).toBe(true);
          // IME 组合期间事件目标可能是终端容器本身。
          expect(isTextEntry(terminal)).toBe(true);
          expect(isTextEntry(document.body)).toBe(false);
        } finally {
          terminal.remove();
        }
      }],
      ["新快捷键不覆盖原有的文件、改动块与聚焦搜索组合", () => {
        expect(shortcutCommand({ key: "p", ctrlKey: true })).toBe("files.quickOpen");
        expect(shortcutCommand({ key: "ArrowLeft", ctrlKey: true, shiftKey: true })).toBe("file.back");
        expect(shortcutCommand({ key: "ArrowRight", metaKey: true, shiftKey: true })).toBe("file.forward");
        // 原有组合原样保留。
        expect(shortcutCommand({ key: "ArrowLeft", altKey: true })).toBe("file.prev");
        expect(shortcutCommand({ key: "ArrowUp", altKey: true })).toBe("diff.hunk.prev");
        expect(shortcutCommand({ key: "f", ctrlKey: true })).toBe("view.find");
        // 未登记的 ⌘⇧ 组合仍不匹配。
        expect(shortcutCommand({ key: "k", metaKey: true, shiftKey: true })).toBeNull();
        // 未审阅队列占用 Alt+Shift+←/→ 与 Alt+M；⌘/Ctrl+Alt 组合仍然不匹配。
        expect(shortcutCommand({ key: "ArrowLeft", altKey: true, shiftKey: true })).toBe("review.prev");
        expect(shortcutCommand({ key: "ArrowRight", altKey: true, shiftKey: true })).toBe("review.next");
        expect(shortcutCommand({ key: "m", altKey: true })).toBe("review.toggle");
        expect(shortcutCommand({ key: "ArrowRight", altKey: true, ctrlKey: true })).toBeNull();
        // macOS 的 ⌥ 是字符修饰键：⌥+M 的 key 是「µ」，物理键 code 仍是 KeyM。
        // 只按 key 匹配会让标记快捷键在 Mac 上静默失效，所以 code 是兜底。
        expect(shortcutCommand({ key: "µ", code: "KeyM", altKey: true })).toBe("review.toggle");
        expect(shortcutCommand({ key: "m", code: "KeyM", altKey: true })).toBe("review.toggle");
        // 兜底只认字母键：数字与方向键仍按原来的键名走，不凭空造出命令。
        expect(shortcutCommand({ key: "µ", code: "Digit1", altKey: true })).toBeNull();
        expect(shortcutCommand({ key: "µ", code: "KeyM", altKey: true, ctrlKey: true })).toBeNull();
        expect(shortcutCommand({ key: "ArrowLeft", code: "ArrowLeft", altKey: true })).toBe("file.prev");
      }],
      ["打开仓库后，搜索与提交快捷键在编辑时让路，离开输入框后恢复", async () => {
        const menu = new Map<string, () => void>();
        mocks.listenEvent.mockImplementation(async (name: string, handler: () => void) => {
          if (name === "menu-search" || name === "menu-commit") menu.set(name, handler);
          return () => {};
        });
        render(App);
        await fireEvent.click(await screen.findByText(webPath));
        const draft = await screen.findByRole("textbox", { name: "提交说明草稿" });
        await waitFor(() => expect(menu.get("menu-search")).toBeTypeOf("function"));
        expect(menu.get("menu-commit")).toBeTypeOf("function");

        const field = document.createElement("input");
        document.body.append(field);
        for (const entry of [draft, field]) {
          entry.focus();
          for (const name of ["a", "c", "x", "v", "z", "k"]) {
            const event = key(entry, name, { ctrl: true });
            expect(event.defaultPrevented, `${entry.tagName} ${name}`).toBe(false);
          }
          for (const mods of [{ ctrl: true }, { meta: true }]) {
            expect(key(entry, "Enter", mods).defaultPrevented, entry.tagName).toBe(false);
          }
          menu.get("menu-search")!();
          menu.get("menu-commit")!();
          expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull();
          expect(screen.queryByRole("alert")).toBeNull();
          expect(mocks.commitChanges).not.toHaveBeenCalled();
        }

        field.remove();
        const repo = screen.getByRole("button", { name: "当前仓库 kite-web" });
        repo.focus();
        menu.get("menu-commit")!();
        expect((await screen.findByRole("alert")).textContent).toContain("请先填写提交摘要。");
        expect(mocks.commitChanges).not.toHaveBeenCalled();

        expect(key(repo, "k", { ctrl: true }).defaultPrevented).toBe(true);
        const palette = await screen.findByRole("dialog", { name: "命令面板" });
        await fireEvent.keyDown(palette, { key: "Escape" });
        await waitFor(() => expect(palette.isConnected).toBe(false));
        repo.focus();
        menu.get("menu-search")!();
        expect(await screen.findByRole("dialog", { name: "命令面板" })).toBeTruthy();
      }],
    ]);
  }, 4 * STEP_TIMEOUT);
});
