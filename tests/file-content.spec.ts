import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

const repositoryFileContent = vi.hoisted(() => vi.fn());
const repositoryContentSearch = vi.hoisted(() => vi.fn());
const filePreview = vi.hoisted(() => vi.fn());
const repositoryDocument = vi.hoisted(() => vi.fn());
const documentResource = vi.hoisted(() => vi.fn());
const openDocumentUrl = vi.hoisted(() => vi.fn());
const cancelDocumentResources = vi.hoisted(() => vi.fn(async () => {}));
const repositoryEditSnapshot = vi.hoisted(() => vi.fn());
const repositoryEditSave = vi.hoisted(() => vi.fn());
const repositoryDirectory = vi.hoisted(() => vi.fn());
const blameView = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api", () => ({
  api: {
    repositoryFileContent,
    repositoryEditSnapshot,
    repositoryEditSave,
    repositoryDirectory,
    repositoryContentSearch,
    blameView,
    commitDetail: vi.fn(async () => ({ body: "" })),
    commitFileDiff: vi.fn(async () => ({ binary: false, lines: [] })),
    filePreview,
    repositoryDocument,
    documentResource,
    documentRemoteImage: vi.fn(),
    openDocumentUrl,
    cancelDocumentResources,
  },
}));
// 沙箱禁止管道子进程，Vite 无法转换 Worker URL：这里只验证文本与定位，分词不作为被测行为。
const cancelHighlight = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/syntax/client", () => ({ highlightLines: vi.fn(() => cancelHighlight) }));
import FileContent from "../src/lib/components/FileContent.svelte";
import { resetSyntaxPrefs } from "../src/lib/syntax/prefs.svelte";
import type { OpenedRepository, RepositoryContentSearch, RepositoryFileContent } from "../src/lib/types";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

const repoPath = "C:/work/demo";

const opened: OpenedRepository = {
  summary: { name: "demo", path: repoPath },
  generation: 4,
  snapshot: {
    generation: 4,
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
    files: [
      { path: "src/App.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
    ],
  },
  draft: "",
  watchDegraded: false,
};

function text(overrides: Partial<RepositoryFileContent> = {}): RepositoryFileContent {
  return {
    generation: 4,
    path: "src/App.ts",
    kind: "text",
    size: 2048,
    offset: 0,
    lines: ["import { api } from \"./api\";", "", "const value = 1;"],
    nextOffset: 3,
    hasMore: false,
    truncated: false,
    message: null,
    ...overrides,
  };
}

function props(overrides: Record<string, unknown> = {}) {
  return {
    active: true,
    opened,
    path: "src/App.ts",
    generation: 4,
    disabled: false,
    nextId: () => 1,
    onGeneration: vi.fn(),
    onFileHistory: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  repositoryFileContent.mockReset();
  repositoryContentSearch.mockReset();
  filePreview.mockReset();
  repositoryDocument.mockReset();
  documentResource.mockReset();
  openDocumentUrl.mockReset();
  cancelDocumentResources.mockClear();
  repositoryEditSnapshot.mockReset();
  repositoryEditSave.mockReset();
  repositoryDirectory.mockReset();
  blameView.mockReset();
  resetSyntaxPrefs();
});

describe("代码页", () => {
  it("文件内容与文件内搜索丢弃迟到响应，续读不混合两个版本", async () => {
    await runSteps([
      ["A 文件搜索未返回就切到 B：旧匹配不显示、也不按旧行号跳行", async () => {
        repositoryFileContent.mockResolvedValue(text());
        let finishSearch!: (value: RepositoryContentSearch) => void;
        repositoryContentSearch.mockImplementationOnce(() => new Promise<RepositoryContentSearch>((resolve) => (finishSearch = resolve)));
        const view = render(FileContent, { props: props() as never });
        await fireEvent.click(await screen.findByRole("button", { name: "在文件内搜索" }));
        const input = await screen.findByLabelText("文件内搜索关键词");
        await fireEvent.input(input, { target: { value: "needle" } });
        await waitFor(() => expect(repositoryContentSearch).toHaveBeenCalledTimes(1));
        expect(repositoryContentSearch.mock.calls[0][2]).toEqual({ kind: "file", path: "src/App.ts" });

        repositoryFileContent.mockResolvedValue(text({ path: "src/other.ts", lines: ["const other = true;"] }));
        await view.rerender(props({ path: "src/other.ts" }) as never);
        await waitFor(() => expect(screen.getByText("const other = true;")).toBeTruthy());
        repositoryFileContent.mockClear();

        // 旧文件的匹配这时才回来：既不能写进当前文件，也不能成为跳行目标。
        finishSearch({
          generation: 4,
          query: "needle",
          scope: "file",
          scopePath: "src/App.ts",
          matches: [{ path: "src/App.ts", line: 90, column: 3, text: "  const needle = 1;" }],
          filesScanned: 1,
          skipped: [],
          skippedFiles: 0,
          truncated: false,
          textTruncated: false,
          message: null,
        } satisfies RepositoryContentSearch);
        await new Promise((resolve) => setTimeout(resolve, 0));

        await fireEvent.click(await screen.findByRole("button", { name: "在文件内搜索" }));
        expect(screen.queryByText(/处匹配/)).toBeNull();
        expect(screen.queryByRole("option")).toBeNull();
        expect(repositoryFileContent.mock.calls.every((call) => call[2] !== 89)).toBe(true);
      }],
      ["代次前进后旧代次的搜索响应不再显示", async () => {
        repositoryFileContent.mockResolvedValue(text());
        let finishSearch!: (value: RepositoryContentSearch) => void;
        repositoryContentSearch.mockImplementationOnce(() => new Promise<RepositoryContentSearch>((resolve) => (finishSearch = resolve)));
        const view = render(FileContent, { props: props() as never });
        await fireEvent.click(await screen.findByRole("button", { name: "在文件内搜索" }));
        const input = await screen.findByLabelText("文件内搜索关键词");
        await fireEvent.input(input, { target: { value: "needle" } });
        await waitFor(() => expect(repositoryContentSearch).toHaveBeenCalledTimes(1));

        await view.rerender(props({ generation: 5 }) as never);
        finishSearch({
          generation: 4,
          query: "needle",
          scope: "file",
          scopePath: "src/App.ts",
          matches: [{ path: "src/App.ts", line: 2, column: 3, text: "const needle = 1;" }],
          filesScanned: 1,
          skipped: [],
          skippedFiles: 0,
          truncated: false,
          textTruncated: false,
          message: null,
        } satisfies RepositoryContentSearch);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(screen.queryByText(/处匹配/)).toBeNull();
        expect(screen.queryByRole("option")).toBeNull();
      }],
      ["续读遇到文件已变时重新读取，不把两份版本拼在一起", async () => {
        repositoryFileContent.mockResolvedValueOnce(text({ version: "old", hasMore: true }));
        const view = render(FileContent, { props: props({ contentVersion: "old" }) as never });
        await screen.findByText("const value = 1;");
        repositoryFileContent.mockResolvedValueOnce(text({ version: "new", offset: 3, lines: ["new tail"] }));
        repositoryFileContent.mockResolvedValueOnce(text({ version: "new", lines: ["new complete page"] }));
        const scroller = view.container.querySelector<HTMLElement>(".file-code")!;
        scroller.scrollTop = 1000;
        await fireEvent.wheel(scroller, { deltaY: 40 });
        await screen.findByText("new complete page");
        expect(screen.queryByText("const value = 1;")).toBeNull();
        expect(screen.queryByText("new tail")).toBeNull();
        expect(repositoryFileContent.mock.calls.map((call) => call[2])).toEqual([0, 3, 0]);
      }],
      ["读取失败清掉旧内容，不把旧内容继续标成当前文件", async () => {
        repositoryFileContent.mockResolvedValueOnce(text());
        const view = render(FileContent, { props: props() as never });
        await waitFor(() => expect(screen.getByText("const value = 1;")).toBeTruthy());
        repositoryFileContent.mockRejectedValueOnce({ code: "path_unreadable", message: "文件已被删除。" });
        await view.rerender(props({ path: "src/App.ts", generation: 5 }) as never);
        expect(await screen.findByText("文件已被删除。")).toBeTruthy();
        expect(screen.queryByText("const value = 1;")).toBeNull();
        expect(screen.getByRole("button", { name: "重新读取" })).toBeTruthy();
      }],
      ["迟到的旧文件响应不覆盖新的当前文件", async () => {
        let finishOld!: (value: RepositoryFileContent) => void;
        repositoryFileContent.mockImplementationOnce(() => new Promise<RepositoryFileContent>((resolve) => (finishOld = resolve)));
        const view = render(FileContent, { props: props() as never });
        await waitFor(() => expect(repositoryFileContent).toHaveBeenCalledTimes(1));
        repositoryFileContent.mockResolvedValueOnce(text({ path: "src/other.ts", lines: ["const other = true;"] }));
        await view.rerender(props({ path: "src/other.ts" }) as never);
        await waitFor(() => expect(screen.getByText("const other = true;")).toBeTruthy());
        finishOld(text({ lines: ["const stale = true;"] }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(screen.queryByText("const stale = true;")).toBeNull();
      }],
    ]);
  }, 5 * STEP_TIMEOUT);
});
