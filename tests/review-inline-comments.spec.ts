/**
 * 原位意见（R5）：差异内的意见行（统一与并排）、已有标记打开锚点线程、按文件分组的意见抽屉与
 * 失效只读分区、草稿跨文件/来源保留、丢草稿前确认、编辑器内的上限错误与 IME 守卫。
 *
 * 组件级用例直接渲染审查工作台，意见状态用真实的 review-comments store（feedback-v1 的准备侧），
 * 每次意见变化后按 store 重新给出 props——与外壳接线一致。来源级关卡（切换来源、返回、送回）
 * 用 ReviewActions 加最小 host 验证。夹具都写在本文件内。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import type { ComponentProps } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { BranchInfo, DiffLine, DiffResponse, OpenedRepository, StatusSnapshot, TaskFileChange, TaskReview } from "../src/lib/types";

const mocks = vi.hoisted(() => {
  const created = new Map<string, ReturnType<typeof vi.fn>>();
  const api = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (_target, name) => {
      if (typeof name !== "string") return undefined;
      if (!created.has(name)) created.set(name, vi.fn());
      return created.get(name)!;
    },
  });
  return { api, created, listenEvent: vi.fn(), pickDirectory: vi.fn(), pickFile: vi.fn() };
});

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import ReviewWorkbench from "../src/lib/components/review/ReviewWorkbench.svelte";
import {
  addComment,
  adoptCommentScope,
  commentDraft,
  commentLines,
  commentsIn,
  deleteComment,
  editComment,
  MAX_BODY_BYTES,
  resetReviewComments,
  setCommentDraft,
  staleBatches,
  type CommentScope,
  type ReviewCommentAnchor,
} from "../src/lib/review-comments.svelte";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { resetReviewWorkbench } from "../src/lib/review-workbench.svelte";
import { beginClioraReview, clioraReview, resetClioraReview } from "../src/lib/cliora-review.svelte";
import { createReviewActions, type ReviewActionsHost } from "../src/lib/review-actions.svelte";

/* ------------------------------- 夹具 ------------------------------- */
const WORKTREE = "C:/work/inline";

const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const REVIEW = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
const OTHER_REVIEW = "1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";

/** 长差异：块标题 + 199 行，第 100 行附近是改动。 */
const LONG_LINES = 200;

const MID = 95;

const branch: BranchInfo = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: HEAD,
  upstream: null,
  ahead: 0,
  behind: 0,
  liveRemoteChecked: false,
  remoteCheckedAtMs: 0,
  remoteCheckStale: false,
};

const snapshot: StatusSnapshot = { generation: 4, branch, files: [] };

const opened: OpenedRepository = {
  summary: { name: "inline", path: WORKTREE },
  generation: 4,
  snapshot,
  draft: "",
  watchDegraded: false,
};

function taskFile(path: string): TaskFileChange {
  return { path, originalPath: null, status: "modified", additions: 3, deletions: 1, binary: false, oldSize: null, newSize: null, untracked: false, unmerged: false };
}

function task(rangeVersion = "range-1"): TaskReview {
  return {
    generation: 4,
    worktree: WORKTREE,
    baselineRef: BASE,
    baselineOid: BASE,
    headOid: HEAD,
    branch,
    commits: [],
    commitCount: 0,
    commitsTruncated: false,
    files: [taskFile("src/app.ts"), taskFile("src/other.ts")],
    filesTotal: 2,
    filesTruncated: false,
    additions: 6,
    deletions: 2,
    dirty: true,
    untrackedFiles: 0,
    conflicted: false,
    empty: false,
    rangeVersion,
    message: "读取成功：最终净改动 2 个文件。",
  };
}

/** 统一视图第 index 行对应的差异行：0 是块标题；95、96 是删除 + 新增；其余是上下文。 */
function longDiff(path: string): DiffResponse {
  const lines: DiffLine[] = [{ kind: "hunk", text: "@@ -1,198 +1,198 @@ function main()", oldNo: null, newNo: null, hunkIndex: 0 }];
  let oldNo = 1;
  let newNo = 1;
  for (let index = 1; index < LONG_LINES; index += 1) {
    if (index === MID) {
      lines.push({ kind: "del", text: `-old ${path} ${index}`, oldNo: oldNo++, newNo: null, hunkIndex: 0 });
    } else if (index === MID + 1) {
      lines.push({ kind: "add", text: `+new ${path} ${index}`, oldNo: null, newNo: newNo++, hunkIndex: 0 });
    } else {
      lines.push({ kind: "context", text: ` line ${path} ${index}`, oldNo: oldNo++, newNo: newNo++, hunkIndex: 0 });
    }
  }
  return {
    generation: 4,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "1 行修改。",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,198 +1,198 @@", complete: true, stageable: true, startLine: 0, lineCount: LONG_LINES }],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

function scopeFor(reviewId = REVIEW, rangeVersion = "range-1", generation = 4): CommentScope {
  return { reviewId, sessionId: "session", worktree: WORKTREE, baselineOid: BASE, headOid: HEAD, rangeVersion, generation };
}

let scope = scopeFor();
let workbenchId: string | null = REVIEW;

/** 外壳每次切换来源都会发出新的任务请求（nonce 前进）。 */
let nonce = 1;

let rerenderView: ((props: Record<string, unknown>) => Promise<void>) | null = null;

function props(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    opened,
    active: true,
    request: { baseline: BASE, origin: "cliora" as const, nonce },
    nextId: () => 7,
    fullFile: false,
    onFullFile: vi.fn(),
    onGeneration: vi.fn(),
    onFileHistory: vi.fn(),
    reviewed: new Set<string>(),
    onToggleReview: vi.fn(),
    workbenchId,
    comments: commentsIn(scope),
    commentKeys: commentLines(scope),
    staleComments: staleBatches(scope.reviewId),
    onAddComment: (anchor: ReviewCommentAnchor, body: string) => {
      addComment(scope, anchor, body);
      void sync();
    },
    onEditComment: (id: string, body: string) => {
      if (!editComment(scope, id, body)) throw new Error("这条意见已经不在当前批次里，请重新读取任务。");
      void sync();
    },
    onDeleteComment: (id: string) => {
      deleteComment(scope, id);
      void sync();
    },
    onCopyText: copyText,
    ...extra,
  };
}

const copyText = vi.fn();

/** 意见 store 变化后按 store 重新给出 props：与 App 的派生接线相同。 */
async function sync(extra: Record<string, unknown> = {}): Promise<void> {
  await rerenderView?.(props(extra));
}

async function mount(extra: Record<string, unknown> = {}) {
  type WorkbenchProps = ComponentProps<typeof ReviewWorkbench>;
  const view = render(ReviewWorkbench, { props: props(extra) as unknown as WorkbenchProps });
  rerenderView = (next) => view.rerender(next as unknown as Partial<WorkbenchProps>);
  await screen.findByRole("listbox", { name: "任务文件" });
  await waitFor(() => expect(document.querySelector("[data-comment-line]")).toBeTruthy());
  return view;
}

function bubble(index: number): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>(`.review-stage [data-comment-line="${index}"]`);
  if (!found) throw new Error(`第 ${index} 行没有意见入口`);
  return found;
}

function inlineRow(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".review-stage .diff-inline-comment");
}

function textbox(container: HTMLElement = document.body): HTMLTextAreaElement {
  return within(container).getByRole("textbox", { name: "意见正文" }) as HTMLTextAreaElement;
}

function feedback(): string {
  return document.querySelector(".review-comment-feedback")?.textContent?.trim() ?? "";
}

function anchorAt(newNo: number, extra: Partial<ReviewCommentAnchor> = {}): ReviewCommentAnchor {
  return { path: "src/app.ts", hunkIndex: 0, kind: "context", oldNo: newNo, newNo, quote: ` line src/app.ts ${newNo}`, ...extra };
}

const A = REVIEW;
const B = OTHER_REVIEW;

function host(overrides: Partial<ReviewActionsHost> = {}): ReviewActionsHost & { confirmCommentDraft: ReturnType<typeof vi.fn> } {
  return {
    opened: () => opened,
    taskScope: () => null,
    taskTarget: () => null,
    commentScope: () => scopeFor(A),
    commentScopeOutdated: () => false,
    nextId: () => 1,
    notice: vi.fn(),
    showError: vi.fn(),
    setTaskReviewNote: vi.fn(),
    confirmEditorLeave: async () => true,
    refresh: async () => true,
    switchBlocked: () => false,
    openRecent: async () => undefined,
    openTaskReview: vi.fn(),
    closeTask: vi.fn(),
    closeReviewManager: vi.fn(),
    clearSourcesNotice: vi.fn(),
    confirmCommentDraft: vi.fn(async () => false),
    ...overrides,
  } as ReviewActionsHost & { confirmCommentDraft: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.api.taskReview.mockImplementation(async () => task());
  mocks.api.loadTaskDiff.mockImplementation(async (_w: string, _b: string, _h: string, path: string) => longDiff(path));
  mocks.api.cancelReads.mockResolvedValue(undefined);
  copyText.mockReset();
  resetReviewComments();
  resetCodePrefs();
  resetReviewWorkbench();
  resetClioraReview();
  scope = scopeFor();
  workbenchId = REVIEW;
  nonce = 1;
  adoptCommentScope(scope);
});

afterEach(() => {
  cleanup();
  rerenderView = null;
  resetReviewComments();
  resetCodePrefs();
  resetReviewWorkbench();
  resetClioraReview();
});

/** 同一工作区有两个审查来源。 */
function prepareTwoSources() {
  beginClioraReview({ reviewId: B, sessionId: "s-b", worktreePath: WORKTREE, baseline: BASE });
  beginClioraReview({ reviewId: A, sessionId: "s-a", worktreePath: WORKTREE, baseline: BASE });
  mocks.api.clioraReviewSources.mockResolvedValue(null);
  mocks.api.clioraReviewReturn.mockResolvedValue(undefined);
  mocks.api.prepareReviewFeedback.mockResolvedValue({ feedbackId: "f".repeat(32), digest: "a".repeat(64), commentCount: 1, url: "cliora://x" });
}

it("意见草稿关卡：二次放弃、上限、失效分区、切来源与送回", async () => {
  await runSteps([
    ["Esc 取消：有正文先就地确认，再按一次 Esc 才放弃；空编辑器直接收起；都有反馈", async () => {
      await mount();
      await fireEvent.click(bubble(3));
      let box = textbox(inlineRow()!);
      await fireEvent.keyDown(box, { key: "Escape" });
      await waitFor(() => expect(inlineRow()).toBeNull());
      expect(feedback()).toBe("已取消。");

      await fireEvent.click(bubble(3));
      box = textbox(inlineRow()!);
      await fireEvent.input(box, { target: { value: "写了一半" } });
      await fireEvent.keyDown(box, { key: "Escape" });
      const confirm = within(inlineRow()!).getByRole("alert");
      expect(confirm.textContent).toContain("放弃这条草稿");
      await fireEvent.keyDown(box, { key: "Escape", repeat: true });
      expect(inlineRow()?.contains(box)).toBe(true);
      expect(feedback()).not.toContain("已取消");
      expect(box.value).toBe("写了一半");
      // 「继续编辑」收起确认，正文仍在。
      within(confirm).getByRole("button", { name: "继续编辑" }).focus();
      await fireEvent.click(within(confirm).getByRole("button", { name: "继续编辑" }));
      expect(within(inlineRow()!).queryByText(/放弃这条草稿/)).toBeNull();
      expect(document.activeElement).toBe(box);
      await fireEvent.keyDown(box, { key: "Escape" });
      await fireEvent.keyDown(box, { key: "Escape" });
      await waitFor(() => expect(inlineRow()).toBeNull());
      expect(feedback()).toBe("已放弃这条意见草稿。");
      expect(commentDraft(REVIEW)).toBeNull();
    }],
    ["超过 16 KiB：编辑器内先提示，保存失败的错误显示在编辑器里，正文不清空", async () => {
      await mount();
      await fireEvent.click(bubble(3));
      const row = inlineRow()!;
      const box = textbox(row);
      const long = "意".repeat(Math.ceil(MAX_BODY_BYTES / 3) + 10);
      await fireEvent.input(box, { target: { value: long } });
      expect(row.querySelector('.inline-comment-limit[data-over="true"]')?.textContent).toContain("16 KiB");
      await fireEvent.click(within(row).getByRole("button", { name: "添加意见" }));
      const error = await within(row).findByText(/超过 16 KiB/, { selector: ".inline-comment-error span" });
      expect(error).toBeTruthy();
      expect(box.value).toBe(long);
      expect(commentsIn(scope)).toHaveLength(0);
    }],
    ["第 65 条：错误显示在编辑器里，正文保留；上限不变", async () => {
      for (let index = 0; index < 64; index += 1) addComment(scope, anchorAt(150, { quote: "q" }), `第 ${index + 1} 条`);
      await mount();
      await fireEvent.click(bubble(3));
      const row = inlineRow()!;
      // 第 3 行还没有意见：打开的是新草稿而不是线程。
      expect(within(row).getByRole("form", { name: "给这一行添加意见" })).toBeTruthy();
      await fireEvent.input(textbox(row), { target: { value: "第 65 条" } });
      await fireEvent.keyDown(textbox(row), { key: "Enter", ctrlKey: true });
      await within(row).findByText(/一次最多送回 64 条意见/);
      expect(textbox(row).value).toBe("第 65 条");
      expect(commentsIn(scope)).toHaveLength(64);
    }],
    ["范围或代次前进后：当前批次不含旧意见，失效分区显示原因、原正文、路径与行号，可复制、不可编辑", async () => {
      const old = addComment(scope, anchorAt(3), "旧范围里的意见");
      // 代次前进（范围形状不变、内容变了）：上一批整体失效。
      scope = scopeFor(REVIEW, "range-1", 5);
      adoptCommentScope(scope);
      await mount();
      expect(commentsIn(scope)).toHaveLength(0);
      // 差异里不显示失效标记。
      expect(document.querySelectorAll(".review-stage .line-comment.commented")).toHaveLength(0);
      await fireEvent.click(screen.getByRole("button", { name: "查看意见列表" }));
      const drawer = await screen.findByLabelText("意见列表");
      expect(drawer.querySelectorAll(".review-comment-group")).toHaveLength(0);
      const stale = within(drawer).getByRole("region", { name: "已失效的意见" });
      expect(stale.textContent).toContain("读取代次 4 → 5");
      const card = stale.querySelector<HTMLElement>(`[data-stale-comment-id="${old.id}"]`)!;
      expect(card.textContent).toContain("旧范围里的意见");
      expect(card.textContent).toContain("src/app.ts");
      expect(card.textContent).toContain("第 3 行");
      expect(within(card).queryByRole("button", { name: "编辑" })).toBeNull();
      expect(within(card).queryByRole("button", { name: "删除" })).toBeNull();
      expect(within(card).queryByRole("button", { name: "定位" })).toBeNull();
      await fireEvent.click(within(card).getByRole("button", { name: "复制" }));
      expect(copyText).toHaveBeenCalledWith("src/app.ts（第 3 行）\n旧范围里的意见", "失效意见");
      await fireEvent.click(within(stale).getByRole("button", { name: "复制全部" }));
      expect(copyText.mock.calls[1][0]).toContain("旧范围里的意见");

      // 范围本身变化：说明是范围变化，旧意见同样不进入当前批次。
      addComment(scope, anchorAt(5), "代次 5 的意见");
      const moved = scopeFor(REVIEW, "range-2", 5);
      adoptCommentScope(moved);
      expect(commentsIn(moved)).toHaveLength(0);
      expect(staleBatches(REVIEW)[0].reason).toContain("任务范围（起点、HEAD 或工作区）已经变化");
    }],
    ["切换来源：有草稿先确认，取消则停在当前来源，草稿保留；确认后切换，草稿仍留在原来源", async () => {
      prepareTwoSources();
      setCommentDraft(A, { anchor: anchorAt(3), body: "A 的草稿", editingId: null });
      const h = host();
      const actions = createReviewActions(h);
      await actions.chooseClioraReview(B);
      expect(h.confirmCommentDraft).toHaveBeenCalledWith("switch");
      expect(clioraReview.source?.reviewId).toBe(A);
      expect(h.openTaskReview).not.toHaveBeenCalled();

      h.confirmCommentDraft.mockResolvedValue(true);
      await actions.chooseClioraReview(B);
      expect(clioraReview.source?.reviewId).toBe(B);
      expect(commentDraft(A)?.body).toBe("A 的草稿");
    }],
    ["返回 Cliora：有草稿先确认，取消则不返回、状态复原", async () => {
      prepareTwoSources();
      setCommentDraft(A, { anchor: anchorAt(3), body: "A 的草稿", editingId: null });
      const h = host();
      const actions = createReviewActions(h);
      await actions.returnToCliora();
      expect(h.confirmCommentDraft).toHaveBeenCalledWith("return");
      expect(mocks.api.clioraReviewReturn).not.toHaveBeenCalled();
      expect(actions.returnOf(A)).toEqual({ state: "idle" });
      expect(actions.returning).toBe(false);

      h.confirmCommentDraft.mockResolvedValue(true);
      await actions.returnToCliora();
      expect(mocks.api.clioraReviewReturn).toHaveBeenCalledTimes(1);
      expect(commentDraft(A)?.body).toBe("A 的草稿");
    }],
    ["交接提示按来源与范围隔离：A 准备后切到 B 不显示 A 的提示；A 的范围前进后提示与交接都不再代表当前批次", async () => {
      prepareTwoSources();
      const live = scopeFor(A);
      adoptCommentScope(live);
      addComment(live, anchorAt(5), "A 的意见");
      let current: CommentScope = live;
      const h = host({ commentScope: () => current });
      const actions = createReviewActions(h);
      await actions.prepareFeedback();
      expect(actions.feedbackNoticeFor(live)).toContain("已准备 1 条意见（批次 ffffffff）");
      expect(actions.handoffIn(A, live)).toMatchObject({ state: "prepared" });
      expect(actions.earlierHandoff(A, live)).toBeNull();

      // 来源 B：同一工作树、同一范围形状，但不是 A 的来源。
      const other = scopeFor(B);
      expect(actions.feedbackNoticeFor(other)).toBeNull();
      expect(actions.handoffIn(B, other)).toEqual({ state: "idle" });

      // A 的范围前进（提交、合入或内容改写）：提示收起，交接不再算当前批次，只在详情里留批次号。
      const advanced = scopeFor(A, "range-2", 5);
      expect(actions.feedbackNoticeFor(advanced)).toBeNull();
      expect(actions.handoffIn(A, advanced)).toEqual({ state: "idle" });
      expect(actions.earlierHandoff(A, advanced)).toBe("f".repeat(32));

      // 新范围里加意见后再准备：结论只属于新范围。
      current = advanced;
      adoptCommentScope(advanced);
      addComment(advanced, anchorAt(5), "新范围的意见");
      await actions.prepareFeedback();
      expect(actions.feedbackNoticeFor(advanced)).toContain("已准备");
      expect(actions.feedbackNoticeFor(live)).toBeNull();
      expect(actions.handoffIn(A, advanced)).toMatchObject({ state: "prepared" });

      // 新增意见收起这条结论。
      actions.addComment(anchorAt(3), "再补一条");
      expect(actions.feedbackNoticeFor(advanced)).toBeNull();
    }],
    ["送回意见：有草稿先确认，取消则不准备；确认后只送出已保存的意见", async () => {
      prepareTwoSources();
      const live = scopeFor(A);
      adoptCommentScope(live);
      addComment(live, anchorAt(5), "已保存的意见");
      setCommentDraft(A, { anchor: anchorAt(3), body: "没保存的草稿", editingId: null });
      const h = host({ commentScope: () => live });
      const actions = createReviewActions(h);
      await actions.prepareFeedback();
      expect(h.confirmCommentDraft).toHaveBeenCalledWith("feedback");
      expect(mocks.api.prepareReviewFeedback).not.toHaveBeenCalled();
      expect(actions.feedbackPreparing).toBe(false);

      h.confirmCommentDraft.mockResolvedValue(true);
      await actions.prepareFeedback();
      expect(mocks.api.prepareReviewFeedback).toHaveBeenCalledTimes(1);
      const sent = mocks.api.prepareReviewFeedback.mock.calls[0][0] as { comments: { body: string }[] };
      expect(sent.comments.map((comment) => comment.body)).toEqual(["已保存的意见"]);
      expect(commentDraft(A)?.body).toBe("没保存的草稿");
    }],
  ]);
}, 8 * STEP_TIMEOUT);
