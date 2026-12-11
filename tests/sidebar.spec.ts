import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import CommandPalette from "../src/lib/components/CommandPalette.svelte";
import MergeBanner from "../src/lib/components/MergeBanner.svelte";
import RepoSwitcher from "../src/lib/components/RepoSwitcher.svelte";
import StatusBar from "../src/lib/components/StatusBar.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";
import ViewSwitcher from "../src/lib/components/ViewSwitcher.svelte";
import Welcome from "../src/lib/components/Welcome.svelte";
import { api } from "../src/lib/api";
import { rowOffsets, rowWindow } from "../src/lib/recent";
import type { RecentRepo, RepoSummary, Theme } from "../src/lib/types";

const repos: RecentRepo[] = [
  { name: "demo", path: "/work/alpha/demo", openedAtMs: 2 },
  { name: "demo", path: "/work/beta/demo", openedAtMs: 1 },
];

const repo: RepoSummary = { name: "demo", path: "/work/alpha/demo" };


// 命令面板把执行过的命令记进「最近使用」：每个用例从空记录开始，不受上一个用例的执行顺序影响。
beforeEach(() => globalThis.localStorage?.removeItem("twiglane.paletteRecent"));

describe("仓库弹层", () => {
  function repoProps(overrides: Record<string, unknown> = {}) {
    const anchor = document.createElement("button");
    document.body.append(anchor);
    return {
      anchor,
      repos,
      currentPath: repos[0].path,
      blockedReason: null,
      actionReason: null,
      onSelect: () => {},
      onForget: () => {},
      onCopyPath: () => {},
      onContextMenu: () => {},
      onCommand: () => {},
      onClose: () => {},
      ...overrides,
    };
  }

  it("同时展示同名仓库的完整路径，差异段单独标出", () => {
    render(RepoSwitcher, { props: repoProps() as never });
    expect(screen.getAllByText("demo")).toHaveLength(2);
    const rows = [...document.querySelectorAll(".repo-path-full")];
    expect(rows.map((node) => node.textContent)).toEqual(["/work/alpha/demo", "/work/beta/demo"]);
    expect(rows.map((node) => node.querySelector(".path-diverge")?.textContent)).toEqual(["alpha", "beta"]);
  });

  it("搜索框只过滤最近仓库，框内不挂 Ctrl/⌘K 键帽", () => {
    render(RepoSwitcher, { props: repoProps() as never });
    const dialog = screen.getByRole("dialog", { name: "切换仓库" });
    const input = within(dialog).getByRole("combobox") as HTMLInputElement;
    expect(input.placeholder).toContain("仓库");
    expect(input.placeholder).not.toMatch(/命令|Ctrl|⌘/);
    expect(dialog.querySelector("kbd")).toBeNull();
  });

  it("打开、克隆、新建入口都在弹层底部，取代 rail 的添加仓库菜单", async () => {
    const onCommand = vi.fn();
    render(RepoSwitcher, { props: repoProps({ onCommand }) as never });
    for (const [name, id] of [["打开本地仓库", "repo.add"], ["克隆远程仓库", "repo.clone"], ["新建仓库", "repo.create"]]) {
      await fireEvent.click(screen.getByRole("button", { name }));
      expect(onCommand).toHaveBeenLastCalledWith(id);
    }
  });
});

describe("大量最近仓库", () => {
  /** RepoSwitcher 的固定行高（分组是单工作区组，没有分组头）。 */
  const ROW = 52;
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

  const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  const active = () => document.querySelector<HTMLElement>(".switcher-option.active");
  const input = () => within(screen.getByRole("dialog", { name: "切换仓库" })).getByRole("combobox") as HTMLInputElement;

  it("行窗口：只覆盖视口和上下余量，首尾不越界", () => {
    const offsets = rowOffsets(Array.from({ length: 100 }, () => 40));
    expect(offsets[100]).toBe(4000);
    expect(rowWindow(offsets, 0, 400, 2)).toEqual({ start: 0, end: 12 });
    expect(rowWindow(offsets, 2000, 400, 2)).toEqual({ start: 48, end: 62 });
    expect(rowWindow(offsets, 3900, 400, 2)).toEqual({ start: 95, end: 100 });
    expect(rowWindow(rowOffsets([]), 0, 400, 2)).toEqual({ start: 0, end: 0 });
    expect(rowWindow(rowOffsets([10, 100, 10]), 50, 10, 0), "高度不同也落在对的行").toEqual({ start: 1, end: 2 });
  });

  it("500 个仓库只渲染视口附近的行，内容轨道按全量撑高", () => {
    render(RepoSwitcher, { props: props() as never });
    expect(options().length).toBeLessThan(30);
    expect(parseInt((document.querySelector(".switcher-space") as HTMLElement).style.height, 10)).toBeGreaterThan(500 * 30);
    expect(options()[0].getAttribute("aria-setsize")).toBe("500");
  });

  it("一万个仓库分批读 HEAD，能按最后一项的分支切换，状态总览的请求仍有上限", async () => {
    const repos = Array.from({ length: 10_000 }, (_, i) => ({
      name: `suite-${i}`, path: `/stress/suite-${i}`, openedAtMs: 0,
    }));
    const last = repos[repos.length - 1];
    const heads = vi.spyOn(api, "repoHeads").mockImplementation(async (paths) => paths.map((path) => ({
      path, branch: path === last.path ? "needle-at-end" : "main", detached: null,
      missing: false, worktree: false, mainPath: null,
    })));
    const overview = vi.spyOn(api, "worktreeOverview").mockResolvedValue({ items: [], checkedAtMs: 1 });
    try {
      const onSelect = vi.fn();
      render(RepoSwitcher, { props: props({ repos, onSelect }) as never });
      expect(options().length).toBeLessThan(30);
      expect(options()[0].getAttribute("aria-setsize")).toBe("10000");
      await fireEvent.input(input(), { target: { value: "needle-at-end" } });
      await waitFor(() => expect(options()[0]?.dataset.worktreePath).toBe(last.path));
      const batches = heads.mock.calls.map(([paths]) => paths);
      expect(batches.every((paths) => paths.length <= 600)).toBe(true);
      expect(batches.flat()).toEqual(repos.map((repo) => repo.path));
      expect(overview.mock.calls.map(([paths]) => paths.length)).toEqual([600]);
      await fireEvent.keyDown(input(), { key: "Enter" });
      expect(onSelect).toHaveBeenCalledWith(last.path);
    } finally {
      heads.mockRestore();
      overview.mockRestore();
    }
  });

  it("关闭弹层时正在读取的一批 HEAD 返回后，不再调度后续批次", async () => {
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
  });

  it("滚动后渲染窗口跟着走，定位按全量下标", async () => {
    render(RepoSwitcher, { props: props() as never });
    const list = document.querySelector(".popover-list") as HTMLElement;
    list.scrollTop = ROW * 200;
    await fireEvent.scroll(list);
    const indexes = options().map((option) => Number(option.dataset.index));
    expect(indexes).toContain(200);
    expect(indexes.filter((index) => index > 1).every((index) => index > 150 && index < 240)).toBe(true);
    const row = options().find((option) => option.dataset.index === "200")?.parentElement as HTMLElement;
    expect(row.style.top).toBe(`${ROW * 200}px`);
  });

  it("过滤对全量生效，不区分大小写，能搜路径片段", async () => {
    render(RepoSwitcher, { props: props() as never });
    await fireEvent.input(input(), { target: { value: "GROUP-449" } });
    // 500 个仓库时搜索有一拍防抖：连续击键只筛一次。
    await waitFor(() => expect(options()).toHaveLength(1));
    expect(options()[0].textContent).toContain("repo-449");
    expect(options()[0].dataset.index).toBe("0");
  });

  it("换关键词时滚动回到顶部", async () => {
    render(RepoSwitcher, { props: props() as never });
    const list = document.querySelector(".popover-list") as HTMLElement;
    list.scrollTop = 4000;
    await fireEvent.scroll(list);
    await fireEvent.input(input(), { target: { value: "repo-1" } });
    await waitFor(() => expect(list.scrollTop).toBe(0));
    expect(options().some((option) => option.dataset.index === "0")).toBe(true);
  });

  it("方向键能走到窗口外的行，回车切换；反向绕到最后一个", async () => {
    const onSelect = vi.fn();
    render(RepoSwitcher, { props: props({ onSelect }) as never });
    for (let step = 0; step < 60; step += 1) await fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(active()?.textContent).toContain("repo-61");
    expect(active()?.getAttribute("aria-posinset")).toBe("62");
    expect(input().getAttribute("aria-activedescendant")).toBe(active()?.id);
    await fireEvent.keyDown(input(), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(many[61].path);
  });

  it("首项按向上绕到最后一个仓库，当前项不在窗口里也有节点", async () => {
    render(RepoSwitcher, { props: props({ currentPath: null }) as never });
    await fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(active()?.dataset.index).toBe("499");
    expect(document.getElementById(input().getAttribute("aria-activedescendant") as string)).toBe(active());
  });

  it("滚走之后当前项仍有节点，菜单键落在它身上", async () => {
    const onContextMenu = vi.fn();
    render(RepoSwitcher, { props: props({ onContextMenu }) as never });
    const list = document.querySelector(".popover-list") as HTMLElement;
    list.scrollTop = ROW * 300;
    await fireEvent.scroll(list);
    await fireEvent.keyDown(input(), { key: "F10", shiftKey: true });
    expect(onContextMenu).toHaveBeenCalledWith(many[1], expect.anything(), null);
  });

  it("窗口里的行右键给到对应仓库，同名行显示完整路径", async () => {
    const onContextMenu = vi.fn();
    render(RepoSwitcher, { props: props({ onContextMenu }) as never });
    const list = document.querySelector(".popover-list") as HTMLElement;
    list.scrollTop = ROW * 300;
    await fireEvent.scroll(list);
    const row = options().find((option) => option.dataset.index === "300") as HTMLElement;
    expect(row.querySelector(".repo-path-full")?.textContent).toBe(many[300].path);
    expect(options().find((option) => option.dataset.index === "301")?.querySelector(".repo-path")).toBeTruthy();
    await fireEvent.contextMenu(row, { clientX: 5, clientY: 6 });
    expect(onContextMenu).toHaveBeenCalledWith(many[300], { x: 5, y: 6 }, null);
    expect(active()?.dataset.index).toBe("300");
  });

  it("固定行高：阻塞出现或解除时行位置不变，视口顶部的行不跳", async () => {
    const view = render(RepoSwitcher, { props: props({ blockedReason: "操作进行中" }) as never });
    const list = document.querySelector(".popover-list") as HTMLElement;
    list.scrollTop = ROW * 300 + 10;
    await fireEvent.scroll(list);
    const top = () => (options().find((option) => option.dataset.index === "300")?.parentElement as HTMLElement).style.top;
    expect(top()).toBe(`${ROW * 300}px`);
    await view.rerender({ blockedReason: null });
    await tick();
    expect(list.scrollTop, "第 300 行留在视口顶，行内偏移不变").toBe(ROW * 300 + 10);
    expect(top()).toBe(`${ROW * 300}px`);
    await view.rerender({ blockedReason: "又忙了" });
    await tick();
    expect(top()).toBe(`${ROW * 300}px`);
  });

  it("连续输入后立刻回车：用输入框里的关键词筛选并切到第一个匹配", async () => {
    const onSelect = vi.fn();
    render(RepoSwitcher, { props: props({ onSelect }) as never });
    await fireEvent.input(input(), { target: { value: "group-44" } });
    await fireEvent.input(input(), { target: { value: "group-449" } });
    await fireEvent.keyDown(input(), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(many[449].path);
  });

  it("行上只留紧凑徽标，完整状态句给读屏；不再显示「状态读取于 / 不会自动 fetch」的说明行", () => {
    render(RepoSwitcher, { props: props() as never });
    expect(document.body.textContent).not.toContain("总览不会自动 fetch 远程");
    const row = options()[1];
    expect(row.querySelector(".rs-path")).toBeTruthy();
    expect(row.querySelector(".sr-only")?.textContent).toContain("状态未读取");
  });

  it("从列表移除后当前项留在原位，不甩回开头", async () => {
    const view = render(RepoSwitcher, { props: props() as never });
    for (let step = 0; step < 40; step += 1) await fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(active()?.dataset.index).toBe("41");
    await view.rerender({ repos: many.filter((_, index) => index !== 41) });
    expect(active()?.dataset.index).toBe("41");
    expect(active()?.textContent).toContain("repo-42");
    await view.rerender({ repos: many.slice(0, 3) });
    expect(active()?.dataset.index).toBe("2");
  });

  it("禁止切换时原因只在列表顶部说一次，行不重复、行高不变", () => {
    render(RepoSwitcher, { props: props({ blockedReason: "操作进行中" }) as never });
    const row = options().find((option) => option.dataset.index === "2") as HTMLElement;
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.getAttribute("title")).toBe("操作进行中");
    expect(row.textContent).not.toContain("操作进行中");
    expect(document.querySelector("[data-switch-blocked]")?.textContent).toContain("操作进行中");
    expect((row.parentElement as HTMLElement).style.top).toBe(`${ROW * 2}px`);
  });

  it("远程操作期间可以切换，并提前说明切换会先停止它", () => {
    render(RepoSwitcher, { props: props({ switchNote: "正在进行远程操作；切到其他仓库会先停止它" }) as never });
    const row = options().find((option) => option.dataset.index === "2") as HTMLElement;
    expect(row.getAttribute("aria-disabled")).toBeNull();
    expect(document.querySelector("[data-switch-note]")?.textContent).toContain("先停止它");
  });
});

describe("视图切换", () => {
  it("展示改动数量，按改动、历史、文件排列并标出当前视图；没有独立的任务项", async () => {
    const onView = vi.fn();
    const { container } = render(ViewSwitcher, { props: { view: "changes", changeCount: 8, onView } });
    const nav = screen.getByRole("navigation", { name: "视图" });
    // 顺序就是数字快捷键的顺序：改动 1、历史 2、文件 3。cliora 任务范围在历史里，不占切换位。
    expect([...nav.querySelectorAll("button")].map((item) => item.getAttribute("aria-label"))).toEqual(["改动 8", "提交历史", "文件"]);
    expect(screen.getByRole("button", { name: /^改动 8/ }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "提交历史" }).getAttribute("title")).toContain("+2");
    expect(screen.getByRole("button", { name: "文件" }).getAttribute("title")).toContain("+3");
    expect(container.querySelector(".count")?.textContent).toBe("8");
    await fireEvent.click(screen.getByRole("button", { name: /^提交历史/ }));
    expect(onView).toHaveBeenCalledWith("history");
    await fireEvent.click(screen.getByRole("button", { name: /^文件/ }));
    expect(onView).toHaveBeenCalledWith("files");
  });

  it("设置里开启标签视图后，「标签」紧跟文件出现（Mod+5）", async () => {
    const onView = vi.fn();
    render(ViewSwitcher, { props: { view: "changes", showTags: true, review: { comments: 0, tone: "ok" }, onView } });
    const nav = screen.getByRole("navigation", { name: "视图" });
    expect([...nav.querySelectorAll("button")].map((item) => item.dataset.view)).toEqual(["changes", "history", "files", "tags", "review"]);
    const tags = screen.getByRole("button", { name: "标签" });
    expect(tags.getAttribute("title")).toContain("+5");
    await fireEvent.click(tags);
    expect(onView).toHaveBeenCalledWith("tags");
  });

  it("有审查目标时出现第四项「审查」（Mod+4），历史项不再承载任务入口", async () => {
    const onView = vi.fn();
    const { container } = render(ViewSwitcher, { props: { view: "changes", review: { comments: 2, tone: "ok" }, onView } });
    const nav = screen.getByRole("navigation", { name: "视图" });
    expect([...nav.querySelectorAll("button")].map((item) => item.dataset.view)).toEqual(["changes", "history", "files", "review"]);
    const review = screen.getByRole("button", { name: "审查（2 条意见）" });
    expect(review.getAttribute("title")).toContain("+4");
    expect(review.querySelector(".count")?.textContent).toBe("2");
    // 历史项恢复为普通的提交历史，没有任务提示点。
    expect(screen.getByRole("button", { name: "提交历史" })).toBeTruthy();
    expect(container.querySelector(".view-task-dot")).toBeNull();
    await fireEvent.click(review);
    expect(onView).toHaveBeenCalledWith("review");
  });

  it("审查来源需要处理时不只靠颜色：名称、提示与图标都说明", () => {
    const { container } = render(ViewSwitcher, { props: { view: "review", review: { comments: 0, tone: "warn" }, onView: () => {} } });
    const review = screen.getByRole("button", { name: "审查（需要处理）" });
    expect(review.getAttribute("aria-current")).toBe("page");
    expect(review.getAttribute("title")).toContain("来源需要处理");
    expect(container.querySelector('.view-review-dot[data-tone="warn"] svg')).toBeTruthy();
  });

  it("普通独立仓库（没有审查目标）不显示审查项", () => {
    render(ViewSwitcher, { props: { view: "changes", onView: () => {} } });
    expect(screen.queryByRole("button", { name: /^审查/ })).toBeNull();
  });

  it("名称和快捷键由标签与提示承载，没有改动时不显示 0", () => {
    const { container } = render(ViewSwitcher, { props: { view: "history", changeCount: 0, onView: () => {} } });
    expect(container.querySelector(".count")).toBeNull();
    const history = screen.getByRole("button", { name: "提交历史" });
    expect(history.getAttribute("aria-current")).toBe("page");
    expect(history.getAttribute("title")).toContain("提交历史");
    expect(history.getAttribute("title")).toContain("+2");
  });
});

describe("合并提示", () => {
  const props = (overrides: Record<string, unknown> = {}) => ({ conflictCount: 0, mergeInProgress: false, onOpen: () => {}, ...overrides });

  it("没有合并也没有冲突时不渲染", () => {
    const { container } = render(MergeBanner, { props: props() });
    expect(container.querySelector("[data-merge-banner]")).toBeNull();
  });

  it("冲突清零但合并仍在进行时提示不消失，点击打开合并，不切换主视图", async () => {
    const onOpen = vi.fn();
    const { container } = render(MergeBanner, { props: props({ mergeInProgress: true, onOpen }) });
    const banner = container.querySelector<HTMLElement>("[data-merge-banner]");
    expect(banner?.textContent).toContain("可以完成合并");
    expect(banner?.getAttribute("aria-label")).toContain("合并进行中");
    expect(banner?.textContent, "冲突数为 0 时不出现计数").not.toMatch(/\d/);
    await fireEvent.click(banner!);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("冲突数与进行中同时成立时两种信息都在", () => {
    const { container } = render(MergeBanner, { props: props({ conflictCount: 2, mergeInProgress: true }) });
    const banner = container.querySelector<HTMLElement>("[data-merge-banner]");
    expect(banner?.textContent).toContain("2 个冲突待处理");
    expect(banner?.getAttribute("aria-label")).toContain("合并进行中");
  });

  it("可以中止时提示旁边给出「中止」，点击只请求中止、不打开合并；不可中止时不出现", async () => {
    const onOpen = vi.fn();
    const onAbort = vi.fn();
    const { container, rerender } = render(MergeBanner, { props: props({ mergeInProgress: true, canAbort: true, onOpen, onAbort }) });
    const abort = container.querySelector<HTMLButtonElement>("[data-merge-abort]");
    expect(abort?.getAttribute("aria-label")).toBe("中止合并");
    await fireEvent.click(abort!);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
    await rerender(props({ mergeInProgress: true, canAbort: true, abortBlocked: true, onOpen, onAbort }));
    expect(container.querySelector<HTMLButtonElement>("[data-merge-abort]")?.disabled).toBe(true);
    await rerender(props({ conflictCount: 1, canAbort: false, onOpen, onAbort }));
    expect(container.querySelector("[data-merge-abort]")).toBeNull();
  });

  it("只有冲突、没有进行中的合并时（例如恢复临时保存），不声称合并进行中", () => {
    const { container } = render(MergeBanner, { props: props({ conflictCount: 1 }) });
    const banner = container.querySelector<HTMLElement>("[data-merge-banner]");
    expect(banner?.textContent).toContain("1 个冲突待处理");
    expect(banner?.getAttribute("aria-label")).not.toContain("合并进行中");
  });
});

describe("自绘标题栏", () => {
  function titleProps(overrides: Record<string, unknown> = {}) {
    return {
      repo,
      branch: "main",
      theme: "dark" as Theme,
      onPalette: () => {},
      onRepo: () => {},
      onBranch: () => {},
      onFetch: () => {},
      onPull: () => {},
      onPush: () => {},
      onRemote: () => {},
      onTheme: () => {},
      onSettings: () => {},
      ...overrides,
    };
  }

  it("没有打开仓库时不显示分支和同步，但保留命令面板直达入口", () => {
    const { container } = render(TitleBar, { props: titleProps({ repo: null, branch: null }) as never });
    expect(container.querySelector(".branch-pill")).toBeNull();
    expect(container.querySelector(".titlebar-palette")).toBeTruthy();
    expect(container.querySelectorAll("[data-titlebar-control]")).toHaveLength(4);
  });

  it("命令面板过滤后游标归零，回车执行第一条匹配", async () => {
    const run = vi.fn();
    const skip = vi.fn();
    render(CommandPalette, {
      props: {
        open: true,
        onClose: () => {},
        commands: [
          { id: "a", title: "甲", group: "组", run: skip },
          { id: "b", title: "乙", group: "组", run: skip },
          { id: "c", title: "丙命令", group: "组", run },
        ],
      } as never,
    });
    const input = screen.getByRole("combobox");
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    await fireEvent.input(input, { target: { value: "丙" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(skip).not.toHaveBeenCalled();
  });

  it("常驻交互项恰好 9 个（仓库/分支｜命令搜索｜获取/拉取/推送/更多同步｜主题｜设置），且不含刷新、发布分支、只关联上游、远程管理", async () => {
    const onPalette = vi.fn();
    const { container } = render(TitleBar, { props: titleProps({ onPalette }) as never });
    const controls = [...container.querySelectorAll("[data-titlebar-control]")];
    expect(controls).toHaveLength(9);
    // 下拉未打开时，标题栏里的应用可交互元素也只有这 9 个（获取/拉取/推送平铺，扩展项收在更多同步菜单）；
    // 自绘窗口按钮属于窗口装饰，不算应用交互项。
    const appButtons = [...container.querySelectorAll("button")].filter(
      (item) => item.closest(".titlebar-window-controls") === null,
    );
    expect(appButtons).toHaveLength(9);
    const text = controls.map((item) => `${item.getAttribute("aria-label")} ${item.textContent}`).join(" ");
    expect(text).not.toContain("品牌");
    expect(text).toContain("当前仓库");
    expect(text).toContain("当前分支");
    expect(text).toContain("命令面板");
    expect(text).toContain("获取");
    expect(text).toContain("拉取");
    expect(text).toContain("推送");
    expect(text).toContain("更多同步");
    expect(text).toContain("主题");
    expect(text).toContain("设置");
    expect(text).not.toContain("刷新");
    expect(text).not.toContain("发布分支");
    expect(text).not.toContain("只关联上游");
    expect(text).not.toContain("远程管理");
    await fireEvent.click(screen.getByRole("button", { name: "命令面板" }));
    expect(onPalette).toHaveBeenCalledTimes(1);
  });

  it("品牌只是标识：不是按钮、不可聚焦，点击不打开命令面板；搜索框仍是命令面板入口", async () => {
    const onPalette = vi.fn();
    const { container } = render(TitleBar, { props: titleProps({ onPalette }) as never });
    const brand = container.querySelector<HTMLElement>(".titlebar-brand")!;
    expect(brand).toBeTruthy();
    expect(brand.tagName).not.toBe("BUTTON");
    expect(brand.closest("button")).toBeNull();
    expect(brand.hasAttribute("data-titlebar-control")).toBe(false);
    expect(brand.querySelector("button, [tabindex]")).toBeNull();
    expect(brand.hasAttribute("data-tauri-drag-region"), "品牌位仍属于窗口拖拽区").toBe(true);
    await fireEvent.click(brand);
    await fireEvent.click(brand.querySelector(".brand-logo")!);
    expect(onPalette).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "命令面板" }));
    expect(onPalette).toHaveBeenCalledTimes(1);
  });

  it("同步组直接平铺获取、拉取、推送按钮，点击直达回调且更多同步菜单不再重复列举三项", async () => {
    const onFetch = vi.fn();
    const onPull = vi.fn();
    const onPush = vi.fn();
    render(TitleBar, { props: titleProps({ ahead: 2, behind: 1, onFetch, onPull, onPush }) as never });
    const group = screen.getByRole("group", { name: "同步" });
    const fetchBtn = within(group).getByRole("button", { name: /^获取更新/ });
    const pullBtn = within(group).getByRole("button", { name: /^拉取 1 个提交/ });
    const pushBtn = within(group).getByRole("button", { name: /^推送 2 个提交/ });
    expect(pullBtn.getAttribute("title")).toContain("分叉");
    await fireEvent.click(fetchBtn);
    await fireEvent.click(pullBtn);
    await fireEvent.click(pushBtn);
    expect(onFetch).toHaveBeenCalledTimes(1);
    expect(onPull).toHaveBeenCalledTimes(1);
    expect(onPush).toHaveBeenCalledTimes(1);

    const more = screen.getByRole("button", { name: "更多同步 领先 2，落后 1，未核对远程" });
    await fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "更多同步" });
    expect(within(menu).queryByRole("menuitem", { name: /获取更新/ })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /^拉取/ })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /^推送 \d/ })).toBeNull();
    expect(menu.querySelector("[data-sync-menu-status]")?.textContent).toContain("领先 2，落后 1");
    expect(within(menu).getByRole("menuitem", { name: /^远程/ })).toBeTruthy();
  });

  it("纯图标同步按钮用单箭头计数区分待推送与待拉取，未核对/过期的远程状态以角标点与无障碍提示呈现", () => {
    const pending = render(TitleBar, { props: titleProps({ ahead: 2, behind: 1 }) as never });
    const push = pending.container.querySelector('[data-sync-action="push"] [data-sync-count="push"]');
    const pull = pending.container.querySelector('[data-sync-action="pull"] [data-sync-count="pull"]');
    expect(push?.textContent?.trim(), "待推送带向上箭头").toBe("2");
    expect(push?.querySelector(".icon"), "方向是图标，不只是两个数字").toBeTruthy();
    expect(pull?.textContent?.trim()).toBe("1");
    expect(pull?.querySelector(".icon")).toBeTruthy();
    expect(pending.container.querySelector('[data-sync-action="fetch"]')?.textContent?.trim(), "纯图标获取按钮不渲染常驻文字").toBe("");
    const offMarker = pending.container.querySelector('[data-sync-action="more"] [data-sync-remote="off"]');
    expect(offMarker, "未核对远程在更多同步按钮上显示角标点").toBeTruthy();
    expect(offMarker?.textContent?.trim(), "顶栏不再渲染生硬的「未核」文字").toBe("");
    expect(offMarker?.getAttribute("title")).toContain("未核对");
    pending.unmount();

    const stale = render(TitleBar, {
      props: titleProps({ ahead: 2, behind: 1, remoteState: "stale", remoteCheckedAtMs: Date.UTC(2026, 10, 8, 1, 2) }) as never,
    });
    const marker = stale.container.querySelector('[data-sync-remote="stale"]');
    expect(marker, "过期态显示警告角标点").toBeTruthy();
    expect(marker?.textContent?.trim(), "顶栏不再渲染「过期」文字").toBe("");
    expect(marker?.getAttribute("title"), "过期要说清上次检查时间").toContain("上次检查");
    const button = screen.getByRole("button", { name: /^更多同步/ });
    expect(button.getAttribute("aria-label")).toContain("远程状态已过期");
    expect(button.getAttribute("title")).toContain("计数不代表最新");
    stale.unmount();

    const live = render(TitleBar, {
      props: titleProps({ ahead: 0, behind: 0, remoteState: "live", remoteCheckedAtMs: Date.UTC(2026, 10, 8, 1, 2) }) as never,
    });
    expect(live.container.querySelector("[data-sync-remote]"), "刚核对过就不再挂远程状态点").toBeNull();
    const liveMore = screen.getByRole("button", { name: /^更多同步/ });
    expect(liveMore.getAttribute("aria-label")).toContain("已于");
    expect(liveMore.textContent?.trim(), "正常态扩展触发器只留紧凑下拉箭头，不占冗余文字宽度").toBe("");
    expect(live.container.querySelector('[data-sync-action="push"]')?.textContent?.trim(), "无待推送时保持纯图标").toBe("");
    expect(live.container.querySelector('[data-sync-action="pull"]')?.textContent?.trim(), "无待拉取时保持纯图标").toBe("");
    expect(live.container.querySelector('[data-sync-action="push"]')?.classList.contains("has-pending")).toBe(false);
    expect(live.container.querySelector('[data-sync-action="pull"]')?.classList.contains("has-pending")).toBe(false);
    live.unmount();

    const activePending = render(TitleBar, { props: titleProps({ ahead: 3, behind: 2, remoteState: "live" }) as never });
    expect(activePending.container.querySelector('[data-sync-action="push"]')?.classList.contains("has-pending")).toBe(true);
    expect(activePending.container.querySelector('[data-sync-action="pull"]')?.classList.contains("has-pending")).toBe(true);
    expect(activePending.container.querySelector(".titlebar-sep")).toBeTruthy();
    expect(activePending.container.querySelector(".titlebar-utilities")).toBeTruthy();
    activePending.unmount();
  });

  it("同步菜单底部进入远程；写入中平铺动作与扩展写入禁用而远程可用", async () => {
    const onRemote = vi.fn();
    render(TitleBar, {
      props: titleProps({
        onRemote,
        disabled: true,
        forcePushAvailable: true,
        onForcePush: vi.fn(),
        remotes: ["origin", "mirror"],
        upstream: "origin/main",
      }) as never,
    });
    expect((screen.getByRole("button", { name: /^获取更新/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /^拉取/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /^推送/ }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    const items = screen.getAllByRole("menuitem") as HTMLButtonElement[];
    expect(items.at(-1)?.textContent, "远程在菜单最底部").toContain("远程");
    expect(items.map((item) => item.disabled)).toEqual([true, true, true, false]);
    await fireEvent.click(items.at(-1)!);
    expect(onRemote).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement, "菜单卸载前先把焦点还给触发按钮").toBe(screen.getByRole("button", { name: /^更多同步/ }));
  });

  it("更多同步菜单全程可用键盘：方向键打开并移动，Esc 关闭并把焦点还给触发按钮", async () => {
    render(TitleBar, {
      props: titleProps({
        ahead: 1,
        onLoadPending: vi.fn(),
        forcePushAvailable: true,
        onForcePush: vi.fn(),
      }) as never,
    });
    const sync = screen.getByRole("button", { name: /^更多同步/ });
    sync.focus();
    await fireEvent.keyDown(sync, { key: "ArrowDown" });
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    await fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(document.activeElement, "向上循环到底部的远程").toBe(items[2]);
    await fireEvent.keyDown(items[2], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(sync);
  });

  it("仓库和分支按钮把自己交给外壳，并显示弹层展开状态", async () => {
    const onRepo = vi.fn();
    const onBranch = vi.fn();
    const { rerender } = render(TitleBar, { props: titleProps({ onRepo, onBranch, disabled: true }) as never });
    const repoButton = screen.getByRole("button", { name: /^当前仓库/ }) as HTMLButtonElement;
    const branchButton = screen.getByRole("button", { name: /^当前分支/ }) as HTMLButtonElement;
    expect(branchButton.disabled, "忙碌时仍能打开弹层看原因").toBe(false);
    await fireEvent.click(repoButton);
    await fireEvent.click(branchButton);
    expect(onRepo).toHaveBeenCalledWith(repoButton);
    expect(onBranch).toHaveBeenCalledWith(branchButton);
    expect(branchButton.getAttribute("aria-expanded")).toBe("false");
    await rerender(titleProps({ onRepo, onBranch, openSwitcher: "branch" }) as never);
    expect(branchButton.getAttribute("aria-expanded")).toBe("true");
    expect(repoButton.getAttribute("aria-expanded")).toBe("false");
    await rerender(titleProps({ branch: null }) as never);
    expect(branchButton.disabled, "没有仓库就没有分支可切").toBe(true);
  });

  it("标题栏是拖拽区，按钮与控件不参与拖拽", () => {
    const { container } = render(TitleBar, { props: titleProps() as never });
    const titlebar = container.querySelector("header.titlebar");
    expect(titlebar?.hasAttribute("data-tauri-drag-region")).toBe(true);
    const surfaces = [...container.querySelectorAll("[data-tauri-drag-region]")];
    expect(surfaces.length).toBeGreaterThan(0);
    for (const surface of surfaces) {
      expect(surface.tagName.toLowerCase()).not.toBe("button");
      expect(surface.hasAttribute("data-titlebar-control")).toBe(false);
    }
    for (const button of [...container.querySelectorAll("button")]) {
      expect(button.hasAttribute("data-tauri-drag-region")).toBe(false);
    }
  });

  it("分支提示区分未关联上游和游离 HEAD，并维持标题栏控件数量", async () => {
    const { container, rerender } = render(TitleBar, { props: titleProps({ upstreamMissing: true }) as never });
    expect(container.querySelectorAll("[data-titlebar-control]")).toHaveLength(9);
    expect(container.querySelector(".branch-hint")?.textContent).toBe("未关联上游");
    expect(container.textContent).not.toContain("发布分支");

    await rerender(titleProps({ branch: "HEAD @ 8f3c2a1", detached: true, upstreamMissing: true }) as never);
    expect(container.querySelector(".branch-hint")?.textContent).toBe("游离 HEAD");
  });

  it("主题控件提供浅色、深色、跟随系统三态并回写选择", async () => {
    const onTheme = vi.fn();
    render(TitleBar, { props: titleProps({ theme: "light", onTheme }) as never });
    const themeButton = screen.getByRole("button", { name: "主题：浅色" });
    await fireEvent.click(themeButton);
    const options = screen.getAllByRole("menuitemradio");
    expect(options.map((item) => item.textContent?.trim())).toEqual(["浅色", "深色", "跟随系统"]);
    expect(options.map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    await fireEvent.click(screen.getByRole("menuitemradio", { name: /跟随系统/ }));
    expect(onTheme).toHaveBeenCalledWith("system");
  });

  it("Windows 自绘窗口按钮不占用常驻控制项，macOS 不留自绘按钮", () => {
    const windows = render(TitleBar, { props: titleProps({ platform: "windows" }) as never });
    expect(windows.container.querySelectorAll("[data-titlebar-control]")).toHaveLength(9);
    expect(screen.getByRole("button", { name: "最小化窗口" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "关闭窗口" }).hasAttribute("data-titlebar-control")).toBe(false);
    windows.unmount();

    const macos = render(TitleBar, { props: titleProps({ platform: "macos" }) as never });
    expect(macos.container.querySelector(".titlebar")?.classList.contains("titlebar-macos")).toBe(true);
    expect(screen.queryByRole("button", { name: "最小化窗口" })).toBeNull();
  });
});

describe("状态栏", () => {
  it("只保留后台状态与终端/刷新入口，不重复同步结论、分支名、改动数和冲突数", async () => {
    const onRefresh = vi.fn();
    const onToggleTerminal = vi.fn();
    const { container } = render(StatusBar, { props: { hasRepo: true, onRefresh, onToggleTerminal } as never });
    // 同步结论只在标题栏的同步按钮上，状态栏不再重复。
    expect(container.querySelector(".statusbar .sb-sync")).toBeNull();
    expect(container.querySelector(".statusbar .sb-health")?.getAttribute("title")).toBe("后台运行正常");
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/领先|落后|同步/);
    expect(text).not.toContain("改动");
    expect(text).not.toContain("冲突");
    await fireEvent.click(screen.getByRole("button", { name: "刷新工作区" }));
    expect(onRefresh).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "展开终端" }));
    expect(onToggleTerminal).toHaveBeenCalled();
  });

  it("健康态圆点保持语义绿，降级或有警告时变警告，没有仓库时熄灭", async () => {
    const { container, rerender } = render(StatusBar, { props: { hasRepo: true } as never });
    const dot = () => container.querySelector(".sb-dot")!.className.trim();
    const health = () => container.querySelector(".sb-health")!.getAttribute("title");
    expect(dot()).toBe("sb-dot");
    await rerender({ hasRepo: true, degraded: true } as never);
    expect(dot()).toContain("stale");
    expect(health()).toContain("监听已降级");
    await rerender({ hasRepo: true, degraded: false, warning: "设置写入失败" } as never);
    expect(dot()).toContain("stale");
    expect(screen.getByText("设置写入失败", { selector: ".sb-text" })).toBeTruthy();
    await rerender({ hasRepo: false, degraded: false, warning: null } as never);
    expect(dot()).toContain("off");
    expect(health()).toBe("无仓库");
  });

  it("写入中就地显示，刷新不可用", () => {
    render(StatusBar, { props: { hasRepo: true, busy: true, onRefresh: () => {} } as never });
    expect(screen.getByText("写入中")).toBeTruthy();
    expect((screen.getByRole("button", { name: "刷新工作区" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("只读的忙碌说读取中，不把读取说成写入", () => {
    render(StatusBar, { props: { hasRepo: true, busy: true, busyLabel: "读取中", onRefresh: () => {} } as never });
    expect(screen.getByText("读取中")).toBeTruthy();
    expect(screen.queryByText("写入中")).toBeNull();
  });

  it("没有仓库时不显示刷新入口，打开仓库后出现", async () => {
    const onRefresh = vi.fn();
    const { rerender } = render(StatusBar, { props: { hasRepo: false, onRefresh } as never });
    expect(screen.queryByRole("button", { name: "刷新工作区" })).toBeNull();
    await rerender({ hasRepo: true, onRefresh } as never);
    expect(screen.getByRole("button", { name: "刷新工作区" })).toBeTruthy();
  });

  it("合并提示只在左栏隐藏时出现，文案与左栏一致，点击打开合并", async () => {
    const onOpenMerge = vi.fn();
    const base = { hasRepo: true, conflictCount: 2, mergeInProgress: true, onOpenMerge };
    const { container, rerender } = render(StatusBar, { props: base as never });
    expect(container.querySelector("[data-merge-status]"), "左栏显示时不重复").toBeNull();

    await rerender({ ...base, sidebarHidden: true } as never);
    const notice = screen.getByRole("button", { name: "合并进行中，2 个冲突待处理，打开分支合并" });
    expect(notice.textContent).toContain("2 个冲突待处理");
    await fireEvent.click(notice);
    expect(onOpenMerge).toHaveBeenCalledTimes(1);

    await rerender({ ...base, sidebarHidden: true, conflictCount: 0 } as never);
    expect(container.querySelector("[data-merge-status]")?.textContent, "冲突解决但未完成时仍在").toContain("可以完成合并");
    await rerender({ ...base, sidebarHidden: true, conflictCount: 0, mergeInProgress: false } as never);
    expect(container.querySelector("[data-merge-status]")).toBeNull();
    await rerender({ ...base, sidebarHidden: true, hasRepo: false } as never);
    expect(container.querySelector("[data-merge-status]")).toBeNull();
  });

  it("侧栏隐藏时还原提示显示还原文案，不显示合并进行中", async () => {
    const onOpenMerge = vi.fn();
    const base = {
      hasRepo: true,
      conflictCount: 2,
      mergeInProgress: true,
      mergeOperation: "revert",
      mergeCanContinue: false,
      sidebarHidden: true,
      onOpenMerge,
    };
    const { container, rerender } = render(StatusBar, { props: base as never });
    const notice = screen.getByRole("button", { name: "还原进行中，2 个还原冲突待处理，打开还原" });
    expect(notice.textContent).toContain("2 个还原冲突待处理");
    expect(notice.getAttribute("title")).toBe("打开还原继续处理");
    expect(screen.queryByText(/合并进行中/)).toBeNull();

    await rerender({ ...base, conflictCount: 0, mergeCanContinue: false } as never);
    expect(container.querySelector("[data-merge-status]")?.textContent, "暂停时只能说中止").toContain("还原停在后续目标，可以中止");
    await rerender({ ...base, conflictCount: 0, mergeCanContinue: true } as never);
    expect(container.querySelector("[data-merge-status]")?.textContent).toContain("可以继续还原");
  });

  it("隐藏侧栏按钮说出下一步动作，没有仓库时不显示", async () => {
    const onToggleSidebar = vi.fn();
    const { rerender } = render(StatusBar, { props: { hasRepo: true, onToggleSidebar } as never });
    const toggle = screen.getByRole("button", { name: "隐藏侧栏" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(toggle);
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
    await rerender({ hasRepo: true, sidebarHidden: true, onToggleSidebar } as never);
    expect(screen.getByRole("button", { name: "显示侧栏" }).getAttribute("aria-expanded")).toBe("false");
    await rerender({ hasRepo: false, onToggleSidebar } as never);
    expect(screen.queryByRole("button", { name: /侧栏/ })).toBeNull();
  });
});

describe("命令面板", () => {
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

  it("方向键移动、回车执行选中项", async () => {
    const runs = commands.map(() => vi.fn());
    const onClose = vi.fn();
    render(CommandPalette, {
      props: {
        open: true,
        onClose,
        commands: [
          { ...commands[0], run: runs[0] },
          { ...commands[1], run: runs[1] },
          { ...commands[2], run: runs[2] },
        ],
      } as never,
    });
    const input = screen.getByRole("combobox", { name: "搜索命令" });
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(runs[1]).toHaveBeenCalledTimes(1);
    expect(runs[0]).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("方向键移动时把当前项滚进可视区，焦点留在搜索框也不丢高亮", async () => {
    const scrolled: Element[] = [];
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      const many = Array.from({ length: 30 }, (_, i) => ({
        id: `cmd.${i}`,
        group: "视图",
        title: `命令 ${i}`,
        run: vi.fn(),
      }));
      render(CommandPalette, { props: { open: true, onClose: () => {}, commands: many } as never });
      const input = screen.getByRole("combobox", { name: "搜索命令" });
      const active = () => document.getElementById(input.getAttribute("aria-activedescendant") ?? "");
      await fireEvent.keyDown(input, { key: "ArrowDown" });
      await fireEvent.keyDown(input, { key: "ArrowDown" });
      await tick();
      expect(scrolled.length, "移动后尝试把当前项滚进可视区").toBeGreaterThan(0);
      expect(scrolled[scrolled.length - 1], "最后一次滚动落在键盘当前项上").toBe(active());
      expect(active()).toBe(screen.getAllByRole("option")[2]);
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
    }
  });

  it("说明跟在标题后弱化显示：不进可访问名称，由 aria-describedby 交给读屏器，并参与匹配", async () => {
    const items = [
      { id: "task.remote", group: "任务", title: "远程", hint: "查看与修改远程地址", run: vi.fn() },
      { id: "sync.pull", group: "同步", title: "拉取", hint: "能快进就快进", keywords: "pull", run: vi.fn() },
    ];
    render(CommandPalette, { props: { open: true, onClose: () => {}, commands: items } as never });
    // 可访问名称仍然只是标题：说明里出现的词不会让按名称查找变得含糊。
    const remote = screen.getByRole("option", { name: "远程" });
    const hint = remote.querySelector<HTMLElement>(".palette-hint")!;
    expect(hint.textContent).toBe("查看与修改远程地址");
    expect(hint.getAttribute("aria-hidden")).toBe("true");
    expect(remote.getAttribute("aria-describedby")).toBe(hint.id);

    const input = screen.getByRole("combobox", { name: "搜索命令" });
    await fireEvent.input(input, { target: { value: "地址" } });
    expect(screen.getAllByRole("option").map((item) => item.querySelector("span")?.textContent)).toEqual(["远程"]);
    await fireEvent.input(input, { target: { value: "PULL" } });
    expect(screen.getAllByRole("option").map((item) => item.querySelector("span")?.textContent)).toEqual(["拉取"]);
  });

  it("排序后同组命令不相邻时，方向键仍按屏幕顺序走，回车执行的就是高亮的那一条", async () => {
    // 「推送」：同步组的「推送」是标题前缀（最靠前），提交组的「提交并推送」只是包含，
    // 同步组的「发布分支」靠别名命中。排序结果是 同步 → 提交 → 同步，界面按组归拢成 同步、同步、提交。
    const runs = { push: vi.fn(), commitPush: vi.fn(), publish: vi.fn() };
    const items = [
      { id: "commit.push", group: "提交", title: "提交并推送", run: runs.commitPush },
      { id: "task.publish", group: "同步", title: "发布分支", keywords: "推送新分支", run: runs.publish },
      { id: "sync.push", group: "同步", title: "推送", run: runs.push },
    ];
    render(CommandPalette, { props: { open: true, onClose: () => {}, commands: items } as never });
    const input = screen.getByRole("combobox", { name: "搜索命令" });
    await fireEvent.input(input, { target: { value: "推送" } });
    const titles = () => screen.getAllByRole("option").map((item) => item.querySelector("span")?.textContent);
    expect(titles()).toEqual(["推送", "发布分支", "提交并推送"]);
    const active = () => document.getElementById(input.getAttribute("aria-activedescendant") ?? "");
    expect(active()).toBe(screen.getAllByRole("option")[0]);
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(active(), "下一条就是屏幕上的下一条").toBe(screen.getAllByRole("option")[1]);
    expect(active()?.getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(runs.publish).toHaveBeenCalledTimes(1);
    expect(runs.commitPush).not.toHaveBeenCalled();
  });

  it("不可用动作就地说明原因且不执行", async () => {
    const run = vi.fn();
    render(CommandPalette, {
      props: { open: true, onClose: () => {}, commands: [{ ...commands[2], run }] } as never,
    });
    const option = screen.getByRole("option", { name: /提交到本地/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("暂存区为空")).toBeTruthy();
    await fireEvent.click(option);
    expect(run).not.toHaveBeenCalled();
  });

  it("输入过滤命令，无匹配时给出结论，Esc 关闭", async () => {
    const onClose = vi.fn();
    render(CommandPalette, {
      props: { open: true, onClose, commands } as never,
    });
    const input = screen.getByRole("combobox", { name: "搜索命令" });
    await fireEvent.input(input, { target: { value: "历史" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await fireEvent.input(input, { target: { value: "没有这个" } });
    expect(screen.getByText("没有匹配的命令")).toBeTruthy();
    await fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("命令面板用 aria-activedescendant 跟随键盘当前项，无匹配时给下一步", async () => {
    render(CommandPalette, { props: { open: true, onClose: () => {}, commands } as never });
    const input = screen.getByRole("combobox", { name: "搜索命令" });
    const active = () => document.getElementById(input.getAttribute("aria-activedescendant") ?? "");
    expect(active(), "当前项指向真实存在的条目").toBe(screen.getAllByRole("option")[0]);
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(active()).toBe(screen.getAllByRole("option")[1]);
    await fireEvent.input(input, { target: { value: "没有这个" } });
    expect(screen.getByText("没有匹配的命令")).toBeTruthy();
    expect(screen.getByText(/换个说法试试/)).toBeTruthy();
    // 结论和下一步在同一个 status 里：读屏一次播报两句，不会只念到结论。
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("没有匹配的命令");
    expect(status.textContent).toContain("换个说法试试");
    expect(input.getAttribute("aria-activedescendant"), "没有条目时不再指向不存在的 id").toBeNull();
  });

  it("keywords 参与过滤但不显示，没有 keywords 的命令仍只按标题与分组匹配", async () => {
    const withKeywords = [
      { id: "repo.one", group: "仓库", title: "切换到 demo", keywords: "C:/work/alpha/demo", run: vi.fn() },
      { id: "repo.two", group: "仓库", title: "切换到 demo", keywords: "C:/work/beta/demo", run: vi.fn() },
      commands[0],
    ];
    render(CommandPalette, { props: { open: true, onClose: () => {}, commands: withKeywords } as never });
    const input = screen.getByRole("combobox", { name: "搜索命令" });

    // 同名仓库用路径片段区分：只筛出 alpha 那一条
    await fireEvent.input(input, { target: { value: "alpha" } });
    const one = screen.getAllByRole("option");
    expect(one).toHaveLength(1);
    expect(one[0].textContent).toContain("切换到 demo");
    // 关键词只参与匹配、不写进选项文案
    expect(one[0].textContent).not.toContain("alpha");

    // 大小写不敏感，且不带 keywords 的命令按标题照常命中
    await fireEvent.input(input, { target: { value: "BETA" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await fireEvent.input(input, { target: { value: "改动" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: /改动/ })).toBeTruthy();

    // 没有命中任何关键词时仍给结论
    await fireEvent.input(input, { target: { value: "gamma" } });
    expect(screen.getByText("没有匹配的命令")).toBeTruthy();
  });

  it("空格分隔的多个词须全部命中，顺序不限；任一词不中则不出现", async () => {
    const items = [
      { id: "commit.local", group: "提交", title: "提交到本地", run: vi.fn() },
      { id: "commit.push", group: "提交", title: "提交并推送", run: vi.fn() },
      { id: "sync.push", group: "同步", title: "推送", run: vi.fn() },
    ];
    render(CommandPalette, { props: { open: true, onClose: () => {}, commands: items } as never });
    const input = screen.getByRole("combobox", { name: "搜索命令" });
    await fireEvent.input(input, { target: { value: "推送  提交" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent?.trim())).toEqual(["提交并推送"]);
    // 分组名也算命中范围：「同步 推送」只剩同步组那一条
    await fireEvent.input(input, { target: { value: "同步 推送" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent?.trim())).toEqual(["推送"]);
    await fireEvent.input(input, { target: { value: "提交 拉取" } });
    expect(screen.getByText("没有匹配的命令")).toBeTruthy();
  });

  it("detail 作为弱化补充显示在标题后，没有 detail 的选项不多出节点", () => {
    const items = [
      { id: "repo.one", group: "仓库", title: "切换到 demo", detail: "/work/alpha/demo", run: vi.fn() },
      { id: "repo.two", group: "仓库", title: "切换到 solo", run: vi.fn() },
    ];
    render(CommandPalette, { props: { open: true, onClose: () => {}, commands: items } as never });
    const [one, two] = screen.getAllByRole("option");
    expect(one.querySelector(".palette-detail")?.textContent).toBe("/work/alpha/demo");
    expect(two.querySelector(".palette-detail")).toBeNull();
  });

  it("焦点在选项上时 Esc 关掉面板并把焦点还给触发元素", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "打开命令面板";
    document.body.append(trigger);
    trigger.focus();

    const onClose = vi.fn();
    const view = render(CommandPalette, { props: { open: true, onClose, commands } as never });
    const input = screen.getByRole("combobox", { name: "搜索命令" });
    const option = screen.getAllByRole("option")[0];

    await fireEvent.keyDown(input, { key: "Tab" });
    expect(document.activeElement, "复现路径的第一步：Tab 把焦点送进选中项").toBe(option);

    await fireEvent.keyDown(option, { key: "Escape" });
    expect(onClose, "焦点在选项上时 Esc 仍要关闭面板").toHaveBeenCalledTimes(1);

    await view.rerender({ open: false } as never);
    expect(document.activeElement, "关闭后焦点回到打开面板前的触发元素").toBe(trigger);

    trigger.remove();
  });

  it("最近使用：执行过且仍可用的命令在空关键词时置顶、不重复，回车再做一次；搜索时按原分组", async () => {
    const run = vi.fn();
    const list = [
      { id: "view.changes", group: "视图", title: "切换到改动", run: vi.fn() },
      { id: "view.history", group: "视图", title: "切换到提交历史", run },
      { id: "commit", group: "提交", title: "提交到本地", enabled: false, reason: "暂存区为空", run: vi.fn() },
    ];
    globalThis.localStorage?.setItem("twiglane.paletteRecent", JSON.stringify(["commit", "gone", "view.history"]));
    const view = render(CommandPalette, { props: { open: true, onClose: () => {}, commands: list } as never });
    const groups = screen.getAllByRole("group").map((group) => group.getAttribute("aria-label"));
    expect(groups[0]).toBe("最近使用");
    const recent = within(screen.getByRole("group", { name: "最近使用" })).getAllByRole("option");
    // 不可用的、已不存在的不置顶；置顶的不在原分组里重复出现。
    expect(recent.map((option) => option.textContent)).toEqual([expect.stringContaining("切换到提交历史")]);
    expect(screen.getAllByRole("option").filter((option) => option.textContent?.includes("切换到提交历史"))).toHaveLength(1);
    expect(recent[0].getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(screen.getByRole("combobox", { name: "搜索命令" }), { key: "Enter" });
    expect(run).toHaveBeenCalledTimes(1);

    await fireEvent.input(screen.getByRole("combobox", { name: "搜索命令" }), { target: { value: "切换" } });
    expect(screen.queryByRole("group", { name: "最近使用" })).toBeNull();
    view.unmount();

    // 执行过的命令排到最前，旧记录去重。
    render(CommandPalette, { props: { open: true, onClose: () => {}, commands: list } as never });
    await fireEvent.click(screen.getByRole("option", { name: "切换到改动" }));
    expect(JSON.parse(globalThis.localStorage?.getItem("twiglane.paletteRecent") ?? "[]")).toEqual(["view.changes", "view.history", "commit", "gone"]);
  });

  it("焦点在选项上时方向键仍移动游标，回车执行当前项", async () => {
    const runs = commands.map(() => vi.fn());
    render(CommandPalette, {
      props: {
        open: true,
        onClose: () => {},
        commands: [
          { ...commands[0], run: runs[0] },
          { ...commands[1], run: runs[1] },
          { ...commands[2], run: runs[2] },
        ],
      } as never,
    });
    const input = screen.getByRole("combobox", { name: "搜索命令" });
    const options = screen.getAllByRole("option");

    input.focus();
    await fireEvent.keyDown(input, { key: "Tab" });
    expect(document.activeElement).toBe(options[0]);

    await fireEvent.keyDown(options[0], { key: "ArrowDown" });
    expect(options[1].getAttribute("aria-selected"), "方向键在选项上把游标下移").toBe("true");
    expect(options[0].getAttribute("aria-selected")).toBe("false");
    expect(document.activeElement, "焦点跟随游标，高亮与键盘焦点不分叉").toBe(options[1]);

    await fireEvent.keyDown(options[1], { key: "Enter" });
    expect(runs[1], "选项上的回车执行当前项").toHaveBeenCalledTimes(1);
    expect(runs[0]).not.toHaveBeenCalled();
  });

  it("Tab 在面板内首尾环绕，不把焦点落到背景", async () => {
    render(CommandPalette, { props: { open: true, onClose: () => {}, commands } as never });
    const dialog = screen.getByRole("dialog", { name: "命令面板" });
    const input = screen.getByRole("combobox", { name: "搜索命令" });
    const first = screen.getAllByRole("option")[0];
    expect(first.getAttribute("tabindex"), "当前选中项要能被 Tab 命中").toBe("0");

    input.focus();
    await fireEvent.keyDown(input, { key: "Tab" });
    expect(document.activeElement, "Tab 从搜索框进入选中项").toBe(first);
    expect(dialog.contains(document.activeElement)).toBe(true);

    await fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
    expect(document.activeElement, "末位 Tab 回到面板首个可聚焦元素").toBe(input);
    expect(dialog.contains(document.activeElement)).toBe(true);

    await fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(document.activeElement, "Shift+Tab 从首位回到末位").toBe(first);
    expect(document.activeElement).not.toBe(document.body);
  });
});

describe("起始页", () => {
  it("单屏三个入口加最近仓库，不再堆营销段落", async () => {
    const onOpen = vi.fn();
    render(Welcome, {
      props: { recent: repos, disabled: false, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen } as never,
    });
    expect(screen.getByRole("button", { name: /打开本地仓库/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /克隆远程仓库/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /新建仓库/ })).toBeTruthy();
    expect(screen.getAllByText("demo")).toHaveLength(2);
    expect(screen.queryByText(/都清晰有序/)).toBeNull();
    expect(document.querySelector("h1"), "没有 hero 标题").toBeNull();
    for (const removed of [".welcome-hero", ".welcome-art", ".welcome-assurances", ".welcome-footer"]) {
      expect(document.querySelector(removed), removed).toBeNull();
    }
    expect(screen.queryByText(/本地优先/), "没有卖点").toBeNull();
    await fireEvent.click(screen.getByText((_content: string, el: Element | null) => el instanceof HTMLElement && el.classList.contains("repo-path-full") && el.textContent === "/work/beta/demo"));
    expect(onOpen).toHaveBeenCalledWith("/work/beta/demo");
  });

  it("同名仓库显示完整路径，其余仓库仍是单行路径", () => {
    const named = [...repos, { name: "solo", path: "/work/solo", openedAtMs: 0 }];
    const { container } = render(Welcome, {
      props: { recent: named, disabled: false, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen: () => {} },
    });
    expect([...container.querySelectorAll(".repo-path-full")].map((node) => node.textContent)).toEqual(
      named.filter((item) => item.name === "demo").map((item) => item.path),
    );
    expect(container.querySelector(".repo-path")?.textContent).toBe("/work/solo");
  });

  it("最多列五个最近仓库，多出来时说明总数", () => {
    const many = Array.from({ length: 7 }, (_, index) => ({ name: `repo-${index}`, path: `/work/${index}`, openedAtMs: index }));
    const { container } = render(Welcome, {
      props: { recent: many, disabled: false, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen: () => {} },
    });
    expect(container.querySelectorAll(".welcome-recent button")).toHaveLength(5);
    expect(screen.getByText("共 7 个")).toBeTruthy();
  });

  it("最近仓库行尾显示上次打开的相对时间，时间戳不可信时不显示", () => {
    const now = Date.now();
    const recent = [
      { name: "fresh", path: "/work/fresh", openedAtMs: now - 3 * 3600 * 1000 },
      { name: "legacy", path: "/work/legacy", openedAtMs: 1 },
    ];
    const { container } = render(Welcome, {
      props: { recent, disabled: false, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen: () => {} },
    });
    const rows = [...container.querySelectorAll(".welcome-recent button")];
    expect(rows[0].querySelector("[data-repo-when]")?.textContent).toBe("3 小时前");
    expect(rows[1].querySelector("[data-repo-when]"), "1970 年的占位时间戳不当作真实打开时间").toBeNull();
  });

  it("选中业务项目时起始页显示该项目仓库并提供业务项目管理入口，三列卡片不变", async () => {
    const onProjects = vi.fn();
    const projectList = [
      { name: "svc-orders", path: "/work/orders", openedAtMs: 0 },
      { name: "svc-billing", path: "/work/billing", openedAtMs: 0 },
    ];
    const { container } = render(Welcome, {
      props: {
        recent: repos,
        repos: projectList,
        projectName: "北辰业务平台",
        onProjects,
        disabled: false,
        onAdd: () => {},
        onClone: () => {},
        onCreate: () => {},
        onOpen: () => {},
      },
    });
    expect(container.querySelectorAll(".welcome-actions > .action-card")).toHaveLength(3);
    expect(screen.getByRole("heading", { name: "北辰业务平台 · 项目仓库" })).toBeTruthy();
    expect([...container.querySelectorAll(".welcome-recent .repo-name")].map((el) => el.textContent)).toEqual(["svc-orders", "svc-billing"]);
    await fireEvent.click(screen.getByRole("button", { name: "业务项目" }));
    expect(onProjects).toHaveBeenCalledTimes(1);
  });

  describe("多于 5 个时搜索", () => {
    const many = Array.from({ length: 500 }, (_, index) => ({ name: `repo-${index}`, path: `/work/Group-${index % 7}/repo-${index}`, openedAtMs: index }));
    const box = () => screen.getByRole("textbox", { name: "搜索最近仓库" }) as HTMLInputElement;
    const names = () => [...document.querySelectorAll(".welcome-recent .repo-name")].map((node) => node.textContent);
    function renderMany(onOpen = vi.fn(), onContextMenu = vi.fn()) {
      render(Welcome, { props: { recent: many, disabled: false, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen, onContextMenu } });
      return { onOpen, onContextMenu };
    }

    it("5 个以内没有搜索框", () => {
      render(Welcome, { props: { recent: many.slice(0, 5), disabled: false, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen: () => {} } });
      expect(screen.queryByRole("textbox", { name: "搜索最近仓库" })).toBeNull();
      expect(document.querySelector(".welcome-recent")?.classList.contains("searchable")).toBe(false);
    });

    it("6 个开始有搜索框，能找到列表外的仓库并打开", async () => {
      const { onOpen } = renderMany();
      expect(names()).not.toContain("repo-333");
      await fireEvent.input(box(), { target: { value: "REPO-333" } });
      expect(names()).toEqual(["repo-333"]);
      expect(screen.getByText("匹配 1 个")).toBeTruthy();
      await fireEvent.click(screen.getByText("/work/Group-4/repo-333"));
      expect(onOpen).toHaveBeenCalledWith("/work/Group-4/repo-333");
    });

    it("支持路径片段，结果多时只列五行并说明", async () => {
      renderMany();
      await fireEvent.input(box(), { target: { value: "group-2/" } });
      expect(names()).toHaveLength(5);
      expect(screen.getByText(/匹配 72 个，显示前 5 个/)).toBeTruthy();
    });

    it("回车打开第一条结果；Esc 只清空关键词；输入法选词时不动作", async () => {
      const { onOpen } = renderMany();
      await fireEvent.keyDown(box(), { key: "Enter" });
      expect(onOpen, "没有关键词时回车不打开").not.toHaveBeenCalled();
      await fireEvent.input(box(), { target: { value: "repo-77" } });
      await fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
      expect(onOpen).not.toHaveBeenCalled();
      await fireEvent.keyDown(box(), { key: "Enter" });
      expect(onOpen).toHaveBeenCalledWith(many[77].path);
      await fireEvent.keyDown(box(), { key: "Escape" });
      expect(box().value).toBe("");
      expect(names()).toHaveLength(5);
      expect(screen.getByText("共 500 个")).toBeTruthy();
    });

    it("方向键在最近仓库之间移动，到顶回到搜索框", async () => {
      renderMany();
      const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".welcome-recent > button")];
      box().focus();
      await fireEvent.keyDown(box(), { key: "ArrowDown" });
      expect(document.activeElement).toBe(buttons()[0]);
      await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(buttons()[1]);
      await fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      expect(document.activeElement).toBe(buttons()[0]);
      await fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      expect(document.activeElement).toBe(box());
    });

    it("起始页卡片支持左右方向键切换、下方向键进入列表，列表支持 Home/End 并在无搜索框时回跳入口", async () => {
      render(Welcome, {
        props: {
          recent: many.slice(0, 3),
          disabled: false,
          onAdd: () => {},
          onClone: () => {},
          onCreate: () => {},
          onOpen: () => {},
        },
      });
      const cards = [...document.querySelectorAll<HTMLButtonElement>(".welcome-actions > .action-card")];
      const rows = [...document.querySelectorAll<HTMLButtonElement>(".welcome-recent > button")];
      cards[0].focus();
      await fireEvent.keyDown(cards[0], { key: "ArrowRight" });
      expect(document.activeElement).toBe(cards[1]);
      await fireEvent.keyDown(cards[1], { key: "ArrowLeft" });
      expect(document.activeElement).toBe(cards[0]);
      await fireEvent.keyDown(cards[0], { key: "ArrowDown" });
      expect(document.activeElement).toBe(rows[0]);
      await fireEvent.keyDown(rows[0], { key: "End" });
      expect(document.activeElement).toBe(rows[2]);
      await fireEvent.keyDown(rows[2], { key: "Home" });
      expect(document.activeElement).toBe(rows[0]);
      await fireEvent.keyDown(rows[0], { key: "ArrowUp" });
      expect(document.activeElement).toBe(cards[0]);
    });

    it("没有匹配时说明，清空按钮恢复列表", async () => {
      renderMany();
      await fireEvent.input(box(), { target: { value: "没有这个" } });
      expect(names()).toEqual([]);
      expect(screen.getByText("没有匹配的仓库，试试名称或路径。")).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
      expect(names()).toHaveLength(5);
    });

    it("搜索结果的右键菜单给到对应仓库", async () => {
      const { onContextMenu } = renderMany();
      await fireEvent.input(box(), { target: { value: "repo-333" } });
      await fireEvent.contextMenu(screen.getByText("/work/Group-4/repo-333").closest("button")!, { clientX: 1, clientY: 2 });
      expect(onContextMenu).toHaveBeenCalledWith(many[333], { x: 1, y: 2 });
    });
  });

  it("最近仓库右键和键盘菜单键都能打开仓库操作，右键不会顺带打开仓库", async () => {
    const onOpen = vi.fn();
    const onContextMenu = vi.fn();
    render(Welcome, {
      props: { recent: repos, disabled: false, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen, onContextMenu },
    });
    const row = screen.getByText((_content: string, el: Element | null) => el instanceof HTMLElement && el.classList.contains("repo-path-full") && el.textContent === "/work/beta/demo").closest("button")!;
    await fireEvent.contextMenu(row, { clientX: 40, clientY: 60 });
    expect(onContextMenu).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/work/beta/demo" }), { x: 40, y: 60 });
    await fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    await fireEvent.keyDown(row, { key: "ContextMenu" });
    expect(onContextMenu).toHaveBeenCalledTimes(3);
    await fireEvent.keyDown(row, { key: "a" });
    expect(onContextMenu).toHaveBeenCalledTimes(3);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("禁用时三个入口都不可点", () => {
    render(Welcome, {
      props: { recent: [], disabled: true, onAdd: () => {}, onClone: () => {}, onCreate: () => {}, onOpen: () => {} },
    });
    for (const name of [/打开本地仓库/, /克隆远程仓库/, /新建仓库/]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled, String(name)).toBe(true);
    }
  });

  it("没有最近仓库时只给一句结论，Git 不可用时可进入诊断", async () => {
    const onDiagnose = vi.fn();
    render(Welcome, {
      props: {
        recent: [],
        disabled: false,
        onAdd: () => {},
        onClone: () => {},
        onCreate: () => {},
        onOpen: () => {},
        diagnostic: "Git 不可用",
        onDiagnose,
      } as never,
    });
    expect(screen.getByText("还没有最近仓库，先打开或克隆一个。")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: /Git 不可用/ }));
    expect(onDiagnose).toHaveBeenCalled();
  });
});

/**
 * 外壳类名契约 —— 「样式写完了」的可执行事实
 * ---------------------------------------------------------------------------
 * 上轮阻断项是：外壳四组件在 DOM 上引入的类名在 src/styles 里一条规则都没有，
 * 于是 40px 标题栏、交通灯避让、折叠成图标栏这些验收全落空，而 DOM 层测试仍全绿。
 * 这里直接读样式层文本核对两件事：组件用到的每个新类名都在规则里出现；
 * 计划写死的尺寸（40/78/46×3=138/240/56/560）确实写进了样式，而不是留在组件内联。
 * 判据是「类名出现在某条规则的选择器里」，所以 `.sync-pill .subtle-count` 这类
 * 后代规则同样算覆盖；纯字面量子串（例如 `.titlebar` 被 `.titlebar-group` 含住）不算。
 */
describe("外壳样式契约", () => {
  const stylesDir = path.resolve(__dirname, "../src/styles");
  const readLayer = (file: string) => readFileSync(path.join(stylesDir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const layoutCss = readLayer("layout.css");
  const componentsCss = readLayer("components.css");

  /** 规则前导串：忽略 @media 等 at-rule 本身，够本仓库的「一行/一段选择器 + {」使用。 */
  function selectorsOf(css: string): string[] {
    return [...css.matchAll(/(?:^|[}\n;])\s*([^{}@]+?)\s*\{/g)].map((match) => match[1]);
  }

  function classTokens(css: string): Set<string> {
    const tokens = new Set<string>();
    for (const selector of selectorsOf(css)) {
      for (const part of selector.split(/[\s>+~]+/)) {
        for (const match of part.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) tokens.add(`.${match[1]}`);
      }
    }
    return tokens;
  }

  function ruleBodies(css: string, selector: string): string[] {
    const bodies: string[] = [];
    for (const match of css.matchAll(/(?:^|[}\n;])\s*([^{}@]+?)\s*\{([^}]*)\}/g)) {
      const selectors = match[1].split(",").map((item) => item.trim());
      if (selectors.includes(selector)) bodies.push(match[2]);
    }
    return bodies;
  }

  /** 某选择器的全部声明体拼起来：同一个选择器可以在多处补声明（例如 .shell, .titlebar）。 */
  function ruleBody(css: string, selector: string): string {
    const bodies = ruleBodies(css, selector);
    if (bodies.length === 0) throw new Error(`未找到规则 ${selector}`);
    return bodies.join("\n");
  }

  it("标题栏、左栏、命令面板与起始页的每个新类名都有真实规则", () => {
    const layoutClasses = classTokens(layoutCss);
    const componentClasses = classTokens(componentsCss);
    const required: [Set<string>, string[]][] = [
      [
        layoutClasses,
        [
          ".titlebar",
          ".titlebar-group",
          ".titlebar-context",
          ".titlebar-actions",
          ".titlebar-spacer",
          ".titlebar-brand",
          ".titlebar-palette",
          ".titlebar-macos",
          ".titlebar-window-controls",
          ".titlebar-win-btn",
          ".titlebar-settings",
          ".branch-hint",
          ".sync-group",
          ".sync-btn",
          ".sync-btn-label",
          ".sync-pill",
          ".sync-more-btn",
          ".sync-menu-status",
          ".subtle-count",
          ".pane",
          ".changes",
          ".history-layout",
          ".merge-banner",
          ".welcome-inner",
          ".welcome-brand",
          ".welcome-actions",
          ".welcome-recent",
          ".welcome-empty",
          ".welcome-diagnostic",
          ".welcome-section",
        ],
      ],
      [
        componentClasses,
        [
          ".pane-head",
          ".view-switcher",
          ".history-view",
          ".history-tools",
          ".history-pager",
          ".palette-backdrop",
          ".palette-card",
          ".palette-search",
          ".palette-body",
          ".palette-group",
          ".palette-group-title",
          ".palette-item",
          ".palette-reason",
          ".palette-empty",
        ],
      ],
    ];
    const missing = required.flatMap(([tokens, names]) => names.filter((name) => !tokens.has(name)));
    expect(missing, "以下类名没有对应的样式规则（样式未实现时组件等于裸 DOM）").toEqual([]);
  });

  it("标题栏 40px、交通灯 78px、Windows 三键 46×40 合计 138px 都写进样式", () => {
    expect(layoutCss).toMatch(/--titlebar-height:\s*40px/);
    expect(ruleBody(layoutCss, ".titlebar")).toMatch(/height:\s*var\(--titlebar-height\)/);
    expect(ruleBody(layoutCss, ".titlebar-macos")).toMatch(/padding-left:\s*78px/);
    expect(ruleBody(layoutCss, ".titlebar-window-controls")).toMatch(/width:\s*138px/);
    expect(ruleBody(layoutCss, ".titlebar-window-controls")).toMatch(/height:\s*40px/);
    expect(ruleBody(layoutCss, ".titlebar-win-btn")).toMatch(/width:\s*46px/);
    expect(ruleBody(layoutCss, ".titlebar-win-btn")).toMatch(/height:\s*40px/);
    // 窄窗等后续规则不得在同权重 `.titlebar` 上覆写 padding，否则会冲掉 macOS 78px 安全区与 Windows 右边缘负外边距对齐。
    const afterMacos = layoutCss.slice(layoutCss.indexOf(".titlebar-macos"));
    const laterTitlebar = ruleBodies(afterMacos, ".titlebar").join("\n");
    expect(laterTitlebar, "后续 .titlebar 规则不得覆写 padding").not.toMatch(/\bpadding(?:-(?:left|right|inline(?:-start|-end)?))?\s*:/);
  });

  it("改动和历史的左栏同读 --files，隐藏时收起轨道，且不卸载内容", () => {
    expect(ruleBody(layoutCss, ".changes")).toMatch(/var\(--files\) 1px minmax\(0, 1fr\)/);
    expect(ruleBody(layoutCss, ".history-layout")).toMatch(/var\(--files\) 1px minmax\(0, 1fr\)/);
    expect(ruleBody(layoutCss, '.workspace[data-sidebar="hidden"] .changes')).toMatch(/grid-template-columns:\s*0 0 minmax\(0, 1fr\)/);
    expect(ruleBody(layoutCss, '.workspace[data-sidebar="hidden"] .history-layout')).toMatch(/grid-template-columns:\s*0 0 minmax\(0, 1fr\)/);
    // display:none 会丢滚动位置；visibility 同时让隐藏的控件不可聚焦。
    for (const layout of [".changes", ".history-layout"]) {
      const hidden = ruleBody(layoutCss, `.workspace[data-sidebar="hidden"] ${layout} > .pane`);
      expect(hidden).toMatch(/visibility:\s*hidden/);
      expect(hidden).not.toMatch(/display:\s*none/);
      expect(ruleBody(layoutCss, `.workspace[data-sidebar="hidden"] ${layout} > .resizer`)).toMatch(/visibility:\s*hidden/);
    }
    // 只隐藏左栏右沿那一根：任务文件栏、提交详情文件栏的拖动条在左栏收起后仍要能拖（回归）。
    expect(ruleBodies(layoutCss, '.workspace[data-sidebar="hidden"] .resizer')).toEqual([]);
    expect(ruleBodies(layoutCss, '.workspace[data-sidebar="hidden"] .pane')).toEqual([]);
  });

  it("左栏是贴边平面面板，差异不再是圆角卡片", () => {
    const pane = ruleBody(layoutCss, ".pane");
    expect(pane).toMatch(/background:\s*var\(--surface-2\)/);
    expect(pane).not.toMatch(/border|box-shadow/);
    const flat = ruleBody(componentsCss, ".diff");
    expect(flat).not.toMatch(/(?:^|;)\s*border(?:-radius)?\s*:/);
    expect(flat).not.toMatch(/box-shadow/);
  });

  it("窄左栏里分组动作收成图标，把宽度留给分组标题", () => {
    const narrow = componentsCss.match(/@container file-list \(max-width: 240px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(narrow).toMatch(/\.file-group-action\s*\{[^}]*display:\s*none/);
  });

  it("窄左栏里两个提交按钮上下排列，都不收成图标", () => {
    const narrow = componentsCss.match(/@container composer \(max-width: 300px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(narrow).toMatch(/\.composer-actions\s*\{[^}]*flex-direction:\s*column/);
    expect(narrow, "文字标签不能隐藏").not.toMatch(/composer-push-label|composer-commit-label/);
  });

  it("进度条跟随标题栏高度令牌，不再写死 63/57", () => {
    const line = ruleBody(layoutCss, ".progress-line");
    expect(line).toMatch(/top:\s*var\(--titlebar-height\)/);
    expect(line).not.toMatch(/top:\s*\d+px/);
    expect(layoutCss).not.toMatch(/\.progress-line\s*\{\s*top:\s*\d+px/);
  });

  /**
   * 六个常驻项的样式归属：
   * 1 品牌 .titlebar-brand、2 仓库 .repo-switch、3 分支 .branch-pill、
   * 4 同步 .branch-pill.sync-pill（复用分支 pill 的规则）、5 主题 .icon-btn、
   * 6 设置 .icon-btn.titlebar-settings（复用图标按钮的规则）。
   * 后三项必须在各自追加规则里不写 height，否则六个项又会分叉。
   */
  it("标题栏常驻项（品牌/仓库/分支/命令面板/同步/主题/设置）同高，高度只来自 --titlebar-control", () => {
    const tokensCss = readLayer("tokens.css");
    const control = Number(tokensCss.match(/--titlebar-control:\s*(\d+)px/)?.[1]);
    expect(control, "标题栏控件高度令牌必须是一个实际像素值").toBeGreaterThan(0);
    const owned: [string, string][] = [
      [".titlebar-brand", "品牌标识"],
      [".repo-switch", "仓库"],
      [".branch-pill", "分支（同步 .sync-pill 复用同一规则）"],
      [".titlebar-palette", "命令面板触发入口"],
    ];
    for (const [selector, label] of owned) {
      const body = ruleBody(layoutCss, selector);
      expect(body, `${label}取 --titlebar-control`).toMatch(/height:\s*var\(--titlebar-control\)/);
      expect(body, `${label}不再写死高度`).not.toMatch(/height:\s*\d+px/);
    }
    const iconBtn = layoutCss.match(/\.titlebar \.icon-btn\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(iconBtn, "主题与设置两个图标按钮同高").toMatch(/height:\s*var\(--titlebar-control\)/);
    expect(iconBtn, "标题栏图标按钮不再写死高度").not.toMatch(/height:\s*\d+px/);
    // 同步与设置只追加不涉及高度的声明（.sync-btn/.sync-pill/.sync-more-btn 宽度/内边距、.titlebar-settings 颜色）。
    expect(ruleBody(layoutCss, ".sync-btn"), "平铺同步按钮不另写高度").not.toMatch(/height:/);
    expect(ruleBody(layoutCss, ".sync-pill"), "同步项不另写高度").not.toMatch(/height:/);
    expect(ruleBody(layoutCss, ".sync-more-btn"), "更多同步按钮不另写高度").not.toMatch(/height:/);
    expect(ruleBody(layoutCss, ".titlebar-settings"), "设置项不另写高度").not.toMatch(/height:/);
  });

  it("状态栏按钮命中区按 --statusbar-hit 撑到 24px，26px 条高仍放得下", () => {
    const tokensCss = readLayer("tokens.css");
    const px = (name: string) => Number(tokensCss.match(new RegExp(name + ":\\s*(\\d+)px"))?.[1]);
    const hit = px("--statusbar-hit");
    const barHeight = px("--statusbar-height");
    expect(hit, "命中区不小于 24px（R14 交互目标下限）").toBeGreaterThanOrEqual(24);
    expect(hit, "按钮不能撑破状态栏").toBeLessThan(barHeight);
    expect(ruleBody(layoutCss, ".statusbar")).toMatch(/height:\s*var\(--statusbar-height\)/);
    const button = ruleBody(layoutCss, ".statusbar button.sb-item");
    expect(button).toMatch(/height:\s*var\(--statusbar-hit\)/);
    expect(button, "图标按钮也要有方形命中区").toMatch(/min-width:\s*var\(--statusbar-hit\)/);
    expect(ruleBody(layoutCss, ".statusbar button.sb-item:focus-visible"), "焦点环收在条内，不被 26px 裁掉").toMatch(/outline-offset:\s*-2px/);
  });

  it("900×600 有独立的紧凑版式：只收间距与图标块，条目与占位高度都按紧凑行高", () => {
    const compact = layoutCss.match(/@media \(max-height: 660px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(compact, "缺少 600 高档的紧凑版式").not.toBe("");
    const compactRule = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return compact.match(new RegExp(escaped + "\\s*\\{([^}]*)\\}"))?.[1] ?? "";
    };
    // 取值断言：只检查选择器存在拦不住「紧凑档没生效」或「占位被清零」这类回归。
    expect(compactRule(".welcome"), "外面距收到 8px").toMatch(/padding-block:\s*var\(--space-8\)/);
    expect(compactRule(".welcome-inner"), "组间距收到 12px").toMatch(/gap:\s*var\(--space-12\)/);
    expect(compactRule(".welcome .action-card"), "行式卡片内边距盖过 max-width:960px 那档").toMatch(
      /padding:\s*var\(--space-8\) var\(--space-12\)/,
    );
    expect(compactRule(".welcome-recent"), "列表内边距收到 4px").toMatch(/padding:\s*var\(--space-4\)/);
    expect(compactRule(".welcome-recent button"), "行内边距收到 4px").toMatch(/padding-block:\s*var\(--space-4\)/);
    expect(compactRule(".welcome-section-head"), "标题行收到 24px").toMatch(/min-height:\s*24px/);

    // 搜索占位：必须是按紧凑行高算出的实际高度，不能是 0。
    // 900×600 实测五行 217.95px（行高 40.390625 × 5 + 间隙 2 × 4 + 内边距 4 × 2），占位取 218px；
    // 清零时 .welcome-inner 的 margin:auto 会重新居中，搜索框从 304 跳到 392（88px）。
    const reserved = Number(compactRule(".welcome-recent.searchable").match(/min-height:\s*(\d+)px/)?.[1] ?? NaN);
    expect(reserved, "搜索占位必须是实际像素值，不能继续锁死 min-height: 0").toBe(218);
    expect(compact).not.toMatch(/\.welcome-recent\.searchable\s*\{[^}]*min-height:\s*0\b/);
    // 宽档的占位仍要更高，否则两个断点的五行高度会互相顶。
    expect(layoutCss, "宽档占位保持 257px").toMatch(/\.welcome-recent\.searchable\s*\{[^}]*min-height:\s*257px/);
  });

  it("菜单宽度容得下同步项说明，菜单项不因折行高低不齐", () => {
    expect(ruleBody(componentsCss, ".menu")).toMatch(/min-width:\s*268px/);
  });

  it("窄窗口三个入口仍是一排三列，只改成行式卡片；矮窗口不再隐藏使用提示", () => {
    const narrow = layoutCss.match(/@media \(max-width: 960px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(narrow, "缺少 960 宽档").not.toBe("");
    expect(narrow, "不再把入口堆成单列").not.toMatch(/\.welcome-actions\s*\{[^}]*grid-template-columns/);
    expect(narrow).toMatch(/\.action-card\s*\{[^}]*flex-direction:\s*row/);
    expect(ruleBody(layoutCss, ".welcome-actions")).toMatch(/repeat\(3, minmax\(0, 1fr\)\)/);
    const short = layoutCss.match(/@media \(max-height: 720px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(short, "缺少 720 高档").not.toBe("");
    expect(short).not.toMatch(/\.welcome-foot\s*\{[^}]*display:\s*none/);
  });

  /**
   * 减少动效的可执行事实：普通档确实有位移（否则取消位移是空断言），
   * 减少动效档把它改成 none，并且过渡被 base.css 关掉。
   * 静态截图分不出 :hover 状态，所以这里用样式文本断言补上那部分判别力。
   */
  it("减少动效时卡片悬停不再位移（普通档确实有位移，不是空断言）", () => {
    const normal = ruleBody(layoutCss, ".action-card:hover:not(:disabled)");
    expect(normal, "普通档悬停有 1px 抬升").toMatch(/transform:\s*translateY\(-1px\)/);
    const reduced = layoutCss.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(reduced, "缺少减少动效覆盖").not.toBe("");
    expect(reduced).toMatch(/\.action-card:hover:not\(:disabled\)\s*\{[^}]*transform:\s*none/);
    const baseCss = readLayer("base.css");
    expect(baseCss, "减少动效下全局过渡关闭").toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*transition:\s*none\s*!important/,
    );
  });

  it("命令面板 560px 宽并复用 modal 背板与卡片外壳", () => {
    expect(ruleBody(componentsCss, ".palette-card")).toMatch(/560px/);
    expect(componentsCss).toMatch(/\.palette-backdrop[^{]*\{[^}]*var\(--z-palette\)/);
  });

  /**
   * R1 控件尺寸收敛：分段按钮与小 pill 的主导高度不再散写字面像素，而是引用 tokens.css
   * 的三个共享档位。只断言「同类控件引用同一 token」而不是数值，改一处 token 即可同时校准。
   */
  it("同类分段按钮与小 pill 高度引用共享 token，而不是各处散写像素（R1）", () => {
    const tokensCss = readLayer("tokens.css");
    const px = (name: string) => Number(tokensCss.match(new RegExp(name + ":\\s*(\\d+)px"))?.[1]);
    // 三个档位都是实际像素值，且沿用既有主导取值，收敛不改变现有外观。
    expect(px("--control-segmented"), "分段主体档存在").toBe(24);
    expect(px("--control-pill"), "常规小 pill 档存在").toBe(20);
    expect(px("--control-pill-sm"), "紧凑小 pill 档存在").toBe(17);

    // 真同类才并到 token：分段主体与两处 24px 上下文、chip、ref-pill 各读对应档，不再写死像素。
    for (const selector of [".segmented button", ".file-tools .segmented button", ".stash-files-tools .segmented button", ".view-switcher button"]) {
      const body = ruleBody(componentsCss, selector);
      expect(body, `${selector} 读分段 token`).toMatch(/height:\s*var\(--control-segmented\)/);
      expect(body, `${selector} 不再写死分段高度`).not.toMatch(/height:\s*\d+px/);
    }
    const chip = ruleBody(componentsCss, ".chip");
    expect(chip, "chip 读常规小 pill token").toMatch(/height:\s*var\(--control-pill\)/);
    expect(chip).not.toMatch(/height:\s*\d+px/);
    const refPill = ruleBody(componentsCss, ".ref-pill");
    expect(refPill, "ref-pill 读紧凑小 pill token").toMatch(/height:\s*var\(--control-pill-sm\)/);
    expect(refPill).not.toMatch(/height:\s*\d+px/);

    // 不同上下文意图刻意保留各自取值，不被误并进 token：工具条分段 22px。
    expect(ruleBody(componentsCss, ".diff-toolbar .segmented button"), "差异工具条分段保持 22px").toMatch(/height:\s*22px/);
    // 视图切换改为紧凑分段：与普通分段同高，按内容取宽，不再铺满左栏。
    expect(ruleBody(componentsCss, ".view-switcher"), "视图切换不铺满左栏").not.toMatch(/flex:\s*1\b/);
  });

  /**
   * R1 关闭颜色辨识后的类别区分：ref-pill 可见文字只有引用名、branch 与 head 还共用分支图标，
   * 仅靠语义色不足以区分，所以 head（虚/实描边）与当前分支（实描边）各带一圈非颜色形状线索，
   * 普通 branch 不带。去掉描边只损失该线索而非装饰（R9）。chip 则靠始终可见的类别文字区分，
   * 不额外加形状——此处断言 chip 规则没有被塞进纯装饰描边。
   */
  it("ref-pill 的分支/HEAD/当前分支除颜色外还有形状线索，chip 靠文字不加装饰（R1/R9）", () => {
    const branch = ruleBody(componentsCss, ".ref-pill.branch");
    const current = ruleBody(componentsCss, ".ref-pill.branch.current");
    const head = ruleBody(componentsCss, ".ref-pill.head");
    // 普通分支不带描边；HEAD 与当前分支各带一圈 inset 描边作为形状线索。
    expect(branch, "普通分支不加形状线索").not.toMatch(/box-shadow/);
    expect(head, "HEAD 带非颜色形状线索").toMatch(/box-shadow:\s*inset/);
    expect(current, "当前分支带非颜色形状线索").toMatch(/box-shadow:\s*inset/);
    // chip 分类不塞纯装饰描边：类别由始终可见的文字承担。
    expect(ruleBody(componentsCss, ".chip"), "chip 主体不加装饰描边").not.toMatch(/box-shadow/);
  });
});

