import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { pickMenuItem, rootMenu } from "./helpers/menu";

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
import { codeRowHeight, resetCodePrefs, setCodeFontSize } from "../src/lib/code-prefs.svelte";
import { resetSyntaxPrefs } from "../src/lib/syntax/prefs.svelte";
import { createFileEditor } from "../src/lib/file-editor.svelte";
import type {
  OpenedRepository,
  RepositoryContentSearch,
  RepositoryDocument,
  RepositoryEditSnapshot,
  RepositoryFileContent,
} from "../src/lib/types";
import { formatBytes } from "../src/lib/ui";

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

it("大文件续读释放旧页后继续使用绝对偏移，并可回到开头", async () => {
  repositoryFileContent.mockImplementation(async (_repo: string, _path: string, offset: number) => text({
    offset,
    lines: Array.from({ length: 500 }, (_, index) => `row-${offset + index + 1}`),
    nextOffset: offset + 500,
    hasMore: true,
  }));
  const view = render(FileContent, { props: props() });
  await screen.findByText("row-1");
  expect(screen.queryByRole("button", { name: /继续读取后续内容/ })).toBeNull();
  expect(view.container.querySelector(".file-status")?.textContent).not.toContain("还有更多");
  const scroller = view.container.querySelector<HTMLDivElement>(".file-code")!;
  for (let page = 1; page <= 21; page += 1) {
    scroller.scrollTop = 1_000_000;
    await fireEvent.wheel(scroller, { deltaY: 40 });
    await waitFor(() => expect(repositoryFileContent.mock.calls.at(-1)?.[2]).toBe(page * 500));
    await waitFor(() => expect(view.container.querySelector(".file-status .spinner")).toBeNull());
  }
  expect(screen.getByText("正在显示第 1001 行起的内容")).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: "回到开头" }));
  await screen.findByText("row-1");
  expect(repositoryFileContent.mock.calls.at(-1)?.[2]).toBe(0);
});

it("向上滚动到已读开头时自动读取前一页，并保持原来的阅读位置", async () => {
  repositoryFileContent.mockImplementation(async (_repo: string, _path: string, offset: number, limit?: number) => {
    const count = Math.min(limit ?? 500, 3000 - offset);
    return text({
      offset,
      lines: Array.from({ length: count }, (_, index) => `row-${offset + index + 1}`),
      nextOffset: offset + count,
      hasMore: offset + count < 3000,
    });
  });
  const view = render(FileContent, { props: props({ line: 1201, lineSerial: 1 }) as never });
  await waitFor(() => expect(screen.getByText("正在显示第 1201 行起的内容")).toBeTruthy());
  const scroller = view.container.querySelector<HTMLDivElement>(".file-code")!;
  scroller.scrollTop = 0;
  await fireEvent.wheel(scroller, { deltaY: -40 });
  await waitFor(() => expect(screen.getByText("正在显示第 701 行起的内容")).toBeTruthy());
  expect(repositoryFileContent.mock.calls.at(-1)?.slice(2, 4)).toEqual([700, 500]);
  const rowHeight = Number.parseFloat(scroller.querySelector<HTMLElement>("[data-file-line]")!.style.height);
  await waitFor(() => expect(scroller.scrollTop).toBe(500 * rowHeight));
});

it("恢复或跳转到超出文件长度的位置时往回读到有内容的一页，不显示空白", async () => {
  repositoryFileContent.mockImplementation(async (_repo: string, _path: string, offset: number) => {
    const count = Math.max(0, Math.min(500, 800 - offset));
    return text({
      offset,
      lines: Array.from({ length: count }, (_, index) => `row-${offset + index + 1}`),
      nextOffset: offset + count,
      hasMore: offset + count < 800,
    });
  });
  render(FileContent, { props: props({ line: 1516, lineSerial: 1 }) as never });
  await waitFor(() => expect(screen.getByText("正在显示第 759 行起的内容")).toBeTruthy());
  expect(repositoryFileContent.mock.calls.map((call) => call[2])).toEqual([1515, 758]);
  expect(await screen.findByText(/文件比定位目标短/)).toBeTruthy();
  expect(screen.getByText(/第 759–800 行/)).toBeTruthy();
});

it("没有选中文件时，空态提示跟着左栏走：搜索面板打开时不再让人去点一棵不存在的目录树", async () => {
  repositoryFileContent.mockResolvedValue(text());
  const view = render(FileContent, { props: props({ path: null }) as never });
  expect(await screen.findByText("选择一个文件开始浏览")).toBeTruthy();
  expect(screen.getByText("在左侧目录树中点选文件，或直接按路径打开。")).toBeTruthy();

  await view.rerender(props({ path: null, searchPanelOpen: true }) as never);
  expect(screen.getByText("在左侧搜索结果里选一条，或直接按路径打开；关闭搜索（Esc）回到目录树。")).toBeTruthy();
  expect(screen.queryByText("在左侧目录树中点选文件，或直接按路径打开。")).toBeNull();
});

/** 某一行代码里的第一个文本节点（跳过 Svelte 的锚点注释）。 */
function lineText(container: HTMLElement, line: number): Text {
  const host = container.querySelector(`[data-file-line="${line}"] .code-in`)!;
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text;
}

async function scrollAndSave(scroller: HTMLElement) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await fireEvent.scroll(scroller);
    await vi.advanceTimersByTimeAsync(120);
  } finally {
    vi.useRealTimers();
  }
}

describe("代码页", () => {
  it("显示面包屑、Git 状态、语言、大小与行号", async () => {
    repositoryFileContent.mockResolvedValue(text());
    const { container } = render(FileContent, { props: props() as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="1"]')).toBeTruthy());
    expect(screen.getByText("src")).toBeTruthy();
    expect(screen.getByText("App.ts")).toBeTruthy();
    expect(screen.getByTitle("src/App.ts")).toBeTruthy();
    expect(screen.getByLabelText("Git 状态：修改")).toBeTruthy();
    expect(screen.getByText("2 KB")).toBeTruthy();
    expect(screen.getByRole("button", { name: /语法高亮语言/ })).toBeTruthy();
    const first = container.querySelector('[data-file-line="1"]')!;
    expect(first.textContent).toContain("import");
    // 空白行也要占一个行号，不能把空行挤掉。
    expect(container.querySelector('[data-file-line="2"]')).toBeTruthy();

    // 复制路径在「更多」里，完成后底部状态条给出反馈
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    await pickMenuItem(rootMenu(), "复制", /相对路径/);
    expect(writeText).toHaveBeenCalledWith("src/App.ts");
    await waitFor(() => expect(container.querySelector(".file-status")?.textContent).toContain("已复制"));
  });

  it("Ctrl+A 只选中这个文件的全部已读内容，复制写入整份文本，点一下或 Esc 取消", async () => {
    repositoryFileContent.mockResolvedValue(text());
    const { container } = render(FileContent, { props: props() as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="1"]')).toBeTruthy());
    const code = container.querySelector<HTMLElement>(".file-code")!;
    const selectAll = vi.spyOn(window.getSelection()!, "selectAllChildren");
    code.focus();
    const event = new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true });
    code.dispatchEvent(event);
    await tick();
    // 整个窗口不会被选中：原生全选被拦下，选区由代码区自己画。
    expect(event.defaultPrevented).toBe(true);
    expect(selectAll).not.toHaveBeenCalled();
    expect(code.classList.contains("select-all")).toBe(true);

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await fireEvent.keyDown(code, { key: "c", ctrlKey: true });
    expect(writeText).toHaveBeenCalledWith('import { api } from "./api";\n\nconst value = 1;');

    await fireEvent.keyDown(code, { key: "Escape" });
    expect(code.classList.contains("select-all")).toBe(false);
    await fireEvent.keyDown(code, { key: "a", ctrlKey: true });
    expect(code.classList.contains("select-all")).toBe(true);
    await fireEvent.pointerDown(code);
    expect(code.classList.contains("select-all")).toBe(false);
    selectAll.mockRestore();
  });

  it("续读在滚动到底部时自动从上次结束处继续，不渲染冗余提示条", async () => {
    repositoryFileContent.mockResolvedValueOnce(text({ hasMore: true, nextOffset: 3 }));
    const view = render(FileContent, { props: props() as never });
    await screen.findByText("const value = 1;");
    expect(screen.queryByRole("button", { name: /继续读取后续内容/ })).toBeNull();
    expect(view.container.querySelector(".file-status")?.textContent).not.toContain("还有更多");
    repositoryFileContent.mockResolvedValueOnce(text({ offset: 3, lines: ["line-4", "line-5"], nextOffset: 5, hasMore: false }));
    const scroller = view.container.querySelector<HTMLDivElement>(".file-code")!;
    scroller.scrollTop = 1000;
    await fireEvent.wheel(scroller, { deltaY: 40 });
    await waitFor(() => expect(repositoryFileContent).toHaveBeenLastCalledWith(repoPath, "src/App.ts", 3, undefined, 4, 1));
    await waitFor(() => expect(screen.getByText("line-5")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /继续读取后续内容/ })).toBeNull();
    await view.rerender(props() as never);
  });

  it("点击行号高亮当前行，点击状态栏行数可打开跳行输入", async () => {
    repositoryFileContent.mockResolvedValueOnce(text());
    const { container } = render(FileContent, { props: props() as never });
    const row2 = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-file-line="2"]');
      expect(el).toBeTruthy();
      return el!;
    });
    const ln2 = row2.querySelector<HTMLElement>(".ln")!;
    await fireEvent.click(ln2);
    expect(row2.classList.contains("active")).toBe(true);
    expect(container.querySelector(".file-status")?.textContent).toContain("第 2 行 · 3 行");
    await fireEvent.click(ln2);
    expect(row2.classList.contains("active")).toBe(false);
    await fireEvent.click(container.querySelector<HTMLButtonElement>(".file-status-btn")!);
    expect(await screen.findByLabelText("跳到行号")).toBeTruthy();
  });

  it("跳行按偏移重新读取，目标不在已加载页时不只滚动 DOM", async () => {
    repositoryFileContent.mockResolvedValueOnce(text());
    const { container } = render(FileContent, { props: props() as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="1"]')).toBeTruthy());
    repositoryFileContent.mockResolvedValueOnce(text({ offset: 119, lines: ["const target = 1;"], nextOffset: 120 }));
    await fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "跳到行…" }));
    const input = await screen.findByLabelText("跳到行号");
    await fireEvent.input(input, { target: { value: "120" } });
    await fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(repositoryFileContent).toHaveBeenLastCalledWith(repoPath, "src/App.ts", 119, undefined, 4, 1));
    expect(await screen.findByText(/正在显示第 120 行起的内容/)).toBeTruthy();
    expect(container.querySelector('[data-file-line="120"]')).toBeTruthy();
  });

  it("文件内搜索走单文件 scope，可跳到未加载的那一行", async () => {
    repositoryFileContent.mockResolvedValueOnce(text());
    repositoryContentSearch.mockResolvedValue({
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
    const view = render(FileContent, { props: props() as never });
    await fireEvent.click(await screen.findByRole("button", { name: "在文件内搜索" }));
    const input = await screen.findByLabelText("文件内搜索关键词");
    await fireEvent.input(input, { target: { value: "needle" } });
    await waitFor(() => expect(repositoryContentSearch).toHaveBeenCalled());
    expect(repositoryContentSearch.mock.calls[0].slice(0, 4)).toEqual([repoPath, "needle", { kind: "file", path: "src/App.ts" }, false]);

    expect(await screen.findByText(/1 处匹配/)).toBeTruthy();
    repositoryFileContent.mockResolvedValueOnce(text({ offset: 89, lines: ["  const needle = 1;"], nextOffset: 90 }));
    await fireEvent.click(screen.getByRole("option"));
    await waitFor(() => expect(repositoryFileContent).toHaveBeenLastCalledWith(repoPath, "src/App.ts", 89, undefined, 4, 1));
    await view.rerender(props() as never);
  });

  it("文件搜索组字只提交一次，换词、清空或关闭后不能按旧命中跳行", async () => {
    const result: RepositoryContentSearch = {
      generation: 4, query: "说明", scope: "file", scopePath: "src/App.ts",
      matches: [{ path: "src/App.ts", line: 90, column: 1, text: "说明" }],
      filesScanned: 1, skipped: [], skippedFiles: 0, truncated: false, textTruncated: false, message: null,
    };
    let finish!: (value: RepositoryContentSearch) => void;
    repositoryFileContent.mockResolvedValue(text());
    repositoryContentSearch.mockResolvedValueOnce(result)
      .mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(FileContent, { props: props() as never });
    await fireEvent.click(await screen.findByRole("button", { name: "在文件内搜索" }));
    const input = await screen.findByLabelText("文件内搜索关键词");
    await fireEvent.compositionStart(input);
    await fireEvent.input(input, { target: { value: "说明" } });
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(repositoryContentSearch).not.toHaveBeenCalled();
    await fireEvent.compositionEnd(input);
    await fireEvent.input(input, { target: { value: "说明" } });
    expect(await screen.findByRole("option")).toBeTruthy();
    expect(repositoryContentSearch).toHaveBeenCalledTimes(1);
    await fireEvent.input(input, { target: { value: "下一个" } });
    expect(screen.queryByRole("option")).toBeNull();
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(repositoryFileContent).toHaveBeenCalledTimes(1);
    await fireEvent.input(input, { target: { value: "" } });
    finish(result);
    await tick();
    expect(screen.queryByRole("option")).toBeNull();
    await fireEvent.input(input, { target: { value: "文字" } });
    await fireEvent.keyDown(input, { key: "Escape" });
    finish(result);
    await fireEvent.click(screen.getByRole("button", { name: "在文件内搜索" }));
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByLabelText("文件内搜索关键词")).toHaveProperty("value", "");
  });

  it("选中单行文字后 Ctrl+F：查找框带入选区并全选，立即定位到选区所在行的匹配", async () => {
    repositoryFileContent.mockResolvedValue(text());
    repositoryContentSearch.mockResolvedValue({
      generation: 4,
      query: "value",
      scope: "file",
      scopePath: "src/App.ts",
      matches: [
        { path: "src/App.ts", line: 1, column: 1, text: "value" },
        { path: "src/App.ts", line: 3, column: 7, text: "const value = 1;" },
      ],
      filesScanned: 1,
      skipped: [],
      skippedFiles: 0,
      truncated: false,
      textTruncated: false,
      message: null,
    } satisfies RepositoryContentSearch);
    const { container } = render(FileContent, { props: props() as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="3"]')).toBeTruthy());
    const code = container.querySelector<HTMLElement>(".file-code")!;
    const textNode = lineText(container, 3);
    const range = document.createRange();
    range.setStart(textNode, 6);
    range.setEnd(textNode, 11);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    code.focus();
    await fireEvent.keyDown(code, { key: "f", ctrlKey: true });
    const input = (await screen.findByLabelText("文件内搜索关键词")) as HTMLInputElement;
    expect(input.value).toBe("value");
    await waitFor(() => expect(repositoryContentSearch).toHaveBeenCalled());
    expect(repositoryContentSearch.mock.calls[0][1]).toBe("value");
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
    // 定位到选区所在的第 3 行，而不是第一处匹配。
    await waitFor(() => expect(container.querySelector('[data-file-line="3"]')?.classList.contains("hit")).toBe(true));
    expect(screen.getByText(/2\/2 处匹配/)).toBeTruthy();
    window.getSelection()!.removeAllRanges();
  });

  it("跨行选区按 Ctrl+F 不带入，只打开查找框", async () => {
    repositoryFileContent.mockResolvedValue(text());
    const { container } = render(FileContent, { props: props() as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="3"]')).toBeTruthy());
    const code = container.querySelector<HTMLElement>(".file-code")!;
    const range = document.createRange();
    range.setStart(lineText(container, 1), 0);
    range.setEnd(lineText(container, 3), 5);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    code.focus();
    await fireEvent.keyDown(code, { key: "f", ctrlKey: true });
    const input = (await screen.findByLabelText("文件内搜索关键词")) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(repositoryContentSearch).not.toHaveBeenCalled();
    window.getSelection()!.removeAllRanges();
  });

  it("文件内搜索失败时就地重试，或重读文件后重找", async () => {
    repositoryFileContent.mockResolvedValue(text());
    render(FileContent, { props: props() as never });
    await fireEvent.click(await screen.findByRole("button", { name: "在文件内搜索" }));
    const input = await screen.findByLabelText("文件内搜索关键词");

    repositoryContentSearch.mockRejectedValue({ code: "io", message: "无法在这个文件里搜索。" });
    await fireEvent.input(input, { target: { value: "value" } });
    await waitFor(() => expect(screen.getByText("无法在这个文件里搜索。")).toBeTruthy());
    // 原因旁边就是两个恢复动作：重发同一个关键词，或先重读文件再重找。
    expect(screen.getByRole("button", { name: "重试查找" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新读取文件" })).toBeTruthy();

    repositoryContentSearch.mockResolvedValue({
      generation: 4,
      query: "value",
      scope: "file",
      scopePath: "src/App.ts",
      matches: [{ path: "src/App.ts", line: 3, column: 7, text: "const value = 1;" }],
      filesScanned: 1,
      skipped: [],
      skippedFiles: 0,
      truncated: false,
      textTruncated: false,
      message: null,
    } satisfies RepositoryContentSearch);
    await fireEvent.click(screen.getByRole("button", { name: "重试查找" }));
    expect(await screen.findByText(/1 处匹配/)).toBeTruthy();
    expect(screen.queryByText("无法在这个文件里搜索。")).toBeNull();
    // 失败块随请求撤下又重建，焦点不能掉到 body：键盘用户要能接着在查找框里操作。
    expect(document.activeElement).toBe(screen.getByLabelText("文件内搜索关键词"));

    // 第二个入口：重读文件本身，读完后自动按当前内容重找一次，不停在「只重读不重找」。
    repositoryContentSearch.mockRejectedValueOnce({ code: "io", message: "无法在这个文件里搜索。" });
    await fireEvent.input(input, { target: { value: "value " } });
    await waitFor(() => expect(screen.getByText("无法在这个文件里搜索。")).toBeTruthy());
    const readsBefore = repositoryFileContent.mock.calls.length;
    const searchesBefore = repositoryContentSearch.mock.calls.length;
    await fireEvent.click(screen.getByRole("button", { name: "重新读取文件" }));
    await waitFor(() => expect(repositoryFileContent.mock.calls.length).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(repositoryContentSearch.mock.calls.length).toBeGreaterThan(searchesBefore));
    expect(await screen.findByText(/1 处匹配/)).toBeTruthy();
  });

  it("A 文件搜索未返回就切到 B：旧匹配不显示、也不按旧行号跳行", async () => {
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
  });

  it("代次前进后旧代次的搜索响应不再显示", async () => {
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
  });

  it("未知扩展名按纯文本显示，原文仍然可读", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "Makefile", lines: ["all:", "\tgo build ./..."] }));
    const { container } = render(FileContent, { props: props({ path: "Makefile" }) as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="1"]')).toBeTruthy());
    expect(screen.getByRole("button", { name: /语法高亮语言/ })).toBeTruthy();
    expect(container.querySelector('[data-file-line="1"]')!.textContent).toContain("all:");
  });
});

describe("真实状态与读取边界", () => {
  it("无关文件的代次变化保留已加载分页、DOM 与阅读位置", async () => {
    repositoryFileContent.mockResolvedValueOnce(text({ hasMore: true }));
    const view = render(FileContent, { props: props({ contentVersion: "unchanged" }) as never });
    await screen.findByText("const value = 1;");
    repositoryFileContent.mockResolvedValueOnce(text({ offset: 3, lines: ["last loaded line"], nextOffset: 4 }));
    const scroller = view.container.querySelector<HTMLElement>(".file-code")!;
    scroller.scrollTop = 1000;
    await fireEvent.wheel(scroller, { deltaY: 40 });
    await screen.findByText("last loaded line");
    const row = view.container.querySelector('[data-file-line="1"]');
    scroller.scrollTop = 40;
    await fireEvent.scroll(scroller);
    for (let generation = 5; generation < 9; generation++) {
      await view.rerender(props({ generation, contentVersion: "unchanged" }) as never);
    }
    expect(repositoryFileContent).toHaveBeenCalledTimes(2);
    expect(view.container.querySelector('[data-file-line="1"]')).toBe(row);
    expect(scroller.scrollTop).toBe(40);
    expect(screen.getByText("last loaded line")).toBeTruthy();
    expect(screen.queryByLabelText("正在读取文件")).toBeNull();
  });

  it("当前文件版本变化和手动刷新仍读取最新内容", async () => {
    repositoryFileContent.mockResolvedValueOnce(text());
    const view = render(FileContent, { props: props({ contentVersion: "before" }) as never });
    await screen.findByText("const value = 1;");
    repositoryFileContent.mockResolvedValueOnce(text({ lines: ["changed file"] }));
    await view.rerender(props({ contentVersion: "after" }) as never);
    await screen.findByText("changed file");
    repositoryFileContent.mockResolvedValueOnce(text({ lines: ["manual refresh"] }));
    await view.rerender(props({ contentVersion: "after", reloadKey: 1 }) as never);
    await screen.findByText("manual refresh");
    expect(repositoryFileContent).toHaveBeenCalledTimes(3);
  });

  it("续读遇到文件已变时重新读取，不把两份版本拼在一起", async () => {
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
  });

  it("无关文件变化保留文件内搜索命中，当前文件变化才撤下", async () => {
    repositoryFileContent.mockResolvedValue(text());
    repositoryContentSearch.mockResolvedValue({
      generation: 4, query: "value", scope: "file", scopePath: "src/App.ts",
      matches: [{ path: "src/App.ts", line: 3, column: 7, text: "const value = 1;" }],
      filesScanned: 1, skipped: [], skippedFiles: 0, truncated: false, textTruncated: false, message: null,
    } satisfies RepositoryContentSearch);
    const view = render(FileContent, { props: props({ contentVersion: "before" }) as never });
    await fireEvent.click(await screen.findByRole("button", { name: "在文件内搜索" }));
    await fireEvent.input(await screen.findByLabelText("文件内搜索关键词"), { target: { value: "value" } });
    await screen.findByRole("option");
    await view.rerender(props({ generation: 5, contentVersion: "before" }) as never);
    expect(screen.getByRole("option")).toBeTruthy();
    expect(repositoryContentSearch).toHaveBeenCalledOnce();
    expect(repositoryFileContent).toHaveBeenCalledOnce();
    await view.rerender(props({ generation: 5, contentVersion: "after" }) as never);
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("无关代次变化不重复发送仍在途的文件读取", async () => {
    let finish!: (value: RepositoryFileContent) => void;
    repositoryFileContent.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(FileContent, { props: props({ contentVersion: "same" }) as never });
    await waitFor(() => expect(repositoryFileContent).toHaveBeenCalledOnce());
    await view.rerender(props({ generation: 5, contentVersion: "same" }) as never);
    expect(repositoryFileContent).toHaveBeenCalledOnce();
    finish(text({ generation: 5 }));
    await screen.findByText("const value = 1;");
  });

  it("没有改动的文件就地说明当前无改动，历史入口仍然可用", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "README.md" }));
    const onFileHistory = vi.fn();
    render(FileContent, { props: props({ path: "README.md", onFileHistory }) as never });
    // 无改动是这个文件的真实状态：在底部状态条就地说明，不另起一条提示占正文。
    await waitFor(() => expect(screen.getByText(/无本地改动/)).toBeTruthy());
    expect(screen.queryByLabelText(/Git 状态/)).toBeNull();
    expect(screen.queryByRole("button", { name: /查看(未|已)暂存的改动/ })).toBeNull();
    // 说明只是状态，不是禁用：历史入口在「更多」里，点了就带上这个路径。
    await fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "查看文件历史" }));
    expect(onFileHistory).toHaveBeenCalledWith("README.md");
  });

  it("二进制、非法编码与缺失文件显示真实类型，不生成伪文本", async () => {
    repositoryFileContent.mockResolvedValueOnce(text());
    const view = render(FileContent, { props: props() as never });
    const { container } = view;
    await waitFor(() => expect(container.querySelector('[data-file-line="3"]')?.textContent).toContain("const value = 1;"));

    repositoryFileContent.mockResolvedValueOnce(text({ kind: "binary", lines: [], message: "二进制内容不作为文本读取。" }));
    await view.rerender(props({ generation: 5 }) as never);
    await waitFor(() => expect(screen.getByText("二进制文件")).toBeTruthy());
    expect(screen.getByText("二进制内容不作为文本读取。")).toBeTruthy();
    expect(container.querySelector("[data-file-line]")).toBeNull();
  });

  it("读取失败清掉旧内容，不把旧内容继续标成当前文件", async () => {
    repositoryFileContent.mockResolvedValueOnce(text());
    const view = render(FileContent, { props: props() as never });
    await waitFor(() => expect(screen.getByText("const value = 1;")).toBeTruthy());
    repositoryFileContent.mockRejectedValueOnce({ code: "path_unreadable", message: "文件已被删除。" });
    await view.rerender(props({ path: "src/App.ts", generation: 5 }) as never);
    expect(await screen.findByText("文件已被删除。")).toBeTruthy();
    expect(screen.queryByText("const value = 1;")).toBeNull();
    expect(screen.getByRole("button", { name: "重新读取" })).toBeTruthy();
  });

  it("隐藏视图不发起读取，激活后按当代次重读", async () => {
    repositoryFileContent.mockResolvedValue(text());
    const view = render(FileContent, { props: props({ active: false }) as never });
    await Promise.resolve();
    expect(repositoryFileContent).not.toHaveBeenCalled();
    await view.rerender(props({ active: true }) as never);
    await waitFor(() => expect(repositoryFileContent).toHaveBeenCalledTimes(1));
    expect(repositoryFileContent.mock.calls[0][4]).toBe(4);

    repositoryFileContent.mockClear();
    await view.rerender(props({ active: false }) as never);
    await view.rerender(props({ active: false, generation: 6 }) as never);
    expect(repositoryFileContent).not.toHaveBeenCalled();
    await view.rerender(props({ active: true, generation: 6 }) as never);
    await waitFor(() => expect(repositoryFileContent).toHaveBeenCalledTimes(1));
    expect(repositoryFileContent.mock.calls[0][4]).toBe(6);
  });

  it("迟到的旧文件响应不覆盖新的当前文件", async () => {
    let finishOld!: (value: RepositoryFileContent) => void;
    repositoryFileContent.mockImplementationOnce(() => new Promise<RepositoryFileContent>((resolve) => (finishOld = resolve)));
    const view = render(FileContent, { props: props() as never });
    await waitFor(() => expect(repositoryFileContent).toHaveBeenCalledTimes(1));
    repositoryFileContent.mockResolvedValueOnce(text({ path: "src/other.ts", lines: ["const other = true;"] }));
    await view.rerender(props({ path: "src/other.ts" }) as never);
    await waitFor(() => expect(screen.getByText("const other = true;")).toBeTruthy());
    finishOld(text({ lines: ["const stale = true;"] }));
    await Promise.resolve();
    expect(screen.queryByText("const stale = true;")).toBeNull();
  });
});

describe("资源文件", () => {
  it("资源文件用 worktree 版本走 file_preview，标签是当前文件", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "assets/logo.png", kind: "resource", lines: [], message: "此文件使用只读资源预览。" }));
    filePreview.mockResolvedValue({
      generation: 4,
      kind: "image",
      size: 1024,
      dataUrl: "data:image/png;base64,logo",
      entries: [],
      truncated: false,
      message: "",
      lfsOid: null,
      canDownload: false,
    });
    render(FileContent, { props: props({ path: "assets/logo.png" }) as never });
    await waitFor(() => expect(filePreview).toHaveBeenCalled());
    expect(filePreview.mock.calls[0][1]).toEqual({ revision: "worktree", path: "assets/logo.png" });
    expect(await screen.findByAltText("当前文件：assets/logo.png")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "预览版本" })).toBeNull();
  });

  it("SVG 先显示源码，可切到图片预览并仍用 file_preview", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "assets/icon.svg", lines: ["<svg>", "  <path d=\"M0 0\" />", "</svg>"] }));
    filePreview.mockResolvedValue({
      generation: 4,
      kind: "image",
      size: 128,
      dataUrl: "data:image/svg+xml;base64,icon",
      entries: [],
      truncated: false,
      message: "",
      lfsOid: null,
      canDownload: false,
    });
    const { container } = render(FileContent, { props: props({ path: "assets/icon.svg" }) as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="1"]')).toBeTruthy());
    expect(container.textContent).toContain("<svg>");
    await fireEvent.click(screen.getByRole("button", { name: "预览这个 SVG 的图片" }));
    await waitFor(() => expect(filePreview).toHaveBeenCalled());
    expect(filePreview.mock.calls[0][1]).toEqual({ revision: "worktree", path: "assets/icon.svg" });
    expect(await screen.findByRole("button", { name: "查看这个 SVG 的源码" })).toBeTruthy();
  });
});

function markdownDoc(overrides: Partial<RepositoryDocument> = {}): RepositoryDocument {
  return {
    generation: 4,
    source: { revision: "worktree", path: "docs/a.md", repository: repoPath },
    kind: "text",
    size: 64,
    version: "v1",
    text: "# 标题\n\n正文段落",
    complete: true,
    offset: 0,
    lines: [],
    nextOffset: 0,
    hasMore: false,
    truncated: false,
    message: null,
    ...overrides,
  };
}

describe("Markdown 阅读接入", () => {
  it("普通打开默认排版预览，可在同一个文件里切回源码", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "docs/a.md", lines: ["# 标题", "", "正文段落"] }));
    repositoryDocument.mockResolvedValue(markdownDoc());
    const { container } = render(FileContent, { props: props({ path: "docs/a.md", contentVersion: "v1" }) as never });

    expect(await screen.findByRole("heading", { name: "标题" })).toBeTruthy();
    expect(repositoryDocument).toHaveBeenCalledWith(repoPath, { revision: "worktree", path: "docs/a.md", repository: repoPath }, 4, 1, "document");
    // 预览优先：源码行不占正文。文件名、复制与目录都在文件工具条上，阅读器不再叠一行重复的来源/路径头，
    // 也不再为「N 个标题」单独占一行；大小与只读收进底部状态条。
    expect(container.querySelector("[data-file-line]")).toBeNull();
    expect(container.querySelector(".doc-reader-head")).toBeNull();
    expect(container.querySelector(".md-reading-tools")).toBeNull();
    // 来源与路径用阅读器同一套标识收进底部状态条：不另占一行，但相对链接跳到别的文档后要能看出换成了哪个文件。
    expect(container.querySelector(".file-status .doc-source")?.textContent?.trim()).toBe("工作区");
    expect(container.querySelector(".file-status .doc-path")?.getAttribute("title")).toBe("docs/a.md");
    expect(screen.queryByRole("button", { name: /复制文件路径|复制文档路径/ })).toBeNull();
    expect(screen.getByTitle("64 字节").textContent).toBe(formatBytes(64));
    // 查看/编辑分段已表明模式，状态条不再重复一枚「只读」。
    expect(container.querySelector(".file-status")?.textContent).not.toContain("只读");
    // 目录从「更多」打开；展开期间工具条留一个收起入口。
    expect(screen.queryByRole("button", { name: "文档目录" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    await fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "文档目录" }));
    expect(screen.getByRole("button", { name: "文档目录" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("navigation", { name: "文档目录" })).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }));
    await waitFor(() => expect(container.querySelector('[data-file-line="1"]')).toBeTruthy());
    expect(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }).getAttribute("aria-pressed")).toBe("true");
    // 源码没有目录可看：入口随预览一起退场。
    expect(screen.queryByRole("button", { name: "文档目录" })).toBeNull();
    expect(repositoryFileContent).toHaveBeenCalledWith(repoPath, "docs/a.md", 0, undefined, 4, expect.any(Number));

    await fireEvent.click(screen.getByRole("button", { name: "预览这个 Markdown 文档" }));
    expect(await screen.findByRole("heading", { name: "标题" })).toBeTruthy();
  });

  it("搜索命中或跳到行进入源码并按目标行读取，不留在预览", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "docs/a.md", offset: 39, lines: ["第 40 行"], nextOffset: 40 }));
    repositoryDocument.mockResolvedValue(markdownDoc());
    render(FileContent, {
      props: props({ path: "docs/a.md", contentVersion: "v1", line: 40, lineSerial: 1 }) as never,
    });
    await waitFor(() => expect(repositoryFileContent).toHaveBeenLastCalledWith(repoPath, "docs/a.md", 39, undefined, 4, expect.any(Number)));
    await waitFor(() => expect(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }).getAttribute("aria-pressed")).toBe("true"));
    expect(screen.queryByRole("heading", { name: "标题" })).toBeNull();
  });

  it("文件内搜索从预览发起时先切到源码", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "docs/a.md", lines: ["# 标题"] }));
    repositoryDocument.mockResolvedValue(markdownDoc());
    render(FileContent, { props: props({ path: "docs/a.md", contentVersion: "v1" }) as never });
    await screen.findByRole("heading", { name: "标题" });
    await fireEvent.click(screen.getByRole("button", { name: "在文件内搜索" }));
    expect(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }).getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findByLabelText("文件内搜索关键词")).toBeTruthy();
  });

  it("预览与源码位置按文件身份保存：换文件再回来接着读", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "docs/a.md", lines: ["# 标题", "", "正文段落"] }));
    repositoryDocument.mockImplementation((_repo: string, source: { path: string }) => Promise.resolve(markdownDoc({ source: { revision: "worktree", path: source.path, repository: repoPath } })));
    const markdownProps = props({ path: "docs/a.md", contentVersion: "v1" });
    const view = render(FileContent, { props: markdownProps as never });
    await screen.findByRole("heading", { name: "标题" });
    const scroller = view.container.querySelector<HTMLDivElement>(".md-scroll")!;
    scroller.scrollTop = 60;
    await fireEvent.scroll(scroller);

    repositoryFileContent.mockResolvedValue(text({ lines: ["const value = 1;"] }));
    await view.rerender(props({ path: "src/App.ts", contentVersion: "v2" }) as never);
    await screen.findByText("const value = 1;");

    await view.rerender(markdownProps as never);
    await screen.findByRole("heading", { name: "标题" });
    const restored = view.container.querySelector<HTMLDivElement>(".md-scroll")!;
    await waitFor(() => expect(restored.scrollTop).toBe(60));
  });

  it("工作区相对链接同步文件树并带上目标锚点，目标不存在时就地说明", async () => {
    repositoryDocument.mockResolvedValue(markdownDoc({ text: "[说明](guide.md#安装)" }));
    const onRevealPath = vi.fn(async () => true);
    render(FileContent, { props: props({ path: "docs/a.md", contentVersion: "v1", onRevealPath }) as never });
    await fireEvent.click(await screen.findByRole("link", { name: "说明" }));
    await waitFor(() => expect(onRevealPath).toHaveBeenCalledWith("docs/guide.md", null));

    repositoryDocument.mockResolvedValue(markdownDoc({ text: "[缺失](gone.md)", source: { revision: "worktree", path: "docs/b.md", repository: repoPath } }));
    const missing = vi.fn(async () => false);
    const view = render(FileContent, { props: props({ path: "docs/b.md", contentVersion: "v1", onRevealPath: missing }) as never });
    await fireEvent.click(await screen.findByRole("link", { name: "缺失" }));
    expect(await screen.findByText("这个版本里没有 docs/gone.md。")).toBeTruthy();
    expect(view.container.querySelector(".file-content")).toBeTruthy();
  });
});

  it("源码位置按身份保存：切到预览再回到源码仍回到原处", async () => {
    const many = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`);
    repositoryFileContent.mockResolvedValue(text({ path: "docs/a.md", lines: many, nextOffset: 100 }));
    repositoryDocument.mockResolvedValue(markdownDoc());
    const view = render(FileContent, { props: props({ path: "docs/a.md", contentVersion: "v1" }) as never });
    await screen.findByRole("heading", { name: "标题" });

    await fireEvent.click(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }));
    const scroller = view.container.querySelector<HTMLDivElement>(".file-code")!;
    scroller.scrollTop = 220;
    await scrollAndSave(scroller);

    await fireEvent.click(screen.getByRole("button", { name: "预览这个 Markdown 文档" }));
    await screen.findByRole("heading", { name: "标题" });
    await fireEvent.click(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }));
    const restored = view.container.querySelector<HTMLDivElement>(".file-code")!;
    // 分页起点没变时按保存的精确偏移写回，而不是只按行居中。
    await waitFor(() => expect(restored.scrollTop).toBe(220));
    expect(view.container.querySelector('[data-file-line="12"]')).toBeTruthy();
  });

  describe("Markdown 源码位置恢复", () => {
    afterEach(() => vi.restoreAllMocks());

    /**
     * happy-dom 没有布局，clientHeight 恒为 0 时虚拟窗口总是从第一行算起，
     * 「窗口按旧 scrollTop 取行、容器却停在顶部」的错位看不出来。
     * 这里只给源码滚动容器一个真实视口，其它元素仍按 0 处理。
     */
    function mockCodeViewport(height = 400): void {
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("file-code") ? height : 0;
      });
    }

    it("命中行后预览与源码往返仍回到原处，虚拟窗口不错位", async () => {
      const viewport = 400;
      mockCodeViewport(viewport);
      const many = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`);
      repositoryFileContent.mockResolvedValue(text({ path: "docs/a.md", lines: many, nextOffset: many.length }));
      repositoryDocument.mockResolvedValue(markdownDoc());
      const view = render(FileContent, {
        props: props({ path: "docs/a.md", contentVersion: "v1", line: 40, lineSerial: 1 }) as never,
      });
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }).getAttribute("aria-pressed")).toBe("true"),
      );
      const scroller = view.container.querySelector<HTMLDivElement>(".file-code")!;
      await waitFor(() => expect(scroller.querySelector("[data-file-line]")).toBeTruthy());
      scroller.scrollTop = 400;
      await fireEvent.scroll(scroller);

      // 立刻切到预览再切回源码：源码分支的滚动容器是新挂载的，位置必须写回去。
      await fireEvent.click(screen.getByRole("button", { name: "预览这个 Markdown 文档" }));
      await screen.findByRole("heading", { name: "标题" });
      await fireEvent.click(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }));

      const restored = view.container.querySelector<HTMLDivElement>(".file-code")!;
      await waitFor(() => expect(restored.scrollTop).toBe(400));
      // 虚拟窗口必须按容器当前的 scrollTop 取行：起点在视口上方的预取行内，
      // 末尾仍盖住视口底部，才不会出现顶部空白或行缺失。
      const rows = [...restored.querySelectorAll<HTMLElement>("[data-file-line]")];
      const firstTop = Number.parseFloat(rows[0].style.top);
      const lastTop = Number.parseFloat(rows[rows.length - 1].style.top);
      expect(firstTop).toBeLessThanOrEqual(restored.scrollTop);
      // FileContent 预取缓冲区（CODE_OVERSCAN = 32 行 × 20px = 640px）用于消除滚动闪字。
      expect(restored.scrollTop - firstTop).toBeLessThanOrEqual(640);
      expect(lastTop + 20).toBeGreaterThanOrEqual(restored.scrollTop + viewport);
    });

    it("命中行的文件切到另一个文件再回来仍恢复源码位置，不回到开头", async () => {
      mockCodeViewport();
      const many = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`);
      repositoryFileContent.mockImplementation((_repo: string, target: string) =>
        Promise.resolve(
          text({ path: target, lines: target === "docs/a.md" ? many : ["const other = true;"], nextOffset: many.length }),
        ),
      );
      repositoryDocument.mockResolvedValue(markdownDoc());
      const markdownProps = props({ path: "docs/a.md", contentVersion: "v1", line: 40, lineSerial: 1 });
      const view = render(FileContent, { props: markdownProps as never });
      await waitFor(() => expect(view.container.querySelector(".file-code [data-file-line]")).toBeTruthy());
      const scroller = view.container.querySelector<HTMLDivElement>(".file-code")!;
      scroller.scrollTop = 400;
      await scrollAndSave(scroller);

      await view.rerender(props({ path: "src/App.ts", contentVersion: "v2" }) as never);
      await screen.findByText("const other = true;");
      await view.rerender(markdownProps as never);

      const restored = await waitFor(() => {
        const node = view.container.querySelector<HTMLDivElement>(".file-code");
        expect(node).toBeTruthy();
        return node!;
      });
      // 恢复而非回到顶部：保存的行仍在窗口里，第一行不在。
      await waitFor(() => expect(restored.querySelector('[data-file-line="60"]')).toBeTruthy());
      expect(restored.scrollTop).toBeGreaterThan(0);
      expect(restored.querySelector('[data-file-line="1"]')).toBeNull();
    });

    it("滚动后立刻切到另一个 Markdown 文件，旧位置写入不污染新文件的阅读模式", async () => {
      const many = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`);
      repositoryFileContent.mockImplementation((_repo: string, target: string) =>
        Promise.resolve(
          text({ path: target, lines: target === "docs/a.md" ? many : ["# 标题 B"], nextOffset: many.length }),
        ),
      );
      repositoryDocument.mockImplementation((_repo: string, source: { path: string }) =>
        Promise.resolve(
          markdownDoc({
            text: source.path === "docs/a.md" ? "# 标题 A" : "# 标题 B",
            source: { revision: "worktree", path: source.path, repository: repoPath },
          }),
        ),
      );
      const view = render(FileContent, { props: props({ path: "docs/a.md", contentVersion: "v1" }) as never });
      await screen.findByRole("heading", { name: "标题 A" });

      await fireEvent.click(screen.getByRole("button", { name: "查看这个 Markdown 的源码" }));
      const scroller = view.container.querySelector<HTMLDivElement>(".file-code")!;
      scroller.scrollTop = 400;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await fireEvent.scroll(scroller);
        // 在保存定时器触发前切到 B，旧位置只能写回 A。
        await view.rerender(props({ path: "docs/b.md", contentVersion: "v1" }) as never);
        await vi.advanceTimersByTimeAsync(120);
      } finally {
        vi.useRealTimers();
      }
      expect(await screen.findByRole("heading", { name: "标题 B" })).toBeTruthy();

      // 回到 B 时仍按它自己保存的预览模式进入，而不是被旧写入改成源码。
      await view.rerender(props({ path: "docs/a.md", contentVersion: "v1" }) as never);
      await waitFor(() => expect(view.container.querySelector(".file-code [data-file-line]")).toBeTruthy());
      // 排队中的位置按 A 自己的身份落定：切回来仍回到原处，A 的阅读位置没有丢。
      await waitFor(() => expect(view.container.querySelector<HTMLDivElement>(".file-code")!.scrollTop).toBe(400));
      await view.rerender(props({ path: "docs/b.md", contentVersion: "v1" }) as never);
      expect(await screen.findByRole("heading", { name: "标题 B" })).toBeTruthy();
      expect(view.container.querySelector(".file-code")).toBeNull();
    });
  });

/* ------------------------------------------------------------------ *
 * 轻量编辑（T2）：只编辑当前工作区的这一个文件，能不能编辑以后端完整快照为准；
 * 草稿按「仓库 + 路径 + baseDigest」留在内存，外部修改绝不覆盖 dirty 草稿。
 * ------------------------------------------------------------------ */
describe("轻量编辑", () => {
  const DIGEST = "a".repeat(64);
  const NEXT = "b".repeat(64);

  function editSnap(overrides: Partial<RepositoryEditSnapshot> = {}): RepositoryEditSnapshot {
    return {
      generation: 4,
      path: "src/App.ts",
      state: "editable",
      editable: true,
      size: 26,
      digest: DIGEST,
      text: "const a = 1;\nconst b = 2;\n",
      bom: false,
      lineEnding: "lf",
      finalNewline: true,
      message: "",
      ...overrides,
    };
  }

  const editorBox = () => document.querySelector<HTMLTextAreaElement>(".text-editor-input");

  async function enterEdit(extra: Record<string, unknown> = {}) {
    repositoryFileContent.mockResolvedValue(text());
    const editor = createFileEditor();
    const view = render(FileContent, { props: props({ editor, contentVersion: "v1", ...extra }) as never });
    await waitFor(() => expect(view.container.querySelector('[data-file-line="1"]')).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "编辑这个工作区文件" }));
    return { ...view, editor };
  }

  it("工作区文本切到编辑：读取完整快照，原生输入后只保存这一个文件", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    repositoryEditSave.mockResolvedValue(editSnap({ generation: 5, digest: NEXT, text: "const a = 10;\nconst b = 2;\n" }));
    const onEditSaved = vi.fn();
    await enterEdit({ onEditSaved });
    await waitFor(() => expect(editorBox()).toBeTruthy());
    expect(repositoryEditSnapshot).toHaveBeenCalledWith(repoPath, "src/App.ts", 4, expect.any(Number));
    expect(editorBox()!.value).toBe("const a = 1;\nconst b = 2;\n");
    expect(screen.getByText("LF · UTF-8")).toBeTruthy();
    // 编辑模式下只读视图的查找、换行与「只读」状态条都退场，编辑器自带状态。
    expect(screen.queryByRole("button", { name: "在文件内搜索" })).toBeNull();
    expect(document.querySelector(".file-status")).toBeNull();
    const save = screen.getByRole("button", { name: "保存修改到工作区" }) as HTMLButtonElement;
    expect(save.disabled, "没有修改时不能保存").toBe(true);
    expect(save.title).toBe("没有未保存的修改");

    await fireEvent.input(editorBox()!, { target: { value: "const a = 10;\nconst b = 2;\n" } });
    expect(document.querySelector("[data-edit-status]")?.textContent).toContain("有未保存的修改");
    expect(save.disabled).toBe(false);
    await fireEvent.click(save);
    await waitFor(() =>
      expect(repositoryEditSave).toHaveBeenCalledWith(repoPath, "src/App.ts", DIGEST, "const a = 10;\nconst b = 2;\n", 4, expect.any(Number)),
    );
    await waitFor(() => expect(onEditSaved).toHaveBeenCalledWith(expect.objectContaining({ generation: 5, digest: NEXT })));
    await waitFor(() => expect(document.querySelector("[data-edit-status]")?.textContent).toContain("已保存"));
    expect((screen.getByRole("button", { name: "保存修改到工作区" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("后端判为只读的文件说明具体原因，可以回到查看", async () => {
    repositoryEditSnapshot.mockResolvedValue(
      editSnap({
        state: "mixedLineEndings",
        editable: false,
        text: null,
        lineEnding: "mixed",
        message: "文件混用 LF 与 CRLF 行尾，保持只读以免整份改写。",
      }),
    );
    await enterEdit();
    expect(await screen.findByText("文件混用 LF 与 CRLF 行尾，保持只读以免整份改写。")).toBeTruthy();
    expect(editorBox()).toBeNull();
    expect(screen.queryByRole("button", { name: "保存修改到工作区" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "回到查看" }));
    await waitFor(() => expect(document.querySelector('[data-file-line="1"]')).toBeTruthy());
    expect(repositoryEditSave).not.toHaveBeenCalled();
  });

  it("删除的文件与非文本内容没有编辑入口", async () => {
    repositoryFileContent.mockResolvedValue(text({ kind: "binary", lines: [], message: "二进制内容不作为文本读取。" }));
    const editor = createFileEditor();
    const { unmount } = render(FileContent, { props: props({ editor }) as never });
    await screen.findByText("二进制内容不作为文本读取。");
    expect(screen.queryByRole("button", { name: "编辑这个工作区文件" })).toBeNull();
    unmount();

    render(FileContent, { props: props({ editor, path: null, missingPath: "src/App.ts" }) as never });
    await screen.findByText("文件已删除");
    expect(screen.queryByRole("button", { name: "编辑这个工作区文件" })).toBeNull();
    expect(repositoryEditSnapshot).not.toHaveBeenCalled();
  });

  it("dirty 草稿不能直接回到查看；外部修改只标冲突，不覆盖草稿，也不能按旧基线保存", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    const { rerender, editor } = await enterEdit();
    await waitFor(() => expect(editorBox()).toBeTruthy());
    await fireEvent.input(editorBox()!, { target: { value: "我的草稿\n" } });
    const view = screen.getByRole("button", { name: "只读查看这个文件" }) as HTMLButtonElement;
    expect(view.disabled).toBe(true);
    expect(view.title).toContain("先保存或放弃修改");

    // 外部把文件改成了另一份内容：版本前进触发按完整摘要复核。
    repositoryEditSnapshot.mockResolvedValue(editSnap({ digest: NEXT, text: "外部内容\n" }));
    await rerender(props({ editor, contentVersion: "v2" }) as never);
    const conflict = await screen.findByText(/文件在编辑期间被外部修改/);
    expect(conflict.closest("[data-edit-conflict]")).toBeTruthy();
    expect(editorBox()!.value, "草稿保留").toBe("我的草稿\n");
    const save = screen.getByRole("button", { name: "保存修改到工作区" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(save.title).toContain("外部修改");
    expect(repositoryEditSave).not.toHaveBeenCalled();

    // 明确放弃草稿并重新读取，才换到外部内容的新基线。
    await fireEvent.click(screen.getByRole("button", { name: "放弃草稿并重新读取" }));
    const dialog = await screen.findByRole("dialog", { name: "放弃这份编辑草稿？" });
    expect(dialog.textContent).toContain("src/App.ts");
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
    await fireEvent.keyDown(dialog, { key: "Escape" });
    expect(editorBox()?.value).toBe("我的草稿\n");
    await fireEvent.click(screen.getByRole("button", { name: "放弃草稿并重新读取" }));
    await fireEvent.click(screen.getByRole("button", { name: "放弃并重新读取" }));
    await waitFor(() => expect(editorBox()!.value).toBe("外部内容\n"));
    expect(screen.queryByText(/文件在编辑期间被外部修改/)).toBeNull();
  });

  it("干净的编辑会话遇到外部修改直接换到新内容", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    const { rerender, editor } = await enterEdit();
    await waitFor(() => expect(editorBox()).toBeTruthy());
    repositoryEditSnapshot.mockResolvedValue(editSnap({ digest: NEXT, text: "外部内容\n" }));
    await rerender(props({ editor, contentVersion: "v2" }) as never);
    await waitFor(() => expect(editorBox()!.value).toBe("外部内容\n"));
    expect(screen.queryByText(/文件在编辑期间被外部修改/)).toBeNull();
  });

  it("保存冲突与写入失败都保留草稿；写入失败可以就地重试", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    const onEditFailed = vi.fn();
    await enterEdit({ onEditFailed });
    await waitFor(() => expect(editorBox()).toBeTruthy());
    await fireEvent.input(editorBox()!, { target: { value: "草稿 A\n" } });
    repositoryEditSave.mockRejectedValueOnce({ code: "edit_write_failed", message: "文件是只读的，保存未写入任何内容。" });
    await fireEvent.click(screen.getByRole("button", { name: "保存修改到工作区" }));
    expect(await screen.findByText(/保存失败，草稿仍保留：文件是只读的/)).toBeTruthy();
    expect(onEditFailed).toHaveBeenCalledWith("edit_write_failed");
    expect(editorBox()!.value).toBe("草稿 A\n");

    repositoryEditSave.mockRejectedValueOnce({ code: "edit_conflict", message: "文件在编辑期间已被外部修改，保存未写入，未覆盖外部内容。" });
    await fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    expect(await screen.findByText("文件在编辑期间已被外部修改，保存未写入，未覆盖外部内容。")).toBeTruthy();
    expect(editorBox()!.value).toBe("草稿 A\n");
    // 两次都按同一个基线摘要发送；冲突之后不能再按旧基线保存。
    expect(repositoryEditSave.mock.calls.map((call) => call[2])).toEqual([DIGEST, DIGEST]);
    expect((screen.getByRole("button", { name: "保存修改到工作区" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("文本输入与组字不冒泡到工作台；Ctrl S 只保存当前会话", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    repositoryEditSave.mockResolvedValue(editSnap({ generation: 5, digest: NEXT, text: "x\n" }));
    await enterEdit();
    await waitFor(() => expect(editorBox()).toBeTruthy());
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    try {
      const box = editorBox()!;
      await fireEvent.input(box, { target: { value: "x\n" } });
      // 背景的 Git 快捷键（Alt+M 标记、Ctrl Enter 提交、Ctrl F 查找）都不能从文本框里收到按键。
      await fireEvent.keyDown(box, { key: "m", altKey: true });
      await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
      await fireEvent.keyDown(box, { key: "f", ctrlKey: true });
      // 组字中的按键属于输入法，连保存快捷键也不接。
      await fireEvent.keyDown(box, { key: "s", ctrlKey: true, isComposing: true });
      expect(outer).not.toHaveBeenCalled();
      expect(repositoryEditSave).not.toHaveBeenCalled();
      expect(screen.queryByLabelText("文件内搜索关键词")).toBeNull();

      await fireEvent.keyDown(box, { key: "s", ctrlKey: true });
      await waitFor(() => expect(repositoryEditSave).toHaveBeenCalledTimes(1));
      expect(outer).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", outer);
    }
  });

  it("外部编辑请求在路径选中后打开编辑器并定位到行，给出返回差异入口", async () => {
    repositoryFileContent.mockResolvedValue(text());
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    const run = vi.fn();
    const editor = createFileEditor();
    render(FileContent, {
      props: props({
        editor,
        editRequest: { path: "src/App.ts", line: 2, serial: 1 },
        editReturn: { path: "src/App.ts", label: "返回差异", run },
      }) as never,
    });
    await waitFor(() => expect(editorBox()).toBeTruthy());
    await waitFor(() => expect(editorBox()!.selectionStart).toBe("const a = 1;\n".length));
    await fireEvent.click(screen.getByRole("button", { name: "返回差异" }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("换文件再回来草稿仍在，回来时按完整摘要复核", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    const { rerender, editor } = await enterEdit();
    await waitFor(() => expect(editorBox()).toBeTruthy());
    await fireEvent.input(editorBox()!, { target: { value: "留着的草稿\n" } });
    repositoryFileContent.mockResolvedValue(text({ path: "src/Other.ts" }));
    await rerender(props({ editor, path: "src/Other.ts", contentVersion: "o1" }) as never);
    await waitFor(() => expect(editorBox()).toBeNull());
    repositoryFileContent.mockResolvedValue(text());
    const calls = repositoryEditSnapshot.mock.calls.length;
    await rerender(props({ editor, path: "src/App.ts", contentVersion: "v1" }) as never);
    await waitFor(() => expect(editorBox()!.value).toBe("留着的草稿\n"));
    await waitFor(() => expect(repositoryEditSnapshot.mock.calls.length).toBeGreaterThan(calls));
    expect(editor.dirty(repoPath).map((session) => session.path)).toEqual(["src/App.ts"]);
  });

  it("直接在两份草稿间切换，各自保留选区、滚动和查找入口", async () => {
    repositoryEditSnapshot.mockImplementation(async (_repo: string, path: string) => editSnap({ path }));
    const { editor, rerender } = await enterEdit();
    await waitFor(() => expect(editorBox()).toBeTruthy());
    const first = editorBox()!;
    await fireEvent.input(first, { target: { value: "第一份独立的草稿" } });
    first.setSelectionRange(2, 6, "backward");
    first.scrollTop = 42;
    await editor.open(repoPath, "src/Other.ts", { generation: 4, nextId: () => 2, onGeneration: vi.fn() });
    editor.input(repoPath, "src/Other.ts", "另一个文件");
    repositoryFileContent.mockResolvedValue(text({ path: "src/Other.ts" }));
    await rerender(props({ editor, path: "src/Other.ts", contentVersion: "o1" }) as never);
    await waitFor(() => expect(editorBox()?.value).toBe("另一个文件"));
    expect(editorBox()).not.toBe(first);
    editorBox()!.setSelectionRange(1, 3);
    repositoryFileContent.mockResolvedValue(text());
    await rerender(props({ editor, contentVersion: "v1" }) as never);
    await waitFor(() => expect(editorBox()?.value).toBe("第一份独立的草稿"));
    await waitFor(() => expect(editorBox()?.selectionStart).toBe(2));
    expect(editorBox()).toMatchObject({ selectionEnd: 6, selectionDirection: "backward", scrollTop: 42 });
    await fireEvent.click(screen.getByRole("button", { name: "查找或替换草稿内容" }));
    expect(await screen.findByRole("textbox", { name: "在草稿中查找" })).toHaveProperty("value", "份独立的");
    await fireEvent.click(screen.getByRole("button", { name: /跳到行或列，当前/ }));
    expect(document.querySelector("[data-edit-find]")).toBeNull();
    expect(document.querySelector("[data-edit-caret]")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("编辑器右键粘贴时如果改变光标，剪贴板返回后保持草稿原样", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    await enterEdit();
    await waitFor(() => expect(editorBox()).toBeTruthy());
    const box = editorBox()!;
    const original = box.value;
    let finish!: (value: string) => void;
    const readText = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
    try {
      box.setSelectionRange(3, 6);
      await fireEvent.contextMenu(box, { clientX: 100, clientY: 100 });
      await fireEvent.click(await screen.findByRole("menuitem", { name: "粘贴" }));
      await waitFor(() => expect(readText).toHaveBeenCalledOnce());
      box.setSelectionRange(0, 0);
      finish("其他内容");
      expect(await screen.findByText("输入位置已变化，已取消粘贴。")).toBeTruthy();
      expect(box.value).toBe(original);
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("从只读分页位置进入编辑时，光标使用文件行号", async () => {
    repositoryFileContent.mockResolvedValue(text({ offset: 99, lines: ["target"], nextOffset: 100 }));
    repositoryEditSnapshot.mockResolvedValue(editSnap({ text: "a\n".repeat(99) + "target" }));
    render(FileContent, { props: props({ editor: createFileEditor(), line: 100, lineSerial: 1 }) as never });
    await screen.findByText("正在显示第 100 行起的内容");
    await fireEvent.click(screen.getByRole("button", { name: "编辑这个工作区文件" }));
    await waitFor(() => expect(editorBox()?.selectionStart).toBe(198));
    expect(document.querySelector("[data-edit-caret]")?.textContent).toContain("行 100，列 1");
  });

  it("编辑器里选中单行文字后 Ctrl+F 带入查找框并全选；跨行选区保留原查找词", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    await enterEdit();
    await waitFor(() => expect(editorBox()).toBeTruthy());
    const box = editorBox()!;
    box.setSelectionRange(6, 7);
    await fireEvent.keyDown(box, { key: "f", code: "KeyF", ctrlKey: true });
    const query = (await screen.findByRole("textbox", { name: "在草稿中查找" })) as HTMLInputElement;
    await waitFor(() => expect(query.value).toBe("a"));
    await waitFor(() => expect(document.activeElement).toBe(query));
    expect([query.selectionStart, query.selectionEnd]).toEqual([0, 1]);
    await waitFor(() => expect(document.querySelector("[data-edit-find] .find-count")?.textContent).toBe("1/1"));

    box.setSelectionRange(0, "const a = 1;\nconst".length);
    await fireEvent.keyDown(box, { key: "f", code: "KeyF", ctrlKey: true });
    await tick();
    expect(query.value).toBe("a");
  });

  it("编辑器内查找、替换与跳行只改草稿，不触发保存", async () => {
    repositoryEditSnapshot.mockResolvedValue(editSnap());
    await enterEdit();
    await waitFor(() => expect(editorBox()).toBeTruthy());
    const box = editorBox()!;
    await fireEvent.keyDown(box, { key: "f", code: "KeyF", ctrlKey: true });
    const query = (await screen.findByRole("textbox", { name: "在草稿中查找" })) as HTMLInputElement;
    await fireEvent.input(query, { target: { value: "const" } });
    await waitFor(() => expect(document.querySelector("[data-edit-find] .find-count")?.textContent).toBe("1/2"));
    expect(document.querySelectorAll(".text-editor-hit")).toHaveLength(2);
    await fireEvent.keyDown(query, { key: "Enter" });
    expect(document.querySelector("[data-edit-find] .find-count")?.textContent).toBe("2/2");

    await fireEvent.click(screen.getByRole("button", { name: "展开替换" }));
    const replacement = screen.getByRole("textbox", { name: "替换为" }) as HTMLInputElement;
    await fireEvent.input(replacement, { target: { value: "let" } });
    await fireEvent.click(screen.getByRole("button", { name: "全部替换" }));
    await waitFor(() => expect(editorBox()!.value).toBe("let a = 1;\nlet b = 2;\n"));
    expect(document.querySelector("[data-edit-status]")?.textContent).toContain("有未保存的修改");
    expect(repositoryEditSave).not.toHaveBeenCalled();
    await waitFor(() => expect(document.querySelector("[data-edit-find] .find-count")?.textContent).toBe("没有匹配"));

    await fireEvent.keyDown(query, { key: "Escape" });
    expect(document.querySelector("[data-edit-find]")).toBeNull();
    await fireEvent.keyDown(editorBox()!, { key: "g", code: "KeyG", ctrlKey: true });
    const goto = (await screen.findByRole("textbox", { name: "跳到行号" })) as HTMLInputElement;
    await fireEvent.input(goto, { target: { value: "2:5" } });
    await fireEvent.keyDown(goto, { key: "Enter" });
    await waitFor(() => expect(document.querySelector("[data-edit-goto]")).toBeNull());
    expect(editorBox()!.selectionStart).toBe(15);
    expect(document.querySelector("[data-edit-caret]")?.textContent).toContain("行 2，列 5");
  });
});

describe("面包屑切换", () => {
  function entry(path: string, kind: "file" | "directory", ignored = false) {
    return { name: path.split("/").pop()!, path, kind, ignored, size: null, error: null };
  }

  it("点目录段列出上一级目录，可进入子目录并打开文件；点文件名列出同级文件", async () => {
    repositoryFileContent.mockResolvedValue(text({ path: "src/lib/App.ts" }));
    repositoryDirectory.mockImplementation(async (_repo: string, relative: string) => ({
      generation: 4,
      path: relative,
      errors: [],
      entries:
        relative === ""
          ? [entry("README.md", "file"), entry("src", "directory"), entry("docs", "directory")]
          : relative === "src"
            ? [entry("src/main.ts", "file"), entry("src/lib", "directory")]
            : [entry("src/lib/App.ts", "file"), entry("src/lib/api.ts", "file")],
    }));
    const onRevealPath = vi.fn(async () => true);
    render(FileContent, {
      props: props({ path: "src/lib/App.ts", onRevealPath, includeIgnored: true }) as never,
    });

    await fireEvent.click(screen.getByRole("button", { name: "src" }));
    await waitFor(() => expect(repositoryDirectory).toHaveBeenCalledWith(repoPath, "", true, 4, 1));
    const listbox = await screen.findByRole("listbox", { name: "切换目录或文件" });
    await waitFor(() => expect(listbox.querySelector('[data-crumb-entry="src"]')).toBeTruthy());
    const names = [...listbox.querySelectorAll("[data-crumb-entry]")].map((row) => row.getAttribute("data-crumb-entry"));
    // 根目录没有「上一级」；目录在前，文件在后。
    expect(names).toEqual(["docs", "src", "README.md"]);
    expect(listbox.querySelector('[data-crumb-entry="src"]')!.getAttribute("aria-selected")).toBe("true");

    await fireEvent.click(listbox.querySelector('[data-crumb-entry="src"]')!);
    await waitFor(() => expect(listbox.querySelector('[data-crumb-entry="src/main.ts"]')).toBeTruthy());
    expect(listbox.querySelector('[data-crumb-entry=".."]')).toBeTruthy();
    await fireEvent.click(listbox.querySelector('[data-crumb-entry="src/main.ts"]')!);
    expect(onRevealPath).toHaveBeenCalledWith("src/main.ts", null);
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "切换目录或文件" })).toBeNull());

    await fireEvent.click(screen.getByRole("button", { name: "App.ts" }));
    const siblings = await screen.findByRole("listbox", { name: "切换目录或文件" });
    await waitFor(() => expect(siblings.querySelector('[data-crumb-entry="src/lib/api.ts"]')).toBeTruthy());
    expect(siblings.querySelector('[data-crumb-entry="src/lib/App.ts"]')!.getAttribute("aria-selected")).toBe("true");
  });

  it("没有定位入口时面包屑只是文字", async () => {
    repositoryFileContent.mockResolvedValue(text());
    render(FileContent, { props: props() as never });
    await screen.findByText("App.ts");
    expect(screen.queryByRole("button", { name: "src" })).toBeNull();
  });
});

/** 在某一行上右键，点菜单项。 */
async function codeMenu(container: HTMLElement, line: number, item: RegExp | string) {
  const row = container.querySelector<HTMLElement>(`[data-file-line="${line}"] .code-in`)!;
  await fireEvent.contextMenu(row, { clientX: 200, clientY: 100 });
  const menu = await screen.findByRole("menu");
  const entry = [...menu.querySelectorAll<HTMLElement>("[role=menuitem]")].find((node) =>
    typeof item === "string" ? node.textContent?.trim().startsWith(item) : item.test(node.textContent ?? ""),
  );
  if (!entry) throw new Error(`菜单里没有 ${item}：${menu.textContent}`);
  await fireEvent.click(entry);
}

describe("逐行追溯（git blame）", () => {
  const older = { oid: "1".repeat(40), author: "Alice", authorMail: "alice@example.com", authorTime: 1_700_000_000, summary: "init", uncommitted: false, boundary: false, previousPath: null, previousOid: null, previousFile: null };
  const pending = { oid: "0".repeat(40), author: "尚未提交", authorTime: 0, summary: "工作区里还没有提交的修改", uncommitted: true, boundary: false, previousPath: null };
  const lines = ["<script>", "  const value = 1;", "</script>"];

  it("开关后由逐行追溯面板替换代码区：按提交分段，段标题写作者；关闭后回到文件内容", async () => {
    repositoryFileContent.mockResolvedValue(text());
    blameView.mockResolvedValue({
      blame: {
        generation: 4,
        path: "src/App.ts",
        lines: 3,
        commits: [older, pending],
        ranges: [
          { start: 1, count: 2, commit: 0, origStart: 1 },
          { start: 3, count: 1, commit: 1, origStart: 3 },
        ],
      },
      text: lines,
      revision: null,
    });
    const { container } = render(FileContent, { props: props() as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="1"]')).toBeTruthy());
    expect(container.querySelector(".blame-pane")).toBeNull();

    await codeMenu(container, 2, "逐行追溯");
    await waitFor(() => expect(container.querySelectorAll(".blame-group").length).toBe(2));
    expect(blameView).toHaveBeenCalledWith(repoPath, "src/App.ts", null, 4, 1, expect.objectContaining({ ignoreWhitespace: false }));
    const groups = [...container.querySelectorAll<HTMLElement>(".blame-group")];
    expect(groups[0].textContent).toContain("Alice");
    expect(groups[0].textContent).toContain("init");
    expect(groups[1].classList.contains("uncommitted")).toBe(true);
    // 右键的那一行成为当前行，状态栏说明它来自哪个提交。
    await waitFor(() => expect(container.querySelector(".blame-line.cursor")?.getAttribute("data-line")).toBe("2"));
    expect(container.querySelector(".blame-foot")?.textContent).toContain("init");
    // 工具条按钮按下表示追溯打开；再点一次回到文件内容。
    const toggle = screen.getByRole("button", { name: /追溯/, pressed: true });
    await fireEvent.click(toggle);
    await waitFor(() => expect(container.querySelector(".blame-pane")).toBeNull());
    expect(container.querySelector('[data-file-line="1"]')).toBeTruthy();
  });

  it("未提交过的文件就地说明原因，可以关掉追溯", async () => {
    repositoryFileContent.mockResolvedValue(text());
    blameView.mockRejectedValue({ code: "blame_untracked", message: "这个文件还没有提交过，没有可以追溯的历史。" });
    const { container } = render(FileContent, { props: props() as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="1"]')).toBeTruthy());
    await codeMenu(container, 1, "逐行追溯");
    expect(await screen.findByText("这个文件还没有提交过，没有可以追溯的历史。")).toBeTruthy();
    // 这类失败重读也没用：不给「重新读取」，只给关闭。
    expect(screen.queryByRole("button", { name: /重新读取/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByText("这个文件还没有提交过，没有可以追溯的历史。")).toBeNull();
  });

  it("外部请求（右键「逐行追溯」）对同一路径直接打开追溯；toggle 请求再发一次就关闭", async () => {
    repositoryFileContent.mockResolvedValue(text());
    blameView.mockResolvedValue({ blame: { generation: 4, path: "src/App.ts", lines: 3, commits: [older], ranges: [{ start: 1, count: 3, commit: 0, origStart: 1 }] }, text: lines, revision: null });
    const { container, rerender } = render(FileContent, { props: props({ blameRequest: { path: "src/App.ts", serial: 1 } }) as never });
    await waitFor(() => expect(container.querySelectorAll(".blame-line").length).toBe(3));
    await rerender({ blameRequest: { path: "src/App.ts", serial: 2, toggle: true } } as never);
    await waitFor(() => expect(container.querySelector(".blame-pane")).toBeNull());
  });
});

describe("代码区右键菜单", () => {
  it("按右键所在的行复制这一行与引用，查找带入选区，仓库搜索交给外壳，可从这一行开始编辑", async () => {
    repositoryFileContent.mockResolvedValue(text());
    const onCopyText = vi.fn();
    const onSearchRepository = vi.fn();
    const onOpenDiff = vi.fn();
    const { container } = render(FileContent, {
      props: props({ onCopyText, onSearchRepository, onOpenDiff, toAbsolute: (relative: string) => `${repoPath}/${relative}` }) as never,
    });
    await waitFor(() => expect(container.querySelector('[data-file-line="3"]')).toBeTruthy());

    const row3 = container.querySelector<HTMLElement>('[data-file-line="3"] .code-in')!;
    await fireEvent.contextMenu(row3, { clientX: 200, clientY: 100 });
    await pickMenuItem(rootMenu(), "复制", "第 3 行");
    expect(onCopyText).toHaveBeenLastCalledWith("const value = 1;", "第 3 行");
    await fireEvent.contextMenu(row3, { clientX: 200, clientY: 100 });
    await pickMenuItem(rootMenu(), "复制", /引用/);
    expect(onCopyText).toHaveBeenLastCalledWith("src/App.ts:3", "引用");

    const row = container.querySelector<HTMLElement>('[data-file-line="1"] .code-in')!;
    await fireEvent.contextMenu(row, { clientX: 200, clientY: 100 });
    const menu = await screen.findByRole("menu");
    const labels = [...menu.querySelectorAll("[role=menuitem]")].map((node) => node.querySelector(".context-label")?.textContent?.trim() ?? "");
    // 没选中文字时只有「复制 ▸」子菜单，不再平铺一堆复制行/引用项撑长顶层菜单。
    expect(labels[0]).toBe("复制");
    for (const label of ["在文件中查找", "在仓库中搜索", "跳到行…", "逐行追溯（Blame）", "查看文件历史", "查看改动", "从第 1 行开始编辑", "全选"]) {
      expect(labels.some((text) => text.startsWith(label)), label).toBe(true);
    }
    await fireEvent.keyDown(menu, { key: "Escape" });

    await codeMenu(container, 1, "在仓库中搜索");
    expect(onSearchRepository).toHaveBeenCalledWith("");
    await codeMenu(container, 1, "查看改动");
    expect(onOpenDiff).toHaveBeenCalledWith("src/App.ts", "unstaged");
  });

  it("全选后显示复制项；外部编辑器位于 Git 分组之外且行历史不裸露 git log -L", async () => {
    repositoryFileContent.mockResolvedValue(text());
    const onLineHistory = vi.fn();
    const onOpenExternalEditor = vi.fn();
    const { container } = render(FileContent, {
      props: props({ onLineHistory, onOpenExternalEditor }) as never,
    });
    await waitFor(() => expect(container.querySelector('[data-file-line="2"]')).toBeTruthy());

    // 先 Ctrl+A 进入全选态，右键应出现可用的「复制」。
    const root = container.querySelector<HTMLElement>(".file-content")!;
    await fireEvent.keyDown(root, { key: "a", ctrlKey: true });
    const row = container.querySelector<HTMLElement>('[data-file-line="2"] .code-in')!;
    await fireEvent.contextMenu(row, { clientX: 200, clientY: 100 });
    const menu = await screen.findByRole("menu");
    const items = [...menu.querySelectorAll<HTMLElement>("[role=menuitem]")];
    const labels = items.map((node) => node.querySelector(".context-label")?.textContent?.trim() ?? "");
    expect(labels[0]).toBe("复制");
    expect(items[0].getAttribute("aria-disabled")).not.toBe("true");
    expect(labels).toContain("查看第 2 行历史");
    expect(labels.join(" ")).not.toContain("git log -L");
    expect(labels).toContain("在外部编辑器中打开");

    // 确认「在外部编辑器中打开」不在 Git 分组内，而是与编辑操作同处分隔线之后。
    const children = [...menu.children];
    const historyIdx = children.findIndex((el) => el.querySelector(".context-label")?.textContent?.trim() === "查看文件历史");
    const sepAfterGitIdx = children.findIndex((el, idx) => idx > historyIdx && el.getAttribute("role") === "separator");
    const extEditorIdx = children.findIndex((el) => el.querySelector(".context-label")?.textContent?.trim() === "在外部编辑器中打开");
    expect(historyIdx).toBeGreaterThan(-1);
    expect(sepAfterGitIdx).toBeGreaterThan(historyIdx);
    expect(extEditorIdx).toBeGreaterThan(sepAfterGitIdx);

    await fireEvent.click(within(menu).getByRole("menuitem", { name: "在外部编辑器中打开" }));
    expect(onOpenExternalEditor).toHaveBeenCalledWith("src/App.ts", 2);

    await codeMenu(container, 2, "查看第 2 行历史");
    expect(onLineHistory).toHaveBeenCalledWith("src/App.ts", 2, 2, null);
  });
});

describe("代码字号与动态行高联动", () => {
  afterEach(() => {
    resetCodePrefs();
  });

  it("修改 codePrefs.fontSize 后动态重算虚拟滚动总高度与行定位坐标", async () => {
    repositoryFileContent.mockResolvedValue(text());
    const { container } = render(FileContent, { props: props() as never });
    await waitFor(() => expect(container.querySelector('[data-file-line="2"]')).toBeTruthy());

    const row2 = () => container.querySelector<HTMLElement>('[data-file-line="2"]')!;
    const space = () => container.querySelector<HTMLElement>(".virtual-space")!;
    expect(row2().style.height).toBe(`${codeRowHeight(12)}px`);
    expect(row2().style.top).toBe(`${codeRowHeight(12)}px`);
    expect(space().style.height).toBe(`${3 * codeRowHeight(12)}px`);

    setCodeFontSize(18);
    await waitFor(() => expect(row2().style.height).toBe(`${codeRowHeight(18)}px`));
    expect(row2().style.top).toBe(`${codeRowHeight(18)}px`);
    expect(space().style.height).toBe(`${3 * codeRowHeight(18)}px`);
  });
});

describe("R11 / R14 外部编辑器：工具名、行列号与「用…打开」", () => {
  const empty = () => ({ presetId: null, executable: "", args: [] });
  const externalTools = {
    repoKey: repoPath,
    config: {
      editor: empty(),
      terminal: empty(),
      diffTool: empty(),
      mergeTool: empty(),
      tools: [
        { id: "vscode", kind: "editor" as const, presetId: "vscode", name: "Visual Studio Code", executable: "C:/Code.exe", args: [] },
        { id: "idea", kind: "editor" as const, presetId: "jetbrains-idea", name: "IntelliJ IDEA", executable: "C:/idea64.exe", args: [] },
      ],
      defaults: { editor: "vscode" },
      repoDefaults: { [repoPath]: { editor: "idea" } },
    },
  };

  it("光标所在行右键打开外部编辑器时带行列号，子菜单可换工具", async () => {
    repositoryFileContent.mockResolvedValue(text());
    const onExternalTool = vi.fn();
    const { container } = render(FileContent, { props: props({ onExternalTool, externalTools }) as never });
    const code = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('[data-file-line="3"] .code-in');
      expect(node?.textContent).toBe("const value = 1;");
      return node!;
    });
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const textNode = walker.nextNode()!;
    const range = document.createRange();
    range.setStart(textNode, 6);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    await fireEvent.contextMenu(code, { clientX: 200, clientY: 100 });
    const menu = await screen.findByRole("menu");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "在 IntelliJ IDEA 中打开" }));
    expect(onExternalTool).toHaveBeenLastCalledWith({ kind: "editor", relativePath: "src/App.ts", line: 3, col: 7, toolId: null });

    // 右键别的行：光标不在这一行，只带右键行号；2 个编辑器直接平铺第 2 个，不套单项子菜单。
    selection.removeAllRanges();
    const other = container.querySelector<HTMLElement>('[data-file-line="1"] .code-in')!;
    await fireEvent.contextMenu(other, { clientX: 200, clientY: 60 });
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "在 Visual Studio Code 中打开" }));
    expect(onExternalTool).toHaveBeenLastCalledWith({ kind: "editor", relativePath: "src/App.ts", line: 1, col: null, toolId: "vscode" });
  });

  it("欢迎页的按键提示随快捷键改绑更新（Kbd 渲染命令当前绑定）", async () => {
    render(FileContent, { props: props({ path: null }) as never });
    const quick = document.querySelector<HTMLElement>('[data-welcome-key="files.quickOpen"] [data-kbd-command="files.quickOpen"]');
    expect(quick?.textContent).toContain("P");
    expect(document.querySelector('[data-welcome-key="file.back"] [data-kbd-command="file.forward"]')).toBeTruthy();
  });
});
