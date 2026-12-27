import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openSubmenu, openTreeOptions, pickMenuItem, rootMenu } from "./helpers/menu";
import { flattenTree, makeNode, type FileNode } from "../src/lib/files.svelte";

const repositoryDirectory = vi.hoisted(() => vi.fn());
const repositoryFileContent = vi.hoisted(() => vi.fn());
const repositoryContentSearch = vi.hoisted(() => vi.fn());
const filePreview = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api", () => ({ api: { repositoryDirectory, repositoryFileContent, repositoryContentSearch, filePreview } }));

import FileTree from "../src/lib/components/FileTree.svelte";
import RepositoryFiles from "../src/lib/components/RepositoryFiles.svelte";
import type { OpenedRepository, RepositoryDirectory } from "../src/lib/types";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

const repoPath = "C:/work/demo";

function opened(path = repoPath, generation = 4): OpenedRepository {
  return {
    summary: { name: "demo", path },
    generation,
    snapshot: {
      generation,
      branch: {
        name: "main",
        detached: false,
        unborn: false,
        headOid: "a".repeat(40),
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        liveRemoteChecked: true,
        remoteCheckedAtMs: 1,
        remoteCheckStale: false,
      },
      files: [],
    },
    draft: "",
    watchDegraded: false,
  };
}

function dir(relative: string, entries: RepositoryDirectory["entries"], generation = 4): RepositoryDirectory {
  return { generation, path: relative, entries, errors: [] };
}

function node(path: string, kind: FileNode["kind"] = "directory", children: FileNode[] | null = null, name = path.split("/").pop() ?? path): FileNode {
  return { ...makeNode({ name, path, kind, ignored: false, size: kind === "file" ? 12 : null, error: null }), children };
}

function tree(): FileNode[] {
  const deep = node("src/lib/components", "directory", [
    node("src/lib/components/Button.svelte", "file", null, "Button.svelte"),
    node("src/lib/components/Icon.svelte", "file", null, "Icon.svelte"),
  ]);
  const lib = node("src/lib", "directory", [deep]);
  const src = node("src", "directory", [lib]);
  src.expanded = true;
  lib.expanded = true;
  deep.expanded = true;
  return [src, node("README.md", "file", null, "README.md")];
}

beforeEach(() => {
  repositoryDirectory.mockReset();
  repositoryFileContent.mockReset();
  repositoryContentSearch.mockReset();
  filePreview.mockReset();
});

const baseProps = () => ({
  rows: flattenTree(tree()),
  selectedPath: "src/lib/components/Button.svelte",
  selectedPaths: new Set<string>(),
  loading: false,
  failure: null,
  query: "",
  includeIgnored: false,
  disabled: false,
  onQuery: vi.fn(),
  onIncludeIgnored: vi.fn(),
  onToggle: vi.fn(),
  onSelect: vi.fn(),
  onSelectAll: vi.fn(),
  onClearSelection: vi.fn(),
  onSplit: vi.fn(),
  onHistory: vi.fn(),
  onRefresh: vi.fn(),
  onReveal: vi.fn(),
  onOpenDefault: vi.fn(),
  onCopyPath: vi.fn(),
  toAbsolute: (relative: string) => `C:/work/demo/${relative.split("/").join("\\")}`,
  hasChange: vi.fn(() => false),
  onViewDiff: vi.fn(),
});

function rowEl(path: string): HTMLElement {
  const treeEl = screen.getByRole("tree", { name: "仓库文件" });
  const found = treeEl.querySelector<HTMLElement>(`.file-tree-row[title="${path}"]`);
  if (!found) throw new Error(`没有 ${path} 这一行`);
  return found;
}

async function openMenu(path: string) {
  await fireEvent.contextMenu(rowEl(path), { clientX: 60, clientY: 80 });
  return rootMenu();
}

const entryProps = () => ({
  rows: flattenTree(tree()),
  selectedPath: "src/lib/components/Button.svelte",
  selectedPaths: new Set<string>(),
  loading: false,
  failure: null,
  query: "",
  includeIgnored: false,
  disabled: false,
  onQuery: vi.fn(),
  onIncludeIgnored: vi.fn(),
  onToggle: vi.fn(),
  onSelect: vi.fn(),
  onSelectAll: vi.fn(),
  onClearSelection: vi.fn(),
  onSplit: vi.fn(),
  onHistory: vi.fn(),
  onRefresh: vi.fn(),
  onReveal: vi.fn(),
  onOpenDefault: vi.fn(),
  onCopyPath: vi.fn(),
  toAbsolute: (relative: string) => `C:/work/demo/${relative}`,
  hasChange: vi.fn(() => false),
  onViewDiff: vi.fn(),
});

async function openEntryMenu(path: string) {
  const treeEl = screen.getByRole("tree", { name: "仓库文件" });
  const row =
    treeEl.querySelector<HTMLElement>(`.file-tree-row[title="${path}"]`) ??
    within(treeEl).getByRole("treeitem", { name: new RegExp(path.split("/").pop()!) });
  await fireEvent.contextMenu(row, { clientX: 60, clientY: 80 });
  return rootMenu();
}

function viewProps(active: boolean, opts: Partial<{ path: string; generation: number }> = {}) {
  const openedRepo = opened(opts.path ?? repoPath, opts.generation ?? 4);
  return {
    active,
    opened: openedRepo,
    disabled: false,
    nextId: () => 1,
    paneWidth: 280,
    windowWidth: 1280,
    onResize: vi.fn(),
    onResizeCommit: vi.fn(),
    onGeneration: vi.fn(),
    onFileHistory: vi.fn(),
    onNav: vi.fn(),
  };
}

const navEntry = (path: string) => ({ name: path.split("/").pop() ?? path, path, kind: "file" as const, ignored: false, size: 8, error: null });

const navProps = (overrides: Record<string, unknown> = {}) => ({
  active: true, opened: opened(), disabled: false, nextId: () => 1, paneWidth: 280, windowWidth: 1280,
  onResize: vi.fn(), onResizeCommit: vi.fn(), onGeneration: vi.fn(), onFileHistory: vi.fn(), onOpenDiff: vi.fn(), onNav: vi.fn(),
  ...overrides,
});

describe("目录树右键菜单", () => {
  it("多选操作排除目录后代与特殊项目", async () => {
    await runSteps([
      ["批量结构操作排除目录后代与特殊项目，避免同一内容被处理两次", async () => {
        const rows = flattenTree([
          { ...node("src", "directory", [], "src"), expanded: true },
          node("src/a.ts", "file", null, "a.ts"),
          node("link.ts", "symlink", null, "link.ts"),
          node("vendor", "nestedRepository", [], "vendor"),
        ]);
        const onBatchEntry = vi.fn();
        render(FileTree, {
          props: {
            ...baseProps(),
            rows,
            selectedPath: "src",
            selectedPaths: new Set(["src", "src/a.ts", "link.ts", "vendor"]),
            onBatchEntry,
          } as never,
        });
        const menu = await openMenu("src");
        expect(within(menu).getByText("已选 1 项", { selector: ".menu-label" })).toBeTruthy();
        expect(screen.getByText(/已选\s*4\s*项/)).toBeTruthy();
        // 不参与操作的项目收在子菜单里，逐项写明原因。
        const excluded = await openSubmenu(menu, "2 项不参与操作");
        expect(within(excluded).getByText("符号链接不参与文件操作")).toBeTruthy();
        expect(within(excluded).getByText("嵌套仓库不参与文件操作")).toBeTruthy();
        expect(within(menu).queryByRole("menuitem", { name: "src/a.ts" })).toBeNull();
        await fireEvent.keyDown(screen.getByRole("tree", { name: "仓库文件" }), { key: "Delete" });
        expect(onBatchEntry).toHaveBeenCalledWith("delete", [expect.objectContaining({ path: "src" })]);
        onBatchEntry.mockClear();
        await fireEvent.click(within(menu).getByRole("menuitem", { name: "复制 1 项到…" }));
        expect(onBatchEntry).toHaveBeenCalledWith("copy", [expect.objectContaining({ path: "src" })]);
      }],
      ["目录外的另一项仍单独计入，子路径不另算", async () => {
        const rows = flattenTree([
          { ...node("src", "directory", [], "src"), expanded: true },
          node("src/a.ts", "file", null, "a.ts"),
          node("note.txt", "file", null, "note.txt"),
        ]);
        const onBatchEntry = vi.fn();
        render(FileTree, {
          props: {
            ...baseProps(),
            rows,
            selectedPath: "src",
            selectedPaths: new Set(["src", "src/a.ts", "note.txt"]),
            onBatchEntry,
          } as never,
        });
        const menu = await openMenu("note.txt");
        expect(within(menu).getByText("已选 2 项", { selector: ".menu-label" })).toBeTruthy();
        expect(screen.getByText(/已选\s*3\s*项/)).toBeTruthy();
        await fireEvent.click(within(menu).getByRole("menuitem", { name: "移动 2 项到…" }));
        expect(onBatchEntry).toHaveBeenCalledWith("move", [
          expect.objectContaining({ path: "src" }),
          expect.objectContaining({ path: "note.txt" }),
        ]);
      }],
      ["特殊类型、嵌套仓库、已删除文件与忙碌状态灰显并说明原因", async () => {
        const rows = flattenTree([
          node("link.ts", "symlink", null, "link.ts"),
          node("pipe.fifo", "special", null, "pipe.fifo"),
          node("vendor", "nestedRepository", [], "vendor"),
        ]);
        const onEntryAction = vi.fn();
        const props = { ...entryProps(), rows, onEntryAction };
        const view = render(FileTree, { props: props as never });

        const symlinkMenu = await openEntryMenu("link.ts");
        const create = within(symlinkMenu).getByRole("menuitem", { name: "重命名或移动…" });
        expect(create.getAttribute("aria-disabled")).toBe("true");
        expect(within(symlinkMenu).getAllByText("符号链接不参与文件操作").length).toBeGreaterThan(0);
        await fireEvent.click(create);
        expect(onEntryAction).not.toHaveBeenCalled();

        const specialMenu = await openEntryMenu("pipe.fifo");
        expect(within(specialMenu).getAllByText("特殊文件不参与文件操作").length).toBeGreaterThan(0);

        const nestedMenu = await openEntryMenu("vendor");
        expect(within(nestedMenu).getAllByText("嵌套仓库不参与文件操作").length).toBeGreaterThan(0);
        expect(onEntryAction).not.toHaveBeenCalled();

        // 写入或读取在途：所有结构操作一起灰显，并给出同一条忙碌原因。
        view.unmount();
        render(FileTree, { props: { ...entryProps(), onEntryAction, disabled: true } as never });
        const busyMenu = await openEntryMenu("src/lib/components/Icon.svelte");
        expect(within(busyMenu).getByRole("menuitem", { name: "删除…" }).getAttribute("aria-disabled")).toBe("true");
        expect(busyMenu.textContent).toContain("正在读取或写入");
      }],
      ["已删除文件的移入回收站灰显，理由说明文件已不在工作区", async () => {
        const rows = flattenTree(tree());
        const target = rows.find((row) => row.path === "src/lib/components/Button.svelte")!;
        rows[rows.indexOf(target)] = { ...target, deleted: true };
        const onEntryAction = vi.fn();
        render(FileTree, { props: { ...entryProps(), rows, onEntryAction } as never });
        const menu = await openEntryMenu("src/lib/components/Button.svelte");
        const remove = within(menu).getByRole("menuitem", { name: "删除…" });
        expect(remove.getAttribute("aria-disabled")).toBe("true");
        expect(within(menu).getAllByText("文件已从工作区删除，不能在这里操作").length).toBeGreaterThan(0);
        expect(onEntryAction).not.toHaveBeenCalled();
      }],
      ["Ctrl 多选、Shift 范围、全选、批量复制与 Esc 使用同一份选择", async () => {
        const entry = (path: string) => ({ name: path, path, kind: "file" as const, ignored: false, size: 4, error: null });
        repositoryDirectory.mockResolvedValue(dir("", [entry("a.ts"), entry("b.ts"), entry("c.ts")]));
        repositoryFileContent.mockResolvedValue({ generation: 4, path: "a.ts", kind: "text", size: 4, offset: 0, lines: ["a"], nextOffset: 1, hasMore: false, truncated: false, message: null });
        const onCopyPath = vi.fn();
        render(RepositoryFiles, { props: { ...viewProps(true), onCopyPath } as never });
        const tree = await screen.findByRole("tree", { name: "仓库文件" });
        const a = await within(tree).findByRole("treeitem", { name: "a.ts" });
        const b = within(tree).getByRole("treeitem", { name: "b.ts" });
        const c = within(tree).getByRole("treeitem", { name: "c.ts" });

        expect(document.querySelector(".tree-select")).toBeNull();
        expect(screen.queryByRole("button", { name: "全仓库搜索" })).toBeNull();
        expect(screen.queryByRole("button", { name: "只看有改动的文件" })).toBeNull();
        expect(screen.queryByRole("button", { name: "更多文件树选项" })).toBeNull();
        expect(screen.getByRole("textbox", { name: "过滤文件树" })).toBeTruthy();

        await fireEvent.click(a);
        await fireEvent.click(b, { ctrlKey: true });
        expect(a.getAttribute("aria-selected")).toBe("true");
        expect(b.getAttribute("aria-selected")).toBe("true");
        expect(screen.getByText(/已选\s*2\s*项/)).toBeTruthy();

        // Ctrl 点击的 b 是范围锚点：Shift 选 c 后保留 b、c，不残留隐藏的旧范围。
        await fireEvent.click(c, { shiftKey: true });
        expect(a.getAttribute("aria-selected")).toBe("false");
        expect(b.getAttribute("aria-selected")).toBe("true");
        expect(c.getAttribute("aria-selected")).toBe("true");

        await fireEvent.keyDown(tree, { key: "a", ctrlKey: true });
        expect(screen.getByText(/已选\s*3\s*项/)).toBeTruthy();
        await fireEvent.click(screen.getByRole("button", { name: "复制路径" }));
        expect(onCopyPath).toHaveBeenLastCalledWith("a.ts\nb.ts\nc.ts", "3 个相对路径");

        await fireEvent.contextMenu(b);
        expect(screen.getByText("已选 3 项", { selector: ".menu-label" })).toBeTruthy();
        await pickMenuItem(rootMenu(), "复制", "完整路径");
        expect(onCopyPath).toHaveBeenLastCalledWith("a.ts\nb.ts\nc.ts", "3 个完整路径");

        await fireEvent.keyDown(tree, { key: "Escape" });
        expect(screen.queryByText("已选 3 项")).toBeNull();
        expect(c.getAttribute("aria-selected")).toBe("true");
        expect(document.querySelector(".tree-select")).toBeNull();
        expect(screen.queryByRole("button", { name: "全仓库搜索" })).toBeNull();
        expect(screen.queryByRole("button", { name: /名称(升序|降序)/ })).toBeNull();

        await fireEvent.keyDown(tree, { key: "Home" });
        await fireEvent.keyDown(tree, { key: "End", shiftKey: true });
        expect(screen.getByText(/已选\s*3\s*项/)).toBeTruthy();
        expect(a.getAttribute("aria-selected")).toBe("true");
        expect(c.getAttribute("aria-selected")).toBe("true");
        expect(document.querySelector(".tree-select")).toBeNull();
      }],
      ["同时选中目录和子路径时，删除确认清单只有该目录", async () => {
        const entry = (path: string, kind: "file" | "directory" = "file") => ({
          name: path.split("/").pop() ?? path,
          path,
          kind,
          ignored: false,
          size: kind === "file" ? 4 : null,
          error: null,
        });
        repositoryDirectory.mockImplementation((_repo: string, relative: string) => {
          if (relative === "") return Promise.resolve(dir("", [entry("src", "directory"), entry("note.txt")]));
          if (relative === "src") return Promise.resolve(dir("src", [entry("src/a.ts")]));
          return Promise.resolve(dir(relative, []));
        });
        repositoryFileContent.mockResolvedValue({
          generation: 4,
          path: "src/a.ts",
          kind: "text",
          size: 4,
          offset: 0,
          lines: ["a"],
          nextOffset: 1,
          hasMore: false,
          truncated: false,
          message: null,
        });
        render(RepositoryFiles, { props: { ...viewProps(true), onEntry: vi.fn(async () => ({ ok: false, message: "" })) } as never });
        const tree = await screen.findByRole("tree", { name: "仓库文件" });
        await fireEvent.click(await within(tree).findByRole("button", { name: "展开 src" }));
        await within(tree).findByRole("treeitem", { name: "src/a.ts" });
        await fireEvent.click(within(tree).getByRole("treeitem", { name: "src" }), { ctrlKey: true });
        await fireEvent.click(within(tree).getByRole("treeitem", { name: "src/a.ts" }), { ctrlKey: true });
        expect(screen.getByText(/已选\s*2\s*项/)).toBeTruthy();
        expect(document.querySelector(".tree-select")).toBeNull();
        await fireEvent.contextMenu(within(tree).getByRole("treeitem", { name: "src" }));
        const menu = screen.getByRole("menu");
        expect(within(menu).getByText("已选 1 项", { selector: ".menu-label" })).toBeTruthy();
        expect(menu.getAttribute("aria-label")).toBe("已选 1 项的操作");
        await fireEvent.click(within(menu).getByRole("menuitem", { name: "删除 1 项…" }));
        const dialog = await screen.findByRole("dialog", { name: "删除" });
        expect(dialog.textContent).toContain("src");
        expect(dialog.textContent).not.toContain("src/a.ts");
      }],
    ]);
  }, 6 * STEP_TIMEOUT);
});

describe("文件视图容器", () => {
  it("文件树丢弃其他仓库和旧代次的目录响应", async () => {
    await runSteps([
      ["切换仓库后不回退到旧选择，打开历史与搜索一起清空", async () => {
        repositoryFileContent.mockResolvedValue({ generation: 4, path: "a.ts", kind: "text", size: 4, offset: 0, lines: ["a"], nextOffset: 1, hasMore: false, truncated: false, message: null });
        repositoryDirectory.mockResolvedValue(dir("", [navEntry("src/a.ts")]));
        const onNav = vi.fn();
        const props = navProps({ onNav });
        const view = render(RepositoryFiles, { props: props as never });
        const treeEl = await screen.findByRole("tree", { name: "仓库文件" });
        await fireEvent.click(await within(treeEl).findByRole("treeitem", { name: /a\.ts/ }));
        await waitFor(() => expect(repositoryFileContent).toHaveBeenCalled());
        expect(onNav.mock.calls.at(-1)?.[0].history.backReason).toBe("已经是本次会话的第一个文件");

        repositoryDirectory.mockResolvedValue(dir("", [navEntry("other.ts")], 9));
        await view.rerender({ ...props, opened: opened("C:/work/other", 9) } as never);
        // 新仓库的选择与打开历史都是空的：不保留上一仓库的路径。
        await waitFor(() => expect(onNav.mock.calls.at(-1)?.[0]?.history.backReason).toBe("还没有打开过文件"));
        expect(await screen.findByRole("treeitem", { name: /other\.ts/ })).toBeTruthy();
        expect(screen.queryByRole("treeitem", { name: /a\.ts/ })).toBeNull();
      }],
      ["切回 A 后上次选中的文件已移除，明确显示失效并保留历史入口", async () => {
        repositoryFileContent.mockResolvedValue({ generation: 4, path: "a.ts", kind: "text", size: 4, offset: 0, lines: ["a"], nextOffset: 1, hasMore: false, truncated: false, message: null });
        let aExists = true;
        repositoryDirectory.mockImplementation((repo: string) => Promise.resolve(dir("", repo === "C:/work/other" ? [navEntry("b.ts")] : aExists ? [navEntry("a.ts")] : [])));
        const onFileHistory = vi.fn();
        const props = navProps({ onFileHistory });
        const view = render(RepositoryFiles, { props: props as never });
        await fireEvent.click(await screen.findByRole("treeitem", { name: /a\.ts/ }));
        await waitFor(() => expect(repositoryFileContent).toHaveBeenCalled());
        await view.rerender({ ...props, opened: opened("C:/work/other", 4) } as never);
        await screen.findByRole("treeitem", { name: /b\.ts/ });
        aExists = false;
        await view.rerender(props as never);
        expect(await screen.findByText("上次选中的路径已不存在")).toBeTruthy();
        await fireEvent.click(screen.getByRole("button", { name: "查看文件历史" }));
        expect(onFileHistory).toHaveBeenCalledWith("a.ts");
        expect(screen.queryByText("选择一个文件开始浏览")).toBeNull();
      }],
      ["切换仓库清空旧树与选择，旧响应不再显示", async () => {
        let finishOld!: (value: RepositoryDirectory) => void;
        repositoryDirectory.mockImplementationOnce(() => new Promise<RepositoryDirectory>((resolve) => (finishOld = resolve)));
        const view = render(RepositoryFiles, { props: viewProps(true) as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalledTimes(1));

        repositoryDirectory.mockResolvedValue(dir("", [{ name: "other.ts", path: "other.ts", kind: "file", ignored: false, size: 3, error: null }], 9));
        await view.rerender(viewProps(true, { path: "C:/work/other", generation: 9 }));
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalledTimes(2));
        expect(repositoryDirectory.mock.calls[1].slice(0, 4)).toEqual(["C:/work/other", "", false, 9]);
        expect(await screen.findByRole("treeitem", { name: /other\.ts/ })).toBeTruthy();

        finishOld(dir("", [{ name: "stale.ts", path: "stale.ts", kind: "file", ignored: false, size: 1, error: null }], 4));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(screen.queryByText("stale.ts")).toBeNull();
      }],
      ["隐藏期间代次前进：重新激活重验已展开目录，删掉的项消失、新增的项出现", async () => {
        const entry = (path: string, kind: "file" | "directory" = "file") => ({
          name: path.split("/").pop() ?? path,
          path,
          kind,
          ignored: false,
          size: kind === "file" ? 4 : null,
          error: null,
        });
        repositoryDirectory.mockImplementation((_repo: string, relative: string, _ignored: boolean, generation: number) => {
          if (relative === "") {
            return Promise.resolve(dir("", [entry("src", "directory"), entry("README.md")], generation));
          }
          if (relative === "src") {
            return Promise.resolve(
              dir("src", generation >= 7 ? [entry("src/app.ts"), entry("src/added.ts")] : [entry("src/app.ts"), entry("src/old.ts")], generation),
            );
          }
          return Promise.resolve(dir(relative, [], generation));
        });

        const view = render(RepositoryFiles, { props: viewProps(true, { generation: 4 }) as never });
        const treeEl = await screen.findByRole("tree", { name: "仓库文件" });
        await fireEvent.click(await within(treeEl).findByRole("button", { name: "展开 src" }));
        await waitFor(() => expect(screen.getByText("old.ts")).toBeTruthy());

        // 隐藏时只记隐藏瞬间的代次；隐藏期间代次前进必须留到激活时重验，不能被吸收。
        await view.rerender(viewProps(false, { generation: 4 }) as never);
        await view.rerender(viewProps(false, { generation: 7 }) as never);
        repositoryDirectory.mockClear();

        await view.rerender(viewProps(true, { generation: 7 }) as never);
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalled());
        const asked = repositoryDirectory.mock.calls.map((call) => call[1]);
        expect(asked).toContain("");
        expect(asked).toContain("src");
        expect(repositoryDirectory.mock.calls.every((call) => call[3] === 7)).toBe(true);
        await waitFor(() => expect(screen.queryByText("old.ts")).toBeNull());
        expect(screen.getByText("added.ts")).toBeTruthy();
        expect(screen.getByText("app.ts")).toBeTruthy();
      }],
      ["隐藏期间到达的旧代次根目录响应不写入，回到视图后仍能读取", async () => {
        let finishRoot!: (value: RepositoryDirectory) => void;
        repositoryDirectory.mockImplementationOnce(() => new Promise<RepositoryDirectory>((resolve) => (finishRoot = resolve)));
        const view = render(RepositoryFiles, { props: viewProps(true, { generation: 4 }) as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalledTimes(1));

        // 根目录读取还在飞行中切走，隐藏期间代次前进。
        await view.rerender(viewProps(false, { generation: 4 }) as never);
        await view.rerender(viewProps(false, { generation: 7 }) as never);

        repositoryDirectory.mockResolvedValue(
          dir("", [{ name: "later.ts", path: "later.ts", kind: "file", ignored: false, size: 2, error: null }], 7),
        );
        // 旧代次响应这时才回来：隐藏视图不接纳，也不能把 loading 留在飞行状态。
        finishRoot(dir("", [{ name: "stale.ts", path: "stale.ts", kind: "file", ignored: false, size: 1, error: null }], 4));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(screen.queryByText("stale.ts")).toBeNull();

        await view.rerender(viewProps(true, { generation: 7 }) as never);
        await waitFor(() => expect(screen.getByText("later.ts")).toBeTruthy());
        expect(screen.queryByText("stale.ts")).toBeNull();
        expect(repositoryDirectory).toHaveBeenLastCalledWith(repoPath, "", false, 7, expect.any(Number));
        // 刷新入口没有被残留的 loading 锁死。
        const refresh = within(await openTreeOptions()).getByRole("menuitem", { name: "重新读取目录" });
        expect(refresh.getAttribute("aria-disabled")).toBeNull();
      }],
    ]);
  }, 5 * STEP_TIMEOUT);
});
