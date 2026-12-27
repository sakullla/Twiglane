import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pickMenuItem, rootMenu } from "./helpers/menu";
import { resetClioraReview } from "../src/lib/cliora-review.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetDiffPrefs, setContextLines } from "../src/lib/diff-prefs.svelte";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import type { DiffLine, DiffResponse, FileChange, HistoryCommit, StatusSnapshot, WorktreeItem } from "../src/lib/types";
import type { RemoteConnectionProgress } from "../src/lib/remote-worktree";
import { repoPath } from "./helpers/commands";

// 应用级用例挂载完整外壳，原生调用由下方的 API 模拟替代。
const branch = {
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

function change(
  path: string,
  staged: FileChange["staged"],
  unstaged: FileChange["unstaged"],
  extra: Partial<FileChange> = {},
): FileChange {
  return { path, originalPath: null, staged, unstaged, untracked: false, unmerged: false, ...extra };
}

/** 两个已暂存文件：配合空草稿，就是为了让「提交」两项因为缺说明而不可用。 */
const changes: FileChange[] = [
  change("src/App.svelte", "none", "modified"),
  change("src/app.css", "modified", "modified"),
  change("README.md", "modified", "none"),
  change("docs/start.md", "none", "deleted"),
  change("public/logo.png", "none", "modified"),
  change("src/lib/icon.ts", "none", "none", { untracked: true }),
];

const snapshot: StatusSnapshot = { generation: 4, branch, files: changes };

function diffFor(path: string, staged: boolean): DiffResponse {
  const lines: DiffLine[] = Array.from({ length: 6 }, (_, index) => ({
    kind: "context" as const,
    text: ` row-${index}`,
    oldNo: index + 1,
    newNo: index + 1,
    hunkIndex: 0,
  }));
  return {
    generation: 4,
    path,
    staged,
    binary: false,
    text: null,
    summary: "6 行上下文。",
    additions: 0,
    deletions: 0,
    complete: true,
    truncated: false,
    snapshot: "snap",
    hunks: [{ index: 0, header: "@@ -1,6 +1,6 @@", complete: true, stageable: true, startLine: 0, lineCount: lines.length }],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

const commits: HistoryCommit[] = Array.from({ length: 4 }, (_, index) => ({
  oid: `${index.toString(16).padStart(4, "0")}${"a1b2c3d4".repeat(9)}`.slice(0, 40),
  parents: [`${(index + 100).toString(16).padStart(4, "0")}${"e5f6a7b8".repeat(9)}`.slice(0, 40)],
  summary: `提交 ${index}`,
  authorName: "Ada",
  authorEmail: "ada@example.com",
  authoredAt: 1_700_000_000 - index * 60,
  labels: [],
}));

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  workspaceList: vi.fn(),
  workspaceUpdate: vi.fn(),
  openRepository: vi.fn(),
  remoteTargets: vi.fn(),
  openRemoteRepository: vi.fn(),
  openRemoteBrowse: vi.fn(),
  listRemoteDirectory: vi.fn(),
  closeRemoteBrowse: vi.fn(),
  remoteRepositoryState: vi.fn(),
  reconnectRemoteRepository: vi.fn(),
  onRemoteStateChange: vi.fn(),
  remoteReturnReview: vi.fn(),
  closeRemoteRepository: vi.fn(),
  addRepository: vi.fn(),
  createRepository: vi.fn(),
  closeRepository: vi.fn(),
  forgetRecent: vi.fn(),
  repoHeads: vi.fn(),
  worktreeOverview: vi.fn(),
  linkedWorktreeOverview: vi.fn(),
  removeWorktree: vi.fn(),
  worktreeBranchPlan: vi.fn(),
  removeWorktreeWithBranches: vi.fn(),
  worktreePrunePreview: vi.fn(),
  worktreePrune: vi.fn(),
  refreshStatus: vi.fn(),
  submoduleList: vi.fn(),
  loadDiff: vi.fn(),
  stageFiles: vi.fn(),
  unstageFiles: vi.fn(),
  stageHunks: vi.fn(),
  stageLines: vi.fn(),
  commitChanges: vi.fn(),
  commitAndPush: vi.fn(),
  fetchRemote: vi.fn(),
  cancelRemote: vi.fn(),
  pullFastForward: vi.fn(),
  pushBranch: vi.fn(),
  pushToRemote: vi.fn(),
  forcePushPreview: vi.fn(),
  forcePushWithLease: vi.fn(),
  pullConfigHint: vi.fn(),
  publishBranch: vi.fn(),
  associateUpstream: vi.fn(),
  mergeSession: vi.fn(),
  abortMerge: vi.fn(),
  saveDraft: vi.fn(),
  setTheme: vi.fn(),
  setTagSort: vi.fn(),
  setHistoryMenuMode: vi.fn(),
  setExperimentalWorkbench: vi.fn(),
  setPanelWidths: vi.fn(),
  cancelReads: vi.fn(),
  historyPage: vi.fn(),
  blameView: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  compareFiles: vi.fn(),
  compareFileDiff: vi.fn(),
  fileHistory: vi.fn(),
  discardChanges: vi.fn(),
  undoCommit: vi.fn(),
  detectGit: vi.fn(),
  setGitExecutable: vi.fn(),
  clearGitExecutable: vi.fn(),
  cloneRepository: vi.fn(),
  cloneTaskProgress: vi.fn(async () => null),
  cancelCloneTask: vi.fn(async () => true),
  remoteState: vi.fn(),
  branchState: vi.fn(),
  mergePreview: vi.fn(),
  startMerge: vi.fn(),
  conflictView: vi.fn(),
  resolveConflict: vi.fn(),
  completeMerge: vi.fn(),
  switchBranch: vi.fn(),
  tagState: vi.fn(),
  tagRemoteState: vi.fn(),
  tagRange: vi.fn(),
  pushTag: vi.fn(),
  resolveRevision: vi.fn(),
  stashState: vi.fn(),
  measureProbe: vi.fn(),
  measureSample: vi.fn(),
  measureFinish: vi.fn(),
  measureWait: vi.fn(),
  listenEvent: vi.fn(),
  pickDirectory: vi.fn(),
  pickFile: vi.fn(),
  repositoryDirectory: vi.fn(),
  repositoryFileContent: vi.fn(),
  repositoryEditSnapshot: vi.fn(),
  repositoryPathSearch: vi.fn(),
  repositoryContentSearch: vi.fn(),
  repositoryCreateEntry: vi.fn(),
  repositoryCopyEntry: vi.fn(),
  repositoryMoveEntry: vi.fn(),
  repositoryDeleteEntry: vi.fn(),
  repositoryDeleteEntries: vi.fn(),
  taskReview: vi.fn(),
  taskReviewToken: vi.fn(),
  loadTaskDiff: vi.fn(),
  filePreview: vi.fn(),
  repositoryDocument: vi.fn(),
  documentResource: vi.fn(),
  documentRemoteImage: vi.fn(),
  openDocumentUrl: vi.fn(),
  cancelDocumentResources: vi.fn(),
  clioraReviewRequest: vi.fn(),
  clioraReviewReceipt: vi.fn(),
  clioraReviewReturn: vi.fn(),
  prepareChangeRequest: vi.fn(),
  changeRequestTokenStatus: vi.fn(),
  createChangeRequest: vi.fn(),
  setChangeRequestsEnabled: vi.fn(),
  terminalList: vi.fn(),
  terminalCreate: vi.fn(),
  terminalClose: vi.fn(),
  terminalProfiles: vi.fn(),
}));

const deepLink = vi.hoisted(() => ({
  handler: null as null | ((urls: string[]) => void),
  getCurrent: vi.fn(),
  onOpenUrl: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: deepLink.getCurrent,
  onOpenUrl: deepLink.onOpenUrl,
}));

vi.mock("../src/lib/api", () => ({
  api: { ...mocks, branchList: mocks.branchState },
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
}));

import App from "../src/App.svelte";
import { taskPanels } from "../src/lib/task-panels.svelte";
import { pickMenu } from "./select-menu-helpers";
import { fileEditor } from "../src/lib/file-editor.svelte";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";

/** 等迟到的响应真正处理完，再断言它没有落地。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** 一个真实形状的总览项：默认干净、无 upstream、未核远程，用例只覆盖关心的字段。 */
function item(overrides: Partial<WorktreeItem> & { path: string }): WorktreeItem {
  return {
    mainPath: overrides.path,
    branch: null,
    detached: null,
    missing: false,
    linked: false,
    locked: false,
    recent: true,
    dirty: false,
    changed: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    upstream: null,
    ahead: null,
    behind: null,
    liveRemoteChecked: false,
    remoteCheckedAtMs: null,
    remoteCheckStale: false,
    status: "ready",
    note: "",
    checkedAtMs: 1_700_000_000_000,
    ...overrides,
  } as WorktreeItem;
}

const options = (popover: HTMLElement) => [...popover.querySelectorAll<HTMLElement>('[role="option"]')];

const row = (popover: HTMLElement, path: string) =>
  popover.querySelector<HTMLElement>('[data-worktree-path="' + path + '"]');

async function openSwitcher() {
  render(App);
  await openRepo();
  return openRepoSwitcher();
}

/** 已经渲染并打开仓库的前提下打开弹层：用来对比两次刷新前后的同一份列表。 */
async function openRepoSwitcher() {
  await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
  return screen.findByRole("dialog", { name: "切换仓库" });
}

async function closeSwitcher(popover: HTMLElement) {
  await fireEvent.keyDown(within(popover).getByRole("combobox"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());
}

const clonedRepo = { summary: { name: "fresh", path: "/parent/fresh" }, generation: 1, snapshot, draft: "", watchDegraded: false };

const dot = () => document.querySelector(".statusbar .sb-dot");

/** 从仓库弹层开始克隆，窗口仍开着。 */
async function startClone() {
  let finish: (value: unknown) => void = () => {};
  let fail: (reason: unknown) => void = () => {};
  mocks.cloneRepository.mockReset();
  mocks.cloneRepository.mockReturnValue(new Promise((resolve, reject) => ((finish = resolve), (fail = reject))));
  mocks.pickDirectory.mockResolvedValue("/parent");
  await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
  await fireEvent.click(await screen.findByRole("button", { name: "克隆远程仓库" }));
  const dialog = await screen.findByRole("dialog", { name: "克隆仓库" });
  await fireEvent.input(within(dialog).getByLabelText("远程地址"), { target: { value: "https://e.com/fresh.git" } });
  await fireEvent.click(within(dialog).getByRole("button", { name: /选择目录/ }));
  const start = within(dialog).getByRole("button", { name: /开始克隆/ });
  await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
  await fireEvent.click(start);
  await within(dialog).findByRole("button", { name: "在后台继续" });
  return { dialog, finish: () => finish({ path: "/parent/fresh", opened: clonedRepo }), fail };
}

async function startBackgroundClone() {
  const clone = await startClone();
  await fireEvent.click(within(clone.dialog).getByRole("button", { name: "在后台继续" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull());
  return clone;
}

describe("原生状态测量", () => {
  it("监听推进代次、重开、切仓和重叠探测后都丢弃旧响应", async () => {
    await runSteps([
      ["旧 generation 响应不会自行触发无上限重试", async () => {
        mocks.openRepository.mockResolvedValue({
          summary: { name: "demo", path: repoPath }, generation: 5,
          snapshot: { ...snapshot, generation: 5 }, draft: "", watchDegraded: false,
        });
        mocks.refreshStatus.mockImplementation(async () => {
          if (mocks.refreshStatus.mock.calls.length > 1) throw new Error("不应自行重试旧响应");
          return snapshot;
        });
        render(App);
        await openRepo();
        const focus = mocks.listenEvent.mock.calls.find(([name]) => name === "window-focused")![1];
        focus();
        await tick();
        await tick();
        expect(mocks.refreshStatus).toHaveBeenCalledTimes(1);
        expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0);
      }],
      ["密集刷新只保留在途读取和一次后续读取", async () => {
        let finish!: (value: StatusSnapshot) => void;
        mocks.refreshStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        render(App);
        await openRepo();
        const focus = mocks.listenEvent.mock.calls.find(([name]) => name === "window-focused")![1];
        for (let i = 0; i < 20; i += 1) focus();
        expect(mocks.refreshStatus).toHaveBeenCalledTimes(1);
        finish(snapshot);
        await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalledTimes(2));
        await tick();
        expect(mocks.refreshStatus).toHaveBeenCalledTimes(2);
      }],
      ["监听事件推进 generation 后不应用旧状态，合并读取最新版本", async () => {
        let finish!: (value: StatusSnapshot) => void;
        mocks.refreshStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        mocks.refreshStatus.mockResolvedValue({ ...snapshot, generation: 5 });
        render(App);
        await openRepo();
        const focus = mocks.listenEvent.mock.calls.find(([name]) => name === "window-focused")![1];
        const changed = mocks.listenEvent.mock.calls.find(([name]) => name === "repo-changed")![1];
        focus();
        changed({ path: repoPath, generation: 5, degraded: false });
        finish({ ...snapshot, files: [], generation: 4 });
        await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalledTimes(2));
        expect(mocks.refreshStatus).toHaveBeenLastCalledWith(repoPath, 5, expect.any(Number));
        await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
      }],
      ["重新打开同一路径后丢弃旧会话的刷新结果", async () => {
        let finish!: (value: StatusSnapshot) => void;
        mocks.refreshStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        render(App);
        await openRepo();
        const focus = mocks.listenEvent.mock.calls.find(([name]) => name === "window-focused")![1];
        focus();
        // 弹层选当前仓库只收起、不重读，同一路径重新打开走命令面板的切换命令。
        const palette = await openPalette();
        await fireEvent.click(within(palette).getByRole("option", { name: /切换到 demo/ }));
        await waitFor(() => expect(mocks.openRepository).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
        finish({ ...snapshot, files: [] });
        await settle();
        expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0);
      }],
      ["从弹层切到另一个仓库后丢弃旧仓库的刷新结果", async () => {
        let finish!: (value: StatusSnapshot) => void;
        mocks.refreshStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: "C:/work/other", openedAtMs: 2 }]);
        render(App);
        await openRepo();
        const focus = mocks.listenEvent.mock.calls.find(([name]) => name === "window-focused")![1];
        focus();
        await fireEvent.click(titleBar().getByRole("button", { name: "当前仓库 demo" }));
        const popover = await screen.findByRole("dialog", { name: "切换仓库" });
        await fireEvent.click(within(popover).getByRole("option", { name: /other/ }));
        await waitFor(() => expect(mocks.openRepository).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
        finish({ ...snapshot, files: [] });
        await settle();
        expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0);
      }],
      ["较早的探测晚到达时不盖掉新结果", async () => {
        mocks.mergeSession.mockResolvedValue(mergeSessionWith("merge"));
        render(App);
        await openRepo();
        const banner = () => document.querySelector('.workbench-view[data-active="true"] [data-merge-banner]');
        await waitFor(() => expect(banner()).toBeTruthy());

        const resolvers: ((value: unknown) => void)[] = [];
        mocks.mergeSession.mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
        await press("r");
        await waitFor(() => expect(resolvers).toHaveLength(1));
        await waitFor(() => expect(document.querySelector("[data-diff-row]")).toBeTruthy());
        await tick();
        await press("r");
        await waitFor(() => expect(resolvers).toHaveLength(2));

        resolvers[1](mergeSessionWith("merge"));
        await tick();
        resolvers[0](mergeSessionWith("none"));
        await tick();
        await tick();
        expect(banner(), "旧探测说没有合并，也不能盖掉较新的结果").toBeTruthy();

        // 同一旧结果反过来也不能抢先：较新探测说结束时提示收起。
        const more: ((value: unknown) => void)[] = [];
        mocks.mergeSession.mockImplementation(() => new Promise((resolve) => more.push(resolve)));
        await press("r");
        await waitFor(() => expect(more).toHaveLength(1));
        await press("r");
        await waitFor(() => expect(more).toHaveLength(2));
        more[1](mergeSessionWith("none"));
        await waitFor(() => expect(banner()).toBeNull());
        more[0](mergeSessionWith("merge"));
        await tick();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(banner()).toBeNull();
      }],
      ["已关闭弹层的迟到响应不回写模块缓存", async () => {
        const main = "C:/work/closed-scan";
        useRecent([{ name: "closed-scan", path: main, openedAtMs: 1 }]);
        let finish!: (value: unknown) => void;
        mocks.worktreeOverview.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
        const popover = await openSwitcher();
        await closeSwitcher(popover);
        finish({ checkedAtMs: 1_700_001_000_000, items: [item({ path: main, dirty: true, changed: 99 })] });
        await tick();
        mocks.worktreeOverview.mockRejectedValueOnce({ message: "读取失败" });
        const reopened = await openRepoSwitcher();
        await waitFor(() => expect(reopened.querySelector('[data-worktree-status="failed"]')).toBeTruthy());
        expect(row(reopened, main)?.textContent).not.toContain("有改动 99");
      }],
      ["迟到的总览不会把已经不在最近列表里的路径放回来", async () => {
        const kept = "C:/work/kept";
        const orphan = "C:/work/orphan";
        let finishOverview!: (value: unknown) => void;
        mocks.worktreeOverview.mockReturnValueOnce(new Promise((resolve) => (finishOverview = resolve)));
        useRecent([{ name: "kept", path: kept, openedAtMs: 1 }]);
        mocks.repoHeads.mockResolvedValue([]);
        render(App);
        await openRepo();
        await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
        const popover = await screen.findByRole("dialog", { name: "切换仓库" });
        // 打开中的 demo + kept；迟到的总览还没有结果。
        await waitFor(() => expect(options(popover)).toHaveLength(2));

        finishOverview({
          checkedAtMs: 1_700_000_222_000,
          items: [
            item({ path: kept, branch: "main", mainPath: kept, checkedAtMs: 1_700_000_222_000 }),
            item({ path: orphan, branch: "main", mainPath: orphan, recent: false, checkedAtMs: 1_700_000_222_000 }),
          ],
        });
        await waitFor(() => expect(row(popover, kept)?.textContent).toContain("干净"));
        expect(row(popover, orphan), "无法归属到任何最近仓库的项不出现").toBeNull();
        expect(options(popover)).toHaveLength(2);
      }],
    ]);
  }, 8 * STEP_TIMEOUT);
});

async function dragEvent(name: "enter" | "leave" | "drop", paths: string[] = []) {
  const eventName = `tauri://drag-${name}`;
  await waitFor(() => expect(mocks.listenEvent.mock.calls.some(([event]) => event === eventName)).toBe(true));
  const handler = mocks.listenEvent.mock.calls.find(([event]) => event === eventName)![1];
  handler({ paths });
  await tick();
}

describe("原生文件夹拖放", () => {
  it("拖放与命令打开无效目标、多目录、在途或弹窗打开时都不切换仓库", async () => {
    await runSteps([
      ["拒绝多文件夹拖放，不静默选择其中一个", async () => {
        render(App);
        await dragEvent("drop", ["C:/one", "C:/two"]);
        expect(screen.getAllByText("请一次拖入一个仓库文件夹。").length).toBeGreaterThan(0);
        expect(mocks.addRepository).not.toHaveBeenCalled();
      }],
      ...[
        ["not_repository", "该目录不是 Git 仓库，未做任何修改。"],
        ["not_directory", "请选择文件夹。"],
      ].map(([code, message]): Step => [`${code} 失败保留当前仓库`, async () => {
        mocks.addRepository.mockRejectedValue({ code, message });
        render(App);
        await openRepo();
        await dragEvent("drop", ["C:/invalid"]);
        await waitFor(() => expect(screen.getAllByText(message).length).toBeGreaterThan(0));
        expect(document.querySelector(".file-list")).toBeTruthy();
        expect(mocks.createRepository).not.toHaveBeenCalled();
      }]),
      ["打开尚未结束时拒绝连续拖入，避免覆盖在途结果", async () => {
        let finish!: (value: unknown) => void;
        mocks.addRepository.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
        render(App);
        await dragEvent("drop", ["C:/first"]);
        await waitFor(() => expect(mocks.addRepository).toHaveBeenCalledTimes(1));
        await dragEvent("drop", ["C:/second"]);
        expect(mocks.addRepository).toHaveBeenCalledTimes(1);
        finish({ summary: { name: "first", path: "C:/first" }, generation: 4, snapshot, draft: "", watchDegraded: false });
        await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
      }],
      ["对话框打开时不切换仓库", async () => {
        render(App);
        await openPalette();
        await dragEvent("drop", ["C:/other"]);
        expect(mocks.addRepository).not.toHaveBeenCalled();
        expect(screen.getByRole("dialog", { name: "命令面板" })).toBeTruthy();
      }],
      ["添加仓库：拖放与命令入口对无效路径给出同一原因，不初始化也不改写", async () => {
        const message = "该目录不是 Git 仓库，未做任何修改。";
        mocks.addRepository.mockRejectedValue({ code: "not_repository", message });
        mocks.pickDirectory.mockResolvedValue("C:/plain-folder");
        render(App);
        await waitFor(() => expect(document.querySelector(".welcome")).toBeTruthy());

        const palette = await openPalette();
        await fireEvent.click(within(palette).getByRole("option", { name: /^添加仓库/ }));
        await waitFor(() => expect(mocks.addRepository).toHaveBeenCalledWith("C:/plain-folder", expect.any(Number)));
        await waitFor(() => expect(document.querySelector(".toast-message")?.textContent).toBe(message));

        await dragEvent("drop", ["C:/plain-folder"]);
        await waitFor(() => expect(mocks.addRepository).toHaveBeenCalledTimes(2));
        expect(document.querySelector(".toast-message")?.textContent, "两个入口给出同一原因").toBe(message);
        expect(mocks.createRepository).not.toHaveBeenCalled();
        expect(document.querySelector(".welcome"), "仍在起始页，没有被打开成仓库").toBeTruthy();
        expect(screen.getByRole("button", { name: /新建仓库/ }), "下一步入口就在起始页").toBeTruthy();
      }],
      ["添加仓库：路径不存在时只说明原因，不创建目录也不改写文件", async () => {
        const message = "路径不存在，未创建或修改任何文件。";
        mocks.addRepository.mockRejectedValue({ code: "path_missing", message });
        mocks.pickDirectory.mockResolvedValue("C:/missing");
        render(App);
        await waitFor(() => expect(document.querySelector(".welcome")).toBeTruthy());

        const palette = await openPalette();
        await fireEvent.click(within(palette).getByRole("option", { name: /^添加仓库/ }));
        await waitFor(() => expect(mocks.addRepository).toHaveBeenCalledWith("C:/missing", expect.any(Number)));
        await waitFor(() => expect(document.querySelector(".toast-message")?.textContent).toBe(message));
        expect(mocks.createRepository, "只检查身份，不会为无效路径初始化仓库").not.toHaveBeenCalled();
        expect(document.querySelector(".welcome")).toBeTruthy();
      }],
    ]);
  }, 7 * STEP_TIMEOUT);

  it("切换仓库前保存提交草稿，失败留在原仓，往返后恢复", async () => {
    await runSteps([
      ["拖放切换前保存尚未自动保存的提交草稿", async () => {
        mocks.addRepository.mockResolvedValue({
          summary: { name: "other", path: "C:/other" }, generation: 4, snapshot, draft: "", watchDegraded: false,
        });
        render(App);
        await openRepo();
        await fireEvent.input(document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!, {
          target: { value: "保留当前仓库的说明" },
        });
        await dragEvent("drop", ["C:/other"]);
        await waitFor(() => expect(mocks.addRepository).toHaveBeenCalled());
        expect(mocks.saveDraft).toHaveBeenCalledWith(repoPath, "保留当前仓库的说明");
        expect(mocks.saveDraft.mock.invocationCallOrder[0]).toBeLessThan(mocks.addRepository.mock.invocationCallOrder[0]);
      }],
      ["草稿保存失败时保留当前仓库和输入", async () => {
        mocks.saveDraft.mockRejectedValue({ code: "state_write", message: "无法保存草稿。" });
        render(App);
        await openRepo();
        await fireEvent.input(document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!, {
          target: { value: "尚未保存的说明" },
        });
        await dragEvent("drop", ["C:/other"]);
        await waitFor(() => expect(screen.getAllByText("无法保存草稿。").length).toBeGreaterThan(0));
        expect(mocks.addRepository).not.toHaveBeenCalled();
        expect(document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!.value).toBe("尚未保存的说明");
      }],
      ["A→B→A 恢复选择、视图与提交草稿，并在取消旧读取后才打开目标", async () => {
        const other = "C:/work/other";
        mocks.getSettings.mockResolvedValue({
          ...appSettings,
          titlebarNavigation: true,
          recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: other, openedAtMs: 2 }],
        });
        const saved = new Map<string, string>();
        mocks.saveDraft.mockImplementation(async (path: string, message: string) => { saved.set(path, message); });
        mocks.openRepository.mockImplementation(async (path: string) => ({
          summary: { name: path === repoPath ? "demo" : "other", path }, generation: 4, snapshot,
          draft: saved.get(path) ?? "", watchDegraded: false,
        }));
        render(App); await openRepo();
        const list = document.querySelector<HTMLElement>(".file-list")!;
        const target = list.querySelector<HTMLElement>('.file-row[title="src/app.css"]')!;
        await fireEvent.click(target);
        const input = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]") ?? screen.getByRole("textbox", { name: /提交说明/ });
        await fireEvent.input(input, { target: { value: "只属于 A 的提交说明" } });
        async function switchTo(name: string, path: string) {
          await fireEvent.click(titleBar().getByRole("button", { name: /当前仓库/ }));
          const popover = await screen.findByRole("dialog", { name: "切换仓库" });
          await fireEvent.click(within(popover).getByRole("option", { name: new RegExp(name) }));
          await waitFor(() => expect(mocks.openRepository).toHaveBeenLastCalledWith(path, expect.any(Number)));
          await waitFor(() => expect(titleBar().getByRole("button", { name: `当前仓库 ${name}` })).toBeTruthy());
          await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
        }
        await press("3");
        expect(document.querySelector<HTMLButtonElement>('[data-navigate="back"]')?.disabled).toBe(false);
        await press("1");
        await switchTo("other", other);
        expect(document.querySelector<HTMLButtonElement>('[data-navigate="back"]')?.disabled).toBe(true);
        expect((document.querySelector(".composer [data-commit-summary]") as HTMLInputElement)?.value ?? "").not.toContain("只属于 A");
        expect(mocks.saveDraft).toHaveBeenCalledWith(repoPath, "只属于 A 的提交说明");
        await switchTo("demo", repoPath);
        await waitFor(() => expect((document.querySelector(".composer [data-commit-summary]") as HTMLInputElement)?.value).toBe("只属于 A 的提交说明"));
        expect(document.querySelector('.file-row[aria-selected="true"]')?.getAttribute("title")).toBe("src/app.css");
        expect(mocks.cancelReads.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.openRepository.mock.invocationCallOrder.at(-1)!);
      }],
    ]);
  }, 3 * STEP_TIMEOUT);
});

/** 键盘层挂在 window 上，所以用真实事件派发；tick 保证 Svelte 已把状态刷进 DOM。 */
async function press(key: string) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true }));
  await tick();
}

/** 打开夹具仓库，等到改动视图与差异都就绪。 */
async function openRepo() {
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
  await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
}

/** 合并会话夹具：只有 operation 与 canAbort 影响左栏提示。 */
function mergeSessionWith(operation: "merge" | "none") {
  return {
    generation: 4,
    operation,
    canContinue: false,
    canAbort: operation === "merge",
    source: null,
    target: "main",
    headOid: branch.headOid,
    conflicts: [],
    unresolved: 0,
    note: "",
  };
}

/** 换掉夹具的最近仓库列表，其余设置不变。 */
function useRecent(recent: { name: string; path: string; openedAtMs: number }[]) {
  mocks.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
    recent,
    settingsWarning: null,
  });
}

/** 分支夹具：当前分支不在最前，带一条其他工作区占用的分支和 origin/HEAD。 */
function branchFixture() {
  const record = (name: string, remote = false, worktree: string | null = null) => ({ name, remote, current: name === "main", upstream: null, worktree });
  return {
    generation: 4,
    branches: [record("origin/HEAD", true), record("origin/develop", true), record("develop"), record("shared", false, "D:/wt"), record("main")],
    snapshot,
  };
}

function titleBar() {
  return within(document.querySelector<HTMLElement>("header.titlebar")!);
}

async function openPalette() {
  await press("k");
  return screen.findByRole("dialog", { name: "命令面板" });
}

/** 主题解析用：可控的 matchMedia，能改 matches 并通知已注册的 change 监听。 */
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

/** 外壳默认设置：单个用例要开启「创建 MR / PR」时按此展开，避免改到共享夹具。 */
const appSettings = {
  theme: "dark",
  panelWidths: { sidebar: 256, files: 360 },
  git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
  recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
  settingsWarning: null,
};

// 弹窗与历史面板按需加载：先载入模块，首次转换的耗时不计入用例里等待弹窗的时限。
beforeAll(async () => {
  await Promise.all([...Object.values(taskPanels).map((panel) => panel.load()), import("../src/lib/components/HistoryPanel.svelte")]);
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  // 命令面板的「最近使用」存在 localStorage：每个用例从空记录开始。
  globalThis.localStorage?.removeItem("twiglane.paletteRecent");
  // 代码偏好是模块级 $state + localStorage：每个用例复位，避免字号/布局跨用例污染。
  globalThis.localStorage?.removeItem("twiglane.codePrefs");
  resetCodePrefs();
  // cliora 来源是模块级会话状态：上一个用例的跳转不能把「返回 cliora」带进下一个用例。
  resetClioraReview();
  deepLink.handler = null;
  deepLink.getCurrent.mockResolvedValue(null);
  deepLink.onOpenUrl.mockImplementation(async (handler: (urls: string[]) => void) => {
    deepLink.handler = handler;
    return () => {};
  });
  // 审阅进度是模块级会话状态：用例之间必须清空，否则上一个用例的标记会带进来。
  resetReviewProgress();
  mocks.getSettings.mockResolvedValue({ ...appSettings });
  mocks.workspaceList.mockResolvedValue({ hostId: "host", projects: [] });
  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.pickDirectory.mockResolvedValue(null);
  mocks.pickFile.mockResolvedValue(null);
  // 文件视图的目录与内容：外壳测试只用来看视图是否保活、是否按需读取。
  mocks.repositoryDirectory.mockResolvedValue({
    generation: 4,
    path: "",
    entries: [
      { name: "README.md", path: "README.md", kind: "file", ignored: false, size: 20, error: null },
      { name: "src", path: "src", kind: "directory", ignored: false, size: null, error: null },
    ],
    errors: [],
  });
  mocks.repositoryFileContent.mockResolvedValue({
    generation: 4,
    path: "README.md",
    kind: "text",
    size: 20,
    offset: 0,
    lines: ["# demo"],
    nextOffset: 1,
    hasMore: false,
    truncated: false,
    message: null,
  });
  mocks.repositoryEditSnapshot.mockResolvedValue({
    generation: 4,
    path: "README.md",
    state: "editable",
    editable: true,
    size: 8,
    digest: "d".repeat(64),
    text: "# demo\n",
    bom: false,
    lineEnding: "lf",
    finalNewline: true,
    message: "",
  });
  mocks.openRepository.mockResolvedValue({
    summary: { name: "demo", path: repoPath },
    generation: 4,
    snapshot,
    draft: "",
    watchDegraded: false,
  });
  mocks.refreshStatus.mockResolvedValue(snapshot);
  mocks.submoduleList.mockImplementation(async (_path: string, generation: number) => ({ generation, entries: [] }));
  mocks.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => diffFor(path, staged));
  // 只读文档正文：按请求的来源回正文，来源标签与版本由外壳与阅读窗口显示。
  mocks.repositoryDocument.mockImplementation(async (_repo: string, source: { revision: string; path: string }, generation: number, _id: number, mode = "document", offset = 0) => ({
    generation,
    source,
    kind: "text",
    size: 32,
    version: `${source.revision}:${offset}`,
    text: mode === "source" ? null : `# ${source.revision} 版本\n\n正文`,
    complete: mode === "document",
    offset,
    lines: mode === "source" ? [`# ${source.revision} 版本`, "", "正文"] : [],
    nextOffset: offset + 3,
    hasMore: false,
    truncated: false,
    message: null,
  }));
  mocks.mergeSession.mockImplementation(async (_path: string, generation: number) => ({
    generation,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: branch.headOid,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot: { ...snapshot, generation },
  }));
  // 标签视图的远程核对、区间与推送：默认不可达/空，用例按需覆盖（clearAllMocks 不会复位实现）。
  mocks.tagRemoteState.mockReset().mockRejectedValue({ code: "git_failed", message: "remote unavailable" });
  mocks.tagRange.mockReset().mockImplementation(async (_path: string, headOid: string, baseOid: string | null, offset: number, generation: number) => ({
    generation, headOid, baseOid, total: 0, offset, pageSize: 100, hasMore: false, commits: [], inCurrentBranch: null,
  }));
  mocks.pushTag.mockReset().mockRejectedValue({ code: "git_failed", message: "not configured" });
  mocks.resolveRevision.mockReset().mockRejectedValue({ code: "not_found", message: "not found" });
  mocks.saveDraft.mockResolvedValue(undefined);
  mocks.setTheme.mockResolvedValue(undefined);
  mocks.setTagSort.mockReset().mockResolvedValue(undefined);
  mocks.setHistoryMenuMode.mockReset().mockResolvedValue(undefined);
  mocks.terminalProfiles.mockResolvedValue([]);
  mocks.setPanelWidths.mockImplementation(async (widths: unknown) => widths);
  mocks.cancelReads.mockResolvedValue(undefined);
  mocks.historyPage.mockImplementation(async (_path: string, query: string, offset: number) => ({
    generation: 4,
    query,
    offset,
    pageSize: 100,
    hasMore: false,
    state: "ok",
    commits,
  }));
  mocks.commitDetail.mockImplementation(async (_path: string, oid: string) => {
    const commit = commits.find((item) => item.oid === oid) ?? commits[0];
    return {
      generation: 4,
      commit,
      body: "",
      root: false,
      merge: false,
      selectedParent: commit.parents[0],
      files: [],
    };
  });
  // 总览默认没有额外项：用例按需覆盖，没配 heads 的行仍显示「状态未知」。
  mocks.worktreeOverview.mockResolvedValue({ items: [], checkedAtMs: 1_700_000_000_000 });
  mocks.linkedWorktreeOverview.mockResolvedValue({ items: [], checkedAtMs: 1_700_000_000_000 });
  mocks.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.mergePreview.mockImplementation(async (_path: string, source: string, target: string | null) => ({
    generation: 5,
    source,
    target: target ?? "main",
    headOid: branch.headOid,
    dirty: false,
    localPaths: [],
    canStart: true,
    operation: "none",
    note: "可以合并或变基。",
    current: "main",
    needsSwitch: Boolean(target),
    incoming: 1,
    outgoing: 1,
    upToDate: false,
    fastForward: false,
    commits: [],
    files: [],
    filesTotal: 0,
    conflictCheck: "clean",
    conflictPaths: [],
    blocker: null,
  }));
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  document.documentElement.removeAttribute("data-terminal-open");
  document.documentElement.style.removeProperty("--terminal-toast-offset");
  resetCodePrefs();
  if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

describe("应用外壳", () => {
  it("改动视图隐藏时推送失败仍弹通知并可重试，设置写盘失败回滚并提示", async () => {
    await runSteps([
      ["改动视图隐藏时推送失败仍弹通知，回到改动后只留提交区一处并可重试", async () => {
        mocks.commitAndPush.mockResolvedValueOnce({
          committed: true,
          pushed: false,
          retryPush: true,
          pushUnconfirmed: false,
          oid: "abcdef1234567",
          branch: "main",
          summary: "已提交 abcdef1",
          pushError: "fatal: unable to access 'https://example.com/demo.git/': Could not resolve host",
          generation: 5,
          snapshot: { ...snapshot, generation: 5, files: [] },
        });
        render(App);
        await openRepo();
        await fireEvent.input(document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!, {
          target: { value: "从历史视图提交并推送" },
        });
        const nav = () => document.querySelector<HTMLElement>('.workbench-view[data-active="true"] nav[aria-label="视图"]')!;
        await fireEvent.click(within(nav()).getByRole("button", { name: "提交历史" }));
        await waitFor(() => expect(document.querySelector('.workbench-view[data-view-scope="changes"]')?.hasAttribute("inert")).toBe(true));

        const palette = await openPalette();
        await fireEvent.click(within(palette).getByRole("option", { name: /提交并推送/ }));
        await waitFor(() => expect(mocks.commitAndPush).toHaveBeenCalledTimes(1));

        // 提交区是 inert 的：失败改由一条常驻错误通知说明，主文是可读说明，原始输出在详情里。
        const toast = await waitFor(() => {
          const node = document.querySelector<HTMLElement>(".toast.error");
          expect(node, "非改动视图里推送失败必须可见").toBeTruthy();
          return node!;
        });
        const text = toast.querySelector(".toast-message")?.textContent ?? "";
        expect(text).toContain("推送失败");
        expect(text).toContain("本地提交 abcdef1 已完成");
        expect(text).not.toContain("Could not resolve host");
        expect(toast.querySelector(".toast-detail")?.textContent).toContain("Could not resolve host");
        expect(document.querySelectorAll(".toast.error"), "只有一条").toHaveLength(1);

        // 回到改动：通知收起，失败只留在提交区的推送行（带重试）。
        await fireEvent.click(within(toast).getByRole("button", { name: "回到改动" }));
        await waitFor(() => expect(document.querySelector('.workbench-view[data-view-scope="changes"]')?.hasAttribute("inert")).toBe(false));
        await waitFor(() => expect(document.querySelector(".toast.error")).toBeNull());
        expect(document.querySelector("[data-push-error]")?.textContent).toContain("Could not resolve host");
        expect(screen.getByRole("button", { name: "重试推送" })).toBeTruthy();
      }],
      ["标签排序写盘失败时回滚到原排序并提示，标签视图与弹窗共用同一偏好", async () => {
        const tags = [
          {
            name: "v2.1.0",
            targetOid: "2".repeat(40),
            annotated: true,
            message: "older release",
            commitSubject: "older release",
            tagger: "Ada",
            taggedAt: 1_700_000_100,
            createdAt: 1_700_000_100,
            committedAt: 1_700_000_100,
          },
          {
            name: "v1.2.0",
            targetOid: "1".repeat(40),
            annotated: true,
            message: "newer release",
            commitSubject: "newer release",
            tagger: "Ada",
            taggedAt: 1_700_000_900,
            createdAt: 1_700_000_900,
            committedAt: 1_700_000_900,
          },
        ];
        mocks.getSettings.mockResolvedValue({ ...appSettings, tagsView: true, tagSort: "time" });
        mocks.tagState.mockResolvedValue({ generation: 4, tags, snapshot });
        mocks.branchState.mockResolvedValue(branchFixture());
        mocks.setTagSort.mockReset().mockResolvedValueOnce(undefined).mockRejectedValueOnce({ code: "io", message: "无法保存标签排序。" });

        render(App);
        await openRepo();
        await fireEvent.click(document.querySelector<HTMLButtonElement>('.view-switcher [data-view="tags"]')!);
        const pane = () => document.querySelector<HTMLElement>('.workbench-view[data-view-scope="tags"]')!;
        const paneTagNames = () => [...pane().querySelectorAll<HTMLElement>("[data-tag-row]")].map((node) => node.dataset.tagRow);
        await waitFor(() => expect(paneTagNames()).toEqual(["v1.2.0", "v2.1.0"]));

        // 切为按版本号倒序：持久化调用并立即重排
        const paneSort = within(pane()).getByRole("group", { name: "标签排序方式" });
        await fireEvent.click(within(paneSort).getByRole("button", { name: "按版本号" }));
        await waitFor(() => expect(mocks.setTagSort).toHaveBeenCalledWith("version"));
        await waitFor(() => expect(paneTagNames()).toEqual(["v2.1.0", "v1.2.0"]));

        // 打开分支与标签弹窗的标签页：共享同一偏好（按版本号倒序）
        await fireEvent.click(titleBar().getByRole("button", { name: "当前分支 main" }));
        const popover = await screen.findByRole("dialog", { name: "切换分支" });
        await fireEvent.click(within(popover).getByRole("button", { name: "管理分支与标签" }));
        const dialog = await screen.findByRole("dialog", { name: "分支与标签" });
        await fireEvent.click(within(dialog).getByRole("tab", { name: /标签/ }));
        const dialogTagNames = () => [...dialog.querySelectorAll<HTMLElement>("[data-tag-more]")].map((node) => node.dataset.tagMore);
        await waitFor(() => expect(dialogTagNames()).toEqual(["v2.1.0", "v1.2.0"]));

        // 写盘失败时回滚到旧排序（version）并提示错误
        const dialogSort = within(dialog).getByRole("group", { name: "标签排序方式" });
        await fireEvent.click(within(dialogSort).getByRole("button", { name: "按时间" }));
        await waitFor(() => expect(mocks.setTagSort).toHaveBeenLastCalledWith("time"));
        await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("无法保存标签排序"));
        await waitFor(() => expect(dialogTagNames()).toEqual(["v2.1.0", "v1.2.0"]));
        expect(within(dialogSort).getByRole("button", { name: "按版本号" }).getAttribute("aria-pressed")).toBe("true");
      }],
      ["历史右键菜单模式写盘失败时回滚并提示", async () => {
        mocks.getSettings.mockResolvedValue({ ...appSettings, historyMenuMode: "nested" });
        mocks.setHistoryMenuMode.mockReset().mockResolvedValueOnce(undefined).mockRejectedValueOnce({ code: "io", message: "无法保存菜单模式。" });

        render(App);
        await openRepo();
        await fireEvent.click(document.querySelector<HTMLButtonElement>('.view-switcher [data-view="history"]')!);
        const historyRow = await waitFor(() => {
          const rows = document.querySelectorAll<HTMLElement>('.workbench-view[data-view-scope="history"] .history-row');
          expect(rows.length).toBeGreaterThan(1);
          return rows[1];
        });

        // 默认折叠模式：创建项直达一级，复制/改写历史/更多保持子菜单
        await fireEvent.contextMenu(historyRow, { clientX: 60, clientY: 60 });
        let menu = rootMenu();
        expect(within(menu).getByRole("menuitem", { name: "从此提交新建分支…" })).toBeTruthy();
        expect(within(menu).getByRole("menuitem", { name: "在此提交新建标签…" })).toBeTruthy();
        expect(within(menu).getByRole("menuitem", { name: "复制" }).getAttribute("aria-haspopup")).toBe("menu");
        await fireEvent.keyDown(menu, { key: "Escape" });
        await waitFor(() => expect(document.querySelector(".context-menu")).toBeNull());

        // 在设置里切为平铺模式
        await fireEvent.click(titleBar().getByRole("button", { name: "设置" }));
        const settingsDialog = await screen.findByRole("dialog", { name: "设置" });
        await fireEvent.click(settingsDialog.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
        const modeGroup = await within(settingsDialog).findByRole("group", { name: "历史右键菜单模式" });
        await fireEvent.click(within(modeGroup).getByRole("button", { name: "平铺" }));
        await waitFor(() => expect(mocks.setHistoryMenuMode).toHaveBeenCalledWith("flat"));
        expect(within(modeGroup).getByRole("button", { name: "平铺" }).getAttribute("aria-pressed")).toBe("true");
        await fireEvent.click(settingsDialog.querySelector<HTMLElement>('[aria-label="关闭对话框"]')!);
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());

        // 回到历史右键：全部一级平铺展开、无子菜单，复制项带「复制…」前缀
        await fireEvent.contextMenu(historyRow, { clientX: 60, clientY: 60 });
        menu = rootMenu();
        expect(within(menu).getByRole("menuitem", { name: "从此提交新建分支…" })).toBeTruthy();
        expect(within(menu).getByRole("menuitem", { name: "复制提交哈希" })).toBeTruthy();
        expect(menu.querySelector('[aria-haspopup="menu"]')).toBeNull();
        await fireEvent.keyDown(menu, { key: "Escape" });
        await waitFor(() => expect(document.querySelector(".context-menu")).toBeNull());

        // 写盘失败时回滚为「平铺」并报错
        await fireEvent.click(titleBar().getByRole("button", { name: "设置" }));
        const reopened = await screen.findByRole("dialog", { name: "设置" });
        await fireEvent.click(reopened.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
        const reopenedGroup = await within(reopened).findByRole("group", { name: "历史右键菜单模式" });
        await fireEvent.click(within(reopenedGroup).getByRole("button", { name: "折叠" }));
        await waitFor(() => expect(mocks.setHistoryMenuMode).toHaveBeenLastCalledWith("nested"));
        await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("无法保存菜单模式"));
        expect(within(reopenedGroup).getByRole("button", { name: "平铺" }).getAttribute("aria-pressed")).toBe("true");
      }],
      ["实验工作台开关写盘失败时保持原架构，写入在途时禁用并说明原因", async () => {
        mocks.getSettings.mockResolvedValue({ ...appSettings, experimentalWorkbench: false });
        mocks.setExperimentalWorkbench.mockReset().mockRejectedValueOnce({ code: "io", message: "无法保存工作台设置。" });

        render(App);
        await openRepo();

        // 持久化失败：保持默认旧架构并弹出错误提示
        await fireEvent.click(titleBar().getByRole("button", { name: "设置" }));
        const dialog = await screen.findByRole("dialog", { name: "设置" });
        const toggle = within(dialog).getByRole("checkbox", { name: /实验性新工作台架构/ }) as HTMLInputElement;
        expect(toggle.checked).toBe(false);
        await fireEvent.click(toggle);

        await waitFor(() => expect(mocks.setExperimentalWorkbench).toHaveBeenCalledWith(true));
        await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("无法保存工作台设置"));
        expect(toggle.checked).toBe(false);
        expect(document.querySelector("[data-repo-tabbar]")).toBeNull();
        await fireEvent.click(within(dialog).getByRole("button", { name: "关闭对话框" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());

        // 写入在途（fetch 未返回）时打开设置：开关应禁用并展示原因
        let releaseFetch!: (value: StatusSnapshot) => void;
        mocks.fetchRemote.mockImplementationOnce(() => new Promise<StatusSnapshot>((resolve) => (releaseFetch = resolve)));
        await fireEvent.click(titleBar().getByRole("button", { name: /获取更新/ }));
        await waitFor(() => expect(document.querySelector(".statusbar .sb-busy")).toBeTruthy());

        await fireEvent.click(titleBar().getByRole("button", { name: "设置" }));
        const busyDialog = await screen.findByRole("dialog", { name: "设置" });
        const busyToggle = within(busyDialog).getByRole("checkbox", { name: /实验性新工作台架构/ }) as HTMLInputElement;
        expect(busyToggle.disabled).toBe(true);
        expect(busyDialog.textContent).toContain("写入操作正在进行");

        releaseFetch(snapshot);
        await waitFor(() => expect(busyToggle.disabled).toBe(false));
      }],
    ]);
  }, 4 * STEP_TIMEOUT);

  it("撤销批量暂存不动原先已部分暂存的文件", async () => {
    const allStaged: StatusSnapshot = {
      ...snapshot,
      generation: 5,
      files: changes.map((file) => ({ ...file, staged: file.staged === "none" ? "modified" : file.staged, unstaged: "none", untracked: false })),
    };
    mocks.stageFiles.mockResolvedValue(allStaged);
    mocks.unstageFiles.mockResolvedValue({ ...snapshot, generation: 6 });
    render(App);
    await openRepo();
    const palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /^全部暂存/ }));
    await waitFor(() => expect(mocks.stageFiles).toHaveBeenCalled());
    const staged = mocks.stageFiles.mock.calls.flatMap((call) => call[1] as string[]);
    expect(staged).toContain("src/app.css");

    const toast = await waitFor(() => {
      const node = [...document.querySelectorAll<HTMLElement>(".toast")].find((item) => item.textContent?.includes("已暂存"));
      expect(node).toBeTruthy();
      return node!;
    });
    expect(toast.querySelector(".toast-message")?.textContent).toContain("1 个原先已有部分暂存");
    await fireEvent.click(within(toast).getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(mocks.unstageFiles).toHaveBeenCalled());
    const unstaged = mocks.unstageFiles.mock.calls.flatMap((call) => call[1] as string[]);
    expect(unstaged, "部分暂存的文件保留原有暂存").not.toContain("src/app.css");
    expect(new Set(unstaged)).toEqual(new Set(staged.filter((path) => path !== "src/app.css")));
  });

  it("断网时远程操作卡住不挡切换，切换先停止远程命令", async () => {
    let fail!: (error: unknown) => void;
    mocks.pullFastForward.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    mocks.cancelRemote.mockImplementation(async () => { fail({ code: "cancelled", generation: 4, message: "已取消远程操作。" }); });
    useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: "C:/work/other", openedAtMs: 2 }]);
    render(App);
    await openRepo();
    await fireEvent.click(titleBar().getByRole("button", { name: /^拉取/ }));
    await waitFor(() => expect(mocks.pullFastForward).toHaveBeenCalledTimes(1));
    const before = mocks.openRepository.mock.calls.length;
    await fireEvent.click(titleBar().getByRole("button", { name: "当前仓库 demo" }));
    const popover = await screen.findByRole("dialog", { name: "切换仓库" });
    expect(popover.querySelector("[data-switch-note]")?.textContent).toContain("先停止它");
    const other = within(popover).getByRole("option", { name: /other/ });
    expect(other.getAttribute("aria-disabled"), "远程操作只是在等网络，不挡切换").toBeNull();
    await fireEvent.click(other);
    await waitFor(() => expect(mocks.cancelRemote).toHaveBeenCalledWith(repoPath));
    await waitFor(() => expect(mocks.openRepository.mock.calls.length).toBeGreaterThan(before));
    expect(mocks.openRepository.mock.calls.at(-1)?.[0]).toBe("C:/work/other");
  });

  it("差异续读只保护原上下文，期间三个入口都阻止切换并说明原因", async () => {
    await runSteps([
      ...["旧分页", "旧错误", "快照变化", "位置不连续", "正确分页"].map((scenario): Step => [`主差异续读保护同路径的新上下文（${scenario}）`, async () => {
        const base = diffFor("src/App.svelte", false);
        const first = { ...base, lines: base.lines.slice(0, 3), hunks: [{ ...base.hunks[0], lineCount: 3 }] };
        let resolve!: (value: DiffResponse) => void;
        let reject!: (error: unknown) => void;
        mocks.loadDiff.mockImplementation(async (_repo, _path, _staged, _generation, _id, _original, offset, _limit, context) => {
          if (offset === 0) return context === 15 ? { ...base, snapshot: "new", lines: base.lines.map((line) => ({ ...line, text: " new-context" })) } : first;
          return new Promise<DiffResponse>((done, fail) => { resolve = done; reject = fail; });
        });
        resetDiffPrefs();
        try {
          render(App);
          await openRepo();
          await fireEvent.click(screen.getByRole("button", { name: "继续加载" }));
          await waitFor(() => expect(resolve).toBeTypeOf("function"));
          if (scenario.startsWith("旧")) {
            setContextLines(15);
            await waitFor(() => expect(document.body.textContent).toContain("new-context"));
          }
          if (scenario === "旧错误") reject({ code: "failed", message: "旧分页错误" });
          else resolve({
            ...base, snapshot: scenario === "快照变化" ? "different" : "snap",
            offset: scenario === "位置不连续" ? 1 : 3,
            lines: base.lines.slice(3), hunks: first.hunks,
          });
          await waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-sync-action="fetch"]')?.disabled).toBe(false));
          if (scenario.startsWith("旧")) {
            expect(document.body.textContent).toContain("new-context");
            expect(document.body.textContent).not.toContain("旧分页错误");
          } else if (scenario === "正确分页") {
            await waitFor(() => expect(document.body.textContent).toContain("row-5"));
          } else {
            await waitFor(() => expect(document.body.textContent).toContain("分页位置已变化"));
            expect(document.body.textContent).not.toContain("row-5");
          }
        } finally {
          resetDiffPrefs();
        }
      }]),
      ["差异续读期间三个入口对切换仓库的结论一致，拖入目录会说明原因而不是静默失败（R11）", async () => {
        // 续读那一次 loadDiff 挂起不结算，把外壳稳定停在 pending="diff" 上。
        let hold: ((value: DiffResponse) => void) | null = null;
        mocks.loadDiff.mockImplementation(
          async (_repo: string, path: string, staged: boolean, _generation: number, _request: number, _original: string | null, offset: number) => {
            const base = diffFor(path, staged);
            // 首屏只给 3 行、声明总共 12 行：差异区因此出现「继续加载」。
            if (offset === 0) return { ...base, lines: base.lines.slice(0, 3), hunks: [{ ...base.hunks[0], lineCount: 3 }], totalLines: 12 };
            return new Promise<DiffResponse>((resolve) => {
              hold = resolve;
            });
          },
        );

        useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: "C:/work/other", openedAtMs: 2 }]);
        render(App);
        await openRepo();
        const openedBefore = mocks.openRepository.mock.calls.length;
        // 这是 App 内的真实路径：标题栏弹层与面板都通向同一个 openRecent。
        const clicked = () => mocks.openRepository.mock.calls.length;

        await fireEvent.click(screen.getByRole("button", { name: "继续加载" }));
        await waitFor(() => expect(hold, "续读已经开始且没有结算").not.toBeNull());

        // 入口三：拖入目录没有可以置灰的条目，所以必须给出同一个原因，而不是什么都不发生。
        await dragEvent("drop", ["C:/another"]);
        expect(mocks.addRepository, "差异续读时拖入目录也不能切换").not.toHaveBeenCalled();
        await waitFor(() => expect(document.querySelector(".toast.ok .toast-message")?.textContent).toBe("正在读取，稍后再试"));

        // 入口一：命令面板就地禁用并说明「正在读取」，点了也不会偷偷发请求。
        let palette = await openPalette();
        const switchOption = () => within(palette).getByRole("option", { name: /切换到 demo/ });
        expect(switchOption().getAttribute("aria-disabled"), "面板与执行 guard 同源").toBe("true");
        expect(switchOption().textContent).toContain("正在读取，稍后再试");
        await fireEvent.click(switchOption());
        expect(clicked(), "面板里点不动就不该发请求").toBe(openedBefore);
        await fireEvent.keyDown(palette, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull());

        // 入口二：标题栏仓库弹层里的其他仓库同样置灰，当前仓库不需要切换，不跟着置灰。
        const trigger = titleBar().getByRole("button", { name: "当前仓库 demo" });
        await fireEvent.click(trigger);
        const popover = await screen.findByRole("dialog", { name: "切换仓库" });
        const other = within(popover).getByRole("option", { name: /other/ });
        expect(other.getAttribute("aria-disabled"), "标题栏弹层与面板同源").toBe("true");
        // 灰条目也要说出原因：README 承诺「就地禁用并给出原因」——列表顶部说一次，条目 title 带着同一个原因。
        expect(popover.querySelector("[data-switch-blocked]")?.textContent, "弹层顶部带着同一个原因").toContain("正在读取，稍后再试");
        expect(other.getAttribute("title")).toBe("正在读取，稍后再试");
        expect(within(popover).getByRole("option", { name: /demo/ }).getAttribute("aria-disabled")).toBeNull();
        await fireEvent.click(other);
        await fireEvent.keyDown(within(popover).getByRole("combobox"), { key: "Enter" });
        expect(clicked(), "弹层里点不动、回车也不发请求").toBe(openedBefore);
        await press("Escape");
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());
        expect(document.activeElement, "Esc 把焦点还给触发按钮").toBe(trigger);

        // 右键菜单的「打开」与条目同源，同样带着原因。
        await fireEvent.click(trigger);
        const again = await screen.findByRole("dialog", { name: "切换仓库" });
        await fireEvent.contextMenu(within(again).getByRole("option", { name: /other/ }));
        const openItem = await screen.findByRole("menuitem", { name: /^打开$/ });
        expect(openItem.getAttribute("aria-disabled") ?? String((openItem as HTMLButtonElement).disabled)).toBe("true");
        await fireEvent.click(openItem);
        expect(clicked(), "右键菜单同样不发请求").toBe(openedBefore);
        await fireEvent.mouseDown(document.querySelector(".statusbar")!);
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());

        // 续读结算后三个入口一起恢复：面板可用、弹层点击真的换仓库。
        const release = hold as unknown as (value: DiffResponse) => void;
        release(diffFor("src/App.svelte", false));
        palette = await openPalette();
        await waitFor(() => expect(within(palette).getByRole("option", { name: /切换到 demo/ }).getAttribute("aria-disabled")).toBe("false"));
        await fireEvent.keyDown(palette, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull());
        await fireEvent.click(trigger);
        const restored = await screen.findByRole("dialog", { name: "切换仓库" });
        await fireEvent.click(within(restored).getByRole("option", { name: /other/ }));
        await waitFor(() => expect(clicked()).toBe(openedBefore + 1));
      }],
    ]);
  }, 6 * STEP_TIMEOUT);

  it("分支切换成功、失败重试、在途防重与代次过期", async () => {
    await runSteps([
      ["分支弹层：搜索后切换，只调一次切换并用返回的状态刷新标题栏", async () => {
        const switched = { ...snapshot, generation: 5, branch: { ...branch, name: "develop" } };
        mocks.branchState.mockResolvedValue(branchFixture());
        mocks.switchBranch.mockResolvedValue({ generation: 5, branches: [], snapshot: switched });
        render(App);
        await openRepo();
        const trigger = titleBar().getByRole("button", { name: "当前分支 main" });
        await fireEvent.click(trigger);
        const popover = await screen.findByRole("dialog", { name: "切换分支" });
        await waitFor(() => expect(within(popover).getAllByRole("option").length).toBe(3));
        const names = within(popover).getAllByRole("option").map((option) => option.querySelector(".branch-option-name")?.textContent);
        expect(names, "当前分支最前、本地在远程之前；含斜杠的远程分支先收起，origin/HEAD 不列出").toEqual(["main", "develop", "shared"]);
        expect(popover.textContent).not.toContain("origin/HEAD");
        expect(within(popover).getByRole("button", { name: "展开分组 origin" })).toBeTruthy();
        expect(mocks.branchState, "读分支列表不占写锁").toHaveBeenCalledTimes(1);
        expect(within(popover).getByRole("option", { name: /main/ }).getAttribute("aria-selected")).toBe("true");

        const search = within(popover).getByRole("combobox");
        await fireEvent.input(search, { target: { value: "没有" } });
        await waitFor(() => expect(popover.textContent).toContain("没有匹配的分支"));
        await fireEvent.input(search, { target: { value: "devel" } });
        await waitFor(() => expect(within(popover).getAllByRole("option")).toHaveLength(2));
        await fireEvent.keyDown(search, { key: "Enter" });
        await waitFor(() => expect(mocks.switchBranch).toHaveBeenCalledWith(repoPath, "develop", 4, expect.any(Number)));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换分支" })).toBeNull());
        expect(mocks.switchBranch).toHaveBeenCalledTimes(1);
        expect(titleBar().getByRole("button", { name: "当前分支 develop" })).toBe(trigger);
        expect(document.activeElement).toBe(trigger);
        await waitFor(() => expect(document.querySelector(".toast.ok .toast-message")?.textContent).toBe("已切换到 develop"));
      }],
      ["分支弹层：切换失败时弹层内显示原因，分支和文件列表都不变，重试能成功", async () => {
        const message = "此操作会覆盖未提交的修改，已停止。这些修改仍留在工作区。请先提交，或先临时保存，然后再继续。";
        mocks.branchState.mockResolvedValue(branchFixture());
        mocks.switchBranch.mockRejectedValueOnce({ code: "switch_failed", message, generation: 4 });
        render(App);
        await openRepo();
        const fileRows = document.querySelectorAll(".file-row").length;
        await fireEvent.click(titleBar().getByRole("button", { name: "当前分支 main" }));
        const popover = await screen.findByRole("dialog", { name: "切换分支" });
        await waitFor(() => expect(within(popover).getAllByRole("option").length).toBe(3));
        await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));

        const alert = await within(popover).findByRole("alert");
        expect(alert.textContent, "原因完整出现在弹层内").toContain(message);
        expect(screen.getByRole("dialog", { name: "切换分支" }), "失败后弹层留着").toBe(popover);
        expect(titleBar().getByRole("button", { name: "当前分支 main" })).toBeTruthy();
        expect(document.querySelectorAll(".file-row")).toHaveLength(fileRows);
        await waitFor(() => expect(within(popover).getByRole("option", { name: /^develop/ }).getAttribute("aria-disabled")).toBeNull());

        mocks.switchBranch.mockResolvedValueOnce({ generation: 5, branches: [], snapshot: { ...snapshot, branch: { ...branch, name: "develop" } } });
        await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换分支" })).toBeNull());
        expect(mocks.switchBranch).toHaveBeenCalledTimes(2);
      }],
      ["分支弹层：切换进行中和差异续读时条目置灰并说明原因，其他工作区的分支不能切", async () => {
        mocks.branchState.mockResolvedValue(branchFixture());
        let finish!: (value: StatusSnapshot) => void;
        mocks.fetchRemote.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
        render(App);
        await openRepo();
        await fireEvent.click(titleBar().getByRole("button", { name: /^获取更新/ }));

        // 写入中分支按钮仍可打开：弹层顶部说明一次原因，条目置灰并在提示里带上原因，而不是一个灰按钮。
        await fireEvent.click(titleBar().getByRole("button", { name: "当前分支 main" }));
        const popover = await screen.findByRole("dialog", { name: "切换分支" });
        const develop = await within(popover).findByRole("option", { name: /^develop/ });
        expect(develop.getAttribute("aria-disabled")).toBe("true");
        expect(develop.getAttribute("title")).toBe("正在写入，稍后再试");
        expect(within(popover).getByRole("status").textContent).toContain("正在写入，稍后再试");
        await fireEvent.click(develop);
        expect(mocks.switchBranch).not.toHaveBeenCalled();

        finish(snapshot);
        await waitFor(() => expect(develop.getAttribute("aria-disabled")).toBeNull());
        const shared = within(popover).getByRole("option", { name: /^shared/ });
        expect(shared.getAttribute("aria-disabled")).toBe("true");
        expect(shared.getAttribute("title")).toBe("正被其他工作区使用：D:/wt");
        expect(within(shared).getByRole("button", { name: /打开此工作区/ })).toBeTruthy();
        await fireEvent.click(shared);
        expect(mocks.switchBranch).not.toHaveBeenCalled();
      }],
      ["分支弹层：列表过期时跟上 generation 重读一次，读取失败在弹层内说明", async () => {
        mocks.branchState.mockRejectedValueOnce({ code: "stale", message: "过期", generation: 9 }).mockResolvedValueOnce(branchFixture());
        render(App);
        await openRepo();
        const trigger = titleBar().getByRole("button", { name: "当前分支 main" });
        await fireEvent.click(trigger);
        let popover = await screen.findByRole("dialog", { name: "切换分支" });
        await waitFor(() => expect(within(popover).getAllByRole("option").length).toBe(3));
        expect(mocks.branchState.mock.calls[1].slice(0, 2)).toEqual([repoPath, 9]);
        expect(within(popover).queryByRole("alert")).toBeNull();
        await press("Escape");

        mocks.branchState.mockRejectedValueOnce({ code: "unknown", message: "读取分支失败" });
        await fireEvent.click(trigger);
        popover = await screen.findByRole("dialog", { name: "切换分支" });
        expect((await within(popover).findByRole("alert")).textContent).toContain("读取分支失败");
      }],
      ["分支弹层：切换在途时再回车不会重复提交，收起换别的弹层后成功也不抢焦点", async () => {
        mocks.branchState.mockResolvedValue(branchFixture());
        let finish!: (value: unknown) => void;
        mocks.switchBranch.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
        render(App);
        await openRepo();
        await fireEvent.click(titleBar().getByRole("button", { name: "当前分支 main" }));
        const popover = await screen.findByRole("dialog", { name: "切换分支" });
        await waitFor(() => expect(within(popover).getAllByRole("option").length).toBe(3));
        const search = within(popover).getByRole("combobox");
        await fireEvent.keyDown(search, { key: "Enter" });
        await tick();
        await fireEvent.keyDown(search, { key: "Enter" });
        await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));
        expect(mocks.switchBranch, "写锁挡住第二次").toHaveBeenCalledTimes(1);
        expect(within(popover).getByRole("option", { name: /^develop/ }).getAttribute("title")).toBe("正在写入，稍后再试");

        await press("Escape");
        await fireEvent.click(titleBar().getByRole("button", { name: "当前仓库 demo" }));
        const repoPopover = await screen.findByRole("dialog", { name: "切换仓库" });
        const repoSearch = within(repoPopover).getByRole("combobox");
        await waitFor(() => expect(document.activeElement).toBe(repoSearch));

        finish({ generation: 5, branches: [], snapshot: { ...snapshot, generation: 5, branch: { ...branch, name: "develop" } } });
        await titleBar().findByRole("button", { name: "当前分支 develop" });
        await tick();
        expect(screen.getByRole("dialog", { name: "切换仓库" }), "别的弹层不被关掉").toBe(repoPopover);
        expect(document.activeElement, "焦点留在别的弹层").toBe(repoSearch);
      }],
      ["分支弹层：切换返回 stale 时弹层内说明原因，跟上 generation 刷新，重试用新 generation", async () => {
        mocks.branchState.mockResolvedValue(branchFixture());
        mocks.switchBranch.mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化，请重试。", generation: 7 });
        render(App);
        await openRepo();
        const refreshes = mocks.refreshStatus.mock.calls.length;
        await fireEvent.click(titleBar().getByRole("button", { name: "当前分支 main" }));
        const popover = await screen.findByRole("dialog", { name: "切换分支" });
        await waitFor(() => expect(within(popover).getAllByRole("option").length).toBe(3));
        await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));
        expect((await within(popover).findByRole("alert")).textContent).toContain("仓库状态已变化，请重试。");
        expect(titleBar().getByRole("button", { name: "当前分支 main" }), "分支没变").toBeTruthy();
        await waitFor(() => expect(mocks.refreshStatus.mock.calls.length).toBeGreaterThan(refreshes));
        expect(mocks.refreshStatus.mock.calls.at(-1)?.[1], "外壳跟上了 generation").toBe(7);

        mocks.refreshStatus.mockResolvedValue({ ...snapshot, generation: 7 });
        await waitFor(() => expect(within(popover).getByRole("option", { name: /^develop/ }).getAttribute("aria-disabled")).toBeNull());
        mocks.switchBranch.mockResolvedValueOnce({ generation: 8, branches: [], snapshot: { ...snapshot, generation: 8, branch: { ...branch, name: "develop" } } });
        await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));
        await waitFor(() => expect(mocks.switchBranch).toHaveBeenLastCalledWith(repoPath, "develop", 7, expect.any(Number)));
      }],
    ]);
  }, 6 * STEP_TIMEOUT);

  describe("后台克隆完成", () => {
    it("克隆前台完成才切换，后台完成不切换，接回监听不回退代次", async () => {
      await runSteps([
        ["克隆窗口还开着时完成后打开新仓库，不用接回监听", async () => {
          render(App);
          await openRepo();
          const clone = await startClone();
          const opens = mocks.openRepository.mock.calls.length;
          clone.finish();
          await waitFor(() => expect(titleBar().getByRole("button", { name: "当前仓库 fresh" })).toBeTruthy());
          expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull();
          expect(document.querySelector(".toast.ok")?.textContent).toContain("已克隆并打开 fresh");
          expect(mocks.openRepository.mock.calls.length).toBe(opens);
        }],
        ["点过在后台继续：什么窗口都没开也不切换，草稿不动，加入最近仓库", async () => {
          render(App);
          await openRepo();
          const message = screen.getByRole("textbox", { name: "提交说明草稿" });
          await fireEvent.input(message, { target: { value: "写到一半的说明" } });
          const clone = await startBackgroundClone();
          clone.finish();
          await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));
          expect(document.querySelector(".toast.ok")?.textContent).toContain("仓库弹层");
          expect(titleBar().getByRole("button", { name: "当前仓库 demo" }), "仓库不切换").toBeTruthy();
          expect((screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLTextAreaElement).value).toBe("写到一半的说明");
          await fireEvent.click(titleBar().getByRole("button", { name: "当前仓库 demo" }));
          expect(await screen.findByRole("option", { name: /fresh/ }), "能从仓库弹层打开").toBeTruthy();
        }],
        ["接回期间发生写入：不应用旧快照，generation 不回退，接回后用当前 generation 刷新", async () => {
          render(App);
          await openRepo();
          const clone = await startBackgroundClone();
          let reopen: (value: unknown) => void = () => {};
          mocks.openRepository.mockReturnValueOnce(new Promise((resolve) => (reopen = resolve)));
          clone.finish();
          await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));

          const newer = { ...snapshot, generation: 9, files: [] };
          mocks.refreshStatus.mockResolvedValue(newer);
          const changed = mocks.listenEvent.mock.calls.find(([name]) => name === "repo-changed")![1];
          changed({ path: repoPath, generation: 9, degraded: false });
          await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
          await waitFor(() => expect(document.querySelector(".file-row")).toBeNull());
          mocks.refreshStatus.mockClear();

          reopen({ summary: { name: "demo", path: repoPath }, generation: 4, snapshot, draft: "", watchDegraded: false });
          await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
          expect(mocks.refreshStatus.mock.calls[0][1], "generation 不回退").toBe(9);
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(document.querySelector(".file-row"), "旧快照里的文件不回来").toBeNull();
        }],
        ["接回期间切了仓库：不刷新旧仓库，把监听接到新仓库", async () => {
          render(App);
          await openRepo();
          const clone = await startBackgroundClone();
          let reopen: (value: unknown) => void = () => {};
          mocks.openRepository.mockReturnValueOnce(new Promise((resolve) => (reopen = resolve)));
          clone.finish();
          await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));

          mocks.openRepository.mockResolvedValueOnce(clonedRepo);
          await fireEvent.click(titleBar().getByRole("button", { name: "当前仓库 demo" }));
          await fireEvent.click(await screen.findByRole("option", { name: /fresh/ }));
          await waitFor(() => expect(titleBar().getByRole("button", { name: "当前仓库 fresh" })).toBeTruthy());

          mocks.refreshStatus.mockClear();
          mocks.openRepository.mockResolvedValueOnce(clonedRepo);
          reopen({ summary: { name: "demo", path: repoPath }, generation: 4, snapshot, draft: "", watchDegraded: false });
          await waitFor(() => expect(mocks.openRepository.mock.calls.at(-1)?.[0]).toBe("/parent/fresh"));
          await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
          expect(mocks.refreshStatus.mock.calls.every(([path]) => path === "/parent/fresh"), "旧仓库不刷新").toBe(true);
        }],
        ["接回遇到 stale 时重试一次，成功后监听恢复", async () => {
          render(App);
          await openRepo();
          const clone = await startBackgroundClone();
          const opens = mocks.openRepository.mock.calls.length;
          mocks.openRepository.mockRejectedValueOnce({ code: "stale", message: "过期" });
          clone.finish();
          await waitFor(() => expect(mocks.openRepository.mock.calls.length).toBe(opens + 2));
          await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
          expect(dot(), "接回成功不算降级").toBeNull();
        }],
        ["重试也失败才退回低频重读", async () => {
          render(App);
          await openRepo();
          const clone = await startBackgroundClone();
          const opens = mocks.openRepository.mock.calls.length;
          mocks.openRepository.mockRejectedValueOnce({ code: "stale", message: "过期" });
          mocks.openRepository.mockRejectedValueOnce({ code: "stale", message: "过期" });
          clone.finish();
          await waitFor(() => expect(dot()?.classList.contains("stale")).toBe(true));
          expect(mocks.openRepository.mock.calls.length).toBe(opens + 2);
        }],
        ["失败时通知原因，写锁释放", async () => {
          render(App);
          await openRepo();
          const clone = await startBackgroundClone();
          clone.fail({ code: "clone_failed", message: "认证失败" });
          await waitFor(() => expect(document.querySelector(".toast.error")?.textContent).toContain("认证失败"));
          expect(document.querySelector(".toast.error")?.textContent, "后台失败的通知也带下一步").toContain("下一步：");
          expect(titleBar().getByRole("button", { name: "当前仓库 demo" })).toBeTruthy();
        }],
        ["克隆目标已有内容时就地给出原因和下一步，不弹重复通知也不覆盖", async () => {
          render(App);
          await waitFor(() => expect(document.querySelector(".welcome")).toBeTruthy());
          await fireEvent.click(screen.getByRole("button", { name: /克隆远程仓库/ }));
          const dialog = await screen.findByRole("dialog", { name: "克隆仓库" });
          await fireEvent.input(within(dialog).getByLabelText("远程地址"), { target: { value: "https://e.com/demo.git" } });
          mocks.pickDirectory.mockResolvedValue("C:/work");
          await fireEvent.click(within(dialog).getByRole("button", { name: /选择目录/ }));
          await waitFor(() => expect((within(dialog).getByLabelText("父目录") as HTMLInputElement).value).toBe("C:/work"));

          mocks.cloneRepository.mockRejectedValueOnce({
            code: "clone_destination",
            message: "目标目录已有文件，未覆盖任何内容。C:/work/demo",
          });
          await fireEvent.click(within(dialog).getByRole("button", { name: /开始克隆/ }));
          const alert = await within(dialog).findByRole("alert");
          expect(alert.textContent).toContain("目标目录已有文件，未覆盖任何内容。");
          expect(alert.querySelector("[data-clone-next]")?.textContent, "下一步就在当前入口").toContain("换一个目录名");
          expect(document.querySelector(".toast.error"), "同一原因不再弹一条通知").toBeNull();
          expect(mocks.createRepository).not.toHaveBeenCalled();

          await fireEvent.input(within(dialog).getByLabelText("目录名"), { target: { value: "demo-copy" } });
          await waitFor(() => expect(within(dialog).queryByRole("alert")).toBeNull());

          mocks.cloneRepository.mockResolvedValueOnce({
            path: "C:/work/demo-copy",
            opened: { summary: { name: "demo-copy", path: "C:/work/demo-copy" }, generation: 4, snapshot, draft: "", watchDegraded: false },
            credentialNote: null,
          });
          await fireEvent.click(within(dialog).getByRole("button", { name: /开始克隆/ }));
          await waitFor(() => expect(titleBar().getByRole("button", { name: "当前仓库 demo-copy" })).toBeTruthy());
          expect(mocks.cloneRepository).toHaveBeenLastCalledWith("https://e.com/demo.git", "C:/work", "demo-copy", expect.any(Number), null);
          expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull();
        }],
      ]);
    }, 8 * STEP_TIMEOUT);
  });

  describe("HTTP 克隆认证引导", () => {
    it("HTTP 克隆认证失败就地要凭据，SSH 地址不要", async () => {
      await runSteps([
        ["认证失败时就地要用户名和密码，带凭据重试，成功后说明凭据去向", async () => {
          render(App);
          await openRepo();
          let fail: (reason: unknown) => void = () => {};
          let finish: (value: unknown) => void = () => {};
          mocks.cloneRepository.mockReset();
          mocks.cloneRepository.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
          mocks.pickDirectory.mockResolvedValue("/parent");
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          await fireEvent.click(await screen.findByRole("button", { name: "克隆远程仓库" }));
          const dialog = await screen.findByRole("dialog", { name: "克隆仓库" });
          await fireEvent.input(within(dialog).getByLabelText("远程地址"), { target: { value: "http://git.example.com/app.git" } });
          await fireEvent.click(within(dialog).getByRole("button", { name: /选择目录/ }));
          const start = within(dialog).getByRole("button", { name: /开始克隆/ });
          await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
          await fireEvent.click(start);
          fail({ code: "auth", message: "认证失败。" });

          const user = await within(dialog).findByLabelText("用户名");
          expect(document.querySelector(".toast.error"), "窗口开着时不弹失败通知").toBeNull();
          const retry = within(dialog).getByRole("button", { name: "登录并克隆" });
          expect(retry.hasAttribute("disabled"), "没填凭据时不能重试").toBe(true);
          await fireEvent.input(user, { target: { value: "alice" } });
          await fireEvent.input(within(dialog).getByLabelText("密码或访问令牌"), { target: { value: "tok-123" } });
          mocks.cloneRepository.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
          await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(false));
          await fireEvent.click(retry);
          expect(mocks.cloneRepository).toHaveBeenLastCalledWith(
            "http://git.example.com/app.git", "/parent", "", expect.any(Number),
            { username: "alice", password: "tok-123", remember: true },
          );
          finish({
            path: "/parent/fresh",
            opened: { summary: { name: "fresh", path: "/parent/fresh" }, generation: 1, snapshot, draft: "", watchDegraded: false },
            credentialNote: "凭据已交给系统凭据助手保存。",
          });
          await waitFor(() => expect(titleBar().getByRole("button", { name: "当前仓库 fresh" })).toBeTruthy());
          await waitFor(() => expect(document.body.textContent).toContain("凭据已交给系统凭据助手保存。"));
        }],
        ["SSH 地址认证失败照常通知，不出现用户名密码表单", async () => {
          render(App);
          await openRepo();
          mocks.cloneRepository.mockReset();
          mocks.cloneRepository.mockRejectedValueOnce({ code: "auth", message: "认证失败，请检查 SSH agent。" });
          mocks.pickDirectory.mockResolvedValue("/parent");
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          await fireEvent.click(await screen.findByRole("button", { name: "克隆远程仓库" }));
          const dialog = await screen.findByRole("dialog", { name: "克隆仓库" });
          await fireEvent.input(within(dialog).getByLabelText("远程地址"), { target: { value: "git@example.com:app.git" } });
          await fireEvent.click(within(dialog).getByRole("button", { name: /选择目录/ }));
          const start = within(dialog).getByRole("button", { name: /开始克隆/ });
          await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
          await fireEvent.click(start);
          await waitFor(() => expect(document.body.textContent).toContain("认证失败，请检查 SSH agent。"));
          expect(within(dialog).queryByLabelText("用户名")).toBeNull();
        }],
      ]);
    }, 2 * STEP_TIMEOUT);
  });

  describe("远端仓库开克隆：只在确认切换时结束远端连接", () => {
    const remoteKey = "ssh://host-a/srv/repo";
    const remoteRepo = {
      summary: { name: "repo", path: remoteKey, host: "构建主机 A", remotePath: "/srv/repo" },
      generation: 9,
      snapshot: { ...snapshot, generation: 9 },
      draft: "",
      watchDegraded: false,
    };
    const clonedRepo = { summary: { name: "fresh", path: "/parent/fresh" }, generation: 1, snapshot, draft: "", watchDegraded: false };

    /** 打开一个远端仓库：主窗口的当前仓库就是那条 SSH 连接。 */
    async function openRemoteRepo() {
      mocks.remoteTargets.mockResolvedValue([
        {
          targetId: "host-a",
          targetRevision: "a".repeat(64),
          name: "构建主机 A",
          host: "builder-a.example",
          user: "dev",
          port: 22,
          authMethod: "key",
          defaultPath: "/srv/repo",
        },
      ]);
      mocks.openRemoteRepository.mockResolvedValueOnce({
        kind: "opened",
        repository: remoteRepo,
        key: remoteKey,
        host: "构建主机 A",
        path: "/srv/repo",
        pending: null,
        reviewId: null,
      });
      mocks.remoteRepositoryState.mockReturnValue({
        key: remoteKey,
        host: "构建主机 A",
        path: "/srv/repo",
        pending: false,
        reviewId: null,
        connected: true,
      });
      render(App);
      await fireEvent.click(await screen.findByRole("button", { name: /打开远端仓库/ }));
      const dialog = await screen.findByRole("dialog", { name: "打开远端仓库" });
      await within(dialog).findByRole("option", { name: /构建主机 A/ });
      await fireEvent.click(within(dialog).getByRole("button", { name: "打开仓库" }));
      await waitFor(() => expect(titleBar().getByRole("button", { name: /^当前仓库 repo/ })).toBeTruthy());
      expect(document.querySelector("[data-remote-repository]"), "当前是远端仓库").toBeTruthy();
    }

    /** 从仓库弹层开始克隆，窗口停在「在后台继续」这个状态。 */
    async function startClone() {
      let finish: (value: unknown) => void = () => {};
      let fail: (reason: unknown) => void = () => {};
      mocks.cloneRepository.mockReset();
      mocks.cloneRepository.mockReturnValue(new Promise((resolve, reject) => ((finish = resolve), (fail = reject))));
      mocks.pickDirectory.mockResolvedValue("/parent");
      await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
      await fireEvent.click(await screen.findByRole("button", { name: "克隆远程仓库" }));
      const dialog = await screen.findByRole("dialog", { name: "克隆仓库" });
      await fireEvent.input(within(dialog).getByLabelText("远程地址"), { target: { value: "https://e.com/fresh.git" } });
      await fireEvent.click(within(dialog).getByRole("button", { name: /选择目录/ }));
      const start = within(dialog).getByRole("button", { name: /开始克隆/ });
      await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
      await fireEvent.click(start);
      await within(dialog).findByRole("button", { name: "在后台继续" });
      return { dialog, finish: () => finish({ path: "/parent/fresh", opened: clonedRepo }), fail };
    }

    it("SSH 打开失败与断线重连，只有确认切换才结束远端会话", async () => {
      await runSteps([
        ["克隆失败：不结束当前远端会话，远端仓库仍然可用", async () => {
          await openRemoteRepo();
          const clone = await startClone();
          clone.fail({ code: "clone_destination", message: "目标目录已有内容。" });
          await waitFor(() => expect(document.body.textContent).toContain("目标目录已有内容。"));
          expect(mocks.closeRemoteRepository, "失败分支不结束远端会话").not.toHaveBeenCalled();
          // 克隆窗口还开着，标题栏在模态背后不可访问：直接看它在不在、仍是那个远端仓库。
          expect(document.querySelector('[aria-label="当前仓库 repo"]'), "当前仓库不变").toBeTruthy();
          expect(document.querySelector("[data-remote-repository]"), "远端仓库入口还在").toBeTruthy();
        }],
        ["点过在后台继续：克隆完成也不结束远端会话", async () => {
          await openRemoteRepo();
          const clone = await startClone();
          await fireEvent.click(within(clone.dialog).getByRole("button", { name: "在后台继续" }));
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull());
          clone.finish();
          await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));
          expect(mocks.closeRemoteRepository, "后台继续不切换仓库").not.toHaveBeenCalled();
          expect(titleBar().getByRole("button", { name: /^当前仓库 repo/ }), "当前仓库不变").toBeTruthy();
        }],
        ["SSH 打开分阶段显示进度：连接中可取消且不切换当前仓库，失败标出阶段与下一步", async () => {
          await openRemoteRepo();
          let progress!: (value: RemoteConnectionProgress) => void;
          let fail!: (reason: unknown) => void;
          mocks.openRemoteRepository.mockImplementationOnce((_location, options) => new Promise((_resolve, reject) => {
            progress = options.onProgress;
            options.signal?.addEventListener("abort", () => reject({ code: "cancelled", message: "已取消这次远端连接。" }));
          }));
          const palette = await openPalette();
          await fireEvent.click(within(palette).getByRole("option", { name: /^打开远端仓库/ }));
          const dialog = within(await screen.findByRole("dialog", { name: "打开远端仓库" }));
          await dialog.findByRole("option", { name: /构建主机 A/ });
          await fireEvent.click(dialog.getByRole("button", { name: "打开仓库" }));
          const steps = await dialog.findByRole("list", { name: "连接阶段" });
          expect(within(steps).getAllByRole("listitem").map((item) => item.dataset.phase))
            .toEqual(["connecting", "verifying", "opening", "reading"]);
          progress({ phase: "verifying" });
          await tick();
          expect(steps.querySelector('[data-phase="verifying"]')?.getAttribute("aria-current")).toBe("step");
          expect(steps.querySelector('[data-phase="connecting"]')?.getAttribute("data-state")).toBe("done");
          expect(dialog.getByText("正在核对远端组件…")).toBeTruthy();
          const cancel = dialog.getByRole("button", { name: "取消连接" });
          expect(cancel.hasAttribute("disabled")).toBe(false);
          await fireEvent.click(cancel);
          await dialog.findByText("已取消连接，当前仓库保持不变。");
          expect(titleBar().getByRole("button", { name: /^当前仓库 repo/, hidden: true }), "取消不切换当前仓库").toBeTruthy();
          expect(document.querySelector("[data-remote-repository]")?.getAttribute("data-remote-repository")).toBe(remoteKey);
          expect(dialog.queryByRole("list", { name: "连接阶段" })).toBeNull();

          mocks.openRemoteRepository.mockImplementationOnce((_location, options) => new Promise((_resolve, reject) => {
            progress = options.onProgress;
            fail = reject;
          }));
          await fireEvent.click(dialog.getByRole("button", { name: "打开仓库" }));
          await dialog.findByRole("list", { name: "连接阶段" });
          progress({ phase: "opening" });
          await tick();
          fail({ code: "not_repository", message: "该目录不是 Git 仓库。" });
          await dialog.findByRole("alert");
          const failed = document.querySelector<HTMLElement>("[data-remote-failed-phase]");
          expect(failed?.dataset.remoteFailedPhase).toBe("opening");
          expect(failed?.textContent).toContain("在「打开仓库」阶段失败。下一步：确认路径是 Git 仓库且当前账号可读后重试。");
          expect(document.querySelector('[data-phase="opening"]')?.getAttribute("data-state")).toBe("failed");
          expect(titleBar().getByRole("button", { name: /^当前仓库 repo/, hidden: true })).toBeTruthy();
        }],
        ["SSH 远端创建开始后不能取消，提示完成后才能关闭", async () => {
          await openRemoteRepo();
          let progress!: (value: RemoteConnectionProgress) => void;
          mocks.openRemoteRepository.mockImplementationOnce((_location, options) => new Promise(() => {
            progress = options.onProgress;
          }));
          const palette = await openPalette();
          await fireEvent.click(within(palette).getByRole("option", { name: /^打开远端仓库/ }));
          const dialog = within(await screen.findByRole("dialog", { name: "打开远端仓库" }));
          await dialog.findByRole("option", { name: /构建主机 A/ });
          const mode = dialog.getByLabelText<HTMLSelectElement>("远端仓库操作");
          mode.value = "create";
          await fireEvent.change(mode);
          await fireEvent.click(dialog.getByRole("button", { name: "创建并打开" }));
          await dialog.findByRole("list", { name: "连接阶段" });
          expect(dialog.getByRole("button", { name: "取消连接" }).hasAttribute("disabled")).toBe(false);
          progress({ phase: "provisioning" });
          await tick();
          const cancel = dialog.getByRole("button", { name: "取消连接" });
          expect(cancel.hasAttribute("disabled")).toBe(true);
          expect(cancel.title).toContain("远端创建已开始");
          expect(document.querySelector('[data-phase="provisioning"]')?.getAttribute("aria-current")).toBe("step");
        }],
        ["SSH 断线：状态栏显示正在重连并自动重连；不可重试码只在信息条保留手动重新连接", async () => {
          let notify: () => void = () => {};
          mocks.onRemoteStateChange.mockImplementation((listener: () => void) => {
            notify = listener;
            return () => undefined;
          });
          await openRemoteRepo();
          expect(document.querySelector("[data-remote-connection]"), "正常时状态栏不重复").toBeNull();
          expect(document.querySelector("[data-remote-repository]")?.textContent).toContain("构建主机 A");
          let state: { key: string; host: string; path: string; pending: boolean; reviewId: null; connected: boolean; disconnectCode: string | null; reconnecting: boolean; connectionId: string } = {
            key: remoteKey, host: "构建主机 A", path: "/srv/repo", pending: false, reviewId: null,
            connected: false, disconnectCode: "remote_disconnected", reconnecting: false, connectionId: "c1",
          };
          mocks.remoteRepositoryState.mockImplementation(() => state);
          let finishReconnect!: () => void;
          // 断线时在途的提交：重连后如实显示核对结果（这里是远端核实没有执行及原因）。
          const write = { op: "commit", state: "not_executed", message: "上一次远端操作（提交）没有执行：钩子拒绝了提交。", reason: "钩子拒绝了提交。" };
          mocks.reconnectRemoteRepository.mockReturnValueOnce(new Promise<unknown>((resolve) => (finishReconnect = () => resolve({ write }))));
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            notify();
            await vi.advanceTimersByTimeAsync(0);
            expect(document.querySelector("[data-remote-connection]")?.textContent).toContain("SSH 正在重连");
            expect(document.querySelector("[data-remote-repository]")?.textContent).toContain("写入已暂停");
            await vi.advanceTimersByTimeAsync(1000);
            expect(mocks.reconnectRemoteRepository).toHaveBeenCalledWith(remoteKey);
          } finally {
            vi.useRealTimers();
          }
          state = { ...state, connected: true, disconnectCode: null, connectionId: "c2" };
          finishReconnect();
          notify();
          await waitFor(() => expect(document.querySelector("[data-remote-connection]")).toBeNull());
          await waitFor(() => expect(document.body.textContent).toContain("已重新连接 SSH 主机。上一次远端操作（提交）没有执行：钩子拒绝了提交。"));

          // 主机密钥不受信：不自动重连，状态栏与提示条保留“重新连接”。
          mocks.reconnectRemoteRepository.mockClear();
          state = { ...state, connected: false, disconnectCode: "ssh_host_key_untrusted" };
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            notify();
            await vi.advanceTimersByTimeAsync(1200);
          } finally {
            vi.useRealTimers();
          }
          expect(document.querySelector("[data-remote-connection]")?.textContent).toContain("SSH 已断开");
          const manual = screen.getByRole("button", { name: "重新连接" });
          expect(mocks.reconnectRemoteRepository).not.toHaveBeenCalled();
          expect(document.querySelector("[data-remote-reconnect]")).toBeTruthy();
          mocks.reconnectRemoteRepository.mockRejectedValueOnce({ code: "ssh_host_key_untrusted", message: "主机密钥不受信" });
          await fireEvent.click(manual);
          await waitFor(() => expect(mocks.reconnectRemoteRepository).toHaveBeenCalledTimes(1));
          await waitFor(() => expect(document.querySelector("[data-remote-repository]")?.textContent).toContain("主机密钥不受信"));
        }],
        ["窗口还开着时完成：确认切换才结束远端会话", async () => {
          await openRemoteRepo();
          const clone = await startClone();
          clone.finish();
          await waitFor(() => expect(titleBar().getByRole("button", { name: "当前仓库 fresh" })).toBeTruthy());
          expect(mocks.closeRemoteRepository).toHaveBeenCalledWith(remoteKey);
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull());
        }],
      ]);
    }, 6 * STEP_TIMEOUT);

    async function fillRemoteClone(hostName = "构建主机 A") {
      const palette = await openPalette();
      await fireEvent.click(within(palette).getByRole("option", { name: /^打开远端仓库/ }));
      const dialog = within(await screen.findByRole("dialog", { name: "打开远端仓库" }));
      await dialog.findByRole("option", { name: new RegExp(hostName) });
      const mode = dialog.getByLabelText<HTMLSelectElement>("远端仓库操作");
      mode.value = "clone";
      await fireEvent.change(mode);
      await fireEvent.input(dialog.getByLabelText("远端路径"), { target: { value: "/srv" } });
      await fireEvent.input(await dialog.findByLabelText("克隆地址"), { target: { value: "https://e.com/fresh.git" } });
      return dialog;
    }

    it("SSH 克隆或创建丢失回执后只核对原操作，不重复提交", async () => {
      await runSteps([
        ["SSH 克隆丢失回执后，另一连接先发现原操作号时保留仍在握手的核对任务", async () => {
          await openRemoteRepo();
          const id = "90246be1-b60b-4a6b-8069-bab76060e3f1";
          const pending = { kind: "provision_pending", operationId: id, message: "待确认" };
          let finish = () => {};
          mocks.openRemoteRepository.mockClear().mockImplementationOnce(async (_location, options) => {
            options.onCloneTask("remote:first");
            return pending;
          }).mockImplementationOnce((_location, options) => new Promise((resolve) => {
            options.onCloneTask("remote:checking");
            finish = () => resolve({ kind: "background", key: "ssh://host-a/srv/fresh", host: "构建主机 A", path: "/srv/fresh" });
          })).mockImplementationOnce(async (_location, options) => {
            options.onCloneTask("remote:alias");
            return pending;
          });
          const first = await fillRemoteClone();
          await fireEvent.click(first.getByRole("button", { name: "克隆并打开" }));
          await fireEvent.click(await screen.findByRole("button", { name: "克隆任务 1" }));
          await fireEvent.click(await screen.findByRole("button", { name: "重连核对" }));
          await fireEvent.click(screen.getByRole("button", { name: "关闭对话框" }));
          const [host] = await mocks.remoteTargets();
          mocks.remoteTargets.mockResolvedValue([{ ...host, name: "构建主机 B", targetId: "host-b" }]);
          const alias = await fillRemoteClone("构建主机 B");
          await fireEvent.click(alias.getByRole("button", { name: "克隆并打开" }));
          await screen.findByRole("dialog", { name: "克隆任务" });
          expect(screen.getAllByRole("region", { name: /^克隆到 / })).toHaveLength(1);
          expect(screen.queryByRole("button", { name: "重连核对" })).toBeNull();
          finish();
          await screen.findByText("克隆完成");
          expect(screen.getAllByRole("region", { name: /^克隆到 / })).toHaveLength(1);
          expect(mocks.openRemoteRepository).toHaveBeenCalledTimes(3);
          expect(mocks.openRemoteRepository.mock.calls[1][1].checkPendingProvision).toBe(id);
          expect(mocks.openRemoteRepository.mock.calls[2][0].hostId).toBe("host-b");
        }],
        ...[
          { outcome: "完成", reenabled: false },
          { outcome: "失败", reenabled: false },
          { outcome: "待核对", reenabled: false },
          { outcome: "完成", reenabled: true },
        ].map(({ outcome, reenabled }): Step => [`SSH 克隆丢失回执后从选择器重复提交只核对原任务，主机重新启用 ${reenabled}，最终${outcome}`, async () => {
          await openRemoteRepo();
          const id = "90246be1-b60b-4a6b-8069-bab76060e3f1";
          mocks.openRemoteRepository.mockClear().mockImplementationOnce(async (_location, options) => {
            options.onCloneTask("remote:first");
            options.onProgress({ phase: "provisioning" });
            return { kind: "provision_pending", operationId: id, message: "无法确认" };
          });
          if (reenabled) mocks.openRemoteRepository.mockImplementationOnce(async (_location, options) => {
            options.onCloneTask("remote:rediscovered");
            return { kind: "provision_pending", operationId: id, message: "已核对远端账号" };
          });
          mocks.openRemoteRepository.mockImplementationOnce(async (_location, options) => {
            options.onCloneTask("remote:reconnect");
            throw { code: "auth", message: "重连鉴权失败" };
          }).mockImplementationOnce(async (_location, options) => {
            options.onCloneTask("remote:check");
            expect(options.keepBackground()).toBe(true);
            if (outcome === "失败") throw { code: "clone_confirmed_failed", message: "服务器克隆超时" };
            if (outcome === "待核对") return { kind: "provision_pending", operationId: id, message: "再次失联" };
            return { kind: "background", key: "ssh://host-a/srv/fresh", host: "构建主机 A", path: "/srv/fresh" };
          });
          const dialog = await fillRemoteClone();
          await fireEvent.click(dialog.getByText("为这次克隆提供 HTTP 凭据"));
          await fireEvent.input(dialog.getByLabelText("HTTP 用户名"), { target: { value: "test" } });
          await fireEvent.input(dialog.getByLabelText(/密码或/), { target: { value: "test-only" } });
          await fireEvent.click(dialog.getByRole("button", { name: "克隆并打开" }));
          await screen.findByRole("button", { name: "克隆任务 1" });
          if (reenabled) {
            const [host] = await mocks.remoteTargets();
            mocks.remoteTargets.mockResolvedValue([{ ...host, targetRevision: "b".repeat(64) }]);
          }
          const duplicate = await fillRemoteClone();
          await fireEvent.click(duplicate.getByRole("button", { name: "克隆并打开" }));
          await screen.findByRole("dialog", { name: "克隆任务" });
          expect(mocks.openRemoteRepository).toHaveBeenCalledTimes(reenabled ? 2 : 1);
          expect(screen.getAllByRole("region", { name: /^克隆到 / })).toHaveLength(1);
          await fireEvent.click(await screen.findByRole("button", { name: "重连核对" }));
          await screen.findByText("重连鉴权失败");
          await fireEvent.click(await screen.findByRole("button", { name: "重连核对" }));
          await screen.findByText(outcome === "待核对" ? "再次失联" : "克隆" + outcome);
          expect(screen.getAllByRole("region", { name: /^克隆到 / })).toHaveLength(1);
          expect(screen.queryAllByRole("button", { name: "重连核对" })).toHaveLength(outcome === "待核对" ? 1 : 0);
          if (outcome === "失败") {
            expect(screen.getByText("服务器克隆超时")).toBeTruthy();
            expect(screen.queryByRole("button", { name: "重连核对" })).toBeNull();
            await fireEvent.click(screen.getByRole("button", { name: "移除记录" }));
            expect(screen.queryByRole("button", { name: "克隆任务 1" })).toBeNull();
          }
          const [first] = mocks.openRemoteRepository.mock.calls;
          const [reconnect, check] = mocks.openRemoteRepository.mock.calls.slice(-2);
          expect(reconnect[1].checkPendingProvision).toBe(id);
          expect(reconnect[1].provision.credential).toBeUndefined();
          expect(check[0]).toEqual(reenabled ? { ...first[0], hostRevision: "b".repeat(64) } : first[0]);
          expect(check[1].checkPendingProvision).toBe(id);
          expect(check[1].provision.credential).toBeUndefined();
          expect(check[1].replacePendingProvision).toBeUndefined();
          expect(mocks.closeRemoteRepository).not.toHaveBeenCalled();
        }]),
        ["SSH 创建待确认时只核对旧操作，明确开始后保留确认至安装完成", async () => {
          await openRemoteRepo();
          const id = "90246be1-b60b-4a6b-8069-bab76060e3f1";
          const pending = { kind: "provision_pending", operationId: id, message: "上次操作待核对" };
          mocks.openRemoteRepository.mockClear().mockResolvedValueOnce(pending).mockResolvedValueOnce(pending)
            .mockResolvedValueOnce({ kind: "install_required", version: "0.3.40", size: 120, confirmationId: "offer" })
            .mockResolvedValueOnce(pending);
          const palette = await openPalette();
          await fireEvent.click(within(palette).getByRole("option", { name: /^打开远端仓库/ }));
          const dialog = within(await screen.findByRole("dialog", { name: "打开远端仓库" }));
          await dialog.findByRole("option", { name: /构建主机 A/ });
          const mode = dialog.getByLabelText<HTMLSelectElement>("远端仓库操作");
          mode.value = "create";
          await fireEvent.change(mode);
          const path = dialog.getByLabelText("远端路径");
          await fireEvent.input(path, { target: { value: "/srv/pending" } });
          await fireEvent.click(await dialog.findByRole("button", { name: "创建并打开" }));
          await dialog.findByText("上次操作待核对");
          await fireEvent.input(path, { target: { value: "/srv/different" } });
          expect(dialog.queryByRole("button", { name: "已核对，开始新操作" })).toBeNull();
          await fireEvent.input(path, { target: { value: "/srv/pending" } });
          await fireEvent.click(await dialog.findByRole("button", { name: "重连核对上次操作" }));
          await waitFor(() => expect(mocks.openRemoteRepository).toHaveBeenCalledTimes(2));
          expect(mocks.openRemoteRepository.mock.lastCall?.[1]).not.toHaveProperty("replacePendingProvision");
          const replace = await dialog.findByRole("button", { name: "已核对，开始新操作" });
          await waitFor(() => expect(replace.hasAttribute("disabled")).toBe(false));
          await fireEvent.click(replace);
          const install = await dialog.findByRole("button", { name: "确认安装" });
          expect(mocks.openRemoteRepository.mock.lastCall?.[1]).toMatchObject({ replacePendingProvision: id, allowInstall: false });
          await fireEvent.click(install);
          await waitFor(() => expect(mocks.openRemoteRepository.mock.lastCall?.[1]).toMatchObject({
            replacePendingProvision: id, allowInstall: true, installConfirmation: "offer",
          }));
        }],
      ]);
    }, 6 * STEP_TIMEOUT);
  });

  describe("删除 worktree", () => {
    const linked = "/work/app-feature";
    function useWorktreeHeads() {
      useRecent([
        { name: "demo", path: repoPath, openedAtMs: 2 },
        { name: "app-feature", path: linked, openedAtMs: 1 },
      ]);
      mocks.repoHeads.mockResolvedValue([
        { path: repoPath, branch: "main", detached: null, missing: false, worktree: false, mainPath: null },
        { path: linked, branch: "feature/x", detached: null, missing: false, worktree: true, mainPath: "/work/app" },
      ]);
    }

    it("删除 worktree 要确认，保留未合入分支，当前项不可删", async () => {
      await runSteps([
        ["可按分支搜到 worktree；有改动时升级为强制删除确认，删除后移出列表", async () => {
          useWorktreeHeads();
          render(App);
          await openRepo();
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          const search = await screen.findByRole("combobox", { name: "搜索仓库名称、路径、分支或 worktree" });
          await waitFor(() => expect(document.querySelector(".repo-worktree")).toBeTruthy());
          await fireEvent.input(search, { target: { value: "feature/x" } });
          await waitFor(() => expect(document.querySelectorAll("[data-repo-row]")).toHaveLength(1));
          expect(document.querySelector("[data-repo-row] .repo-name")?.textContent).toBe("app-feature");
          expect(document.querySelector(".repo-worktree")?.textContent).toContain("app");

          mocks.removeWorktree.mockRejectedValueOnce({ code: "worktree_dirty", message: "有未提交改动" });
          await fireEvent.click(screen.getByRole("button", { name: "删除工作区 app-feature" }));
          const confirm = await screen.findByRole("dialog", { name: "删除工作区" });
          await fireEvent.click(within(confirm).getByRole("button", { name: "删除工作区" }));
          expect(mocks.removeWorktree).toHaveBeenLastCalledWith(linked, false, expect.any(Number), "/work/app");
          const forced = await screen.findByRole("dialog", { name: "强制删除工作区" });
          mocks.removeWorktree.mockResolvedValueOnce([{ name: "demo", path: repoPath, openedAtMs: 2 }]);
          await fireEvent.click(within(forced).getByRole("button", { name: "强制删除" }));
          expect(mocks.removeWorktree).toHaveBeenLastCalledWith(linked, true, expect.any(Number), "/work/app");
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "强制删除工作区" })).toBeNull());
          expect(document.body.textContent).toContain("已删除工作区 app-feature");
        }],
        ["删除工作区时可同时删除本地和远程分支，未合入的本地分支保留并说明原因", async () => {
          useWorktreeHeads();
          mocks.worktreeBranchPlan.mockResolvedValue({
            branch: "feature/x", branchMerged: false, remoteBranch: "origin/feature/x", remoteMerged: true, mergeBases: ["main", "origin/main"],
          });
          render(App);
          await openRepo();
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          await waitFor(() => expect(document.querySelector(".repo-worktree")).toBeTruthy());
          await fireEvent.click(screen.getByRole("button", { name: "删除工作区 app-feature" }));
          const confirm = await screen.findByRole("dialog", { name: "删除工作区" });
          expect(mocks.worktreeBranchPlan).toHaveBeenCalledWith(linked);
          const remote = await within(confirm).findByRole("checkbox", { name: /同时删除远程分支 origin\/feature\/x/ });
          expect(remote.closest("label")?.textContent).toContain("已合入主干");
          const local = within(confirm).getByRole("checkbox", { name: /同时删除本地分支 feature\/x/ });
          expect(local.closest("label")?.textContent).toContain("未合入");
          await fireEvent.click(remote);
          await fireEvent.click(local);
          expect(within(confirm).getByText(/会从远程移除/)).toBeTruthy();
          mocks.removeWorktreeWithBranches.mockResolvedValueOnce({
            recent: [{ name: "demo", path: repoPath, openedAtMs: 2 }],
            branch: "feature/x", branchDeleted: false, branchError: { code: "branch_unmerged", message: "未合入" },
            remoteBranch: "origin/feature/x", remoteDeleted: true,
          });
          await fireEvent.click(within(confirm).getByRole("button", { name: "删除工作区和分支" }));
          expect(mocks.removeWorktreeWithBranches).toHaveBeenLastCalledWith(linked, false, true, true, expect.any(Number));
          expect(mocks.removeWorktree).not.toHaveBeenCalled();
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "删除工作区" })).toBeNull());
          expect(document.body.textContent).toContain("已删除工作区 app-feature，以及远程分支 origin/feature/x");
          expect(document.body.textContent).toContain("本地分支 feature/x 还有未合入的提交，已保留");
        }],
        ["当前打开的 worktree 不能删除，主仓库没有删除入口", async () => {
          useWorktreeHeads();
          mocks.repoHeads.mockResolvedValue([
            { path: repoPath, branch: "feature/x", detached: null, missing: false, worktree: true, mainPath: "/work/app" },
            { path: linked, branch: "main", detached: null, missing: false, worktree: false, mainPath: null },
          ]);
          render(App);
          await openRepo();
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          const remove = await screen.findByRole("button", { name: "删除工作区 demo" });
          expect(remove.hasAttribute("disabled")).toBe(true);
          expect(screen.queryByRole("button", { name: "删除工作区 app-feature" })).toBeNull();
        }],
      ]);
    }, 3 * STEP_TIMEOUT);

    it("失效 worktree 清理：代次过期重试、锁定拒绝、SSH 双仓隔离", async () => {
      await runSteps([
        ["R7：可单独删除目录不存在的空 worktree（右键与行内按钮），不请求分支预览并在删除后立即刷新总览", async () => {
          const main = "/work/app";
          const goneOne = "/work/app-gone-1";
          const goneTwo = "/work/app-gone-2";
          const wtItem = (overrides: Record<string, unknown> & { path: string }) => ({
            mainPath: main,
            branch: null,
            detached: null,
            missing: false,
            linked: false,
            locked: false,
            recent: false,
            dirty: null,
            changed: null,
            staged: null,
            unstaged: null,
            untracked: null,
            conflicted: null,
            upstream: null,
            ahead: null,
            behind: null,
            liveRemoteChecked: false,
            remoteCheckedAtMs: null,
            remoteCheckStale: false,
            status: "ready",
            note: "",
            checkedAtMs: 1_700_000_000_000,
            ...overrides,
          });

          useRecent([
            { name: "demo", path: repoPath, openedAtMs: 3 },
            { name: "app", path: main, openedAtMs: 2 },
          ]);
          mocks.repoHeads.mockResolvedValue([]);
          mocks.worktreeOverview.mockResolvedValueOnce({
            checkedAtMs: 1_700_000_000_000,
            items: [
              wtItem({ path: main, branch: "main", linked: false, recent: true, dirty: false, changed: 0 }),
              wtItem({ path: goneOne, branch: "feat/gone-1", linked: true, missing: true, status: "missing", checkedAtMs: null }),
              wtItem({ path: goneTwo, branch: "feat/gone-2", linked: true, missing: true, status: "missing", checkedAtMs: null }),
            ],
          });
          mocks.worktreeOverview.mockResolvedValue({
            checkedAtMs: 1_700_000_001_000,
            items: [
              wtItem({ path: main, branch: "main", linked: false, recent: true, dirty: false, changed: 0 }),
              wtItem({ path: goneTwo, branch: "feat/gone-2", linked: true, missing: true, status: "missing", checkedAtMs: null }),
            ],
          });

          render(App);
          await openRepo();
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          const rowEl = await waitFor(() => {
            const found = document.querySelector<HTMLElement>(`[data-worktree-path="${goneOne}"]`);
            if (!found) throw new Error("missing worktree row not rendered");
            return found;
          });
          // 行内按钮与右键菜单均提供「删除空工作区」入口。
          expect(screen.getByRole("button", { name: "删除空工作区 app-gone-1" })).toBeTruthy();
          await fireEvent.contextMenu(rowEl, { clientX: 24, clientY: 24 });
          const menu = await screen.findByRole("menu", { name: "app-gone-1 的操作" });
          await fireEvent.click(within(menu).getByRole("menuitem", { name: "删除空工作区…" }));

          const confirm = await screen.findByRole("dialog", { name: "删除空工作区" });
          expect(confirm.textContent).toContain("目录已不存在");
          expect(confirm.textContent).toContain("仅清理这条工作区的 Git 管理记录");
          expect(confirm.textContent).toContain("本地分支和已有提交都保留在主仓库里");
          expect(mocks.worktreeBranchPlan).not.toHaveBeenCalled();

          mocks.removeWorktree.mockResolvedValueOnce([
            { name: "demo", path: repoPath, openedAtMs: 3 },
            { name: "app", path: main, openedAtMs: 2 },
          ]);
          const callsBefore = mocks.worktreeOverview.mock.calls.length;
          await fireEvent.click(within(confirm).getByRole("button", { name: "删除空工作区" }));
          expect(mocks.removeWorktree).toHaveBeenLastCalledWith(goneOne, false, expect.any(Number), main);
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "删除空工作区" })).toBeNull());
          await waitFor(() => expect(mocks.worktreeOverview.mock.calls.length).toBeGreaterThan(callsBefore));
          expect(document.body.textContent).toContain("已清理空工作区 app-gone-1 的 Git 管理记录");

          // 重新打开切换器时已删除的空 worktree 已立即消失，同组其他空 worktree 仍在。
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          await waitFor(() => expect(document.querySelector(`[data-worktree-path="${goneTwo}"]`)).toBeTruthy());
          expect(document.querySelector(`[data-worktree-path="${goneOne}"]`)).toBeNull();
        }],
        ["R7：分组头批量清理失效 worktree 支持非当前仓 stale 自动重试预览，锁定空 worktree 拒绝删除", async () => {
          const main = "/work/app-batch";
          const goneOne = "/work/app-batch-gone-1";
          const goneTwo = "/work/app-batch-gone-2";
          const goneLocked = "/work/app-batch-locked";
          const wtItem = (overrides: Record<string, unknown> & { path: string }) => ({
            mainPath: main,
            branch: null,
            detached: null,
            missing: false,
            linked: false,
            locked: false,
            recent: false,
            dirty: null,
            changed: null,
            staged: null,
            unstaged: null,
            untracked: null,
            conflicted: null,
            upstream: null,
            ahead: null,
            behind: null,
            liveRemoteChecked: false,
            remoteCheckedAtMs: null,
            remoteCheckStale: false,
            status: "ready",
            note: "",
            checkedAtMs: 1_700_000_000_000,
            ...overrides,
          });

          useRecent([
            { name: "demo", path: repoPath, openedAtMs: 3 },
            { name: "app-batch", path: main, openedAtMs: 2 },
          ]);
          mocks.repoHeads.mockResolvedValue([]);
          mocks.worktreeOverview.mockResolvedValueOnce({
            checkedAtMs: 1_700_000_000_000,
            items: [
              wtItem({ path: main, branch: "main", linked: false, recent: true, dirty: false, changed: 0 }),
              wtItem({ path: goneOne, branch: "feat/one", linked: true, missing: true, status: "missing", checkedAtMs: null }),
              wtItem({ path: goneTwo, branch: "feat/two", linked: true, missing: true, status: "missing", checkedAtMs: null }),
              wtItem({ path: goneLocked, branch: "feat/locked", linked: true, missing: true, locked: true, status: "missing", checkedAtMs: null }),
            ],
          });
          mocks.worktreeOverview.mockResolvedValue({
            checkedAtMs: 1_700_000_002_000,
            items: [
              wtItem({ path: main, branch: "main", linked: false, recent: true, dirty: false, changed: 0 }),
              wtItem({ path: goneLocked, branch: "feat/locked", linked: true, missing: true, locked: true, status: "missing", checkedAtMs: null }),
            ],
          });

          render(App);
          await openRepo();
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          const pruneButton = await screen.findByRole("button", { name: "清理 2 个失效" });

          // 锁定的空 worktree 行内按钮与右键菜单都禁用。
          const lockedBtn = screen.getByRole("button", { name: "删除空工作区 app-batch-locked" });
          expect(lockedBtn.hasAttribute("disabled")).toBe(true);
          const lockedRow = document.querySelector<HTMLElement>(`[data-worktree-path="${goneLocked}"]`)!;
          await fireEvent.contextMenu(lockedRow, { clientX: 30, clientY: 30 });
          const lockedMenu = await screen.findByRole("menu", { name: "app-batch-locked 的操作" });
          const lockedMenuItem = within(lockedMenu).getByRole("menuitem", { name: "删除空工作区…" });
          expect(lockedMenuItem.getAttribute("aria-disabled")).toBe("true");
          await fireEvent.click(lockedMenuItem);
          expect(screen.queryByRole("dialog", { name: "删除空工作区" })).toBeNull();

          // 非当前打开仓库遇 stale 自动按回传 generation 重试预览。
          mocks.worktreePrunePreview
            .mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化", generation: 7 })
            .mockResolvedValueOnce({
              generation: 7,
              entries: [
                { path: goneOne, reason: "gitdir file points to non-existent location" },
                { path: goneTwo, reason: "gitdir file points to non-existent location" },
              ],
              note: "发现 2 条失效工作区记录。",
            });
          mocks.worktreePrune.mockResolvedValueOnce({
            generation: 8,
            pruned: [
              { path: goneOne, reason: "gitdir file points to non-existent location" },
              { path: goneTwo, reason: "gitdir file points to non-existent location" },
            ],
            note: "已清理 2 条失效工作区记录。",
          });

          await fireEvent.click(pruneButton);
          const dialog = await screen.findByRole("dialog", { name: "清理失效工作区" });
          await waitFor(() => expect(within(dialog).getByRole("button", { name: "清理 2 条失效记录" }).hasAttribute("disabled")).toBe(false));
          expect(mocks.worktreePrunePreview).toHaveBeenNthCalledWith(1, main, 0, expect.any(Number));
          expect(mocks.worktreePrunePreview).toHaveBeenNthCalledWith(2, main, 7, expect.any(Number));
          expect(dialog.textContent).toContain("app-batch-gone-1");
          expect(dialog.textContent).toContain("app-batch-gone-2");

          const overviewBefore = mocks.worktreeOverview.mock.calls.length;
          await fireEvent.click(within(dialog).getByRole("button", { name: "清理 2 条失效记录" }));
          expect(mocks.worktreePrune).toHaveBeenLastCalledWith(main, 7, expect.any(Number));
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "清理失效工作区" })).toBeNull());
          await waitFor(() => expect(mocks.worktreeOverview.mock.calls.length).toBeGreaterThan(overviewBefore));
          expect(document.body.textContent).toContain("已清理 2 条失效工作区记录");
        }],
        ["R7：后端返回 worktree_locked 时停留在确认窗展示错误而不升级强删", async () => {
          const main = "/work/app-lock-err";
          const gone = "/work/app-lock-err-wt";
          useRecent([
            { name: "demo", path: repoPath, openedAtMs: 3 },
            { name: "app-lock-err", path: main, openedAtMs: 2 },
          ]);
          mocks.repoHeads.mockResolvedValue([]);
          mocks.worktreeOverview.mockResolvedValue({
            checkedAtMs: 1_700_000_000_000,
            items: [
              {
                path: main, mainPath: main, branch: "main", detached: null, missing: false, linked: false, locked: false, recent: true,
                dirty: false, changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, upstream: null, ahead: 0, behind: 0,
                liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false, status: "ready", note: "", checkedAtMs: 1_700_000_000_000,
              },
              {
                path: gone, mainPath: main, branch: "feat/locked-race", detached: null, missing: true, linked: true, locked: false, recent: false,
                dirty: null, changed: null, staged: null, unstaged: null, untracked: null, conflicted: null, upstream: null, ahead: null, behind: null,
                liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false, status: "missing", note: "", checkedAtMs: null,
              },
            ],
          });

          render(App);
          await openRepo();
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库/ }));
          await fireEvent.click(await screen.findByRole("button", { name: "删除空工作区 app-lock-err-wt" }));
          const confirm = await screen.findByRole("dialog", { name: "删除空工作区" });
          mocks.removeWorktree.mockRejectedValueOnce({
            code: "worktree_locked",
            message: "该工作区已被锁定（git worktree lock），未删除。请先解锁该工作区后再试。",
          });
          await fireEvent.click(within(confirm).getByRole("button", { name: "删除空工作区" }));
          await waitFor(() => expect(confirm.textContent).toContain("该工作区已被锁定"));
          expect(screen.queryByRole("dialog", { name: "强制删除工作区" })).toBeNull();
        }],
        ["R7：同 SSH 主机双仓隔离——打开 A 仓时拒绝清理/删除 B 仓的空 worktree，打开同一仓时允许清理并持久化移除远端最近记录", async () => {
          const repoA = "ssh://host-a/srv/repo-a";
          const repoAWt = "ssh://host-a/srv/repo-a-wt";
          const repoB = "ssh://host-a/srv/repo-b";
          const repoBWt = "ssh://host-a/srv/repo-b-wt";
          const remoteWtItem = (overrides: Record<string, unknown> & { path: string; mainPath: string }) => ({
            branch: null,
            detached: null,
            missing: false,
            linked: false,
            locked: false,
            recent: false,
            dirty: null,
            changed: null,
            staged: null,
            unstaged: null,
            untracked: null,
            conflicted: null,
            upstream: null,
            ahead: null,
            behind: null,
            liveRemoteChecked: false,
            remoteCheckedAtMs: null,
            remoteCheckStale: false,
            status: "ready",
            note: "",
            checkedAtMs: 1_700_000_000_000,
            ...overrides,
          });

          mocks.remoteTargets.mockResolvedValue([
            {
              targetId: "host-a",
              targetRevision: "a".repeat(64),
              name: "构建主机 A",
              host: "builder-a.example",
              user: "dev",
              port: 22,
              authMethod: "key",
              defaultPath: "/srv/repo-b",
            },
          ]);
          useRecent([
            { name: "repo-b", path: repoB, openedAtMs: 3, host: "构建主机 A", remotePath: "/srv/repo-b" } as never,
            { name: "repo-a", path: repoA, openedAtMs: 2, host: "构建主机 A", remotePath: "/srv/repo-a" } as never,
            { name: "repo-a-wt", path: repoAWt, openedAtMs: 1, host: "构建主机 A", remotePath: "/srv/repo-a-wt" } as never,
          ]);

          const openedB = {
            summary: { name: "repo-b", path: repoB, host: "构建主机 A", remotePath: "/srv/repo-b" },
            generation: 5,
            snapshot: { ...snapshot, generation: 5 },
            draft: "",
            watchDegraded: false,
          };
          const openedA = {
            summary: { name: "repo-a", path: repoA, host: "构建主机 A", remotePath: "/srv/repo-a" },
            generation: 9,
            snapshot: { ...snapshot, generation: 9 },
            draft: "",
            watchDegraded: false,
          };

          mocks.openRemoteRepository.mockResolvedValueOnce({
            kind: "opened",
            repository: openedB,
            key: repoB,
            host: "构建主机 A",
            path: "/srv/repo-b",
            pending: null,
            reviewId: null,
          });
          mocks.openRepository.mockResolvedValueOnce(openedA);
          mocks.remoteRepositoryState.mockImplementation((key: string) => ({
            key,
            host: "构建主机 A",
            path: key === repoA ? "/srv/repo-a" : "/srv/repo-b",
            pending: false,
            reviewId: null,
            connected: true,
          }));
          mocks.linkedWorktreeOverview.mockImplementation(async (anchor: string) => {
            if (anchor === repoB) {
              return {
                checkedAtMs: 1_700_000_000_000,
                items: [
                  remoteWtItem({ path: repoB, mainPath: repoB, branch: "main", linked: false, recent: true, dirty: false, changed: 0 }),
                  remoteWtItem({ path: repoBWt, mainPath: repoB, branch: "feat/b-gone", linked: true, missing: true, recent: false, status: "missing", checkedAtMs: null }),
                ],
              };
            }
            return {
              checkedAtMs: 1_700_000_001_000,
              items: [
                remoteWtItem({ path: repoA, mainPath: repoA, branch: "main", linked: false, recent: true, dirty: false, changed: 0 }),
                remoteWtItem({ path: repoAWt, mainPath: repoA, branch: "feat/a-gone", linked: true, missing: true, recent: true, status: "missing", checkedAtMs: null }),
              ],
            };
          });

          render(App);
          // 先打开同主机 B 仓并读取一次切换器总览，使 B 仓及其缺失 worktree 落入切换器缓存。
          await fireEvent.click(await screen.findByRole("button", { name: /打开远端仓库/ }));
          const openDialog = await screen.findByRole("dialog", { name: "打开远端仓库" });
          await within(openDialog).findByRole("option", { name: /构建主机 A/ });
          await fireEvent.click(within(openDialog).getByRole("button", { name: "打开仓库" }));
          await waitFor(() => expect(titleBar().getByRole("button", { name: /^当前仓库 repo-b/ })).toBeTruthy());

          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库 repo-b/ }));
          await screen.findByRole("button", { name: "删除空工作区 repo-b-wt" });

          // 切换到同主机的 A 仓。
          const optionA = document.querySelector<HTMLElement>(`[data-worktree-path="${repoA}"]`)!;
          await fireEvent.click(optionA);
          await waitFor(() => expect(titleBar().getByRole("button", { name: /^当前仓库 repo-a/ })).toBeTruthy());

          // 当前打开 A 仓时，尝试单独删除同主机 B 仓的空 worktree：必须拒绝，绝不对 A 仓调 worktreePrunePreview。
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库 repo-a/ }));
          await screen.findByRole("button", { name: "删除空工作区 repo-a-wt" });
          await fireEvent.click(await screen.findByRole("button", { name: "删除空工作区 repo-b-wt" }));
          const refusedSingle = await screen.findByRole("dialog", { name: "删除空工作区" });
          expect(refusedSingle.textContent).toContain("请先打开这台 SSH 主机上的同一仓库");
          expect(within(refusedSingle).getByRole("button", { name: "删除空工作区" }).getAttribute("aria-disabled")).toBe("true");
          expect(mocks.worktreePrunePreview).not.toHaveBeenCalled();
          expect(mocks.worktreePrune).not.toHaveBeenCalled();
          await fireEvent.click(within(refusedSingle).getByRole("button", { name: "取消" }));

          // 当前打开 A 仓时，尝试点击同主机 B 仓分组头的批量清理：同样拒绝，绝不对 A 仓发起预览或清理。
          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库 repo-a/ }));
          const pruneB = await waitFor(() => {
            const found = document.querySelector<HTMLButtonElement>(`[data-group-prune="${repoB}"]`);
            if (!found) throw new Error("B group prune button not rendered");
            return found;
          });
          await fireEvent.click(pruneB);
          const refusedBatch = await screen.findByRole("dialog", { name: "清理失效工作区" });
          expect(refusedBatch.textContent).toContain("请先打开这台 SSH 主机上的同一仓库");
          expect(mocks.worktreePrunePreview).not.toHaveBeenCalled();
          expect(mocks.worktreePrune).not.toHaveBeenCalled();
          await fireEvent.click(within(refusedBatch).getByRole("button", { name: "取消" }));

          // 对当前已打开的 A 仓分组头执行清理：正常预览、执行清理，并 best-effort 调 api.forgetRecent 清理远端持久化最近记录。
          mocks.worktreePrunePreview.mockResolvedValueOnce({
            generation: 9,
            entries: [{ path: "/srv/repo-a-wt", reason: "gitdir file points to non-existent location" }],
            note: "发现 1 条失效工作区记录。",
          });
          mocks.worktreePrune.mockResolvedValueOnce({
            generation: 10,
            pruned: [{ path: "/srv/repo-a-wt", reason: "gitdir file points to non-existent location" }],
            note: "已清理 1 条失效工作区记录。",
          });
          mocks.forgetRecent.mockResolvedValueOnce([
            { name: "repo-b", path: repoB, openedAtMs: 3, host: "构建主机 A", remotePath: "/srv/repo-b" },
            { name: "repo-a", path: repoA, openedAtMs: 2, host: "构建主机 A", remotePath: "/srv/repo-a" },
          ]);

          await fireEvent.click(titleBar().getByRole("button", { name: /^当前仓库 repo-a/ }));
          const pruneA = await waitFor(() => {
            const found = document.querySelector<HTMLButtonElement>(`[data-group-prune="${repoA}"]`);
            if (!found) throw new Error("A group prune button not rendered");
            return found;
          });
          await fireEvent.click(pruneA);
          const pruneDialog = await screen.findByRole("dialog", { name: "清理失效工作区" });
          await waitFor(() => expect(within(pruneDialog).getByRole("button", { name: "清理 1 条失效记录" }).hasAttribute("disabled")).toBe(false));
          expect(mocks.worktreePrunePreview).toHaveBeenCalledWith(repoA, 9, expect.any(Number));

          const linkedCallsBefore = mocks.linkedWorktreeOverview.mock.calls.length;
          await fireEvent.click(within(pruneDialog).getByRole("button", { name: "清理 1 条失效记录" }));
          expect(mocks.worktreePrune).toHaveBeenCalledWith(repoA, 9, expect.any(Number));
          await waitFor(() => expect(mocks.forgetRecent).toHaveBeenCalledWith(repoAWt));
          await waitFor(() => expect(screen.queryByRole("dialog", { name: "清理失效工作区" })).toBeNull());
          await waitFor(() => expect(mocks.linkedWorktreeOverview.mock.calls.length).toBeGreaterThan(linkedCallsBefore));
        }],
      ]);
    }, 4 * STEP_TIMEOUT);
  });

  it("分叉拉取与中止合并都要确认，未确认不写入", async () => {
    await runSteps([
      ["分叉拉取按设置预选方式，取消确认不开始且当前分支不动", async () => {
        mocks.getSettings.mockResolvedValue({
          theme: "dark",
          panelWidths: { sidebar: 256, files: 360 },
          git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
          recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
          settingsWarning: null,
          pullIntegration: "rebase",
        });
        mocks.branchState.mockResolvedValue(branchFixture());
        mocks.pullFastForward.mockRejectedValue({
          code: "diverged",
          message: "本地和远程都有新提交，不能快进。当前分支没有移动。",
          generation: 4,
        });
        render(App);
        await openRepo();
        await fireEvent.click(titleBar().getByRole("button", { name: /^拉取/ }));
        const dialog = await screen.findByRole("dialog", { name: "合并分支" });
        const radio = await within(dialog).findByRole("radio", { name: /变基/ });
        expect(radio.getAttribute("aria-checked")).toBe("true");
        expect(dialog.textContent).toContain("将改写当前分支");
        expect(document.querySelector(".branch-pill")?.textContent).toContain("main");
        expect(mocks.startMerge).not.toHaveBeenCalled();
        await fireEvent.click(within(dialog).getByRole("button", { name: "变基并改写当前分支" }));
        const confirm = await screen.findByRole("dialog", { name: "确认变基" });
        await fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
        expect(mocks.startMerge).not.toHaveBeenCalled();
        expect(document.querySelector(".branch-pill")?.textContent).toContain("main");
        expect(screen.queryByRole("alert")).toBeNull();
      }],
      ["分叉拉取并列两侧提交，标注与 pull.rebase 一致的方式，确认变基后才开始", async () => {
        mocks.getSettings.mockResolvedValue({ ...appSettings, pullIntegration: "rebase" });
        mocks.branchState.mockResolvedValue(branchFixture());
        mocks.pullFastForward.mockRejectedValue({
          code: "diverged",
          message: "本地和远程都有新提交，不能快进。当前分支没有移动。",
          generation: 4,
        });
        mocks.pullConfigHint.mockResolvedValue({ generation: 4, integration: "rebase" });
        const incoming = { ...commits[0], oid: "1".repeat(40), summary: "上游的提交", authorName: "Bob" };
        const local = { ...commits[1], oid: "2".repeat(40), summary: "本地的提交", authorName: "Ada" };
        mocks.historyPage.mockImplementation(async (_path: string, query: string, offset: number, _g: number, _id: number, filters?: { scope?: string }) => ({
          generation: 4,
          query,
          offset,
          pageSize: 100,
          hasMore: false,
          state: "ok",
          commits: filters?.scope === "incoming" ? [incoming] : filters?.scope === "unpushed" ? [local] : commits,
          scope: filters?.scope ?? "current",
          branches: ["main"],
          head: "main",
        }));
        mocks.startMerge.mockResolvedValue({ ...mergeSessionWith("none"), rebased: true, snapshot });
        render(App);
        await openRepo();
        await fireEvent.click(titleBar().getByRole("button", { name: /^拉取/ }));
        const dialog = await screen.findByRole("dialog", { name: "合并分支" });
        const incomingSide = await within(dialog).findByRole("group", { name: "将带入的上游提交" });
        await waitFor(() => expect(incomingSide.textContent).toContain("上游的提交"));
        expect(incomingSide.textContent).toContain("1111111");
        const localSide = within(dialog).getByRole("group", { name: "将重放的本地提交" });
        await waitFor(() => expect(localSide.textContent).toContain("本地的提交"));
        expect(mocks.historyPage).toHaveBeenCalledWith(repoPath, "", 0, expect.any(Number), expect.any(Number), { scope: "incoming" });
        const rebase = await within(dialog).findByRole("radio", { name: /变基到上游/ });
        expect(rebase.getAttribute("aria-checked"), "按设置预选").toBe("true");
        await waitFor(() => expect(rebase.textContent).toContain("与仓库配置一致"));
        expect(within(dialog).getByRole("radio", { name: /合并上游/ }).textContent).not.toContain("与仓库配置一致");
        expect(dialog.querySelector("[data-diverged-note]")?.textContent).toContain("确认后才会执行");
        expect(mocks.startMerge, "只预选不执行").not.toHaveBeenCalled();

        await fireEvent.click(within(dialog).getByRole("button", { name: "变基并改写当前分支" }));
        const confirm = await screen.findByRole("dialog", { name: "确认变基" });
        await fireEvent.click(within(confirm).getByRole("button", { name: "确认变基" }));
        await waitFor(() => expect(mocks.startMerge).toHaveBeenCalledTimes(1));
        expect(mocks.startMerge.mock.calls[0][1]).toBe("origin/main");
        expect(mocks.startMerge.mock.calls[0][3]).toBe("rebase");
      }],
      ["没有上游或游离 HEAD 时不打开方式选择", async () => {
        mocks.pullFastForward.mockRejectedValue({
          code: "no_upstream",
          message: "当前分支没有上游。请先发布，或只关联上游后再快进拉取。工作区没有改动。",
          generation: 4,
        });
        render(App);
        await openRepo();
        await fireEvent.click(titleBar().getByRole("button", { name: /^拉取/ }));
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain("没有上游");
        expect(screen.queryByRole("dialog", { name: "合并分支" })).toBeNull();
        cleanup();

        const detached = { ...snapshot, branch: { ...branch, name: null, detached: true, upstream: null } };
        mocks.openRepository.mockResolvedValue({
          summary: { name: "demo", path: repoPath },
          generation: 4,
          snapshot: detached,
          draft: "",
          watchDegraded: false,
        });
        mocks.pullFastForward.mockRejectedValue({
          code: "detached",
          message: "当前是游离 HEAD，不能推送或发布。请先创建或切换到分支。没有改写远程。",
          generation: 4,
        });
        render(App);
        await openRepo();
        await fireEvent.click(titleBar().getByRole("button", { name: /^拉取/ }));
        const detachedAlert = await screen.findByRole("alert");
        expect(detachedAlert.textContent).toContain("游离");
        expect(screen.queryByRole("dialog", { name: "合并分支" })).toBeNull();
      }],
      ["合并提示旁的「中止」打开合并并直接弹出中止确认，未确认不写入", async () => {
        mocks.mergeSession.mockResolvedValue({ ...mergeSessionWith("merge"), snapshot });
        mocks.branchState.mockResolvedValue(branchFixture());
        mocks.abortMerge.mockResolvedValue({ generation: 4, wrote: false, paths: ["README.md"], stashOids: [], note: "中止会撤销合并中的编辑。", snapshot });
        render(App);
        await openRepo();
        const abort = () => document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-merge-abort]');
        await waitFor(() => expect(abort()).toBeTruthy());
        await fireEvent.click(abort()!);
        await waitFor(() => expect(mocks.abortMerge).toHaveBeenCalledWith(expect.any(String), false, expect.any(Number), expect.any(Number)));
        await waitFor(() => expect(document.getElementById("abort-merge-title")).toBeTruthy());
        expect(mocks.abortMerge.mock.calls.every((call) => call[1] === false), "只预览，没有确认就不中止").toBe(true);
      }],
    ]);
  }, 4 * STEP_TIMEOUT);

  it("获取失败标记计数过期，后台失败不打扰，成功后清除", async () => {
    await runSteps([
      ["获取失败标记上次计数过期，菜单保留上下游和核对时间，成功后清除提示", async () => {
        mocks.fetchRemote.mockRejectedValueOnce({ code: "network", message: "连接失败" }).mockResolvedValueOnce(snapshot);
        render(App);
        await openRepo();
        const fetch = titleBar().getByRole("button", { name: /^获取更新/ });
        const more = titleBar().getByRole("button", { name: /^更多同步/ });
        await fireEvent.click(fetch);
        await waitFor(() => expect(more.getAttribute("title")).toContain("请检查网络"));
        await fireEvent.click(more);
        const status = document.querySelector("[data-sync-menu-status]")!;
        expect(status.textContent).toContain("main → origin/main");
        expect(status.textContent).toContain("待拉取 0 · 待推送 1");
        expect(status.textContent).toContain("已过期");
        expect(status.textContent).toContain("上次检查");
        expect(status.textContent).toContain("请检查网络");
        await fireEvent.click(fetch);
        await waitFor(() => expect(more.getAttribute("title")).not.toContain("请检查网络"));
        expect(more.getAttribute("title")).not.toContain("已过期");
      }],
      ["后台自动获取：聚焦时超时补一次，失败只在同步按钮标记、不弹登录不弹通知，手动获取成功后清除", async () => {
        mocks.getSettings.mockResolvedValue({ ...appSettings, autoFetchMinutes: 5 });
        const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
        const realNow = Date.now.bind(Date);
        let offset = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
        try {
          render(App);
          await openRepo();
          const failure = { code: "auth", message: "远程需要登录。", authTarget: { scheme: "https", host: "git.example" } };
          mocks.fetchRemote.mockRejectedValueOnce(failure);
          offset = 6 * 60_000;
          window.dispatchEvent(new Event("focus"));
          await waitFor(() =>
            expect(mocks.fetchRemote).toHaveBeenCalledWith(repoPath, expect.any(Number), expect.any(Number), null, { background: true }),
          );
          const fetchBtn = titleBar().getByRole("button", { name: /^获取更新/ });
          await waitFor(() => expect(fetchBtn.querySelector("[data-auto-fetch-failed]")).toBeTruthy());
          expect(fetchBtn.getAttribute("title")).toContain("远程需要登录。");
          expect(screen.queryByRole("dialog", { name: "登录 git.example" }), "后台获取永不弹登录").toBeNull();
          expect(screen.queryByRole("alert"), "不弹通知").toBeNull();

          // 手动获取成功：标记清除。
          mocks.fetchRemote.mockResolvedValueOnce(snapshot);
          await fireEvent.click(fetchBtn);
          await waitFor(() => expect(fetchBtn.querySelector("[data-auto-fetch-failed]")).toBeNull());
        } finally {
          clock.mockRestore();
          focused.mockRestore();
        }
      }],
    ]);
  }, 2 * STEP_TIMEOUT);

  it("安全强推只带预览的期望值，远端有新提交时不覆盖并要求重新预览", async () => {
    await runSteps([
      ["推送被拒后提示里给出安全强推，预览两份清单，确认后只带预览的期望值", async () => {
        mocks.pushBranch.mockRejectedValue({ code: "push_rejected", message: "推送被拒绝，因为远程已有新提交。没有强行推送。", generation: 4 });
        const expectedOid = "e".repeat(40);
        mocks.forcePushPreview.mockResolvedValue({
          generation: 5,
          branch: "main",
          upstream: "origin/main",
          remote: "origin",
          remoteRef: "refs/heads/main",
          expectedOid,
          headOid: branch.headOid,
          overwritten: [{ oid: "3".repeat(40), summary: "远程上被覆盖的提交", authorName: "Bob", authoredAt: 1_700_000_000 }],
          overwrittenTruncated: false,
          pushing: [{ oid: branch.headOid, summary: "变基后的本地提交", authorName: "Ada", authoredAt: 1_700_000_000 }],
          pushingTruncated: false,
        });
        mocks.forcePushWithLease.mockResolvedValue({ ...snapshot, generation: 6, branch: { ...branch, ahead: 0, behind: 0 } });
        render(App);
        await openRepo();

        // 没有被拒、也没有分叉：更多同步菜单不提供强推。
        await fireEvent.click(titleBar().getByRole("button", { name: /^更多同步/ }));
        expect(screen.queryByRole("menuitem", { name: /强制推送/ })).toBeNull();
        await fireEvent.click(screen.getByRole("button", { name: /^推送/ }));
        const alert = await screen.findByRole("alert");
        const offer = within(alert).getByRole("button", { name: "强制推送（安全）…" });
        expect(mocks.forcePushPreview).not.toHaveBeenCalled();

        await fireEvent.click(offer);
        const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
        const removed = await within(dialog).findByRole("region", { name: "将从远程移除的提交" });
        expect(removed.textContent).toContain("远程上被覆盖的提交");
        expect(within(dialog).getByRole("region", { name: "将推送的本地提交" }).textContent).toContain("变基后的本地提交");
        expect(mocks.forcePushWithLease, "预览本身不推送").not.toHaveBeenCalled();
        await fireEvent.click(within(dialog).getByRole("button", { name: "确认强制推送" }));
        await waitFor(() =>
          expect(mocks.forcePushWithLease).toHaveBeenCalledWith(repoPath, expectedOid, branch.headOid, 5, expect.any(Number)),
        );
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "强制推送（安全）" })).toBeNull());
        expect(document.body.textContent).toContain("已安全强制推送");
      }],
      ["安全强推遇到远程新提交时不覆盖：就地说明并要求重新预览", async () => {
        mocks.openRepository.mockResolvedValue({
          summary: { name: "demo", path: repoPath },
          generation: 4,
          snapshot: { ...snapshot, branch: { ...branch, ahead: 2, behind: 1 } },
          draft: "",
          watchDegraded: false,
        });
        mocks.forcePushPreview.mockResolvedValue({
          generation: 4, branch: "main", upstream: "origin/main", remote: "origin", remoteRef: "refs/heads/main",
          expectedOid: "e".repeat(40), headOid: branch.headOid, overwritten: [], overwrittenTruncated: false, pushing: [], pushingTruncated: false,
        });
        mocks.forcePushWithLease.mockRejectedValue({ code: "lease_rejected", message: "远程已有新提交，未覆盖。", generation: 4 });
        render(App);
        await openRepo();
        // 分叉时更多同步菜单直接给出入口（仍需预览与确认）。
        await fireEvent.click(titleBar().getByRole("button", { name: /^更多同步/ }));
        await fireEvent.click(screen.getByRole("menuitem", { name: /强制推送（安全）/ }));
        const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
        const confirm = await within(dialog).findByRole("button", { name: "确认强制推送" });
        await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
        await fireEvent.click(confirm);
        const failure = await within(dialog).findByRole("alert");
        expect(failure.textContent).toContain("未覆盖");
        expect((within(dialog).getByRole("button", { name: "确认强制推送" }) as HTMLButtonElement).disabled, "旧期望值不能再用").toBe(true);
        expect(within(dialog).getByRole("button", { name: /重新预览/ })).toBeTruthy();
      }],
    ]);
  }, 2 * STEP_TIMEOUT);
});

/* ------------------------------------------------------------------ *
 * T3：文件视图的结构操作接线。命令调用、全局 pending、草稿关卡与快照接纳都在外壳。
 * ------------------------------------------------------------------ */
describe("文件操作接线（T3）", () => {
  const directoryEntry = (path: string, kind: "file" | "directory" = "file") => ({
    name: path.split("/").pop() ?? path,
    path,
    kind,
    ignored: false,
    size: kind === "file" ? 4 : null,
    error: null,
  });

  /** 目录内容按代次变化：写入成功后重新读取要能看到新条目。 */
  function serveDirectory(entriesFor: (generation: number) => ReturnType<typeof directoryEntry>[]) {
    mocks.repositoryDirectory.mockImplementation(async (_repo, relative, _ignored, generation) =>
      relative === ""
        ? { generation, path: "", entries: entriesFor(generation), errors: [] }
        : { generation, path: relative, entries: [], errors: [] },
    );
  }

  async function openFilesView() {
    serveDirectory(() => [directoryEntry("README.md"), directoryEntry("src", "directory")]);
    render(App);
    await openRepo();
    await press("3");
    const tree = await screen.findByRole("tree", { name: "仓库文件" });
    await within(tree).findByRole("treeitem", { name: /README\.md/ });
    return tree;
  }

  function row(tree: HTMLElement, path: string): HTMLElement {
    const found = tree.querySelector<HTMLElement>(`.file-tree-row[title="${path}"]`);
    if (!found) throw new Error(`没有 ${path} 这一行`);
    return found;
  }

  /** 结构操作都在顶层：「重命名或移动…」「复制到…」「删除…」；新建在目录行与空白处。 */
  async function menuAction(tree: HTMLElement, path: string, action: string) {
    if (action === "新建文件") {
      // 文件行不再列「新建」：在树的空白处右键，于仓库根目录新建（与右键根目录下的文件同一个落点）。
      expect(row(tree, path)).toBeTruthy();
      await fireEvent.contextMenu(tree, { clientX: 40, clientY: 400 });
      await pickMenuItem(await screen.findByRole("menu", { name: "仓库根目录的操作" }), "新建文件…");
      return;
    }
    await fireEvent.contextMenu(row(tree, path), { clientX: 40, clientY: 60 });
    await screen.findByRole("menu", { name: /的操作$/ });
    await pickMenuItem(rootMenu(), action === "移动或重命名" ? "重命名或移动…" : action);
  }

  const entryInput = () => document.querySelector<HTMLInputElement>("[data-entry-input]")!;
  const submitEntry = () => document.querySelector<HTMLButtonElement>("[data-entry-submit]")!;

  afterEach(() => {
    fileEditor.reset();
  });

  it("文件写入成功、失败、在途防重，未保存草稿阻止移动与删除", async () => {
    await runSteps([
      ["新建文件成功后按原仓库的新代次刷新，并选中新目标", async () => {
        const tree = await openFilesView();
        serveDirectory((generation) =>
          generation >= 5 ? [directoryEntry("README.md"), directoryEntry("src", "directory"), directoryEntry("notes.md")] : [directoryEntry("README.md"), directoryEntry("src", "directory")],
        );
        mocks.repositoryCreateEntry.mockResolvedValue({
          ...snapshot,
          generation: 5,
          files: [...changes, change("notes.md", "none", "none", { untracked: true })],
        });

        await menuAction(tree, "README.md", "新建文件");
        await waitFor(() => expect(entryInput()).toBeTruthy());
        expect(document.querySelector("[data-entry-form='createFile']")).toBeTruthy();
        await fireEvent.input(entryInput(), { target: { value: "notes.md" } });
        await fireEvent.click(submitEntry());

        await waitFor(() =>
          expect(mocks.repositoryCreateEntry).toHaveBeenCalledWith(repoPath, "notes.md", "file", 4, expect.any(Number)),
        );
        // 新代次落到外壳，文件树按新代次重读，新目标被选中。
        await waitFor(() => expect(mocks.repositoryDirectory).toHaveBeenLastCalledWith(repoPath, "", false, 5, expect.any(Number)));
        await waitFor(() => expect(row(tree, "notes.md").getAttribute("aria-selected")).toBe("true"));
        await waitFor(() => expect(document.querySelector(".toast-message")?.textContent).toBe("新建文件完成：notes.md"));
        // 表单已收起。
        expect(document.querySelector("[data-entry-form]")).toBeNull();
      }],
      ["失败保留表单与已填内容，不假装成功也不刷新", async () => {
        const tree = await openFilesView();
        mocks.repositoryCopyEntry.mockRejectedValue({ code: "target_exists", message: "目标已经存在：src/a.ts" });

        await menuAction(tree, "README.md", "复制到…");
        await waitFor(() => expect(entryInput()).toBeTruthy());
        expect(entryInput().value).toBe("README-副本.md");
        mocks.repositoryDirectory.mockClear();
        await fireEvent.click(submitEntry());

        await waitFor(() =>
          expect(mocks.repositoryCopyEntry).toHaveBeenCalledWith(repoPath, "README.md", "README-副本.md", 4, expect.any(Number)),
        );
        await waitFor(() => expect(document.querySelector("[data-entry-error]")?.textContent).toContain("目标已经存在"));
        expect(document.querySelector("[data-entry-form='copy']")).toBeTruthy();
        expect(entryInput().value).toBe("README-副本.md");
        expect(mocks.repositoryDirectory).not.toHaveBeenCalled();
      }],
      ["写入在途时同一次提交不会发送两次", async () => {
        const tree = await openFilesView();
        let finish!: (value: unknown) => void;
        mocks.repositoryCreateEntry.mockImplementation(() => new Promise((resolve) => (finish = resolve)));

        await menuAction(tree, "README.md", "新建文件");
        await waitFor(() => expect(entryInput()).toBeTruthy());
        await fireEvent.input(entryInput(), { target: { value: "notes.md" } });
        await fireEvent.click(submitEntry());
        await waitFor(() => expect(mocks.repositoryCreateEntry).toHaveBeenCalledTimes(1));
        expect(submitEntry().disabled).toBe(true);
        await fireEvent.click(submitEntry());
        expect(mocks.repositoryCreateEntry).toHaveBeenCalledTimes(1);

        finish({ ...snapshot, generation: 5 });
        await waitFor(() => expect(document.querySelector("[data-entry-form]")).toBeNull());
        expect(mocks.repositoryCreateEntry).toHaveBeenCalledTimes(1);
      }],
      ["目标有未保存草稿时移动与删除都被阻止，草稿、磁盘与 Git 状态不变", async () => {
        const tree = await openFilesView();
        await fireEvent.click(within(tree).getByRole("treeitem", { name: /README\.md/ }));
        await fireEvent.click(await screen.findByRole("button", { name: "编辑这个工作区文件" }));
        const textarea = (await screen.findByLabelText("README.md 编辑内容")) as HTMLTextAreaElement;
        await fireEvent.input(textarea, { target: { value: "# 改过的草稿\n" } });

        // 移动/重命名：外壳先拒绝，命令一次都不发。
        await menuAction(tree, "README.md", "移动或重命名");
        await waitFor(() => expect(entryInput()).toBeTruthy());
        await fireEvent.input(entryInput(), { target: { value: "README2.md" } });
        await fireEvent.click(submitEntry());
        await waitFor(() => expect(document.querySelector("[data-entry-error]")?.textContent).toContain("未保存的草稿"));
        expect(mocks.repositoryMoveEntry).not.toHaveBeenCalled();
        expect(entryInput().value).toBe("README2.md");
        expect(document.querySelector("[data-entry-form='move']")).toBeTruthy();

        // 取消后草稿还在，文件树与快照都没有被改写。
        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        await waitFor(() => expect(document.querySelector("[data-entry-form]")).toBeNull());
        expect((await screen.findByLabelText("README.md 编辑内容") as HTMLTextAreaElement).value).toBe("# 改过的草稿\n");
        expect(row(tree, "README.md")).toBeTruthy();

        // 删除：确认按钮不可用，并说明涉及的草稿路径。
        await menuAction(tree, "README.md", "删除…");
        const confirm = (await screen.findByRole("button", { name: "移到回收站" })) as HTMLButtonElement;
        expect(confirm.getAttribute("aria-disabled")).toBe("true");
        expect(document.getElementById(confirm.getAttribute("aria-describedby") ?? "")?.textContent).toContain("README.md");
        expect(screen.getByRole("dialog", { name: "删除" }).textContent).toContain("README.md");
        await fireEvent.click(screen.getByRole("button", { name: "取消" }));
        expect(mocks.repositoryDeleteEntry).not.toHaveBeenCalled();
        expect(mocks.refreshStatus).not.toHaveBeenCalled();
      }],
    ]);
  }, 4 * STEP_TIMEOUT);

  it("删除文件的落点、整批提交与旧快照", async () => {
    await runSteps([
      ["删除成功后清掉指向目标的选中并回到可用的父目录上下文", async () => {
        serveDirectory(() => [directoryEntry("README.md"), directoryEntry("src", "directory")]);
        render(App);
        await openRepo();
        await press("3");
        const tree = await screen.findByRole("tree", { name: "仓库文件" });
        await fireEvent.click(within(tree).getByRole("treeitem", { name: /README\.md/ }));
        await waitFor(() => expect(row(tree, "README.md").getAttribute("aria-selected")).toBe("true"));

        mocks.repositoryDeleteEntries.mockResolvedValue({
          snapshot: { ...snapshot, generation: 5, files: changes.filter((file) => file.path !== "README.md") },
          deleted: ["README.md"],
          skipped: [],
          failures: [],
        });
        serveDirectory((generation) => (generation >= 5 ? [directoryEntry("src", "directory")] : [directoryEntry("README.md"), directoryEntry("src", "directory")]));

        await menuAction(tree, "README.md", "删除…");
        await fireEvent.click((await screen.findByRole("button", { name: "移到回收站" })) as HTMLButtonElement);
        await waitFor(() => expect(mocks.repositoryDeleteEntries).toHaveBeenCalledWith(repoPath, ["README.md"], false, 4, expect.any(Number)));
        await waitFor(() => expect(tree.querySelector('.file-tree-row[title="README.md"]')).toBeNull());
        // 根目录下的目标删掉后选择退回仓库根，不继续指向已经不存在的路径。
        await waitFor(() => expect(row(tree, "src").getAttribute("aria-selected")).toBe("false"));
        expect(document.querySelector('.file-tree-row[aria-selected="true"]')).toBeNull();
        await waitFor(() => expect(document.querySelector(".toast-message")?.textContent).toBe("已移到系统回收站：README.md"));
      }],
      ["删除确认里取消勾选回收站后，同一个删除命令带上永久标记", async () => {
        const tree = await openFilesView();
        await fireEvent.click(within(tree).getByRole("treeitem", { name: "README.md" }));
        mocks.repositoryDeleteEntries.mockResolvedValue({
          snapshot: { ...snapshot, generation: 5, files: [] },
          deleted: ["README.md"],
          skipped: [],
          failures: [],
        });
        serveDirectory((generation) => generation >= 5 ? [directoryEntry("src", "directory")] : [directoryEntry("README.md"), directoryEntry("src", "directory")]);

        await fireEvent.keyDown(tree, { key: "Delete" });
        const dialog = await screen.findByRole("dialog", { name: "删除" });
        await fireEvent.click(dialog.querySelector("[data-entry-recycle]") as HTMLInputElement);
        expect(dialog.textContent).toContain("此操作无法撤销");
        expect(mocks.repositoryDeleteEntry).not.toHaveBeenCalled();
        expect(mocks.repositoryDeleteEntries).not.toHaveBeenCalled();
        await fireEvent.click(within(dialog).getByRole("button", { name: "永久删除" }));
        // 单选也走同一个删除命令：落点由显式的 permanent=true 决定，不另开一个后端入口。
        await waitFor(() => expect(mocks.repositoryDeleteEntries).toHaveBeenCalledWith(repoPath, ["README.md"], true, 4, expect.any(Number)));
        expect(mocks.repositoryDeleteEntry).not.toHaveBeenCalled();
        await waitFor(() => expect(document.querySelector(".toast-message")?.textContent).toBe("已永久删除：README.md"));
      }],
      ["多选删除一次提交整批路径，不让每个文件各抢一次写锁", async () => {
        const tree = await openFilesView();
        const targets = ["README.md", "src"];
        mocks.repositoryDeleteEntries.mockResolvedValue({
          snapshot: { ...snapshot, generation: 5, files: [] },
          deleted: targets,
          skipped: [],
          failures: [],
        });
        serveDirectory((generation) => generation >= 5 ? [directoryEntry("empty", "directory")] : [directoryEntry("README.md"), directoryEntry("src", "directory"), directoryEntry("empty", "directory")]);

        await fireEvent.click(row(tree, "README.md"));
        await fireEvent.click(row(tree, "src"), { ctrlKey: true });
        await fireEvent.keyDown(tree, { key: "Delete" });
        const dialog = await screen.findByRole("dialog", { name: "删除 2 个项目" });
        await fireEvent.click(within(dialog).getByRole("button", { name: "删除 2 个项目" }));
        await waitFor(() => expect(mocks.repositoryDeleteEntries).toHaveBeenCalledTimes(1));
        expect(mocks.repositoryDeleteEntries).toHaveBeenCalledWith(repoPath, expect.arrayContaining(["README.md", "src"]), false, 4, expect.any(Number));
        expect(mocks.repositoryDeleteEntry).not.toHaveBeenCalled();
        await waitFor(() => expect(document.querySelector(".toast-message")?.textContent).toBe("已移到系统回收站 2 项"));
      }],
      ["成功后的旧代次快照迟到时不把文件树退回上一次的状态", async () => {
        const tree = await openFilesView();
        mocks.repositoryCreateEntry.mockResolvedValue({
          ...snapshot,
          generation: 5,
          files: [...changes, change("notes.md", "none", "none", { untracked: true })],
        });
        serveDirectory((generation) =>
          generation >= 5
            ? [directoryEntry("README.md"), directoryEntry("src", "directory"), directoryEntry("notes.md")]
            : [directoryEntry("README.md"), directoryEntry("src", "directory")],
        );

        await menuAction(tree, "README.md", "新建文件");
        await waitFor(() => expect(entryInput()).toBeTruthy());
        await fireEvent.input(entryInput(), { target: { value: "notes.md" } });
        await fireEvent.click(submitEntry());
        await waitFor(() => expect(row(tree, "notes.md")).toBeTruthy());
        // 等这次写入真正结束（toast 出现后 pending 才会清空），再手动刷新。
        await waitFor(() => expect(document.querySelector(".toast-text")?.textContent).toContain("新建文件完成"));
        await tick();

        // 刷新在飞行中带着旧代次回来：不能把刚出现的目标吞掉，也不能把代次退回去。
        mocks.refreshStatus.mockResolvedValue({ ...snapshot, generation: 4 });
        mocks.repositoryDirectory.mockClear();
        await press("r");
        await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
        await tick();
        expect(row(tree, "notes.md")).toBeTruthy();
        if (mocks.repositoryDirectory.mock.calls.length > 0) {
          expect(mocks.repositoryDirectory.mock.calls.every((call) => call[3] >= 5)).toBe(true);
        }
      }],
    ]);
  }, 4 * STEP_TIMEOUT);
});

it("忘记仓库时串行保存最新草稿，失败可重试", async () => {
  await runSteps([
    ...["保存前", "保存后"].map((phase): Step => [`新草稿${phase}忘记当前仓库并从项目重开，不被旧阅读缓存覆盖`, async () => {
      // 上一轮用例在结尾选中了项目并写进本机偏好：这里从「最近仓库」范围开始，移除只动最近列表。
      globalThis.localStorage?.removeItem("twiglane.selectedProject");
      const other = "C:/work/other";
      const projectId = "22222222-2222-4222-8222-222222222222";
      const hostId = "11111111-1111-4111-8111-111111111111";
      const saved = new Map<string, string>();
      mocks.repoHeads.mockResolvedValue([]);
      useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: other, openedAtMs: 2 }]);
      mocks.workspaceList.mockResolvedValue({ hostId, projects: [{ manifest: {
        schemaVersion: 1, workspaceId: projectId, name: "项目 P", revision: 1,
        repositories: [repoPath, other].map((path, index) => ({ id: `repo-${index}`, name: index ? "other" : "demo", locations: [{ hostId, path }] })),
      }, sourcePath: null, digest: null, error: null, favorites: [], bindings: {} }] });
      mocks.saveDraft.mockImplementation(async (path: string, message: string) => { saved.set(path, message); });
      mocks.openRepository.mockImplementation(async (path: string) => ({
        summary: { name: path === repoPath ? "demo" : "other", path }, generation: 4, snapshot,
        draft: saved.get(path) ?? "", watchDegraded: false,
      }));
      mocks.forgetRecent.mockResolvedValue([{ name: "other", path: other, openedAtMs: 2 }]);
      render(App); await openRepo();
      async function switchTo(path: string, name: string) {
        await fireEvent.click(titleBar().getByRole("button", { name: /当前仓库/ }));
        const menu = await screen.findByRole("dialog", { name: "切换仓库" });
        await fireEvent.click(menu.querySelector<HTMLElement>(`[data-worktree-path="${path}"]`)!);
        await waitFor(() => expect(titleBar().getByRole("button", { name: `当前仓库 ${name}` })).toBeTruthy());
      }
      const input = () => screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLTextAreaElement;
      await fireEvent.input(input(), { target: { value: "A-old" } });
      await switchTo(other, "other");
      await switchTo(repoPath, "demo");
      const edit = () => fireEvent.input(input(), { target: { value: "A-new-preserve" } });
      if (phase === "保存后") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          await edit();
          await vi.advanceTimersByTimeAsync(400);
          expect(saved.get(repoPath)).toBe("A-new-preserve");
        } finally {
          vi.useRealTimers();
        }
      } else {
        await edit();
        expect(saved.get(repoPath)).toBe("A-old");
      }
      await fireEvent.click(titleBar().getByRole("button", { name: "当前仓库 demo" }));
      await fireEvent.click(await screen.findByRole("button", { name: "从列表移除 demo" }));
      await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
      await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
      await waitFor(() => expect(titleBar().getByRole("button", { name: "当前仓库 other" })).toBeTruthy());
      await pickMenu("业务项目", projectId);
      await switchTo(repoPath, "demo");
      await waitFor(() => expect(input().value).toBe("A-new-preserve"));
      await switchTo(other, "other");
      expect(saved.get(repoPath)).toBe("A-new-preserve");
    }]),
    ["返修：忘记前保存失败会保留当前仓库和未保存草稿，重试成功才关闭", async () => {
      mocks.saveDraft.mockRejectedValue({ code: "state_write", message: "无法保存草稿，请重试" });
      mocks.forgetRecent.mockResolvedValue([]);
      render(App); await openRepo();
      const input = () => screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLTextAreaElement;
      await fireEvent.input(input(), { target: { value: "必须保留的未保存草稿" } });
      async function forgetCurrent() {
        if (!screen.queryByRole("dialog", { name: "切换仓库" })) {
          await fireEvent.click(titleBar().getByRole("button", { name: "当前仓库 demo" }));
        }
        await fireEvent.click(await screen.findByRole("button", { name: "从列表移除 demo" }));
      }
      await forgetCurrent();
      await waitFor(() => expect(document.body.textContent).toContain("无法保存草稿，请重试"));
      expect(mocks.forgetRecent).not.toHaveBeenCalled();
      expect(mocks.closeRepository).not.toHaveBeenCalled();
      expect(input().value).toBe("必须保留的未保存草稿");
      mocks.saveDraft.mockResolvedValue(undefined);
      await forgetCurrent();
      await waitFor(() => expect(mocks.forgetRecent).toHaveBeenCalledWith(repoPath));
      await waitFor(() => expect(document.querySelector(".welcome")).toBeTruthy());
    }],
    ["返修：忘记等待在途保存，再串行保存更新的文本，不把新草稿写回旧值", async () => {
      let complete!: () => void;
      const saved = new Map<string, string>();
      mocks.saveDraft.mockImplementationOnce((path: string, message: string) => new Promise<void>((resolve) => {
        complete = () => { saved.set(path, message); resolve(); };
      })).mockImplementation(async (path: string, message: string) => { saved.set(path, message); });
      mocks.forgetRecent.mockResolvedValue([]);
      render(App); await openRepo();
      const input = screen.getByRole("textbox", { name: "提交说明草稿" });
      await fireEvent.input(input, { target: { value: "first-in-flight" } });
      await waitFor(() => expect(mocks.saveDraft).toHaveBeenCalledTimes(1), { timeout: 1200 });
      await fireEvent.input(input, { target: { value: "newest-before-forget" } });
      await fireEvent.click(titleBar().getByRole("button", { name: "当前仓库 demo" }));
      await fireEvent.click(await screen.findByRole("button", { name: "从列表移除 demo" }));
      expect(mocks.saveDraft).toHaveBeenCalledTimes(1);
      expect(mocks.forgetRecent).not.toHaveBeenCalled();
      complete();
      await waitFor(() => expect(mocks.forgetRecent).toHaveBeenCalledWith(repoPath));
      expect(mocks.saveDraft).toHaveBeenLastCalledWith(repoPath, "newest-before-forget");
      expect(saved.get(repoPath)).toBe("newest-before-forget");
    }],
  ]);
}, 4 * STEP_TIMEOUT);
