import { BackgroundTabs } from "../src/lib/background-tabs";
import path from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOSED_TABS_LIMIT,
  OPEN_TABS_STORAGE_KEY,
  createRepoTabsStore,
  filterRepoTabs,
  isSafePersistedTabPath,
  tabDisplayHints,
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
  WorktreeOverview,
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
import WorkbenchSidebar, { SIDEBAR_SECTIONS_STORAGE_KEY } from "../src/lib/components/WorkbenchSidebar.svelte";
import StashInlineView from "../src/lib/components/StashInlineView.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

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
  it("仓库标签去重、损坏恢复、本机与 SSH 隔离", async () => {
    await runSteps([
      ["批次读回只更新目标主机的后台标签，不改本机同路径、其他主机或活动标签", () => {
        const store = createRepoTabsStore(memoryStorage());
        const paths = ["/srv/app", "ssh://one/srv/app", "ssh://two/srv/app", "/active"];
        for (const path of paths) store.openTab({ path, status: { behind: 1 } });
        const verified = makeWorktreeItem({ path: paths[1], behind: 0 });
        store.updateFromWorktreeItems([verified]);
        expect(store.findTab(paths[1])?.behind).toBe(1);
        store.updateFromWorktreeItems([verified, makeWorktreeItem({ path: "/active", behind: 0 })], { verifiedBatch: true });
        expect(paths.map((path) => store.findTab(path)?.behind)).toEqual([1, 0, 1, 1]);
        expect(store.activePath).toBe("/active");
      }],
      ["支持多本机/工作树/远端标签去重、状态汇总、同名与 worktree 线索、关闭恢复与安全持久化", () => {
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
      }],
      ["整理标签只保存一次路径，标签实例、活动检出、未保存文件、总览和关闭记录保持独立", () => {
        const storage = memoryStorage();
        const tabs = createRepoTabsStore(storage);
        const paths = ["/app", "/repo", "ssh://host-1/srv/app", "/closed"];
        paths.forEach((path) => tabs.openTab({ path }));
        tabs.closeTab("/closed");
        tabs.activateTab("/repo");
        tabs.openOverview();
        tabs.updateTabFlags("/app", { hasUnsavedEdits: true, hasActiveTerminal: true });
        const first = tabs.tabs[0];
        const write = vi.spyOn(storage, "setItem");
        for (const target of [0, -1, 3, 1.2, NaN]) expect(tabs.moveTab(first.path, target)).toBe(false);
        expect(tabs.moveTab("/missing", 2)).toBe(false);
        expect(write).not.toHaveBeenCalled();
        expect(tabs.moveTab(first.path, 2)).toBe(true);
        expect(tabs.tabs[2]).toBe(first);
        expect(tabs.dirtyTabs).toEqual([first]);
        expect(tabs.tabs[2].hasActiveTerminal).toBe(true);
        expect(tabs.activePath).toBe("/repo");
        expect(tabs.overviewActive).toBe(true);
        expect(tabs.closedStack.map((tab) => tab.path)).toEqual(["/closed"]);
        const order = ["/repo", "ssh://host-1/srv/app", "/app"];
        expect(write).toHaveBeenCalledExactlyOnceWith(OPEN_TABS_STORAGE_KEY, JSON.stringify(order));
        const next = createRepoTabsStore(storage);
        next.hydrateFromStorage();
        expect(next.tabs.map((tab) => tab.path)).toEqual(order);
        expect(next.activePath).toBeNull();
        expect(next.activateByShortcut(3)?.path).toBe("/app");
      }],
      ["恢复只写一次路径清单，读取摘要和激活不反复写存储，不把恢复的标签误当已连接", () => {
        const storage = memoryStorage();
        const paths = ["/repos/r1", "ssh://host-1/srv/app", "/repos/r2", "/repos/gone"];
        storage.setItem(OPEN_TABS_STORAGE_KEY, JSON.stringify(paths));
        const write = vi.spyOn(storage, "setItem");
        const tabs = createRepoTabsStore(storage);
        tabs.hydrateFromStorage();
        expect(tabs.activeKey).toBeNull();
        expect(write).toHaveBeenCalledTimes(1);
        tabs.openTab({ path: paths[3], status: { missing: true } }, { activate: false });
        tabs.openTab({ path: paths[0], status: { dirtyCount: 10 } });
        expect(write).toHaveBeenCalledTimes(1);
        expect(tabs.localReplacement(paths[0])?.path).toBe(paths[2]);
        tabs.closeTab(paths[2]);
        expect(tabs.localReplacement(paths[0])).toBeNull();
        tabs.openTab({ path: paths[2] });
        expect(tabs.tabs.map((tab) => tab.path)).toEqual(paths);
        tabs.openOverview();
        tabs.closeOtherTabs(paths[1]);
        expect(tabs.overviewActive).toBe(true);
        expect(tabs.activeKey).toBeNull();
        while (tabs.canReopenClosed) tabs.reopenLastClosed();
        expect(tabs.tabs.map((tab) => tab.path)).toEqual(paths);
        tabs.forgetTab(paths[3]);
        expect(tabs.canReopenClosed).toBe(false);
      }],
      ["损坏的 localStorage 内容自动降级，恢复栈遵守上限且重水合有效路径", () => {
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
      }],
    ]);
  }, 5 * STEP_TIMEOUT);
});

describe("工作台后台标签读取", () => {
  const result = (...items: WorktreeItem[]): WorktreeOverview => ({ items, checkedAtMs: Date.now() });
  const nextId = () => 1;
  function pendingRead() {
    let resolve!: (overview: WorktreeOverview) => void;
    const promise = new Promise<WorktreeOverview>((finish) => { resolve = finish; });
    return { promise, resolve };
  }

  it("后台标签轮询丢弃失焦、切仓和重开前的响应", async () => {
    await runSteps([
      ["首批失败也会轮到后面的仓库，只读本机后台标签，不接受顺带枚举的工作树", async () => {
        const tabs = createRepoTabsStore(null);
        for (let i = 0; i < 131; i++) tabs.openTab({ path: "/r/" + i });
        tabs.openTab({ path: "ssh://prod/srv/data" });
        tabs.openTab({ path: "/active" });
        const read = vi.fn(async (paths: string[]) => result(...paths.map((path) => makeWorktreeItem({ path })),
          makeWorktreeItem({ path: "/r/130", changed: 90 })));
        read.mockRejectedValueOnce(new Error("timeout"));
        const background = new BackgroundTabs(tabs, read);
        const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
        try {
          await background.poll(nextId);
          expect(tabs.tabs[0].note).toContain("未读到状态");
          await background.poll(nextId);
          expect(read).toHaveBeenCalledTimes(1);
          now.mockReturnValue(130_000);
          await background.poll(nextId);
          expect(tabs.tabs[130].dirtyCount).toBeNull();
          expect(tabs.tabs[65].dirtyCount).toBe(3);
          now.mockReturnValue(160_000);
          await background.poll(nextId);
          expect(read.mock.calls[2][0].slice(0, 3)).toEqual(["/r/128", "/r/129", "/r/130"]);
          expect(new Set(read.mock.calls.flatMap(([paths]) => paths))).toEqual(new Set(tabs.tabs.slice(0, 131).map(t => t.path)));
          for (const [paths] of read.mock.calls) expect(paths.length).toBeLessThanOrEqual(64);
          expect(tabs.activeTab?.dirtyCount).toBeNull();
          expect(tabs.tabs[0].note).toBeNull();
        } finally {
          now.mockRestore();
        }
      }],
      ["阻断重叠轮询，失焦、切仓、批次或关闭重开后旧响应无效", async () => {
        const tabs = createRepoTabsStore(null);
        const paths = ["/one", "/two", "/three", "/four"];
        for (const path of paths) tabs.openTab({ path }, { activate: false });
        const request = pendingRead();
        const read = vi.fn(() => request.promise);
        const background = new BackgroundTabs(tabs, read);
        const polling = background.poll(nextId);
        await background.poll(nextId);
        expect(read).toHaveBeenCalledTimes(1);
        tabs.closeTab("/one");
        tabs.openTab({ path: "/one", status: { dirtyCount: 5 } }, { activate: false });
        tabs.activateTab("/two");
        tabs.updateFromSnapshot("/three", makeSnapshot());
        request.resolve(result(...paths.map(path => makeWorktreeItem({ path, changed: 8 }))));
        await polling;
        expect(paths.map((path) => tabs.findTab(path)?.dirtyCount)).toEqual([5, null, 2, 8]);
        const delayed = background.readLocal(paths, 8);
        background.invalidate();
        tabs.updateFromWorktreeItems([makeWorktreeItem({ path: "/four", changed: 2 })], { verifiedBatch: true });
        await delayed;
        expect(tabs.findTab("/four")?.dirtyCount).toBe(2);
        await expect(background.readLocal(["ssh://prod/srv/data"], 99)).rejects.toThrow("仅支持本机");
        expect(read).toHaveBeenCalledTimes(2);
      }],
      ["复用总览读取，只让较新的同位置请求更新标签，未返回和未知不能沿用旧数量", async () => {
        const tabs = createRepoTabsStore(null);
        for (const path of ["/one", "/two", "/three"]) {
          tabs.openTab({ path, status: { dirtyCount: 4, ahead: 1 } }, { activate: false });
        }
        const delayed = pendingRead();
        const read = vi.fn(async () => result(makeWorktreeItem({ path: "/one", changed: 1 }),
          makeWorktreeItem({ path: "/two", status: "unknown", note: "索引锁定" })));
        read.mockReturnValueOnce(delayed.promise);
        const background = new BackgroundTabs(tabs, read);
        const pending = background.poll(nextId);
        await background.readLocal(["/one", "/two"], 2);
        delayed.resolve(result(makeWorktreeItem({ path: "/one", changed: 45 })));
        await pending;
        expect(tabs.tabs.map(t => t.dirtyCount)).toEqual([1, null, null]);
        expect(tabs.tabs.map(t => t.ahead)).toEqual([1, null, null]);
        expect(tabs.tabs[1].note).toBe("索引锁定");
        expect(filterRepoTabs(tabs.tabs, "待核对", new Map()).map(t => t.path)).toEqual(["/two", "/three"]);
        expect(tabs.tabs[2].checkedAtMs).toBeNull();
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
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

  it("拖拽分支只打开预览，清单过期时禁止检出", async () => {
    await runSteps([
      ["无关的清单变化保留菜单，目标清单失效时关闭旧菜单", async () => {
        const props = {
          currentBranch: "main", ...sampleSidebarProps(), onFocusRef: vi.fn(),
          phases: { branches: "ready" as const, tags: "loading" as const },
        };
        const { rerender } = render(WorkbenchSidebar, props);
        await fireEvent.contextMenu(document.querySelector('[data-branch-row="main"] .wb-row-main')!);
        expect(screen.getByRole("menu")).toBeTruthy();
        await rerender({ phases: { branches: "ready", tags: "failed" } });
        expect(screen.getByRole("menu")).toBeTruthy();
        await rerender({ phases: { branches: "loading", tags: "failed" } });
        expect(screen.queryByRole("menu")).toBeNull();
      }],
      ["未刷新的分支清单仍能查历史，阻止检出并按分组重试", async () => {
        const onRetry = vi.fn();
        const onSwitchBranch = vi.fn();
        const onFocusRef = vi.fn();
        render(WorkbenchSidebar, {
          currentBranch: "main", branchGroups: false, ...sampleSidebarProps(), tags: [],
          phases: { branches: "failed", tags: "loading" }, onRetry, onSwitchBranch, onFocusRef,
        });
        expect(document.querySelector("[data-sidebar-section=tags] .count")?.textContent).toBe("—");
        const entry = document.querySelector<HTMLButtonElement>('[data-branch-row="feature/auth"] .wb-row-main')!;
        await fireEvent.click(entry);
        expect(onFocusRef).toHaveBeenCalledTimes(1);
        await fireEvent.dblClick(entry);
        expect(onSwitchBranch).not.toHaveBeenCalled();
        await fireEvent.click(screen.getByRole("button", { name: "重试读取分支" }));
        expect(onRetry).toHaveBeenCalledWith("branches");
      }],
      ["分支拖拽到当前分支仅弹出合并/变基预览确认入口，绝不静默写入，并提供键盘菜单对等路径", async () => {
        const onMergeBranch = vi.fn();
        const onRebaseBranch = vi.fn();
        const data = sampleSidebarProps();

        render(WorkbenchSidebar, {
          currentBranch: "main",
          branchGroups: false,
          ...data,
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
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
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

  it("储藏预览的应用、弹出与删除要确认，读取失败可重试", async () => {
    await runSteps([
      ["自动加载储藏文件清单、逐文件代码与图片差异，并支持应用/弹出/建分支/删除确认安全边界", async () => {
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
        await fireEvent.click(screen.getByRole("button", { name: "更多储藏操作" }));
        await fireEvent.click(await screen.findByRole("menuitem", { name: "从储藏新建分支…" }));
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
        await fireEvent.click(screen.getByRole("button", { name: "更多储藏操作" }));
        await fireEvent.click(await screen.findByRole("menuitem", { name: "删除储藏…" }));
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

        await fireEvent.click(screen.getByRole("button", { name: "更多储藏操作" }));
        await fireEvent.click(await screen.findByRole("menuitem", { name: "删除储藏…" }));
        const confirmModal = await screen.findByRole("dialog", { name: "删除这条储藏记录？" });
        await fireEvent.click(within(confirmModal).getByRole("button", { name: "确认删除" }));
        await waitFor(() =>
          expect(mocks.deleteStash).toHaveBeenCalledWith("/repos/twiglane", stash.oid, true, 99, 1),
        );
        expect(onStashChanged).toHaveBeenCalledTimes(3);
        expect(onClose).toHaveBeenCalledTimes(1);
      }],
      ["详情读取失败时给出错误原因与重试入口，重试后恢复展示", async () => {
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
      }],
    ]);
  }, 2 * STEP_TIMEOUT);
});
