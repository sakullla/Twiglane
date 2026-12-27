import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import CommandPalette from "../src/lib/components/CommandPalette.svelte";
import RepoSwitcher from "../src/lib/components/RepoSwitcher.svelte";
import { api } from "../src/lib/api";
import type { RecentRepo } from "../src/lib/types";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

// 命令面板把执行过的命令记进「最近使用」：每个用例从空记录开始，不受上一个用例的执行顺序影响。
beforeEach(() => globalThis.localStorage?.removeItem("twiglane.paletteRecent"));

const many: RecentRepo[] = Array.from({ length: 500 }, (_, index) => {
  const name = index === 300 || index === 450 ? "demo" : `repo-${index}`;
  return { name, path: `/work/group-${index}/${name}`, openedAtMs: index };
});

function props(overrides: Record<string, unknown> = {}) {
  const anchor = document.createElement("button");
  document.body.append(anchor);
  return {
    anchor,
    repos: many,
    currentPath: many[0].path,
    blockedReason: null,
    actionReason: null,
    onSelect: vi.fn(),
    onForget: () => {},
    onCopyPath: () => {},
    onContextMenu: vi.fn(),
    onCommand: () => {},
    onClose: () => {},
    ...overrides,
  };
}

const input = () => within(screen.getByRole("dialog", { name: "切换仓库" })).getByRole("combobox") as HTMLInputElement;

const commands = [
  { id: "view.changes", group: "视图", title: "切换到改动", shortcut: "Ctrl+1", run: vi.fn() },
  { id: "view.history", group: "视图", title: "切换到提交历史", shortcut: "Ctrl+2", run: vi.fn() },
  {
    id: "commit",
    group: "提交",
    title: "提交到本地",
    shortcut: "Ctrl+Enter",
    enabled: false,
    reason: "暂存区为空",
    run: vi.fn(),
  },
];

describe("大量最近仓库", () => {
  it("命令面板与仓库切换器不误执行：重排、组字、禁用项和旧读取", async () => {
    await runSteps([
      ["关闭弹层时正在读取的一批 HEAD 返回后，不再调度后续批次", async () => {
        let finish!: () => void;
        const heads = vi.spyOn(api, "repoHeads").mockImplementation(() => new Promise((resolve) => {
          finish = () => resolve([]);
        }));
        try {
          const view = render(RepoSwitcher, { props: props() as never });
          expect(heads.mock.calls[0][0].length).toBeLessThan(many.length);
          view.unmount();
          finish();
          await tick();
          expect(heads).toHaveBeenCalledTimes(1);
        } finally {
          heads.mockRestore();
        }
      }],
      ["连续输入后立刻回车：用输入框里的关键词筛选并切到第一个匹配", async () => {
        const onSelect = vi.fn();
        render(RepoSwitcher, { props: props({ onSelect }) as never });
        await fireEvent.input(input(), { target: { value: "group-44" } });
        await fireEvent.input(input(), { target: { value: "group-449" } });
        await fireEvent.keyDown(input(), { key: "Enter" });
        expect(onSelect).toHaveBeenCalledWith(many[449].path);
      }],
      ["后台命令重排按标识保持焦点，已消失的命令不会被另一条命令替换执行", async () => {
        const a = { ...commands[0], run: vi.fn() };
        const b = { ...commands[1], run: vi.fn() };
        const after = { ...a, id: "sync.push", title: "推送", run: vi.fn() };
        const view = render(CommandPalette, { props: { open: true, commands: [a, b], onClose: vi.fn() } });
        const input = screen.getByRole("combobox");
        await fireEvent.keyDown(input, { key: "ArrowDown" });
        await view.rerender({ commands: [after, a, b] });
        expect(screen.getByRole("option", { selected: true }).textContent).toContain(b.title);
        expect(input.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[2].id);
        await view.rerender({ commands: [after, a] });
        expect(screen.queryByRole("option", { selected: true })).toBeNull();
        expect(input.getAttribute("aria-activedescendant")).toBeNull();
        await fireEvent.keyDown(input, { key: "Enter" });
        expect(after.run).not.toHaveBeenCalled();
        expect(a.run).not.toHaveBeenCalled();
        await fireEvent.keyDown(input, { key: "ArrowUp" });
        await fireEvent.keyDown(input, { key: "Enter" });
        expect(a.run).toHaveBeenCalledTimes(1);
      }],
      ["输入法选词、按键重复和静止鼠标不会误触发或改变选择", async () => {
        const onClose = vi.fn();
        const runs = [vi.fn(), vi.fn()];
        render(CommandPalette, { props: { open: true, onClose, commands: commands.slice(0, 2).map((item, i) => ({ ...item, run: runs[i] })) } });
        const input = screen.getByRole("combobox");
        await fireEvent.compositionStart(input);
        for (const key of ["ArrowDown", "Enter", "Escape"]) await fireEvent.keyDown(input, { key });
        await fireEvent.compositionEnd(input);
        await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
        await fireEvent.keyDown(input, { key: "Enter", repeat: true });
        await fireEvent.mouseEnter(screen.getAllByRole("option")[1]);
        expect(screen.getByRole("option", { selected: true })).toBe(screen.getAllByRole("option")[0]);
        expect(onClose).not.toHaveBeenCalled();
        expect(runs[0]).not.toHaveBeenCalled();
        expect(runs[1]).not.toHaveBeenCalled();
        await fireEvent.keyDown(input, { key: "End", ctrlKey: true });
        await fireEvent.keyDown(input, { key: "Enter" });
        expect(runs[1]).toHaveBeenCalledTimes(1);
      }],
      ["不可用动作就地说明原因且不执行", async () => {
        const run = vi.fn();
        render(CommandPalette, {
          props: { open: true, onClose: () => {}, commands: [{ ...commands[2], run }] } as never,
        });
        const option = screen.getByRole("option", { name: /提交到本地/ });
        expect(option.getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText("暂存区为空")).toBeTruthy();
        await fireEvent.click(option);
        expect(run).not.toHaveBeenCalled();
      }],
    ]);
  }, 5 * STEP_TIMEOUT);
});
