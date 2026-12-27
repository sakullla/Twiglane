import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

const repositoryDirectory = vi.hoisted(() => vi.fn());
const repositoryFileContent = vi.hoisted(() => vi.fn());
const repositoryPathSearch = vi.hoisted(() => vi.fn());
const repositoryContentSearch = vi.hoisted(() => vi.fn());
const filePreview = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api", () => ({
  api: { repositoryDirectory, repositoryFileContent, repositoryPathSearch, repositoryContentSearch, filePreview },
}));

import RepositoryFiles from "../src/lib/components/RepositoryFiles.svelte";
import FileContent from "../src/lib/components/FileContent.svelte";
import type {
  OpenedRepository,
  RepositoryContentSearch,
  RepositoryDirectory,
  RepositoryDirectoryEntry,
} from "../src/lib/types";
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

function entry(path: string, kind: RepositoryDirectoryEntry["kind"] = "file"): RepositoryDirectoryEntry {
  return { name: path.split("/").pop() ?? path, path, kind, ignored: false, size: kind === "file" ? 8 : null, error: null };
}

function dir(relative: string, entries: RepositoryDirectoryEntry[], generation = 4): RepositoryDirectory {
  return { generation, path: relative, entries, errors: [] };
}

/** 三层目录：src/components/Button.svelte 只有逐级读目录才看得见。 */
function treeDirs() {
  repositoryDirectory.mockImplementation((_repo: string, relative: string, _ignored: boolean, generation: number) => {
    if (relative === "") return Promise.resolve(dir("", [entry("src", "directory"), entry("README.md")], generation));
    if (relative === "src") {
      return Promise.resolve(
        dir("src", [entry("src/components", "directory"), entry("src/a.ts"), entry("src/b.ts")], generation),
      );
    }
    if (relative === "src/components") {
      return Promise.resolve(dir("src/components", [entry("src/components/Button.svelte")], generation));
    }
    return Promise.resolve(dir(relative, [], generation));
  });
}

function contentSearch(overrides: Partial<RepositoryContentSearch> = {}): RepositoryContentSearch {
  return {
    generation: 4,
    query: "panel",
    scope: "repository",
    scopePath: null,
    matches: [],
    filesScanned: 1,
    skipped: [],
    skippedFiles: 0,
    truncated: false,
    textTruncated: false,
    message: null,
    ...overrides,
  };
}

/**
 * 全仓库搜索的入口在筛选框旁的「搜索文件内容」按钮；先右键一行把它选中（「当前目录」范围据此取目录），
 * 收起右键菜单后再点按钮。按路径打开走 Ctrl/⌘ P。
 */
async function openTreeAction(action: string, rowName: RegExp = /^README\.md$/) {
  expect(action).toBe("全仓库搜索");
  const tree = await screen.findByRole("tree", { name: "仓库文件" });
  const row = await within(tree).findByRole("treeitem", { name: rowName });
  await fireEvent.contextMenu(row);
  await fireEvent.keyDown(await screen.findByRole("menu", { name: /的操作$/ }), { key: "Escape" });
  await fireEvent.click(screen.getByRole("button", { name: "搜索文件内容" }));
}

type FilesHost = { focusSearch: (mode: "path" | "content") => Promise<void> };

function viewProps(overrides: Record<string, unknown> = {}) {
  return {
    active: true,
    opened: opened(),
    disabled: false,
    nextId: () => 1,
    paneWidth: 280,
    windowWidth: 1280,
    onResize: vi.fn(),
    onResizeCommit: vi.fn(),
    onGeneration: vi.fn(),
    onFileHistory: vi.fn(),
    onOpenDiff: vi.fn(),
    onNav: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  repositoryDirectory.mockReset();
  repositoryFileContent.mockReset();
  repositoryPathSearch.mockReset();
  repositoryContentSearch.mockReset();
  filePreview.mockReset();
});

function pathEntries(count: number) {
  return Array.from({ length: count }, (_item, index) => ({
    path: `vendor/generated/part-${String(index).padStart(2, "0")}.ts`,
    kind: "file" as const,
    ignored: false,
  }));
}

function alertContaining(needle: string): HTMLElement | undefined {
  return screen.getAllByRole("alert").find((node) => (node.textContent ?? "").includes(needle));
}

describe("路径快速打开", () => {
  it("搜索丢弃旧查询和旧代次，截断、跳过与局部错误可辨，失败可重试", async () => {
    await runSteps([
      ["旧查询的结果不覆盖新查询，切换仓库后也不留旧路径", async () => {
        treeDirs();
        let finishOld!: (value: unknown) => void;
        repositoryPathSearch.mockImplementationOnce(() => new Promise((resolve) => (finishOld = resolve)));
        repositoryPathSearch.mockResolvedValue({
          generation: 4,
          query: "app",
          directory: null,
          includeIgnored: false,
          scanned: 2,
          entries: [{ path: "src/app.ts", kind: "file", ignored: false }],
          truncated: false,
          message: null,
        });

        const view = render(RepositoryFiles, { props: viewProps() as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalled());
        await (view.component as FilesHost).focusSearch("path");
        const input = await screen.findByRole("textbox", { name: "按路径打开文件" });
        await fireEvent.input(input, { target: { value: "old" } });
        await fireEvent.input(input, { target: { value: "app" } });
        expect(await screen.findByRole("option", { name: /app\.ts/ })).toBeTruthy();

        // 旧查询这时才回来：它的路径不能出现在结果里。
        finishOld({
          generation: 4,
          query: "old",
          directory: null,
          includeIgnored: false,
          scanned: 1,
          entries: [{ path: "docs/old.md", kind: "file", ignored: false }],
          truncated: false,
          message: null,
        });
        await waitFor(() => expect(screen.queryByRole("option", { name: /old\.md/ })).toBeNull());

        repositoryDirectory.mockResolvedValue(dir("", [entry("other.ts")], 9));
        repositoryPathSearch.mockResolvedValue({
          generation: 9,
          query: "app",
          directory: null,
          includeIgnored: false,
          scanned: 1,
          entries: [{ path: "other.ts", kind: "file", ignored: false }],
          truncated: false,
          message: null,
        });
        await view.rerender(viewProps({ opened: opened("C:/work/other", 9) }) as never);
        // 切仓库即清空旧结果与查询：旧仓库的路径不会出现在新仓库的搜索里。
        await waitFor(() => expect(screen.queryByRole("option", { name: /app\.ts/ })).toBeNull());
        const fresh = (await screen.findByRole("textbox", { name: "按路径打开文件" })) as HTMLInputElement;
        expect(fresh.value).toBe("");
        await fireEvent.input(fresh, { target: { value: "app" } });
        await waitFor(() =>
          expect(repositoryPathSearch).toHaveBeenLastCalledWith("C:/work/other", "app", null, false, 200, 9, expect.any(Number)),
        );
        expect(await screen.findByRole("option", { name: /other\.ts/ })).toBeTruthy();
      }],
      ["替换搜索词后旧命中立即失效，组字期间不搜索也不打开，过期响应连续两次后提示重试", async () => {
        treeDirs();
        let finish!: (value: RepositoryContentSearch) => void;
        repositoryContentSearch.mockResolvedValueOnce(contentSearch({
          matches: [{ path: "src/b.ts", line: 1, column: 1, text: "panel" }],
        })).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
          .mockResolvedValue(contentSearch({ generation: 3 }));
        const view = render(RepositoryFiles, { props: viewProps() as never });
        await (view.component as FilesHost).focusSearch("content");
        const field = screen.getByRole("textbox", { name: "全仓库文本搜索" });
        await fireEvent.input(field, { target: { value: "panel" } });
        const hit = await screen.findByRole("option");
        await fireEvent.input(field, { target: { value: "zh" }, isComposing: true });
        await fireEvent.keyDown(field, { key: "Enter", isComposing: true });
        expect(repositoryContentSearch).toHaveBeenCalledTimes(1);
        await fireEvent.compositionEnd(field, { target: { value: "中文" } });
        await fireEvent.input(field, { target: { value: "中文" } });
        expect(hit.isConnected).toBe(false);
        await fireEvent.keyDown(field, { key: "Enter" });
        expect(repositoryFileContent).not.toHaveBeenCalled();
        finish(contentSearch({ generation: 3 }));
        expect(await screen.findByText("搜索期间工作区发生变化，请重新搜索。")).toBeTruthy();
        expect(repositoryContentSearch).toHaveBeenCalledTimes(3);
        expect(field.hasAttribute("aria-activedescendant")).toBe(false);
      }],
      ["范围、忽略开关、截断、跳过与局部错误分别可辨", async () => {
        treeDirs();
        repositoryContentSearch.mockResolvedValue(contentSearch());
        render(RepositoryFiles, { props: viewProps() as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalled());

        await openTreeAction("全仓库搜索");
        const input = screen.getByRole("textbox", { name: "全仓库文本搜索" });
        await fireEvent.input(input, { target: { value: "panel" } });
        await waitFor(() => expect(repositoryContentSearch).toHaveBeenCalled());
        expect(await screen.findByText("没有匹配")).toBeTruthy();

        await fireEvent.click(screen.getByRole("button", { name: "仅改动" }));
        await waitFor(() => expect(repositoryContentSearch).toHaveBeenLastCalledWith(repoPath, "panel", { kind: "changed" }, false, 200, 4, expect.any(Number)));

        await fireEvent.click(screen.getByRole("checkbox", { name: /包含忽略/ }));
        await waitFor(() => expect(repositoryContentSearch).toHaveBeenLastCalledWith(repoPath, "panel", { kind: "changed" }, true, 200, 4, expect.any(Number)));

        repositoryContentSearch.mockResolvedValue(
          contentSearch({ matches: [{ path: "src/a.ts", line: 3, column: 1, text: "panel" }], truncated: true, skippedFiles: 3, textTruncated: true, message: "结果达到上限。" }),
        );
        await fireEvent.input(input, { target: { value: "panel " } });
        await waitFor(() => expect(screen.getByText(/已截断/)).toBeTruthy());
        expect(screen.getByText(/跳过 3 个文件/)).toBeTruthy();
        const status = screen.getByRole("status");
        expect(status.querySelector(".file-search-note-main")?.textContent).toBe("1 处匹配 · 1 个文件");
        expect(
          [...status.querySelectorAll(".file-search-note-meta > span")].map((item) => item.textContent),
        ).toEqual(["已截断，请缩小范围", "片段被截短", "跳过 3 个文件"]);

        repositoryContentSearch.mockRejectedValue({ code: "io", message: "无法读取 src/b.ts。" });
        await fireEvent.input(input, { target: { value: "pane" } });
        await waitFor(() => expect(screen.getByText("无法读取 src/b.ts。")).toBeTruthy());
        expect(screen.queryByRole("option", { name: /panel/ })).toBeNull();
      }],
      ["当前目录范围只在选中目录时可用，并把该目录交给后端", async () => {
        treeDirs();
        repositoryContentSearch.mockResolvedValue(contentSearch());
        const view = render(RepositoryFiles, { props: viewProps() as never });
        await screen.findByRole("tree", { name: "仓库文件" });
        // 命令入口不选中行。右键菜单会先选中那一行，当前目录就会变成可用。
        await (view.component as FilesHost).focusSearch("content");
        const input = screen.getByRole("textbox", { name: "全仓库文本搜索" });

        // 还没选中任何东西：当前目录不可用，并给出原因。
        const directoryScope = screen.getByRole("button", { name: "当前目录" }) as HTMLButtonElement;
        expect(directoryScope.disabled).toBe(true);
        expect(directoryScope.title).toContain("先在文件树里选中");

        await fireEvent.click(screen.getByRole("button", { name: "关闭搜索" }));
        const freshTree = await screen.findByRole("tree", { name: "仓库文件" });
        await fireEvent.click(within(freshTree).getByRole("treeitem", { name: /^src$/ }));
        await openTreeAction("全仓库搜索", /^src$/);
        await fireEvent.input(screen.getByRole("textbox", { name: "全仓库文本搜索" }), { target: { value: "panel" } });
        await fireEvent.click(screen.getByRole("button", { name: "当前目录" }));
        await waitFor(() =>
          expect(repositoryContentSearch).toHaveBeenLastCalledWith(repoPath, "panel", { kind: "directory", path: "src" }, false, 200, 4, expect.any(Number)),
        );
        expect(input).toBeTruthy();
      }],
      ["补齐被截断时说结果不完整，不显示「没有匹配的路径」", async () => {
        treeDirs();
        repositoryPathSearch.mockResolvedValue({
          generation: 4,
          query: "part",
          directory: null,
          includeIgnored: false,
          scanned: 400,
          entries: pathEntries(70),
          truncated: true,
          message: "路径结果达到上限。",
        });
        render(RepositoryFiles, { props: viewProps() as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalled());
        await fireEvent.input(screen.getByRole("textbox", { name: "过滤文件树" }), { target: { value: "part" } });

        await waitFor(() => expect(screen.getByText(/补齐结果不完整/)).toBeTruthy());
        expect(screen.queryByText("没有匹配的路径")).toBeNull();
        expect(screen.queryByText(/补齐也没有找到更多路径/)).toBeNull();
      }],
      ["补齐失败时显示失败原因，不把失败说成没有匹配", async () => {
        treeDirs();
        repositoryPathSearch.mockRejectedValue({ code: "io", message: "无法遍历 src 目录。" });
        render(RepositoryFiles, { props: viewProps() as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalled());
        await fireEvent.input(screen.getByRole("textbox", { name: "过滤文件树" }), { target: { value: "nothing-here" } });

        await waitFor(() => expect(screen.getAllByText(/全仓库补齐失败/).length).toBeGreaterThan(0));
        expect(screen.getAllByText(/无法遍历 src 目录。/).length).toBeGreaterThan(0);
        expect(screen.queryByText("没有匹配的路径")).toBeNull();
        expect(screen.queryByText(/补齐也没有找到更多路径/)).toBeNull();
      }],
      ["补齐失败时就地重试同一个过滤词，不用改词或重开视图", async () => {
        treeDirs();
        repositoryPathSearch.mockRejectedValue({ code: "io", message: "无法遍历 src 目录。" });
        render(RepositoryFiles, { props: viewProps() as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalled());
        await fireEvent.input(screen.getByRole("textbox", { name: "过滤文件树" }), { target: { value: "part" } });
        await waitFor(() => expect(screen.getAllByText(/全仓库补齐失败/).length).toBeGreaterThan(0));

        repositoryPathSearch.mockResolvedValue({
          generation: 4,
          query: "part",
          directory: null,
          includeIgnored: false,
          scanned: 3,
          entries: pathEntries(2),
          truncated: false,
          message: null,
        });
        const calls = repositoryPathSearch.mock.calls.length;
        await fireEvent.click(screen.getAllByRole("button", { name: "重试补齐" })[0]);
        // 同一个过滤词原样重发：不是让用户先改词，也不是靠换视图触发。
        await waitFor(() => expect(repositoryPathSearch).toHaveBeenLastCalledWith(repoPath, "part", null, false, 200, 4, expect.any(Number)));
        expect(repositoryPathSearch.mock.calls.length).toBeGreaterThan(calls);
        await waitFor(() => expect(screen.queryByText(/全仓库补齐失败/)).toBeNull());
      }],
      ["全文搜索失败时原因旁就能重发同一个查询", async () => {
        treeDirs();
        repositoryContentSearch.mockRejectedValue({ code: "io", message: "无法读取 src/b.ts。" });
        render(RepositoryFiles, { props: viewProps() as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalled());

        await openTreeAction("全仓库搜索");
        await fireEvent.input(screen.getByRole("textbox", { name: "全仓库文本搜索" }), { target: { value: "panel" } });
        await waitFor(() => expect(alertContaining("无法读取 src/b.ts。")).toBeTruthy());
        const alert = alertContaining("无法读取 src/b.ts。")!;
        // 恢复入口与原因在同一个失败块里：不需要先关闭搜索再去别处找。
        expect(within(alert).getByRole("button", { name: "重试搜索" })).toBeTruthy();

        repositoryContentSearch.mockResolvedValue(
          contentSearch({ matches: [{ path: "src/a.ts", line: 2, column: 1, text: "panel" }] }),
        );
        await fireEvent.click(within(alert).getByRole("button", { name: "重试搜索" }));
        await waitFor(() => expect(repositoryContentSearch).toHaveBeenCalledTimes(2));
        expect(await screen.findByRole("option", { name: /panel/ })).toBeTruthy();
        expect(screen.queryByText("无法读取 src/b.ts。")).toBeNull();
      }],
      ["全文搜索失败时可重新读取目录，读完后自动重跑这次搜索", async () => {
        treeDirs();
        repositoryContentSearch.mockRejectedValue({ code: "io", message: "搜索时有一个目录读取失败。" });
        render(RepositoryFiles, { props: viewProps() as never });
        await waitFor(() => expect(repositoryDirectory).toHaveBeenCalled());

        await openTreeAction("全仓库搜索");
        await fireEvent.input(screen.getByRole("textbox", { name: "全仓库文本搜索" }), { target: { value: "panel" } });
        await waitFor(() => expect(alertContaining("搜索时有一个目录读取失败。")).toBeTruthy());
        const alert = alertContaining("搜索时有一个目录读取失败。")!;

        const readsBefore = repositoryDirectory.mock.calls.length;
        repositoryContentSearch.mockResolvedValue(
          contentSearch({ matches: [{ path: "src/a.ts", line: 2, column: 1, text: "panel" }] }),
        );
        await fireEvent.click(within(alert).getByRole("button", { name: "重新读取目录" }));
        await waitFor(() => expect(repositoryDirectory.mock.calls.length).toBeGreaterThan(readsBefore));
        await waitFor(() => expect(repositoryContentSearch).toHaveBeenCalledTimes(2));
        expect(await screen.findByRole("option", { name: /panel/ })).toBeTruthy();
      }],
      ["显示匹配后代次前进：撤下结果与旧行号，不跳到新内容的错误位置", async () => {
        repositoryFileContent.mockImplementation((_repo: string, path: string, offset: number, _limit: number | undefined, generation: number) =>
          Promise.resolve({
            generation,
            path,
            kind: "text",
            size: 40,
            offset,
            lines: ["alpha", "beta panel", "gamma"],
            nextOffset: 3,
            hasMore: false,
            truncated: false,
            message: null,
          }),
        );
        repositoryContentSearch.mockResolvedValue(
          contentSearch({ scope: "file", scopePath: "src/a.ts", matches: [{ path: "src/a.ts", line: 2, column: 6, text: "beta panel" }] }),
        );

        const view = render(FileContent, {
          props: {
            active: true,
            opened: opened(),
            path: "src/a.ts",
            generation: 4,
            disabled: false,
            nextId: () => 1,
            onGeneration: vi.fn(),
          } as never,
        });
        await waitFor(() => expect(repositoryFileContent).toHaveBeenCalled());

        await fireEvent.click(screen.getByRole("button", { name: "在文件内搜索" }));
        await fireEvent.input(screen.getByRole("textbox", { name: "文件内搜索关键词" }), { target: { value: "panel" } });
        expect(await screen.findByRole("option", { name: /beta panel/ })).toBeTruthy();

        // 代次前进：旧匹配的行号不再可信，结果与高亮都要消失。
        await view.rerender({
          active: true,
          opened: opened(repoPath, 5),
          path: "src/a.ts",
          generation: 5,
          disabled: false,
          nextId: () => 1,
          onGeneration: vi.fn(),
        } as never);
        await waitFor(() => expect(screen.queryByRole("option", { name: /beta panel/ })).toBeNull());
        expect(document.querySelector(".file-line.hit")).toBeNull();
      }],
    ]);
  }, 10 * STEP_TIMEOUT);
});
