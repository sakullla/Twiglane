import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import type { ProjectLocation } from "../src/lib/batch-sync";
import type { WorktreeItem } from "../src/lib/types";
import {
  favoriteDisambiguationHints,
  formatOverviewPath,
  groupLocationsByBranch,
  matchOverview,
  OVERVIEW_GROUPING_STORAGE_KEY,
  readOverviewGrouping,
  saveOverviewGrouping,
} from "../src/lib/overview";

const mock = vi.hoisted(() => ({ overview: vi.fn(), connect: vi.fn(), refreshStatus: vi.fn() }));
vi.mock("../src/lib/api", () => ({
  api: {
    projectBatchSession: mock.connect,
    worktreeOverview: mock.overview,
    refreshStatus: mock.refreshStatus,
  },
}));

import ProjectOverview from "../src/lib/components/ProjectOverview.svelte";
import OverviewNavigation from "../src/lib/components/OverviewNavigation.svelte";
import OverviewInspector from "../src/lib/components/OverviewInspector.svelte";
import BatchPlanDetails from "../src/lib/components/BatchPlanDetails.svelte";

const noop = () => {};
const nextId = () => 1;

function readyItem(path: string, overrides: Partial<WorktreeItem> = {}): WorktreeItem {
  return {
    path,
    branch: "main",
    detached: null,
    linked: false,
    locked: false,
    recent: true,
    mainPath: null,
    upstream: "origin/main",
    ahead: 0,
    behind: 1,
    remoteCheckedAtMs: Date.now(),
    remoteCheckStale: false,
    dirty: false,
    changed: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    checkedAtMs: Date.now(),
    liveRemoteChecked: true,
    status: "ready",
    missing: false,
    note: "",
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.removeItem("twiglane.overviewDensity");
  localStorage.removeItem(OVERVIEW_GROUPING_STORAGE_KEY);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.removeItem("twiglane.overviewDensity");
  localStorage.removeItem(OVERVIEW_GROUPING_STORAGE_KEY);
});

describe("overview.ts 路径段截断、分组持久化与收藏消歧", () => {
  it("formatOverviewPath 按完整路径段截断且绝不半词左裁切", () => {
    expect(formatOverviewPath("/work/short/app")).toBe("/work/short/app");
    const longPath = "/Users/dev/northstar-business-platform/independent-services/service-04";
    const formatted = formatOverviewPath(longPath, 38);
    expect(formatted).toBe("…/independent-services/service-04");
    expect(formatted.startsWith("…/")).toBe(true);
    expect(formatted).not.toContain("usiness-platform");

    const winPath = "C:\\Users\\dev\\northstar-business-platform\\independent-services\\service-04";
    expect(formatOverviewPath(winPath, 38)).toBe("…\\independent-services\\service-04");

  });

  it("分组设置安全持久化并默认回退", () => {
    expect(readOverviewGrouping()).toBe("flat");
    saveOverviewGrouping("branch");
    expect(localStorage.getItem(OVERVIEW_GROUPING_STORAGE_KEY)).toBe("branch");
    expect(readOverviewGrouping()).toBe("branch");
    localStorage.setItem(OVERVIEW_GROUPING_STORAGE_KEY, "invalid");
    expect(readOverviewGrouping()).toBe("flat");
  });

  it("favoriteDisambiguationHints 支持仅收藏 1 个同名仓库时跨 allLocations 消歧", () => {
    const favorites: ProjectLocation[] = [
      { key: "1", host: "本机", name: "demo", displayPath: "/work/alpha/demo", path: "/work/alpha/demo" },
      { key: "2", host: "本机", name: "demo", displayPath: "/work/beta/demo", path: "/work/beta/demo" },
      { key: "3", host: "本机", name: "unique-svc", displayPath: "/work/svc/unique-svc", path: "/work/svc/unique-svc" },
    ];
    const hints = favoriteDisambiguationHints(favorites);
    expect(hints.get("1")).toBe("alpha");
    expect(hints.get("2")).toBe("beta");
    expect(hints.has("3")).toBe(false);

    // 仅收藏 /work/beta/demo，但项目全量位置里还有另一个名为 demo 的仓库
    const singleFav: ProjectLocation[] = [
      { key: "beta", host: "本机", name: "demo", displayPath: "/work/beta/demo", path: "/work/beta/demo", favorite: true },
    ];
    const allLocations: ProjectLocation[] = [
      { key: "twiglane", host: "本机", name: "demo", displayPath: "C:/Users/dev/project/twiglane", path: "C:/Users/dev/project/twiglane" },
      ...singleFav,
    ];
    const crossHints = favoriteDisambiguationHints(singleFav, allLocations);
    expect(crossHints.get("beta")).toBe("beta");
  });

  it("matchOverview 支持 branch:<分支名> 结构化筛选，groupLocationsByBranch 按分支聚合", () => {
    const a: ProjectLocation = { key: "/a", path: "/a", host: "本机", name: "a", displayPath: "/a" };
    const b: ProjectLocation = { key: "/b", path: "/b", host: "本机", name: "b", displayPath: "/b" };
    const c: ProjectLocation = { key: "/c", path: "/c", host: "本机", name: "c", displayPath: "/c" };
    const stA = readyItem("/a", { branch: "feature/modern-ui" });
    const stB = readyItem("/b", { branch: "main" });
    const stC = readyItem("/c", { branch: null, detached: "1a2b3c4" });

    expect(matchOverview(a, stA, ["branch:modern"])).toBe(true);
    expect(matchOverview(b, stB, ["branch:modern"])).toBe(false);
    expect(matchOverview(b, stB, ["branch:"])).toBe(true);

    const groups = groupLocationsByBranch([a, b, c], new Map([["/a", stA], ["/b", stB], ["/c", stC]]));
    expect(groups.map((g) => [g.label, g.rows.length])).toEqual([
      ["feature/modern-ui", 1],
      ["main", 1],
      ["分离头指针", 1],
    ]);
  });
});

describe("ProjectOverview UX 升级（选中/焦点分离、CTA 层级、恢复动作、快捷键与 EmptyState）", () => {
  const sampleLocations: ProjectLocation[] = [
    {
      key: "/Users/dev/northstar-business-platform/core/twiglane",
      path: "/Users/dev/northstar-business-platform/core/twiglane",
      host: "本机",
      name: "twiglane",
      displayPath: "/Users/dev/northstar-business-platform/core/twiglane",
    },
    {
      key: "/Users/dev/northstar-business-platform/independent-services/service-04",
      path: "/Users/dev/northstar-business-platform/independent-services/service-04",
      host: "本机",
      name: "service-04",
      displayPath: "/Users/dev/northstar-business-platform/independent-services/service-04",
    },
    {
      key: "/Users/dev/northstar-business-platform/independent-services/missing-svc",
      path: "/Users/dev/northstar-business-platform/independent-services/missing-svc",
      host: "本机",
      name: "missing-svc",
      displayPath: "/Users/dev/northstar-business-platform/independent-services/missing-svc",
    },
    {
      key: "/Users/dev/northstar-business-platform/independent-services/broken-svc",
      path: "/Users/dev/northstar-business-platform/independent-services/broken-svc",
      host: "本机",
      name: "broken-svc",
      displayPath: "/Users/dev/northstar-business-platform/independent-services/broken-svc",
    },
    {
      key: "ssh://prod/srv/edge-api",
      path: "ssh://prod/srv/edge-api",
      host: "SSH · prod",
      projectHostId: "prod",
      name: "edge-api",
      displayPath: "/srv/edge-api",
    },
  ];

  it("分离批量勾选态与聚焦态、降级添加仓库按钮、只显示有数量的筛选、提供按段路径截断", async () => {
    mock.overview.mockResolvedValue({
      items: [
        readyItem(sampleLocations[0].path!, { dirty: true, changed: 3, conflicted: 0 }),
        readyItem(sampleLocations[1].path!, { dirty: false, changed: 0, conflicted: 0 }),
        readyItem(sampleLocations[2].path!, { status: "missing", missing: true, note: "原目录已移动或删除" }),
        readyItem(sampleLocations[3].path!, { status: "unknown", dirty: null, note: "无法读取索引" }),
      ],
    });
    const onManage = vi.fn();
    const onOpenSelectedTabs = vi.fn();
    const onRefreshSelectedSsh = vi.fn();
    const onRemoveLocation = vi.fn();
    const onRelocateLocation = vi.fn();

    const { container } = render(ProjectOverview, {
      locations: sampleLocations,
      layout: "workbench",
      title: "北辰业务平台 · 多仓库",
      nextId,
      currentPath: null,
      blockedReason: null,
      onManage,
      onOpenSelectedTabs,
      onRefreshSelectedSsh,
      onRemoveLocation,
      onRelocateLocation,
      onWriting: noop,
    });

    await waitFor(() =>
      expect(screen.getByLabelText("选择 service-04 " + sampleLocations[1].displayPath)).toHaveProperty("disabled", false),
    );

    // 1. 顶部「+ 添加仓库」降级为 btn-secondary，不与底部批量主 CTA 争抢强调色
    const addBtn = screen.getByRole("button", { name: "添加仓库" });
    expect(addBtn.classList.contains("btn-secondary")).toBe(true);
    expect(addBtn.classList.contains("btn-primary")).toBe(false);

    // 2. 只显示有数量的筛选。待核对收在菜单里
    expect([...container.querySelectorAll<HTMLElement>("[data-filter-chip]")].map((chip) => chip.dataset.filterChip))
      .toEqual(["dirty", "sync", "issues"]);

    // 3. 长路径按完整路径段截断，完整路径保留在 title 中
    const pathEl = screen.getByText("…/independent-services/service-04");
    expect(pathEl.closest("[title]")?.getAttribute("title")).toBe(sampleLocations[1].displayPath);

    // 4. 勾选第 2 行不会把第 1 行与第 2 行混成同一状态：chosen 与 focused 分离
    await fireEvent.click(screen.getByLabelText("选择 service-04 " + sampleLocations[1].displayPath));
    const listItems = container.querySelectorAll<HTMLElement>(".location");
    expect(listItems[0].dataset.focused).toBe("true");
    expect(listItems[0].dataset.chosen).toBeUndefined();
    expect(listItems[1].dataset.chosen).toBe("true");
    expect(listItems[1].dataset.focused).toBeUndefined();

    // 样式源码确保 .location.chosen 使用中性表面而非紫色 --accent-soft/--accent-softer
    const overviewSource = readFileSync(path.resolve(__dirname, "../src/lib/components/ProjectOverview.svelte"), "utf8");
    expect(overviewSource).toMatch(/\.location\.chosen\s*\{[^}]*background:\s*var\(--surface-2\)/);
    expect(overviewSource).toMatch(/\.location\.focused\s*\{[^}]*box-shadow:\s*inset 2px 0 0 var\(--accent\)/);

    // 5. 批量底部出现「在标签页中打开 (1)」，顶部出现「刷新选中 SSH (1)」
    await fireEvent.click(screen.getByRole("button", { name: "在标签页中打开 (1)" }));
    expect(onOpenSelectedTabs).toHaveBeenCalledWith([sampleLocations[1]]);
    await fireEvent.click(screen.getByRole("button", { name: "刷新选中 SSH (1)" }));
    expect(onRefreshSelectedSsh).toHaveBeenCalledWith([sampleLocations[4]]);

    // 6. 缺失行与读取失败行提供行内快速恢复按钮
    await fireEvent.click(screen.getByRole("button", { name: "重新关联 missing-svc" }));
    expect(onRelocateLocation).toHaveBeenCalledWith(sampleLocations[2]);
    await fireEvent.click(screen.getByRole("button", { name: "移除缺失位置 missing-svc" }));
    expect(onRemoveLocation).toHaveBeenCalledWith(sampleLocations[2]);
    const retryCallsBefore = mock.overview.mock.calls.length;
    await fireEvent.click(screen.getByRole("button", { name: "重试读取 broken-svc" }));
    await waitFor(() => expect(mock.overview.mock.calls.length).toBeGreaterThan(retryCallsBefore));

    // 7. 统一行高
    expect([...container.querySelectorAll<HTMLElement>(".location")].every((row) => row.style.height === "44px")).toBe(true);

    // 8. 点击分支快速筛选；支持按分支分组与组内全选
    await fireEvent.click(screen.getAllByRole("button", { name: "按分支 main 筛选" })[0]);
    expect(screen.getByLabelText("搜索仓库或分支")).toHaveProperty("value", "branch:main");
    await fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(container.querySelector("[data-overview-status]")?.textContent).toContain("显示 2 / 共 5");
    expect(screen.queryByRole("button", { name: /预览批量/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(screen.getByLabelText("搜索仓库或分支")).toHaveProperty("value", "");

    await fireEvent.click(screen.getByRole("button", { name: "显示选项" }));
    await fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "按分支" }));
    expect(localStorage.getItem(OVERVIEW_GROUPING_STORAGE_KEY)).toBe("branch");
    const mainGroup = container.querySelector('[data-branch-group="branch:main"]')!;
    expect(mainGroup).toBeTruthy();
    expect(mainGroup.textContent).toContain("(2)");
    // 组内全选勾选 main 组两个可用仓库
    await fireEvent.click(screen.getByLabelText("全选分支 main 中的 2 个可用位置"));
    expect(screen.getByLabelText("选择 twiglane " + sampleLocations[0].displayPath)).toHaveProperty("checked", true);
    expect(screen.getByLabelText("选择 service-04 " + sampleLocations[1].displayPath)).toHaveProperty("checked", true);
  });

  it("支持键盘优先快捷键（j/k、x、i/Space、Enter、/、Esc）与无匹配 EmptyState", async () => {
    const two = sampleLocations.slice(0, 2);
    mock.overview.mockResolvedValue({ items: two.map((row) => readyItem(row.path!)) });
    const onOpenRepo = vi.fn();

    const { container } = render(ProjectOverview, {
      locations: two,
      layout: "workbench",
      nextId,
      currentPath: null,
      blockedReason: null,
      onOpenRepo,
      onWriting: noop,
    });

    await waitFor(() => expect(screen.getByLabelText("选择 twiglane " + two[0].displayPath)).toHaveProperty("disabled", false));

    const firstRow = screen.getByRole("button", { name: /查看 twiglane/ });
    const secondRow = screen.getByRole("button", { name: /查看 service-04/ });
    firstRow.focus();

    // j / k 导航行
    await fireEvent.keyDown(firstRow, { key: "j" });
    await waitFor(() => expect(document.activeElement).toBe(secondRow));

    // x 切换批量勾选
    await fireEvent.keyDown(secondRow, { key: "x" });
    expect(screen.getByLabelText("选择 service-04 " + two[1].displayPath)).toHaveProperty("checked", true);

    // k 返回上一行
    await fireEvent.keyDown(secondRow, { key: "k" });
    await waitFor(() => expect(document.activeElement).toBe(firstRow));

    // 在容器上按 Space 切换 Inspector 显示与关闭
    const section = container.querySelector<HTMLElement>("section.overview")!;
    await fireEvent.keyDown(section, { key: " " });
    expect(await screen.findByLabelText("仓库详情 twiglane")).toBeTruthy();
    await fireEvent.keyDown(section, { key: "Escape" });
    expect(screen.queryByLabelText("仓库详情 twiglane")).toBeNull();

    // Enter 打开当前聚焦仓库
    await fireEvent.keyDown(firstRow, { key: "Enter" });
    expect(onOpenRepo).toHaveBeenCalledWith(two[0].path, undefined);

    // / 聚焦搜索框，输入不匹配词后呈现统一 EmptyState
    await fireEvent.keyDown(firstRow, { key: "/" });
    const search = screen.getByLabelText("搜索仓库或分支");
    expect(document.activeElement).toBe(search);
    await fireEvent.input(search, { target: { value: "no-such-repo-xyz" } });
    expect(container.querySelector(".empty-state")).toBeTruthy();
    expect(screen.getByText("没有匹配的仓库位置")).toBeTruthy();

    // Esc 清空搜索词
    await fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveProperty("value", "");
  });
});

describe("总览精简后的显示、状态与勾选规则", () => {
  const rows: ProjectLocation[] = ["clean", "dirty", "unread", "local-only", "detached"].map((name) => ({
    key: "/w/" + name, path: "/w/" + name, displayPath: "/w/" + name, host: "本机", name, repositoryId: name, favorite: name === "dirty",
  }));
  const items = () => [
    readyItem("/w/clean", { behind: 0 }),
    readyItem("/w/dirty", { behind: 0, dirty: true, changed: 2, remoteCheckStale: true }),
    readyItem("/w/unread", { behind: 0, dirty: null }),
    readyItem("/w/local-only", { upstream: null, ahead: null, behind: null, remoteCheckedAtMs: null }),
    readyItem("/w/detached", { branch: null, detached: "1a2b3c4", upstream: null, ahead: null, behind: null }),
  ];
  const mount = (extra: Record<string, unknown> = {}) => render(ProjectOverview, {
    locations: rows, layout: "workbench", nextId, currentPath: null, blockedReason: null, onWriting: noop,
    onOpenRepo: noop, onFavorite: noop, ...extra,
  });
  const row = (name: string) => screen.getByLabelText(new RegExp("^查看 " + name)).closest<HTMLElement>(".location")!;
  const box = (name: string) => screen.getByLabelText(`选择 ${name} /w/${name}`);
  const loaded = () => waitFor(() => expect(box("clean")).toHaveProperty("disabled", false));
  const chips = () => [...document.querySelectorAll<HTMLElement>("[data-filter-chip]")].map((chip) => chip.dataset.filterChip);

  it.each(["compact", "comfortable", "{bad"])("忽略旧的密度偏好 %s，也不改写它", async (value) => {
    localStorage.setItem("twiglane.overviewDensity", value);
    mock.overview.mockResolvedValue({ items: items() });
    mount();
    await loaded();
    expect(row("clean").style.height).toBe("44px");
    expect(screen.queryByRole("button", { name: /紧凑|舒适/ })).toBeNull();
    expect(localStorage.getItem("twiglane.overviewDensity")).toBe(value);
  });

  it("干净一致的行没有状态文字，其他状态说明清楚，收藏标记常显而行内操作预留位置", async () => {
    mock.overview.mockResolvedValue({ items: items() });
    mount();
    await loaded();
    const facts = (name: string) => [...row(name).querySelectorAll(".fact, .tracking")].map((el) => el.textContent?.trim()).join("");
    expect(facts("clean")).toBe("");
    expect(facts("dirty")).toBe("2 个改动");
    expect(facts("unread")).toBe("改动未知");
    expect(facts("local-only")).toBe("无上游");
    expect(row("detached").querySelector(".branch")?.textContent).toContain("游离 1a2b3c4");
    expect(row("clean").querySelector(".favorite")?.classList.contains("quiet")).toBe(true);
    expect(row("dirty").querySelector(".favorite")?.classList.contains("quiet")).toBe(false);
    expect(row("clean").querySelector("[data-row-open]"), "隐藏时仍占位").toBeTruthy();
  });

  it("只有勾选行提示远程记录过期或未核对", async () => {
    mock.overview.mockResolvedValue({ items: items() });
    mount();
    await loaded();
    expect(document.querySelector("[data-remote-note]")).toBeNull();
    for (const name of ["clean", "dirty", "local-only"]) await fireEvent.click(box(name));
    expect(row("clean").querySelector("[data-remote-note]")).toBeNull();
    expect(row("dirty").querySelector("[data-remote-note]")?.textContent).toBe("远程核对已过期");
    expect(row("local-only").querySelector("[data-remote-note]")?.textContent).toBe("远程未核对");
  });

  it("正在使用的筛选归零后保留，切换后消失", async () => {
    mock.overview.mockResolvedValue({ items: items() });
    mount();
    await loaded();
    expect(chips()).toEqual(["dirty"]);
    const chip = document.querySelector<HTMLElement>('[data-filter-chip="dirty"]')!;
    chip.focus();
    await fireEvent.click(chip);
    mock.overview.mockResolvedValue({ items: items().map((item) => ({ ...item, dirty: false, changed: 0 })) });
    await fireEvent.click(screen.getByRole("button", { name: "刷新本机" }));
    await waitFor(() => expect(chip.textContent).toContain("0"));
    expect(chips()).toEqual(["dirty"]);
    chip.focus();
    await fireEvent.click(chip);
    expect(chips()).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "显示选项" })));
  });

  it("显示菜单用方向键操作，偏离默认时写明状态并可一次清除", async () => {
    mock.overview.mockResolvedValue({ items: items() });
    mount();
    await loaded();
    const button = screen.getByRole("button", { name: "显示选项" });
    button.focus();
    await fireEvent.keyDown(button, { key: "ArrowDown" });
    const menu = await screen.findByRole("menu", { name: "显示" });
    expect([...menu.querySelectorAll('[role="menuitemcheckbox"]')].map((item) => item.getAttribute("aria-label"))).toEqual([
      "默认排序", "异常优先", "按名称", "不分组", "按分支", "全部状态", "有改动 1", "有冲突", "待同步", "异常", "待核对 3",
    ]);
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("默认排序"));
    for (const key of ["ArrowDown", "ArrowDown", "Enter"]) await fireEvent.keyDown(document.activeElement!, { key });
    expect(button.getAttribute("aria-label")).toBe("显示选项：按名称");
    expect(button.textContent).toContain("按名称");
    await fireEvent.click(screen.getByRole("button", { name: "恢复默认显示" }));
    expect(button.getAttribute("aria-label")).toBe("显示选项");
    expect(screen.queryByRole("button", { name: "恢复默认显示" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it("详情默认收起，展开后按范围记住，再次收起同样记住", async () => {
    mock.overview.mockResolvedValue({ items: items() });
    const memory = {};
    const reopen = async () => {
      cleanup();
      mount({ memory });
      await loaded();
    };
    await reopen();
    expect(screen.queryByLabelText(/^仓库详情 /)).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "切换仓库详情" }));
    expect(screen.getByLabelText(/^仓库详情 /)).toBeTruthy();
    await reopen();
    expect(screen.getByLabelText(/^仓库详情 /)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "关闭详情" }));
    await reopen();
    expect(screen.queryByLabelText(/^仓库详情 /)).toBeNull();
  });

  it("勾选两项再筛掉一项，操作栏提示筛选外数量，快进预览仍列两项", async () => {
    mock.overview.mockResolvedValue({ items: items() });
    mock.connect.mockImplementation(async (path: string) => ({
      preview: vi.fn().mockResolvedValue({ commonId: path, generation: 1, blocker: "没有可快进的提交", commits: [], files: [] }),
      close: vi.fn().mockResolvedValue(undefined), apply: vi.fn(),
    }));
    mount();
    await loaded();
    expect(document.querySelector(".foot")).toBeNull();
    await fireEvent.click(box("clean"));
    await fireEvent.click(box("dirty"));
    await fireEvent.click(document.querySelector('[data-filter-chip="dirty"]')!);
    expect(screen.queryByLabelText("选择 clean /w/clean")).toBeNull();
    expect(screen.getByRole("button", { name: "已选 2 个位置 · 1 个在筛选外" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "预览批量拉取（仅快进）" }));
    await waitFor(() => expect(document.querySelectorAll(".preview-row")).toHaveLength(2));
    expect(mock.connect).toHaveBeenCalledTimes(2);
  });
});

describe("总览长清单按 44px 行高虚拟滚动", () => {
  it("滚动、翻页、首尾定位和返回恢复都落在同一行高上", async () => {
    const size = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("rows") ? 440 : 0;
    });
    try {
      const many: ProjectLocation[] = Array.from({ length: 150 }, (_, index) => {
        const path = "/w/svc-" + String(index).padStart(3, "0");
        return { key: path, path, displayPath: path, host: "本机", name: path.slice(3) };
      });
      mock.overview.mockImplementation(async (paths: string[]) => ({ items: paths.map((path) => readyItem(path)) }));
      const memory = {};
      const mount = () => render(ProjectOverview, {
        locations: many, layout: "workbench", nextId, currentPath: null, blockedReason: null, onWriting: noop, memory,
      });
      const list = () => document.querySelector<HTMLElement>(".rows")!;
      const shown = () => [...document.querySelectorAll<HTMLElement>(".location")];
      const focused = () => document.querySelector<HTMLElement>(".location.focused")!;
      const key = (name: string) => fireEvent.keyDown(focused().querySelector(".inspect")!, { key: name });
      mount();
      await waitFor(() => expect(screen.getByLabelText("选择 svc-000 /w/svc-000")).toHaveProperty("disabled", false));
      expect(document.querySelector<HTMLElement>(".row-content")!.style.height).toBe(150 * 44 + "px");
      expect(shown().length).toBeLessThan(30);

      list().scrollTop = 60 * 44;
      await fireEvent.scroll(list());
      const at = shown().find((row) => row.getAttribute("aria-posinset") === "61")!;
      expect(at.style.top).toBe(60 * 44 + "px");

      await key("PageDown");
      expect(focused().getAttribute("aria-posinset"), "440px 视口翻 9 行，留一行衔接").toBe("10");
      await key("End");
      expect(focused().getAttribute("aria-posinset")).toBe("150");
      expect(focused().style.top).toBe(149 * 44 + "px");
      await key("PageUp");
      expect(focused().getAttribute("aria-posinset")).toBe("141");

      list().scrollTop = 135 * 44;
      await fireEvent.scroll(list());
      cleanup();
      mount();
      await waitFor(() => expect(list().scrollTop).toBe(135 * 44));
      expect(focused().getAttribute("aria-posinset")).toBe("141");
      await waitFor(() => expect(document.activeElement).toBe(focused().querySelector(".inspect")));
    } finally {
      size.mockRestore();
    }
  });
});

describe("OverviewInspector 快捷操作行与批量选区主按钮降级", () => {
  it("提供复制、目录、终端、刷新快捷操作，批量勾选时降级打开仓库主按钮", async () => {
    const row: ProjectLocation = {
      path: "/code/service",
      key: "/code/service",
      host: "本机",
      displayPath: "/code/service",
      name: "service",
    };
    const status = readyItem("/code/service", { behind: 0 });
    const onReveal = vi.fn();
    const onOpenTerminal = vi.fn();
    const onCopyPath = vi.fn();
    const onRefresh = vi.fn();

    const { rerender } = render(OverviewInspector, {
      row,
      status,
      nextId,
      busy: false,
      current: false,
      demotePrimary: false,
      onClose: noop,
      onOpen: noop,
      onRefresh,
      onManage: noop,
      onFetch: noop,
      onFastForward: noop,
      onReveal,
      onOpenTerminal,
      onCopyPath,
    });

    const openBtn = screen.getByRole("button", { name: "打开仓库" });
    expect(openBtn.classList.contains("btn-primary")).toBe(true);

    await fireEvent.click(screen.getByRole("button", { name: "复制仓库路径" }));
    expect(onCopyPath).toHaveBeenCalledWith(row);
    await fireEvent.click(screen.getByRole("button", { name: "在文件管理器中显示" }));
    expect(onReveal).toHaveBeenCalledWith(row);
    await fireEvent.click(screen.getByRole("button", { name: "在终端中打开" }));
    expect(onOpenTerminal).toHaveBeenCalledWith(row);
    await fireEvent.click(screen.getByRole("button", { name: "刷新仓库状态" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // 批量勾选激活时降级为次级按钮，避免与底部批量拉取主按钮竞争
    await rerender({ demotePrimary: true });
    expect(screen.getByRole("button", { name: "打开仓库" }).classList.contains("btn-secondary")).toBe(true);

    // 省略可选回调时优雅隐藏对应快捷按钮
    await rerender({ onReveal: undefined, onOpenTerminal: undefined });
    expect(screen.queryByRole("button", { name: "在文件管理器中显示" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在终端中打开" })).toBeNull();
  });

  it("提供 onOpenFile 时将工作区改动文件渲染为可点击入口并传出仓库与文件路径", async () => {
    const row: ProjectLocation = {
      path: "/code/service",
      key: "/code/service",
      host: "本机",
      displayPath: "/code/service",
      name: "service",
    };
    const status = readyItem("/code/service", { dirty: true, changed: 1 });
    const onOpenFile = vi.fn();
    mock.connect.mockResolvedValue({
      preview: vi.fn().mockResolvedValue({
        generation: 7,
        targetOid: null,
        token: null,
        branch: "main",
        upstream: "origin/main",
        commits: [],
      }),
      close: vi.fn().mockResolvedValue(undefined),
      apply: vi.fn(),
    });
    mock.refreshStatus.mockResolvedValue({
      generation: 7,
      branch: { name: "main" },
      files: [{ path: "src/App.svelte", unstaged: "modified", unmerged: false, untracked: false }],
    });

    render(OverviewInspector, {
      row,
      status,
      nextId,
      busy: false,
      current: false,
      onClose: noop,
      onOpen: noop,
      onRefresh: noop,
      onManage: noop,
      onFetch: noop,
      onFastForward: noop,
      onOpenFile,
    });

    const fileBtn = await screen.findByRole("button", { name: /src\/App\.svelte/ });
    await fireEvent.click(fileBtn);
    expect(onOpenFile).toHaveBeenCalledWith(row, "src/App.svelte");
  });
});

describe("OverviewNavigation 同名收藏消歧与 BatchPlanDetails EmptyState", () => {
  it("同名收藏跨 allLocations 渲染父目录提示，且项目标签采用单行省略避免孤字折行", () => {
    const favorites: ProjectLocation[] = [
      { key: "b", host: "本机", name: "demo", displayPath: "/work/beta/demo", path: "/work/beta/demo", favorite: true },
    ];
    const allLocations: ProjectLocation[] = [
      { key: "a", host: "本机", name: "demo", displayPath: "C:/Users/dev/project/twiglane", path: "C:/Users/dev/project/twiglane" },
      ...favorites,
    ];
    const { container } = render(OverviewNavigation, {
      projects: [],
      scope: "favorites",
      openCount: 0,
      recentCount: 0,
      favorites,
      allLocations,
      disabled: false,
      onScope: noop,
      onOpen: noop,
      onManage: noop,
    });
    const hints = Array.from(container.querySelectorAll("[data-favorite-hint]")).map((el) => el.textContent?.trim());
    expect(hints).toEqual(["beta"]);

    const navSource = readFileSync(path.resolve(__dirname, "../src/lib/components/OverviewNavigation.svelte"), "utf8");
    expect(navSource).toMatch(/\.project-label\s*\{[^}]*white-space:\s*nowrap/);
    expect(navSource).not.toMatch(/-webkit-line-clamp:\s*2/);
  });

  it("BatchPlanDetails 筛选无结果时渲染统一 EmptyState", async () => {
    const { container } = render(BatchPlanDetails, {
      plan: {
        commonId: "c1",
        token: "t1",
        generation: 1,
        headOid: "a".repeat(40),
        targetOid: "b".repeat(40),
        branch: "main",
        upstream: "origin/main",
        blocker: null,
        commits: Array.from({ length: 14 }, (_, i) => ({
          oid: String(i).padStart(40, "0"),
          authorName: "Dev",
          summary: `feat: item ${i}`,
          authorEmail: "dev@example.com",
          authoredAt: 1000,
          parents: [],
          labels: [],
        })),
        files: [],
      },
      planned: true,
      open: true,
      onToggle: noop,
    });

    const input = screen.getByLabelText("筛选本仓提交与文件");
    await fireEvent.input(input, { target: { value: "not-found-token" } });
    expect(container.querySelector(".empty-state")).toBeTruthy();
    expect(screen.getByText("没有匹配的提交或文件")).toBeTruthy();
  });
});
