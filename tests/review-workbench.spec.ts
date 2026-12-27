/**
 * 顶级「审查」视图（R1、R2）：深链直接进入工作台、视图切换保留阅读状态、各整页状态的原因与动作。
 *
 * 外壳与 api 都用模块 mock；协议解析与来源校验在 Rust 侧与 cliora-integration.spec 覆盖，
 * 这里只盯工作台的信息架构与失败边界：不借历史入口、不用 HEAD 补缺、不伪造空任务。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import type { DiffLine, DiffResponse, FileChange, StatusSnapshot } from "../src/lib/types";
import { clioraReview, resetClioraReview } from "../src/lib/cliora-review.svelte";
import { resetLocalReview } from "../src/lib/local-review.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetReviewComments } from "../src/lib/review-comments.svelte";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { resetReviewWorkbench } from "../src/lib/review-workbench.svelte";

const mocks = vi.hoisted(() => {
  const created = new Map<string, ReturnType<typeof vi.fn>>();
  const api = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
    get: (_target, name) => {
      if (typeof name !== "string") return undefined;
      if (!created.has(name)) created.set(name, vi.fn());
      return created.get(name)!;
    },
  });
  return { api, created, listenEvent: vi.fn(), pickDirectory: vi.fn(), pickFile: vi.fn(), saveMarkdownFile: vi.fn() };
});

const deepLink = vi.hoisted(() => ({
  getCurrent: vi.fn(async (): Promise<string[] | null> => null),
  onOpenUrl: vi.fn(async (_handler: (urls: string[]) => void) => () => {}),
}));

vi.mock("@tauri-apps/plugin-deep-link", () => ({ getCurrent: deepLink.getCurrent, onOpenUrl: deepLink.onOpenUrl }));

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
  saveMarkdownFile: mocks.saveMarkdownFile,
}));

import App from "../src/App.svelte";

/* ------------------------- 外壳夹具（本 spec 自包含） ------------------------- */
const WORKTREE = "C:/work/代码 demo";

const REVIEW_A = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
const SESSION_A = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";
const BASELINE = "a".repeat(40);

/** v2 审查链接；baseline 省略时就是「没有起点」的链接。 */
function reviewUrl(reviewId: string, sessionId: string, baseline: string | null): string {
  return (
    "twiglane://review?v=2&reviewId=" + reviewId + "&sessionId=" + sessionId + "&worktreePath=" + encodeURIComponent(WORKTREE) +
    (baseline ? "&baseline=" + baseline : "")
  );
}

const branch = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: BASELINE,
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  liveRemoteChecked: false,
  remoteCheckedAtMs: 0,
  remoteCheckStale: false,
};

const changes: FileChange[] = [
  { path: "src/a.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
];

const snapshot: StatusSnapshot = { generation: 4, branch, files: changes };

function openedAt(path: string) {
  return { summary: { name: path.split("/").pop() ?? path, path }, generation: 4, snapshot, draft: "", watchDegraded: false };
}

function diffFor(path: string): DiffResponse {
  const lines: DiffLine[] = [
    { kind: "context", text: " keep", oldNo: 1, newNo: 1, hunkIndex: 0 },
    { kind: "add", text: "+" + path, oldNo: null, newNo: 2, hunkIndex: 0 },
  ];
  return {
    generation: 4,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "1 行新增。",
    additions: 1,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: true, startLine: 0, lineCount: 2 }],
    lines,
    offset: 0,
    totalLines: 2,
  };
}

/** 任务范围夹具：链接自带的起点就是 baseline。 */
function taskFor(baseline: string, paths: string[] = ["src/a.ts", "src/b.ts", "src/c.ts"]) {
  return {
    generation: 4,
    worktree: WORKTREE,
    baselineRef: baseline,
    baselineOid: baseline,
    headOid: BASELINE,
    branch,
    commits: [],
    commitCount: 0,
    commitsTruncated: false,
    files: paths.map((path) => ({
      path,
      originalPath: null,
      status: "modified",
      additions: 1,
      deletions: 0,
      binary: false,
      oldSize: null,
      newSize: null,
      untracked: false,
      unmerged: false,
    })),
    filesTotal: paths.length,
    filesTruncated: false,
    additions: paths.length,
    deletions: 0,
    dirty: true,
    untrackedFiles: 0,
    conflicted: false,
    empty: paths.length === 0,
    rangeVersion: `range-${baseline}`,
    message: paths.length === 0 ? "这个任务在起点之后没有净改动。" : `读取成功：最终净改动 ${paths.length} 个文件。`,
  };
}

type MockFn = ReturnType<typeof vi.fn>;

interface ShellMocks {
  api: Record<string, MockFn>;
  created: Map<string, MockFn>;
  listenEvent: MockFn;
  pickDirectory: MockFn;
  pickFile: MockFn;
}

interface DeepLinkMocks {
  getCurrent: MockFn;
  onOpenUrl: MockFn;
}

/** 与 cliora-integration.spec 相同的外壳默认值：一个最近仓库、Git 可用、读取都成功。 */
function resetShellMocks(mocks: ShellMocks, deepLink: DeepLinkMocks): void {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.listenEvent.mockReset();
  mocks.pickDirectory.mockReset();
  mocks.pickFile.mockReset();
  deepLink.getCurrent.mockReset();
  deepLink.onOpenUrl.mockReset();
  deepLink.getCurrent.mockResolvedValue(null);
  deepLink.onOpenUrl.mockResolvedValue(() => {});

  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.pickFile.mockResolvedValue(null);
  const git = { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" };
  mocks.api.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git,
    recent: [{ name: "demo", path: WORKTREE, openedAtMs: 1 }],
    settingsWarning: null,
  });
  mocks.api.detectGit.mockResolvedValue(git);
  mocks.api.cancelReads.mockResolvedValue(undefined);
  mocks.api.saveDraft.mockResolvedValue(undefined);
  mocks.api.setTheme.mockResolvedValue(undefined);
  mocks.api.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
  mocks.api.openRepository.mockResolvedValue(openedAt(WORKTREE));
  mocks.api.refreshStatus.mockResolvedValue(snapshot);
  mocks.api.loadDiff.mockImplementation(async (_path: string, relative: string) => diffFor(relative));
  mocks.api.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: BASELINE,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot,
  });
  mocks.api.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.api.repoHeads.mockResolvedValue([]);
  mocks.api.historyPage.mockResolvedValue({
    generation: 4, query: "", offset: 0, pageSize: 100, hasMore: false, state: "ok",
    commits: [{ oid: BASELINE, parents: [], summary: "初始提交", authorName: "Ada", authorEmail: "ada@example.com", authoredAt: 1_700_000_000, labels: [] }],
    scope: "current", branches: ["main"], head: "main",
  });
  mocks.api.clioraReviewRequest.mockResolvedValue({ reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: BASELINE });
  mocks.api.clioraReviewSources.mockResolvedValue(null);
  mocks.api.clioraReviewReceipt.mockResolvedValue(undefined);
  mocks.api.clioraReviewReturn.mockResolvedValue(undefined);
  mocks.api.clioraReviewForget.mockResolvedValue(undefined);
  mocks.api.taskReview.mockImplementation(async (_worktree: string, baseline: string) => taskFor(baseline));
  // 文件视图被切到时读取目录：给一个空仓库树。
  mocks.api.repositoryDirectory.mockImplementation(async (_repo: string, path: string) => ({ generation: 4, path, entries: [], errors: [] }));
  mocks.api.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, path: string) => diffFor(path));
}

/* ------------------------------ DOM 查询 ------------------------------ */
function activeViewId(): string | null {
  return document.querySelector<HTMLElement>('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view") ?? null;
}

function switcherItem(view: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="${view}"]`);
}

async function switchView(view: "changes" | "history" | "files" | "review"): Promise<void> {
  const item = await waitFor(() => {
    const found = switcherItem(view);
    if (!found) throw new Error(`切换条上没有 ${view}`);
    return found;
  });
  await fireEvent.click(item);
  await waitFor(() => expect(activeViewId()).toBe(view));
}

function workbench(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.workbench-view[data-view-scope="review"] .review-workbench');
}

function completionAction(id: "feedback" | "return"): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(`.workbench-view[data-active="true"] .review-completion [data-completion-action="${id}"]`);
}

/** 目录里的当前文件（兼容 Cliora 模式「任务文件」与本地审阅模式「文件」）。 */
function selectedTaskPath(): string | null {
  const list = workbench()?.querySelector<HTMLElement>('.review-outline-list[role="listbox"]');
  return list?.querySelector<HTMLElement>('[aria-selected="true"]')?.dataset.path ?? null;
}

/** 冷启动带一条审查链接，等到审查工作台成为当前视图。 */
async function coldStart(url: string) {
  deepLink.getCurrent.mockResolvedValue([url]);
  render(App);
  await waitFor(() => expect(activeViewId()).toBe("review"), { timeout: 8000 });
}

beforeEach(() => {
  resetShellMocks(mocks, deepLink);
  resetCodePrefs();
  resetClioraReview();
  resetLocalReview();
  resetReviewProgress();
  resetReviewComments();
  resetReviewWorkbench();
  mocks.saveMarkdownFile.mockReset();
  mocks.saveMarkdownFile.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  resetCodePrefs();
  resetClioraReview();
  resetLocalReview();
  resetReviewComments();
});

it("审查页异常：无起点、读取失败、范围与来源失效", async () => {
  await runSteps([
    ["没有起点：进入工作台说明原因，不读任务范围、不用 HEAD 补缺；可查看普通历史或返回 Cliora", async () => {
      // 原生解析结果里就没有起点（链接没带 baseline）。
      mocks.api.clioraReviewRequest.mockResolvedValue({ reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: null });
      await coldStart(reviewUrl(REVIEW_A, SESSION_A, null));
      const panel = await within(workbench()!).findByText("没有任务范围");
      const state = panel.closest<HTMLElement>(".review-state")!;
      expect(state.textContent).toContain("不会用 HEAD 或默认分支补缺");
      expect(mocks.api.taskReview).not.toHaveBeenCalled();
      // 返回入口仍在完成栏：无起点不等于无法返回。
      expect(completionAction("return")).toBeTruthy();

      await fireEvent.click(within(state).getByRole("button", { name: "返回 Cliora" }));
      await waitFor(() => expect(mocks.api.clioraReviewReturn).toHaveBeenCalledWith(REVIEW_A, SESSION_A, "reviewed", null));

      await fireEvent.click(within(state).getByRole("button", { name: "查看普通历史" }));
      await waitFor(() => expect(activeViewId()).toBe("history"));
      expect(mocks.api.taskReview).not.toHaveBeenCalled();
    }],
    ["读取失败：说明失败并可重新读取，不出现空任务", async () => {
      mocks.api.taskReview.mockRejectedValueOnce({ code: "git_failed", message: "git rev-list 失败：磁盘不可读。" });
      await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
      const title = await within(workbench()!).findByText("读取任务范围失败", {}, { timeout: 8000 });
      const state = title.closest<HTMLElement>(".review-state")!;
      expect(state.textContent).toContain("磁盘不可读");
      expect(within(workbench()!).queryByText("这个任务没有净改动")).toBeNull();
      await fireEvent.click(within(state).getByRole("button", { name: "重新读取" }));
      await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
      expect(mocks.api.taskReview).toHaveBeenCalledTimes(2);
    }],
    ["任务范围失效：说明失效并给出重新读取与返回 Cliora", async () => {
      mocks.api.taskReview.mockRejectedValue({ code: "task_baseline_missing", message: "起点提交已不在仓库里。" });
      await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
      const title = await within(workbench()!).findByText("任务范围已失效", {}, { timeout: 8000 });
      const state = title.closest<HTMLElement>(".review-state")!;
      expect(within(state).getByRole("button", { name: "重新读取" })).toBeTruthy();
      expect(within(state).getByRole("button", { name: "返回 Cliora" })).toBeTruthy();
      // 不回退到 HEAD 或主检出读取别的范围。
      for (const call of mocks.api.taskReview.mock.calls) expect(call[1]).toBe(BASELINE);
      expect(mocks.api.openRepository.mock.calls.every((call) => call[0] === WORKTREE)).toBe(true);
    }],
    ["来源失效：返回被原生拒绝为 source_expired 后，工作台说明原因，关闭此来源即使原生也报失效仍能移除", async () => {
      mocks.api.clioraReviewReturn.mockRejectedValueOnce({ code: "source_expired", message: "审查来源不存在。" });
      // 原生已不认识这个来源：forget 同样拒绝为 source_expired。
      mocks.api.clioraReviewForget.mockRejectedValue({ code: "source_expired", message: "审查来源不存在。" });
      await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
      await waitFor(() => expect(completionAction("return")).toBeTruthy());
      await fireEvent.click(completionAction("return")!);
      const title = await within(workbench()!).findByText("审查来源已失效", {}, { timeout: 8000 });
      const state = title.closest<HTMLElement>(".review-state")!;
      // 稳定错误与诊断放在详情里，首先说用户能做什么。
      expect(state.textContent).toContain("重新发起");
      await fireEvent.click(within(state).getByRole("button", { name: "关闭此来源" }));
      await waitFor(() => expect(mocks.api.clioraReviewForget).toHaveBeenCalledWith(REVIEW_A, SESSION_A));
      // 失效来源仍从本地移除，并说明原因；不做 Git 写入。
      await waitFor(() => expect(clioraReview.sources).toHaveLength(0));
      expect((await screen.findAllByText(/来源已失效，已从列表移除/)).length).toBeGreaterThan(0);
      if (activeViewId() === "review") await within(workbench()!).findByText("没有审查来源");
      else expect(activeViewId()).toBe("changes");
      expect(mocks.api.commitChanges).not.toHaveBeenCalled();
      expect(mocks.api.stageFiles).not.toHaveBeenCalled();
    }],
    ["Cliora 审查与本地独立审阅在同一仓库共存时可互相切换，关闭本地审阅不影响 Cliora 来源", async () => {
      await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
      await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalled());
      // 确认当前是 Cliora 完成栏
      expect(completionAction("return")).toBeTruthy();
      const receiptCallsAfterColdStart = mocks.api.clioraReviewReceipt.mock.calls.length;

      // 切到改动视图并发起本地独立审阅
      await switchView("changes");
      const toolsBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-pane-tools]')!;
      await fireEvent.click(toolsBtn);
      await fireEvent.click(await screen.findByRole("menuitem", { name: "本地审阅工作区改动" }));
      await waitFor(() => expect(activeViewId()).toBe("review"));

      // 此时处于本地独立审阅：完成栏只有本地动作，无 Cliora 返回
      expect(document.querySelector('.workbench-view[data-active="true"] .review-completion [data-completion-action="export-markdown"]')).toBeTruthy();
      expect(completionAction("return")).toBeNull();

      // 来源切换器中同时可见本地独立审阅与 Cliora 来源，切回 Cliora 来源后恢复 Cliora 完成栏
      const sourceTrigger = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-source-trigger');
      expect(sourceTrigger, "共存时来源切换按钮出现").toBeTruthy();
      await fireEvent.click(sourceTrigger!);
      const sourceDialog = await screen.findByRole("dialog", { name: "审查来源" });
      const clioraSwitch = sourceDialog.querySelector<HTMLButtonElement>(`[data-review-source-id="${REVIEW_A}"] .review-source-switch`);
      expect(clioraSwitch).toBeTruthy();
      await fireEvent.click(clioraSwitch!);
      await waitFor(() => expect(completionAction("return")).toBeTruthy());

      // 再切回本地独立审阅并显式关闭它：自动回到 Cliora 来源且不调用 clioraReviewForget
      const triggerAgain = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-source-trigger')!;
      await fireEvent.click(triggerAgain);
      const dialogAgain = await screen.findByRole("dialog", { name: "审查来源" });
      const localSwitch = dialogAgain.querySelector<HTMLButtonElement>('[data-local-review-source] .review-source-switch');
      expect(localSwitch).toBeTruthy();
      await fireEvent.click(localSwitch!);
      await waitFor(() =>
        expect(document.querySelector('.workbench-view[data-active="true"] .review-completion [data-completion-action="close-local"]')).toBeTruthy(),
      );

      const closeLocalBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-completion [data-completion-action="close-local"]')!;
      await fireEvent.click(closeLocalBtn);
      await waitFor(() => expect(completionAction("return")).toBeTruthy());
      expect(mocks.api.clioraReviewForget).not.toHaveBeenCalled();
      expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledTimes(receiptCallsAfterColdStart);
    }],
  ]);
}, 5 * STEP_TIMEOUT);
