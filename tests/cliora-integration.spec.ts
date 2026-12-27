/**
 * cliora 审查集成（Twiglane 接收端）：链接打开、接收回执、来源返回与竞态。
 *
 * 协议解析在 Rust 侧（cliora.rs 的单测覆盖字段与错误码），这里盯的是外壳接线：
 * 只打开链接指定的 worktree、accepted/rejected 的时机、返回时携带的结果、独立仓库
 * 没有来源。deep-link 插件用模块 mock 顶替，冷启动取 getCurrent，运行中走 onOpenUrl。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";
import { clioraReview, clioraBaseline, recordClioraCommit, resetClioraReview } from "../src/lib/cliora-review.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetReviewComments } from "../src/lib/review-comments.svelte";
import type { DiffLine, DiffResponse, FileChange, StatusSnapshot } from "../src/lib/types";

const WORKTREE = "C:/work/代码 demo";
const OTHER_WORKTREE = "C:/work/other";
const REVIEW_A = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
const REVIEW_B = "1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
const SESSION_A = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";
const SESSION_B = "2c3d4e5f-6071-4283-94a5-b6c7d8e9f0a1";
const BASELINE = "a".repeat(40);
const COMMITTED = "b".repeat(40);
const URL_A = "twiglane://review?v=2&reviewId=" + REVIEW_A + "&sessionId=" + SESSION_A + "&worktreePath=" + encodeURIComponent(WORKTREE) + "&baseline=" + BASELINE;
const URL_B = "twiglane://review?v=2&reviewId=" + REVIEW_B + "&sessionId=" + SESSION_B + "&worktreePath=" + encodeURIComponent(WORKTREE);
const WORKSPACE_HOST = "11111111-1111-4111-8111-111111111111";
const LINKED_PROJECT = "深链预览项目";
const LINKED_WORKSPACE = "22222222-2222-4222-8222-222222222222";
const LINKED_MEMBER = "33333333-3333-4333-8333-000000000000";
const LINKED_MEMBER_PATH = "/work/team/commerce";
const LINKED_SOURCE = "/work/shared.dev-workspace.json";

/** v2 项目清单链接：清单路径与来源仓库 ID 缺一不可，由 Rust 侧严格解析。 */
const WORKSPACE_URL = "twiglane://workspace?v=2&file=" + encodeURIComponent(LINKED_SOURCE) + "&repository=" + LINKED_MEMBER;

/** `attached` 由后端按本机名单与清单内容是否一致给出：一致就不再要求确认关联。 */
function linkedPreview(attached: boolean) {
  return {
    path: LINKED_SOURCE,
    digest: "digest-1",
    conflict: false,
    sourceRepositoryId: LINKED_MEMBER,
    attached,
    manifest: {
      schemaVersion: 1 as const,
      workspaceId: LINKED_WORKSPACE,
      name: LINKED_PROJECT,
      revision: 1,
      repositories: [{ id: LINKED_MEMBER, name: "commerce", locations: [{ hostId: WORKSPACE_HOST, path: LINKED_MEMBER_PATH }] }],
    },
  };
}

/**
 * 前端交给后端的返回参数：只有 Git outcome。工作区状态由后端按来源工作树读取真实 Git
 * 状态填写（src-tauri 的单测覆盖），前端不声明。
 */
function returned(
  reviewId: string,
  sessionId: string,
  outcome: "reviewed" | "committed" | "merged",
  headOid: string | null,
): [string, string, "reviewed" | "committed" | "merged", string | null] {
  return [reviewId, sessionId, outcome, headOid];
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
  const lines: DiffLine[] = [{ kind: "context", text: " row", oldNo: 1, newNo: 1, hunkIndex: 0 }];
  return {
    generation: 4,
    path,
    staged: false,
    binary: false,
    text: null,
    summary: "1 行上下文。",
    additions: 0,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,1 +1,1 @@", complete: true, stageable: true, startLine: 0, lineCount: 1 }],
    lines,
    offset: 0,
    totalLines: 1,
  };
}

/** 任务范围夹具：链接自带的起点就是 baseline，HEAD 仍是当前 HEAD。 */
function taskFor(baseline: string) {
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
    files: [
      {
        path: "src/a.ts",
        originalPath: null,
        status: "modified",
        additions: 1,
        deletions: 0,
        binary: false,
        oldSize: null,
        newSize: null,
        untracked: false,
        unmerged: false,
      },
    ],
    filesTotal: 1,
    filesTruncated: false,
    additions: 1,
    deletions: 0,
    dirty: true,
    untrackedFiles: 0,
    conflicted: false,
    empty: false,
    rangeVersion: `range-${baseline}`,
    message: "读取成功：起点之后 0 个提交，最终净改动 1 个文件。",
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
  return {
    api,
    created,
    listenEvent: vi.fn(),
    pickDirectory: vi.fn(),
    pickFile: vi.fn(),
  };
});

const deepLink = vi.hoisted(() => ({
  getCurrent: vi.fn(async (): Promise<string[] | null> => null),
  onOpenUrl: vi.fn(async (_handler: (urls: string[]) => void) => () => {}),
}));

vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: deepLink.getCurrent,
  onOpenUrl: deepLink.onOpenUrl,
}));

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";
import { remoteReviewPort as reviews } from "../src/lib/remote-worktree";

function resetMocks() {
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
  mocks.api.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
    recent: [{ name: "demo", path: "C:/work/demo", openedAtMs: 1 }],
    settingsWarning: null,
  });
  mocks.api.detectGit.mockResolvedValue({ available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" });
  mocks.api.cancelReads.mockResolvedValue(undefined);
  mocks.api.saveDraft.mockResolvedValue(undefined);
  mocks.api.setTheme.mockResolvedValue(undefined);
  mocks.api.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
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
  mocks.api.clioraReviewRequest.mockResolvedValue({
    reviewId: REVIEW_A,
    sessionId: SESSION_A,
    worktreePath: WORKTREE,
    baseline: BASELINE,
  });
  mocks.api.clioraReviewSources.mockResolvedValue(null);
  mocks.api.clioraReviewReceipt.mockResolvedValue(undefined);
  mocks.api.clioraReviewReturn.mockResolvedValue(undefined);
  // 审阅进度只影响本地标记，不参与协议结果；标记只在审查视图的任务范围里确认快照。
  mocks.api.taskReviewToken.mockResolvedValue({
    generation: 4,
    path: "src/a.ts",
    baselineOid: BASELINE,
    state: "current",
    token: "token-src-a",
    status: "modified",
    untracked: false,
    unmerged: false,
    baselineVersion: "tree:abc",
    contentVersion: "worktree:abc",
    truncated: false,
    message: "已确认这条路径的当前快照。",
  });
}

/** 等到外壳注册好 deep link 监听，返回运行中链接的处理函数。 */
async function mountShell() {
  render(App);
  await waitFor(() => expect(deepLink.onOpenUrl).toHaveBeenCalledTimes(1));
  const handler = deepLink.onOpenUrl.mock.calls[0][0] as (urls: string[]) => void;
  return handler;
}

/** 当前可见视图（切换条上 aria-current 的那一项）。 */
function activeViewId(): string | null {
  return document.querySelector<HTMLElement>('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view") ?? null;
}

/** 从起始页打开最近仓库（夹具里 openRepository 决定实际打开哪个工作树）。 */
async function openRecentRepo() {
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(document.querySelector('.workbench-view[data-active="true"] nav[aria-label="视图"]')).toBeTruthy());
}

/** 进入审查视图：深链建立来源后外壳已经在这里；恢复的来源从切换条的「审查」进入。 */
async function openReviewView() {
  if (activeViewId() !== "review") {
    const button = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="review"]');
      if (!found) throw new Error("切换条上没有审查项");
      return found;
    });
    await fireEvent.click(button);
  }
  await waitFor(() => expect(activeViewId()).toBe("review"));
}

/** 审查工作台底部完成栏里的动作按钮（送回意见 / 返回 Cliora）。 */
function completionAction(id: "feedback" | "return"): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(`.workbench-view[data-active="true"] .review-completion [data-completion-action="${id}"]`);
}

/** 返回入口只在完成栏：先进入审查视图，再点完成栏的「返回 Cliora」。 */
async function clickReturn() {
  await openReviewView();
  const button = await waitFor(() => {
    const found = completionAction("return");
    if (!found) throw new Error("完成栏没有返回入口");
    return found;
  });
  await fireEvent.click(button);
}

/**
 * 完成栏只常驻一句最关键的状态，其余分项在「详情」浮层里。读某一项时先看常驻那一句，
 * 再看详情（需要先 openCompletionDetails）。
 */
function statusOf(id: string): string {
  const main = document.querySelector(`.workbench-view[data-active="true"] .review-completion [data-status="${id}"]`);
  if (main) return main.textContent?.trim() ?? "";
  return document.querySelector(`#review-completion-details [data-detail-status="${id}"]`)?.textContent?.trim() ?? "";
}

/** 打开完成栏的详情浮层（已打开时不动）。 */
async function openCompletionDetails(): Promise<void> {
  await openReviewView();
  if (document.querySelector("#review-completion-details")) return;
  const more = await waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-completion-more');
    if (!found) throw new Error("完成栏没有详情按钮");
    return found;
  });
  await fireEvent.click(more);
  await waitFor(() => expect(document.querySelector("#review-completion-details")).toBeTruthy());
}

/** 打开审查头部的详情浮层：任务范围、来源 ID、Git 结果与「关闭此审查来源」。 */
async function openHeadDetails(): Promise<HTMLElement> {
  await openReviewView();
  const existing = document.querySelector<HTMLElement>("#review-head-details");
  if (existing) return existing;
  const trigger = await waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-details-btn');
    if (!found) throw new Error("头部没有详情按钮");
    return found;
  });
  await fireEvent.click(trigger);
  return screen.findByRole("dialog", { name: "任务范围详情" });
}

/** 打开来源卡上的来源菜单（多个来源时才有）。 */
async function openSourceMenu(): Promise<HTMLElement> {
  await openReviewView();
  await fireEvent.click(await screen.findByRole("button", { name: "选择 Cliora 审查来源" }));
  return screen.findByRole("dialog", { name: "审查来源" });
}

/** 在来源菜单里切换到指定来源。 */
async function pickSource(reviewId: string) {
  const menu = await openSourceMenu();
  const row = menu.querySelector<HTMLButtonElement>(`[data-review-source-id="${reviewId}"] .review-source-switch`);
  if (!row) throw new Error(`来源菜单里没有 ${reviewId}`);
  await fireEvent.click(row);
}

/** 读出来源菜单里的全部来源，再按 Esc 收起。 */
async function sourceMenuIds(): Promise<string[]> {
  const menu = await openSourceMenu();
  const ids = [...menu.querySelectorAll<HTMLElement>("[data-review-source-id]")].map((node) => node.dataset.reviewSourceId ?? "");
  await fireEvent.keyDown(window, { key: "Escape" });
  return ids;
}

const target = {
  targetId: "remote-a", targetRevision: "a".repeat(64), name: "服务器 A",
  host: "host-a", user: "tester", port: 22, authMethod: "key", defaultPath: "/srv/worktree",
};

const source = {
  reviewId: REVIEW_A, sessionId: SESSION_A, targetId: target.targetId, targetRevision: target.targetRevision,
  peerRevision: "b".repeat(64), peerIdentity: "c".repeat(64), worktreeIdentity: "f".repeat(64), worktreePath: "/srv/worktree", baseline: BASELINE,
};

const url = "twiglane://remote-review?" + new URLSearchParams({ v: "1", ...source }).toString();

async function openRemoteReview() {
  const key = "ssh://remote-a/srv/worktree";
  deepLink.getCurrent.mockResolvedValue([url]);
  vi.spyOn(reviews, "begin").mockResolvedValueOnce(source).mockResolvedValue(null);
  vi.spyOn(reviews, "end").mockResolvedValue();
  mocks.api.remoteTargets.mockResolvedValue([target]);
  mocks.api.openRemoteRepository.mockResolvedValueOnce({
    kind: "opened",
    repository: {
      summary: { name: "worktree", path: key, host: "服务器 A", remotePath: "/srv/worktree" },
      generation: 21,
      snapshot: { generation: 21, branch: { name: "main", detached: false, unborn: false, headOid: BASELINE, upstream: null, ahead: null, behind: null, liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false }, files: [] },
      draft: "",
      watchDegraded: false,
    },
    key, host: "服务器 A", path: "/srv/worktree", pending: null, reviewId: REVIEW_A,
  });
  mocks.api.remoteRepositoryState.mockReturnValue({ key, host: "服务器 A", path: "/srv/worktree", pending: false, reviewId: REVIEW_A, connected: true });
  mocks.api.taskReview.mockResolvedValue({ ...taskFor(BASELINE), worktree: key });
  mocks.api.loadTaskDiff.mockImplementation(async (_worktree, _base, _head, path) => diffFor(path));
  await mountShell();
  await waitFor(() => expect(activeViewId()).toBe("review"));
  await waitFor(() => expect(completionAction("return")).toBeTruthy());
}

const returnStatus = () =>
  document.querySelector<HTMLElement>('.workbench-view[data-active="true"] .review-completion-status [data-status="return"]');

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function openTaskWithDiff() {
  deepLink.getCurrent.mockResolvedValue([URL_A]);
  mocks.api.openRepository.mockResolvedValue(openedAt(WORKTREE));
  mocks.api.taskReview.mockResolvedValue(taskFor(BASELINE));
  mocks.api.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, path: string) => diffFor(path));
  await mountShell();
  await waitFor(() => expect(completionAction("return")).toBeTruthy());
  await waitFor(() => expect(document.querySelector("[data-comment-line]")).toBeTruthy(), { timeout: 8000 });
}

async function composeComment(text: string): Promise<void> {
  await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-comment-line]")!);
  const form = await screen.findByRole("form", { name: "给这一行添加意见" });
  await fireEvent.input(within(form).getByRole("textbox", { name: "意见正文" }), { target: { value: text } });
  await fireEvent.click(within(form).getByRole("button", { name: "添加意见" }));
}

beforeEach(() => {
  resetMocks();
  resetClioraReview();
  resetReviewProgress();
  resetReviewComments();
});

afterEach(() => {
  cleanup();
  resetClioraReview();
  resetReviewComments();
});

afterEach(() => vi.restoreAllMocks());

it("接收审查链接：冷启动、只处理一次、不写 Git", async () => {
  await runSteps([
    ["冷启动只打开链接指定的 worktree 并回送 accepted", async () => {
      deepLink.getCurrent.mockResolvedValue([URL_A]);
      mocks.api.openRepository.mockResolvedValue(openedAt(WORKTREE));

      await mountShell();

      await waitFor(() => expect(mocks.api.openRepository).toHaveBeenCalledWith(WORKTREE, expect.any(Number)));
      expect(mocks.api.openRepository).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_A, SESSION_A, true, null));
      expect(mocks.api.clioraReviewRequest).toHaveBeenCalledWith(URL_A);
      // 链接只能请求打开仓库：没有暂存、提交或合入调用。
      expect(mocks.api.commitChanges).not.toHaveBeenCalled();
      expect(mocks.api.startMerge).not.toHaveBeenCalled();
      // 来源建立后外壳进入审查工作台，返回入口在底部完成栏（标题栏不再有返回按钮）。
      await waitFor(() => expect(activeViewId()).toBe("review"));
      await waitFor(() => expect(completionAction("return")).toBeTruthy());
      expect(document.querySelector(".titlebar .cliora-return")).toBeNull();
    }],
    ["同一 reviewId 被冷启动与热启动各派发一次时只处理一次", async () => {
      deepLink.getCurrent.mockResolvedValue([URL_A]);
      mocks.api.openRepository.mockResolvedValue(openedAt(WORKTREE));

      const handle = await mountShell();
      // 冷启动那次已经在处理；同一条 URL 再从运行中事件来一次。
      handle([URL_A]);

      await waitFor(() => expect(mocks.api.clioraReviewRequest).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledTimes(1));
      expect(mocks.api.openRepository).toHaveBeenCalledTimes(1);
      expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_A, SESSION_A, true, null);
      // 来源只建立一次：返回入口只有一个，返回事件也只发一次。
      await waitFor(() => expect(screen.getAllByRole("button", { name: "返回 Cliora" })).toHaveLength(1));
      await fireEvent.click(screen.getByRole("button", { name: "返回 Cliora" }));
      await waitFor(() => expect(mocks.api.clioraReviewReturn).toHaveBeenCalledTimes(1));
    }],
    ["返回 cliora 携带最新提交结果，且返回本身不触发 Git 写入", async () => {
      deepLink.getCurrent.mockResolvedValue([URL_A]);
      mocks.api.openRepository.mockResolvedValue(openedAt(WORKTREE));
      await mountShell();
      await waitFor(() => expect(completionAction("return")).toBeTruthy());

      // 提交成功的记录发生在 api.ts 的成功边界（tests/api.spec.ts 覆盖）；这里写入同一条
      // 内存态记录，验证标题栏结果、完成栏的 Git 结果分项与返回链接的内容。
      recordClioraCommit(WORKTREE, COMMITTED);
      // 标题栏不再挂审查徽章与结果：提交结果在审查头部的详情与完成栏里。
      expect(document.querySelector(".cliora-result, .cliora-badge")).toBeNull();
      const head = await openHeadDetails();
      await waitFor(() => expect(head.textContent).toContain("已提交 " + COMMITTED.slice(0, 7)));
      await openCompletionDetails();
      await waitFor(() => expect(statusOf("git")).toContain("已提交 " + COMMITTED.slice(0, 7) + "（待复核）"));

      mocks.api.commitChanges.mockClear();
      await clickReturn();
      await waitFor(() => expect(mocks.api.clioraReviewReturn).toHaveBeenCalledWith(...returned(REVIEW_A, SESSION_A, "committed", COMMITTED)));
      expect(mocks.api.commitChanges).not.toHaveBeenCalled();
      expect(mocks.api.startMerge).not.toHaveBeenCalled();
      expect(mocks.api.completeMerge).not.toHaveBeenCalled();
    }],
  ]);
}, 3 * STEP_TIMEOUT);

it("拒绝审查链接：打开失败、路径失效、旧失败与无效链接", async () => {
  await runSteps([
    ["打开失败回送 rejected，不回退主仓库也不写 Git", async () => {
      deepLink.getCurrent.mockResolvedValue([URL_A]);
      mocks.api.openRepository.mockRejectedValue({ code: "not_repository", message: "该目录不是 Git 仓库，未做任何修改。" });

      await mountShell();

      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_A, SESSION_A, false, "not_a_worktree"));
      expect(mocks.api.openRepository).toHaveBeenCalledTimes(1);
      expect(mocks.api.openRepository).toHaveBeenCalledWith(WORKTREE, expect.any(Number));
      expect(screen.queryByRole("button", { name: "返回 Cliora" })).toBeNull();
      expect(document.querySelector('[data-view="review"]')).toBeNull();
      expect(mocks.api.commitChanges).not.toHaveBeenCalled();
      expect(mocks.api.refreshStatus).not.toHaveBeenCalled();
    }],
    ["路径失效按 invalid_path 拒绝，取消读取也回送 rejected", async () => {
      deepLink.getCurrent.mockResolvedValue([URL_A]);
      mocks.api.openRepository.mockRejectedValue({ code: "invalid_path", message: "路径无效。" });
      const handle = await mountShell();
      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_A, SESSION_A, false, "invalid_path"));

      // 重新发起是一次新的 reviewId：同一 reviewId 的重复链接只处理一次，这里用 URL_B。
      mocks.api.clioraReviewReceipt.mockClear();
      mocks.api.openRepository.mockRejectedValue({ code: "cancelled", message: "已取消读取。" });
      mocks.api.clioraReviewRequest.mockResolvedValue({
        reviewId: REVIEW_B,
        sessionId: SESSION_B,
        worktreePath: WORKTREE,
        baseline: null,
      });
      handle([URL_B]);
      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_B, SESSION_B, false, "open_failed"));
    }],
    ["旧链接的打开失败只回送自己的 rejected，不回退新链接的来源", async () => {
      let failFirst!: (reason: unknown) => void;
      mocks.api.openRepository
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject; }))
        .mockResolvedValue(openedAt(WORKTREE));
      mocks.api.clioraReviewRequest.mockImplementation(async (url: string) =>
        url === URL_A
          ? { reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: BASELINE }
          : { reviewId: REVIEW_B, sessionId: SESSION_B, worktreePath: WORKTREE, baseline: null },
      );

      const handle = await mountShell();
      handle([URL_A]);
      await waitFor(() => expect(mocks.api.openRepository).toHaveBeenCalledTimes(1));
      handle([URL_B]);
      expect(mocks.api.openRepository).toHaveBeenCalledTimes(1);

      // 旧链接此时才失败：它自己的 reviewId 收到 rejected，但界面与来源仍是新链接的。
      failFirst({ code: "path_missing", message: "路径不存在，未创建或修改任何文件。" });
      await waitFor(() =>
        expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_A, SESSION_A, false, "invalid_path"),
      );
      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_B, SESSION_B, true, null));
      expect(mocks.api.clioraReviewReceipt).not.toHaveBeenCalledWith(REVIEW_B, SESSION_B, false, expect.anything());
      await clickReturn();
      await waitFor(() => expect(mocks.api.clioraReviewReturn).toHaveBeenCalledWith(...returned(REVIEW_B, SESSION_B, "reviewed", null)));
    }],
    ["无效链接不打开仓库，也不伪造回执", async () => {
      deepLink.getCurrent.mockResolvedValue(["twiglane://review?v=1&reviewId=x"]);
      mocks.api.clioraReviewRequest.mockRejectedValue({ code: "unsupported_version", message: "只支持 v2 审查链接。" });

      await mountShell();

      await waitFor(() => expect(mocks.api.clioraReviewRequest).toHaveBeenCalledWith("twiglane://review?v=1&reviewId=x"));
      expect(mocks.api.openRepository).not.toHaveBeenCalled();
      expect(mocks.api.clioraReviewReceipt).not.toHaveBeenCalled();
      expect(mocks.api.clioraReviewReturn).not.toHaveBeenCalled();
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("接收竞态：预览取消、accepted 迟到、恢复与重载", async () => {
  await runSteps([
    ["twiglane://workspace?v=2 深链先走预览、取消即丢弃来源意图，关闭重开不会复现旧预览", async () => {
      mocks.api.workspaceList.mockResolvedValue({ hostId: WORKSPACE_HOST, projects: [] });
      mocks.api.workspacePreviewLink.mockResolvedValue(linkedPreview(false));
      const handle = await mountShell();
      handle([WORKSPACE_URL]);

      const previewRegion = await screen.findByRole("region", { name: "项目清单预览" });
      expect(within(previewRegion).getByText(LINKED_PROJECT)).toBeTruthy();
      // 只有项目清单预览：审查链接的解析与回执都不该被触发。
      expect(mocks.api.clioraReviewRequest).not.toHaveBeenCalled();
      expect(mocks.api.workspaceAttach).not.toHaveBeenCalled();
      expect(mocks.api.openRepository).not.toHaveBeenCalled();

      // 取消即消费掉这次意图：不关联、不打开来源仓库。
      await fireEvent.click(within(previewRegion).getByRole("button", { name: "取消预览" }));
      expect(mocks.api.workspaceAttach).not.toHaveBeenCalled();
      expect(mocks.api.openRepository).not.toHaveBeenCalled();

      // 关闭项目管理弹窗后，再从起始页「业务项目」打开：旧预览已被消费，不会复现。
      await fireEvent.keyDown(document.querySelector(".modal-card")!, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "管理项目" })).toBeNull());
      await fireEvent.click(screen.getByRole("button", { name: "业务项目" }));
      await screen.findByRole("dialog", { name: "管理项目" });
      expect(screen.queryByRole("region", { name: "项目清单预览" })).toBeNull();
    }],
    ["accepted 迟到期间普通切到 B，保留 A 来源但不改 B 仓库或任务起点", async () => {
      let finishReceipt!: (value: unknown) => void;
      mocks.api.getSettings.mockResolvedValue({ theme: "dark", panelWidths: { sidebar: 256, files: 360 }, git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "available" }, recent: [{ name: "other", path: OTHER_WORKTREE, openedAtMs: 1 }], settingsWarning: null });
      mocks.api.openRepository.mockImplementation(async (path: string) => openedAt(path));
      mocks.api.clioraReviewReceipt.mockImplementationOnce(() => new Promise(resolve => { finishReceipt = resolve; }));
      const handle = await mountShell(); handle([URL_A]);
      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_A, SESSION_A, true, null));
      await fireEvent.click(screen.getByRole("button", { name: "当前仓库 代码 demo" }));
      const switcher = await screen.findByRole("dialog", { name: "切换仓库" });
      await fireEvent.click(within(switcher).getByRole("option", { name: /other/ }));
      await waitFor(() => expect(document.querySelector(".project-context-path")?.textContent).toContain(OTHER_WORKTREE));
      mocks.api.taskReview.mockClear();
      finishReceipt(undefined);
      await waitFor(() => expect(clioraReview.sources.map(source => source.reviewId)).toContain(REVIEW_A));
      expect(clioraReview.source).toBeNull();
      expect(clioraBaseline()).toBeNull();
      expect(document.querySelector(".project-context-path")?.textContent).toContain(OTHER_WORKTREE);
      expect(mocks.api.taskReview).not.toHaveBeenCalledWith(OTHER_WORKTREE, BASELINE, expect.anything(), expect.anything());
      expect(mocks.api.taskReview).not.toHaveBeenCalled();
      await pickSource(REVIEW_A);
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_A));
      expect(document.querySelector(".project-context-path")?.textContent).toContain(WORKTREE);
      expect(clioraBaseline()).toBe(BASELINE);
    }],
    ["原生 accepted 尚未完成时不把新来源用于 Git 操作，回执传输失败也不伪造 rejected", async () => {
      let finishReceipt!: (value: unknown) => void;
      mocks.api.openRepository.mockResolvedValue(openedAt(WORKTREE));
      mocks.api.clioraReviewReceipt.mockImplementationOnce(() => new Promise(resolve => { finishReceipt = resolve; }));
      const handle = await mountShell(); handle([URL_A]);
      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_A, SESSION_A, true, null));
      expect(clioraReview.source).toBeNull();
      finishReceipt(undefined);
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_A));
      mocks.api.clioraReviewRequest.mockResolvedValue({ reviewId: REVIEW_B, sessionId: SESSION_B, worktreePath: WORKTREE, baseline: null });
      mocks.api.clioraReviewReceipt.mockRejectedValueOnce({ code: "cliora_unavailable", message: "系统回执投递失败" });
      handle([URL_B]);
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_B));
      expect(mocks.api.clioraReviewReceipt).not.toHaveBeenCalledWith(REVIEW_B, SESSION_B, false, expect.anything());
      expect(document.body.textContent).toContain("系统回执投递失败");
    }],
    ["首次恢复未完成时到达的新链接等待旧 pending 过期后才原生登记", async () => {
      let finishRestore!: (value: unknown) => void;
      mocks.api.clioraReviewSources.mockImplementationOnce(() => new Promise(resolve => { finishRestore = resolve; }));
      mocks.api.openRepository.mockResolvedValue(openedAt(WORKTREE));
      const handle = await mountShell();
      handle([URL_A]);
      await waitFor(() => expect(mocks.api.clioraReviewSources).toHaveBeenCalledWith(true));
      expect(mocks.api.clioraReviewRequest).not.toHaveBeenCalled();
      finishRestore({ sources: [], expiredPending: 1 });
      await waitFor(() => expect(mocks.api.clioraReviewReceipt).toHaveBeenCalledWith(REVIEW_A, SESSION_A, true, null));
      expect(clioraReview.sources.map(source => source.reviewId)).toEqual([REVIEW_A]);
    }],
    ["webview 重载从原生恢复多个来源和最近返回结果，不伪造新的 accepted", async () => {
      mocks.api.clioraReviewSources.mockResolvedValue({ sources: [
        { source: { protocolVersion: 3, workspaceId: "project-A", repositoryId: "repo-A", workspaceName: "电商平台", reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: BASELINE }, result: { outcome: "committed", headOid: COMMITTED, recordedAt: 1 }, lastReturn: { revision: 2, declaration: { reviewId: REVIEW_A, sessionId: SESSION_A, outcome: "committed", headOid: COMMITTED, worktreeState: "dirty", meta: [] } } },
        { source: { protocolVersion: 2, workspaceId: null, repositoryId: null, workspaceName: null, reviewId: REVIEW_B, sessionId: SESSION_B, worktreePath: OTHER_WORKTREE, baseline: COMMITTED }, result: null, lastReturn: null },
      ], expiredPending: 1 });
      mocks.api.openRepository.mockImplementation(async (path: string) => openedAt(path));
      await mountShell();
      await openRecentRepo();
      expect(await sourceMenuIds()).toHaveLength(2);
      expect(clioraReview.source).toBeNull();
      expect(document.body.textContent).toContain("1 条尚未接受的来源已失效");
      expect(mocks.api.clioraReviewSources).toHaveBeenCalledWith(true);
      await pickSource(REVIEW_A);
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_A));
      expect(clioraBaseline()).toBe(BASELINE);
      expect(clioraReview.result?.headOid).toBe(COMMITTED);
      expect(clioraReview.lastReturn?.revision).toBe(2);
      const head = await openHeadDetails();
      await waitFor(() => expect(head.textContent).toContain("已保留上次返回尝试，接收结果以 Cliora 为准"));
      await fireEvent.keyDown(window, { key: "Escape" });
      expect(mocks.api.clioraReviewReceipt).not.toHaveBeenCalled();
      await pickSource(REVIEW_B);
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_B));
      expect(clioraReview.result).toBeNull();
    }],
  ]);
}, 5 * STEP_TIMEOUT);

it("多个审查来源：关闭、不自动选择、各自保留基线", async () => {
  await runSteps([
    ["失效路径的非活动来源无需打开即可明确关闭，当前来源仍保留", async () => {
      mocks.api.clioraReviewSources.mockResolvedValue({ sources: [
        { source: { protocolVersion: 3, workspaceId: null, repositoryId: null, workspaceName: null, reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: BASELINE }, result: null, lastReturn: null },
        { source: { protocolVersion: 3, workspaceId: null, repositoryId: null, workspaceName: null, reviewId: REVIEW_B, sessionId: SESSION_B, worktreePath: OTHER_WORKTREE, baseline: COMMITTED }, result: null, lastReturn: null },
      ], expiredPending: 0 });
      mocks.api.openRepository.mockResolvedValue(openedAt(WORKTREE)); await mountShell();
      await openRecentRepo();
      expect(await sourceMenuIds()).toHaveLength(2);
      await pickSource(REVIEW_A);
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_A));
      mocks.api.openRepository.mockRejectedValueOnce({ code: "path_missing", message: "B 目录失效" });
      await pickSource(REVIEW_B);
      await waitFor(() => expect(document.body.textContent).toContain("B 目录失效"));
      const menu = await openSourceMenu();
      await fireEvent.click(within(menu).getByRole("button", { name: `关闭审查来源 ${REVIEW_B.slice(0, 8)}` }));
      await waitFor(() => expect(mocks.api.clioraReviewForget).toHaveBeenCalledWith(REVIEW_B, SESSION_B));
      expect(clioraReview.source?.reviewId).toBe(REVIEW_A);
      expect(clioraReview.sources.map(source => source.reviewId)).toEqual([REVIEW_A]);
    }],
    ["未选中的来源可在来源菜单直接关闭，不必先切换过去；关闭不自动选择其他来源", async () => {
      mocks.api.clioraReviewSources.mockResolvedValue({ sources: [
        { source: { protocolVersion: 3, workspaceId: null, repositoryId: null, workspaceName: null, reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: BASELINE }, result: null, lastReturn: null },
        { source: { protocolVersion: 3, workspaceId: null, repositoryId: null, workspaceName: null, reviewId: REVIEW_B, sessionId: SESSION_B, worktreePath: OTHER_WORKTREE, baseline: COMMITTED }, result: null, lastReturn: null },
      ], expiredPending: 0 });
      mocks.api.openRepository.mockImplementation(async (path: string) => openedAt(path));
      await mountShell();
      await openRecentRepo();
      // 当前仓库不是任何来源的工作树：工作台说明「未选择审查来源」。
      await openReviewView();
      expect(screen.getByText("未选择审查来源", { selector: ".review-state-title" })).toBeTruthy();

      // 关掉一个后只剩一个、且没有选中：不必先切换过去，直接关闭（没有意见，不需要确认）。
      let menu = await openSourceMenu();
      await fireEvent.click(within(menu).getByRole("button", { name: `关闭审查来源 ${REVIEW_B.slice(0, 8)}` }));
      await waitFor(() => expect(clioraReview.sources.map((source) => source.reviewId)).toEqual([REVIEW_A]));
      expect(clioraReview.source).toBeNull();
      menu = await openSourceMenu();
      await fireEvent.click(within(menu).getByRole("button", { name: `关闭审查来源 ${REVIEW_A.slice(0, 8)}` }));
      await waitFor(() => expect(mocks.api.clioraReviewForget).toHaveBeenCalledWith(REVIEW_A, SESSION_A));
      await waitFor(() => expect(clioraReview.sources).toHaveLength(0));
      expect(screen.queryByRole("dialog", { name: "关闭审查来源" })).toBeNull();
      expect(mocks.api.openRepository).not.toHaveBeenCalledWith(WORKTREE, expect.anything());
      expect(mocks.api.openRepository).not.toHaveBeenCalledWith(OTHER_WORKTREE, expect.anything());
      // 没有来源后工作台如实说明，并给出回到改动/历史的动作。
      await screen.findByText("没有审查来源");
      expect(screen.getByRole("button", { name: "回到改动" })).toBeTruthy();
    }],
    ["来源菜单的「关闭全部来源」关闭全部来源，审查条已经不存在", async () => {
      mocks.api.clioraReviewSources.mockResolvedValue({ sources: [
        { source: { protocolVersion: 3, workspaceId: null, repositoryId: null, workspaceName: null, reviewId: REVIEW_A, sessionId: SESSION_A, worktreePath: WORKTREE, baseline: BASELINE }, result: null, lastReturn: null },
        { source: { protocolVersion: 3, workspaceId: null, repositoryId: null, workspaceName: null, reviewId: REVIEW_B, sessionId: SESSION_B, worktreePath: OTHER_WORKTREE, baseline: COMMITTED }, result: null, lastReturn: null },
      ], expiredPending: 0 });
      mocks.api.openRepository.mockImplementation(async (path: string) => openedAt(path));
      await mountShell();
      await openRecentRepo();
      expect(document.querySelector(".review-strip")).toBeNull();
      const menu = await openSourceMenu();
      await fireEvent.click(within(menu).getByRole("button", { name: "关闭全部来源" }));
      await waitFor(() => expect(mocks.api.clioraReviewForget).toHaveBeenCalledWith(REVIEW_A, SESSION_A));
      expect(mocks.api.clioraReviewForget).toHaveBeenCalledWith(REVIEW_B, SESSION_B);
      await waitFor(() => expect(clioraReview.sources).toHaveLength(0));
      expect(clioraReview.source).toBeNull();
    }],
    ["两个项目审查 A 切 B 再回 A 保留各自基线和结果，显式关闭才释放", async () => {
      const otherUrl = URL_B + "&v3-source";
      mocks.api.clioraReviewRequest.mockImplementation(async (url: string) => ({
        protocolVersion: 3, workspaceId: url === URL_A ? "project-A" : "project-B", repositoryId: url === URL_A ? "repo-A" : "repo-B",
        workspaceName: url === URL_A ? "电商平台" : "支付系统", reviewId: url === URL_A ? REVIEW_A : REVIEW_B,
        sessionId: url === URL_A ? SESSION_A : SESSION_B, worktreePath: url === URL_A ? WORKTREE : OTHER_WORKTREE,
        baseline: url === URL_A ? BASELINE : COMMITTED,
      }));
      mocks.api.openRepository.mockImplementation(async (path: string) => ({ ...openedAt(path), draft: path === WORKTREE ? "A draft" : "B draft" }));
      deepLink.getCurrent.mockResolvedValue([URL_A]);
      const handle = await mountShell();
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_A));
      recordClioraCommit(WORKTREE, COMMITTED);
      handle([otherUrl]);
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_B));
      expect(clioraReview.result).toBeNull();
      expect(clioraBaseline()).toBe(COMMITTED);
      expect(await sourceMenuIds()).toHaveLength(2);
      await pickSource(REVIEW_A);
      await waitFor(() => expect(clioraReview.source?.reviewId).toBe(REVIEW_A));
      expect(clioraBaseline()).toBe(BASELINE);
      expect(clioraReview.result?.headOid).toBe(COMMITTED);
      await clickReturn();
      await waitFor(() => expect(mocks.api.clioraReviewReturn).toHaveBeenCalledWith(...returned(REVIEW_A, SESSION_A, "committed", COMMITTED)));
      await fireEvent.click(within(await openSourceMenu()).getByRole("button", { name: "关闭此审查来源" }));
      await waitFor(() => expect(mocks.api.clioraReviewForget).toHaveBeenCalledWith(REVIEW_A, SESSION_A));
      expect(clioraReview.sources.map((source) => source.reviewId)).toEqual([REVIEW_B]);
    }],
  ]);
}, 4 * STEP_TIMEOUT);

it("远端审查来源：确认安装后接收，主机变更拒绝，用原身份重试", async () => {
  await runSteps([
    ["冷启动在主窗口打开原远端会话：等待安装确认后接收，再返回 Cliora；同名本机路径始终未被打开", async () => {
      deepLink.getCurrent.mockResolvedValue([url]);
      const begin = vi.spyOn(reviews, "begin").mockResolvedValueOnce(source).mockResolvedValue(null);
      const end = vi.spyOn(reviews, "end").mockResolvedValue();
      mocks.api.remoteTargets.mockResolvedValue([target]);
      mocks.api.openRemoteRepository
        .mockImplementationOnce(async (_location, options) => {
          options?.onProgress?.({ phase: "connecting", hostName: target.name });
          return { kind: "install_required", version: "v2", size: 2048, confirmationId: "offered" };
        })
        .mockResolvedValueOnce({
          kind: "opened",
          repository: {
            summary: { name: "worktree", path: "ssh://remote-a/srv/worktree", host: "服务器 A", remotePath: "/srv/worktree" },
            generation: 21,
            snapshot: { generation: 21, branch: { name: "main", detached: false, unborn: false, headOid: BASELINE, upstream: null, ahead: null, behind: null, liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false }, files: [] },
            draft: "",
            watchDegraded: false,
          },
          key: "ssh://remote-a/srv/worktree",
          host: "服务器 A",
          path: "/srv/worktree",
          pending: null,
          reviewId: REVIEW_A,
        });
      mocks.api.remoteRepositoryState.mockReturnValue({
        key: "ssh://remote-a/srv/worktree",
        host: "服务器 A",
        path: "/srv/worktree",
        pending: false,
        reviewId: REVIEW_A,
        connected: true,
      });
      mocks.api.remoteReturnReview.mockResolvedValue({ state: "sent", outcome: "reviewed" });
      mocks.api.taskReview.mockResolvedValue({ ...taskFor(BASELINE), worktree: "ssh://remote-a/srv/worktree" });
      mocks.api.loadTaskDiff.mockImplementation(async (_worktree, _base, _head, path) => diffFor(path));

      const handle = await mountShell();
      const install = await screen.findByRole("button", { name: "确认安装" });
      expect(mocks.api.remoteTargets).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue(target.name)).toBeTruthy();
      expect(begin).toHaveBeenCalledWith(url);
      // 主窗口打开：主机、工作树与审查来源一起传，安装缺省不传输。
      // 主窗口路径发送了来源基线：后端按 baseline 相等判定这条打开是不是那条审查。
      expect(mocks.api.openRemoteRepository).toHaveBeenNthCalledWith(
        1,
        { kind: "ssh", hostId: source.targetId, hostRevision: source.targetRevision, path: source.worktreePath },
        expect.objectContaining({ reviewId: REVIEW_A, allowInstall: false, baseline: BASELINE }),
      );
      expect(mocks.api.remoteRepositoryState).not.toHaveBeenCalled();
      handle([url]);
      await waitFor(() => expect(begin).toHaveBeenCalledTimes(2));
      expect(mocks.api.openRemoteRepository).toHaveBeenCalledTimes(1);

      await fireEvent.click(install);
      await waitFor(() =>
        expect(mocks.api.openRemoteRepository).toHaveBeenNthCalledWith(
          2,
          { kind: "ssh", hostId: source.targetId, hostRevision: source.targetRevision, path: source.worktreePath },
          expect.objectContaining({
            reviewId: REVIEW_A,
            allowInstall: true,
            installConfirmation: "offered",
            baseline: BASELINE,
          }),
        ),
      );
      // 打开后主窗口显示真实主机与远端路径，进入审查工作台，返回入口在完成栏；没有独立的远端弹层。
      await waitFor(() => expect(document.querySelector("[data-remote-repository]")).toBeTruthy());
      expect(screen.queryByRole("dialog", { name: "Cliora 远端审查" })).toBeNull();
      await waitFor(() => expect(activeViewId()).toBe("review"));
      // 远程来源不支持送回意见：完成栏只有返回。
      expect(completionAction("feedback")).toBeNull();
      await fireEvent.click(await screen.findByRole("button", { name: "返回 Cliora" }));
      await waitFor(() => expect(mocks.api.remoteReturnReview).toHaveBeenCalledWith("ssh://remote-a/srv/worktree"));
      // 同名本机路径从未被打开，也没有走本机审查回执。
      expect(mocks.api.openRepository).not.toHaveBeenCalled();
      expect(mocks.api.clioraReviewRequest).not.toHaveBeenCalled();
      expect(end).not.toHaveBeenCalled();
      cleanup();
    }],
    ["活动窗口收到远端来源，原主机已变更时回送拒绝，不会选择其它同路径主机", async () => {
      vi.spyOn(reviews, "begin").mockResolvedValue(source);
      const end = vi.spyOn(reviews, "end").mockResolvedValue();
      mocks.api.openRemoteRepository.mockRejectedValueOnce({ code: "target_changed", message: "SSH 主机配置已变化。" });
      const handle = await mountShell();
      handle([url]);
      await waitFor(() => expect(end).toHaveBeenCalledWith(REVIEW_A, "target_changed"));
      expect(mocks.api.openRemoteRepository).toHaveBeenCalledExactlyOnceWith(
        { kind: "ssh", hostId: source.targetId, hostRevision: source.targetRevision, path: source.worktreePath },
        expect.objectContaining({ reviewId: source.reviewId }),
      );
      expect((screen.getByRole("button", { name: "打开仓库" }) as HTMLButtonElement).disabled).toBe(true);
      expect(mocks.api.openRepository).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "返回 Cliora" })).toBeNull();
      cleanup();
    }],
    ["临时连接失败后可以用原主机、修订与工作树重试", async () => {
      vi.spyOn(reviews, "begin").mockResolvedValue(source);
      const end = vi.spyOn(reviews, "end").mockResolvedValue();
      mocks.api.openRemoteRepository
        .mockRejectedValueOnce({ code: "remote_timeout", message: "等待 SSH 响应超时。" })
        .mockResolvedValueOnce({ kind: "install_required", version: "v2", size: 2048, confirmationId: "retry-offer" });
      const handle = await mountShell();
      handle([url]);
      await screen.findByText("等待 SSH 响应超时。");
      await fireEvent.click(screen.getByRole("button", { name: "打开仓库" }));
      await screen.findByRole("button", { name: "确认安装" });
      expect(mocks.api.openRemoteRepository).toHaveBeenNthCalledWith(
        2,
        { kind: "ssh", hostId: source.targetId, hostRevision: source.targetRevision, path: source.worktreePath },
        expect.objectContaining({ reviewId: source.reviewId, baseline: BASELINE, allowInstall: false }),
      );
      expect(mocks.api.remoteTargets).not.toHaveBeenCalled();
      expect(end).not.toHaveBeenCalled();
      cleanup();
    }],
  ]);
}, 3 * STEP_TIMEOUT);

it("远程返回的结果已写在完成栏时不再弹出；完成栏没有的说明仍提示", async () => {
  await openRemoteReview();
  mocks.api.remoteReturnReview.mockResolvedValueOnce({ state: "sent", outcome: "reviewed", message: "已返回结果。" });
  await fireEvent.click(completionAction("return")!);
  await waitFor(() => expect(returnStatus()?.dataset.tone).toBe("warn"));
  expect(returnStatus()?.textContent).toContain("没有读到远端工作区状态");
  await settle();
  expect(document.querySelector(".toast")).toBeNull();

  mocks.api.remoteReturnReview.mockRejectedValueOnce({ code: "remote_timeout", message: "等待 SSH 响应超时。" });
  await fireEvent.click(completionAction("return")!);
  await waitFor(() => expect(returnStatus()?.dataset.tone).toBe("error"));
  expect(returnStatus()?.textContent).toContain("等待 SSH 响应超时");
  await settle();
  expect(document.querySelector(".toast")).toBeNull();

  mocks.api.remoteReturnReview.mockResolvedValueOnce({ state: "duplicate", message: "本次没有重复发送。" });
  await fireEvent.click(completionAction("return")!);
  await waitFor(() => expect(document.querySelector(".toast.warn")?.textContent).toContain("本次没有重复发送"));
  cleanup();
});

it("远程返回时已离开审查视图：成功但工作区未知用警告提示，失败用错误提示", async () => {
  await openRemoteReview();
  const leave = async () => {
    await fireEvent.click(document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-view="changes"]')!);
    await waitFor(() => expect(activeViewId()).toBe("changes"));
  };
  let finish: (value: unknown) => void = () => {};
  mocks.api.remoteReturnReview.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  await fireEvent.click(completionAction("return")!);
  await leave();
  finish({ state: "sent", outcome: "reviewed", message: "已返回结果。" });
  await waitFor(() => expect(document.querySelector(".toast.warn")?.textContent).toContain("没有读到远端工作区状态"));

  await openReviewView();
  let fail: (error: unknown) => void = () => {};
  mocks.api.remoteReturnReview.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
  await fireEvent.click(await waitFor(() => completionAction("return") ?? Promise.reject(new Error("没有返回动作"))));
  await leave();
  fail({ code: "remote_timeout", message: "等待 SSH 响应超时。" });
  await waitFor(() => expect(document.querySelector(".toast.error")?.textContent).toContain("等待 SSH 响应超时"));
  cleanup();
});

it("准备送回：不声称已发送，代次前进后失效，失败可重试", async () => {
  await runSteps([
    ["准备时带来源、结果版本与任务范围，成功只说明已准备，不声称已发送", async () => {
      const prepared = {
        feedbackId: "8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1",
        digest: "a".repeat(64),
        commentCount: 1,
        url: "cliora://review-feedback?v=1&feedbackId=8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1",
      };
      mocks.api.prepareReviewFeedback.mockResolvedValueOnce(prepared);
      await openTaskWithDiff();

      // 没有意见时按钮是禁用的：不会凭空生成 feedbackId。
      // 没有意见时完成栏没有送回动作：不会凭空生成 feedbackId；主动作是返回 Cliora。
      expect(completionAction("feedback")).toBeNull();
      expect(mocks.api.prepareReviewFeedback).not.toHaveBeenCalled();

      await composeComment("这一行要在失败时保留上一份结果。");
      await waitFor(() => expect(document.body.textContent).toContain("1 条意见"));

      const send = completionAction("feedback")!;
      expect(send.textContent).toContain("送回 1 条意见");
      expect(send.disabled).toBe(false);
      await fireEvent.click(send);
      await waitFor(() => expect(mocks.api.prepareReviewFeedback).toHaveBeenCalledTimes(1));
      const request = mocks.api.prepareReviewFeedback.mock.calls[0][0];
      expect(request).toMatchObject({
        reviewId: REVIEW_A,
        sessionId: SESSION_A,
        resultRevision: 0,
        worktreePath: WORKTREE,
        rangeVersion: "range-" + BASELINE,
        baselineOid: BASELINE,
        headOid: BASELINE,
      });
      expect(request.comments).toHaveLength(1);
      expect(request.comments[0]).toMatchObject({ path: "src/a.ts", kind: expect.stringMatching(/add|del|context/), body: "这一行要在失败时保留上一份结果。" });
      // 准备不等于发送：没有 PTY 写入、没有 Git 写入、也没有返回事件。
      expect(mocks.api.terminalWrite).not.toHaveBeenCalled();
      expect(mocks.api.commitChanges).not.toHaveBeenCalled();
      expect(mocks.api.clioraReviewReturn).not.toHaveBeenCalled();
      await waitFor(() => expect(document.body.textContent).toContain("已准备 1 条意见"));
      await waitFor(() => expect(document.querySelector('.review-completion [data-status="handoff"]')?.textContent).toContain("已准备 1 条意见，已打开 Cliora 等待确认"));
      expect(document.body.textContent).not.toContain("已发送");
      expect(document.body.textContent).not.toContain("已执行");
    }],
    ["文件只改内容、范围形状不变：代次前进后旧意见失效，准备按钮不再送出过期批次", async () => {
      await openTaskWithDiff();
      await composeComment("这条意见绑在旧内容的那一行上。");
      await waitFor(() => expect(document.body.textContent).toContain("1 条意见"));

      // 工作区内容被改写：起点、HEAD 与未提交状态形状都没变（rangeVersion 不变），
      // 只有仓库代次前进——文件监听把任务页重读一次。
      mocks.api.refreshStatus.mockResolvedValue({ ...snapshot, generation: 5 });
      mocks.api.taskReview.mockResolvedValue({ ...taskFor(BASELINE), generation: 5 });
      const changed = mocks.listenEvent.mock.calls.find(([name]) => name === "repo-changed")![1] as (event: {
        path: string;
        generation: number;
        degraded: boolean;
      }) => void;
      changed({ path: WORKTREE, generation: 5, degraded: false });

      // 旧批次整体失效：界面上说清是内容被重新读过，而不是含糊成范围变化。
      await waitFor(() => expect(document.body.textContent).toContain("任务范围没变"), { timeout: 8000 });
      expect(document.body.textContent).toContain("不会自动对应到新行号");
      // 常驻的一句是「意见已失效」；「没有待送回的意见」在详情里。
      await waitFor(() => expect(document.querySelector('.review-completion [data-status="stale"]')?.textContent).toContain("1 条意见已失效，不会送回"));
      await openCompletionDetails();
      await waitFor(() => expect(document.querySelector('#review-completion-details [data-detail-status="comments"]')?.textContent?.trim()).toBe("没有待送回的意见"));
      expect(completionAction("feedback"), "过期批次没有可送的内容").toBeNull();
      expect(mocks.api.prepareReviewFeedback).not.toHaveBeenCalled();
      expect(mocks.api.terminalWrite).not.toHaveBeenCalled();
    }],
    ["范围前进后：已准备与已添加意见的提示收起，完成栏不再说等待确认，旧批次只在详情里说明", async () => {
      mocks.api.prepareReviewFeedback.mockResolvedValueOnce({
        feedbackId: "05d1396d-4f30-4121-8394-a5b6c7d8e9f1",
        digest: "a".repeat(64),
        commentCount: 1,
        url: "cliora://review-feedback?v=1",
      });
      await openTaskWithDiff();
      await composeComment("准备之后范围会前进。");
      await waitFor(() => expect(document.querySelector(".review-comment-feedback")?.textContent).toContain("已添加意见"));
      await fireEvent.click(completionAction("feedback")!);
      await waitFor(() => expect(document.querySelector(".review-comment-notice")?.textContent).toContain("已准备 1 条意见（批次 05d1396d）"));
      await waitFor(() => expect(document.querySelector('.review-completion [data-status="handoff"]')?.textContent).toContain("等待确认"));

      // 提交之后范围前进：HEAD 变了，这批意见整体失效。
      mocks.api.refreshStatus.mockResolvedValue({ ...snapshot, generation: 5 });
      mocks.api.taskReview.mockResolvedValue({ ...taskFor(BASELINE), generation: 5 });
      const changed = mocks.listenEvent.mock.calls.find(([name]) => name === "repo-changed")![1] as (event: {
        path: string;
        generation: number;
        degraded: boolean;
      }) => void;
      changed({ path: WORKTREE, generation: 5, degraded: false });

      await waitFor(() => expect(document.querySelector('.review-completion [data-status="stale"]')?.textContent).toContain("1 条意见已失效，不会送回"), { timeout: 8000 });
      expect(document.querySelector(".review-comment-notice")?.textContent ?? "").not.toContain("已准备");
      expect(document.querySelector(".review-comment-feedback")?.textContent ?? "").not.toContain("已添加意见");
      expect(document.querySelector('.review-completion [data-status="handoff"]')).toBeNull();
      await openCompletionDetails();
      expect(document.querySelector('#review-completion-details [data-detail-status="handoff"]')).toBeNull();
      await waitFor(() => expect(document.querySelector("#review-completion-details")?.textContent).toContain("范围变化前准备的批次 05d1396d"));
    }],
    ["准备失败时不唤起 cliora，意见与提示都保留并可以再试", async () => {
      mocks.api.prepareReviewFeedback.mockRejectedValueOnce({
        code: "feedback_write_failed",
        message: "无法写入意见交接文件，未打开 cliora。",
      });
      await openTaskWithDiff();
      await composeComment("这条意见要留在界面上。");
      await waitFor(() => expect(document.body.textContent).toContain("1 条意见"));

      await fireEvent.click(completionAction("feedback")!);
      await waitFor(() => expect(document.body.textContent).toContain("没有准备好"));
      // 意见仍在，任务仍可继续编辑；没有发送、没有 Git 写入。完成栏给出重试。
      expect(document.body.textContent).toContain("1 条意见");
      await waitFor(() => expect(completionAction("feedback")?.textContent).toContain("重试送回 1 条意见"));
      await fireEvent.click(completionAction("feedback")!);
      await waitFor(() => expect(mocks.api.prepareReviewFeedback).toHaveBeenCalledTimes(2));
      expect(mocks.api.terminalWrite).not.toHaveBeenCalled();
      expect(mocks.api.clioraReviewReturn).not.toHaveBeenCalled();
    }],
  ]);
}, 4 * STEP_TIMEOUT);
