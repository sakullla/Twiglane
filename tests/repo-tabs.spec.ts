import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import {
  createRepoTabsStore,
  isTabClean,
  OPEN_TABS_STORAGE_KEY,
  PINNED_TABS_STORAGE_KEY,
  type RepoTab,
} from "../src/lib/repo-tabs.svelte";
import RepoTabBar from "../src/lib/components/RepoTabBar.svelte";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

afterEach(cleanup);

describe("多仓库标签固定、批量关闭与安全持久化（repo-tabs.svelte.ts）", () => {
  it("togglePinTab 保持固定标签靠左分组并持久化到独立键，损坏数据自动忽略", () => {
    const storage = memoryStorage();
    const store = createRepoTabsStore(storage);
    store.openTab({ path: "/repos/a", name: "a" });
    store.openTab({ path: "/repos/b", name: "b" });
    store.openTab({ path: "/repos/c", name: "c" });

    // 固定最后一个标签 c：移动到左侧固定分组首位
    const pinned = store.togglePinTab("/repos/c");
    expect(pinned?.pinned).toBe(true);
    expect(store.tabs.map((t) => [t.path, !!t.pinned])).toEqual([
      ["/repos/c", true],
      ["/repos/a", false],
      ["/repos/b", false],
    ]);

    // 再固定 b：紧跟在已固定的 c 之后
    store.togglePinTab("/repos/b");
    expect(store.tabs.map((t) => [t.path, !!t.pinned])).toEqual([
      ["/repos/c", true],
      ["/repos/b", true],
      ["/repos/a", false],
    ]);

    // 持久化清单不含敏感凭据且跨会话恢复固定态
    expect(JSON.parse(storage.map.get(PINNED_TABS_STORAGE_KEY) ?? "[]")).toEqual(["/repos/c", "/repos/b"]);
    const hydrated = createRepoTabsStore(storage);
    hydrated.hydrateFromStorage();
    expect(hydrated.tabs.map((t) => [t.path, !!t.pinned])).toEqual([
      ["/repos/c", true],
      ["/repos/b", true],
      ["/repos/a", false],
    ]);

    // 固定分区与普通分区各自移动，不跨区破坏分组
    expect(hydrated.moveTab("/repos/c", 2)).toBe(false);
    expect(hydrated.moveTab("/repos/a", 0)).toBe(false);
    expect(hydrated.moveTab("/repos/c", 1)).toBe(true);
    expect(hydrated.tabs.map((t) => t.path)).toEqual(["/repos/b", "/repos/c", "/repos/a"]);

    // 取消固定 b：移到未固定分组首位
    hydrated.togglePinTab("/repos/b");
    expect(hydrated.tabs.map((t) => [t.path, !!t.pinned])).toEqual([
      ["/repos/c", true],
      ["/repos/b", false],
      ["/repos/a", false],
    ]);

    // 损坏的 PINNED_TABS_STORAGE_KEY 不阻断恢复
    storage.setItem(PINNED_TABS_STORAGE_KEY, "{broken");
    const safe = createRepoTabsStore(storage);
    safe.hydrateFromStorage();
    expect(safe.tabs).toHaveLength(3);
    expect(safe.pinnedCount).toBe(0);
  });

  it("closeOtherTabs / closeTabsToRight / closeCleanTabs 均跳过固定标签并保护脏/未核对/活跃终端标签", () => {
    const store = createRepoTabsStore(memoryStorage());
    store.openTab({ path: "/repos/pinned-clean", status: { dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0 } });
    store.openTab({ path: "/repos/clean-1", status: { dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0 } });
    store.openTab({ path: "/repos/dirty", status: { dirtyCount: 2, conflictCount: 0, ahead: 0, behind: 0 } });
    store.openTab({ path: "/repos/ahead", status: { dirtyCount: 0, conflictCount: 0, ahead: 1, behind: 0 } });
    store.openTab({ path: "/repos/unchecked" });
    store.openTab({ path: "/repos/unsaved", status: { dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0 } });
    store.openTab({ path: "/repos/term", status: { dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0 } });
    store.openTab({ path: "/repos/clean-2", status: { dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0 } });

    store.togglePinTab("/repos/pinned-clean");
    store.updateTabFlags("/repos/unsaved", { hasUnsavedEdits: true });
    store.updateTabFlags("/repos/term", { hasActiveTerminal: true });

    expect(isTabClean(store.findTab("/repos/pinned-clean")!)).toBe(false);
    expect(isTabClean(store.findTab("/repos/clean-1")!)).toBe(true);
    expect(isTabClean(store.findTab("/repos/dirty")!)).toBe(false);
    expect(isTabClean(store.findTab("/repos/ahead")!)).toBe(false);
    expect(isTabClean(store.findTab("/repos/unchecked")!)).toBe(false);
    expect(isTabClean(store.findTab("/repos/unsaved")!)).toBe(false);
    expect(isTabClean(store.findTab("/repos/term")!)).toBe(false);

    // 关闭干净标签：仅移除 clean-1 与 clean-2
    const closedClean = store.closeCleanTabs();
    expect(closedClean.map((t) => t.path)).toEqual(["/repos/clean-1", "/repos/clean-2"]);
    expect(store.tabs.map((t) => t.path)).toEqual([
      "/repos/pinned-clean",
      "/repos/dirty",
      "/repos/ahead",
      "/repos/unchecked",
      "/repos/unsaved",
      "/repos/term",
    ]);

    // 关闭右侧标签（以 dirty 为锚点）：保留 pinned-clean 与 dirty，移除右侧 4 个
    const closedRight = store.closeTabsToRight("/repos/dirty");
    expect(closedRight.map((t) => t.path)).toEqual(["/repos/ahead", "/repos/unchecked", "/repos/unsaved", "/repos/term"]);
    expect(store.tabs.map((t) => t.path)).toEqual(["/repos/pinned-clean", "/repos/dirty"]);

    // 再新增一个普通标签并关闭其他标签（以它为锚点）：固定标签 pinned-clean 仍被保留
    store.openTab({ path: "/repos/keep" });
    const closedOthers = store.closeOtherTabs("/repos/keep");
    expect(closedOthers.map((t) => t.path)).toEqual(["/repos/dirty"]);
    expect(store.tabs.map((t) => t.path)).toEqual(["/repos/pinned-clean", "/repos/keep"]);
  });

  it("closeTabsToRight 不隐式切换到 SSH 远端标签，关闭后可通过 reopenLastClosed 恢复", () => {
    const storage = memoryStorage();
    const store = createRepoTabsStore(storage);
    store.openTab({ path: "ssh://host/srv/app", name: "remote-app", host: "host", remotePath: "/srv/app" });
    store.openTab({ path: "/repos/local-right", name: "local-right" });
    expect(store.activePath).toBe("/repos/local-right");

    const removed = store.closeTabsToRight("ssh://host/srv/app");
    expect(removed.map((t) => t.path)).toEqual(["/repos/local-right"]);
    expect(store.activeKey).toBeNull();
    expect(JSON.parse(storage.map.get(OPEN_TABS_STORAGE_KEY) ?? "[]")).toEqual(["ssh://host/srv/app"]);

    const reopened = store.reopenLastClosed();
    expect(reopened?.path).toBe("/repos/local-right");
  });
});

describe("RepoTabBar 固定标签、右键扩展菜单、状态提示与空状态", () => {
  function buildTabs(): RepoTab[] {
    const store = createRepoTabsStore(null);
    store.openTab({
      path: "/repos/core",
      name: "core",
      pinned: true,
      status: { branch: "main", dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0, checkedAtMs: 100 },
    });
    store.openTab({
      path: "/repos/web",
      name: "web",
      status: { branch: "feat/ui", dirtyCount: 2, conflictCount: 0, ahead: 1, behind: 0, checkedAtMs: 100 },
    });
    store.openTab({
      path: "/repos/clean-svc",
      name: "clean-svc",
      status: { branch: "main", dirtyCount: 0, conflictCount: 0, ahead: 0, behind: 0, checkedAtMs: 100 },
    });
    store.openTab({
      path: "ssh://dev/srv/api",
      name: "api",
      host: "dev",
      remotePath: "/srv/api",
    });
    return store.tabs;
  }

  it("展示固定标识与取消固定按钮，右键菜单完整暴露扩展操作并正确区分可用态", async () => {
    const tabs = buildTabs();
    const callbacks = {
      onSelectTab: vi.fn(),
      onCloseTab: vi.fn(),
      onTogglePinTab: vi.fn(),
      onCloseOtherTabs: vi.fn(),
      onCloseTabsToRight: vi.fn(),
      onCloseCleanTabs: vi.fn(),
      onRefreshTab: vi.fn(),
      onOpenExternalEditor: vi.fn(),
      onOpenTabTerminal: vi.fn(),
      onRevealTab: vi.fn(),
      onCopyTabPath: vi.fn(),
      onAddRepo: vi.fn(),
      onOpenOverview: vi.fn(),
    };

    render(RepoTabBar, {
      tabs,
      activePath: "/repos/core",
      embedded: true,
      ...callbacks,
    });

    const tabButtons = screen.getAllByRole("tab");
    expect(tabButtons).toHaveLength(4);

    // 固定标签渲染 pin 标记和取消固定按钮，且工具提示区分干净 / 改动 / 未核对
    expect(tabButtons[0].querySelector("[data-tab-pinned]")).toBeTruthy();
    expect(tabButtons[0].getAttribute("title")).toContain("已固定");
    expect(tabButtons[0].getAttribute("title")).toContain("工作区：干净");
    expect(tabButtons[0].getAttribute("title")).toContain("与本地上游记录一致");
    expect(tabButtons[1].getAttribute("title")).toContain("未提交改动：2 个文件");
    expect(tabButtons[3].getAttribute("title")).toContain("状态：尚未核对");

    // 标签只标最重要的一项，待推送留在提示；未核对不能看起来像正常
    expect([...tabButtons[1].querySelectorAll("[data-tab-mark]")].map((mark) => mark.textContent)).toEqual(["2"]);
    expect(tabButtons[1].getAttribute("title")).toContain("待推送 1");
    expect(tabButtons[0].querySelector("[data-tab-mark]")).toBeNull();
    expect(tabButtons[3].querySelector("[data-tab-mark]")?.getAttribute("aria-label")).toBe("状态待核对");

    // 点击固定标签的取消固定按钮
    await fireEvent.click(screen.getByRole("button", { name: "取消固定标签 core" }));
    expect(callbacks.onTogglePinTab).toHaveBeenCalledWith("/repos/core");

    // 右键打开 web 标签的上下文菜单：菜单锚定在标签底边之下且「固定标签」带 pin 图标
    vi.spyOn(tabButtons[1], "getBoundingClientRect").mockReturnValue(new DOMRect(120, 4, 140, 28));
    await fireEvent.contextMenu(tabButtons[1], { clientX: 140, clientY: 16 });
    const pinItem = await screen.findByRole("menuitem", { name: "固定标签" });
    expect(pinItem.querySelector(".context-icon svg")).toBeTruthy();
    const menuEl = document.querySelector<HTMLElement>(".context-menu")!;
    expect(Number.parseFloat(menuEl.style.top)).toBeGreaterThanOrEqual(34);
    await fireEvent.click(pinItem);
    expect(callbacks.onTogglePinTab).toHaveBeenLastCalledWith("/repos/web");

    await fireEvent.contextMenu(tabButtons[1], { clientX: 40, clientY: 20 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: "刷新状态" }));
    expect(callbacks.onRefreshTab).toHaveBeenCalledWith("/repos/web");

    await fireEvent.contextMenu(tabButtons[1], { clientX: 40, clientY: 20 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: "在外部编辑器中打开" }));
    expect(callbacks.onOpenExternalEditor).toHaveBeenCalledWith("/repos/web");

    await fireEvent.contextMenu(tabButtons[1], { clientX: 40, clientY: 20 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: "在终端中打开" }));
    expect(callbacks.onOpenTabTerminal).toHaveBeenCalledWith("/repos/web");

    await fireEvent.contextMenu(tabButtons[1], { clientX: 40, clientY: 20 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: "在文件管理器中显示" }));
    expect(callbacks.onRevealTab).toHaveBeenCalledWith("/repos/web");

    await fireEvent.contextMenu(tabButtons[1], { clientX: 40, clientY: 20 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: "复制路径" }));
    expect(callbacks.onCopyTabPath).toHaveBeenCalledWith("/repos/web");

    await fireEvent.contextMenu(tabButtons[1], { clientX: 40, clientY: 20 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: "关闭右侧标签" }));
    expect(callbacks.onCloseTabsToRight).toHaveBeenCalledWith("/repos/web");

    await fireEvent.contextMenu(tabButtons[1], { clientX: 40, clientY: 20 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: "关闭干净标签" }));
    expect(callbacks.onCloseCleanTabs).toHaveBeenCalledTimes(1);

    // 远端 SSH 标签禁用「在文件管理器中显示」与「关闭右侧标签」（最末位）
    await fireEvent.contextMenu(tabButtons[3], { clientX: 40, clientY: 20 });
    expect((await screen.findByRole("menuitem", { name: "在文件管理器中显示" })).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("menuitem", { name: "关闭右侧标签" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("溢出列表无匹配时展示统一 EmptyState 并支持一键清除筛选", async () => {
    render(RepoTabBar, {
      tabs: buildTabs(),
      activePath: "/repos/core",
      onSelectTab: vi.fn(),
      onCloseTab: vi.fn(),
      onAddRepo: vi.fn(),
      onOpenOverview: vi.fn(),
    });

    await fireEvent.click(screen.getByRole("button", { name: "已打开仓库标签列表" }));
    const search = await screen.findByPlaceholderText("筛选已打开的仓库标签…");
    await fireEvent.input(search, { target: { value: "does-not-exist" } });
    expect(document.querySelector(".empty-state")).toBeTruthy();
    expect(screen.getByText("没有匹配的已打开标签")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getAllByRole("option")).toHaveLength(4);
  });
});
