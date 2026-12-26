import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRawSnippet, tick } from "svelte";
import { openSubmenu, pickMenuItem, rootMenu } from "./helpers/menu";

vi.mock("../src/lib/syntax/client", () => ({ highlightLines: vi.fn(() => () => {}) }));

import { ALT_LABEL, MODIFIER_LABEL } from "../src/lib/brand";
import { HUNK_ROW_HEIGHT } from "../src/lib/diff-layout";
import { codePrefs, diffRowHeight, resetCodePrefs, setCodeFontSize, setDiffLayout, setDiffWrap } from "../src/lib/code-prefs.svelte";
import DiffView from "../src/lib/components/DiffView.svelte";
import FileSearch from "../src/lib/components/FileSearch.svelte";
import MultiFileDiff from "../src/lib/components/MultiFileDiff.svelte";
import { resetAllShortcutBindings, setShortcutBinding } from "../src/lib/shortcut-bindings.svelte";
import type { FilesStore } from "../src/lib/files.svelte";
import type { DiffLine, DiffResponse, FileRow, OpenedRepository } from "../src/lib/types";

function makeDiff(overrides: Partial<DiffResponse> = {}): DiffResponse {
  const lines: DiffLine[] = [
    { kind: "meta", text: "diff --git a/src/app.ts b/src/app.ts", oldNo: null, newNo: null, hunkIndex: null },
    { kind: "meta", text: "--- a/src/app.ts", oldNo: null, newNo: null, hunkIndex: null },
    { kind: "meta", text: "+++ b/src/app.ts", oldNo: null, newNo: null, hunkIndex: null },
    { kind: "hunk", text: "@@ -1,3 +1,3 @@ function demo()", oldNo: null, newNo: null, hunkIndex: 0 },
    { kind: "context", text: " const alpha = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
    { kind: "del", text: "-const Beta = 2;", oldNo: 2, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+const beta = 3;", oldNo: null, newNo: 2, hunkIndex: 0 },
    { kind: "context", text: " export { alpha };", oldNo: 3, newNo: 3, hunkIndex: 0 },
  ];
  return {
    generation: 1,
    path: "src/app.ts",
    staged: false,
    binary: false,
    text: null,
    summary: "",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap-1",
    hunks: [
      {
        index: 0,
        header: "@@ -1,3 +1,3 @@ function demo()",
        startLine: 3,
        lineCount: 5,
        complete: true,
        stageable: true,
      },
    ],
    lines,
    offset: 0,
    totalLines: lines.length,
    ...overrides,
  };
}

function makeLargeDiff(count: number): DiffResponse {
  const lines: DiffLine[] = [
    { kind: "hunk", text: `@@ -1,${count} +1,${count} @@`, oldNo: null, newNo: null, hunkIndex: 0 },
    ...Array.from({ length: count }, (_, idx) => ({
      kind: idx % 5 === 0 ? ("add" as const) : ("context" as const),
      text: `${idx % 5 === 0 ? "+" : " "}line ${idx + 1} with long content`,
      oldNo: idx % 5 === 0 ? null : idx + 1,
      newNo: idx + 1,
      hunkIndex: 0,
    })),
  ];
  return makeDiff({
    additions: Math.ceil(count / 5),
    deletions: 0,
    hunks: [{ index: 0, header: `@@ -1,${count} +1,${count} @@`, startLine: 0, lineCount: lines.length, complete: true, stageable: true }],
    lines,
    totalLines: lines.length,
  });
}

function diffProps(extra: Record<string, unknown> = {}) {
  return {
    selection: { path: "src/app.ts", side: "unstaged" as const },
    diff: makeDiff(),
    error: null,
    loading: false,
    disabled: false,
    onStageHunk: vi.fn(),
    onLoadMore: vi.fn(),
    ...extra,
  };
}

function makeOpened(): OpenedRepository {
  return {
    summary: { name: "demo", path: "/repo" },
    generation: 2,
    draft: "",
    watchDegraded: false,
    snapshot: {
      generation: 2,
      branch: {
        name: "main",
        headOid: "a".repeat(40),
        detached: false,
        unborn: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        liveRemoteChecked: true,
        remoteCheckedAtMs: null,
        remoteCheckStale: false,
      },
      files: [],
    },
  };
}

function makeRow(path: string, extra: Partial<FileRow> = {}): FileRow {
  return {
    path,
    originalPath: null,
    side: "unstaged",
    staged: "none",
    unstaged: "modified",
    untracked: false,
    unmerged: false,
    stagedLines: null,
    unstagedLines: { additions: 1, deletions: 1 },
    ...extra,
  };
}

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function restoreClipboard() {
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
}

beforeEach(() => {
  localStorage.clear();
  resetCodePrefs();
});

afterEach(() => {
  cleanup();
  resetCodePrefs();
  restoreClipboard();
  vi.restoreAllMocks();
});

describe("DiffView 持久化布局、自动换行、动态字号与 Patch 复制", () => {
  it("工具菜单能逐层返回，键盘可切换语言、调节字号和还原设置", async () => {
    render(DiffView, { props: diffProps() });
    const trigger = screen.getByRole("button", { name: /更多差异工具/ });
    await fireEvent.click(trigger);
    const tools = screen.getByRole("dialog", { name: "差异工具" });
    const lang = within(tools).getByRole("button", { name: /语法高亮语言/ });
    const search = within(tools).getByRole("combobox");
    await fireEvent.keyDown(search, { key: "Tab" });
    expect(document.activeElement).toBe(lang);
    await fireEvent.click(lang);
    const picker = within(tools).getByRole("dialog", { name: "语言" });
    expect(picker.classList.contains("popover-page")).toBe(true);
    const filter = within(picker).getByRole("combobox");
    await fireEvent.input(filter, { target: { value: "java" } });
    await fireEvent.keyDown(filter, { key: "ArrowDown" });
    expect(document.activeElement).toBe(filter);
    expect(filter.getAttribute("aria-activedescendant")).toMatch(/-1$/);
    expect(search.getAttribute("aria-activedescendant")).toMatch(/-0$/);
    await fireEvent.keyDown(filter, { key: "Escape" });
    expect((filter as HTMLInputElement).value).toBe("");
    await fireEvent.keyDown(filter, { key: "Escape" });
    expect(document.activeElement).toBe(lang);
    await fireEvent.click(within(tools).getByRole("button", { name: "增大代码字号" }));
    expect(codePrefs.fontSize).toBe(13);
    expect(screen.getByRole("dialog", { name: "差异工具" })).toBe(tools);
    await fireEvent.click(within(tools).getByRole("button", { name: "恢复默认代码字号" }));
    expect(codePrefs.fontSize).toBe(12);
    await fireEvent.keyDown(search, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
  });

  it("选行时保留文件身份和选区写入操作，退出后才显示整块写入", async () => {
    const stage = vi.fn();
    const discard = vi.fn();
    render(DiffView, { props: diffProps({ onStageLines: stage, onDiscardHunk: discard, onStageHunk: stage }) });
    const pick = screen.getByRole("button", { name: "选择行" });
    expect(screen.getByRole("button", { name: "放弃此块" })).toBeTruthy();
    await fireEvent.click(pick);
    const actions = screen.getByRole("group", { name: "选中行操作" });
    expect(actions.closest(".diff-toolbar")).toBeNull();
    expect(document.querySelector(".diff-toolbar .diff-path")?.textContent).toContain("app.ts");
    expect(screen.queryByRole("button", { name: "放弃此块" })).toBeNull();
    expect(screen.queryByRole("button", { name: "暂存此块" })).toBeNull();
    const leave = within(actions).getByRole("button", { name: "退出选行" });
    leave.focus();
    await fireEvent.click(leave);
    expect(document.activeElement).toBe(pick);
    expect(screen.getByRole("button", { name: "暂存此块" })).toBeTruthy();
    expect(stage).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
  });

  it("布局切换持久化到 codePrefs，窄宽自动回退统一不改写已保存的并排偏好", async () => {
    const { container } = render(DiffView, { props: diffProps() });
    const splitBtn = screen.getByRole("button", { name: "并排" });
    await fireEvent.click(splitBtn);
    expect(codePrefs.diffLayout).toBe("split");
    expect(JSON.parse(localStorage.getItem("twiglane.codePrefs") ?? "{}").diffLayout).toBe("split");

    // 模拟窄容器宽度（小于 split 最小列宽），应暂时渲染统一视图但不覆盖偏好。
    const section = container.querySelector<HTMLElement>("section.diff")!;
    Object.defineProperty(section, "clientWidth", { configurable: true, value: 120 });
    window.dispatchEvent(new Event("resize"));
    // 重新挂载以读取窄宽初始 clientWidth 逻辑或触发 ResizeObserver：直接校验渲染回退不会改写偏好。
    expect(codePrefs.diffLayout).toBe("split");
    expect(JSON.parse(localStorage.getItem("twiglane.codePrefs") ?? "{}").diffLayout).toBe("split");
  });

  it("自动换行在 ≤2000 行时切入流式换行并支持原位意见行；超过 2000 行自动回退虚拟不换行并提示", async () => {
    const inlinePanel = createRawSnippet(() => ({
      render: () => '<div data-test-inline-panel>内联意见</div>',
    }));
    const { container, rerender } = render(DiffView, {
      props: diffProps({
        readOnly: true,
        inlineComment: { path: "src/app.ts", hunkIndex: 0, kind: "add", oldNo: null, newNo: 2, block: false },
        inlinePanel,
      }),
    });

    const wrapBtn = container.querySelector<HTMLButtonElement>("[data-diff-wrap]")!;
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(wrapBtn);
    expect(codePrefs.diffWrap).toBe(true);
    expect(container.querySelector(".diff-scroll.diff-wrap")).toBeTruthy();
    // 原位意见行在换行模式下流式紧跟在锚点行后（无绝对定位 top）。
    const inlineNode = container.querySelector<HTMLElement>(".diff-inline-comment")!;
    expect(inlineNode).toBeTruthy();
    expect(inlineNode.getAttribute("style")).toBeNull();
    expect(inlineNode.textContent).toContain("内联意见");

    // 并排视图也支持流式自动换行。
    setDiffLayout("split");
    await waitFor(() => expect(container.querySelectorAll(".diff-scroll.diff-wrap .side-row").length).toBeGreaterThan(0));

    // 超过 2000 行自动回退虚拟不换行并展示就地提示。
    await rerender(diffProps({ diff: makeLargeDiff(2005) }));
    await waitFor(() => expect(container.querySelector("[data-diff-wrap-fallback]")).toBeTruthy());
    expect(container.querySelector(".diff-scroll.diff-wrap")).toBeNull();
    expect(codePrefs.diffWrap).toBe(true);
  });

  it("右键菜单支持复制此块 Patch 与当前文件差异，截断时明确标注「已加载差异」，二进制/非块行禁用并说明", async () => {
    const onCopyText = vi.fn();
    const { container, rerender } = render(DiffView, { props: diffProps({ onCopyText }) });
    const addRow = container.querySelector<HTMLElement>(".diff-line.add")!;
    await fireEvent.contextMenu(addRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "此块差异（Patch）");
    expect(onCopyText).toHaveBeenCalledWith(expect.stringContaining("@@ -1,3 +1,3 @@ function demo()"), "此块差异（Patch）");
    expect(onCopyText.mock.calls[0][0]).toContain("+const beta = 3;");

    await fireEvent.contextMenu(addRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    expect(onCopyText).toHaveBeenLastCalledWith(expect.stringContaining("diff --git a/src/app.ts b/src/app.ts"), "当前文件差异");

    // 部分加载/截断态明确标注「已加载差异」。
    await rerender(diffProps({ onCopyText, diff: makeDiff({ truncated: true, complete: false, totalLines: 100 }) }));
    const truncatedRow = container.querySelector<HTMLElement>(".diff-line.add")!;
    await fireEvent.contextMenu(truncatedRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件已加载差异");
    expect(onCopyText).toHaveBeenLastCalledWith(expect.stringContaining("+const beta = 3;"), "当前文件已加载差异");

    // 右键容器空白处（未命中代码块）时「复制 ▸」子菜单中的「此块差异」禁用并说明原因。
    const scroller = container.querySelector<HTMLElement>(".diff-scroll")!;
    await fireEvent.contextMenu(scroller, { clientX: 10, clientY: 10 });
    const copySubmenu = await openSubmenu(rootMenu(), "复制");
    const disabledHunk = within(copySubmenu).getByRole("menuitem", { name: /此块差异/ });
    expect(disabledHunk.getAttribute("aria-disabled")).toBe("true");
    expect(disabledHunk.textContent).toContain("在某个改动块上右键");
  });

  it("二进制文件与空差异区域右键弹出菜单，隐藏无意义的按块/差异复制与按块操作，只保留路径与文件名复制", async () => {
    const { container, rerender } = render(DiffView, {
      props: diffProps({
        diff: makeDiff({ binary: true, lines: [], totalLines: 0, hunks: [] }),
      }),
    });

    const binaryEmpty = container.querySelector<HTMLElement>("[data-diff-binary]")!;
    await fireEvent.contextMenu(binaryEmpty, { clientX: 40, clientY: 40 });
    const binaryRoot = rootMenu();
    expect(within(binaryRoot).getByRole("menuitem", { name: "复制相对路径" })).toBeTruthy();
    expect(within(binaryRoot).getByRole("menuitem", { name: "复制文件名" })).toBeTruthy();
    expect(within(binaryRoot).queryByRole("menuitem", { name: /此块|当前文件差异/ })).toBeNull();
    await fireEvent.keyDown(binaryRoot, { key: "Escape" });

    await rerender(
      diffProps({
        diff: makeDiff({ binary: false, lines: [], totalLines: 0, hunks: [] }),
      }),
    );
    const emptyBox = container.querySelector<HTMLElement>("[data-diff-empty]")!;
    await fireEvent.contextMenu(emptyBox, { clientX: 40, clientY: 40 });
    const emptyRoot = rootMenu();
    expect(within(emptyRoot).getByRole("menuitem", { name: "复制相对路径" })).toBeTruthy();
    expect(within(emptyRoot).queryByRole("menuitem", { name: /此块|当前文件差异/ })).toBeNull();
  });

  it("换行模式下按真实 scrollHeight 与 DOM offsetTop 计算滚动边界、键盘滚动、块跳转与嵌入偏移", async () => {
    const twoHunks: DiffLine[] = [
      { kind: "hunk", text: "@@ -1,2 +1,2 @@ fn first()", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "del", text: "-old long line 1", oldNo: 1, newNo: null, hunkIndex: 0 },
      { kind: "add", text: "+new very long wrapped line 1", oldNo: null, newNo: 1, hunkIndex: 0 },
      { kind: "context", text: " middle", oldNo: 2, newNo: 2, hunkIndex: 0 },
      { kind: "hunk", text: "@@ -20,2 +20,2 @@ fn second()", oldNo: null, newNo: null, hunkIndex: 1 },
      { kind: "del", text: "-old long line 2", oldNo: 20, newNo: null, hunkIndex: 1 },
      { kind: "add", text: "+new very long wrapped line 2", oldNo: null, newNo: 20, hunkIndex: 1 },
    ];
    const diff = makeDiff({
      lines: twoHunks,
      totalLines: twoHunks.length,
      hunks: [
        { index: 0, header: "@@ -1,2 +1,2 @@ fn first()", startLine: 0, lineCount: 4, complete: true, stageable: true },
        { index: 1, header: "@@ -20,2 +20,2 @@ fn second()", startLine: 4, lineCount: 3, complete: true, stageable: true },
      ],
    });
    setDiffWrap(true);
    const { container } = render(DiffView, { props: diffProps({ diff }) });
    const scroller = container.querySelector<HTMLElement>(".diff-scroll.diff-wrap")!;
    // 共 7 行（7 * 18 = 126px < viewport 200px），但折行后真实 scrollHeight = 520px，第二块位于 320px。
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 520 });
    const rows = [...container.querySelectorAll<HTMLElement>("[data-row-index]")];
    const mockTops = [0, 36, 120, 260, 320, 380, 460];
    rows.forEach((row, idx) => {
      Object.defineProperty(row, "offsetTop", { configurable: true, value: mockTops[idx] ?? idx * 20 });
    });
    // 触发一次字号更新以刷新 wrapLayoutVersion（模拟 ResizeObserver 重排完成后）。
    setCodeFontSize(13);
    setCodeFontSize(12);

    const nextBtn = screen.getByRole("button", { name: "下一处改动" }) as HTMLButtonElement;
    const prevBtn = screen.getByRole("button", { name: "上一处改动" }) as HTMLButtonElement;
    await waitFor(() => expect(nextBtn.disabled).toBe(false));

    // 键盘 End 可滚到真实最大行程 520 - 200 = 320，而不是被 total * rowHeight 钳成 0。
    await fireEvent.keyDown(scroller, { key: "End" });
    expect(scroller.scrollTop).toBe(320);

    // 在底部点击「上一处改动」应向上回到第一块（0），绝不向下误跳。
    await fireEvent.click(prevBtn);
    expect(scroller.scrollTop).toBe(0);

    // 再点击「下一处改动」准确落到第二块实测 offsetTop（320）。
    await fireEvent.click(nextBtn);
    expect(scroller.scrollTop).toBe(320);

    // 嵌入块在换行模式下向 MultiFileDiff 上报实测 DOM offsetTop。
    const onHunkOffsets = vi.fn();
    const embedded = render(DiffView, {
      props: diffProps({ diff, embedded: true, onHunkOffsets }),
    });
    const embeddedRows = [...embedded.container.querySelectorAll<HTMLElement>("[data-row-index]")];
    embeddedRows.forEach((row, idx) => {
      Object.defineProperty(row, "offsetTop", { configurable: true, value: mockTops[idx] ?? idx * 20 });
    });
    setCodeFontSize(13);
    await waitFor(() => expect(onHunkOffsets).toHaveBeenLastCalledWith([0, 320]));
  });

  it("防滚动闪字：嵌入块 ≤400 行整块直出不挂滚动监听，长文件保留充足虚拟 overscan", async () => {
    const host = document.createElement("div");
    host.getBoundingClientRect = () =>
      ({ top: 0, height: 600, bottom: 600, left: 0, right: 800, width: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const addSpy = vi.spyOn(host, "addEventListener");
    const medium = makeLargeDiff(249); // 1 hunk + 249 lines = 250 rows (<= 400)
    const emb = render(DiffView, {
      props: diffProps({ embedded: true, scrollHost: host, diff: medium }),
    });
    await waitFor(() => expect(emb.container.querySelectorAll("[data-diff-row]").length).toBe(250));
    expect(addSpy.mock.calls.some(([type]) => type === "scroll")).toBe(false);
    emb.unmount();

    // 独立长文件使用 36 行 overscan，视口 200px（~12 行）时一次至少预渲染 ≥45 行。
    const large = makeLargeDiff(200);
    const standalone = render(DiffView, { props: diffProps({ diff: large }) });
    const scroller = standalone.container.querySelector<HTMLElement>(".diff-scroll")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    scroller.scrollTop = 18;
    await fireEvent.scroll(scroller);
    expect(standalone.container.querySelectorAll("[data-diff-row]").length).toBeGreaterThanOrEqual(45);
  });

  it("嵌入模式超过 400 行滚动步进时不反复重挂 scroll 监听与 ResizeObserver", async () => {
    const huge = makeLargeDiff(450);
    const host = document.createElement("div");
    host.appendChild(document.createElement("div"));
    host.getBoundingClientRect = () => ({ top: 0, height: 300, left: 0, right: 800, bottom: 300, width: 800, x: 0, y: 0, toJSON: () => ({}) });
    const addSpy = vi.spyOn(host, "addEventListener");
    const removeSpy = vi.spyOn(host, "removeEventListener");

    const emb = render(DiffView, {
      props: diffProps({ embedded: true, scrollHost: host, diff: huge }),
    });
    const node = emb.container.querySelector<HTMLElement>(".diff-scroll")!;
    let currentTop = 0;
    node.getBoundingClientRect = () => ({ top: currentTop, height: 8000, left: 0, right: 800, bottom: currentTop + 8000, width: 800, x: 0, y: currentTop, toJSON: () => ({}) });

    await waitFor(() => expect(addSpy.mock.calls.filter(([type]) => type === "scroll")).toHaveLength(1));
    expect(removeSpy.mock.calls.filter(([type]) => type === "scroll")).toHaveLength(0);

    // 多次跨越量化步进滚动（> 8 行），scroll 监听不得重挂
    for (const nextTop of [-200, -500, -900, 0]) {
      currentTop = nextTop;
      host.dispatchEvent(new Event("scroll"));
      await Promise.resolve();
    }
    expect(addSpy.mock.calls.filter(([type]) => type === "scroll")).toHaveLength(1);
    expect(removeSpy.mock.calls.filter(([type]) => type === "scroll")).toHaveLength(0);

    emb.unmount();
    expect(removeSpy.mock.calls.filter(([type]) => type === "scroll")).toHaveLength(1);
  });

  it("独立模式未传 onCopyText 时走剪贴板降级，失败时给出可见错误提示而非静默吞错", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container } = render(DiffView, { props: diffProps() });
    const addRow = container.querySelector<HTMLElement>(".diff-line.add")!;

    await fireEvent.contextMenu(addRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() => expect(container.querySelector("[data-diff-copy-feedback]")?.textContent).toContain("无法写入剪贴板"));

    await fireEvent.contextMenu(addRow, { clientX: 60, clientY: 60 });
    await pickMenuItem(rootMenu(), "复制", "当前文件差异");
    await waitFor(() => expect(container.querySelector("[data-diff-copy-feedback]")?.textContent).toContain("已复制当前文件差异"));
  });

  it("响应 codePrefs 字号变更，动态重算差异行高与虚拟定位坐标", async () => {
    const { container } = render(DiffView, { props: diffProps() });
    const firstRow = () => container.querySelectorAll<HTMLElement>(".diff-line")[1];
    expect(firstRow().style.height).toBe(`${diffRowHeight(12)}px`);
    expect(firstRow().style.top).toBe(`${HUNK_ROW_HEIGHT}px`);

    setCodeFontSize(16);
    await waitFor(() => expect(firstRow().style.height).toBe(`${diffRowHeight(16)}px`));
    expect(firstRow().style.top).toBe(`${HUNK_ROW_HEIGHT}px`);
  });

  it("评论按钮使用 message-square 线性图标（无内联硬编码 svg），吸顶块头支持评论此块，查找框提供清除按钮", async () => {
    const onCommentLine = vi.fn();
    const { container } = render(DiffView, {
      props: diffProps({
        readOnly: true,
        diff: makeLargeDiff(40),
        onCommentLine,
      }),
    });

    // 所有评论按钮使用 <Icon class="icon"> 而非原始内联 svg。
    const commentBtns = container.querySelectorAll(".hunk-comment svg, .line-comment svg");
    expect(commentBtns.length).toBeGreaterThan(0);
    for (const svg of commentBtns) {
      expect(svg.classList.contains("icon")).toBe(true);
    }

    // 滚动越过块头后出现吸顶块头，并带有「评论此块」按钮。
    const scroller = container.querySelector<HTMLElement>(".diff-scroll")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    scroller.scrollTop = 180;
    await fireEvent.scroll(scroller);
    const sticky = await waitFor(() => {
      const node = container.querySelector<HTMLElement>("[data-hunk-sticky]");
      expect(node).toBeTruthy();
      return node!;
    });
    const stickyComment = within(sticky).getByRole("button", { name: "评论此块" });
    await fireEvent.click(stickyComment);
    expect(onCommentLine).toHaveBeenCalledTimes(1);

    // 打开查找并输入关键词后出现清除按钮，点击后清空关键词。
    await fireEvent.click(screen.getByRole("button", { name: "在差异中查找" }));
    const input = screen.getByRole("textbox", { name: "差异内查找关键词" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "line" } });
    const clearBtn = screen.getByRole("button", { name: "清除查找关键词" });
    await fireEvent.click(clearBtn);
    expect(input.value).toBe("");
  });

  it("多实例 CSS.highlights 隔离：非活动块空查询或卸载不会抹除活动块的 diff-find 高亮", async () => {
    const registry = new Map<string, unknown>();
    const setSpy = vi.fn((k: string, v: unknown) => registry.set(k, v));
    const deleteSpy = vi.fn((k: string) => registry.delete(k));
    const prevCssDesc = Object.getOwnPropertyDescriptor(globalThis, "CSS");
    const prevHighlight = (globalThis as { Highlight?: unknown }).Highlight;
    const prevRaf = globalThis.requestAnimationFrame;
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      value: { highlights: { set: setSpy, delete: deleteSpy } },
    });
    (globalThis as { Highlight?: unknown }).Highlight = class FakeHighlight {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    };
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;

    try {
      const a = render(DiffView, {
        props: diffProps({
          embedded: true,
          find: { query: "alpha", step: 0, direction: 1, caseSensitive: false },
        }),
      });
      await waitFor(() => expect(registry.has("diff-find")).toBe(true));

      const b = render(DiffView, {
        props: diffProps({
          embedded: true,
          selection: { path: "src/other.ts", side: "unstaged" },
          diff: makeDiff({ path: "src/other.ts" }),
          find: null,
        }),
      });
      // 非活动块 B 渲染与卸载不得删除实例 A 持有的高亮。
      expect(registry.has("diff-find")).toBe(true);
      b.unmount();
      expect(registry.has("diff-find")).toBe(true);

      // 活动块 A 卸载时才会清理。
      a.unmount();
      expect(registry.has("diff-find")).toBe(false);
    } finally {
      if (prevCssDesc) Object.defineProperty(globalThis, "CSS", prevCssDesc);
      else Reflect.deleteProperty(globalThis, "CSS");
      (globalThis as { Highlight?: unknown }).Highlight = prevHighlight;
      globalThis.requestAnimationFrame = prevRaf;
    }
  });
});

describe("MultiFileDiff 键盘可达、大小写查找、冲突展示、布局换行与平台键帽", () => {
  it("滚动容器可键盘聚焦，查找条支持 Aa 大小写与清除，冲突文件跳过 diff 读取并展示解决入口", async () => {
    const loadDiff = vi.fn(async (row: FileRow) => makeDiff({ path: row.path }));
    const onResolve = vi.fn();
    const rows = [
      makeRow("src/app.ts"),
      makeRow("src/conflict.ts", { unmerged: true, unstaged: "unmerged" }),
    ];
    const { container } = render(MultiFileDiff, {
      props: {
        opened: makeOpened(),
        rows,
        focus: { path: "src/app.ts", side: "unstaged" },
        nav: { index: 0, total: 2, prevReason: "首项", nextReason: null, onPrev: vi.fn(), onNext: vi.fn() },
        disabled: false,
        fullFile: false,
        fullContext: 100000,
        stageCount: 1,
        unstageCount: 0,
        discardCount: 1,
        conflictCount: 1,
        nextId: () => 1,
        onFocus: vi.fn(),
        onStale: vi.fn(),
        onStageHunk: vi.fn(),
        onFullFile: vi.fn(),
        onFileHistory: vi.fn(),
        onStage: vi.fn(),
        onUnstage: vi.fn(),
        onDiscard: vi.fn(),
        loadDiff,
        findable: true,
        onHunkNav: vi.fn(),
        onResolve,
      },
    });

    // 1. 滚动容器具备 tabindex="0" 与 role="region"。
    const scroll = container.querySelector<HTMLElement>(".multi-stack-scroll")!;
    expect(scroll.getAttribute("tabindex")).toBe("0");
    expect(scroll.getAttribute("role")).toBe("region");

    // 2. 冲突文件不发起普通 diff 读取，嵌入块内直接呈现冲突提示与处理入口。
    await waitFor(() => expect(loadDiff).toHaveBeenCalledTimes(1));
    expect(loadDiff.mock.calls[0][0].path).toBe("src/app.ts");
    const resolveBtn = await screen.findByRole("button", { name: "解决此文件冲突" });
    await fireEvent.click(resolveBtn);
    expect(onResolve).toHaveBeenCalledWith("src/conflict.ts");

    // 3. 查找条支持 Aa 区分大小写与清除按钮，且平台键帽走统一常量。
    const findBtn = screen.getByRole("button", { name: "在差异中查找" });
    expect(findBtn.getAttribute("title")).toContain(MODIFIER_LABEL);
    const nextHunk = screen.getByRole("button", { name: "下一处改动" });
    expect(document.getElementById(nextHunk.getAttribute("aria-describedby") ?? "")?.textContent).toContain(ALT_LABEL);

    await fireEvent.click(findBtn);
    const input = screen.getByRole("textbox", { name: "差异内查找关键词" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "Beta" } });
    // 不区分大小写匹配 del(-const Beta) 与 add(+const beta) 两行。
    await waitFor(() => expect(container.querySelector(".diff-findbar .find-count")?.textContent).toContain("2 行"));

    // 开启 Aa 区分大小写后只匹配 Beta 一行。
    await fireEvent.click(screen.getByRole("button", { name: "区分大小写" }));
    await waitFor(() => expect(container.querySelector(".diff-findbar .find-count")?.textContent).toContain("1 行"));

    await fireEvent.click(screen.getByRole("button", { name: "清除查找关键词" }));
    expect(input.value).toBe("");

    // 4. 布局与自动换行开关同步持久化到 codePrefs。
    await fireEvent.click(screen.getByRole("button", { name: "并排" }));
    expect(codePrefs.diffLayout).toBe("split");
    await fireEvent.click(container.querySelector<HTMLButtonElement>("[data-diff-wrap]")!);
    expect(codePrefs.diffWrap).toBe(true);
  });

  it("差异内查找按 view.find 当前绑定打开：改绑后旧键不再拦截，清除后不再用键打开", async () => {
    try {
      const { container } = render(MultiFileDiff, {
        props: {
          opened: makeOpened(),
          rows: [makeRow("src/app.ts")],
          focus: { path: "src/app.ts", side: "unstaged" },
          nav: { index: 0, total: 1, prevReason: "首项", nextReason: "末项", onPrev: vi.fn(), onNext: vi.fn() },
          disabled: false,
          fullFile: false,
          fullContext: 100000,
          stageCount: 1,
          unstageCount: 0,
          discardCount: 1,
          conflictCount: 0,
          nextId: () => 1,
          onFocus: vi.fn(),
          onStale: vi.fn(),
          onStageHunk: vi.fn(),
          onFullFile: vi.fn(),
          onFileHistory: vi.fn(),
          onStage: vi.fn(),
          onUnstage: vi.fn(),
          onDiscard: vi.fn(),
          loadDiff: vi.fn(async (row: FileRow) => makeDiff({ path: row.path })),
          findable: true,
        },
      });
      const section = container.querySelector<HTMLElement>(".multi-stack")!;
      const findBar = () => container.querySelector(".diff-findbar");
      const findBtn = screen.getByRole("button", { name: "在差异中查找" });

      await fireEvent.keyDown(section, { key: "f", code: "KeyF", ctrlKey: true });
      expect(findBar(), "默认绑定 Mod+F 打开查找条").toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "关闭差异内查找" }));
      expect(findBar()).toBeNull();

      expect(setShortcutBinding("view.find", "Mod+Shift+F", { replaceConflict: true }).ok).toBe(true);
      await tick();
      const plain = new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true });
      section.dispatchEvent(plain);
      await tick();
      expect(findBar(), "改绑后旧键不再打开").toBeNull();
      expect(plain.defaultPrevented, "旧键不再被拦下").toBe(false);
      expect(findBtn.getAttribute("title")).toContain("⇧");
      await fireEvent.keyDown(section, { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true });
      expect(findBar(), "新键打开查找条").toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "关闭差异内查找" }));

      setShortcutBinding("view.find", null);
      await tick();
      await fireEvent.keyDown(section, { key: "f", code: "KeyF", ctrlKey: true });
      await fireEvent.keyDown(section, { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true });
      expect(findBar(), "清除绑定后只能点按钮打开").toBeNull();
    } finally {
      resetAllShortcutBindings();
    }
  });
});

describe("FileSearch 复选框视觉统一", () => {
  it("全文搜索的「包含忽略」复选框复用统一 .checkbox 样式类", () => {
    const store = {
      pathQuery: "",
      contentQuery: "",
      scopeKind: "repository",
      searchIgnored: false,
      currentDirectory: null,
      pathBusy: false,
      contentBusy: false,
      pathError: null,
      contentError: null,
      pathResult: null,
      contentResult: null,
      contentScopeStale: false,
      contentScopePath: "",
      setPathQuery: vi.fn(),
      setContentQuery: vi.fn(),
      setScopeKind: vi.fn(),
      setSearchIgnored: vi.fn(),
      retryPathSearch: vi.fn(),
      retryContentSearch: vi.fn(),
      revalidate: vi.fn(),
    } as unknown as FilesStore;
    const { container } = render(FileSearch, {
      props: {
        store,
        disabled: false,
        mode: "content",
        onMode: vi.fn(),
        onClose: vi.fn(),
        onOpen: vi.fn(),
      },
    });
    const checkbox = container.querySelector<HTMLInputElement>(".file-search-toggle input[type='checkbox']");
    expect(checkbox).toBeTruthy();
    expect(checkbox?.classList.contains("checkbox")).toBe(true);
  });
});
