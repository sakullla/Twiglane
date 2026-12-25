import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOSED_TABS_LIMIT,
  OPEN_TABS_STORAGE_KEY,
  createRepoTabsStore,
  isSafePersistedTabPath,
  tabDisplayHints,
  type RepoTab,
} from "../src/lib/repo-tabs.svelte";
import type {
  BranchRecord,
  BranchTrack,
  DiffResponse,
  FilePreview,
  OpenedRepository,
  StashApplyResult,
  StashBranchResult,
  StashDetail,
  StashRecord,
  StatusSnapshot,
  SubmoduleEntry,
  TagRecord,
  WorktreeItem,
} from "../src/lib/types";

const mocks = vi.hoisted(() => ({
  stashDetail: vi.fn(),
  stashFileDiff: vi.fn(),
  applyStash: vi.fn(),
  popStash: vi.fn(),
  stashBranch: vi.fn(),
  deleteStash: vi.fn(),
  stashRestoreFilePreview: vi.fn(),
  stashRestoreFile: vi.fn(),
  filePreview: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({
  api: {
    stashDetail: mocks.stashDetail,
    stashFileDiff: mocks.stashFileDiff,
    applyStash: mocks.applyStash,
    popStash: mocks.popStash,
    stashBranch: mocks.stashBranch,
    deleteStash: mocks.deleteStash,
    stashRestoreFilePreview: mocks.stashRestoreFilePreview,
    stashRestoreFile: mocks.stashRestoreFile,
    filePreview: mocks.filePreview,
  },
  remoteHasCapability: () => true,
  remoteHasFeature: () => true,
}));

import RepoTabBar from "../src/lib/components/RepoTabBar.svelte";
import WorkbenchSidebar, { SIDEBAR_SECTIONS_STORAGE_KEY } from "../src/lib/components/WorkbenchSidebar.svelte";
import StashInlineView from "../src/lib/components/StashInlineView.svelte";

const PNG_DATA =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function makeSnapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    generation: 2,
    branch: {
      name: "main",
      detached: false,
      unborn: false,
      headOid: "a".repeat(40),
      upstream: "origin/main",
      ahead: 2,
      behind: 1,
      liveRemoteChecked: true,
      remoteCheckedAtMs: Date.now(),
      remoteCheckStale: false,
    },
    files: [
      { path: "src/app.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
      { path: "src/conflict.ts", originalPath: null, staged: "unmerged", unstaged: "unmerged", untracked: false, unmerged: true },
    ],
    ...overrides,
  };
}

function makeOpened(repoPath = "/repos/twiglane"): OpenedRepository {
  return {
    summary: { name: "twiglane", path: repoPath },
    generation: 1,
    snapshot: makeSnapshot({ files: [] }),
    draft: "",
    watchDegraded: false,
  };
}

function makeWorktreeItem(overrides: Partial<WorktreeItem> = {}): WorktreeItem {
  return {
    path: "/repos/twiglane-wt",
    mainPath: "/repos/twiglane",
    branch: "feature/tabs",
    detached: null,
    missing: false,
    linked: true,
    locked: false,
    recent: true,
    dirty: true,
    changed: 3,
    staged: 1,
    unstaged: 2,
    untracked: 0,
    conflicted: 0,
    upstream: "origin/feature/tabs",
    ahead: 1,
    behind: 0,
    liveRemoteChecked: true,
    remoteCheckedAtMs: Date.now(),
    remoteCheckStale: false,
    status: "ready",
    note: "",
    checkedAtMs: Date.now(),
    ...overrides,
  };
}

function makeStashRecord(overrides: Partial<StashRecord> = {}): StashRecord {
  return {
    oid: "1234567890abcdef1234567890abcdef12345678",
    message: "WIP: 侧栏与标签栏联调",
    committedAt: Math.floor(Date.now() / 1000) - 300,
    ...overrides,
  };
}

function createDragEvent(type: string, dataTransfer?: Partial<DataTransfer>): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const store = new Map<string, string>();
  const dt = {
    effectAllowed: "all",
    dropEffect: "move",
    setData: (format: string, value: string) => store.set(format, value),
    getData: (format: string) => store.get(format) ?? "",
    ...dataTransfer,
  };
  Object.defineProperty(event, "dataTransfer", { value: dt });
  return event;
}

describe("R3：多仓库标签状态（repo-tabs.svelte.ts）", () => {
  it("批次读回只更新目标主机的后台标签，不改本机同路径、其他主机或活动标签", () => {
    const store = createRepoTabsStore(memoryStorage());
    const paths = ["/srv/app", "ssh://one/srv/app", "ssh://two/srv/app", "/active"];
    for (const path of paths) store.openTab({ path, status: { behind: 1 } });
    const verified = makeWorktreeItem({ path: paths[1], behind: 0 });
    store.updateFromWorktreeItems([verified]);
    expect(store.findTab(paths[1])?.behind).toBe(1);
    store.updateFromWorktreeItems([verified, makeWorktreeItem({ path: "/active", behind: 0 })], { verifiedBatch: true });
    expect(paths.map((path) => store.findTab(path)?.behind)).toEqual([1, 0, 1, 1]);
    expect(store.activePath).toBe("/active");
  });

  it("支持多本机/工作树/远端标签去重、状态汇总、同名与 worktree 线索、关闭恢复与安全持久化", () => {
    const storage = memoryStorage();
    const store = createRepoTabsStore(storage);

    const a = store.openTab({ path: "/work/alpha/app", name: "app" });
    const b = store.openTab({
      path: "/work/beta/app",
      name: "app",
      linked: true,
      mainPath: "/work/alpha/app",
      status: { branch: "feat/ui" },
    });
    const remote = store.openTab({
      path: "ssh://host-1/srv/app",
      name: "app",
      host: "alice@prod.example:22",
      remotePath: "/srv/app",
    });

    expect(store.tabs).toHaveLength(3);
    expect(store.activeKey).toBe(remote.key);

    // 重复打开归一化后同一路径不会产生重复标签
    store.openTab({ path: "/work/alpha/app/" });
    expect(store.tabs).toHaveLength(3);
    expect(store.activePath).toBe("/work/alpha/app");

    // 路径差异与 worktree 线索
    const hints = tabDisplayHints(store.tabs);
    expect(hints.get(a.key)).toContain("alpha");
    expect(hints.get(b.key)).toContain("worktree");
    expect(hints.get(b.key)).toContain("feat/ui");

    // 持久化清单不含凭据或远端 host 地址
    const persistedRaw = storage.map.get(OPEN_TABS_STORAGE_KEY) ?? "";
    expect(persistedRaw).not.toContain("alice@prod.example");
    expect(JSON.parse(persistedRaw)).toEqual(["/work/alpha/app", "/work/beta/app", "ssh://host-1/srv/app"]);
    expect(isSafePersistedTabPath("https://token:secret@github.com/org/repo.git")).toBe(false);
    expect(isSafePersistedTabPath("ssh://host-1/srv/app")).toBe(true);

    // 活动快照与后台本机工作树状态同步（不覆写活动标签与远端标签）
    store.updateFromSnapshot("/work/alpha/app", makeSnapshot());
    expect(store.activeTab?.dirtyCount).toBe(2);
    expect(store.activeTab?.conflictCount).toBe(1);
    expect(store.activeTab?.ahead).toBe(2);
    expect(store.activeTab?.behind).toBe(1);

    store.updateFromWorktreeItems([
      makeWorktreeItem({ path: "/work/alpha/app", changed: 99 }),
      makeWorktreeItem({ path: "/work/beta/app", changed: 4, ahead: 3, behind: 1 }),
    ]);
    // 活动标签保持 snapshot 值（2），后台本机标签更新为 4
    expect(store.findTab("/work/alpha/app")?.dirtyCount).toBe(2);
    expect(store.findTab("/work/beta/app")?.dirtyCount).toBe(4);
    expect(store.findTab("/work/beta/app")?.ahead).toBe(3);

    // 后台脏编辑草稿识别（支持 R2 切回旧架构确认）
    store.updateTabFlags("/work/beta/app", { hasUnsavedEdits: true });
    expect(store.backgroundDirtyTabs.map((t) => t.path)).toEqual(["/work/beta/app"]);

    // 快捷切签与相对切签
    expect(store.activateByShortcut(2)?.path).toBe("/work/beta/app");
    expect(store.activateRelative(1)?.path).toBe("ssh://host-1/srv/app");

    // 总览模式切换
    store.openOverview();
    expect(store.overviewActive).toBe(true);
    store.activateTab("/work/alpha/app");
    expect(store.overviewActive).toBe(false);

    // 关闭与恢复最近关闭标签
    const closedResult = store.closeTab("/work/alpha/app");
    expect(closedResult.closed?.path).toBe("/work/alpha/app");
    expect(store.tabs).toHaveLength(2);
    expect(store.canReopenClosed).toBe(true);

    const reopened = store.reopenLastClosed();
    expect(reopened?.path).toBe("/work/alpha/app");
    expect(store.tabs[0]?.path).toBe("/work/alpha/app");
    expect(store.activePath).toBe("/work/alpha/app");
  });

  it("损坏的 localStorage 内容自动降级，恢复栈遵守上限且重水合有效路径", () => {
    const storage = memoryStorage();
    storage.setItem(OPEN_TABS_STORAGE_KEY, "{not-valid-json");
    const broken = createRepoTabsStore(storage);
    expect(broken.hydrateFromStorage()).toEqual([]);

    storage.setItem(
      OPEN_TABS_STORAGE_KEY,
      JSON.stringify(["/repos/one", "https://user:pass@evil.example/repo", "/repos/two"]),
    );
    const hydrated = createRepoTabsStore(storage);
    hydrated.hydrateFromStorage([{ name: "OneRepo", path: "/repos/one", openedAtMs: 100 }]);
    expect(hydrated.tabs.map((t) => ({ path: t.path, name: t.name }))).toEqual([
      { path: "/repos/one", name: "OneRepo" },
      { path: "/repos/two", name: "two" },
    ]);

    // 恢复栈受 CLOSED_TABS_LIMIT 上限保护
    for (let i = 0; i < CLOSED_TABS_LIMIT + 5; i += 1) {
      hydrated.openTab({ path: `/repos/item-${i}` });
      hydrated.closeTab(`/repos/item-${i}`);
    }
    expect(hydrated.closedStack).toHaveLength(CLOSED_TABS_LIMIT);
  });
});

describe("R3：多仓库标签栏组件（RepoTabBar.svelte）", () => {
  function sampleTabs(): RepoTab[] {
    const store = createRepoTabsStore(null);
    store.openTab({
      path: "/repos/core/api",
      name: "api",
      status: { branch: "main", dirtyCount: 3, conflictCount: 0, ahead: 2, behind: 1 },
    });
    store.openTab({
      path: "/repos/wt/api",
      name: "api",
      linked: true,
      mainPath: "/repos/core/api",
      status: { branch: "fix/leak", dirtyCount: 1, conflictCount: 2, ahead: 0, behind: 0 },
    });
    store.updateTabFlags("/repos/wt/api", { hasUnsavedEdits: true, hasActiveTerminal: true });
    return store.tabs;
  }

  it("渲染固定总览入口、状态摘要、键盘切签、恢复关闭与横向溢出搜索弹层", async () => {
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onReopenClosed = vi.fn();
    const onAddRepo = vi.fn();
    const onOpenOverview = vi.fn();
    const tabs = sampleTabs();

    render(RepoTabBar, {
      tabs,
      activePath: "/repos/core/api",
      overviewActive: false,
      overviewBadge: 2,
      closedCount: 1,
      platform: "macos",
      onSelectTab,
      onCloseTab,
      onReopenClosed,
      onAddRepo,
      onOpenOverview,
    });

    // macOS 左侧 78px 窗口控制区安全让位类生效
    const bar = document.querySelector("[data-repo-tabbar]")!;
    expect(bar.classList.contains("repo-tabbar-macos")).toBe(true);
    const barSource = readFileSync(path.resolve(__dirname, "../src/lib/components/RepoTabBar.svelte"), "utf8");
    expect(barSource).toMatch(/\.repo-tabbar-macos\s*\{[^}]*padding-left:\s*78px/);
    expect(barSource).toMatch(/\.repo-tabbar-windows\s*\{[^}]*padding-right:\s*138px/);

    // 总览入口与状态徽标
    const overviewBtn = screen.getByRole("button", { name: /总览/ });
    await fireEvent.click(overviewBtn);
    expect(onOpenOverview).toHaveBeenCalledTimes(1);

    // 改动数 / 冲突数 / ↑↓ / 未保存编辑点 / 活跃终端
    const renderedTabs = screen.getAllByRole("tab");
    expect(renderedTabs).toHaveLength(2);
    expect(renderedTabs[0].getAttribute("aria-selected")).toBe("true");
    expect(within(renderedTabs[0]).getByText("3")).toBeTruthy();
    expect(within(renderedTabs[0]).getByText("↑2")).toBeTruthy();
    expect(within(renderedTabs[0]).getByText("↓1")).toBeTruthy();
    expect(within(renderedTabs[1]).getByText("!2")).toBeTruthy();
    expect(renderedTabs[1].querySelector("[data-tab-dirty-edits]")).toBeTruthy();
    expect(renderedTabs[1].querySelector("[data-tab-terminal]")).toBeTruthy();

    // 点击切签与中键关闭
    await fireEvent.click(renderedTabs[1]);
    expect(onSelectTab).toHaveBeenCalledWith("/repos/wt/api");
    await fireEvent(renderedTabs[1], new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(onCloseTab).toHaveBeenCalledWith("/repos/wt/api");

    // 键盘方向键切换焦点
    renderedTabs[0].focus();
    await fireEvent.keyDown(renderedTabs[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(renderedTabs[1]);

    // 快捷键 Alt+2 / Option+2 切签、Ctrl+Tab 轮换与 ⌘⇧T 恢复最近关闭标签（不占用 ⌘1..5 视图快捷键）
    await fireEvent.keyDown(window, { key: "2", metaKey: true });
    expect(onSelectTab).toHaveBeenCalledTimes(1); // 仍为之前点击触发的 1 次，⌘2 不切签
    await fireEvent.keyDown(window, { key: "2", altKey: true });
    expect(onSelectTab).toHaveBeenLastCalledWith("/repos/wt/api");
    await fireEvent.keyDown(window, { key: "™", code: "Digit2", altKey: true });
    expect(onSelectTab).toHaveBeenLastCalledWith("/repos/wt/api");
    await fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(onSelectTab).toHaveBeenLastCalledWith("/repos/wt/api");
    await fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
    expect(onSelectTab).toHaveBeenLastCalledWith("/repos/wt/api");
    await fireEvent.keyDown(window, { key: "T", metaKey: true, shiftKey: true });
    expect(onReopenClosed).toHaveBeenCalledTimes(1);

    // + 打开/新建仓库按钮
    await fireEvent.click(screen.getByRole("button", { name: "打开或新建仓库" }));
    expect(onAddRepo).toHaveBeenCalledTimes(1);

    // 横向溢出下拉列表筛选并选择标签
    await fireEvent.click(screen.getByRole("button", { name: "已打开仓库标签列表" }));
    const searchInput = await screen.findByPlaceholderText("筛选已打开的仓库标签…");
    await fireEvent.input(searchInput, { target: { value: "fix/leak" } });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    await fireEvent.click(within(options[0]).getByRole("button", { name: /fix\/leak/ }));
    expect(onSelectTab).toHaveBeenLastCalledWith("/repos/wt/api");
  });

  it("隔离输入框/.xterm/IME/浮层快捷键，总览态保留 roving tabindex，关闭末签重置溢出弹层并复用去重徽标", async () => {
    const store = createRepoTabsStore(null);
    store.openTab({ path: "/repos/alpha", name: "alpha" });
    store.openTab({ path: "/repos/apex", name: "apex" });
    const tabs = store.tabs;
    const onSelectTab = vi.fn();
    const onReopenClosed = vi.fn();

    const { rerender } = render(RepoTabBar, {
      tabs,
      activePath: "/repos/alpha",
      overviewActive: true,
      closedCount: 1,
      platform: "other",
      onSelectTab,
      onCloseTab: vi.fn(),
      onReopenClosed,
      onAddRepo: vi.fn(),
      onOpenOverview: vi.fn(),
    });

    // 1. overviewActive=true 时，roving tabindex 仍保留一个可 Tab 进入的仓库标签
    const renderedTabs = screen.getAllByRole("tab");
    expect(renderedTabs[0].getAttribute("tabindex")).toBe("0");
    expect(renderedTabs[1].getAttribute("tabindex")).toBe("-1");

    // activePath 不在 tabs 中时回退到首签可聚焦
    await rerender({
      tabs,
      activePath: "/repos/nonexistent",
      overviewActive: true,
      closedCount: 1,
      platform: "other",
      onSelectTab,
      onCloseTab: vi.fn(),
      onReopenClosed,
      onAddRepo: vi.fn(),
      onOpenOverview: vi.fn(),
    });
    expect(screen.getAllByRole("tab")[0].getAttribute("tabindex")).toBe("0");

    // 2. 输入框、内置终端（.xterm）、IME 组合态与命令面板浮层均拦截全局标签快捷键
    const input = document.createElement("input");
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const xtermInner = document.createElement("div");
    xterm.appendChild(xtermInner);
    const palette = document.createElement("div");
    palette.setAttribute("role", "dialog");
    palette.setAttribute("aria-modal", "true");
    document.body.append(input, xterm);
    try {
      await fireEvent.keyDown(input, { key: "2", altKey: true });
      await fireEvent.keyDown(input, { key: "T", ctrlKey: true, shiftKey: true });
      await fireEvent.keyDown(xtermInner, { key: "2", altKey: true });
      await fireEvent.keyDown(xtermInner, { key: "Tab", ctrlKey: true });
      await fireEvent.keyDown(window, { key: "2", altKey: true, isComposing: true });
      await fireEvent.keyDown(window, { key: "Process", altKey: true, keyCode: 229 });
      document.body.appendChild(palette);
      await fireEvent.keyDown(window, { key: "2", altKey: true });
      expect(onSelectTab).not.toHaveBeenCalled();
      expect(onReopenClosed).not.toHaveBeenCalled();
    } finally {
      input.remove();
      xterm.remove();
      palette.remove();
    }

    // 3. 溢出列表复用主标签栏去重后的 badgeLetters（同首字母 alpha/apex 去重为 L/P，而非 A/A），且弹层打开期间拦截切签快捷键
    const mainBadges = Array.from(document.querySelectorAll(".repo-tab-main .repo-tab-badge")).map((el) =>
      el.textContent?.trim(),
    );
    expect(mainBadges).toEqual(["L", "P"]);
    await fireEvent.click(screen.getByRole("button", { name: "已打开仓库标签列表" }));
    await fireEvent.keyDown(window, { key: "2", altKey: true });
    expect(onSelectTab).not.toHaveBeenCalled();
    const overflowBadges = Array.from(document.querySelectorAll(".repo-overflow-pick .repo-tab-badge")).map((el) =>
      el.textContent?.trim(),
    );
    expect(overflowBadges).toEqual(mainBadges);

    // 4. 在溢出弹层打开期间关闭最后一个标签（tabs=[]）后再新开标签，溢出弹层不会自发重新弹出
    await rerender({
      tabs: [],
      activePath: null,
      overviewActive: false,
      closedCount: 2,
      platform: "other",
      onSelectTab,
      onCloseTab: vi.fn(),
      onReopenClosed,
      onAddRepo: vi.fn(),
      onOpenOverview: vi.fn(),
    });
    await rerender({
      tabs: [tabs[0]],
      activePath: tabs[0].path,
      overviewActive: false,
      closedCount: 1,
      platform: "other",
      onSelectTab,
      onCloseTab: vi.fn(),
      onReopenClosed,
      onAddRepo: vi.fn(),
      onOpenOverview: vi.fn(),
    });
    expect(screen.queryByPlaceholderText("筛选已打开的仓库标签…")).toBeNull();
  });

  it("Windows 平台预留右侧 138px 控制区，禁用态不触发快捷切签", async () => {
    const onSelectTab = vi.fn();
    render(RepoTabBar, {
      tabs: sampleTabs(),
      activePath: "/repos/core/api",
      platform: "windows",
      disabled: true,
      disabledReason: "写入在途，稍后再试",
      onSelectTab,
      onCloseTab: vi.fn(),
      onAddRepo: vi.fn(),
      onOpenOverview: vi.fn(),
    });

    const bar = document.querySelector("[data-repo-tabbar]")!;
    expect(bar.classList.contains("repo-tabbar-windows")).toBe(true);
    await fireEvent.keyDown(window, { key: "2", altKey: true });
    await fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(onSelectTab).not.toHaveBeenCalled();
  });
});

describe("R4 / R8：统一可折叠 Git 对象侧栏（WorkbenchSidebar.svelte）", () => {
  beforeEach(() => {
    localStorage.removeItem(SIDEBAR_SECTIONS_STORAGE_KEY);
  });

  afterEach(() => {
    localStorage.removeItem(SIDEBAR_SECTIONS_STORAGE_KEY);
  });

  function sampleSidebarProps() {
    const branches: BranchRecord[] = [
      { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null, targetOid: "a".repeat(40) },
      { name: "feature/auth", remote: false, current: false, upstream: "origin/feature/auth", worktree: null, targetOid: "b".repeat(40) },
      { name: "feature/tabs", remote: false, current: false, upstream: null, worktree: null, targetOid: "c".repeat(40) },
      { name: "origin/main", remote: true, current: false, upstream: null, worktree: null, targetOid: "a".repeat(40) },
      { name: "origin/release/v2", remote: true, current: false, upstream: null, worktree: null, targetOid: "d".repeat(40) },
    ];
    const tracking: BranchTrack[] = [
      { name: "main", upstream: "origin/main", ahead: 1, behind: 0, gone: false },
      { name: "feature/auth", upstream: "origin/feature/auth", ahead: 0, behind: 2, gone: false },
    ];
    const stashes: StashRecord[] = [makeStashRecord()];
    const tags: TagRecord[] = [
      { name: "v1.0.0", targetOid: "e".repeat(40), message: "正式发布", createdAt: Math.floor(Date.now() / 1000) - 7200 },
    ];
    const worktrees: WorktreeItem[] = [makeWorktreeItem()];
    const submodules: SubmoduleEntry[] = [
      { path: "vendor/lib", oid: "f".repeat(40), state: "pointerChanged", recordedOid: "1".repeat(40) },
    ];
    return { branches, tracking, stashes, tags, worktrees, submodules };
  }

  it("整合一级视图切换、5 个可折叠分组记忆、斜杠分组、快速过滤与点击联动", async () => {
    const onSelectView = vi.fn();
    const onFocusRef = vi.fn();
    const onSelectStash = vi.fn();
    const onOpenWorktree = vi.fn();
    const onOpenSubmodule = vi.fn();
    const data = sampleSidebarProps();

    render(WorkbenchSidebar, {
      activeView: "changes",
      changedCount: 5,
      hasReviewSource: true,
      reviewCount: 2,
      currentBranch: "main",
      defaultBranch: "main",
      ...data,
      onSelectView,
      onFocusRef,
      onSelectStash,
      onOpenWorktree,
      onOpenSubmodule,
    });

    // 一级视图切换（改动/历史/文件/审查）
    expect(screen.getByRole("button", { name: /改动/ }).getAttribute("aria-current")).toBe("page");
    await fireEvent.click(screen.getByRole("button", { name: /历史/ }));
    expect(onSelectView).toHaveBeenCalledWith("history");
    await fireEvent.click(screen.getByRole("button", { name: /审查/ }));
    expect(onSelectView).toHaveBeenCalledWith("review");

    // 斜杠分组（feature/*）存在，点击展开后看到 feature/auth
    const featureGroup = document.querySelector<HTMLButtonElement>("[data-branch-group='local:feature']")!;
    expect(featureGroup).toBeTruthy();
    expect(featureGroup.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(featureGroup);
    expect(featureGroup.getAttribute("aria-expanded")).toBe("true");

    // 点击本地分支触发历史引用聚焦
    await fireEvent.click(within(document.querySelector("[data-branch-row='feature/auth']")!).getByText("auth"));
    expect(onFocusRef).toHaveBeenCalledWith({ kind: "local", name: "feature/auth", oid: "b".repeat(40) });

    // 点击储藏触发内联储藏预览
    await fireEvent.click(screen.getByText("WIP: 侧栏与标签栏联调"));
    expect(onSelectStash).toHaveBeenCalledWith(data.stashes[0]);

    // 展开标签分组并持久化到 localStorage["twiglane.sidebarSections"]
    const tagsToggle = within(document.querySelector("[data-sidebar-section='tags']")!).getByRole("button", { name: /标签/ });
    expect(tagsToggle.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(tagsToggle);
    expect(tagsToggle.getAttribute("aria-expanded")).toBe("true");
    const saved = JSON.parse(localStorage.getItem(SIDEBAR_SECTIONS_STORAGE_KEY) ?? "{}");
    expect(saved.tags).toBe(true);

    // 点击标签聚焦历史
    await fireEvent.click(screen.getByText("v1.0.0"));
    expect(onFocusRef).toHaveBeenLastCalledWith({ kind: "tag", name: "v1.0.0", oid: "e".repeat(40) });

    // 展开工作树与子模块并点击
    const wtToggle = within(document.querySelector("[data-sidebar-section='worktrees']")!).getByRole("button", { name: /工作树与子模块/ });
    await fireEvent.click(wtToggle);
    await fireEvent.click(screen.getByText("feature/tabs"));
    expect(onOpenWorktree).toHaveBeenCalledWith("/repos/twiglane-wt");
    await fireEvent.click(screen.getByText("vendor/lib"));
    expect(onOpenSubmodule).toHaveBeenCalledWith(data.submodules[0]);

    // 快速筛选自动展开匹配分组并支持清除筛选
    const filterInput = screen.getByLabelText("筛选侧栏 Git 对象");
    await fireEvent.input(filterInput, { target: { value: "release/v2" } });
    expect(document.querySelector("[data-remote-branch-row='origin/release/v2']")).toBeTruthy();

    await fireEvent.input(filterInput, { target: { value: "not-exists-xyz" } });
    expect(document.querySelector("[data-sidebar-no-match]")).toBeTruthy();
    await fireEvent.click(within(document.querySelector("[data-sidebar-no-match]")!).getByRole("button", { name: "清除筛选" }));
    expect((filterInput as HTMLInputElement).value).toBe("");
  });

  it("分支拖拽到当前分支仅弹出合并/变基预览确认入口，绝不静默写入，并提供键盘菜单对等路径", async () => {
    const onMergeBranch = vi.fn();
    const onRebaseBranch = vi.fn();
    const data = sampleSidebarProps();

    render(WorkbenchSidebar, {
      activeView: "history",
      currentBranch: "main",
      branchGroups: false,
      ...data,
      onSelectView: vi.fn(),
      onMergeBranch,
      onRebaseBranch,
    });

    const sourceRow = document.querySelector<HTMLElement>("[data-branch-row='feature/auth']")!;
    const currentRow = document.querySelector<HTMLElement>("[data-branch-drop-target='current']")!;
    expect(sourceRow.getAttribute("draggable")).toBe("true");
    expect(currentRow.getAttribute("draggable")).toBe("false");

    // 1. 拖拽 feature/auth 到 main：松手只弹出菜单，不触发回调
    const dragStart = createDragEvent("dragstart");
    await fireEvent(sourceRow, dragStart);
    await fireEvent(currentRow, createDragEvent("dragover"));
    expect(currentRow.getAttribute("data-drop-active")).toBe("true");
    await fireEvent(currentRow, createDragEvent("drop"));

    expect(onMergeBranch).not.toHaveBeenCalled();
    expect(onRebaseBranch).not.toHaveBeenCalled();

    const mergeOption = await screen.findByRole("menuitem", { name: "合并 feature/auth 到 main…" });
    const rebaseOption = screen.getByRole("menuitem", { name: "将 main 变基到 feature/auth…" });
    expect(mergeOption).toBeTruthy();
    expect(rebaseOption).toBeTruthy();

    // 选择取消不触发任何写入或预览，且焦点返回当前分支内部按钮（.wb-row-main）
    await fireEvent.click(screen.getByRole("menuitem", { name: "取消" }));
    expect(onMergeBranch).not.toHaveBeenCalled();
    expect(onRebaseBranch).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(currentRow.querySelector(".wb-row-main"));

    // 2. 再次拖拽并显式选择「合并 …」才触发预览回调
    await fireEvent(sourceRow, createDragEvent("dragstart"));
    await fireEvent(currentRow, createDragEvent("drop"));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "合并 feature/auth 到 main…" }));
    expect(onMergeBranch).toHaveBeenCalledWith("feature/auth");

    // 3. 键盘/菜单对等路径：通过分支的「更多操作」按钮同样触发变基预览
    const moreBtn = screen.getByRole("button", { name: "分支 feature/auth 更多操作" });
    await fireEvent.click(moreBtn);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "将 main 变基到此分支…" }));
    expect(onRebaseBranch).toHaveBeenCalledWith("feature/auth");

    // 4. 非法拖拽（尝试拖拽当前分支自身）被拦截并展示就地提示，不触发写入
    await fireEvent(currentRow, createDragEvent("dragstart"));
    expect(document.querySelector("[data-sidebar-drop-hint]")?.textContent).toContain("不能拖拽当前分支到自身");
  });

  it("分支数超过虚拟化阈值时按需窗口渲染，滚动后筛选或列表缩短不会出现空白", async () => {
    const manyBranches: BranchRecord[] = Array.from({ length: 240 }, (_, index) => ({
      name: index === 0 ? "main" : `branch-${String(index).padStart(3, "0")}`,
      remote: false,
      current: index === 0,
      upstream: null,
      worktree: null,
      targetOid: "a".repeat(40),
    }));

    const { rerender } = render(WorkbenchSidebar, {
      activeView: "history",
      currentBranch: "main",
      currentRepoPath: "/repos/one",
      branchGroups: false,
      branches: manyBranches,
      stashes: [],
      tags: [],
      onSelectView: vi.fn(),
    });

    const list = document.querySelector<HTMLElement>("[data-sidebar-section='local'] [data-virtualized='true']")!;
    expect(list).toBeTruthy();
    const renderedRows = list.querySelectorAll("[data-branch-row]");
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(60);

    // 滚动到列表深处（scrollTop=5000）后再筛选为仍超过虚拟化阈值的 100 条（branch-100..branch-199）
    list.scrollTop = 5000;
    await fireEvent.scroll(list);
    await fireEvent.input(screen.getByLabelText("筛选侧栏 Git 对象"), { target: { value: "branch-1" } });
    expect(list.scrollTop).toBe(0);
    const filteredRendered = list.querySelectorAll("[data-branch-row]");
    expect(filteredRendered.length).toBeGreaterThan(0);
    expect(document.querySelector("[data-branch-row='branch-100']")).toBeTruthy();

    // 清除筛选后再次滚到底部，直接缩短同仓库分支列表（不改变 filterQuery/currentRepoPath）仍保持钳制不空白
    await fireEvent.input(screen.getByLabelText("筛选侧栏 Git 对象"), { target: { value: "" } });
    list.scrollTop = 5000;
    await fireEvent.scroll(list);
    await rerender({
      activeView: "history",
      currentBranch: "main",
      currentRepoPath: "/repos/one",
      branchGroups: false,
      branches: manyBranches.slice(0, 100),
      stashes: [],
      tags: [],
      onSelectView: vi.fn(),
    });
    expect(list.scrollTop).toBeLessThanOrEqual(100 * 28 - 280);
    expect(list.querySelectorAll("[data-branch-row]").length).toBeGreaterThan(0);

    // 切换仓库时重置虚拟列表滚动位置至 0
    await rerender({
      activeView: "history",
      currentBranch: "main",
      currentRepoPath: "/repos/two",
      branchGroups: false,
      branches: manyBranches.slice(0, 100),
      stashes: [],
      tags: [],
      onSelectView: vi.fn(),
    });
    expect(list.scrollTop).toBe(0);
    expect(list.querySelectorAll("[data-branch-row]").length).toBeGreaterThan(0);

    // 虚拟化列表消除 gap 漂移，保证与 ROW_HEIGHT=28 严格对齐
    const sidebarSource = readFileSync(path.resolve(__dirname, "../src/lib/components/WorkbenchSidebar.svelte"), "utf8");
    expect(sidebarSource).toMatch(/\.wb-list\.virtualized\s*\{[^}]*gap:\s*0/);

    // 筛选仍能精准命中第 90 条分支
    await fireEvent.input(screen.getByLabelText("筛选侧栏 Git 对象"), { target: { value: "branch-090" } });
    expect(document.querySelector("[data-branch-row='branch-090']")).toBeTruthy();
  });
});

describe("R4 / R7 / R8：内联储藏差异预览（StashInlineView.svelte）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function sampleDetail(): StashDetail {
    return {
      generation: 2,
      oid: makeStashRecord().oid,
      message: makeStashRecord().message,
      committedAt: makeStashRecord().committedAt,
      files: [
        {
          path: "src/sidebar.ts",
          originalPath: null,
          status: "modified",
          untracked: false,
          additions: 4,
          deletions: 1,
          binary: false,
        },
        {
          path: "assets/logo.png",
          originalPath: null,
          status: "modified",
          untracked: false,
          binary: true,
          oldSize: 1024,
          newSize: 2048,
        },
      ],
    };
  }

  function sampleCodeDiff(): DiffResponse {
    return {
      generation: 2,
      path: "src/sidebar.ts",
      staged: false,
      binary: false,
      text: null,
      summary: "",
      additions: 1,
      deletions: 1,
      complete: true,
      truncated: false,
      snapshot: "snap-code",
      offset: 0,
      totalLines: 4,
      hunks: [
        { index: 0, header: "@@ -1,2 +1,2 @@ export function loadSidebar()", complete: true, stageable: false, startLine: 0, lineCount: 4 },
      ],
      lines: [
        { kind: "hunk", text: "@@ -1,2 +1,2 @@ export function loadSidebar()", oldNo: null, newNo: null, hunkIndex: 0 },
        { kind: "del", text: "-return false;", oldNo: 1, newNo: null, hunkIndex: 0 },
        { kind: "add", text: "+return true;", oldNo: null, newNo: 1, hunkIndex: 0 },
        { kind: "context", text: " }", oldNo: 2, newNo: 2, hunkIndex: 0 },
      ],
    };
  }

  function sampleImageDiff(): DiffResponse {
    return {
      generation: 2,
      path: "assets/logo.png",
      staged: false,
      binary: true,
      text: null,
      summary: "",
      additions: 0,
      deletions: 0,
      complete: true,
      truncated: false,
      snapshot: "snap-img",
      offset: 0,
      totalLines: 0,
      oldSize: 1024,
      newSize: 2048,
      preview: {
        repository: "/repos/twiglane",
        old: { revision: "a".repeat(40), path: "assets/logo.png" },
        new: { revision: "b".repeat(40), path: "assets/logo.png" },
      },
      hunks: [],
      lines: [],
    };
  }

  it("自动加载储藏文件清单、逐文件代码与图片差异，并支持应用/弹出/建分支/删除确认安全边界", async () => {
    const stash = makeStashRecord();
    mocks.stashDetail.mockResolvedValue(sampleDetail());
    mocks.stashFileDiff.mockImplementation((_repo, _oid, filePath) =>
      Promise.resolve(filePath === "assets/logo.png" ? sampleImageDiff() : sampleCodeDiff()),
    );
    mocks.filePreview.mockResolvedValue({
      generation: 2,
      kind: "image",
      dataUrl: PNG_DATA,
      size: 1024,
      entries: [],
      truncated: false,
      message: "",
      lfsOid: null,
      canDownload: false,
    } satisfies FilePreview);

    const onSnapshot = vi.fn();
    const onNotice = vi.fn();
    const onStashChanged = vi.fn();
    const onClose = vi.fn();
    const onOpenChanges = vi.fn();

    let currentOpened = makeOpened();
    const handleSnapshot = (snapshot: StatusSnapshot) => {
      onSnapshot(snapshot);
      currentOpened = { ...currentOpened, generation: snapshot.generation, snapshot };
      void view.rerender({
        opened: currentOpened,
        stash,
        disabled: false,
        nextId: () => 1,
        onGeneration: vi.fn(),
        onSnapshot: handleSnapshot,
        onFailure: vi.fn(),
        onNotice,
        onOpenChanges,
        onStashChanged,
        onClose,
      });
    };
    const view = render(StashInlineView, {
      opened: currentOpened,
      stash,
      disabled: false,
      nextId: () => 1,
      onGeneration: vi.fn(),
      onSnapshot: handleSnapshot,
      onFailure: vi.fn(),
      onNotice,
      onOpenChanges,
      onStashChanged,
      onClose,
    });

    // 首选文本文件自动展示差异，且文件状态徽标使用统一设计系统 .st 类（而非未定义的 .st-mark）
    await waitFor(() => expect(mocks.stashFileDiff).toHaveBeenCalledWith(
      "/repos/twiglane",
      stash.oid,
      "src/sidebar.ts",
      false,
      2,
      1,
      null,
      0,
      0,
    ));
    const statusBadge = document.querySelector("[data-stash-inline-file='src/sidebar.ts'] .st");
    expect(statusBadge).toBeTruthy();
    expect(document.querySelector(".st-mark")).toBeNull();
    expect(await waitFor(() => {
      const text = document.querySelector(".diff-scroll")?.textContent ?? "";
      expect(text).toContain("return true;");
      return text;
    })).toBeTruthy();

    // 切换至图片文件，直接渲染可视化图片对比（BinaryPreview）
    await fireEvent.click(document.querySelector("[data-stash-inline-file='assets/logo.png']")!);
    expect(await screen.findByAltText("改动前：assets/logo.png")).toBeTruthy();
    expect(await screen.findByAltText("改动后：assets/logo.png")).toBeTruthy();

    // 应用储藏：父组件递增 opened.generation 后，结果横幅与当前选中文件保持不清空且不重复拉取详情
    const applyResult: StashApplyResult = {
      generation: 3,
      oid: stash.oid,
      kept: true,
      operation: "apply",
      conflicted: false,
      conflictPaths: [],
      canAbortMerge: false,
      note: "已应用储藏并保留记录。",
      snapshot: makeSnapshot({ generation: 3 }),
    };
    mocks.applyStash.mockResolvedValue(applyResult);
    await fireEvent.click(document.querySelector("[data-stash-inline-apply]")!);
    await waitFor(() => expect(mocks.applyStash).toHaveBeenCalledTimes(1));
    expect(onNotice).toHaveBeenCalledWith("已应用储藏并保留记录。");
    expect(onSnapshot).toHaveBeenCalledWith(applyResult.snapshot);
    expect(await screen.findByText("已应用储藏并保留记录。")).toBeTruthy();
    expect(mocks.stashDetail).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-stash-inline-file='assets/logo.png']")?.getAttribute("aria-current")).toBe("true");

    // 弹出储藏（冲突时递增 generation，冲突提示与「去处理冲突」按钮在代次更新后仍保留）
    const popConflictResult: StashApplyResult = {
      generation: 4,
      oid: stash.oid,
      kept: true,
      operation: "pop",
      conflicted: true,
      conflictPaths: ["src/sidebar.ts"],
      canAbortMerge: true,
      note: "弹出储藏时发生冲突，已保留原储藏记录。",
      snapshot: makeSnapshot({ generation: 4 }),
    };
    mocks.popStash.mockResolvedValue(popConflictResult);
    await fireEvent.click(document.querySelector("[data-stash-inline-pop]")!);
    await waitFor(() => expect(mocks.popStash).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("弹出储藏时发生冲突，已保留原储藏记录。")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "去处理冲突" }));
    expect(onOpenChanges).toHaveBeenCalledWith("src/sidebar.ts");
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.stashDetail).toHaveBeenCalledTimes(1);

    // 建分支对话框校验与执行
    const branchResult: StashBranchResult = {
      generation: 5,
      oid: stash.oid,
      branch: "feature/from-stash",
      kept: true,
      conflicted: false,
      conflictPaths: [],
      note: "已创建分支 feature/from-stash 并应用储藏。",
      snapshot: makeSnapshot({ generation: 5 }),
    };
    mocks.stashBranch.mockResolvedValue(branchResult);
    await fireEvent.click(document.querySelector("[data-stash-inline-branch]")!);
    await fireEvent.click(screen.getByRole("button", { name: "创建并应用" }));
    expect(await screen.findByText("请先填写合法的分支名称。")).toBeTruthy();
    expect(mocks.stashBranch).not.toHaveBeenCalled();

    const branchInput = screen.getByLabelText("新分支名称");
    await fireEvent.input(branchInput, { target: { value: "feature/from-stash" } });
    await fireEvent.click(screen.getByRole("button", { name: "创建并应用" }));
    await waitFor(() => expect(mocks.stashBranch).toHaveBeenCalledWith("/repos/twiglane", stash.oid, "feature/from-stash", 4, 1));
    expect(onStashChanged).toHaveBeenCalledTimes(2);

    // 删除储藏必须经 ConfirmDialog 二次确认：后台代次刷新不会关闭确认弹窗，取消不删除，确认才删除
    mocks.deleteStash.mockResolvedValue({ generation: 6, preview: {} as never, records: [], snapshot: makeSnapshot({ generation: 6 }) });
    await fireEvent.click(document.querySelector("[data-stash-inline-delete]")!);
    const dialog = await screen.findByRole("dialog", { name: "删除这条储藏记录？" });
    await view.rerender({
      opened: { ...currentOpened, generation: 99 },
      stash,
      disabled: false,
      nextId: () => 1,
      onGeneration: vi.fn(),
      onSnapshot,
      onFailure: vi.fn(),
      onNotice,
      onOpenChanges,
      onStashChanged,
      onClose,
    });
    expect(screen.getByRole("dialog", { name: "删除这条储藏记录？" })).toBeTruthy();
    await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(mocks.deleteStash).not.toHaveBeenCalled();

    await fireEvent.click(document.querySelector("[data-stash-inline-delete]")!);
    const confirmModal = await screen.findByRole("dialog", { name: "删除这条储藏记录？" });
    await fireEvent.click(within(confirmModal).getByRole("button", { name: "确认删除" }));
    await waitFor(() =>
      expect(mocks.deleteStash).toHaveBeenCalledWith("/repos/twiglane", stash.oid, true, 99, 1),
    );
    expect(onStashChanged).toHaveBeenCalledTimes(3);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("详情读取失败时给出错误原因与重试入口，重试后恢复展示", async () => {
    const stash = makeStashRecord();
    mocks.stashDetail
      .mockRejectedValueOnce({ code: "git_failed", message: "读取储藏对象失败" })
      .mockResolvedValueOnce(sampleDetail());
    mocks.stashFileDiff.mockResolvedValue(sampleCodeDiff());

    render(StashInlineView, {
      opened: makeOpened(),
      stash,
      disabled: false,
      nextId: () => 1,
      onGeneration: vi.fn(),
      onSnapshot: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
    });

    expect(await screen.findByText("读取储藏对象失败")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await waitFor(() => {
      const text = document.querySelector(".diff-scroll")?.textContent ?? "";
      expect(text).toContain("return true;");
      return text;
    })).toBeTruthy();
  });
});
