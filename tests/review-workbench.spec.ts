/**
 * 顶级「审查」视图（R1、R2）：深链直接进入工作台、视图切换保留阅读状态、各整页状态的原因与动作。
 *
 * 外壳与 api 都用模块 mock；协议解析与来源校验在 Rust 侧与 cliora-integration.spec 覆盖，
 * 这里只盯工作台的信息架构与失败边界：不借历史入口、不用 HEAD 补缺、不伪造空任务。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffLine, DiffResponse, FileChange, StatusSnapshot } from "../src/lib/types";
import { clioraReview, resetClioraReview } from "../src/lib/cliora-review.svelte";
import { resetLocalReview } from "../src/lib/local-review.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetReviewComments } from "../src/lib/review-comments.svelte";
import { CODE_PREFS_STORAGE_KEY, codePrefs, resetCodePrefs, setDiffLayout } from "../src/lib/code-prefs.svelte";
import { resetReviewWorkbench, workbenchState } from "../src/lib/review-workbench.svelte";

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
import ReviewCommentsDrawer from "../src/lib/components/review/ReviewCommentsDrawer.svelte";
import ReviewOutline from "../src/lib/components/review/ReviewOutline.svelte";
import ReviewPopover from "../src/lib/components/review/ReviewPopover.svelte";
import ReviewSourceCard from "../src/lib/components/review/ReviewSourceCard.svelte";
import ReviewWorkbench from "../src/lib/components/review/ReviewWorkbench.svelte";
import { ICONS } from "../src/lib/icons";
import { createRawSnippet, tick } from "svelte";

/* ------------------------- 外壳夹具（本 spec 自包含） ------------------------- */

const WORKTREE = "C:/work/代码 demo";
const REVIEW_A = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
const REVIEW_B = "1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
const SESSION_A = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";
const SESSION_B = "2c3d4e5f-6071-4283-94a5-b6c7d8e9f0a1";
const BASELINE = "a".repeat(40);
const BASELINE_B = "d".repeat(40);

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

function taskRow(path: string): HTMLElement {
  const row = workbench()?.querySelector<HTMLElement>(`.review-outline-row[data-path="${path}"]`);
  if (!row) throw new Error(`任务目录里没有 ${path}`);
  return row;
}

/** 多来源时的来源切换菜单。 */
async function openSourceMenu(): Promise<HTMLElement> {
  if (activeViewId() !== "review") await switchView("review");
  await fireEvent.click(await screen.findByRole("button", { name: "选择 Cliora 审查来源" }));
  return screen.findByRole("dialog", { name: "审查来源" });
}

/** 审查头部的详情浮层：单来源的 ID 与「关闭此审查来源」在这里。 */
async function openHeadDetails(): Promise<HTMLElement> {
  if (activeViewId() !== "review") await switchView("review");
  const trigger = await waitFor(() => {
    const found = workbench()?.querySelector<HTMLButtonElement>(".review-details-btn");
    if (!found) throw new Error("头部还没有详情按钮");
    return found;
  });
  await fireEvent.click(trigger);
  return screen.findByRole("dialog", { name: /任务范围详情|审阅范围详情/ });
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

/** 冷启动带一条审查链接，等到审查工作台成为当前视图。 */
async function coldStart(url: string) {
  deepLink.getCurrent.mockResolvedValue([url]);
  render(App);
  await waitFor(() => expect(activeViewId()).toBe("review"), { timeout: 8000 });
}

/** 运行中再收到一条链接。 */
function hotLink(url: string) {
  const handler = deepLink.onOpenUrl.mock.calls[0][0] as (urls: string[]) => void;
  handler([url]);
}

describe("审查工作台入口（R1）", () => {
  it("有效深链直接进入审查视图并显示首个文件的差异；历史里不再有任务净差异行", async () => {
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledWith(WORKTREE, BASELINE, expect.any(Number), expect.any(Number)));
    // 首个可审内容：队列选中第一个文件，差异区已渲染它的行。
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
    await waitFor(() => expect(workbench()!.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    expect(mocks.api.loadTaskDiff.mock.calls.some((call) => call[0] === WORKTREE && call[1] === BASELINE && call[3] === "src/a.ts")).toBe(true);

    // 顶级导航区分改动 / 历史 / 文件 / 审查，当前位置可辨认。
    const nav = switcherItem("review")!.closest("nav")!;
    expect([...nav.querySelectorAll("button")].map((button) => button.dataset.view)).toEqual(["changes", "history", "files", "review"]);
    expect(switcherItem("review")!.getAttribute("aria-current")).toBe("page");

    await switchView("history");
    // 选中历史视图后才异步加载 HistoryPanel，等待模块就绪再断言实际提交内容。
    await vi.dynamicImportSettled();
    await screen.findByText("初始提交");
    expect(screen.queryByRole("button", { name: /任务净差异/ })).toBeNull();
    // 链接只打开工作树：没有 Git 写入。
    expect(mocks.api.commitChanges).not.toHaveBeenCalled();
    expect(mocks.api.stageFiles).not.toHaveBeenCalled();
  });

  it("普通仓库的导航、快捷键和历史均不会打开审查", async () => {
    render(App);
    await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
    await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
    await waitFor(() => expect(activeViewId()).toBe("changes"));
    const nav = switcherItem("changes")!.closest("nav")!;
    expect([...nav.querySelectorAll("button")].map((button) => button.dataset.view)).toEqual(["changes", "history", "files"]);
    expect(switcherItem("review")).toBeNull();
    expect(document.querySelector('.workbench-view[data-view-scope="review"]')).toBeNull();
    await fireEvent.keyDown(window, { key: "4", ctrlKey: true });
    expect(activeViewId()).toBe("changes");
    await fireEvent.keyDown(window, { key: "2", ctrlKey: true });
    await waitFor(() => expect(activeViewId()).toBe("history"));
    // 选中历史视图后才异步加载 HistoryPanel，等待模块就绪再断言实际提交内容。
    await vi.dynamicImportSettled();
    await screen.findByText("初始提交");
    expect(screen.queryByRole("button", { name: /任务净差异/ })).toBeNull();
    expect(mocks.api.taskReview).not.toHaveBeenCalled();
  });

  it("切到其他视图再回来：来源、当前文件与统一/并排都保留", async () => {
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
    await fireEvent.click(taskRow("src/b.ts"));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/b.ts"));
    const split = within(workbench()!).getByRole("button", { name: "并排" });
    await fireEvent.click(split);
    await waitFor(() => expect(split.getAttribute("aria-pressed")).toBe("true"));

    await switchView("history");
    await switchView("files");
    await switchView("changes");
    await switchView("review");

    expect(clioraReview.source?.reviewId).toBe(REVIEW_A);
    await waitFor(() => expect(selectedTaskPath()).toBe("src/b.ts"));
    expect(within(workbench()!).getByRole("button", { name: "并排" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("审查只有侧栏标签一个入口：标题栏没有审查徽章，提交结果在头部详情里", async () => {
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
    expect(screen.queryByRole("button", { name: "打开审查工作台" })).toBeNull();
    expect(screen.queryByRole("group", { name: "cliora 审查来源" })).toBeNull();
    expect(document.querySelector(".cliora-badge, .cliora-result")).toBeNull();
    await switchView("changes");
    expect(screen.queryByRole("button", { name: "打开审查" })).toBeNull();
    // 单来源：头部只有一行身份文字，没有来源下拉；ID 与 Git 结果在详情里。
    await switchView("review");
    expect(within(workbench()!).queryByRole("button", { name: "选择 Cliora 审查来源" })).toBeNull();
    expect(workbench()!.querySelector(".review-source-card")?.textContent).toContain("demo");
    const details = await openHeadDetails();
    expect(details.textContent).toContain(REVIEW_A);
    expect(details.textContent).toContain(SESSION_A);
    expect(details.textContent).toContain(BASELINE);
    expect(details.textContent).toContain("本次没有提交或合入");
    expect(details.textContent).toContain("只读");
  });

  it("在两个来源之间切换时各自恢复选中文件", async () => {
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
    await fireEvent.click(taskRow("src/c.ts"));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/c.ts"));

    mocks.api.clioraReviewRequest.mockResolvedValue({ reviewId: REVIEW_B, sessionId: SESSION_B, worktreePath: WORKTREE, baseline: BASELINE_B });
    hotLink(reviewUrl(REVIEW_B, SESSION_B, BASELINE_B));
    await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_B), { timeout: 8000 });
    await waitFor(() => expect(mocks.api.taskReview).toHaveBeenCalledWith(WORKTREE, BASELINE_B, expect.any(Number), expect.any(Number)));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));

    // 两个来源：头部给出紧凑的切换菜单。
    const menu = await openSourceMenu();
    await fireEvent.click(menu.querySelector<HTMLButtonElement>(`[data-review-source-id="${REVIEW_A}"] .review-source-switch`)!);
    await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_A));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/c.ts"));
  });
});

describe("整页状态：原因与可执行动作（R1）", () => {
  it("没有起点：进入工作台说明原因，不读任务范围、不用 HEAD 补缺；可查看普通历史或返回 Cliora", async () => {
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
  });

  it("读取失败：说明失败并可重新读取，不出现空任务", async () => {
    mocks.api.taskReview.mockRejectedValueOnce({ code: "git_failed", message: "git rev-list 失败：磁盘不可读。" });
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    const title = await within(workbench()!).findByText("读取任务范围失败", {}, { timeout: 8000 });
    const state = title.closest<HTMLElement>(".review-state")!;
    expect(state.textContent).toContain("磁盘不可读");
    expect(within(workbench()!).queryByText("这个任务没有净改动")).toBeNull();
    await fireEvent.click(within(state).getByRole("button", { name: "重新读取" }));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
    expect(mocks.api.taskReview).toHaveBeenCalledTimes(2);
  });

  it("任务范围失效：说明失效并给出重新读取与返回 Cliora", async () => {
    mocks.api.taskReview.mockRejectedValue({ code: "task_baseline_missing", message: "起点提交已不在仓库里。" });
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    const title = await within(workbench()!).findByText("任务范围已失效", {}, { timeout: 8000 });
    const state = title.closest<HTMLElement>(".review-state")!;
    expect(within(state).getByRole("button", { name: "重新读取" })).toBeTruthy();
    expect(within(state).getByRole("button", { name: "返回 Cliora" })).toBeTruthy();
    // 不回退到 HEAD 或主检出读取别的范围。
    for (const call of mocks.api.taskReview.mock.calls) expect(call[1]).toBe(BASELINE);
    expect(mocks.api.openRepository.mock.calls.every((call) => call[0] === WORKTREE)).toBe(true);
  });


  it("来源失效：返回被原生拒绝为 source_expired 后，工作台说明原因，关闭此来源即使原生也报失效仍能移除", async () => {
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
  });

  it("关闭来源时原生报其他错误：来源保留并报错", async () => {
    mocks.api.clioraReviewForget.mockRejectedValue({ code: "io_failed", message: "写入来源记录失败。" });
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
    const details = await openHeadDetails();
    await fireEvent.click(within(details).getByRole("button", { name: "关闭此审查来源" }));
    await waitFor(() => expect(mocks.api.clioraReviewForget).toHaveBeenCalledWith(REVIEW_A, SESSION_A));
    expect((await screen.findAllByText(/写入来源记录失败/)).length).toBeGreaterThan(0);
    expect(clioraReview.sources.map((item) => item.reviewId)).toEqual([REVIEW_A]);
  });

  it("版本不兼容：说明需要升级后重新发起，不显示伪造的任务内容", async () => {
    mocks.api.clioraReviewReturn.mockRejectedValueOnce({ code: "unsupported_version", message: "Cliora 不接受这个协议版本。" });
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    await waitFor(() => expect(completionAction("return")).toBeTruthy());
    await fireEvent.click(completionAction("return")!);
    const title = await within(workbench()!).findByText("审查协议版本不兼容", {}, { timeout: 8000 });
    expect(title.closest(".review-state")!.textContent).toContain("升级");
    expect(workbench()!.querySelector('[role="listbox"][aria-label="任务文件"]')?.closest("[hidden]") ?? null).toBeNull();
  });

  it("关闭唯一来源后：审查视图说明没有来源并给出回到改动，仓库保持打开", async () => {
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
    const details = await openHeadDetails();
    await fireEvent.click(within(details).getByRole("button", { name: "关闭此审查来源" }));
    await waitFor(() => expect(mocks.api.clioraReviewForget).toHaveBeenCalledWith(REVIEW_A, SESSION_A));
    await waitFor(() => expect(clioraReview.sources).toHaveLength(0));
    // 没有其他来源可冒充当前任务；如果审查视图仍在，它只说明「没有来源」。
    if (activeViewId() === "review") {
      const title = await within(workbench()!).findByText("没有审查来源");
      await fireEvent.click(within(title.closest<HTMLElement>(".review-state")!).getByRole("button", { name: "回到改动" }));
    }
    await waitFor(() => expect(activeViewId()).toBe("changes"));
    expect(mocks.api.openRepository).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ *
 * T4：阅读位置在模式切换、抽屉、栏宽与窄窗口重排后保持；失效撤销逐文件说明原因。
 * ------------------------------------------------------------------ */

function workbenchProps(overrides: Record<string, unknown> = {}) {
  return {
    opened: openedAt(WORKTREE),
    active: true,
    request: { baseline: BASELINE, origin: "cliora" as const, nonce: 1 },
    nextId: () => 7,
    fullFile: false,
    onFullFile: vi.fn(),
    onGeneration: vi.fn(),
    reviewed: new Set<string>(),
    onToggleReview: vi.fn(),
    onAddComment: vi.fn(),
    onEditComment: vi.fn(),
    onDeleteComment: vi.fn(),
    workbenchId: REVIEW_A,
    ...overrides,
  };
}

function queueSelected(): string | null {
  return document.querySelector<HTMLElement>('[role="listbox"][aria-label="任务文件"] [aria-selected="true"]')?.dataset.path ?? null;
}

function queueRow(path: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`.review-workbench .review-outline-row[data-path="${path}"]`);
  if (!row) throw new Error(`目录里没有 ${path}`);
  return row;
}

/** 让工作台量到指定宽度：clientWidth 读数 + 手动触发 ResizeObserver。 */
function stubWorkbenchWidth(initial: number) {
  let width = initial;
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains("review-layout") ? width : (original?.get?.call(this) ?? 0);
    },
  });
  return {
    async set(next: number) {
      width = next;
      const layout = document.querySelector<HTMLElement>(".review-layout");
      for (const callback of [...callbacks]) callback(layout ? [{ target: layout } as unknown as ResizeObserverEntry] : [], {} as ResizeObserver);
      await tick();
    },
    restore() {
      if (original) Object.defineProperty(HTMLElement.prototype, "clientWidth", original);
      vi.unstubAllGlobals();
    },
  };
}

describe("阅读位置与响应式重排（R3）", () => {
  it("意见抽屉是右侧覆盖层：开合与栏宽调整都不卸载差异、不改当前文件", async () => {
    render(ReviewWorkbench, { props: workbenchProps() });
    await waitFor(() => expect(queueSelected()).toBe("src/a.ts"));
    await fireEvent.click(queueRow("src/b.ts"));
    await waitFor(() => expect(queueSelected()).toBe("src/b.ts"));
    const stack = document.querySelector(".review-workbench .multi-stack");
    expect(stack).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "查看意见列表" }));
    expect(document.querySelector(".review-body")?.getAttribute("data-drawer")).toBe("open");
    // 覆盖层自带关闭按钮。
    await fireEvent.click(screen.getByRole("button", { name: "关闭意见列表" }));
    expect(document.querySelector(".review-body")?.getAttribute("data-drawer")).toBeNull();
    expect(document.querySelector(".review-workbench .multi-stack")).toBe(stack);
    await fireEvent.keyDown(screen.getByRole("separator", { name: "调整任务文件栏宽度" }), { key: "ArrowRight" });
    expect(queueSelected()).toBe("src/b.ts");
    expect(document.querySelector(".review-workbench .multi-stack")).toBe(stack);
    globalThis.localStorage?.removeItem("twiglane.taskFilesWidth");
  });

  it("滚动锚点按来源保存：切到另一个来源再切回，恢复到原来的文件与块内位置", async () => {
    const props = workbenchProps();
    const { rerender } = render(ReviewWorkbench, { props });
    await waitFor(() => expect(queueSelected()).toBe("src/a.ts"));
    const scroller = () => document.querySelector<HTMLElement>(".review-workbench .multi-stack-scroll")!;
    await waitFor(() => expect(scroller()).toBeTruthy());
    // 用户滚到第二个文件块里 72px 处（未测量的块按 220px + 8px 间距估算）。
    await fireEvent.wheel(scroller());
    scroller().scrollTop = 300;
    await fireEvent.scroll(scroller());
    await waitFor(() => expect(queueSelected()).toBe("src/b.ts"));

    await rerender({ ...props, workbenchId: REVIEW_B });
    await waitFor(() => expect(workbenchState(REVIEW_A).scrollAnchor).toEqual({ path: "src/b.ts", offset: 72 }));
    await rerender({ ...props, workbenchId: REVIEW_A });
    await waitFor(() => expect(queueSelected()).toBe("src/b.ts"));
    await waitFor(() => expect(scroller().scrollTop).toBe(300));
  });

  it("收起左栏只改布局：队列保活、当前文件不变，展开后原样回来", async () => {
    render(ReviewWorkbench, { props: workbenchProps() });
    await waitFor(() => expect(queueSelected()).toBe("src/a.ts"));
    await fireEvent.click(queueRow("src/c.ts"));
    const toggle = screen.getByRole("button", { name: "收起目录" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(toggle);
    const layout = document.querySelector<HTMLElement>(".review-layout")!;
    expect(layout.classList.contains("queue-hidden")).toBe(true);
    // 队列没有卸载：选择仍在 DOM 里，差异仍是同一个文件。
    expect(queueSelected()).toBe("src/c.ts");
    await fireEvent.click(screen.getByRole("button", { name: "展开目录" }));
    expect(layout.classList.contains("queue-hidden")).toBe(false);
    expect(queueSelected()).toBe("src/c.ts");
  });

  it("三档重排：宽 → 中 → 窄，窄档文件队列是抽屉，选好文件后收起；重排后当前文件不变", async () => {
    const width = stubWorkbenchWidth(1280);
    try {
      render(ReviewWorkbench, { props: workbenchProps() });
      await waitFor(() => expect(queueSelected()).toBe("src/a.ts"));
      const layout = document.querySelector<HTMLElement>(".review-layout")!;
      await waitFor(() => expect(layout.dataset.tier).toBe("wide"));
      await fireEvent.click(queueRow("src/b.ts"));

      await width.set(900);
      await waitFor(() => expect(layout.dataset.tier).toBe("medium"));
      expect(layout.classList.contains("queue-hidden")).toBe(false);
      expect(queueSelected()).toBe("src/b.ts");

      await width.set(640);
      await waitFor(() => expect(layout.dataset.tier).toBe("narrow"));
      // 窄档默认收起文件队列，主区全宽；当前文件不变。
      expect(layout.classList.contains("queue-hidden")).toBe(true);
      expect(queueSelected()).toBe("src/b.ts");
      const open = screen.getByRole("button", { name: "打开文件目录" });
      await fireEvent.click(open);
      expect(layout.classList.contains("queue-hidden")).toBe(false);
      await fireEvent.click(queueRow("src/c.ts"));
      await waitFor(() => expect(layout.classList.contains("queue-hidden")).toBe(true));
      expect(queueSelected()).toBe("src/c.ts");

      // 回到宽档：队列重新常驻，选择保持。
      await width.set(1280);
      await waitFor(() => expect(layout.dataset.tier).toBe("wide"));
      expect(layout.classList.contains("queue-hidden")).toBe(false);
      expect(queueSelected()).toBe("src/c.ts");
    } finally {
      width.restore();
    }
  });

});

describe("失效撤销逐文件说明原因（R3）", () => {
  it("内容变化 / 路径消失 / 无法确认只撤销对应文件并在队列行说明原因；重新标记后原因消失", async () => {
    mocks.api.taskReviewToken.mockImplementation(async (_w: string, baseline: string, _h: string, path: string) => ({
      generation: 4,
      path,
      baselineOid: baseline,
      state: "current",
      token: `tok:${path}`,
      status: "modified",
      untracked: false,
      message: "已确认当前快照。",
    }));
    mocks.api.taskReview.mockImplementation(async (_worktree: string, baseline: string) => taskFor(baseline, ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]));
    await coldStart(reviewUrl(REVIEW_A, SESSION_A, BASELINE));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));
    for (const path of ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]) {
      await fireEvent.click(within(taskRow(path)).getByRole("checkbox", { name: `已看 ${path}` }));
      await waitFor(() => expect((within(taskRow(path)).getByRole("checkbox", { name: `已看 ${path}` }) as HTMLInputElement).checked).toBe(true));
    }

    // 重验：a 内容变了，b 不再有净改动，c 读不出快照，d 不变。
    mocks.api.taskReviewToken.mockImplementation(async (_w: string, baseline: string, _h: string, path: string) => {
      if (path === "src/c.ts") throw { code: "io", message: "读取失败" };
      const base = { generation: 4, path, baselineOid: baseline, status: "modified", untracked: false };
      if (path === "src/a.ts") return { ...base, state: "current", token: "tok:new", message: "已确认当前快照。" };
      if (path === "src/b.ts") return { ...base, state: "unchanged", token: null, message: "这条路径相对起点没有净变化，不能标记已审阅。" };
      return { ...base, state: "current", token: `tok:${path}`, message: "已确认当前快照。" };
    });
    await switchView("history");
    await switchView("review");

    await waitFor(() => expect(taskRow("src/a.ts").querySelector(".file-tag.revoked")?.textContent).toContain("内容变化"));
    expect(taskRow("src/b.ts").querySelector(".file-tag.revoked")?.textContent).toContain("路径消失");
    expect(taskRow("src/b.ts").querySelector(".file-tag.revoked")?.getAttribute("title")).toContain("没有净变化");
    expect(taskRow("src/c.ts").querySelector(".file-tag.revoked")?.textContent).toContain("无法确认");
    expect(taskRow("src/c.ts").querySelector(".file-tag.revoked")?.getAttribute("title")).toContain("读取失败");
    // 只影响对应文件：d 仍已审阅、没有撤销说明。
    expect(taskRow("src/d.ts").querySelector(".file-tag.revoked")).toBeNull();
    expect((within(taskRow("src/d.ts")).getByRole("checkbox", { name: "已看 src/d.ts" }) as HTMLInputElement).checked).toBe(true);
    expect(within(workbench()!).getByLabelText("已看 1 个，共 4 个任务文件")).toBeTruthy();
    // 原因带图标与文字，不只靠颜色。
    expect(taskRow("src/a.ts").querySelector(".file-tag.revoked svg, .file-tag.revoked .icon")).toBeTruthy();

    // 重新标记 a：说明消失，其他文件的说明保留。
    mocks.api.taskReviewToken.mockImplementation(async (_w: string, baseline: string, _h: string, path: string) => ({
      generation: 4, path, baselineOid: baseline, state: "current", token: "tok:new", status: "modified", untracked: false, message: "已确认当前快照。",
    }));
    await fireEvent.click(within(taskRow("src/a.ts")).getByRole("checkbox", { name: "已看 src/a.ts" }));
    await waitFor(() => expect(taskRow("src/a.ts").querySelector(".file-tag.revoked")).toBeNull());
    expect(taskRow("src/b.ts").querySelector(".file-tag.revoked")).toBeTruthy();
  });
});

describe("审查抽屉/浮层 Esc 分层与目录精修（T2）", () => {
  const iconPaths = (node: Element | null) =>
    [...(node?.querySelectorAll("svg.icon path") ?? [])].map((el) => el.getAttribute("d")).join("|");

  it("ReviewWorkbench 意见抽屉按 Esc 关闭并归还焦点至触发按钮，图标使用 message-square", async () => {
    mocks.api.taskReview.mockResolvedValue(taskFor(BASELINE, ["src/a.ts"]));
    mocks.api.loadTaskDiff.mockImplementation(async (_w: string, _b: string, _h: string, path: string) => diffFor(path));

    render(ReviewWorkbench, {
      props: {
        active: true,
        visible: true,
        opened: openedAt(WORKTREE),
        request: { baseline: BASELINE, origin: "cliora" as const, nonce: 1 },
        workbenchId: REVIEW_A,
        nextId: () => 1,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
        comments: [
          {
            id: "c-1",
            anchor: { path: "src/a.ts", hunkIndex: 0, kind: "add", oldNo: null, newNo: 2, quote: "+src/a.ts" },
            body: "检查边界情况",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        onAddComment: vi.fn(),
        onEditComment: vi.fn(),
        onDeleteComment: vi.fn(),
      },
    });

    const toggle = await screen.findByRole("button", { name: "查看意见列表" });
    expect(iconPaths(toggle)).toBe(ICONS["message-square"].join("|"));

    await fireEvent.click(toggle);
    expect(await screen.findByLabelText("意见列表")).toBeTruthy();

    // 若上层存在 [data-modal-backdrop]、.modal-backdrop、.popover、.context-menu、.menu 或 [role="menu"]，抽屉均让出 Esc 不关闭
    for (const setup of [
      () => {
        const el = document.createElement("div");
        el.setAttribute("data-modal-backdrop", "");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.className = "modal-backdrop";
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.className = "popover";
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.className = "context-menu";
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.className = "menu";
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "menu");
        return el;
      },
    ]) {
      const overlay = setup();
      document.body.appendChild(overlay);
      await fireEvent.keyDown(window, { key: "Escape" });
      await tick();
      expect(screen.queryByLabelText("意见列表")).toBeTruthy();
      overlay.remove();
    }

    // 无上层弹窗时按 Esc 关闭抽屉并将焦点归还给触发按钮
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(screen.queryByLabelText("意见列表")).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it("ReviewCommentsDrawer 在后台非活动或处于 inert / aria-hidden / 隐藏视图内时不拦截 Esc", async () => {
    const onClose = vi.fn();
    const { rerender, unmount } = render(ReviewCommentsDrawer, {
      props: {
        comments: [],
        active: false,
        onClose,
      },
    });
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(onClose).not.toHaveBeenCalled();

    // 切回 active=true 但包裹在隐藏的 .workbench-view[data-active="false"] 中仍不拦截 Esc
    const hiddenView = document.createElement("div");
    hiddenView.className = "workbench-view";
    hiddenView.setAttribute("data-active", "false");
    document.body.appendChild(hiddenView);
    unmount();

    const hiddenDrawer = render(ReviewCommentsDrawer, {
      target: hiddenView,
      props: { comments: [], active: true, onClose },
    });
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(onClose).not.toHaveBeenCalled();

    // inert 或 aria-hidden 容器内同样不拦截
    hiddenView.setAttribute("data-active", "true");
    hiddenView.setAttribute("inert", "");
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(onClose).not.toHaveBeenCalled();

    hiddenView.removeAttribute("inert");
    hiddenView.setAttribute("aria-hidden", "true");
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(onClose).not.toHaveBeenCalled();

    // 恢复前台可见后 Esc 正常触发关闭
    hiddenView.removeAttribute("aria-hidden");
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(onClose).toHaveBeenCalledTimes(1);

    hiddenDrawer.unmount();
    hiddenView.remove();
    void rerender;
  });

  it("ReviewPopover 与 ReviewSourceCard 在上层模态弹窗打开时让出 Esc 不截获", async () => {
    const content = createRawSnippet<[() => void]>(() => ({
      render: () => "<p>浮层详情内容</p>",
    }));
    const { unmount } = render(ReviewPopover, {
      props: {
        id: "test-review-popover",
        label: "测试详情",
        text: "详情",
        children: content,
      },
    });

    const popoverTrigger = screen.getByRole("button", { name: "详情" });
    await fireEvent.click(popoverTrigger);
    expect(screen.getByRole("dialog", { name: "测试详情" })).toBeTruthy();

    const modalBackdrop = document.createElement("div");
    modalBackdrop.className = "modal-backdrop";
    document.body.appendChild(modalBackdrop);

    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    try {
      await fireEvent.keyDown(window, { key: "Escape" });
      await tick();
      expect(screen.getByRole("dialog", { name: "测试详情" })).toBeTruthy();
      expect(bubbleSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", bubbleSpy);
    }

    modalBackdrop.remove();
    // 处于隐藏视图或 inert 容器中同样不截获 Esc
    const inertWrapper = document.createElement("div");
    inertWrapper.className = "workbench-view";
    inertWrapper.setAttribute("data-active", "false");
    document.body.appendChild(inertWrapper);
    const hiddenPopover = render(ReviewPopover, {
      target: inertWrapper,
      props: {
        id: "hidden-review-popover",
        label: "后台详情",
        text: "后台详情按钮",
        children: content,
      },
    });
    await fireEvent.click(within(inertWrapper).getByRole("button", { name: "后台详情按钮" }));
    expect(within(inertWrapper).getByRole("dialog", { name: "后台详情" })).toBeTruthy();
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(within(inertWrapper).getByRole("dialog", { name: "后台详情" })).toBeTruthy();
    hiddenPopover.unmount();
    inertWrapper.remove();

    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(screen.queryByRole("dialog", { name: "测试详情" })).toBeNull();
    expect(document.activeElement).toBe(popoverTrigger);
    unmount();

    // ReviewSourceCard 同理在上层弹窗存在时让出 Esc
    render(ReviewSourceCard, {
      props: {
        entries: [
          {
            reviewId: REVIEW_A,
            repoName: "demo",
            projectLabel: "项目 A",
            active: true,
            inCurrentRepo: true,
            order: "最新发起",
            acceptedLabel: "刚刚",
            acceptedAt: 2,
            comments: 0,
            unsent: 0,
            drafts: 0,
            reviewed: 0,
            total: 1,
            hue: 120,
            badge: "D",
            details: [],
          },
          {
            reviewId: REVIEW_B,
            repoName: "other",
            projectLabel: "项目 B",
            active: false,
            inCurrentRepo: false,
            order: "较早发起",
            acceptedLabel: "1 分钟前",
            acceptedAt: 1,
            comments: 0,
            unsent: 0,
            drafts: 0,
            reviewed: 0,
            total: 1,
            hue: 260,
            badge: "O",
            details: [],
          },
        ],
        onChoose: vi.fn(),
        onClose: vi.fn(),
      },
    });

    const sourceTrigger = screen.getByRole("button", { name: "选择 Cliora 审查来源" });
    await fireEvent.click(sourceTrigger);
    expect(screen.getByRole("dialog", { name: "审查来源" })).toBeTruthy();

    const backdrop2 = document.createElement("div");
    backdrop2.setAttribute("data-modal-backdrop", "");
    document.body.appendChild(backdrop2);
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(screen.getByRole("dialog", { name: "审查来源" })).toBeTruthy();

    backdrop2.remove();
    await fireEvent.keyDown(window, { key: "Escape" });
    await tick();
    expect(screen.queryByRole("dialog", { name: "审查来源" })).toBeNull();
    expect(document.activeElement).toBe(sourceTrigger);
  });

  it("ReviewOutline 补齐搜索清除按钮并使用 message-square 意见图标", async () => {
    const onQuery = vi.fn();
    render(ReviewOutline, {
      props: {
        rows: [
          {
            path: "src/a.ts",
            originalPath: null,
            staged: "none",
            unstaged: "modified",
            untracked: false,
            unmerged: false,
            side: "unstaged",
          },
        ],
        total: 1,
        query: "src",
        onQuery,
        current: "src/a.ts",
        viewed: new Set<string>(),
        commentCounts: new Map([["src/a.ts", 2]]),
        onSelect: vi.fn(),
      },
    });

    const clearBtn = screen.getByRole("button", { name: "清除搜索关键词" });
    await fireEvent.click(clearBtn);
    expect(onQuery).toHaveBeenCalledWith("");

    const commentBadge = document.querySelector(".review-outline-comments");
    expect(iconPaths(commentBadge)).toBe(ICONS["message-square"].join("|"));
  });

  it("ReviewWorkbench 继承并持久化 codePrefs.diffLayout，重开后自动恢复并排/统一偏好", async () => {
    setDiffLayout("split");

    const first = render(ReviewWorkbench, {
      props: {
        opened: openedAt(WORKTREE),
        active: true,
        request: { baseline: BASELINE, origin: "cliora", nonce: 1 },
        workbenchId: REVIEW_A,
        nextId: () => 1,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
      },
    });

    const splitBtn = await screen.findByRole("button", { name: "并排" });
    const unifiedBtn = screen.getByRole("button", { name: "统一" });
    expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
    expect(unifiedBtn.getAttribute("aria-pressed")).toBe("false");

    // 切回统一视图并验证持久化写回 codePrefs 与 localStorage
    await fireEvent.click(unifiedBtn);
    await waitFor(() => expect(unifiedBtn.getAttribute("aria-pressed")).toBe("true"));
    expect(codePrefs.diffLayout).toBe("unified");
    expect(JSON.parse(localStorage.getItem(CODE_PREFS_STORAGE_KEY)!).diffLayout).toBe("unified");

    // 切回并排视图并模拟重启（卸载并清空内存 workbench store，保留持久化 codePrefs）
    await fireEvent.click(splitBtn);
    await waitFor(() => expect(splitBtn.getAttribute("aria-pressed")).toBe("true"));
    expect(codePrefs.diffLayout).toBe("split");
    expect(JSON.parse(localStorage.getItem(CODE_PREFS_STORAGE_KEY)!).diffLayout).toBe("split");

    first.unmount();
    resetReviewWorkbench();

    render(ReviewWorkbench, {
      props: {
        opened: openedAt(WORKTREE),
        active: true,
        request: { baseline: BASELINE, origin: "cliora", nonce: 2 },
        workbenchId: REVIEW_B,
        nextId: () => 2,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
      },
    });

    const restoredSplit = await screen.findByRole("button", { name: "并排" });
    expect(restoredSplit.getAttribute("aria-pressed")).toBe("true");
  });

  it("ReviewWorkbench 保活期间外部更新 codePrefs.diffLayout 与多来源切换均保持最新全局布局，不被旧来源快照回滚", async () => {
    const view = render(ReviewWorkbench, {
      props: {
        opened: openedAt(WORKTREE),
        active: true,
        request: { baseline: BASELINE, origin: "cliora", nonce: 1 },
        workbenchId: REVIEW_A,
        nextId: () => 1,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
      },
    });

    const unifiedBtn = await screen.findByRole("button", { name: "统一" });
    const splitBtn = screen.getByRole("button", { name: "并排" });
    expect(unifiedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(splitBtn.getAttribute("aria-pressed")).toBe("false");
    // REVIEW_A 的内存快照此时记录的是 unified
    await waitFor(() => expect(workbenchState(REVIEW_A).diffMode).toBe("unified"));

    // 保活退到后台时外部视图（例如改动视图）修改全局布局偏好为 split
    await view.rerender({
      opened: openedAt(WORKTREE),
      active: false,
      request: { baseline: BASELINE, origin: "cliora", nonce: 1 },
      workbenchId: REVIEW_A,
      nextId: () => 2,
      fullFile: false,
      onFullFile: vi.fn(),
      onGeneration: vi.fn(),
    });
    setDiffLayout("split");

    // 切回前台时工作台实时呈现最新全局布局 split，而非停留在旧本地状态
    await view.rerender({
      opened: openedAt(WORKTREE),
      active: true,
      request: { baseline: BASELINE, origin: "cliora", nonce: 1 },
      workbenchId: REVIEW_A,
      nextId: () => 3,
      fullFile: false,
      onFullFile: vi.fn(),
      onGeneration: vi.fn(),
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "并排" }).getAttribute("aria-pressed")).toBe("true"));

    // 切到来源 B 并改回 unified，此时 REVIEW_B 记下 unified，REVIEW_A 仍留有较早的快照
    await view.rerender({
      opened: openedAt(WORKTREE),
      active: true,
      request: { baseline: BASELINE_B, origin: "cliora", nonce: 2 },
      workbenchId: REVIEW_B,
      nextId: () => 4,
      fullFile: false,
      onFullFile: vi.fn(),
      onGeneration: vi.fn(),
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "并排" }).getAttribute("aria-pressed")).toBe("true"));
    await fireEvent.click(screen.getByRole("button", { name: "统一" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "统一" }).getAttribute("aria-pressed")).toBe("true"));
    expect(codePrefs.diffLayout).toBe("unified");

    // 在来源 B 切到 split 后再切回来源 A：不能被 REVIEW_A 旧快照回滚为 unified
    await fireEvent.click(screen.getByRole("button", { name: "并排" }));
    await waitFor(() => expect(codePrefs.diffLayout).toBe("split"));

    await view.rerender({
      opened: openedAt(WORKTREE),
      active: true,
      request: { baseline: BASELINE, origin: "cliora", nonce: 3 },
      workbenchId: REVIEW_A,
      nextId: () => 5,
      fullFile: false,
      onFullFile: vi.fn(),
      onGeneration: vi.fn(),
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "并排" }).getAttribute("aria-pressed")).toBe("true"));
    expect(codePrefs.diffLayout).toBe("split");
    expect(workbenchState(REVIEW_A).diffMode).toBe("split");
  });

  it("ReviewWorkbench 透传 onCopyText 至 MultiFileDiff，右键复制 Patch 走统一回调", async () => {
    mocks.api.loadTaskDiff.mockImplementationOnce(async (_worktree: string, _base: string, _head: string, path: string) => ({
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
      hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: true, startLine: 0, lineCount: 3 }],
      lines: [
        { kind: "hunk", text: "@@ -1,1 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
        { kind: "context", text: " keep", oldNo: 1, newNo: 1, hunkIndex: 0 },
        { kind: "add", text: "+" + path, oldNo: null, newNo: 2, hunkIndex: 0 },
      ],
      offset: 0,
      totalLines: 3,
    }));

    const onCopyText = vi.fn();
    render(ReviewWorkbench, {
      props: {
        opened: openedAt(WORKTREE),
        active: true,
        request: { baseline: BASELINE, origin: "cliora", nonce: 1 },
        workbenchId: REVIEW_A,
        nextId: () => 1,
        fullFile: false,
        onFullFile: vi.fn(),
        onGeneration: vi.fn(),
        onCopyText,
      },
    });

    const diffLine = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('.multi-file[data-path="src/a.ts"] .diff-line.add');
      expect(node).toBeTruthy();
      return node!;
    });

    await fireEvent.contextMenu(diffLine, { clientX: 80, clientY: 60 });
    const copySubmenuTrigger = await screen.findByRole("menuitem", { name: "复制" });
    await fireEvent.click(copySubmenuTrigger);
    const copyPatchBtn = await screen.findByRole("menuitem", { name: /此块差异（Patch）/ });
    await fireEvent.click(copyPatchBtn);

    expect(onCopyText).toHaveBeenCalledTimes(1);
    expect(onCopyText).toHaveBeenCalledWith(expect.stringContaining("@@ -1,1 +1,2 @@"), "此块差异（Patch）");
    expect(onCopyText.mock.calls[0][0]).toContain("+src/a.ts");
  });
});

describe("本地独立审阅与 Cliora 来源共存隔离（R10）", () => {
  it("无 Cliora 深链时可从左栏发起本地工作区独立审阅、标记已看、导出 Markdown，且不触发 Cliora 回执", async () => {
    mocks.saveMarkdownFile.mockResolvedValue("C:/work/review.md");
    mocks.api.saveReviewMarkdown.mockResolvedValue({ path: "C:/work/review.md", byteLen: 128 });
    render(App);
    // 打开最近仓库进入改动视图
    const recentBtn = await screen.findByRole("button", { name: /demo/ });
    await fireEvent.click(recentBtn);
    await waitFor(() => expect(activeViewId()).toBe("changes"));

    // 通过改动视图左栏头部「更多工作区工具」菜单发起本地独立审阅
    const toolsBtn = await waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-pane-tools]');
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.click(toolsBtn);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "本地审阅工作区改动" }));

    await waitFor(() => expect(activeViewId()).toBe("review"));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));

    // 底部完成栏显示本地审阅专属动作（复制 Markdown / 导出 Markdown / 关闭本地审阅），不显示 Cliora 动作
    const exportBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-completion [data-completion-action="export-markdown"]');
    const copyBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-completion [data-completion-action="copy-markdown"]');
    const closeBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-completion [data-completion-action="close-local"]');
    expect(exportBtn).toBeTruthy();
    expect(copyBtn).toBeTruthy();
    expect(closeBtn).toBeTruthy();
    expect(completionAction("feedback")).toBeNull();
    expect(completionAction("return")).toBeNull();

    // 标记当前文件为已看并导出 Markdown
    const toggleReviewedBtn = workbench()!.querySelector<HTMLButtonElement>('[data-review-toggle]');
    if (toggleReviewedBtn) {
      await fireEvent.click(toggleReviewedBtn);
    }
    await fireEvent.click(exportBtn!);
    await waitFor(() => expect(mocks.api.saveReviewMarkdown).toHaveBeenCalledTimes(1));
    expect(mocks.api.saveReviewMarkdown.mock.calls[0][0]).toBe("C:/work/review.md");
    expect(mocks.api.saveReviewMarkdown.mock.calls[0][1]).toContain("src/a.ts");
    expect(mocks.api.clioraReviewReceipt).not.toHaveBeenCalled();
    expect(mocks.api.clioraReviewReturn).not.toHaveBeenCalled();
  });

  it("Cliora 审查与本地独立审阅在同一仓库共存时可互相切换，关闭本地审阅不影响 Cliora 来源", async () => {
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
  });

  it("R10（Finding #6）：本地独立审阅头部「详情」浮层不重复渲染来源字段与「关闭本地审阅」按钮", async () => {
    render(App);
    const recentBtn = await screen.findByRole("button", { name: /demo/ });
    await fireEvent.click(recentBtn);
    await waitFor(() => expect(activeViewId()).toBe("changes"));

    const toolsBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-pane-tools]')!;
    await fireEvent.click(toolsBtn);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "本地审阅工作区改动" }));
    await waitFor(() => expect(activeViewId()).toBe("review"));
    await waitFor(() => expect(selectedTaskPath()).toBe("src/a.ts"));

    const details = await openHeadDetails();
    const closeButtons = within(details).getAllByRole("button", { name: "关闭本地审阅" });
    expect(closeButtons, "详情浮层内仅保留一处关闭本地审阅按钮").toHaveLength(1);
    const sourceTerms = [...details.querySelectorAll("dt")].filter((dt) => dt.textContent?.trim() === "来源");
    expect(sourceTerms, "详情浮层内仅保留一处来源条目").toHaveLength(1);
    expect(details.textContent).toContain(WORKTREE);
    expect(details.textContent).not.toContain("Cliora");
    expect(workbench()!.querySelector(".review-head")?.getAttribute("aria-label")).toBe("本地审阅范围");
    expect(workbench()!.querySelector(".review-head")?.textContent).not.toContain("任务净差异");
    expect(workbench()!.querySelector(".review-progress")?.getAttribute("title")).not.toContain("Cliora");
    expect(workbench()!.querySelector(".review-progress")?.getAttribute("aria-label")).toBe("已看 0 个，共 3 个文件");
    expect(workbench()!.querySelector('.review-outline-list[role="listbox"]')?.getAttribute("aria-label")).toBe("文件");
    expect(workbench()!.querySelector("#task-file-search")?.getAttribute("aria-label")).toBe("搜索文件");
  });

  it("R11（Finding #2）：SSH 远端仓库存在 Cliora 远程审查时，与本地独立审阅共存且可通过来源切换器切回远端 Cliora", async () => {
    const REMOTE_KEY = "ssh://prod-host/srv/app";
    const REMOTE_REVIEW_ID = "remote-rev-1234";
    const remoteOpened = {
      summary: { name: "app", path: REMOTE_KEY, remote: true, host: "prod-host", remotePath: "/srv/app" },
      generation: 4,
      snapshot,
      draft: "",
      watchDegraded: false,
    };
    mocks.api.getSettings.mockResolvedValue({
      theme: "dark",
      panelWidths: { sidebar: 256, files: 360 },
      git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
      recent: [{ name: "app", path: REMOTE_KEY, openedAtMs: 1, remote: true, host: "prod-host", remotePath: "/srv/app" }],
      settingsWarning: null,
    });
    mocks.api.openRepository.mockResolvedValue(remoteOpened);
    mocks.api.remoteRepositoryState.mockImplementation((key: string) =>
      key === REMOTE_KEY
        ? {
            sessionId: "remote-sess-1",
            hostId: "prod-host",
            host: "prod-host",
            path: "/srv/app",
            connected: true,
            status: "connected",
            reviewId: REMOTE_REVIEW_ID,
            reviewBaseline: BASELINE,
            features: ["commitOptions"],
          }
        : null,
    );
    mocks.api.onRemoteStateChange.mockResolvedValue(() => {});

    render(App);
    const recentBtn = await screen.findByRole("button", { name: /app/ });
    await fireEvent.click(recentBtn);
    await waitFor(() => expect(activeViewId()).toBe("changes"));

    // 在 SSH 远端仓库上发起本地独立工作区审阅
    const toolsBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-pane-tools]')!;
    await fireEvent.click(toolsBtn);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "本地审阅工作区改动" }));
    await waitFor(() => expect(activeViewId()).toBe("review"));

    // 确认此时处于本地独立审阅模式
    expect(document.querySelector('.workbench-view[data-active="true"] .review-completion [data-completion-action="export-markdown"]')).toBeTruthy();

    // 顶部来源切换器仍然保留 Cliora 远程审查来源，共存可切回
    const sourceTrigger = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-source-trigger');
    expect(sourceTrigger, "SSH 远端 Cliora 与本地审阅共存时应显示来源切换按钮").toBeTruthy();
    await fireEvent.click(sourceTrigger!);
    const sourceDialog = await screen.findByRole("dialog", { name: "审查来源" });
    expect(sourceDialog.querySelector('[data-local-review-source]')).toBeTruthy();
    const remoteSwitch = sourceDialog.querySelector<HTMLButtonElement>(
      `[data-remote-review-source="${REMOTE_REVIEW_ID}"] .review-source-switch`,
    );
    expect(remoteSwitch, "来源菜单内应列出 Cliora 远程审查来源").toBeTruthy();

    // 点击远端 Cliora 来源：切回远端 Cliora 完成栏（不再显示本地导出按钮），且不触发本地遗忘
    await fireEvent.click(remoteSwitch!);
    await waitFor(() =>
      expect(document.querySelector('.workbench-view[data-active="true"] .review-completion [data-completion-action="export-markdown"]')).toBeNull(),
    );
    expect(completionAction("return")).toBeTruthy();
    expect(mocks.api.clioraReviewForget).not.toHaveBeenCalled();
  });
});
