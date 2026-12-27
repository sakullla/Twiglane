import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/svelte";
import { createRepoTabsStore, isTabClean, OPEN_TABS_STORAGE_KEY, PINNED_TABS_STORAGE_KEY } from "../src/lib/repo-tabs.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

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
  it("批量关闭标签跳过固定、未保存与终端标签，不隐式连接 SSH", async () => {
    await runSteps([
      ["togglePinTab 保持固定标签靠左分组并持久化到独立键，损坏数据自动忽略", () => {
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
      }],
      ["closeOtherTabs / closeTabsToRight / closeCleanTabs 均跳过固定标签并保护脏/未核对/活跃终端标签", () => {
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
      }],
      ["closeTabsToRight 不隐式切换到 SSH 远端标签，关闭后可通过 reopenLastClosed 恢复", () => {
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
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
});
