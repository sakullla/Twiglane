import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conflictFileMenu, markerFreeText, mergeSteps, pushState, revealLabel } from "../src/lib/merge-flow";
import type { BranchInfo, MergeSession, OpenedRepository } from "../src/lib/types";

const mergeSession = vi.hoisted(() => vi.fn());
const branchState = vi.hoisted(() => vi.fn());
const mergePreview = vi.hoisted(() => vi.fn());
const startMerge = vi.hoisted(() => vi.fn());
const abortMerge = vi.hoisted(() => vi.fn());
const conflictView = vi.hoisted(() => vi.fn());
const resolveConflict = vi.hoisted(() => vi.fn());
const completeMerge = vi.hoisted(() => vi.fn());
const openPath = vi.hoisted(() => vi.fn());
const revealPath = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/api", () => ({
  api: { mergeSession, branchState, mergePreview, startMerge, abortMerge, conflictView, resolveConflict, completeMerge, openPath, revealPath },
}));

import MergeModal from "../src/lib/components/MergeModal.svelte";
import MergePanel, { clearConflictDrafts } from "../src/lib/components/MergePanel.svelte";

const branch: BranchInfo = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: "a".repeat(40),
  upstream: "origin/main",
  ahead: 1,
  behind: 0,
  liveRemoteChecked: true,
  remoteCheckedAtMs: 1,
  remoteCheckStale: false,
};

const opened: OpenedRepository = {
  summary: { name: "demo", path: "/repo" },
  generation: 4,
  snapshot: { generation: 4, branch, files: [] },
  draft: "",
  watchDegraded: false,
};

function session(extra: Partial<MergeSession> = {}): MergeSession {
  return {
    generation: 4,
    operation: "merge",
    canContinue: true,
    canAbort: true,
    source: "feature",
    target: "main",
    headOid: "a".repeat(40),
    conflicts: [],
    unresolved: 0,
    note: "",
    snapshot: opened.snapshot,
    ...extra,
  };
}

const textSide = (text: string) => ({ present: true, binary: false, truncated: false, text, summary: "" });

function viewOf(path: string, result: string) {
  return {
    generation: 4,
    path,
    kind: "text",
    editable: true,
    ours: textSide("ours\n"),
    theirs: textSide("theirs\n"),
    result: textSide(result),
    note: "可以编辑合并结果。",
  };
}

describe("合并步骤", () => {
  it("选择阶段：预检确定没有冲突时把「解决冲突」标为跳过", () => {
    expect(mergeSteps({ operation: "none", finished: false }).map((step) => step.state)).toEqual(["current", "upcoming", "upcoming"]);
    expect(mergeSteps({ operation: "none", finished: false, expectConflicts: false })[1].state).toBe("skipped");
    expect(mergeSteps({ operation: "none", finished: false, expectConflicts: true })[1].state).toBe("upcoming");
  });

  it("进行中停在解决冲突；完成后按是否经历冲突标为完成或跳过", () => {
    expect(mergeSteps({ operation: "merge", finished: false }).map((step) => step.state)).toEqual(["done", "current", "upcoming"]);
    expect(mergeSteps({ operation: "none", finished: true, hadConflicts: true }).map((step) => step.state)).toEqual(["done", "done", "current"]);
    expect(mergeSteps({ operation: "none", finished: true }).map((step) => step.state)).toEqual(["done", "skipped", "current"]);
  });
});

describe("完成页推送状态", () => {
  it("领先上游时可以推送，一致时说明已推送", () => {
    expect(pushState(branch, "main", false)).toMatchObject({ kind: "ahead", canPush: true });
    expect(pushState({ ...branch, ahead: 0 }, "main", false)).toMatchObject({ kind: "pushed", canPush: false });
  });

  it("没有上游、目标不是当前分支或历史已改写时不提供推送", () => {
    expect(pushState({ ...branch, upstream: null }, "main", false)).toMatchObject({ kind: "no-upstream", canPush: false });
    expect(pushState(branch, "release", false)).toMatchObject({ kind: "elsewhere", canPush: false });
    expect(pushState(branch, "main", true)).toMatchObject({ kind: "rewritten", canPush: false });
  });
});

describe("冲突文件右键菜单", () => {
  const handlers = {
    open: vi.fn(),
    takeOurs: vi.fn(),
    takeTheirs: vi.fn(),
    markResolved: vi.fn(),
    openExternal: vi.fn(),
    reveal: vi.fn(),
    copyPath: vi.fn(),
  };
  const ids = (entries: ReturnType<typeof conflictFileMenu>) => entries.map((entry) => ("id" in entry ? entry.id : "|"));

  it("未解决的文件：打开、整份采用一侧、按工作区内容标记，再是查看类操作", () => {
    const entries = conflictFileMenu({ resolved: false, currentLabel: "main", incomingLabel: "feature", revealLabel: "在访达中显示" }, handlers);
    expect(ids(entries)).toEqual(["open", "|", "ours", "theirs", "mark", "|", "external", "reveal", "copy"]);
    const labels = entries.flatMap((entry) => ("label" in entry ? [entry.label] : []));
    expect(labels).toContain("整个文件采用当前（main）");
    expect(labels).toContain("整个文件采用来源（feature）");
  });

  it("已解决的文件只保留查看类操作，开头没有多余分隔线", () => {
    expect(ids(conflictFileMenu({ resolved: true, currentLabel: "main", incomingLabel: "feature" }, handlers))).toEqual(["external", "reveal", "copy"]);
  });

  it("写入进行中：写入类条目灰显并说明原因，查看类条目照常可用", () => {
    const entries = conflictFileMenu({ resolved: false, busyReason: "先等当前操作结束", currentLabel: "main", incomingLabel: "feature" }, handlers);
    const reason = (id: string) => entries.find((entry) => "id" in entry && entry.id === id) as { disabledReason?: string };
    expect(reason("ours").disabledReason).toBe("先等当前操作结束");
    expect(reason("mark").disabledReason).toBe("先等当前操作结束");
    expect(reason("copy").disabledReason).toBeUndefined();
  });

  it("按平台给出文件管理器的叫法；仍有冲突标记的内容不能直接标记", () => {
    expect(revealLabel("MacIntel")).toBe("在访达中显示");
    expect(revealLabel("Win32")).toBe("在资源管理器中显示");
    expect(revealLabel("Linux x86_64")).toBe("在资源管理器中显示");
    expect(markerFreeText("<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n")).toBe(false);
    expect(markerFreeText("resolved\n")).toBe(true);
    expect(markerFreeText(null)).toBe(false);
  });
});

describe("合并面板：冲突文件右键与完成页", () => {
  beforeEach(() => {
    clearConflictDrafts();
    for (const mock of [mergeSession, branchState, mergePreview, conflictView, resolveConflict, completeMerge, openPath, revealPath]) mock.mockReset();
    branchState.mockResolvedValue({ generation: 4, branches: [], snapshot: opened.snapshot });
    openPath.mockResolvedValue(undefined);
    revealPath.mockResolvedValue(undefined);
  });
  afterEach(() => {
    document.body.innerHTML = "";
  });

  function panelProps(extra: Record<string, unknown> = {}) {
    return {
      opened,
      disabled: false,
      nextId: () => 9,
      onSnapshot: vi.fn(),
      onGeneration: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onOpenStash: vi.fn(),
      ...extra,
    };
  }

  function renderPanel(extra: Record<string, unknown> = {}) {
    const props = panelProps(extra);
    render(MergePanel, props);
    return props;
  }

  const twoConflicts = () =>
    session({
      unresolved: 2,
      conflicts: [
        { path: "src/a.txt", kind: "text", summary: "文本" },
        { path: "docs/b.md", kind: "text", summary: "文本" },
      ],
    });

  it("读取中继续点第二个文件，旧请求无权覆盖或推进代次，读取失败原地重试", async () => {
    mergeSession.mockResolvedValue(twoConflicts());
    let finish!: (value: ReturnType<typeof viewOf>) => void;
    conflictView.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce({ code: "io", message: "文件暂时不可读" })
      .mockResolvedValueOnce(viewOf("docs/b.md", "文档"));
    const props = renderPanel();
    const first = await screen.findByRole("button", { name: "文本冲突 src/a.txt" });
    const second = screen.getByRole("button", { name: "文本冲突 docs/b.md" });
    expect(first.getAttribute("aria-busy")).toBe("true");
    await fireEvent.keyDown(first, { key: "ArrowDown" });
    await vi.waitFor(() => expect(document.activeElement).toBe(second));
    await fireEvent.click(second);
    expect(await screen.findByText("文件暂时不可读")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "重新读取冲突" }));
    await screen.findByRole("heading", { name: "b.md" });
    finish({ ...viewOf("src/a.txt", "陈旧"), generation: 8 });
    await Promise.resolve();
    await Promise.resolve();
    expect(props.onGeneration).not.toHaveBeenCalledWith(8);
    expect(screen.getByRole("textbox", { name: "合并结果" })).toHaveProperty("value", "文档");
    expect(resolveConflict).not.toHaveBeenCalled();
    expect(props.onFailure).not.toHaveBeenCalled();
  });

  it("整份覆盖需要确认，Esc 回到更多。旧确认不能写入刷新后的仓库", async () => {
    mergeSession.mockImplementation(async (_repo: string, generation: number) => ({ ...twoConflicts(), generation }));
    conflictView.mockResolvedValue(viewOf("src/a.txt", "原始内容"));
    const props = panelProps();
    const panel = render(MergePanel, props);
    const text = await screen.findByRole("textbox", { name: "合并结果" });
    await fireEvent.input(text, { target: { value: "手工处理" } });
    const more = screen.getByRole("button", { name: "更多冲突操作" });
    async function showReview() {
      await fireEvent.click(more);
      await fireEvent.click(await screen.findByRole("menuitem", { name: /整个文件使用当前版本/ }));
      return screen.findByRole("dialog", { name: "整个文件采用当前版本？" });
    }
    const dialog = await showReview();
    expect(dialog.textContent).toContain("src/a.txt");
    expect(dialog.textContent).toContain("还有未写入的选择或编辑");
    await vi.waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" })));
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await vi.waitFor(() => expect(document.activeElement).toBe(more));
    const again = await showReview();
    await panel.rerender({ ...props, opened: { ...opened, generation: 5 } });
    const stale = within(again).getByRole("button", { name: "采用当前并标记" });
    expect(stale.getAttribute("aria-disabled")).toBe("true");
    await fireEvent.click(stale);
    expect(again.isConnected).toBe(true);
    await fireEvent.click(within(again).getByRole("button", { name: "取消" }));
    expect(text).toHaveProperty("value", "手工处理");
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("提交草稿时检查后台变化。文件内容变了就不写，保留旧草稿的复制入口", async () => {
    mergeSession.mockImplementation(async (_repo: string, generation: number) => ({ ...twoConflicts(), generation }));
    conflictView.mockResolvedValueOnce(viewOf("src/a.txt", "工作区内容"))
      .mockResolvedValueOnce({ ...viewOf("src/a.txt", "外部版本"), generation: 5 });
    const props = panelProps();
    const mounted = render(MergePanel, props);
    const text = await screen.findByRole("textbox", { name: "合并结果" });
    await fireEvent.input(text, { target: { value: "原来的草稿" } });
    await mounted.rerender({ ...props, opened: { ...opened, generation: 5 } });
    expect(conflictView).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole("button", { name: "标记编辑结果" }));
    expect(await screen.findByRole("button", { name: "复制旧草稿" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "合并结果" })).toHaveProperty("value", "外部版本");
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("写入时 Esc 和关闭无效，随后读取失败时可单独重试，不重放写入", async () => {
    mergeSession.mockResolvedValue(twoConflicts());
    conflictView.mockResolvedValueOnce(viewOf("src/a.txt", "当前"))
      .mockRejectedValueOnce({ code: "io", message: "下一个文件无法读取" })
      .mockResolvedValueOnce({ ...viewOf("docs/b.md", "文档"), generation: 5 });
    let finish!: (value: MergeSession) => void;
    resolveConflict.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const props = { ...panelProps(), onClose: vi.fn() };
    render(MergeModal, props);
    await fireEvent.click(await screen.findByRole("button", { name: "标记编辑结果" }));
    await vi.waitFor(() => expect(resolveConflict).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "关闭对话框" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "关闭" })).toHaveProperty("disabled", true);
    await fireEvent.keyDown(document, { key: "Escape" });
    expect(props.onClose).not.toHaveBeenCalled();
    finish(session({ generation: 5, unresolved: 1, conflicts: [twoConflicts().conflicts[1]] }));
    expect(await screen.findByText("下一个文件无法读取")).toBeTruthy();
    expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("下一个文件读取失败"));
    await fireEvent.click(screen.getByRole("button", { name: "重新读取冲突" }));
    expect(await screen.findByRole("heading", { name: "b.md" })).toBeTruthy();
    expect(resolveConflict).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "关闭对话框" })).toHaveProperty("disabled", false);
  });

  it("独立冲突处理完进入已暂存摘要，不发起新合并或合并提交", async () => {
    mergeSession.mockResolvedValue(session({
      operation: "unmerged", canAbort: false, unresolved: 1, conflicts: [twoConflicts().conflicts[0]],
    }));
    conflictView.mockResolvedValue(viewOf("src/a.txt", "已处理"));
    resolveConflict.mockResolvedValue(session({ operation: "none", generation: 5, canAbort: false }));
    const onOpenChanges = vi.fn();
    renderPanel({ onOpenChanges });
    await fireEvent.click(await screen.findByRole("button", { name: "标记编辑结果" }));
    await fireEvent.click(await screen.findByRole("button", { name: "查看暂存改动" }));
    expect(onOpenChanges).toHaveBeenCalledOnce();
    expect(mergePreview).not.toHaveBeenCalled();
    expect(completeMerge).not.toHaveBeenCalled();
  });

  it("右键冲突文件弹出应用自己的菜单，不出现 WebView 原生菜单；整份采用来源后保持当前文件", async () => {
    mergeSession.mockResolvedValue(twoConflicts());
    conflictView.mockImplementation(async (_repo: string, path: string) => viewOf(path, "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n"));
    resolveConflict.mockResolvedValue(session({ unresolved: 1, conflicts: [{ path: "src/a.txt", kind: "text", summary: "文本" }] }));
    const props = renderPanel();
    const row = await screen.findByRole("button", { name: "文本冲突 docs/b.md" });
    await vi.waitFor(() => expect(conflictView).toHaveBeenCalledWith("/repo", "src/a.txt", 4, 9));
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 });
    row.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const menu = await screen.findByRole("menu", { name: "b.md 的操作" });
    expect(within(menu).getByRole("menuitem", { name: "整个文件采用当前（main）" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "复制相对路径" })).toBeTruthy();
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "整个文件采用来源（feature）" }));
    await fireEvent.click(await screen.findByRole("button", { name: "采用来源并标记" }));
    await vi.waitFor(() => expect(resolveConflict).toHaveBeenCalledWith("/repo", "docs/b.md", "theirs", null, 4, 9));
    await vi.waitFor(() => expect(props.onNotice).toHaveBeenCalledWith("docs/b.md 已标记为已解决。"));
    // 正在处理的文件没有被换掉。
    expect(screen.getByRole("button", { name: "文本冲突 src/a.txt" }).getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findByRole("group", { name: "已解决 docs/b.md" })).toBeTruthy();
  });

  it("按工作区内容标记：仍有冲突标记时不写入并说明原因；没有标记时按文本写入", async () => {
    mergeSession.mockResolvedValue(twoConflicts());
    let bText = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n";
    conflictView.mockImplementation(async (_repo: string, path: string) =>
      viewOf(path, path === "docs/b.md" ? bText : "<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> feature\n"),
    );
    resolveConflict.mockResolvedValue(session({ unresolved: 1, conflicts: [{ path: "src/a.txt", kind: "text", summary: "文本" }] }));
    const props = renderPanel();
    const row = await screen.findByRole("button", { name: "文本冲突 docs/b.md" });
    await vi.waitFor(() => expect(conflictView).toHaveBeenCalledTimes(1));

    await fireEvent.contextMenu(row);
    await fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "按工作区内容标记为已解决" }));
    await vi.waitFor(() => expect(props.onNotice).toHaveBeenCalledWith(expect.stringContaining("还有冲突标记")));
    expect(resolveConflict).not.toHaveBeenCalled();

    bText = "edited outside\n";
    await fireEvent.contextMenu(row);
    await fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "按工作区内容标记为已解决" }));
    await vi.waitFor(() => expect(resolveConflict).toHaveBeenCalledWith("/repo", "docs/b.md", "text", "edited outside\n", 4, 9));
  });

  it("查看类操作：用默认程序打开、在文件管理器中显示，键盘 Shift+F10 也能唤起", async () => {
    mergeSession.mockResolvedValue(twoConflicts());
    conflictView.mockImplementation(async (_repo: string, path: string) => viewOf(path, "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n"));
    renderPanel();
    const row = await screen.findByRole("button", { name: "文本冲突 docs/b.md" });
    await fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    const menu = await screen.findByRole("menu", { name: "b.md 的操作" });
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "用默认程序打开" }));
    expect(openPath).toHaveBeenCalledWith("/repo", "docs/b.md");
    await fireEvent.contextMenu(row);
    const again = await screen.findByRole("menu");
    await fireEvent.click(within(again).getByRole("menuitem", { name: revealLabel() }));
    expect(revealPath).toHaveBeenCalledWith("/repo", "docs/b.md");
  });

  it("完成页只给结论与下一步：合并提交、带入数量、推送状态；领先上游时可直接推送", async () => {
    mergeSession.mockResolvedValueOnce(session());
    mergeSession.mockResolvedValue(session({ operation: "none", canAbort: false, canContinue: false }));
    completeMerge.mockResolvedValue({ operation: "merge", oid: "d".repeat(40), generation: 7, summary: "已完成。", files: ["src/a.txt"], snapshot: opened.snapshot });
    const onPush = vi.fn();
    const onOpenHistory = vi.fn();
    const onClose = vi.fn();
    renderPanel({ onPush, onOpenHistory, onClose });
    await fireEvent.input(await screen.findByRole("textbox", { name: "合并说明" }), { target: { value: "Merge feature" } });
    await fireEvent.click(screen.getByRole("button", { name: "完成合并" }));
    expect(await screen.findByText("已把 feature 合并到 main")).toBeTruthy();
    const facts = screen.getByLabelText("本次合并概览");
    expect(facts.textContent).toContain("ddddddd");
    expect(facts.textContent).toContain("1 个文件");
    expect(facts.textContent).toContain("尚未推送 · 领先 origin/main 1 个提交");
    // 没有差异浏览。
    expect(screen.queryByRole("tab")).toBeNull();
    expect(document.querySelector(".merge-review")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "推送" }));
    expect(onPush).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole("button", { name: "查看提交历史" }));
    expect(onOpenHistory).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("推送后快照与上游一致：完成页改说已推送，不再给推送按钮", async () => {
    mergeSession.mockResolvedValueOnce(session());
    mergeSession.mockResolvedValue(session({ operation: "none", canAbort: false, canContinue: false }));
    completeMerge.mockResolvedValue({ operation: "merge", oid: "d".repeat(40), generation: 7, summary: "已完成。", files: [], snapshot: opened.snapshot });
    const props = { opened, disabled: false, nextId: () => 9, onSnapshot: vi.fn(), onGeneration: vi.fn(), onFailure: vi.fn(), onNotice: vi.fn(), onOpenStash: vi.fn(), onPush: vi.fn() };
    const view = render(MergePanel, props);
    await fireEvent.input(await screen.findByRole("textbox", { name: "合并说明" }), { target: { value: "Merge feature" } });
    await fireEvent.click(screen.getByRole("button", { name: "完成合并" }));
    expect(await screen.findByRole("button", { name: "推送" })).toBeTruthy();
    await view.rerender({ ...props, opened: { ...opened, snapshot: { ...opened.snapshot, branch: { ...branch, ahead: 0 } } } });
    await vi.waitFor(() => expect(screen.getByLabelText("本次合并概览").textContent).toContain("已推送 · 与 origin/main 一致"));
    expect(screen.queryByRole("button", { name: "推送" })).toBeNull();
  });

  it("R2 快进条件下也可切换 --no-ff 与 Squash，选择 --no-ff 可编辑合并说明并执行非快进合并", async () => {
    startMerge.mockReset();
    completeMerge.mockReset();
    mergeSession.mockResolvedValue(session({ operation: "none", canAbort: false, canContinue: false }));
    branchState.mockResolvedValue({
      generation: 4,
      branches: [
        { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
        { name: "feature", remote: false, current: false, upstream: null, worktree: null },
      ],
      snapshot: opened.snapshot,
    });
    mergePreview.mockResolvedValue({
      generation: 4,
      source: "feature",
      target: "main",
      targetIsCurrent: true,
      canStart: true,
      blocker: null,
      fastForward: true,
      conflictCheck: "clean",
      incoming: 2,
      outgoing: 0,
      commits: [{ oid: "1".repeat(40), summary: "feat: one", authorName: "A", authoredAt: 1 }],
      commitsTruncated: false,
      files: [{ path: "src/a.ts", status: "modified", additions: 1, deletions: 0 }],
      filesTotal: 1,
      filesTruncated: false,
      conflictPaths: [],
      localPaths: [],
      note: "可以直接快进。",
      defaultMessage: "Merge branch 'feature' into main",
    });
    startMerge.mockResolvedValue(
      session({
        generation: 5,
        operation: "merge",
        unresolved: 0,
        conflicts: [],
        snapshot: opened.snapshot,
      }),
    );
    completeMerge.mockResolvedValue({
      operation: "merge",
      oid: "e".repeat(40),
      generation: 6,
      summary: "已完成非快进合并。",
      files: ["src/a.ts"],
      snapshot: opened.snapshot,
    });

    renderPanel({ initialSource: "feature" });
    await vi.waitFor(() => expect(document.querySelector('[data-merge-mode="merge"]')).toBeTruthy());

    const noFfRadio = document.querySelector<HTMLButtonElement>('[data-merge-mode="merge"]')!;
    const squashRadio = document.querySelector<HTMLButtonElement>('[data-merge-mode="squash"]')!;
    expect(noFfRadio).toBeTruthy();
    expect(squashRadio).toBeTruthy();

    await fireEvent.click(noFfRadio);
    await fireEvent.click(await screen.findByRole("button", { name: "编辑合并说明" }));
    const msgInput = await screen.findByRole("textbox", { name: "合并说明" });
    await fireEvent.input(msgInput, { target: { value: "Merge feature with --no-ff" } });
    const startBtn = screen.getByRole("button", { name: "强制创建合并提交" });
    expect(startBtn.textContent).not.toContain("--no-ff");
    expect(startBtn.getAttribute("title")).toContain("--no-ff");
    await fireEvent.click(startBtn);

    await vi.waitFor(() =>
      expect(startMerge).toHaveBeenCalledWith("/repo", "feature", null, "merge", 4, 9),
    );
    await vi.waitFor(() =>
      expect(completeMerge).toHaveBeenCalledWith("/repo", "Merge feature with --no-ff", 5, 9),
    );
  });

  it("R2 压缩合并（Squash）无冲突时回调 onSquashDone；冲突会话支持全部解决后前往改动视图提交", async () => {
    startMerge.mockReset();
    abortMerge.mockReset();
    mergeSession.mockResolvedValueOnce(session({ operation: "none", canAbort: false, canContinue: false }));
    branchState.mockResolvedValue({
      generation: 4,
      branches: [
        { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
        { name: "feature", remote: false, current: false, upstream: null, worktree: null },
      ],
      snapshot: opened.snapshot,
    });
    mergePreview.mockResolvedValue({
      generation: 4,
      source: "feature",
      target: "main",
      targetIsCurrent: true,
      canStart: true,
      blocker: null,
      fastForward: false,
      conflictCheck: "clean",
      incoming: 2,
      outgoing: 1,
      commits: [{ oid: "1".repeat(40), summary: "feat: squash me", authorName: "A", authoredAt: 1 }],
      commitsTruncated: false,
      files: [{ path: "src/a.ts", status: "modified", additions: 1, deletions: 0 }],
      filesTotal: 1,
      filesTruncated: false,
      conflictPaths: [],
      localPaths: [],
      note: "两条分支已分叉，可以合并。",
      defaultMessage: "Merge branch 'feature' into main",
    });
    startMerge.mockResolvedValue(
      session({
        generation: 5,
        operation: "none",
        canAbort: false,
        canContinue: false,
        squashed: true,
        squashMessage: "Squashed commit of the following:\n\nfeat: squash me",
        conflicts: [],
        unresolved: 0,
        snapshot: opened.snapshot,
      }),
    );
    const onSquashDone = vi.fn();
    renderPanel({ initialSource: "feature", onSquashDone });

    await vi.waitFor(() => expect(document.querySelector('[data-merge-mode="squash"]')).toBeTruthy());
    await fireEvent.click(document.querySelector('[data-merge-mode="squash"]')!);
    await fireEvent.click(screen.getByRole("button", { name: /压缩合并/ }));

    await vi.waitFor(() =>
      expect(startMerge).toHaveBeenCalledWith("/repo", "feature", null, "squash", 4, 9),
    );
    expect(onSquashDone).toHaveBeenCalledWith("Squashed commit of the following:\n\nfeat: squash me");

    // 渲染已解决全部冲突的 squash 会话，支持前往改动视图提交。
    document.body.innerHTML = "";
    mergeSession.mockResolvedValue(session({ operation: "squash", unresolved: 0, conflicts: [] }));
    const onSquashDone2 = vi.fn();
    renderPanel({ onSquashDone: onSquashDone2 });
    const gotoBtn = await screen.findByRole("button", { name: /前往改动视图提交/ });
    await fireEvent.click(gotoBtn);
    expect(onSquashDone2).toHaveBeenCalledTimes(1);
  });

  it("opened.generation 领先于旧 session 时，右键整份采用使用最新代次，且 stale 不会永久卡死在旧代次", async () => {
    mergeSession.mockResolvedValueOnce(session({ generation: 4, unresolved: 2, conflicts: twoConflicts().conflicts }));
    // 模拟宿主代次升到 5 后首次重读失败，随后重试读到 5。
    mergeSession
      .mockRejectedValueOnce({ code: "stale", message: "过期", generation: 5 })
      .mockResolvedValue(session({ generation: 5, unresolved: 2, conflicts: twoConflicts().conflicts }));
    conflictView.mockImplementation(async (_repo: string, path: string, gen: number) => ({
      ...viewOf(path, "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n"),
      generation: gen,
    }));
    resolveConflict
      .mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化", generation: 5 })
      .mockResolvedValueOnce(session({ generation: 6, unresolved: 1, conflicts: [{ path: "src/a.txt", kind: "text", summary: "文本" }] }));

    const baseProps = {
      opened,
      disabled: false,
      nextId: () => 9,
      onSnapshot: vi.fn(),
      onGeneration: vi.fn(),
      onFailure: vi.fn(),
      onNotice: vi.fn(),
      onOpenStash: vi.fn(),
    };
    const mounted = render(MergePanel, baseProps);
    const row = await screen.findByRole("button", { name: "文本冲突 docs/b.md" });
    await vi.waitFor(() => expect(conflictView).toHaveBeenCalledTimes(1));

    // 宿主 generation 推进到 5，而首轮 resolveConflict 报 stale(generation=5)：
    // 面板必须触发会话重读，且第二次点击带上最新 generation=5 成功写入。
    await mounted.rerender({ ...baseProps, opened: { ...opened, generation: 5 } });
    await fireEvent.contextMenu(row);
    await fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "整个文件采用来源（feature）" }));
    await fireEvent.click(await screen.findByRole("button", { name: "采用来源并标记" }));
    await vi.waitFor(() => expect(resolveConflict).toHaveBeenCalledWith("/repo", "docs/b.md", "theirs", null, 5, 9));
    expect(await screen.findByText(/仓库刚刚有变化，这次没有执行任何操作/)).toBeTruthy();

    await fireEvent.contextMenu(row);
    await fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "整个文件采用来源（feature）" }));
    await fireEvent.click(await screen.findByRole("button", { name: "采用来源并标记" }));
    await vi.waitFor(() => expect(resolveConflict).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(baseProps.onNotice).toHaveBeenCalledWith("docs/b.md 已标记为已解决。"));
  });

  it("整份采用写入成功后，跟随读取下一个冲突文件遇到 stale 自动重试，不误报「这次没有执行任何操作」", async () => {
    mergeSession.mockResolvedValue(twoConflicts());
    conflictView
      .mockResolvedValueOnce(viewOf("src/a.txt", "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n"))
      .mockRejectedValueOnce({ code: "stale", message: "过期", generation: 6 })
      .mockResolvedValueOnce({ ...viewOf("docs/b.md", "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feature\n"), generation: 6 });
    resolveConflict.mockResolvedValue(
      session({ generation: 5, unresolved: 1, conflicts: [{ path: "docs/b.md", kind: "text", summary: "文本" }] }),
    );

    const props = renderPanel();
    const row = await screen.findByRole("button", { name: "文本冲突 src/a.txt" });
    await vi.waitFor(() => expect(conflictView).toHaveBeenCalledWith("/repo", "src/a.txt", 4, 9));

    await fireEvent.contextMenu(row);
    await fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "整个文件采用来源（feature）" }));
    await fireEvent.click(await screen.findByRole("button", { name: "采用来源并标记" }));
    await vi.waitFor(() => expect(conflictView).toHaveBeenCalledWith("/repo", "docs/b.md", 6, 9));
    await vi.waitFor(() => expect(props.onNotice).toHaveBeenCalledWith("src/a.txt 已标记为已解决，已打开下一个冲突文件。"));
    expect(screen.queryByText(/这次没有执行任何操作/)).toBeNull();
  });
});
