import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFilesStore } from "../src/lib/files.svelte";
import type { RepositoryDirectory, RepositoryDirectoryEntry } from "../src/lib/types";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";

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
  it("跨仓往返与文件定位丢弃迟到的目录响应", async () => {
    await runSteps([
      ["切走再回到同一路径，旧根目录响应仍被丢弃", async () => {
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
      }],
      ["B 的迟到结果在切回 A 后不改 A 的树或选择", async () => {
        let finish!: (value: RepositoryDirectory) => void;
        repositoryDirectory.mockImplementation((repo) => repo === "/b" ? new Promise((resolve) => finish = resolve) : Promise.resolve(page("", [entry("a.txt", "file")])));
        const store = setup();
        await store.sync("/a"); store.select("a.txt");
        const pending = store.sync("/b");
        await store.sync("/a");
        finish(page("", [entry("late-b.txt", "file")])); await pending;
        expect(store.selectedPath).toBe("a.txt");
        expect(store.rows.map((r) => r.path)).toEqual(["a.txt"]);
      }],
      ...["切仓", "手选", "隐藏", "取消", "新定位"].map((action): Step => [`读取深层路径时${action}，迟到的旧结果不能改变选择或阅读记录`, async () => {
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
      }]),
      ["两次返回过期目录时不采用任何旧条目，可以重试", async () => {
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
      }],
    ]);
  }, 8 * STEP_TIMEOUT);
});
