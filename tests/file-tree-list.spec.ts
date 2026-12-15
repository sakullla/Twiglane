import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_PATH_CHAIN,
  buildNestedPathTree,
  comparePathNames,
  findFirstChildIndex,
  findParentItemIndex,
  type NestedPathDirItem,
} from "../src/lib/file-tree-list";
import {
  cycleFileListViewMode,
  listViewPrefs,
  parseStoredListViewPrefs,
  reloadListViewPrefs,
  resetListViewPrefs,
  setChangesListMode,
  setHistoryListMode,
} from "../src/lib/list-view-prefs.svelte";

interface DummyRow {
  path: string;
  originalPath?: string | null;
  tag?: string;
}

describe("file-tree-list：泛型嵌套目录树构建器", () => {
  it("构建多层级树并按目录优先自然名称排序，根文件排在目录之后", () => {
    const rows: DummyRow[] = [
      { path: "README.md" },
      { path: "src/file10.ts" },
      { path: "src/file2.ts" },
      { path: "src/a/z.ts" },
      { path: "src/dir10/x.ts" },
      { path: "src/dir2/y.ts" },
      { path: "a-root.txt" },
    ];

    const result = buildNestedPathTree(rows);
    expect(
      result.items.map((item) =>
        item.kind === "dir"
          ? `D:${item.depth}:${item.label}(${item.count})`
          : `F:${item.depth}:${item.name}`,
      ),
    ).toEqual([
      "D:0:src(5)",
      "D:1:a(1)",
      "F:2:z.ts",
      "D:1:dir2(1)",
      "F:2:y.ts",
      "D:1:dir10(1)",
      "F:2:x.ts",
      "F:1:file2.ts",
      "F:1:file10.ts",
      "F:0:a-root.txt",
      "F:0:README.md",
    ]);

    const srcDir = result.items[0] as NestedPathDirItem;
    expect(srcDir.dirPath).toBe("src");
    expect(srcDir.parentKey).toBeNull();
    expect(srcDir.paths).toEqual([
      "src/a/z.ts",
      "src/dir2/y.ts",
      "src/dir10/x.ts",
      "src/file2.ts",
      "src/file10.ts",
    ]);
    expect(result.allDirKeys).toEqual(["src", "src/a", "src/dir2", "src/dir10"]);
    expect(result.visibleRows.map((row) => row.path)).toEqual([
      "src/a/z.ts",
      "src/dir2/y.ts",
      "src/dir10/x.ts",
      "src/file2.ts",
      "src/file10.ts",
      "a-root.txt",
      "README.md",
    ]);
  });

  it("自动压缩单链空目录，遇到含直接文件或多子目录的节点停止压缩", () => {
    const rows: DummyRow[] = [
      { path: "src/lib/components/Button.svelte" },
      { path: "src/lib/components/Icon.svelte" },
      { path: "packages/app/index.ts" },
      { path: "packages/app/sub/deep/mod.ts" },
    ];

    const result = buildNestedPathTree(rows);
    expect(
      result.items.map((item) =>
        item.kind === "dir"
          ? `D:${item.depth}:${item.label}[${item.dirPath},chain=${item.chainLength}]`
          : `F:${item.depth}:${item.name}`,
      ),
    ).toEqual([
      "D:0:packages/app[packages/app,chain=2]",
      "D:1:sub/deep[packages/app/sub/deep,chain=2]",
      "F:2:mod.ts",
      "F:1:index.ts",
      "D:0:src/lib/components[src/lib/components,chain=3]",
      "F:1:Button.svelte",
      "F:1:Icon.svelte",
    ]);
  });

  it("单链目录压缩严格受 MAX_PATH_CHAIN (12) 上限约束", () => {
    expect(MAX_PATH_CHAIN).toBe(12);
    const segments = Array.from({ length: 15 }, (_, index) => `d${index + 1}`);
    const fullPath = `${segments.join("/")}/leaf.ts`;

    const result = buildNestedPathTree([{ path: fullPath }]);
    const first = result.items[0] as NestedPathDirItem;
    const second = result.items[1] as NestedPathDirItem;

    expect(first.kind).toBe("dir");
    expect(first.chainLength).toBe(12);
    expect(first.depth).toBe(0);
    expect(first.label).toBe(segments.slice(0, 12).join("/"));
    expect(first.dirPath).toBe(segments.slice(0, 12).join("/"));

    expect(second.kind).toBe("dir");
    expect(second.chainLength).toBe(3);
    expect(second.depth).toBe(1);
    expect(second.parentKey).toBe(first.key);
    expect(second.label).toBe("d13/d14/d15");
    expect(second.dirPath).toBe(segments.join("/"));

    expect(result.items[2]).toMatchObject({
      kind: "row",
      depth: 2,
      name: "leaf.ts",
      parentKey: second.key,
    });
  });

  it("折叠目录后跳过其子树但保留递归 paths/count 与完整 allDirKeys，且 prefix 隔离键空间", () => {
    const rows: DummyRow[] = [
      { path: "src/a/one.ts" },
      { path: "src/b/two.ts" },
      { path: "root.ts" },
    ];

    const collapsed = new Set(["unstaged:src"]);
    const result = buildNestedPathTree(rows, { prefix: "unstaged", collapsed });

    expect(result.items).toHaveLength(2);
    const dir = result.items[0] as NestedPathDirItem;
    expect(dir.key).toBe("unstaged:src");
    expect(dir.collapsed).toBe(true);
    expect(dir.count).toBe(2);
    expect(dir.paths).toEqual(["src/a/one.ts", "src/b/two.ts"]);

    // allDirKeys 包含折叠子树里的嵌套目录键，供全部折叠/展开使用。
    expect(result.allDirKeys).toEqual(["unstaged:src", "unstaged:src/a", "unstaged:src/b"]);
    expect(result.navigableIndexes).toEqual([0, 1]);
    expect(result.rowIndexes).toEqual([1]);
    expect(result.visibleRows.map((row) => row.path)).toEqual(["root.ts"]);
  });

  it("筛选（query 或 forceExpanded）保留命中文件及祖先目录并自动展开，不改写原 collapsed 集合", () => {
    const rows: DummyRow[] = [
      { path: "src/lib/alpha.ts" },
      { path: "src/lib/beta.ts" },
      { path: "docs/guide.md" },
    ];
    const collapsed = new Set(["src/lib", "docs"]);

    const filtered = buildNestedPathTree(rows, { collapsed, query: "beta" });
    expect(collapsed.has("src/lib")).toBe(true);
    expect(filtered.items).toHaveLength(2);
    expect(filtered.items[0]).toMatchObject({
      kind: "dir",
      dirPath: "src/lib",
      count: 1,
      paths: ["src/lib/beta.ts"],
      collapsed: false,
    });
    expect(filtered.items[1]).toMatchObject({
      kind: "row",
      name: "beta.ts",
      parentKey: "src/lib",
    });

    const forced = buildNestedPathTree(rows, { collapsed, forceExpanded: true });
    expect(forced.items.every((item) => item.kind !== "dir" || !item.collapsed)).toBe(true);
    expect(forced.visibleRows).toHaveLength(3);
  });

  it("提供左右键树导航辅助：findFirstChildIndex 与 findParentItemIndex", () => {
    const rows: DummyRow[] = [
      { path: "src/a/one.ts" },
      { path: "src/b/two.ts" },
      { path: "README.md" },
    ];

    const expanded = buildNestedPathTree(rows);
    // items: [0: src, 1: a, 2: one.ts, 3: b, 4: two.ts, 5: README.md]
    expect(findFirstChildIndex(expanded.items, 0)).toBe(1);
    expect(findFirstChildIndex(expanded.items, 1)).toBe(2);
    expect(findFirstChildIndex(expanded.items, 2)).toBe(-1);
    expect(findParentItemIndex(expanded.items, 2)).toBe(1);
    expect(findParentItemIndex(expanded.items, 1)).toBe(0);
    expect(findParentItemIndex(expanded.items, 0)).toBe(-1);
    expect(findParentItemIndex(expanded.items, 5)).toBe(-1);

    const collapsed = buildNestedPathTree(rows, { collapsed: new Set(["src"]) });
    expect(findFirstChildIndex(collapsed.items, 0)).toBe(-1);
  });

  it("自然名称比较与上千路径构建无误", () => {
    expect(comparePathNames("item2", "item10")).toBeLessThan(0);
    const rows: DummyRow[] = Array.from({ length: 1500 }, (_, i) => ({
      path: `pkg${i % 15}/mod${i % 10}/file${i}.ts`,
    }));
    const result = buildNestedPathTree(rows);
    expect(result.visibleRows).toHaveLength(1500);
    expect(result.allDirKeys.length).toBeGreaterThan(15);
  });
});

describe("listViewPrefs：文件清单模式持久化偏好", () => {
  beforeEach(() => {
    globalThis.localStorage?.clear();
    resetListViewPrefs();
  });

  afterEach(() => {
    globalThis.localStorage?.clear();
    resetListViewPrefs();
  });

  it("默认 changesMode 与 historyMode 均为 flat，切换后持久化并在重载后保留", () => {
    expect(listViewPrefs.changesMode).toBe("flat");
    expect(listViewPrefs.historyMode).toBe("flat");

    setChangesListMode("tree");
    setHistoryListMode("tree");
    expect(listViewPrefs.changesMode).toBe("tree");
    expect(listViewPrefs.historyMode).toBe("tree");

    // 模拟内存复位后重新从 localStorage 加载。
    listViewPrefs.changesMode = "flat";
    listViewPrefs.historyMode = "flat";
    reloadListViewPrefs();
    expect(listViewPrefs.changesMode).toBe("tree");
    expect(listViewPrefs.historyMode).toBe("tree");
  });

  it("损坏或非法存储值安全退回默认值，历史遗留 dir 自动迁移为 tree，支持二态循环切换", () => {
    expect(parseStoredListViewPrefs(null)).toEqual({ changesMode: "flat", historyMode: "flat" });
    expect(parseStoredListViewPrefs("{broken json")).toEqual({ changesMode: "flat", historyMode: "flat" });
    expect(parseStoredListViewPrefs(JSON.stringify({ changesMode: "bogus", historyMode: "tree" }))).toEqual({
      changesMode: "flat",
      historyMode: "tree",
    });
    expect(parseStoredListViewPrefs(JSON.stringify({ changesMode: "dir", historyMode: "dir" }))).toEqual({
      changesMode: "tree",
      historyMode: "tree",
    });

    expect(cycleFileListViewMode("flat")).toBe("tree");
    expect(cycleFileListViewMode("tree")).toBe("flat");
  });
});
