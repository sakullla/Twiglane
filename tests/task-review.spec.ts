/**
 * 任务净差异（cliora 审查）：范围上下文、净文件队列、只读净差异与失败恢复。
 *
 * 组件级用例直接渲染审查工作台。外壳与 Cliora 深链接由 review-workbench.spec.ts 覆盖。
 * 真实 Git 的净差异语义由 Rust 侧夹具覆盖（src-tauri/crates/twiglane-git/src/task.rs）。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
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

function resetMocks() {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.api.taskReview.mockResolvedValue(taskFixture());
  mocks.api.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, relative: string) => diffFor(relative));
}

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

beforeEach(resetMocks);

afterEach(cleanup);

it("任务审阅：迟到的列表与失效的范围都不生效", async () => {
  await runSteps([
    ["离开视图后迟到的任务列表不再触发差异读取", async () => {
      let finish!: (value: TaskSnapshot) => void;
      mocks.api.taskReview.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const { rerender } = render(TaskReview, { props: reviewProps() });
      await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledTimes(1));
      await rerender(reviewProps({ active: false }));
      finish(taskFixture());
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.api.loadTaskDiff).not.toHaveBeenCalled();
      await rerender(reviewProps({ active: true }));
      await waitFor(() => expect(mocks.api.loadTaskDiff).toHaveBeenCalled());
    }],
    ["范围失效时撤下结果并给出重新读取，不提供重选起点", async () => {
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
    }],
    ["同一来源刷新时范围失效，也要撤下旧结果", async () => {
      const onSnapshot = vi.fn();
      const { rerender } = render(TaskReview, { props: reviewProps({ onSnapshot }) });
      await screen.findByRole("listbox", { name: "任务文件" });
      mocks.api.taskReview.mockRejectedValue({ code: "task_head_changed", message: "当前 HEAD 已经不是这个任务快照的 HEAD。" });
      await rerender(reviewProps({ onSnapshot, opened: { ...opened, generation: 5, snapshot: { ...snapshot, generation: 5 } } }));
      await screen.findByText("任务范围已失效");
      expect(screen.queryByRole("listbox", { name: "任务文件" })).toBeNull();
      expect(onSnapshot).toHaveBeenLastCalledWith(null);
    }],
    ["旧响应不覆盖新选择", async () => {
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
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(head(), "迟到的第一份结果不能盖掉新选择").toContain("+55");
      expect(head()).not.toContain("+11");
    }],
    ["审查被阻止时释放旧任务并忽略在途差异", async () => {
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
    }],
  ]);
}, 5 * STEP_TIMEOUT);
