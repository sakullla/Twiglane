/**
 * 任务净差异（cliora 审查）：范围上下文、净文件队列、只读净差异与失败恢复。
 *
 * 组件级用例直接渲染审查工作台。外壳与 Cliora 深链接由 review-workbench.spec.ts 覆盖。
 * 真实 Git 的净差异语义由 Rust 侧夹具覆盖（src-tauri/src/git/task.rs）。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BranchInfo,
  DiffLine,
  DiffResponse,
  OpenedRepository,
  StatusSnapshot,
  TaskFileChange,
  TaskReview as TaskSnapshot,
} from "../src/lib/types";

const WORKTREE = "C:/work/demo";
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);

const branch: BranchInfo = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: HEAD,
  upstream: "origin/main",
  ahead: 1,
  behind: 0,
  liveRemoteChecked: false,
  remoteCheckedAtMs: 0,
  remoteCheckStale: false,
};

const snapshot: StatusSnapshot = {
  generation: 4,
  branch,
  files: [
    {
      path: "src/app.ts",
      originalPath: null,
      staged: "none",
      unstaged: "modified",
      untracked: true,
      unmerged: false,
    },
  ],
};

const opened: OpenedRepository = {
  summary: { name: "demo", path: WORKTREE },
  generation: 4,
  snapshot,
  draft: "",
  watchDegraded: false,
};

function taskFile(path: string, status: string, extra: Partial<TaskFileChange> = {}): TaskFileChange {
  return {
    path,
    originalPath: null,
    status,
    additions: 4,
    deletions: 1,
    binary: false,
    oldSize: null,
    newSize: null,
    untracked: false,
    unmerged: false,
    ...extra,
  };
}

function taskFixture(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    generation: 4,
    worktree: WORKTREE,
    baselineRef: "main~2",
    baselineOid: BASE,
    headOid: HEAD,
    branch,
    commits: [],
    commitCount: 2,
    commitsTruncated: true,
    files: [
      taskFile("src/app.ts", "modified"),
      taskFile("src/b-gone.md", "deleted", { additions: 0, deletions: 7 }),
      taskFile("src/fresh.ts", "added", { untracked: true, additions: 5, deletions: 0 }),
    ],
    filesTotal: 3,
    filesTruncated: false,
    additions: 9,
    deletions: 8,
    dirty: true,
    untrackedFiles: 1,
    conflicted: false,
    empty: false,
    rangeVersion: "range-1",
    message: "读取成功：起点之后 2 个提交，最终净改动 3 个文件。",
    ...overrides,
  };
}

function diffFor(path: string): DiffResponse {
  const lines: DiffLine[] = Array.from({ length: 6 }, (_, index) => ({
    kind: index === 2 ? "add" : "context",
    text: index === 2 ? "+任务净改动" : ` line-${index}`,
    oldNo: index + 1,
    newNo: index + 1,
    hunkIndex: 0,
  }));
  return {
    generation: 4,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "新增 1 行。",
    additions: 1,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,6 +1,6 @@", complete: true, stageable: true, startLine: 0, lineCount: 6 }],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

const mocks = vi.hoisted(() => {
  const created = new Map<string, ReturnType<typeof vi.fn>>();
  const api = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (_target, name) => {
      if (typeof name !== "string") return undefined;
      if (!created.has(name)) created.set(name, vi.fn());
      return created.get(name)!;
    },
  });
  return { api, created };
});

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
}));

import TaskReview from "../src/lib/components/review/ReviewWorkbench.svelte";
import ReviewCompletionBar from "../src/lib/components/review/ReviewCompletionBar.svelte";
import { reviewCompletion } from "../src/lib/review-completion";
import type { ReviewComment } from "../src/lib/review-comments.svelte";

function resetMocks() {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.api.taskReview.mockResolvedValue(taskFixture());
  mocks.api.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, relative: string) => diffFor(relative));
}

beforeEach(resetMocks);
afterEach(cleanup);

function reviewProps(overrides: Record<string, unknown> = {}) {
  return {
    opened,
    active: true,
    request: { baseline: "main~2", origin: "cliora" as const, nonce: 1 },
    nextId: () => 7,
    fullFile: false,
    onFullFile: vi.fn(),
    onGeneration: vi.fn(),
    onNotice: vi.fn(),
    onFailure: vi.fn(),
    onFileHistory: vi.fn(),
    onSummary: vi.fn(),
    onFileNav: vi.fn(),
    onHunkNav: vi.fn(),
    reviewed: new Set<string>(),
    reviewBusy: null,
    reviewNote: null,
    onToggleReview: vi.fn(),
    onSnapshot: vi.fn(),
    onSelection: vi.fn(),
    onReviewNav: vi.fn(),
    ...overrides,
  };
}

describe("任务审阅组件", () => {
  it("目录和差异之间的分隔条可以拖动或用方向键调整，宽度记在本机", async () => {
    globalThis.localStorage?.removeItem("twiglane.taskFilesWidth");
    render(TaskReview, { props: reviewProps() });
    const handle = await screen.findByRole("separator", { name: "调整任务文件栏宽度" });
    const split = () => document.querySelector<HTMLElement>(".task-split")!;
    expect(split().style.getPropertyValue("--task-files")).toBe("300px");
    await fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(split().style.getPropertyValue("--task-files")).toBe("316px");
    expect(globalThis.localStorage?.getItem("twiglane.taskFilesWidth")).toBe("316");
    await fireEvent.pointerDown(handle, { clientX: 400, pointerId: 1 });
    await fireEvent.pointerMove(handle, { clientX: 340, pointerId: 1 });
    await fireEvent.pointerUp(handle, { clientX: 340, pointerId: 1 });
    expect(split().style.getPropertyValue("--task-files")).toBe("256px");
    expect(globalThis.localStorage?.getItem("twiglane.taskFilesWidth")).toBe("256");
    globalThis.localStorage?.removeItem("twiglane.taskFilesWidth");
  });
  it("连续阅读里分页不重复读取或跳过页，反复点击只保留一个分页请求", async () => {
    const pending: Array<() => void> = [];
    mocks.api.taskReview.mockResolvedValue(taskFixture({ files: [taskFile("src/app.ts", "modified")], filesTotal: 1 }));
    mocks.api.loadTaskDiff.mockImplementation((_worktree: string, _base: string, _head: string, path: string, _generation: number, _id: number, _original: string | null, offset: number) => {
      const page = { ...diffFor(path), offset, totalLines: 18 };
      return offset === 0 ? Promise.resolve(page) : new Promise((resolve) => pending.push(() => resolve(page)));
    });
    render(TaskReview, { props: reviewProps() });
    let more = await screen.findByRole("button", { name: "继续加载" });
    await fireEvent.click(more);
    await fireEvent.click(more);
    expect(mocks.api.loadTaskDiff).toHaveBeenCalledTimes(2);
    pending[0]();
    await waitFor(() => expect(document.body.textContent).toContain("已显示 12 / 18 行"));
    more = screen.getByRole("button", { name: "继续加载" });
    await fireEvent.click(more);
    expect(mocks.api.loadTaskDiff.mock.calls.map((call) => call[7])).toEqual([0, 6, 12]);
    pending[1]();
    await waitFor(() => expect(screen.queryByRole("button", { name: "继续加载" })).toBeNull());
  });
  it("连续阅读同时在途的差异读取有上限，读完一块再读下一块", async () => {
    const finishes: Array<() => void> = [];
    mocks.api.taskReview.mockResolvedValue(
      taskFixture({ files: ["a", "b", "c", "d", "e"].map((name) => taskFile(`src/${name}.ts`, "modified")), filesTotal: 5 }),
    );
    mocks.api.loadTaskDiff.mockImplementation((_worktree: string, _base: string, _head: string, path: string) =>
      new Promise((resolve) => finishes.push(() => resolve(diffFor(path)))),
    );
    render(TaskReview, { props: reviewProps() });
    await screen.findByRole("listbox", { name: "任务文件" });
    await waitFor(() => expect(mocks.api.loadTaskDiff).toHaveBeenCalledTimes(3));
    await tick();
    expect(mocks.api.loadTaskDiff).toHaveBeenCalledTimes(3);
    finishes[0]();
    await waitFor(() => expect(mocks.api.loadTaskDiff.mock.calls.length).toBeGreaterThan(3));
    for (const name of ["stageFiles", "commitChanges"]) expect(mocks.created.get(name)?.mock.calls.length ?? 0, name).toBe(0);
  });
  it("隐藏详情保留目录、释放差异并丢弃迟到结果，返回时重读", async () => {
    let finish!: (value: DiffResponse) => void;
    mocks.api.loadTaskDiff.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const { rerender } = render(TaskReview, { props: reviewProps() });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    await waitFor(() => expect(mocks.api.loadTaskDiff).toHaveBeenCalled());
    const path = mocks.api.loadTaskDiff.mock.calls[0][3];
    await rerender(reviewProps({ visible: false }));
    expect(document.querySelector<HTMLElement>(".task-detail")!.style.display).toBe("none");
    expect(list.isConnected).toBe(true);
    finish(diffFor(path));
    await tick();
    expect(document.querySelectorAll("[data-diff-row]")).toHaveLength(0);
    const before = mocks.api.loadTaskDiff.mock.calls.length;
    await rerender(reviewProps({ visible: true }));
    expect(await screen.findByRole("listbox", { name: "任务文件" })).toBe(list);
    await waitFor(() => expect(mocks.api.loadTaskDiff.mock.calls.length).toBeGreaterThan(before));
    expect(mocks.api.loadTaskDiff.mock.calls.slice(before).map((call) => call[3])).toContain(path);
    expect(mocks.api.taskReview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    await rerender(reviewProps({ visible: false }));
    expect(document.querySelectorAll("[data-diff-row]")).toHaveLength(0);
  });
  it("离开视图后迟到的任务列表不再触发差异读取", async () => {
    let finish!: (value: TaskSnapshot) => void;
    mocks.api.taskReview.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const { rerender } = render(TaskReview, { props: reviewProps() });
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledTimes(1));
    await rerender(reviewProps({ active: false }));
    finish(taskFixture());
    await tick();
    expect(mocks.api.loadTaskDiff).not.toHaveBeenCalled();
    await rerender(reviewProps({ active: true }));
    await waitFor(() => expect(mocks.api.loadTaskDiff).toHaveBeenCalled());
  });

  it("起点解析后头部一行给出行数与进度，范围细节在详情里，按范围读取只读净差异", async () => {
    const onSummary = vi.fn();
    render(TaskReview, { props: reviewProps({ onSummary }) });
    expect(onSummary).toHaveBeenCalledWith(expect.objectContaining({ state: "reading", baseline: "main~2" }));
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledWith(WORKTREE, "main~2", 4, expect.any(Number)));
    const head = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(".review-head");
      expect(found?.textContent).toContain("已看 0/3");
      return found!;
    });
    expect(head.textContent).toContain("+9");
    expect(head.textContent).toContain("−8");
    expect(within(head).getByLabelText("已看 0 个，共 3 个任务文件")).toBeTruthy();
    // OID、提交数、未跟踪数与只读说明收进详情，不在主行上。
    expect(head.textContent).not.toContain(BASE.slice(0, 7));
    expect(head.textContent).not.toContain("2 个");
    await fireEvent.click(within(head).getByRole("button", { name: "详情" }));
    const details = await screen.findByRole("dialog", { name: "任务范围详情" });
    expect(details.textContent).toContain(BASE);
    expect(details.textContent).toContain(HEAD);
    expect(details.textContent).toContain("main");
    expect(details.textContent).toContain("2 个");
    expect(details.textContent).toContain("未提交改动");
    expect(details.textContent).toContain("未跟踪 1 个");
    expect(details.textContent).toContain("只读");
    expect(screen.getByRole("heading", { name: "任务净差异" })).toBeTruthy();
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    expect(within(list).queryByRole("button", { name: /暂存/ })).toBeNull();
    expect(onSummary).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "ready", files: 3, additions: 9, deletions: 8, commits: 2, dirty: true, baseline: BASE.slice(0, 7) }),
    );

    await waitFor(() => expect(mocks.api.loadTaskDiff).toHaveBeenCalled());
    expect(mocks.api.loadTaskDiff.mock.calls[0].slice(0, 4)).toEqual([WORKTREE, BASE, HEAD, "src/app.ts"]);
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    const toolbar = document.querySelector(".multi-stack .diff-toolbar")!;
    expect(toolbar.querySelector('[aria-label^="暂存"]')).toBeNull();
    expect(toolbar.querySelector('[aria-label^="放弃"]')).toBeNull();
    for (const name of ["stageFiles", "unstageFiles", "stageHunks", "stageLines", "commitChanges", "switchBranch"]) {
      expect(mocks.api[name], name).not.toHaveBeenCalled();
    }
  });
  it("空任务只在完整读取成功后出现", async () => {
    mocks.api.taskReview.mockResolvedValue(
      taskFixture({ files: [], filesTotal: 0, additions: 0, deletions: 0, empty: true, dirty: false, untrackedFiles: 0, commitCount: 0, commits: [], message: "读取成功：起点之后没有提交，也没有未提交改动。" }),
    );
    render(TaskReview, { props: reviewProps() });
    await screen.findByText("这个任务没有净改动");
    expect(screen.queryByText("读取任务范围失败")).toBeNull();
    expect(document.querySelector(".file-list")).toBeNull();
    expect(mocks.api.loadTaskDiff).not.toHaveBeenCalled();
    // 左栏空白要自己说明原因，不能让人以为目录加载坏了。
    expect(document.querySelector(".review-side-note")?.textContent).toContain("没有净改动");
  });

  it("读取失败与没有起点时头部不再挂「正在读取…」，左栏自己说明为什么空", async () => {
    mocks.api.taskReview.mockRejectedValue({ code: "io", message: "磁盘忙" });
    const { rerender } = render(TaskReview, { props: reviewProps() });
    await screen.findByText("读取任务范围失败");
    const head = () => document.querySelector(".review-head")?.textContent ?? "";
    expect(head(), "正文已经给出失败结论，头部不能再自相矛盾").not.toContain("正在读取");
    expect(document.querySelector(".review-side-note")?.textContent).toContain("任务范围没有读到");
    expect(screen.queryByRole("listbox", { name: "任务文件" })).toBeNull();

    // 没有起点：同样只有结论，没有「正在读取」。
    await rerender(reviewProps({ request: null }));
    await screen.findByText("没有任务范围");
    expect(head()).not.toContain("正在读取");
    expect(document.querySelector(".review-side-note")?.textContent).toContain("没有任务范围");
  });

  it("目录行支持菜单键 / Shift+F10 打开当前行的操作菜单", async () => {
    const onFileHistory = vi.fn();
    const onCopyPaths = vi.fn();
    render(TaskReview, { props: reviewProps({ onFileHistory, onCopyPaths }) });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    const currentPath = () => document.querySelector('.review-outline-row[aria-selected="true"]')?.getAttribute("data-path") ?? null;
    await waitFor(() => expect(currentPath()).toBeTruthy());

    await fireEvent.keyDown(list, { key: "F10", shiftKey: true });
    const menu = await screen.findByRole("menu", { name: /的操作$/ });
    // 打开的是当前行的菜单，不是随便哪一行。
    const target = menu.getAttribute("aria-label")!.replace(/ 的操作$/, "");
    expect(target).toBe(currentPath());
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "查看文件历史" }));
    expect(onFileHistory).toHaveBeenCalledWith(target);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // 菜单键走同一条路径。
    await fireEvent.keyDown(list, { key: "ContextMenu" });
    const again = await screen.findByRole("menu", { name: /的操作$/ });
    await fireEvent.click(within(again).getByRole("menuitem", { name: "复制" }));
    await fireEvent.click(within(await screen.findByRole("menu", { name: "复制" })).getByRole("menuitem", { name: "相对路径" }));
    expect(onCopyPaths).toHaveBeenCalledWith([target]);
  });

  it("范围失效时撤下结果并给出重新读取，不提供重选起点", async () => {
    const onSummary = vi.fn();
    const { rerender } = render(TaskReview, { props: reviewProps({ onSummary }) });
    await screen.findByRole("listbox", { name: "任务文件" });
    mocks.api.taskReview.mockRejectedValue({ code: "task_head_changed", message: "当前 HEAD 已经不是这个任务快照的 HEAD。" });
    await rerender(reviewProps({ onSummary, request: { baseline: "main~2", origin: "cliora" as const, nonce: 2 } }));
    await screen.findByText("任务范围已失效");
    // 旧结果被撤下：不能继续当成当前任务。
    expect(document.querySelector(".file-list")).toBeNull();
    expect(screen.queryByRole("listbox", { name: "任务文件" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重选起点" })).toBeNull();
    expect(onSummary).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed" }));
    let resolveReload!: (value: TaskSnapshot) => void;
    mocks.api.taskReview.mockImplementationOnce(() => new Promise<TaskSnapshot>((resolve) => { resolveReload = resolve; }));
    await fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    const retrying = await screen.findByRole("button", { name: "正在重新读取…" });
    expect((retrying as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector(".review-head")?.textContent).toContain("正在重新读取…");
    resolveReload(taskFixture());
    await screen.findByRole("listbox", { name: "任务文件" });
  });

  it("旧响应不覆盖新选择", async () => {
    let finishFirst!: (value: TaskSnapshot) => void;
    let finishSecond!: (value: TaskSnapshot) => void;
    mocks.api.taskReview
      .mockImplementationOnce(() => new Promise<TaskSnapshot>((resolve) => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<TaskSnapshot>((resolve) => { finishSecond = resolve; }));
    const { rerender } = render(TaskReview, { props: reviewProps() });
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledTimes(1));
    await rerender(reviewProps({ request: { baseline: "feature/task", origin: "cliora" as const, nonce: 2 } }));
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledTimes(2));
    finishSecond(taskFixture({ baselineRef: "feature/task", additions: 55, message: "第二个选择" }));
    const head = () => document.querySelector(".review-head")?.textContent ?? "";
    await waitFor(() => expect(head()).toContain("+55"));
    finishFirst(taskFixture({ baselineRef: "main~2", additions: 11 }));
    await tick();
    expect(head(), "迟到的第一份结果不能盖掉新选择").toContain("+55");
    expect(head()).not.toContain("+11");
  });
  it("隐藏的任务视图不读取，回到任务页才按最新状态读取", async () => {
    const { rerender } = render(TaskReview, { props: reviewProps({ active: false }) });
    await tick();
    expect(mocks.api.taskReview).not.toHaveBeenCalled();
    await rerender(reviewProps({ active: true }));
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledTimes(1));
    await rerender(reviewProps({ active: false }));
    await tick();
    expect(mocks.api.taskReview).toHaveBeenCalledTimes(1);
    // 回到任务页：重读一次，而不是拿旧结果当最新状态。
    await rerender(reviewProps({ active: true }));
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledTimes(2));
  });

  it("固定起点在仓库快照未变时复用任务队列，显式刷新后重新读取", async () => {
    const props = reviewProps({ request: { baseline: BASE, origin: "cliora", nonce: 1 } });
    const { rerender } = render(TaskReview, { props });
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    await rerender({ ...props, active: false });
    expect(document.querySelectorAll("[data-diff-row]")).toHaveLength(0);
    const before = mocks.api.loadTaskDiff.mock.calls.length;
    await rerender(props);
    await waitFor(() => expect(mocks.api.loadTaskDiff.mock.calls.length).toBeGreaterThan(before));
    expect(mocks.api.taskReview).toHaveBeenCalledTimes(1);

    await rerender({ ...props, active: false });
    await rerender({ ...props, opened: { ...opened, snapshot: { ...opened.snapshot } } });
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledTimes(2));
  });
  it("审查被阻止时释放旧任务并忽略在途差异", async () => {
    let finish!: (value: DiffResponse) => void;
    mocks.api.loadTaskDiff.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const props = reviewProps();
    const { rerender } = render(TaskReview, { props });
    await screen.findByRole("listbox", { name: "任务文件" });
    await waitFor(() => expect(mocks.api.loadTaskDiff).toHaveBeenCalled());
    const path = mocks.api.loadTaskDiff.mock.calls[0][3];
    await rerender({ ...props, block: { kind: "source-expired", title: "来源失效", message: "请重新发起" } });
    finish(diffFor(path));
    await screen.findByText("来源失效");
    expect(screen.queryByRole("listbox", { name: "任务文件" })).toBeNull();
    expect(document.querySelectorAll("[data-diff-row]")).toHaveLength(0);
    expect(props.onSnapshot).toHaveBeenLastCalledWith(null);
  });

  it("全部任务文件连续排列：工具条与文件头不给暂存、放弃或按块/行暂存入口", async () => {
    render(TaskReview, { props: reviewProps() });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    expect(within(list).getAllByRole("option").length).toBe(3);
    await waitFor(() => expect(document.querySelectorAll(".multi-file").length).toBe(3));
    await waitFor(() => {
      const paths = mocks.api.loadTaskDiff.mock.calls.map((call) => call[3]);
      expect(new Set(paths).size).toBe(3);
    });
    const stack = document.querySelector<HTMLElement>(".multi-stack")!;
    const toolbar = stack.querySelector(".diff-toolbar")!;
    expect(toolbar.querySelector('[aria-label^="暂存 "]')).toBeNull();
    expect(toolbar.querySelector('[aria-label^="放弃 "]')).toBeNull();
    expect(toolbar.textContent).toContain("全部任务文件");
    expect(within(stack).queryByRole("button", { name: /按块\/行暂存|标记.*已审阅|退出多选|回到单文件/ })).toBeNull();
    // 每个文件头一个「已看」勾选。
    expect(within(stack).getAllByRole("checkbox", { name: /^已看 / }).length).toBe(3);
  });
  it("目录右键只有阅读类动作：文件历史、逐行追溯、复制路径、在文件管理器中显示", async () => {
    const onFileHistory = vi.fn();
    const onCopyPaths = vi.fn();
    const onBlameFile = vi.fn();
    const onReveal = vi.fn();
    render(TaskReview, { props: reviewProps({ onFileHistory, onCopyPaths, onBlameFile, onReveal, revealLabel: "在访达中显示" }) });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    const row = list.querySelector<HTMLElement>('[data-path="src/app.ts"]')!;
    await fireEvent.contextMenu(row, { clientX: 80, clientY: 100 });
    const menu = await screen.findByRole("menu", { name: "src/app.ts 的操作" });
    expect(within(menu).queryByRole("menuitem", { name: /已审阅|暂存|编辑/ })).toBeNull();
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "查看文件历史" }));
    expect(onFileHistory).toHaveBeenCalledWith("src/app.ts");
    await fireEvent.contextMenu(row);
    await fireEvent.click(screen.getByRole("menuitem", { name: "逐行追溯（Blame）" }));
    expect(onBlameFile).toHaveBeenCalledWith("src/app.ts");
    await fireEvent.contextMenu(row);
    await fireEvent.click(screen.getByRole("menuitem", { name: "复制" }));
    await fireEvent.click(within(await screen.findByRole("menu", { name: "复制" })).getByRole("menuitem", { name: "相对路径" }));
    expect(onCopyPaths).toHaveBeenCalledWith(["src/app.ts"]);
    await fireEvent.contextMenu(row);
    await fireEvent.click(screen.getByRole("menuitem", { name: "在访达中显示" }));
    expect(onReveal).toHaveBeenCalledWith("src/app.ts");
  });
  it("单个文件读取失败只在它的块里说明，并可按同一读取路径重试", async () => {
    mocks.api.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, relative: string) => {
      if (relative === "src/app.ts" && !failedOnce) {
        failedOnce = true;
        throw { code: "diff_failed", message: "无法读取这次任务的差异，未修改仓库。" };
      }
      return diffFor(relative);
    });
    let failedOnce = false;
    render(TaskReview, { props: reviewProps() });
    const block = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.multi-file[data-path="src/app.ts"]');
      expect(found?.textContent).toContain("差异没有读取完成");
      return found!;
    });
    expect(block.textContent).toContain("无法读取这次任务的差异，未修改仓库。");
    // 其他文件仍在目录与差异里：一个文件失败不会清空任务。
    expect(screen.getByRole("listbox", { name: "任务文件" })).toBeTruthy();
    await fireEvent.click(within(block).getByRole("button", { name: "重新读取" }));
    await waitFor(() => expect(block.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    expect(mocks.api.loadTaskDiff.mock.calls.filter((call) => call[3] === "src/app.ts")).toHaveLength(2);
  });
  it("二进制差异在它的块里给出改动前后的大小", async () => {
    mocks.api.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, relative: string) =>
      relative === "src/app.ts"
        ? { ...diffFor(relative), binary: true, oldSize: 11, newSize: 6, additions: 0, deletions: 0, summary: "二进制文件。", hunks: [], lines: [], totalLines: 0 }
        : diffFor(relative),
    );
    render(TaskReview, { props: reviewProps() });
    await screen.findByText("二进制文件有变动");
    const block = document.querySelector<HTMLElement>('.multi-file[data-path="src/app.ts"]')!;
    expect(block.textContent).toContain("11 B");
    expect(block.textContent).toContain("6 B");
  });
  it("截断的差异沿用同一条说明，不冒充完整结果", async () => {
    mocks.api.loadTaskDiff.mockResolvedValueOnce({
      ...diffFor("src/app.ts"),
      complete: false,
      truncated: true,
      summary: "差异超过预览上限，只显示前 6 行。",
    });
    render(TaskReview, { props: reviewProps() });
    await waitFor(() => expect(document.body.textContent).toContain("差异超过预览上限"));
  });

});
/* ------------------------------------------------------------------ *
 * T3：任务页的连续审阅队列、范围分离与真实写入入口。
 * 组件级用例只验自己的状态与回调；真实 Git 语义仍由 Rust 夹具覆盖。
 * ------------------------------------------------------------------ */
describe("任务审阅的队列与写入边界（T3）", () => {
  it("没有「换起点」、按块/行暂存、范围内提交、回到提交区或编辑入口：起点只来自 cliora 链接，审查只读", async () => {
    render(TaskReview, { props: reviewProps() });
    await screen.findByRole("listbox", { name: "任务文件" });
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    for (const name of [/换起点/, /更多审查操作/, /按块\/行暂存/, /范围内提交/, /个提交/, /回到提交区/, /编辑/]) {
      expect(screen.queryByRole("button", { name }), String(name)).toBeNull();
    }
  });
  it("工作区重建在目录行上说明：行数只统计重建后的内容", async () => {
    mocks.api.taskReview.mockResolvedValue(
      taskFixture({
        files: [taskFile("src/fresh.ts", "added", { untracked: true, rebuilt: true, additions: 5, deletions: 0 })],
        filesTotal: 1,
        untrackedFiles: 1,
      }),
    );
    render(TaskReview, { props: reviewProps() });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    const tag = within(list).getByText("工作区重建");
    expect(tag.getAttribute("title")).toContain("行数只统计重建后的内容");
  });
  it("已看来自传入集合，撤销走 onToggleReview；没有 onMarkReviewed 时勾选也走它", async () => {
    const onToggleReview = vi.fn();
    const reviewed = new Set(["src/app.ts"]);
    render(TaskReview, { props: reviewProps({ reviewed, onToggleReview }) });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    expect(screen.getByLabelText("已看 1 个，共 3 个任务文件")).toBeTruthy();
    await fireEvent.click(within(list).getByRole("checkbox", { name: "已看 src/app.ts" }));
    expect(onToggleReview).toHaveBeenCalledWith("src/app.ts");
    await fireEvent.click(within(list).getByRole("checkbox", { name: "已看 src/fresh.ts" }));
    expect(onToggleReview).toHaveBeenCalledWith("src/fresh.ts");
  });
  it("未看导航与当前文件交给外壳：下一个未看只在未看文件里走", async () => {
    const onReviewNav = vi.fn();
    const onSelection = vi.fn();
    render(TaskReview, { props: reviewProps({ reviewed: new Set(["src/app.ts"]), onReviewNav, onSelection }) });
    await screen.findByRole("listbox", { name: "任务文件" });
    await waitFor(() => expect(onReviewNav).toHaveBeenCalled());
    const nav = onReviewNav.mock.calls.at(-1)?.[0];
    expect(nav).toMatchObject({ total: 3, remaining: 2 });
    await waitFor(() => expect(onSelection).toHaveBeenCalledWith("src/app.ts"));
    // 命令面板 / Alt+Shift+→ 读同一份状态。
    onReviewNav.mock.calls.at(-1)?.[0].onNext();
    await waitFor(() => expect(onSelection).toHaveBeenLastCalledWith("src/b-gone.md"));
  });
});
/* ------------------------------------------------------------------ *
 * T3：任务队列的键盘写入与隐藏语义。
 * 空格在这里只写真实索引；隐藏已审阅不改任务统计。
 * ------------------------------------------------------------------ */
describe("任务列表的键盘写入与隐藏（T3）", () => {
  it("搜索时未看导航只走可见文件，不跳到被过滤掉的行", async () => {
    const onSelection = vi.fn();
    const onReviewNav = vi.fn();
    render(TaskReview, { props: reviewProps({ onSelection, onReviewNav }) });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    await waitFor(() => expect(onSelection).toHaveBeenCalledWith("src/app.ts"));

    await fireEvent.input(screen.getByLabelText("搜索任务文件"), { target: { value: "gone" } });
    await waitFor(() => expect(list.querySelectorAll(".review-outline-row")).toHaveLength(1));
    // 未看导航与目录读同一份过滤后的有序行：总数只剩可见的那一个。
    await waitFor(() => expect(onReviewNav.mock.calls.at(-1)?.[0]).toMatchObject({ total: 1, remaining: 1 }));
    onReviewNav.mock.calls.at(-1)?.[0].onNext();
    await waitFor(() => expect(onSelection).toHaveBeenLastCalledWith("src/b-gone.md"));
  });
});

/* ------------------------------------------------------------------ *
 * 审查只读：编辑入口已删除，编辑在文件视图里做（改动视图的编辑入口不受影响）。
 * ------------------------------------------------------------------ */
describe("审查里没有编辑入口", () => {
  it("审查里没有编辑入口，净差异本身也没有保存入口：编辑在文件视图里做", async () => {
    render(TaskReview, { props: reviewProps({ onEditFile: vi.fn() }) });
    await screen.findByRole("listbox", { name: "任务文件" });
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: /编辑工作区文件|^编辑$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^保存/ })).toBeNull();
    await fireEvent.contextMenu(screen.getByRole("listbox", { name: "任务文件" }).querySelector<HTMLElement>('[data-path="src/app.ts"]')!);
    expect(screen.queryByRole("menuitem", { name: /编辑/ })).toBeNull();
    for (const name of ["repositoryEditSave", "repositoryEditSnapshot", "stageFiles", "commitChanges"]) {
      expect(mocks.created.get(name)?.mock.calls.length ?? 0, name).toBe(0);
    }
  });
});

describe("任务审阅的行意见（feedback-v1 准备侧）", () => {
  const anchorKeyValue = "src/app.ts|0|add||3";

  function comment(overrides: Partial<ReviewComment> = {}): ReviewComment {
    return {
      id: "11111111-1111-4111-8111-111111111111",
      anchor: {
        path: "src/app.ts",
        hunkIndex: 0,
        kind: "add",
        oldNo: null,
        newNo: 3,
        quote: "+任务净改动",
      },
      body: "这里要保留上一份结果，不要显示零改动。",
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    };
  }

  it("在差异行上加意见：行身份来自真实行号，正文非空才提交", async () => {
    const onAddComment = vi.fn();
    render(TaskReview, { props: reviewProps({ onAddComment }) });
    await screen.findByRole("listbox", { name: "任务文件" });
    const button = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>("[data-comment-line]");
      expect(found).toBeTruthy();
      return found!;
    });
    await fireEvent.click(button);
    const form = await screen.findByRole("form", { name: "给这一行添加意见" });
    const textarea = within(form).getByRole("textbox", { name: "意见正文" });
    await fireEvent.input(textarea, { target: { value: "这一行要在失败时保留上一份结果。" } });
    await fireEvent.click(within(form).getByRole("button", { name: "添加意见" }));
    expect(onAddComment).toHaveBeenCalledTimes(1);
    // 行身份来自真实差异行：路径、块号与这一行的行号一起交给意见状态层。
    const anchor = onAddComment.mock.calls[0][0] as { path: string; hunkIndex: number; kind: string; oldNo: number | null; newNo: number | null };
    expect(anchor).toMatchObject({ path: "src/app.ts", hunkIndex: 0 });
    expect(["add", "del", "context"]).toContain(anchor.kind);
    expect(anchor.oldNo !== null || anchor.newNo !== null).toBe(true);
    expect(onAddComment.mock.calls[0][1]).toBe("这一行要在失败时保留上一份结果。");
    // 提交后表单关闭，不写文件也不调用任何 Git 或原生命令。
    await waitFor(() => expect(screen.queryByRole("form", { name: "给这一行添加意见" })).toBeNull());
    expect(mocks.created.get("stageLines")?.mock.calls.length ?? 0).toBe(0);
  });

  it("评论此块：一次给整块写意见，锚点落在块内第一条改动行并带上行号区间", async () => {
    const onAddComment = vi.fn();
    // 真实差异的每块前面都有一条块标题行；按钮就挂在它上面。
    mocks.api.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, relative: string) => {
      const base = diffFor(relative);
      const header: DiffLine = { kind: "hunk", text: "@@ -1,6 +1,6 @@", oldNo: null, newNo: null, hunkIndex: 0 };
      return { ...base, lines: [header, ...base.lines], totalLines: base.lines.length + 1 };
    });
    render(TaskReview, { props: reviewProps({ onAddComment }) });
    await screen.findByRole("listbox", { name: "任务文件" });
    const button = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>("[data-hunk-comment]");
      expect(found).toBeTruthy();
      return found!;
    });
    await fireEvent.click(button);
    const form = await screen.findByRole("form", { name: "给这一块添加意见" });
    // 写意见时不顺手展开空的意见列表。
    expect(screen.queryByLabelText("意见列表")).toBeNull();
    const textarea = within(form).getByRole("textbox", { name: "意见正文" });
    await fireEvent.input(textarea, { target: { value: "这一块的失败分支要保留旧结果。" } });
    // Ctrl+Enter 直接加入批次。
    await fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onAddComment).toHaveBeenCalledTimes(1);
    const anchor = onAddComment.mock.calls[0][0] as { hunkIndex: number; kind: string; range?: { from: number; to: number } };
    expect(anchor.hunkIndex).toBe(0);
    expect(["add", "del"]).toContain(anchor.kind);
    expect(anchor.range).toBeTruthy();
    expect(anchor.range!.from).toBeLessThanOrEqual(anchor.range!.to);
    await waitFor(() => expect(screen.queryByRole("form", { name: "给这一块添加意见" })).toBeNull());
  });

  it("已存意见按文件分组成卡片，可查看、编辑、删除，逐卡预览送回内容（没有整批 <pre>）", async () => {
    const onEditComment = vi.fn();
    const onDeleteComment = vi.fn();
    const stored = comment();
    const { rerender } = render(TaskReview, {
      props: reviewProps({
        comments: [stored],
        commentKeys: new Set([anchorKeyValue]),
        onEditComment,
        onDeleteComment,
      }),
    });
    await screen.findByRole("listbox", { name: "任务文件" });
    await fireEvent.click(await screen.findByRole("button", { name: "查看意见列表" }));
    const panel = await screen.findByLabelText("意见列表");
    const group = within(panel).getByRole("region", { name: "src/app.ts 的意见" });
    const card = group.querySelector<HTMLElement>(`[data-comment-id="${stored.id}"]`)!;
    expect(card.querySelector(".task-comment-body")?.textContent).toBe("这里要保留上一份结果，不要显示零改动。");
    expect(card.textContent).toContain("新增第 3 行");
    // 整批 <pre> 预览已删除；送回内容改为逐卡折叠预览，与 feedback-v1 的 body 一致。
    expect(panel.querySelector("pre")).toBeNull();
    expect(within(panel).queryByLabelText("整批意见预览")).toBeNull();
    expect(card.querySelector("details.review-comment-sent summary")?.textContent).toBe("预览送回内容");

    await fireEvent.click(within(panel).getByRole("button", { name: "编辑" }));
    const editor = within(panel).getByRole("textbox", { name: "src/app.ts 的意见正文" });
    await fireEvent.input(editor, { target: { value: "保留上一份结果，并且说明为什么。" } });
    await fireEvent.click(within(panel).getByRole("button", { name: "保存意见" }));
    expect(onEditComment).toHaveBeenCalledWith(stored.id, "保留上一份结果，并且说明为什么。");

    await fireEvent.click(within(panel).getByRole("button", { name: "删除" }));
    expect(onDeleteComment).toHaveBeenCalledWith(stored.id);
    rerender(reviewProps({ comments: [], commentKeys: new Set() }));
    await waitFor(() => expect(document.body.textContent).toContain("还没有意见"));
  });

  it("只有写好的意见才允许准备送回，准备中禁用按钮并显示进行中", async () => {
    // 送回入口在审查工作台底部的完成栏：没有意见时不出现送回动作，主动作是返回 Cliora。
    const onFeedback = vi.fn();
    const base = {
      source: "local" as const,
      draftCount: 0,
      staleCount: 0,
      handoff: { state: "idle" as const },
      gitResult: { kind: "none" as const },
      worktree: { state: "clean" as const },
      returnState: { state: "idle" as const },
      writeLocked: false,
      canFeedback: true,
    };
    const { rerender } = render(ReviewCompletionBar, { props: { model: reviewCompletion({ ...base, commentCount: 0 }), onFeedback } });
    expect(screen.queryByRole("button", { name: /送回/ })).toBeNull();
    expect(screen.getByRole("button", { name: "返回 Cliora" })).toBeTruthy();

    await rerender({ model: reviewCompletion({ ...base, commentCount: 1 }), onFeedback });
    const ready = screen.getByRole("button", { name: "送回 1 条意见" }) as HTMLButtonElement;
    expect(ready.disabled).toBe(false);
    expect(ready.getAttribute("title")).toContain("先在 Cliora 确认");
    await fireEvent.click(ready);
    expect(onFeedback).toHaveBeenCalledTimes(1);

    await rerender({ model: reviewCompletion({ ...base, commentCount: 1, handoff: { state: "preparing" } }), onFeedback });
    const busy = screen.getByRole("button", { name: "正在准备…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    // 准备中两个动作都禁用：不会在交接未完成时再返回。
    expect((screen.getByRole("button", { name: "返回 Cliora" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(busy);
    expect(onFeedback).toHaveBeenCalledTimes(1);
  });

  it("失效说明与准备结果只作为说明展示，不会把旧意见当成当前范围的意见", async () => {
    render(TaskReview, {
      props: reviewProps({
        comments: [],
        commentKeys: new Set(),
        staleComments: [],
        commentNotice: "任务范围（起点、HEAD 或工作区）已经变化，这批意见不会自动对应到新行号。",
        onAddComment: vi.fn(),
      }),
    });
    await screen.findByRole("listbox", { name: "任务文件" });
    const notice = await screen.findByText(/不会自动对应到新行号/);
    expect(notice.closest("[role=status]")).toBeTruthy();
    // 没有意见也没有失效意见时不显示意见入口。
    expect(screen.queryByRole("button", { name: "查看意见列表" })).toBeNull();
  });

  it("意见为 0 但还有失效意见时，入口仍在且不显示 0", async () => {
    const anchor = { path: "src/fresh.ts", hunkIndex: 0, kind: "add", oldNo: null, newNo: 1, quote: "x" } as never;
    render(TaskReview, {
      props: reviewProps({
        comments: [],
        commentKeys: new Set(),
        staleComments: [{ reason: "工作区已变化", comments: [{ id: "c1", anchor, body: "旧意见" }] }] as never,
        onAddComment: vi.fn(),
      }),
    });
    const toggle = await screen.findByRole("button", { name: "查看意见列表" });
    expect(toggle.querySelector(".count")).toBeNull();
    await fireEvent.click(toggle);
    expect((await screen.findByLabelText("意见列表")).textContent).toContain("已失效 1 条");
  });
});

describe("审查目录的排序", () => {
  it("任务文件按目录再按文件名排序：平铺顺序与目录分组顺序一致", async () => {
    mocks.api.taskReview.mockResolvedValue(
      taskFixture({
        files: [
          taskFile("src/z.ts", "modified"),
          taskFile("src/lib/a.ts", "modified"),
          taskFile("README.md", "modified"),
          taskFile("src/b.ts", "modified"),
        ],
        filesTotal: 4,
      }),
    );
    render(TaskReview, { props: reviewProps() });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    await waitFor(() => expect(within(list).getAllByRole("option").length).toBe(4));
    expect(within(list).getAllByRole("option").map((row) => row.dataset.path)).toEqual([
      "README.md",
      "src/b.ts",
      "src/z.ts",
      "src/lib/a.ts",
    ]);
  });

  it("目录只有文件名搜索：没有内容搜索模式，也不调用内容搜索", async () => {
    render(TaskReview, { props: reviewProps() });
    const list = await screen.findByRole("listbox", { name: "任务文件" });
    expect(screen.queryByRole("button", { name: "按文件内容搜索" })).toBeNull();
    await fireEvent.input(screen.getByLabelText("搜索任务文件"), { target: { value: "fresh" } });
    await waitFor(() => expect([...list.querySelectorAll<HTMLElement>(".review-outline-row")].map((row) => row.dataset.path)).toEqual(["src/fresh.ts"]));
    expect(mocks.created.get("repositoryContentSearch")?.mock.calls.length ?? 0).toBe(0);
  });
});
