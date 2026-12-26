import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFilesStore, filterRows, flattenTree, makeNode } from "../src/lib/files.svelte";
import type { RepositoryDirectory, RepositoryDirectoryEntry } from "../src/lib/types";

const repositoryDirectory = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api", () => ({ api: { repositoryDirectory } }));

function entry(path: string, kind: "file" | "directory" = "directory"): RepositoryDirectoryEntry {
  return { path, name: path.split("/").at(-1)!, kind, ignored: false, size: null, error: null };
}

function page(path: string, entries: RepositoryDirectoryEntry[] = []): RepositoryDirectory {
  return { path, entries, generation: 1, errors: [] };
}

function setup(active = () => true) {
  return createFilesStore({ repo: () => "/repo", generation: () => 1, active, nextId: () => 1, onGeneration: vi.fn() });
}

beforeEach(() => { repositoryDirectory.mockReset(); });

describe("文件树的计算与读取预算", () => {
  it("重验释放无关折叠分支，选中文件的祖先仍更新；重新展开读取新内容", async () => {
    repositoryDirectory.mockImplementation((_repo, path) => Promise.resolve(page(path,
      path === "" ? [entry("a"), entry("b")] : [entry(`${path}/file.ts`, "file")],
    )));
    const store = setup();
    await store.sync("/repo");
    for (const node of store.nodes) await store.expand(node);
    store.select("a/file.ts");
    store.collapseAll();
    repositoryDirectory.mockClear();
    await store.revalidate();
    expect(repositoryDirectory.mock.calls.map((call) => call[1])).toEqual(["", "a"]);
    expect(store.resolve("a/file.ts")?.kind).toBe("file");
    expect(store.nodes[1].children).toBeNull();
    repositoryDirectory.mockClear();
    await store.expand(store.nodes[1]);
    expect(repositoryDirectory.mock.calls.map((call) => call[1])).toEqual(["b"]);
    expect(store.resolve("b/file.ts")?.kind).toBe("file");
  });

  it("多个读取方共享行数组，选择文件不重建，展开仍更新", async () => {
    repositoryDirectory.mockImplementation((_repo, path) => Promise.resolve(
      path === "" ? page("", [entry("src"), entry("readme", "file")]) : page(path, [entry("src/app.ts", "file")]),
    ));
    const store = setup();
    await store.sync("/repo");
    const initial = store.rows;
    expect(store.treeRows).toBe(initial);
    store.select("readme");
    expect(store.rows).toBe(initial);
    expect(store.resolve("readme")?.kind).toBe("file");
    expect(store.rows).toBe(initial);
    await store.expand(store.nodes[0]);
    expect(store.rows).not.toBe(initial);
    expect(store.rows.map((row) => row.path)).toContain("src/app.ts");
  });

  it("刷新最多并行读取三个目录，隐藏后停止排队", async () => {
    const roots = Array.from({ length: 12 }, (_, index) => entry(`dir-${index}`));
    repositoryDirectory.mockImplementation((_repo, path) => Promise.resolve(page(path, path ? [] : roots)));
    let active = true;
    const store = setup(() => active);
    await store.sync("/repo");
    for (const node of store.nodes) await store.expand(node);
    const pending: Array<() => void> = [];
    repositoryDirectory.mockClear();
    repositoryDirectory.mockImplementation((_repo, path) => path === ""
      ? Promise.resolve(page(path, roots))
      : new Promise((resolve) => pending.push(() => resolve(page(path)))));
    const refresh = store.revalidate();
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(repositoryDirectory).toHaveBeenCalledTimes(4);
    active = false;
    pending.forEach((finish) => finish());
    expect(await refresh).toBe(false);
    expect(repositoryDirectory).toHaveBeenCalledTimes(4);
  });

  it("父目录删除的已加载子目录不再参与刷新", async () => {
    repositoryDirectory.mockImplementation((_repo, path) => Promise.resolve(
      page(path, path === "" ? [entry("src")] : path === "src" ? [entry("src/gone")] : []),
    ));
    const store = setup();
    await store.sync("/repo");
    await store.expand(store.nodes[0]);
    await store.expand(store.nodes[0].children![0]);
    repositoryDirectory.mockClear();
    repositoryDirectory.mockImplementation((_repo, path) => Promise.resolve(page(path, path === "" ? [entry("src")] : [])));
    expect(await store.revalidate()).toBe(true);
    expect(repositoryDirectory.mock.calls.map((call) => call[1])).toEqual(["", "src"]);
  });

  it("切走再回到同一路径，旧根目录响应仍被丢弃", async () => {
    let finish!: (value: RepositoryDirectory) => void;
    repositoryDirectory.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    repositoryDirectory.mockResolvedValue(page("", [entry("current", "file")]));
    const store = setup();
    const old = store.sync("/repo");
    await store.sync("/other");
    await store.sync("/repo");
    finish(page("", [entry("old", "file")]));
    await old;
    expect(store.rows.map((row) => row.path)).toEqual(["current"]);
  });

  it("目录重验更新选中文件版本，仅手动刷新强制重读", async () => {
    repositoryDirectory.mockResolvedValue(page("", [{ ...entry("app.ts", "file"), version: "before" }]));
    const store = setup();
    await store.sync("/repo");
    store.select("app.ts");
    expect(store.selectedVersion).toBe("before");
    const rows = store.rows;
    const revision = store.revision;
    await store.revalidate();
    expect(store.revision).toBe(revision);
    expect(store.rows).toBe(rows);
    expect(store.selectedVersion).toBe("before");
    repositoryDirectory.mockResolvedValue(page("", [{ ...entry("app.ts", "file"), version: "after" }]));
    await store.revalidate();
    expect(store.selectedVersion).toBe("after");
    expect(store.revision).toBe(revision);
    await store.revalidate(true);
    expect(store.revision).toBe(revision + 1);
  });

  it("大量匹配保留准确祖先，不把相似目录名前缀当成祖先", () => {
    const roots = Array.from({ length: 2000 }, (_, index) => {
      const path = `dir-${index}`;
      return { ...makeNode(entry(path)), expanded: true, children: [makeNode(entry(`${path}/hit.ts`, "file"))] };
    });
    roots.push({ ...makeNode(entry("dir")), expanded: true, children: [] });
    const rows = filterRows(flattenTree(roots), "hit.ts");
    expect(rows).toHaveLength(4000);
    expect(rows.some((row) => row.path === "dir")).toBe(false);
  });
});

describe("跨 checkout 的文件阅读", () => {
  it("A→B→A 保留展开目录、搜索、选择和前后导航，并重验 A 的数据", async () => {
    repositoryDirectory.mockImplementation((repo, path) => Promise.resolve(page(path,
      path === "" ? [entry("src"), entry(repo === "/b" ? "b.txt" : "a.txt", "file")] : [entry("src/app.ts", "file")],
    )));
    const store = setup();
    await store.sync("/a");
    await store.expand(store.nodes[0]);
    store.select("a.txt"); store.select("src/app.ts");
    store.setChangedOnly(true);
    await store.sync("/b");
    expect(store.selectedPath).toBeNull();
    store.select("b.txt");
    await store.sync("/a");
    expect(store.selectedPath).toBe("src/app.ts");
    expect(store.changedOnly).toBe(true);
    expect(store.recent.map((v) => v.path)).toEqual(["a.txt", "src/app.ts"]);
    expect(store.canBack).toBe(true);
    expect(store.nodes[0].expanded).toBe(true);
    expect(repositoryDirectory.mock.calls.filter((c) => c[0] === "/a" && c[1] === "")).toHaveLength(2);
  });
  it("B 的迟到结果在切回 A 后不改 A 的树或选择", async () => {
    let finish!: (value: RepositoryDirectory) => void;
    repositoryDirectory.mockImplementation((repo) => repo === "/b" ? new Promise((resolve) => finish = resolve) : Promise.resolve(page("", [entry("a.txt", "file")])));
    const store = setup();
    await store.sync("/a"); store.select("a.txt");
    const pending = store.sync("/b");
    await store.sync("/a");
    finish(page("", [entry("late-b.txt", "file")])); await pending;
    expect(store.selectedPath).toBe("a.txt");
    expect(store.rows.map((r) => r.path)).toEqual(["a.txt"]);
  });
});

describe("异步文件定位", () => {
  it.each(["切仓", "手选", "隐藏", "取消", "新定位"])("读取深层路径时%s，迟到的旧结果不能改变选择或阅读记录", async (action) => {
    let finish!: (value: RepositoryDirectory) => void;
    repositoryDirectory.mockImplementation((_repo, path) => path === "src"
      ? new Promise((resolve) => finish = resolve)
      : Promise.resolve(page("", [entry("src"), entry("README.md", "file")])));
    const store = setup();
    await store.sync("/a");
    const beforeSelect = vi.fn();
    const old = store.locate("src/old.ts", 80, { beforeSelect });
    if (action === "切仓") await store.sync("/b");
    if (action === "手选") store.select("README.md");
    if (action === "新定位") await store.locate("README.md", 3);
    if (action === "隐藏") store.setVisible(false);
    if (action === "取消") store.cancelNavigation();
    finish(page("src", [entry("src/old.ts", "file")]));
    expect(await old).toBe(false);
    expect(beforeSelect).not.toHaveBeenCalled();
    expect(store.selectedPath).toBe(["手选", "新定位"].includes(action) ? "README.md" : null);
    expect(store.lineTarget?.line).toBe(action === "新定位" ? 3 : undefined);
    expect(store.recent.some((visit) => visit.path === "src/old.ts")).toBe(false);
  });

  it("两次返回过期目录时不采用任何旧条目，可以重试", async () => {
    repositoryDirectory.mockResolvedValue({ ...page("", [entry("old")]), generation: 0 });
    const view = setup();
    await view.sync("/a");
    expect(repositoryDirectory).toHaveBeenCalledTimes(2);
    expect(view.failure).toContain("目录在读取期间发生变化");
    expect(view.nodes).toHaveLength(0);
    repositoryDirectory.mockResolvedValue(page("", [entry("new")]));
    await view.sync("/a");
    expect(view.failure).toBeNull();
    expect(view.nodes[0].path).toBe("new");
  });
});
