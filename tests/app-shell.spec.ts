import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickMenuItem, rootMenu } from "./helpers/menu";
import {
  beginClioraReview,
  recordClioraMerge,
  resetClioraReview,
} from "../src/lib/cliora-review.svelte";
import { markReviewedIn, resetReviewProgress, taskReviewScope } from "../src/lib/review-progress.svelte";
import { resetDiffPrefs, setContextLines } from "../src/lib/diff-prefs.svelte";
import { resetCodePrefs, setCodeFontSize } from "../src/lib/code-prefs.svelte";
import type { DiffLine, DiffResponse, FileChange, HistoryCommit, StatusSnapshot, WorktreeItem } from "../src/lib/types";
import type { RemoteConnectionProgress } from "../src/lib/remote-worktree";
import type { RemoteOpenFeedback } from "../src/lib/api";

/* ------------------------------------------------------------------ *
 * App 级夹具：真实 api 由 vi.mock 顶替，界面走完整外壳。
 * 本文件只盯外壳的可观察契约（标题栏、左栏、命令面板、主题解析），
 * 逐项比对清单而不是数数量，这样少一条动作或缺一个分组都会立刻失败。
 * ------------------------------------------------------------------ */

const repoPath = "C:/work/demo";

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
import { pickMenu } from "./select-menu-helpers";
import { fileEditor } from "../src/lib/file-editor.svelte";
import { paletteItems, REPO_SWITCH_PREFIX, type CommandState } from "../src/lib/commands";

describe("原生状态测量", () => {
  it("旧 generation 响应不会自行触发无上限重试", async () => {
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
  });

  it("密集刷新只保留在途读取和一次后续读取", async () => {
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
  });

  it("监听事件推进 generation 后不应用旧状态，合并读取最新版本", async () => {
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
  });

  it("重新打开同一路径后丢弃旧会话的刷新结果", async () => {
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
    await tick();
    expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0);
  });

  it("从弹层切到另一个仓库后丢弃旧仓库的刷新结果", async () => {
    let finish!: (value: StatusSnapshot) => void;
    mocks.refreshStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: "C:/work/other", openedAtMs: 2 }]);
    render(App);
    await openRepo();
    const focus = mocks.listenEvent.mock.calls.find(([name]) => name === "window-focused")![1];
    focus();
    await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
    const popover = await screen.findByRole("dialog", { name: "切换仓库" });
    await fireEvent.click(within(popover).getByRole("option", { name: /other/ }));
    await waitFor(() => expect(mocks.openRepository).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0));
    finish({ ...snapshot, files: [] });
    await tick();
    expect(document.querySelectorAll("[data-diff-row]").length).toBeGreaterThan(0);
  });

  it("刷新失败不能用旧快照报告测量成功", async () => {
    mocks.measureProbe.mockResolvedValue({ enabled: true, script: { steps: [
      { op: "open", repo: repoPath, expectChanges: changes.length },
      { op: "refresh", count: 1, expectChanges: changes.length },
    ] } });
    mocks.refreshStatus.mockRejectedValue({ code: "status_failed", message: "无法读取仓库状态。" });
    render(App);
    await waitFor(() => expect(mocks.measureSample).toHaveBeenCalledWith("measure-error", { message: "仓库状态刷新失败" }));
    expect(mocks.measureSample.mock.calls.some(([name]) => name === "status-refresh")).toBe(false);
  });

  it("合并测量遇到监听刷新时重读同一冲突，只执行一次写入", async () => {
    const initial = {
      ...mergeSessionWith("merge"),
      source: "other",
      conflicts: [{ path: "conflict.txt", kind: "UU", summary: "" }],
      unresolved: 1,
      snapshot,
    };
    mocks.startMerge.mockResolvedValue(initial);
    mocks.mergeSession.mockResolvedValue({ ...initial, generation: 5, snapshot: { ...snapshot, generation: 5 } });
    const side = { present: true, binary: false, truncated: false, text: "conflict\n", summary: "" };
    mocks.conflictView.mockImplementation(async (_path: string, path: string, generation: number) => {
      if (generation === 4) throw { code: "stale", message: "状态已变化", generation: 5 };
      return { path, generation, kind: "UU", editable: true, ours: side, theirs: side, result: side, note: "" };
    });
    mocks.resolveConflict.mockResolvedValue({ ...initial, generation: 6 });
    mocks.completeMerge.mockResolvedValue({ oid: "b".repeat(40), snapshot: { ...snapshot, generation: 7 } });
    mocks.measureProbe.mockResolvedValue({ enabled: true, script: { steps: [
      { op: "open", repo: repoPath, expectChanges: changes.length },
      { op: "merge", source: "other", content: "resolved\n" },
    ] } });
    render(App);
    await waitFor(() => expect(mocks.measureSample).toHaveBeenCalledWith("merge", expect.objectContaining({ contentOk: true })));
    expect(mocks.conflictView).toHaveBeenCalledWith(repoPath, "conflict.txt", 5, expect.any(Number));
    expect(mocks.startMerge).toHaveBeenCalledTimes(1);
    expect(mocks.resolveConflict).toHaveBeenCalledExactlyOnceWith(repoPath, "conflict.txt", "text", "resolved\n", 5, expect.any(Number));
    expect(mocks.completeMerge).toHaveBeenCalledTimes(1);
  });

  it("双文件的键盘验收等到命令面板焦点并记录两次实际选择变化", async () => {
    const files = [change("a.txt", "none", "modified"), change("b.txt", "none", "modified")];
    mocks.openRepository.mockResolvedValue({
      summary: { name: "demo", path: repoPath },
      generation: snapshot.generation,
      snapshot: { ...snapshot, files },
      draft: "",
      watchDegraded: false,
    });
    mocks.measureProbe.mockResolvedValue({ enabled: true, script: { steps: [
      { op: "open", repo: repoPath, expectChanges: files.length },
      { op: "keyboard-theme" },
    ] } });
    render(App);
    await waitFor(() => expect(mocks.measureSample).toHaveBeenCalledWith("keyboard-theme", expect.objectContaining({
      contentOk: true,
      shortcutFocused: true,
      selectionBefore: "unstaged:a.txt",
      selectionMoved: "unstaged:b.txt",
      selectionAfter: "unstaged:a.txt",
    })));
  });

  it.each([true, false])("已有仓库时测量本次读取、焦点和切换，依据原生取消回执 %s 判定", async (nativeCancelled) => {
    const slowRepo = "C:/work/large";
    const nextRepo = "C:/work/next";
    let finishSlowRead: (() => void) | undefined;
    mocks.openRepository.mockImplementation((path: string) => {
      const result = {
        summary: { name: path.split("/").at(-1), path },
        generation: snapshot.generation,
        snapshot,
        draft: "",
        watchDegraded: false,
      };
      if (path !== slowRepo) return Promise.resolve(result);
      return new Promise((resolve, reject) => {
        finishSlowRead = () => {
          if (nativeCancelled) reject({ code: "cancelled", message: "读取已取消。" });
          else resolve(result);
        };
      });
    });
    mocks.cancelReads.mockImplementation(async () => {
      const finish = finishSlowRead;
      finishSlowRead = undefined;
      finish?.();
    });
    mocks.measureProbe.mockResolvedValue({ enabled: true, script: { steps: [
      { op: "open", repo: repoPath, expectChanges: changes.length },
      { op: "cancel-open", slowRepo, nextRepo },
    ] } });
    render(App);
    try {
      await waitFor(() => expect(mocks.measureSample).toHaveBeenCalledWith("cancel-open", expect.objectContaining({
        contentOk: nativeCancelled,
        readStarted: nativeCancelled,
        keyboard: true,
        cancelled: nativeCancelled,
        switched: nativeCancelled,
      })));
      expect(mocks.openRepository.mock.calls.map(([path]) => path)).toEqual([repoPath, slowRepo, slowRepo, nextRepo]);
    } finally {
      finishSlowRead?.();
    }
  });
});

async function dragEvent(name: "enter" | "leave" | "drop", paths: string[] = []) {
  const eventName = `tauri://drag-${name}`;
  await waitFor(() => expect(mocks.listenEvent.mock.calls.some(([event]) => event === eventName)).toBe(true));
  const handler = mocks.listenEvent.mock.calls.find(([event]) => event === eventName)![1];
  handler({ paths });
  await tick();
}

describe("原生文件夹拖放", () => {
  it("拖入后显示提示，离开清除，放下后通过已有仓库校验打开", async () => {
    mocks.addRepository.mockResolvedValue({
      summary: { name: "dropped", path: "C:/work/dropped" },
      generation: 4, snapshot, draft: "", watchDegraded: false,
    });
    render(App);
    await dragEvent("enter", ["C:/work/dropped"]);
    expect(screen.getByText("松开以打开仓库文件夹")).toBeTruthy();
    await dragEvent("leave");
    expect(screen.queryByText("松开以打开仓库文件夹")).toBeNull();
    await dragEvent("drop", ["C:/work/dropped"]);
    await waitFor(() => expect(mocks.addRepository).toHaveBeenCalledWith("C:/work/dropped", expect.any(Number)));
    await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
    expect(mocks.pickDirectory).not.toHaveBeenCalled();
  });

  it("拒绝多文件夹拖放，不静默选择其中一个", async () => {
    render(App);
    await dragEvent("drop", ["C:/one", "C:/two"]);
    expect(screen.getAllByText("请一次拖入一个仓库文件夹。").length).toBeGreaterThan(0);
    expect(mocks.addRepository).not.toHaveBeenCalled();
  });

  it.each([
    ["not_repository", "该目录不是 Git 仓库，未做任何修改。"],
    ["not_directory", "请选择文件夹。"],
  ])("%s 失败保留当前仓库", async (code, message) => {
    mocks.addRepository.mockRejectedValue({ code, message });
    render(App);
    await openRepo();
    await dragEvent("drop", ["C:/invalid"]);
    await waitFor(() => expect(screen.getAllByText(message).length).toBeGreaterThan(0));
    expect(document.querySelector(".file-list")).toBeTruthy();
    expect(mocks.createRepository).not.toHaveBeenCalled();
  });

  it("打开尚未结束时拒绝连续拖入，避免覆盖在途结果", async () => {
    let finish!: (value: unknown) => void;
    mocks.addRepository.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(App);
    await dragEvent("drop", ["C:/first"]);
    await waitFor(() => expect(mocks.addRepository).toHaveBeenCalledTimes(1));
    await dragEvent("drop", ["C:/second"]);
    expect(mocks.addRepository).toHaveBeenCalledTimes(1);
    finish({ summary: { name: "first", path: "C:/first" }, generation: 4, snapshot, draft: "", watchDegraded: false });
    await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
  });

  it("对话框打开时不切换仓库", async () => {
    render(App);
    await openPalette();
    await dragEvent("drop", ["C:/other"]);
    expect(mocks.addRepository).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "命令面板" })).toBeTruthy();
  });

  it("拖放切换前保存尚未自动保存的提交草稿", async () => {
    mocks.addRepository.mockResolvedValue({
      summary: { name: "other", path: "C:/other" }, generation: 4, snapshot, draft: "", watchDegraded: false,
    });
    render(App);
    await openRepo();
    await fireEvent.input(document.querySelector<HTMLTextAreaElement>(".composer textarea")!, {
      target: { value: "保留当前仓库的说明" },
    });
    await dragEvent("drop", ["C:/other"]);
    await waitFor(() => expect(mocks.addRepository).toHaveBeenCalled());
    expect(mocks.saveDraft).toHaveBeenCalledWith(repoPath, "保留当前仓库的说明");
    expect(mocks.saveDraft.mock.invocationCallOrder[0]).toBeLessThan(mocks.addRepository.mock.invocationCallOrder[0]);
  });

  it("草稿保存失败时保留当前仓库和输入", async () => {
    mocks.saveDraft.mockRejectedValue({ code: "state_write", message: "无法保存草稿。" });
    render(App);
    await openRepo();
    await fireEvent.input(document.querySelector<HTMLTextAreaElement>(".composer textarea")!, {
      target: { value: "尚未保存的说明" },
    });
    await dragEvent("drop", ["C:/other"]);
    await waitFor(() => expect(screen.getAllByText("无法保存草稿。").length).toBeGreaterThan(0));
    expect(mocks.addRepository).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLTextAreaElement>(".composer textarea")!.value).toBe("尚未保存的说明");
  });

  it("卸载后完成的原生拖放监听注册立即取消", async () => {
    const registrations: (() => void)[] = [];
    // enter / over / leave / drop 四个监听：over 用来判断是否拖到终端上。
    const stops = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    mocks.listenEvent.mockImplementation((name: string) => {
      if (!name.startsWith("tauri://drag-")) return Promise.resolve(() => {});
      const stop = stops[registrations.length];
      return new Promise((resolve) => { registrations.push(() => resolve(stop)); });
    });
    const view = render(App);
    await waitFor(() => expect(registrations).toHaveLength(4));
    view.unmount();
    registrations.forEach((finish) => finish());
    await waitFor(() => stops.forEach((stop) => expect(stop).toHaveBeenCalledOnce()));
    mocks.listenEvent.mockReset();
  });
});

/**
 * R11 的动作清单：id 与面板上要看到的标题一一对应，顺序就是注册表顺序。
 * 仓库切换那条命令的 id 带路径，动态拼在最前面。
 */
const R11_ACTIONS: { id: string; title: string }[] = [
  { id: "view.changes", title: "改动" },
  { id: "view.history", title: "提交历史" },
  { id: "view.files", title: "文件" },
  { id: "view.tags", title: "标签" },
  { id: "task.scope", title: "本次提交范围" },
  { id: "stage.all", title: "全部暂存" },
  { id: "unstage.all", title: "全部取消暂存" },
  { id: "commit.local", title: "提交到本地" },
  { id: "commit.push", title: "提交并推送" },
  { id: "task.publish", title: "发布分支" },
  { id: "sync.fetch", title: "获取更新" },
  { id: "sync.pull", title: "拉取" },
  { id: "sync.push", title: "推送" },
  { id: "task.stash", title: "临时保存" },
  { id: "task.merge", title: "分支合并" },
  { id: "task.branch", title: "分支与标签" },
  { id: "task.remote", title: "远程" },
  { id: "task.settings", title: "设置" },
  { id: "repo.add", title: "添加仓库" },
  { id: "repo.openRemote", title: "打开远端仓库" },
  { id: "repo.clone", title: "克隆仓库" },
  { id: "repo.create", title: "新建仓库" },
  { id: "repo.copyPath", title: "复制路径" },
  { id: `${REPO_SWITCH_PREFIX}${repoPath}`, title: "切换到 demo" },
  { id: "theme.light", title: "浅色外观" },
  { id: "theme.dark", title: "深色外观" },
  { id: "theme.system", title: "跟随系统外观" },
  { id: "view.refresh", title: "刷新工作区" },
  { id: "rail.toggle", title: "隐藏/显示侧栏" },
  { id: "palette.open", title: "命令面板" },
  { id: "dialog.dependencies", title: "运行依赖" },
];

/** 原清单之外后加的视图命令：文件切换、改动块跳转、聚焦搜索。 */
const ADDED_COMMAND_IDS = [
  "view.review",
  "review.feedback",
  "review.return",
  "file.prev",
  "file.next",
  "review.prev",
  "review.next",
  "review.toggle",
  "diff.hunk.prev",
  "diff.hunk.next",
  "view.find",
  "files.quickOpen",
  "files.search",
  "file.reveal",
  "file.blame",
  "file.back",
  "file.forward",
  "history.jumpHead",
  "stage.file",
  "unstage.file",
  "sync.upstream",
  "sync.forcePush",
  "task.compare",
  "task.reflog",
  "task.abortMerge",
  "branch.switch",
  "branch.previous",
  "branch.create",
  "branch.worktree",
  "task.reset",
  "task.patch",
  "task.localReview",
  "task.gitConfig",
  "task.identity",
  "task.ignoreRules",
  "task.discardBackups",
  "task.externalTools",
  "task.bisect",
  "task.clean",
  "task.quickUndo",
  "task.shortcuts",
  "project.manage",
  "external.openEditor",
  "external.openTerminal",
  "dialog.shortcuts",
  "terminal.toggle",
  "terminal.new",
  "activityLog.toggle",
];
const ADDED_COMMAND_TITLES = [
  "审查",
  "送回意见",
  "返回 Cliora",
  "上一个文件",
  "下一个文件",
  "上一个未看文件",
  "下一个未看文件",
  "标记/取消已看",
  "上一处改动",
  "下一处改动",
  "聚焦搜索",
  "按路径打开文件",
  "全仓库搜索",
  "在文件树中显示",
  "逐行追溯",
  "后退",
  "前进",
  "定位到 HEAD",
  "暂存当前文件",
  "取消暂存当前文件",
  "修改上游分支",
  "强制推送（安全）…",
  "对比分支或标签…",
  "操作记录…",
  "中止当前操作",
  "切换分支",
  "切回上一分支",
  "新建分支",
  "新建工作区",
  "重置当前分支…",
  "补丁导出与应用…",
  "本地审阅工作区改动",
  "Git 配置…",
  "身份档案…",
  "忽略规则…",
  "撤销与恢复…",
  "外部工具配置…",
  "二分排查…",
  "清理未跟踪文件…",
  "撤销上一步操作…",
  "快捷键设置…",
  "业务项目",
  "在外部编辑器中打开",
  "在外部终端中打开",
  "快捷键一览",
  "终端",
  "新建终端",
  "Git 活动日志",
];

/** 注册表状态夹具：暂存区有 2 个文件、草稿已填，是「看起来都能用」的那一侧。 */
function commandState(overrides: Partial<CommandState> = {}): CommandState {
  return {
    hasRepo: true,
    workspaceView: "changes",
    taskModal: null,
    sidebarHidden: false,
    writeLocked: false,
    writing: false,
    reading: false,
    switchingBlocked: false,
    upstreamMissing: true,
    stagedCount: 2,
    stageTargets: ["src/App.svelte"],
    unstageTargets: ["README.md"],
    draft: "写一条说明",
    theme: "dark",
    recentRepos: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
    ...overrides,
  };
}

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

/**
 * 模拟运行中收到 cliora 审查链接：外壳打开同一个工作树并直接进入顶级「审查」视图（R1）。
 * 任务不再藏在历史里；返回的是审查工作台根节点。
 */
async function enterTaskFromCliora(baseline: string) {
  mocks.clioraReviewRequest.mockResolvedValue({ reviewId: "review-1", sessionId: "session-1", worktreePath: repoPath, baseline });
  mocks.clioraReviewReceipt.mockResolvedValue(undefined);
  await waitFor(() => expect(deepLink.handler).toBeTruthy());
  deepLink.handler!(["twiglane://review?v=1&reviewId=review-1"]);
  await waitFor(() => expect(mocks.taskReview).toHaveBeenCalledWith(repoPath, baseline, expect.any(Number), expect.any(Number)), { timeout: 8000 });
  await waitFor(() => expect(document.querySelector('.workbench-view[data-view-scope="review"][data-active="true"] .review-workbench')).toBeTruthy(), { timeout: 8000 });
  // 历史里不再有「任务净差异」行。
  expect(screen.queryByRole("button", { name: /任务净差异/ })).toBeNull();
  return document.querySelector<HTMLElement>('.workbench-view[data-view-scope="review"] .review-workbench')!;
}

/** 进入顶级「审查」视图，再点底部完成栏的「返回 Cliora」：返回入口只在这里（R6）。 */
async function clickReviewReturn() {
  const active = () => document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view");
  if (active() !== "review") {
    const item = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="review"]');
      if (!found) throw new Error("切换条上没有审查项");
      return found;
    });
    await fireEvent.click(item);
  }
  await waitFor(() => expect(active()).toBe("review"));
  const button = await waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] .review-completion [data-completion-action="return"]');
    if (!found) throw new Error("完成栏没有返回入口");
    return found;
  });
  await fireEvent.click(button);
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

async function openPalette() {
  await press("k");
  return screen.findByRole("dialog", { name: "命令面板" });
}

/** 主题解析用：可控的 matchMedia，能改 matches 并通知已注册的 change 监听。 */
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

function stubSystemDark(matches: boolean) {
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const media = {
    matches,
    addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
      listeners.delete(listener);
    },
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => media,
  });
  return {
    set(next: boolean) {
      media.matches = next;
      for (const listener of listeners) listener({ matches: next });
    },
    listeners,
  };
}

/** 外壳默认设置：单个用例要开启「创建 MR / PR」时按此展开，避免改到共享夹具。 */
const appSettings = {
  theme: "dark",
  panelWidths: { sidebar: 256, files: 360 },
  git: { available: true, path: "git", version: "2.49.0", overridden: false, belowBaseline: false, message: "Git 2.49.0 可用" },
  recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
  settingsWarning: null,
};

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
  mocks.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: branch.headOid,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot,
  });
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

describe("审阅进度（R5）", () => {
  /** 改动视图（单文件与多文件）不再有任何审阅标记：列表、差异工具条、进度与工具条都没有。 */
  it("改动视图没有审阅按钮、进度、勾选与快捷键提示", async () => {
    render(App);
    await openRepo();
    const changesView = document.querySelector<HTMLElement>('.workbench-view[data-view-scope="changes"]')!;
    await waitFor(() => expect(changesView.querySelector(".file-row")).toBeTruthy());
    const texts = () =>
      [...changesView.querySelectorAll<HTMLElement>("button, [role=status], [role=menuitem]")].map(
        (node) => `${node.getAttribute("aria-label") ?? ""} ${node.getAttribute("title") ?? ""} ${node.textContent ?? ""}`,
      );
    for (const banned of ["已审阅", "未审阅", "审阅工具", "Alt+M", "Alt+Shift"]) {
      expect(texts().some((text) => text.includes(banned)), `${banned} 不该出现在改动视图`).toBe(false);
    }
    expect(changesView.querySelector(".review-count, .review-ring, .review-bar, .review-toggle, .review-done")).toBeNull();

    // 多文件差异：批量标记/撤销同样不存在。
    const rows = [...changesView.querySelectorAll<HTMLElement>(".file-row")];
    await fireEvent.click(rows[0]);
    await fireEvent.click(rows[1], { ctrlKey: true });
    await waitFor(() => expect(changesView.querySelector(".file-row[data-member]")).toBeTruthy());
    expect(texts().some((text) => text.includes("已审阅")), "多文件差异不该有批量标记").toBe(false);
  });

  it("鼠标侧键：前进 / 后退切换上一个、下一个改动文件，并拦下 WebView 的整页后退", async () => {
    render(App);
    await openRepo();
    const selectedPath = () =>
      document.querySelector<HTMLElement>('.workbench-view[data-active="true"] .file-row[aria-selected="true"]')?.getAttribute("title") ?? null;
    await waitFor(() => expect(selectedPath()).toBe("src/App.svelte"));
    const press = (button: number) => {
      const down = new MouseEvent("mousedown", { button, bubbles: true, cancelable: true });
      const up = new MouseEvent("mouseup", { button, bubbles: true, cancelable: true });
      window.dispatchEvent(down);
      window.dispatchEvent(up);
      return down.defaultPrevented && up.defaultPrevented;
    };
    expect(press(4)).toBe(true);
    await waitFor(() => expect(selectedPath()).not.toBe("src/App.svelte"));
    expect(press(3)).toBe(true);
    await waitFor(() => expect(selectedPath()).toBe("src/App.svelte"));
    // 普通左键、中键不受影响。
    const left = new MouseEvent("mouseup", { button: 0, bubbles: true, cancelable: true });
    window.dispatchEvent(left);
    expect(left.defaultPrevented).toBe(false);
  });

  it("改动视图里审阅快捷键与命令不生效，也不请求任何快照令牌", async () => {
    render(App);
    await openRepo();
    const selectedPath = () =>
      document.querySelector<HTMLElement>('.workbench-view[data-active="true"] .file-row[aria-selected="true"]')?.getAttribute("title") ?? null;
    await waitFor(() => expect(selectedPath()).toBe("src/App.svelte"));
    for (const init of [
      { key: "m", code: "KeyM", altKey: true },
      { key: "µ", code: "KeyM", altKey: true },
      { key: "ArrowRight", altKey: true, shiftKey: true },
      { key: "M", code: "KeyM", altKey: true, shiftKey: true },
    ]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true }));
      await tick();
    }
    expect(selectedPath()).toBe("src/App.svelte");
    expect(mocks.taskReviewToken).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("已审阅");

    const palette = await openPalette();
    for (const name of [/隐藏\/显示已审阅/, /标记并继续/, /审查队列：/]) {
      expect(within(palette).queryByRole("option", { name })).toBeNull();
    }
    for (const name of [/^上一个未看文件/, /^下一个未看文件/, /^标记\/取消已看/]) {
      const option = within(palette).getByRole("option", { name });
      expect(option.getAttribute("aria-disabled")).toBe("true");
      expect(option.textContent).toContain("只在审查视图里可用");
    }
  });

  it("文件视图仍不提供 IDE、运行或保存语义，结构操作只在目录树右键菜单里", async () => {
    render(App);
    await openRepo();
    // 文件视图、改动列表与差异工具条：不含编辑器替代品或 IDE 语义入口。
    const texts = [
      ...document.querySelectorAll<HTMLElement>(".workbench-view button, .workbench-view [role=menuitem]"),
    ].map((node) => (node.getAttribute("aria-label") ?? "") + (node.textContent ?? ""));
    for (const banned of ["保存文件", "另存", "运行", "调试", "定义", "引用", "重构", "评论", "批准"]) {
      expect(texts.some((text) => text.includes(banned)), `${banned} 不该出现在文件与审阅入口`).toBe(false);
    }
    // 文件操作不占常驻工具条：要先右键目标才出现。
    expect(texts.some((text) => text.includes("新建文件"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * T3：连续审阅队列、会话范围进度与真实写入边界。
 * 任务净差异不能直接做块/行补丁；标记只接受后端确认过的完整快照。
 * ------------------------------------------------------------------ */
describe("连续审阅队列与真实写入边界（R2、R4、R6）", () => {
  const TASK_BASE = "b".repeat(40);
  const TASK_HEAD = "c".repeat(40);

  const activeFile = () =>
    document.querySelector<HTMLElement>('.workbench-view[data-active="true"] .file-row[aria-selected="true"]');
  const selectedPath = () => activeFile()?.getAttribute("title") ?? null;
  const activeView = () =>
    document
      .querySelector('.workbench-view[data-active="true"] [aria-current="page"]')
      ?.getAttribute("data-view") ?? null;

  async function alt(key: string, extra: KeyboardEventInit = {}) {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, ...extra }));
    await tick();
  }

  function tokenFor(path: string, token: string) {
    return {
      generation: 4,
      path,
      state: "current" as const,
      token,
      staged: "none" as const,
      unstaged: "modified" as const,
      untracked: false,
      unmerged: false,
      contentVersion: "worktree:abc",
      message: "已确认这个文件当前的整份内容与改动。",
    };
  }

  function taskFixture() {
    return {
      generation: 4,
      worktree: repoPath,
      baselineRef: "main~2",
      baselineOid: TASK_BASE,
      headOid: TASK_HEAD,
      branch,
      commits: [],
      commitCount: 0,
      commitsTruncated: false,
      files: [
        { path: "src/App.svelte", originalPath: null, status: "modified", additions: 4, deletions: 1, binary: false, oldSize: null, newSize: null, untracked: false, unmerged: false, rebuilt: false },
        { path: "src/new.ts", originalPath: null, status: "added", additions: 6, deletions: 0, binary: false, oldSize: null, newSize: null, untracked: true, unmerged: false, rebuilt: false },
      ],
      filesTotal: 2,
      filesTruncated: false,
      additions: 10,
      deletions: 1,
      dirty: true,
      untrackedFiles: 1,
      conflicted: false,
      empty: false,
      rangeVersion: "range-1",
      message: "读取成功：最终净改动 2 个文件。",
    };
  }

  it("任务范围只读：已看走 task_review_token，审查里没有任何暂存入口", async () => {
    mocks.taskReview.mockResolvedValue(taskFixture());
    mocks.taskReviewToken.mockImplementation(async (_worktree: string, _baseline: string, _head: string, path: string) => ({
      generation: 4,
      path,
      baselineOid: TASK_BASE,
      state: "current" as const,
      token: `task:${path}`,
      status: "modified",
      untracked: false,
      unmerged: false,
      baselineVersion: "tree:abc",
      contentVersion: "worktree:def",
      truncated: false,
      message: "已确认这条路径的当前快照。",
    }));
    mocks.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, relative: string) =>
      diffFor(relative, false),
    );
    mocks.stageFiles.mockResolvedValue(snapshot);
    render(App);
    await openRepo();
    const taskView = await enterTaskFromCliora(TASK_BASE);
    await waitFor(() => expect(activeView()).toBe("review"));

    await within(taskView).findByRole("listbox", { name: "任务文件" });

    // 已看用任务范围的快照确认，改动范围的接口不参与。
    await fireEvent.click(within(taskView).getAllByRole("checkbox", { name: "已看 src/App.svelte" })[0]);
    await waitFor(() =>
      expect(mocks.taskReviewToken).toHaveBeenCalledWith(repoPath, TASK_BASE, TASK_HEAD, "src/App.svelte", 4, expect.any(Number)),
    );
    await waitFor(() => expect((within(taskView).getAllByRole("checkbox", { name: "已看 src/App.svelte" })[0] as HTMLInputElement).checked).toBe(true));

    // 审查只读：没有整文件/按块/按行暂存，也没有转到未提交差异暂存的入口；已看本身不写 Git。
    expect(within(taskView).queryByRole("button", { name: /暂存 .* 到索引/ })).toBeNull();
    expect(within(taskView).queryByRole("button", { name: "更多审查操作" })).toBeNull();
    expect(within(taskView).queryByText(/按块\/行暂存/)).toBeNull();
    expect(mocks.stageFiles).not.toHaveBeenCalled();
    expect(mocks.stageHunks).not.toHaveBeenCalled();
    expect(mocks.stageLines).not.toHaveBeenCalled();

    // 切走再回到审查视图：工作台保活，已看进度不丢。
    await press("1");
    await waitFor(() => expect(activeView()).toBe("changes"));
    await press("4");
    await waitFor(() => expect(activeView()).toBe("review"));
    await waitFor(() => expect(within(taskView).getByLabelText("已看 1 个，共 2 个任务文件")).toBeTruthy());
    // 起点只来自 cliora：没有「换起点」入口。
    expect(within(taskView).queryByRole("button", { name: "换起点" })).toBeNull();
  });

  it("同一路径同时有已暂存与未暂存时，整文件命令跟随选中的那一侧（R6）", async () => {
    render(App);
    await openRepo();
    // 夹具里 src/app.css 同时在未暂存与已暂存分组里，是这条回归的双侧路径。
    const rowsOf = () =>
      [...document.querySelectorAll<HTMLElement>('.workbench-view[data-active="true"] .file-row[title="src/app.css"]')];
    await waitFor(() => expect(rowsOf()).toHaveLength(2));

    // 选中已暂存侧：面板必须提供「取消暂存当前文件」，不能因为另一侧也有改动就说没有已暂存改动。
    await fireEvent.click(rowsOf()[1]);
    await waitFor(() => expect(rowsOf()[1].getAttribute("aria-selected")).toBe("true"));
    let palette = await openPalette();
    expect(within(palette).getByRole("option", { name: /^取消暂存当前文件/ }).getAttribute("aria-disabled")).toBe("false");
    const stageOption = within(palette).getByRole("option", { name: /^暂存当前文件/ });
    expect(stageOption.getAttribute("aria-disabled")).toBe("true");
    // 另一侧确实有未暂存改动，原因要指向用户选中的已暂存侧，而不是说「没有改动」。
    expect(stageOption.textContent).toContain("选中的是已暂存侧，要暂存请先选未暂存侧");
    await fireEvent.keyDown(palette, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull());

    // 选中未暂存侧：方向反过来，取消暂存必须不可用。
    await fireEvent.click(rowsOf()[0]);
    await waitFor(() => expect(rowsOf()[0].getAttribute("aria-selected")).toBe("true"));
    palette = await openPalette();
    expect(within(palette).getByRole("option", { name: /^暂存当前文件/ }).getAttribute("aria-disabled")).toBe("false");
    expect(within(palette).getByRole("option", { name: /^取消暂存当前文件/ }).getAttribute("aria-disabled")).toBe("true");
    await fireEvent.keyDown(palette, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull());

    // 真的执行一次：选中的是未暂存侧时只暂存，不会偷偷取消暂存。
    mocks.stageFiles.mockResolvedValue(snapshot);
    mocks.unstageFiles.mockResolvedValue(snapshot);
    palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /^暂存当前文件/ }));
    await waitFor(() => expect(mocks.stageFiles).toHaveBeenCalledWith(repoPath, ["src/app.css"], 4, expect.any(Number)));
    expect(mocks.unstageFiles).not.toHaveBeenCalled();
  });

});

describe("应用外壳", () => {
  it("品牌标识点击不打开命令面板，搜索框与快捷键仍能打开", async () => {
    render(App);
    await openRepo();
    const header = screen.getByRole("banner", { name: "标题栏" });
    const brand = header.querySelector<HTMLElement>(".titlebar-brand")!;
    expect(brand).toBeTruthy();
    expect(within(header).queryByRole("button", { name: /品牌/ })).toBeNull();
    await fireEvent.click(brand);
    await fireEvent.click(brand.querySelector(".brand-logo")!);
    await tick();
    expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull();

    await fireEvent.click(within(header).getByRole("button", { name: "命令面板" }));
    expect(await screen.findByRole("dialog", { name: "命令面板" })).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole("dialog", { name: "命令面板" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull());

    expect(await openPalette()).toBeTruthy();
  });

  it("从起始页打开仓库后显示工作台，命令面板和状态栏刷新仍可用", async () => {
    useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: "C:/work/other", openedAtMs: 2 }]);
    render(App);
    const header = screen.getByRole("banner", { name: "标题栏" });
    expect(within(header).getByRole("button", { name: "命令面板" })).toBeTruthy();
    expect(within(header).queryByRole("button", { name: /^当前分支/ })).toBeNull();
    await openRepo();

    expect(within(header).getByRole("button", { name: "当前分支 main" })).toBeTruthy();
    expect(within(header).getByRole("button", { name: "命令面板" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("other");
    expect(document.querySelector(".pane .file-list")).toBeTruthy();
    expect(document.querySelector(".pane .composer")).toBeTruthy();

    const statusbar = document.querySelector(".statusbar");
    expect(statusbar).toBeTruthy();
    const refresh = within(statusbar as HTMLElement).getByRole("button", { name: "刷新工作区" });
    const before = mocks.refreshStatus.mock.calls.length;
    await fireEvent.click(refresh);
    await waitFor(() => expect(mocks.refreshStatus.mock.calls.length).toBe(before + 1));
  });

  it("子模块状态按代次去重，HEAD 变化时能发现新分支里未初始化的子模块", async () => {
    render(App);
    await openRepo();
    await waitFor(() => expect(mocks.submoduleList).toHaveBeenCalledTimes(1));
    const refresh = screen.getByRole("button", { name: "刷新工作区" });
    await fireEvent.click(refresh);
    await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
    await tick();
    expect(mocks.submoduleList).toHaveBeenCalledTimes(1);

    mocks.submoduleList.mockResolvedValueOnce({ generation: 5, entries: [
      { path: "libs/new", oid: "c".repeat(40), state: "uninitialized" },
    ] });
    mocks.refreshStatus.mockResolvedValue({ generation: 5, branch: { ...branch, headOid: "b".repeat(40) }, files: [] });
    await fireEvent.click(refresh);
    await screen.findByText("1 个子模块需要初始化或更新");
    expect(mocks.submoduleList).toHaveBeenCalledTimes(2);

    await fireEvent.click(refresh);
    await tick();
    expect(mocks.submoduleList).toHaveBeenCalledTimes(2);
  });

  it("监听降级时刷新同一代次也重新读取子模块", async () => {
    mocks.openRepository.mockResolvedValueOnce({
      summary: { name: "demo", path: repoPath }, generation: 4, snapshot, draft: "", watchDegraded: true,
    });
    render(App);
    await openRepo();
    await waitFor(() => expect(mocks.submoduleList).toHaveBeenCalledTimes(1));
    mocks.submoduleList.mockResolvedValueOnce({ generation: 4, entries: [
      { path: "libs/new", oid: "c".repeat(40), state: "uninitialized" },
    ] });
    await fireEvent.click(screen.getByRole("button", { name: "刷新工作区" }));
    await screen.findByText("1 个子模块需要初始化或更新");
    expect(mocks.submoduleList).toHaveBeenCalledTimes(2);
  });

  it("远程未核对/过期时同步按钮自己说明状态，不把缓存计数当成刚刚验证", async () => {
    mocks.openRepository.mockResolvedValueOnce({
      summary: { name: "demo", path: repoPath },
      generation: 4,
      snapshot: { ...snapshot, branch: { ...branch, liveRemoteChecked: false, remoteCheckedAtMs: null, remoteCheckStale: false } },
      draft: "",
      watchDegraded: false,
    });
    render(App);
    await openRepo();
    const unchecked = document.querySelector<HTMLElement>(".sync-pill")!;
    const uncheckedMarker = unchecked.querySelector<HTMLElement>('[data-sync-remote="off"]');
    expect(uncheckedMarker).toBeTruthy();
    expect(uncheckedMarker?.getAttribute("title")).toContain("远程状态：未核对");
    expect(unchecked.getAttribute("aria-label")).toContain("未核对远程");
    expect(unchecked.getAttribute("title")).toContain("远程状态：未核对");
    // 计数仍在（ahead=1），展示在平铺推送按钮上，且更多同步按钮与提示都写明它只是记录的对比。
    expect(document.querySelector('[data-sync-action="push"] [data-sync-count="push"]')?.textContent?.trim()).toBe("1");
    cleanup();

    mocks.openRepository.mockResolvedValueOnce({
      summary: { name: "demo", path: repoPath },
      generation: 4,
      snapshot: {
        ...snapshot,
        branch: { ...branch, liveRemoteChecked: false, remoteCheckedAtMs: Date.UTC(2026, 10, 8, 1, 2), remoteCheckStale: true },
      },
      draft: "",
      watchDegraded: false,
    });
    render(App);
    await openRepo();
    const stale = document.querySelector<HTMLElement>(".sync-pill")!;
    const staleMarker = stale.querySelector<HTMLElement>('[data-sync-remote="stale"]');
    expect(staleMarker).toBeTruthy();
    expect(staleMarker?.getAttribute("title")).toContain("远程状态：已过期");
    expect(stale.getAttribute("aria-label")).toContain("远程状态已过期");
    expect(stale.getAttribute("title")).toContain("计数不代表最新");
  });

  it("工具条更多菜单去除重复同步项、保持单行紧凑，禁用原因通过 title 与 sr-only 与命令面板同源", async () => {
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "更多提交操作" }));
    const menu = await screen.findByRole("menu", { name: "更多提交操作" });
    // 不再重复顶栏同步菜单与范围入口
    expect(within(menu).queryByRole("menuitem", { name: /获取更新/ })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /^拉取/ })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /^推送/ })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /本次提交范围/ })).toBeNull();
    expect(menu.textContent).toContain("工作区维护");

    const publish = within(menu).getByRole("menuitem", { name: /^发布分支/ });
    expect(publish.hasAttribute("disabled")).toBe(true);
    const descId = publish.getAttribute("aria-describedby")!;
    expect(descId).toBeTruthy();
    const reasonEl = document.getElementById(descId)!;
    expect(reasonEl.classList.contains("sr-only")).toBe(true);
    const reason = reasonEl.textContent?.trim() ?? "";
    expect(reason).not.toBe("");
    expect(publish.getAttribute("title")).toBe(reason);

    // 与命令面板同一份判定：面板里同一条命令的原因与菜单一致。
    await fireEvent.keyDown(menu, { key: "Escape" });
    const palette = await openPalette();
    const option = within(palette).getByRole("option", { name: /^发布分支/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(option.textContent).toContain(reason);
  });

  it("标题栏前进后退保留原查询，输入框组合键不跳转，新分支丢弃前进路径", async () => {
    render(App);
    await openRepo();
    const step = (name: string) => document.querySelector<HTMLButtonElement>(`[data-navigate="${name}"]`)!;
    const active = () => document.querySelector('.workbench-view[data-active="true"]')?.getAttribute("data-view-scope");
    const jump = (view: string) => fireEvent.click(document.querySelector(`.workbench-view[data-active="true"] [data-view="${view}"]`)!);
    expect(step("back").disabled).toBe(true);
    await jump("history");
    const search = await screen.findByLabelText("搜索说明或提交哈希", undefined, { timeout: 5000 });
    await fireEvent.input(search, { target: { value: "abc" } });
    await waitFor(() => expect(mocks.historyPage.mock.calls.some((call) => call[1] === "abc")).toBe(true));
    await fireEvent.keyDown(search, { key: "ArrowLeft", ctrlKey: true, shiftKey: true });
    expect(active()).toBe("history");
    await fireEvent.click(step("back"));
    await waitFor(() => expect(active()).toBe("changes"));
    await fireEvent.click(step("forward"));
    await waitFor(() => expect(active()).toBe("history"));
    expect((screen.getByLabelText("搜索说明或提交哈希") as HTMLInputElement).value).toBe("abc");
    await fireEvent.click(step("back"));
    await waitFor(() => expect(active()).toBe("changes"));
    await jump("files");
    expect(step("forward").disabled).toBe(true);
  });

  it("刷新移除了原改动时，后退会跳过失效目标并保留当前视图", async () => {
    render(App);
    await openRepo();
    await press("3");
    await screen.findByRole("tree", { name: "仓库文件" });
    mocks.refreshStatus.mockResolvedValueOnce({ ...snapshot, generation: 5, files: [] });
    await fireEvent.click(screen.getByRole("button", { name: "刷新工作区" }));
    await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
    await tick();
    const back = document.querySelector<HTMLButtonElement>('[data-navigate="back"]')!;
    await fireEvent.click(back);
    await waitFor(() => expect(document.body.textContent).toContain("已跳过不再可用的浏览位置"));
    expect(document.querySelector('[data-view-scope="files"][data-active="true"]')).toBeTruthy();
    expect(back.disabled).toBe(true);
  });

  it("从筛选结果跳到父提交后按 OID 恢复阅读位置，改写后不选中替代提交", async () => {
    const child = { ...commits[0], parents: [commits[1].oid] };
    const parent = commits[1];
    const other = commits[2];
    let rewritten = false;
    mocks.historyPage.mockImplementation(async (_repo, query, offset, generation) => ({
      generation, query, offset, pageSize: 100, hasMore: false, state: "ok",
      commits: query ? (rewritten ? [other] : [other, child]) : [child, parent],
    }));
    mocks.commitDetail.mockImplementation(async (_repo, oid) => ({
      generation: 4, commit: oid === child.oid ? child : oid === parent.oid ? parent : other,
      body: "", root: false, merge: false, selectedParent: null, files: [],
    }));
    render(App);
    await openRepo();
    await press("2");
    const query = await screen.findByLabelText("搜索说明或提交哈希", undefined, { timeout: 5000 }) as HTMLInputElement;
    await fireEvent.input(query, { target: { value: "feature" } });
    await screen.findByRole("option", { name: /提交 2/ });
    await fireEvent.click(screen.getByRole("option", { name: /提交 0/ }));
    const list = document.querySelector<HTMLElement>(".history-list")!;
    list.scrollTop = 18;
    await fireEvent.scroll(list);
    await fireEvent.click(await screen.findByRole("button", { name: /跳转到父提交/ }));
    await fireEvent.click(await screen.findByRole("button", { name: "清除筛选并定位" }));
    await screen.findByRole("heading", { name: parent.summary });
    const step = (direction: string) => fireEvent.click(document.querySelector(`[data-navigate="${direction}"]`)!);
    await step("back");
    await waitFor(() => expect(list.scrollTop).toBe(18));
    expect(query.value).toBe("feature");
    expect(screen.getByRole("option", { name: /提交 0/ }).getAttribute("aria-selected")).toBe("true");
    await step("forward");
    await screen.findByRole("heading", { name: parent.summary });
    rewritten = true;
    await step("back");
    await waitFor(() => expect(document.body.textContent).toContain("原提交在当前历史中不可见"));
    expect(query.value).toBe("feature");
    expect(list.querySelector('[aria-selected="true"]')).toBeNull();
  });

  it("逐行追溯经视图切换后仍能按原路径返回，关闭面板不会重复进入改动", async () => {
    mocks.blameView.mockResolvedValue({ generation: 4, text: [], blame: null });
    render(App);
    await openRepo();
    await fireEvent.keyDown(window, { key: "b", altKey: true });
    await screen.findByLabelText("src/App.svelte 的逐行追溯");
    await fireEvent.click(document.querySelector('.workbench-view[data-active="true"] [data-view="history"]')!);
    await screen.findByLabelText("搜索说明或提交哈希", undefined, { timeout: 5000 });
    const back = document.querySelector<HTMLButtonElement>('[data-navigate="back"]')!;
    await fireEvent.click(back);
    const pane = await screen.findByLabelText("src/App.svelte 的逐行追溯");
    await fireEvent.keyDown(pane, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".blame-pane")).toBeNull());
    expect(back.disabled).toBe(true);
    await fireEvent.click(document.querySelector('[data-navigate="forward"]')!);
    await screen.findByLabelText("src/App.svelte 的逐行追溯");
  });

  it("普通进入历史保留上次筛选与阅读位置，显式文件历史才换条件", async () => {
    render(App);
    await openRepo();
    const nav = () => document.querySelector<HTMLElement>('.workbench-view[data-active="true"] nav[aria-label="视图"]')!;
    await fireEvent.click(within(nav()).getByRole("button", { name: "提交历史" }));
    // 历史面板是懒加载模块：整文件并发运行、机器较忙时首次加载可能超过 findBy 默认的 1 秒。
    const search = await screen.findByLabelText("搜索说明或提交哈希", undefined, { timeout: 5000 });
    await fireEvent.input(search, { target: { value: "abc" } });
    await waitFor(() => expect(mocks.historyPage.mock.calls.some((call) => call[1] === "abc")).toBe(true));

    // 切到改动再按导航回到历史：筛选还在，不会退回空条件重新读一遍。
    await fireEvent.click(within(nav()).getByRole("button", { name: /^改动/ }));
    const before = mocks.historyPage.mock.calls.length;
    await fireEvent.click(within(nav()).getByRole("button", { name: "提交历史" }));
    await waitFor(() => expect(document.querySelector(".history-list")).toBeTruthy());
    expect((screen.getByLabelText("搜索说明或提交哈希") as HTMLInputElement).value).toBe("abc");
    await tick();
    expect(mocks.historyPage.mock.calls.slice(before).every((call) => call[1] === "abc")).toBe(true);
  });

  it("左栏头部切换视图，隐藏后仍能进入，导航恰好是改动、历史与文件", async () => {
    render(App);
    await openRepo();

    const activeNav = () =>
      document.querySelector<HTMLElement>('.workbench-view[data-active="true"] nav[aria-label="视图"]')!;
    const labelsOf = (nav: HTMLElement) =>
      [...nav.querySelectorAll<HTMLElement>("button")].map((item) => (item.getAttribute("aria-label") ?? "").replace(/\s+\d+$/, ""));
    const current = () => activeNav().querySelector<HTMLElement>('[aria-current="page"]')?.getAttribute("aria-label");

    expect(labelsOf(activeNav())).toEqual(["改动", "提交历史", "文件"]);
    expect(current()).toMatch(/^改动/);
    // 点第二项真的换成历史，而不是只换高亮；历史懒加载期间左栏头部也不消失。
    await fireEvent.click(within(activeNav()).getByRole("button", { name: "提交历史" }));
    expect(current()).toBe("提交历史");
    await waitFor(() => expect(document.querySelector(".history-list")).toBeTruthy());
    expect(current()).toBe("提交历史");

    // 隐藏后条目和名称都还在 DOM，⌘1/⌘2 与命令面板照常切换。
    await press("b");
    expect(document.querySelector<HTMLElement>(".workspace")?.dataset.sidebar).toBe("hidden");
    await press("1");
    await waitFor(() => expect(current()).toMatch(/^改动/));
    await press("2");
    await waitFor(() => expect(current()).toBe("提交历史"));
    expect(labelsOf(activeNav())).toEqual(["改动", "提交历史", "文件"]);
  });

  it("标签视图默认关闭：切换条没有「标签」，⌘5 不切换也不读取标签", async () => {
    render(App);
    await openRepo();
    const current = () =>
      document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view");
    expect(document.querySelector('.view-switcher [data-view="tags"]')).toBeNull();
    await press("5");
    await tick();
    expect(current()).toBe("changes");
    expect(document.querySelector('.workbench-view[data-view-scope="tags"]')).toBeNull();
    expect(mocks.tagState).not.toHaveBeenCalled();
  });

  it("设置里开启后标签紧跟文件：点击后左栏直接列出全部标签，不再需要弹窗；⌘5 同样进入", async () => {
    mocks.getSettings.mockResolvedValue({ ...appSettings, tagsView: true });
    mocks.tagState.mockResolvedValue({
      generation: 4,
      tags: [
        { name: "v1.0.0", targetOid: "a".repeat(40), message: "release", createdAt: 1_700_000_000 },
        { name: "v0.9.0", targetOid: "b".repeat(40), message: "", createdAt: 1_690_000_000 },
      ],
      snapshot,
    });
    mocks.remoteState.mockResolvedValue({ generation: 4, remotes: [], snapshot });
    render(App);
    await openRepo();
    const current = () =>
      document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view");
    expect(document.querySelector('.workbench-view[data-view-scope="tags"]'), "未进入前不挂载、不读取标签").toBeNull();
    expect(mocks.tagState).not.toHaveBeenCalled();

    const nav = document.querySelector<HTMLElement>('.workbench-view[data-active="true"] nav[aria-label="视图"]')!;
    await fireEvent.click(within(nav).getByRole("button", { name: "标签" }));
    await waitFor(() => expect(current()).toBe("tags"));
    const view = document.querySelector<HTMLElement>('.workbench-view[data-view-scope="tags"]')!;
    const list = within(view).getByRole("listbox", { name: "标签" });
    await waitFor(() => expect(within(list).getAllByRole("option").map((row) => row.dataset.tagRow)).toEqual(["v1.0.0", "v0.9.0"]));
    expect(document.querySelector("[data-task-modal]")).toBeNull();

    await press("1");
    await waitFor(() => expect(current()).toBe("changes"));
    await press("5");
    await waitFor(() => expect(current()).toBe("tags"));
    expect(mocks.tagState).toHaveBeenCalledTimes(1);
  });

  it("标签视图批量推送遇到认证时弹出 App 的登录窗，关闭登录窗会经 offerSyncLogin 回调标签视图汇报未推送部分", async () => {
    mocks.getSettings.mockResolvedValue({ ...appSettings, tagsView: true });
    mocks.tagState.mockResolvedValue({
      generation: 4,
      tags: [
        { name: "v1.0.0", targetOid: "a".repeat(40), message: "release", createdAt: 1_700_000_000, annotated: true },
        { name: "v0.9.0", targetOid: "b".repeat(40), message: "", createdAt: 1_690_000_000, annotated: false },
      ],
      snapshot,
    });
    mocks.remoteState.mockResolvedValue({
      generation: 4,
      remotes: [{ name: "origin", fetchUrl: "https://git.example/demo.git", pushUrl: null }],
      snapshot,
    });
    mocks.tagRemoteState.mockResolvedValue([]);
    mocks.compareFiles.mockResolvedValue({ generation: 4, base: null, head: "a".repeat(40), files: [] });
    mocks.pushTag.mockRejectedValue({ code: "auth", message: "需要登录", authTarget: { scheme: "https", host: "git.example" } });
    render(App);
    await openRepo();
    await press("5");
    const view = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.workbench-view[data-view-scope="tags"]');
      if (!found) throw new Error("标签视图未挂载");
      return found;
    });
    const unpushed = () => view.querySelector<HTMLButtonElement>('[data-tag-filter="unpushed"]')!;
    await waitFor(() => expect(unpushed()?.disabled).toBe(false));
    await fireEvent.click(unpushed());
    await fireEvent.click(await within(view).findByRole("button", { name: "推送全部 2 个未推送标签" }));
    await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "推送 2 个标签" }));

    const login = await screen.findByRole("dialog", { name: "登录 git.example" });
    expect(mocks.pushTag).toHaveBeenCalledTimes(1);
    expect(view.querySelector("[data-tag-batch-report]")).toBeNull();
    const remoteChecks = mocks.tagRemoteState.mock.calls.length;
    await fireEvent.click(within(login).getByRole("button", { name: "取消" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "登录 git.example" })).toBeNull());
    await waitFor(() => expect(view.querySelector("[data-tag-batch-report]")?.textContent).toContain("未推送 2 个（v1.0.0、v0.9.0）"));
    expect(view.textContent).not.toContain("登录后将继续推送");
    expect(mocks.pushTag).toHaveBeenCalledTimes(1);
    // 取消后刷新远程状态。
    await waitFor(() => expect(mocks.tagRemoteState.mock.calls.length).toBeGreaterThan(remoteChecks));
  });

  it("三个视图同时保活：⌘3 进入文件视图，隐藏视图 inert，切回改动恢复差异", async () => {
    render(App);
    await openRepo();
    const view = () =>
      document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view");
    expect(view()).toBe("changes");

    await press("3");
    await waitFor(() => expect(view()).toBe("files"));
    const views = [...document.querySelectorAll<HTMLElement>(".workbench-view")];
    expect(views, "三个视图都在 DOM 里，切换不重挂").toHaveLength(3);
    expect(views.filter((item) => item.getAttribute("aria-hidden") === "true")).toHaveLength(2);
    expect(views.find((item) => item.dataset.active === "true")?.hasAttribute("inert")).toBe(false);
    await waitFor(() => expect(mocks.repositoryDirectory).toHaveBeenCalled());

    // ⌘F 落在当前视图的搜索框：文件视图是树过滤，不是改动的文件搜索。
    await press("f");
    await tick();
    expect(document.activeElement?.id).toBe("files-search");

    mocks.loadDiff.mockClear();
    await press("1");
    await waitFor(() => expect(view()).toBe("changes"));
    await waitFor(() => expect(mocks.loadDiff).toHaveBeenCalled());
  });

  it("隐藏的页面不继续读取，回到页面才读取最新状态", async () => {
    mocks.historyPage.mockImplementation(async (_repo, query, offset, generation) => ({ generation, query, offset, pageSize: 100, hasMore: false, state: "ok", commits }));
    mocks.commitDetail.mockImplementation(async (_repo, _oid, _parent, generation) => ({ generation, commit: commits[0], body: "", root: false, merge: false, selectedParent: commits[0].parents[0], files: [{ path: "sample.txt", originalPath: null, status: "modified" }] }));
    mocks.commitFileDiff.mockImplementation(async (_repo, _oid, _parent, path, generation) => ({ ...diffFor(path, false), generation }));
    render(App);
    await openRepo();
    await press("2");
    await waitFor(() => expect(mocks.commitFileDiff).toHaveBeenCalled());
    mocks.loadDiff.mockClear();
    mocks.refreshStatus.mockResolvedValue({ ...snapshot, generation: 5 });
    const changed = mocks.listenEvent.mock.calls.find(([name]) => name === "repo-changed")![1];
    changed({ path: repoPath, generation: 5, degraded: false });
    await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
    await tick();
    expect(mocks.loadDiff, "历史页显示时不读取隐藏的改动差异").not.toHaveBeenCalled();
    await press("1");
    await waitFor(() => expect(mocks.loadDiff).toHaveBeenCalled());
    await tick();
    mocks.historyPage.mockClear();
    mocks.commitDetail.mockClear();
    mocks.commitFileDiff.mockClear();
    mocks.refreshStatus.mockResolvedValue({ ...snapshot, generation: 6 });
    changed({ path: repoPath, generation: 6, degraded: false });
    await tick();
    await tick();
    expect(mocks.historyPage).not.toHaveBeenCalled();
    expect(mocks.commitDetail).not.toHaveBeenCalled();
    expect(mocks.commitFileDiff).not.toHaveBeenCalled();
    await press("2");
    await waitFor(() => expect(mocks.historyPage).toHaveBeenCalled());
    expect(mocks.historyPage.mock.calls.at(-1)?.[3]).toBe(6);
  });

  it("临时保存一次点击可达，只打开任务，不切换主视图", async () => {
    render(App);
    await openRepo();
    const view = () => document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view");
    expect(view()).toBe("changes");
    await fireEvent.click(screen.getByRole("button", { name: "临时保存" }));
    await waitFor(() => expect(document.querySelector('[data-panel="stash"]')).toBeTruthy());
    expect(view()).toBe("changes");
  });

  it("ADR-4 #7：临时保存图标只在改动视图头部，历史与文件视图不重复；命令面板仍能打开临时保存", async () => {
    render(App);
    await openRepo();
    const activeStash = () => document.querySelector('.workbench-view[data-active="true"] [data-pane-stash]');
    expect(activeStash(), "改动视图头部保留临时保存").toBeTruthy();
    expect(document.querySelectorAll("[data-pane-stash]")).toHaveLength(1);
    expect(document.querySelector('.workbench-view[data-view-scope="changes"] [data-pane-stash]')).toBeTruthy();

    await press("2");
    await waitFor(() => expect(document.querySelector(".history-list")).toBeTruthy());
    expect(activeStash(), "历史视图头部没有临时保存").toBeNull();
    await press("3");
    await waitFor(() => expect(document.querySelector('.workbench-view[data-active="true"]')?.getAttribute("data-view-scope")).toBe("files"));
    expect(activeStash(), "文件视图头部没有临时保存").toBeNull();

    const palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /^临时保存/ }));
    await waitFor(() => expect(document.querySelector('[data-panel="stash"]')).toBeTruthy());
  });

  // 三视图同时保活，离开的视图会被设成 inert：⌘1/2/3 或点视图切换时焦点原本停在离开视图的
  // paneHead，必须接住到新激活视图的「当前视图」切换按钮，不能掉到页面根部（R4 焦点不丢到根部）。
  it("键盘切换视图后焦点落到新视图的切换按钮，不掉到页面根部（R4）", async () => {
    render(App);
    await openRepo();
    const currentNav = () =>
      document.querySelector<HTMLElement>('.workbench-view[data-active="true"] nav[aria-label="视图"] [aria-current="page"]');
    const activeView = () => currentNav()?.getAttribute("data-view");
    expect(activeView()).toBe("changes");

    // 焦点先停在离开视图（改动）的视图切换按钮上，模拟用户正操作视图切换。
    const changesNavButton = document.querySelector<HTMLElement>(
      '.workbench-view[data-view-scope="changes"] nav[aria-label="视图"] [aria-current="page"]',
    )!;
    changesNavButton.focus();
    expect(document.activeElement).toBe(changesNavButton);

    // ⌘3 切到文件视图：改动视图变 inert，焦点被接到文件视图的「文件」切换按钮，而不是 body。
    await press("3");
    await waitFor(() => expect(activeView()).toBe("files"));
    await waitFor(() => expect(document.activeElement).toBe(currentNav()));
    expect(document.activeElement, "焦点没有掉到页面根部").not.toBe(document.body);
    expect(
      document.activeElement?.closest('.workbench-view[data-active="true"]'),
      "落点在当前激活视图内，而不是被 inert 的旧视图",
    ).toBeTruthy();

    // ⌘2 再切到历史视图，焦点同样接到历史视图的切换按钮。
    await press("2");
    await waitFor(() => expect(activeView()).toBe("history"));
    await waitFor(() => expect(document.activeElement).toBe(currentNav()));
    expect(document.activeElement).not.toBe(document.body);
  });

  it("合并提示：无合并不显示，有冲突显示数量，冲突解决但未完成时仍在，点击进入合并，两个视图都有", async () => {
    const banner = () => document.querySelector<HTMLElement>('.workbench-view[data-active="true"] [data-merge-banner]');
    render(App);
    await openRepo();
    expect(banner(), "没有合并时不占位").toBeNull();

    // 冲突：快照里有未合并文件。
    const conflicted = { ...changes[0], unmerged: true };
    mocks.mergeSession.mockResolvedValue(mergeSessionWith("merge"));
    mocks.refreshStatus.mockResolvedValue({ ...snapshot, files: [conflicted, ...changes.slice(1)] });
    await press("r");
    await waitFor(() => expect(banner()?.textContent).toContain("1 个冲突待处理"));
    expect(banner()?.getAttribute("aria-label")).toContain("合并进行中");

    // 冲突全部解决：计数归零，但合并还没完成。
    mocks.refreshStatus.mockResolvedValue({ ...snapshot, files: changes });
    await press("r");
    await waitFor(() => expect(banner()?.textContent).toContain("可以完成合并"));

    await press("2");
    await waitFor(() => expect(document.querySelector(".history-list")).toBeTruthy());
    expect(banner()?.textContent, "历史视图同样显示").toContain("可以完成合并");
    await fireEvent.click(banner()!);
    await waitFor(() => expect(document.querySelector('[data-panel="merge"], .merge-panel')).toBeTruthy());
  });

  it("合并提示旁的「中止」打开合并并直接弹出中止确认，未确认不写入", async () => {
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
  });

  it("左栏隐藏时状态栏接替合并提示，可点击进入，左栏显示时不重复", async () => {
    mocks.mergeSession.mockResolvedValue(mergeSessionWith("merge"));
    render(App);
    await openRepo();
    const status = () => document.querySelector<HTMLElement>("[data-merge-status]");
    const banner = () => document.querySelector<HTMLElement>('.workbench-view[data-active="true"] [data-merge-banner]');
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(status(), "左栏显示时只有左栏一处").toBeNull();

    await press("b");
    expect(status()?.tagName).toBe("BUTTON");
    expect(status()?.textContent, "文案与左栏一致").toContain(banner()!.textContent!.trim());
    expect(status()?.getAttribute("aria-label")).toBe(banner()?.getAttribute("aria-label"));
    await fireEvent.click(status()!);
    await waitFor(() => expect(document.querySelector('[data-panel="merge"], .merge-panel')).toBeTruthy());
  });

  it("没有合并时左栏隐藏，状态栏也没有提示", async () => {
    render(App);
    await openRepo();
    await press("b");
    expect(document.querySelector("[data-merge-status]")).toBeNull();
  });

  it("探测返回 stale 时保留合并提示，其他失败才收起", async () => {
    mocks.mergeSession.mockResolvedValue(mergeSessionWith("merge"));
    render(App);
    await openRepo();
    const banner = () => document.querySelector('.workbench-view[data-active="true"] [data-merge-banner]');
    await waitFor(() => expect(banner()).toBeTruthy());

    const calls = mocks.mergeSession.mock.calls.length;
    mocks.mergeSession.mockRejectedValue({ code: "stale", message: "状态已变化", generation: 9 });
    await press("r");
    await waitFor(() => expect(mocks.mergeSession.mock.calls.length).toBe(calls + 1));
    await tick();
    await tick();
    expect(banner(), "stale 不代表合并结束").toBeTruthy();

    mocks.mergeSession.mockRejectedValue({ code: "merge_failed", message: "读取失败" });
    await press("r");
    await waitFor(() => expect(banner()).toBeNull());
  });

  it("较早的探测晚到达时不盖掉新结果", async () => {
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
    await tick();
    expect(banner()).toBeNull();
  });

  it("合并在外部完成后，下一次刷新收起提示", async () => {
    mocks.mergeSession.mockResolvedValue(mergeSessionWith("merge"));
    render(App);
    await openRepo();
    const banner = () => document.querySelector('.workbench-view[data-active="true"] [data-merge-banner]');
    await waitFor(() => expect(banner()).toBeTruthy());
    mocks.mergeSession.mockResolvedValue(mergeSessionWith("none"));
    await press("r");
    await waitFor(() => expect(banner()).toBeNull());
  });

  it("命令面板按 R11 的 id 清单逐项列出动作，草稿为空时两项提交都带原因", async () => {
    // 注册表一侧：原 27 条都在且顺序稳定（仓库切换插在仓库组的末尾），后加的视图命令跟在文件切换后面。
    const ids = paletteItems(commandState()).map((item) => item.id);
    expect(ids.filter((id) => !ADDED_COMMAND_IDS.includes(id))).toEqual(R11_ACTIONS.map((action) => action.id));
    expect(ids.filter((id) => ADDED_COMMAND_IDS.includes(id))).toEqual(ADDED_COMMAND_IDS);

    // 暂存区非空、草稿为空：这是「面板里看起来能点、按钮却是灰的」最容易分叉的时刻。
    render(App);
    await openRepo();
    const palette = await openPalette();
    const options = within(palette).getAllByRole("option");
    expect(options, "面板条目与注册表动作一一对应").toHaveLength(ids.length);
    const titles = options.map((option) => option.firstElementChild?.textContent?.trim());
    const stable = titles.filter((title) => !ADDED_COMMAND_TITLES.includes(title ?? ""));
    expect(stable).toEqual(["本次提交范围", ...R11_ACTIONS.map((action) => action.title).filter((item) => item !== "本次提交范围")]);
    expect(titles, "同组命令连续，文件切换紧跟两个视图").toEqual(expect.arrayContaining(ADDED_COMMAND_TITLES));
    // 四个视图与快捷键同序（改动、提交历史、文件、审查），审查的两个完成动作紧随其后，文件切换再跟着它们。
    expect(titles.indexOf("提交历史")).toBe(titles.indexOf("改动") + 1);
    expect(titles.indexOf("文件")).toBe(titles.indexOf("提交历史") + 1);
    expect(titles.indexOf("审查")).toBe(titles.indexOf("文件") + 1);
    expect(titles.indexOf("标签")).toBe(titles.indexOf("审查") + 1);
    expect(titles.indexOf("送回意见")).toBe(titles.indexOf("标签") + 1);
    expect(titles.indexOf("返回 Cliora")).toBe(titles.indexOf("标签") + 2);
    expect(titles.indexOf("上一个文件")).toBe(titles.indexOf("返回 Cliora") + 1);
    expect(titles.indexOf("下一个文件")).toBe(titles.indexOf("返回 Cliora") + 2);

    // 不可用的条目必须就地给出原因，不允许静默失败。
    for (const option of options) {
      if (option.getAttribute("aria-disabled") === "true") {
        expect(option.querySelector(".palette-reason")?.textContent?.trim(), option.textContent ?? "").toBeTruthy();
      }
    }

    const local = within(palette).getByRole("option", { name: /提交到本地/ });
    const push = within(palette).getByRole("option", { name: /提交并推送/ });
    for (const option of [local, push]) {
      expect(option.getAttribute("aria-disabled")).toBe("true");
      expect(option.textContent).toContain("填写提交说明后即可提交");
    }
    await fireEvent.click(local);
    expect(mocks.commitChanges, "不可用的条目点了也不提交").not.toHaveBeenCalled();
    expect(palette.isConnected, "点了不可用条目，面板留在原地").toBe(true);

    // 填好说明后两处一起恢复：不可用不是写死的。
    await fireEvent.keyDown(palette, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull());
    await fireEvent.input(document.querySelector<HTMLTextAreaElement>(".composer textarea")!, {
      target: { value: "补齐外壳断言" },
    });
    const reopened = await openPalette();
    expect(within(reopened).getByRole("option", { name: /提交到本地/ }).getAttribute("aria-disabled")).toBe("false");
    expect(within(reopened).getByRole("option", { name: /提交并推送/ }).getAttribute("aria-disabled")).toBe("false");
  });

  it("R16：在历史视图经命令面板提交并推送、推送失败时仍有一条可见通知，回到改动后只留提交区一处", async () => {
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
    await fireEvent.input(document.querySelector<HTMLTextAreaElement>(".composer textarea")!, {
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
  });

  it("R16：批量暂存的撤销不动原先已部分暂存的文件，只取消这次才暂存的文件", async () => {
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

  it("主题三态：跟随系统解析成 light/dark 而不是 system，并随系统设置变化", async () => {
    const system = stubSystemDark(false);
    render(App);

    // 默认深色来自已保存的选择。
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));

    // 第三态：选择跟随系统后，documentElement 上只能出现解析结果。
    let palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /跟随系统外观/ }));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
    expect(mocks.setTheme, "第三态同样被写回设置").toHaveBeenCalledWith("system");

    // 系统切到深色偏好：解析结果跟着变，仍然不是 "system"。
    system.set(true);
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));

    // 另外两态各自落到具体值，三态不是只有一个能用的选项。
    palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /浅色外观/ }));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
    expect(mocks.setTheme).toHaveBeenLastCalledWith("light");

    palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /深色外观/ }));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    expect(mocks.setTheme).toHaveBeenLastCalledWith("dark");
  });

  it("读与写分开：只读期间说「正在读取」，写操作期间才说「正在写入」", () => {
    const reading = paletteItems(commandState({ writeLocked: true, writing: false, reading: true }));
    const writing = paletteItems(commandState({ writeLocked: true, writing: true, reading: false }));
    const reasonOf = (items: ReturnType<typeof paletteItems>, id: string) =>
      items.find((item) => item.id === id)?.reason;

    // 同步与刷新在只读期间只是「等读取结束」，不是被写入挡住。
    for (const id of ["sync.fetch", "sync.pull", "sync.push", "view.refresh", "repo.add", "commit.local"]) {
      expect(reasonOf(reading, id), `${id} 在只读期间的原因`).toBe("正在读取，稍后再试");
      expect(reasonOf(writing, id), `${id} 在写操作期间的原因`).toBe("正在写入，稍后再试");
    }

    // 切换仓库只听「有没有任意操作在飞行中」：只读整仓库仍可切换（外壳会取消上一次读取），
    // 差异续读与写操作都被拒，原因按写/读分开说（R11）。
    const switchId = `${REPO_SWITCH_PREFIX}${repoPath}`;
    const diffReading = paletteItems(commandState({ writeLocked: true, writing: false, reading: true, switchingBlocked: true }));
    const writingState = paletteItems(commandState({ writeLocked: true, writing: true, reading: false, switchingBlocked: true }));
    expect(reading.find((item) => item.id === switchId)?.enabled, "只读整仓库不锁切换").toBe(true);
    expect(diffReading.find((item) => item.id === switchId)?.enabled, "差异续读期间不能切仓库").toBe(false);
    expect(reasonOf(diffReading, switchId)).toBe("正在读取，稍后再试");
    expect(writingState.find((item) => item.id === switchId)?.enabled).toBe(false);
    expect(reasonOf(writingState, switchId)).toBe("正在写入，稍后再试");
  });

  it("断网时远程操作卡住不挡切换：弹层先说明，切换会先停下远程命令再打开目标仓库", async () => {
    let fail!: (error: unknown) => void;
    mocks.pullFastForward.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    mocks.cancelRemote.mockImplementation(async () => { fail({ code: "cancelled", generation: 4, message: "已取消远程操作。" }); });
    useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: "C:/work/other", openedAtMs: 2 }]);
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^拉取/ }));
    await waitFor(() => expect(mocks.pullFastForward).toHaveBeenCalledTimes(1));
    const before = mocks.openRepository.mock.calls.length;
    await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
    const popover = await screen.findByRole("dialog", { name: "切换仓库" });
    expect(popover.querySelector("[data-switch-note]")?.textContent).toContain("先停止它");
    const other = within(popover).getByRole("option", { name: /other/ });
    expect(other.getAttribute("aria-disabled"), "远程操作只是在等网络，不挡切换").toBeNull();
    await fireEvent.click(other);
    await waitFor(() => expect(mocks.cancelRemote).toHaveBeenCalledWith(repoPath));
    await waitFor(() => expect(mocks.openRepository.mock.calls.length).toBeGreaterThan(before));
    expect(mocks.openRepository.mock.calls.at(-1)?.[0]).toBe("C:/work/other");
  });

  it.each(["旧分页", "旧错误", "快照变化", "位置不连续", "正确分页"])("主差异续读保护同路径的新上下文（%s）", async (scenario) => {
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
  });

  it("差异续读期间三个入口对切换仓库的结论一致，拖入目录会说明原因而不是静默失败（R11）", async () => {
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
    const trigger = screen.getByRole("button", { name: "当前仓库 demo" });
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
  });

  it("仓库弹层：搜索路径后回车直接切换，同名仓库显示完整路径", async () => {
    const twin = "D:/archive/2019/demo";
    useRecent([
      { name: "demo", path: repoPath, openedAtMs: 1 },
      { name: "demo", path: twin, openedAtMs: 2 },
      { name: "gateway", path: "C:/work/gateway", openedAtMs: 3 },
    ]);
    render(App);
    await openRepo();
    const trigger = screen.getByRole("button", { name: "当前仓库 demo" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    await fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const popover = await screen.findByRole("dialog", { name: "切换仓库" });
    const search = within(popover).getByRole("combobox") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement, "打开后焦点在搜索框").toBe(search));

    // 同名两条的路径完整显示（不走截断样式），不同名的继续截断。
    expect(popover.querySelectorAll(".repo-path-full bdi")).toHaveLength(2);
    expect([...popover.querySelectorAll(".repo-path-full bdi")].map((node) => node.textContent)).toEqual([repoPath, twin]);
    expect(popover.querySelector(".repo-path bdi")?.textContent).toBe("C:/work/gateway");

    // 默认项跳过当前仓库：不输入也是一次回车换到另一个仓库。
    const activeId = () => document.getElementById(search.getAttribute("aria-activedescendant") ?? "");
    expect(activeId()?.title).toBe(twin);
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeId()?.title).toBe("C:/work/gateway");
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeId()?.title, "方向键循环").toBe(repoPath);

    await fireEvent.input(search, { target: { value: "archive" } });
    await waitFor(() => expect(within(popover).getAllByRole("option")).toHaveLength(1));
    await fireEvent.input(search, { target: { value: "没有这个仓库" } });
    await waitFor(() => expect(popover.textContent).toContain("没有符合当前搜索与筛选的工作区"));
    await fireEvent.keyDown(search, { key: "Enter" });
    expect(mocks.openRepository, "没有结果时回车什么都不做").toHaveBeenCalledTimes(1);

    await fireEvent.input(search, { target: { value: "archive" } });
    await waitFor(() => expect(within(popover).getAllByRole("option")).toHaveLength(1));
    // 输入法选词时的回车不算确认。
    await fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(mocks.openRepository).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(mocks.openRepository).toHaveBeenLastCalledWith(twin, expect.any(Number)));
    expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("仓库弹层：点外面关闭，选当前仓库只收起，底部是打开、克隆、新建", async () => {
    render(App);
    await openRepo();
    const trigger = screen.getByRole("button", { name: "当前仓库 demo" });
    const open = async () => {
      await fireEvent.click(trigger);
      return screen.findByRole("dialog", { name: "切换仓库" });
    };

    await open();
    await fireEvent.mouseDown(document.querySelector(".statusbar")!);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());

    // 再点触发按钮是收起，而不是先被「点外面」关掉又重新打开。
    await open();
    await fireEvent.mouseDown(trigger);
    await fireEvent.click(trigger);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());

    const calls = mocks.openRepository.mock.calls.length;
    let popover = await open();
    await fireEvent.click(within(popover).getByRole("option", { name: /demo/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());
    expect(mocks.openRepository, "当前仓库不重新读取").toHaveBeenCalledTimes(calls);

    popover = await open();
    await fireEvent.click(within(popover).getByRole("button", { name: "打开本地仓库" }));
    await waitFor(() => expect(mocks.pickDirectory).toHaveBeenCalledWith("添加已有仓库"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());

    popover = await open();
    await fireEvent.click(within(popover).getByRole("button", { name: "新建仓库" }));
    await waitFor(() => expect(mocks.pickDirectory).toHaveBeenCalledWith("选择要新建仓库的目录"));

    popover = await open();
    await fireEvent.click(within(popover).getByRole("button", { name: "克隆远程仓库" }));
    await screen.findByRole("dialog", { name: "克隆仓库" });
  });

  it("仓库弹层：Tab 在搜索框与底部动作之间循环，写入期间底部动作禁用并说明原因", async () => {
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
    const popover = await screen.findByRole("dialog", { name: "切换仓库" });
    const search = within(popover).getByRole("combobox");
    const add = within(popover).getByRole("button", { name: "打开本地仓库" });
    const create = within(popover).getByRole("button", { name: "新建仓库" });
    await waitFor(() => expect(document.activeElement).toBe(search));
    // 筛选按钮参与 Tab 序（键盘可切筛选），行内按钮仍然不进。
    await fireEvent.keyDown(search, { key: "Tab" });
    expect(document.activeElement).toBe(within(popover).getByRole("button", { name: "管理项目" }));
    await fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(document.activeElement).toBe(within(popover).getByRole("button", { name: "全部" }));
    // 计数为 0 的筛选不显示：只有一个干净仓库时只剩「全部」。
    await fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(document.activeElement, "行内按钮不进 Tab 序").toBe(add);
    await fireEvent.keyDown(add, { key: "ArrowDown" });
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(create);
    // 本机仓库多一个「新建工作区」，排在最后。
    const worktree = within(popover).getByRole("button", { name: "新建工作区" });
    await fireEvent.keyDown(create, { key: "ArrowDown" });
    expect(document.activeElement).toBe(worktree);
    await fireEvent.keyDown(worktree, { key: "Tab" });
    expect(document.activeElement, "到底后回到搜索框").toBe(search);
    await fireEvent.keyDown(search, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(worktree);

    let finish!: (value: StatusSnapshot) => void;
    mocks.fetchRemote.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await fireEvent.keyDown(worktree, { key: "Escape" });
    await fireEvent.click(screen.getByRole("button", { name: /^获取更新/ }));
    await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
    const busy = await screen.findByRole("dialog", { name: "切换仓库" });
    const blocked = within(busy).getByRole("button", { name: "打开本地仓库" }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    expect(blocked.title).toBe("正在写入，稍后再试");
    expect((within(busy).getByRole("button", { name: "新建工作区" }) as HTMLButtonElement).disabled).toBe(true);
    finish(snapshot);
    await waitFor(() => expect(blocked.disabled).toBe(false));
  });

  it("新建工作区：仓库弹层与命令面板都直接打开新建表单并选中「放到新工作区」", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
    const popover = await screen.findByRole("dialog", { name: "切换仓库" });
    await fireEvent.click(within(popover).getByRole("button", { name: "新建工作区" }));
    const toggle = (await screen.findByRole("checkbox", { name: "放到新工作区" })) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(screen.getByLabelText("工作区位置")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("新建分支")));

    // 普通「新建分支」仍然默认不放进新工作区。
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "放到新工作区" })).toBeNull());
    await fireEvent.click(await screen.findByRole("button", { name: "新建分支" }));
    expect((screen.getByRole("checkbox", { name: "放到新工作区" }) as HTMLInputElement).checked).toBe(false);
  });

  it("分支弹层：搜索后切换，只调一次切换并用返回的状态刷新标题栏", async () => {
    const switched = { ...snapshot, generation: 5, branch: { ...branch, name: "develop" } };
    mocks.branchState.mockResolvedValue(branchFixture());
    mocks.switchBranch.mockResolvedValue({ generation: 5, branches: [], snapshot: switched });
    render(App);
    await openRepo();
    const trigger = screen.getByRole("button", { name: "当前分支 main" });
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
    expect(screen.getByRole("button", { name: "当前分支 develop" })).toBe(trigger);
    expect(document.activeElement).toBe(trigger);
    await waitFor(() => expect(document.querySelector(".toast.ok .toast-message")?.textContent).toBe("已切换到 develop"));
  });

  it("分支弹层：切换失败时弹层内显示原因，分支和文件列表都不变，重试能成功", async () => {
    const message = "此操作会覆盖未提交的修改，已停止。这些修改仍留在工作区。请先提交，或先临时保存，然后再继续。";
    mocks.branchState.mockResolvedValue(branchFixture());
    mocks.switchBranch.mockRejectedValueOnce({ code: "switch_failed", message, generation: 4 });
    render(App);
    await openRepo();
    const fileRows = document.querySelectorAll(".file-row").length;
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    const popover = await screen.findByRole("dialog", { name: "切换分支" });
    await waitFor(() => expect(within(popover).getAllByRole("option").length).toBe(3));
    await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));

    const alert = await within(popover).findByRole("alert");
    expect(alert.textContent, "原因完整出现在弹层内").toContain(message);
    expect(screen.getByRole("dialog", { name: "切换分支" }), "失败后弹层留着").toBe(popover);
    expect(screen.getByRole("button", { name: "当前分支 main" })).toBeTruthy();
    expect(document.querySelectorAll(".file-row")).toHaveLength(fileRows);
    await waitFor(() => expect(within(popover).getByRole("option", { name: /^develop/ }).getAttribute("aria-disabled")).toBeNull());

    mocks.switchBranch.mockResolvedValueOnce({ generation: 5, branches: [], snapshot: { ...snapshot, branch: { ...branch, name: "develop" } } });
    await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换分支" })).toBeNull());
    expect(mocks.switchBranch).toHaveBeenCalledTimes(2);
  });

  it("分支弹层：切换进行中和差异续读时条目置灰并说明原因，其他工作区的分支不能切", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    let finish!: (value: StatusSnapshot) => void;
    mocks.fetchRemote.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^获取更新/ }));

    // 写入中分支按钮仍可打开：弹层顶部说明一次原因，条目置灰并在提示里带上原因，而不是一个灰按钮。
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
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
  });

  it("分支弹层：列表过期时跟上 generation 重读一次，读取失败在弹层内说明", async () => {
    mocks.branchState.mockRejectedValueOnce({ code: "stale", message: "过期", generation: 9 }).mockResolvedValueOnce(branchFixture());
    render(App);
    await openRepo();
    const trigger = screen.getByRole("button", { name: "当前分支 main" });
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
  });

  it("分支弹层：切换在途时再回车不会重复提交，收起换别的弹层后成功也不抢焦点", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    let finish!: (value: unknown) => void;
    mocks.switchBranch.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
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
    await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
    const repoPopover = await screen.findByRole("dialog", { name: "切换仓库" });
    const repoSearch = within(repoPopover).getByRole("combobox");
    await waitFor(() => expect(document.activeElement).toBe(repoSearch));

    finish({ generation: 5, branches: [], snapshot: { ...snapshot, generation: 5, branch: { ...branch, name: "develop" } } });
    await screen.findByRole("button", { name: "当前分支 develop" });
    await tick();
    expect(screen.getByRole("dialog", { name: "切换仓库" }), "别的弹层不被关掉").toBe(repoPopover);
    expect(document.activeElement, "焦点留在别的弹层").toBe(repoSearch);
  });

  it("分支弹层：差异续读期间条目置灰并说明原因，结算后恢复", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    let hold: ((value: DiffResponse) => void) | null = null;
    mocks.loadDiff.mockImplementation(
      async (_repo: string, path: string, staged: boolean, _generation: number, _request: number, _original: string | null, offset: number) => {
        const base = diffFor(path, staged);
        if (offset === 0) return { ...base, lines: base.lines.slice(0, 3), hunks: [{ ...base.hunks[0], lineCount: 3 }], totalLines: 12 };
        return new Promise<DiffResponse>((resolve) => { hold = resolve; });
      },
    );
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "继续加载" }));
    await waitFor(() => expect(hold).not.toBeNull());
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    const popover = await screen.findByRole("dialog", { name: "切换分支" });
    const develop = await within(popover).findByRole("option", { name: /^develop/ });
    expect(develop.getAttribute("aria-disabled")).toBe("true");
    expect(develop.getAttribute("title")).toBe("正在读取，稍后再试");
    expect(within(popover).getByRole("status").textContent).toContain("正在读取，稍后再试");
    await fireEvent.click(develop);
    await fireEvent.keyDown(within(popover).getByRole("combobox"), { key: "Enter" });
    expect(mocks.switchBranch).not.toHaveBeenCalled();

    (hold as unknown as (value: DiffResponse) => void)(diffFor("src/App.svelte", false));
    await waitFor(() => expect(develop.getAttribute("aria-disabled")).toBeNull());
  });

  it("分支弹层：切换返回 stale 时弹层内说明原因，跟上 generation 刷新，重试用新 generation", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    mocks.switchBranch.mockRejectedValueOnce({ code: "stale", message: "仓库状态已变化，请重试。", generation: 7 });
    render(App);
    await openRepo();
    const refreshes = mocks.refreshStatus.mock.calls.length;
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    const popover = await screen.findByRole("dialog", { name: "切换分支" });
    await waitFor(() => expect(within(popover).getAllByRole("option").length).toBe(3));
    await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));
    expect((await within(popover).findByRole("alert")).textContent).toContain("仓库状态已变化，请重试。");
    expect(screen.getByRole("button", { name: "当前分支 main" }), "分支没变").toBeTruthy();
    await waitFor(() => expect(mocks.refreshStatus.mock.calls.length).toBeGreaterThan(refreshes));
    expect(mocks.refreshStatus.mock.calls.at(-1)?.[1], "外壳跟上了 generation").toBe(7);

    mocks.refreshStatus.mockResolvedValue({ ...snapshot, generation: 7 });
    await waitFor(() => expect(within(popover).getByRole("option", { name: /^develop/ }).getAttribute("aria-disabled")).toBeNull());
    mocks.switchBranch.mockResolvedValueOnce({ generation: 8, branches: [], snapshot: { ...snapshot, generation: 8, branch: { ...branch, name: "develop" } } });
    await fireEvent.click(within(popover).getByRole("option", { name: /^develop/ }));
    await waitFor(() => expect(mocks.switchBranch).toHaveBeenLastCalledWith(repoPath, "develop", 7, expect.any(Number)));
  });

  it("写锁中进入分支管理和远程：显示读取中，不下假结论，锁释放后读到真实列表", async () => {
    let finish!: (value: StatusSnapshot) => void;
    const hold = () => { mocks.fetchRemote.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })); };
    mocks.branchState.mockResolvedValue(branchFixture());
    mocks.remoteState.mockResolvedValue({
      generation: 4,
      remotes: [{ name: "origin", fetchUrl: "https://example.com/demo.git", pushUrl: null }],
      snapshot,
    });
    render(App);
    await openRepo();
    const fetchBtn = screen.getByRole("button", { name: /^获取更新/ });
    const moreSync = screen.getByRole("button", { name: /^更多同步/ });
    const startFetch = async () => {
      hold();
      await fireEvent.click(fetchBtn);
      await waitFor(() => expect(fetchBtn.classList.contains("busy")).toBe(true));
    };

    await startFetch();
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    const popover = await screen.findByRole("dialog", { name: "切换分支" });
    await fireEvent.click(within(popover).getByRole("button", { name: "管理分支与标签" }));
    const manager = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-task-modal="branch"]');
      expect(node).toBeTruthy();
      return node!;
    });
    expect(manager.querySelector("[data-branch-loading]"), "锁定中是读取态").toBeTruthy();
    expect(manager.textContent).not.toContain("没有匹配的分支");
    expect(manager.querySelector("#branch-tab-local .count"), "不显示假的 0").toBeNull();
    finish(snapshot);
    await waitFor(() => expect(manager.querySelector("#branch-tab-local .count")?.textContent).toBe("3"));
    expect(manager.querySelector("[data-branch-loading]")).toBeNull();
    await fireEvent.click(manager.querySelector<HTMLElement>("[aria-label='关闭对话框']")!);
    await waitFor(() => expect(document.querySelector("[data-task-modal]")).toBeNull());

    await startFetch();
    // 锁定期间打开更多同步菜单不会发远程列表读取。
    mocks.remoteState.mockClear();
    await fireEvent.click(moreSync);
    await fireEvent.click(screen.getByRole("menuitem", { name: /^远程/ }));
    const remote = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-task-modal="remote"]');
      expect(node).toBeTruthy();
      return node!;
    });
    expect(remote.querySelector("[data-remote-loading]")).toBeTruthy();
    expect(remote.textContent).not.toContain("还没有远程");
    expect(mocks.remoteState, "锁定中不发读取").not.toHaveBeenCalled();
    finish(snapshot);
    await waitFor(() => expect(remote.textContent).toContain("https://example.com/demo.git"));
    expect(mocks.remoteState).toHaveBeenCalledTimes(1);
    expect(remote.querySelector("[data-remote-loading]")).toBeNull();

    // 关闭后焦点回到更多同步按钮；再打开时重新读取。
    await fireEvent.click(remote.querySelector<HTMLElement>("[aria-label='关闭对话框']")!);
    await waitFor(() => expect(document.activeElement, "Modal 关闭后焦点落在触发按钮").toBe(moreSync));
    await fireEvent.click(moreSync);
    await fireEvent.click(screen.getByRole("menuitem", { name: /^远程/ }));
    await waitFor(() => expect(mocks.remoteState).toHaveBeenCalledTimes(2));
  });

  it("推送到指定远程时播报目标，不误报成正在检查远程", async () => {
    mocks.remoteState.mockResolvedValue({ generation: 4, snapshot, remotes: [
      { name: "origin", fetchUrl: "https://example.com/demo.git", pushUrl: null },
      { name: "mirror", fetchUrl: "https://example.com/mirror.git", pushUrl: null },
    ] });
    let finish: (value: StatusSnapshot) => void = () => {};
    mocks.pushToRemote.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /^推送到 mirror/ }));
    await waitFor(() => expect(mocks.pushToRemote).toHaveBeenCalledWith(repoPath, "mirror", 4, expect.any(Number)));
    expect(screen.getByText("正在推送到 mirror")).toBeTruthy();
    finish(snapshot);
    await waitFor(() => expect(document.querySelector(".toast-message")?.textContent).toBe("已推送到 mirror，没有强行推送，上游保持不变。"));
  });

  it("焦点不在任何控件上时，方向键直接进入当前视图的主列表；文本框与弹层不受影响", async () => {
    render(App);
    const arrow = (target: EventTarget, key = "ArrowDown") => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };
    const blur = () => (document.activeElement as HTMLElement | null)?.blur?.();

    // 起始页：没有焦点时 ↓ 落到第一条最近仓库。
    await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
    blur();
    expect(document.activeElement).toBe(document.body);
    expect(arrow(document.body).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(document.querySelector(".welcome-recent button"));

    await openRepo();
    blur();
    const fileList = screen.getByRole("listbox", { name: "改动文件" });
    const seen: string[] = [];
    fileList.addEventListener("keydown", (event) => seen.push(event.key));
    arrow(document.body);
    expect(document.activeElement, "改动视图的主列表是文件列表").toBe(fileList);
    expect(seen, "同一次按键转交给列表，第一下就能移动选择").toEqual(["ArrowDown"]);

    // 已经有焦点的控件不被抢走；文本框里的方向键仍归光标。
    const draft = document.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    draft.focus();
    expect(arrow(draft).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(draft);

    // 带修饰键的方向键（Alt+↓ 是下一处改动）不走这条路。
    blur();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(document.body);

    // 弹层打开时让位：命令面板里的方向键只移动面板自己的高亮。
    await openPalette();
    arrow(document.body);
    expect(document.activeElement).not.toBe(fileList);
  });

  it("低频入口：分支弹层进入新建、合并和管理，同步菜单进入远程，命令面板的分支与标签仍是管理界面", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    mocks.tagState.mockResolvedValue({ generation: 4, tags: [], snapshot });
    mocks.remoteState.mockResolvedValue({ generation: 4, remotes: [], snapshot });
    render(App);
    await openRepo();
    const trigger = screen.getByRole("button", { name: "当前分支 main" });
    const closeModal = async () => {
      await fireEvent.click(document.querySelector<HTMLElement>("[data-task-modal] [aria-label='关闭对话框']")!);
      await waitFor(() => expect(document.querySelector("[data-task-modal]")).toBeNull());
    };
    const viaPopover = async (name: string, task: string, inspect?: () => void) => {
      await fireEvent.click(trigger);
      const popover = await screen.findByRole("dialog", { name: "切换分支" });
      await fireEvent.click(within(popover).getByRole("button", { name }));
      await waitFor(() => expect(document.querySelector(`[data-task-modal="${task}"]`), name).toBeTruthy());
      expect(screen.queryByRole("dialog", { name: "切换分支" })).toBeNull();
      inspect?.();
      await closeModal();
    };
    const createForm = () => document.querySelector("[data-branch-create]");
    await viaPopover("新建分支", "branch", () => {
      expect(createForm(), "新建入口直接展开表单").toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("新建分支"));
    });
    await viaPopover("合并到当前分支", "merge");
    await viaPopover("管理分支与标签", "branch", () => expect(createForm(), "管理入口的意图不残留").toBeNull());

    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: /^远程/ }));
    await waitFor(() => expect(document.querySelector('[data-task-modal="remote"]')).toBeTruthy());
    await closeModal();

    // 命令面板的「新建分支」与「切换分支」：和标题栏入口落到同一处。
    let branchPalette = await openPalette();
    await fireEvent.click(within(branchPalette).getByRole("option", { name: /^新建分支/ }));
    await waitFor(() => expect(document.querySelector('[data-task-modal="branch"]')).toBeTruthy());
    expect(createForm(), "面板里的新建分支同样直接展开表单").toBeTruthy();
    await closeModal();
    branchPalette = await openPalette();
    // 「切换分支」现在带 ⌘⇧B 提示：可访问名称包含快捷键，按标题前缀匹配。
    await fireEvent.click(within(branchPalette).getByRole("option", { name: /^切换分支/ }));
    expect(await screen.findByRole("dialog", { name: "切换分支" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull();
    await fireEvent.click(trigger);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换分支" })).toBeNull());

    const palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /分支与标签/ }));
    await waitFor(() => expect(document.querySelector('[data-task-modal="branch"]')).toBeTruthy());
    expect(screen.queryByRole("dialog", { name: "切换分支" })).toBeNull();
  });

  it("从提交区审阅完整暂存范围，只读部分暂存文件并保留说明草稿", async () => {
    render(App);
    await openRepo();
    const message = screen.getByRole("textbox", { name: "提交说明草稿" });
    await fireEvent.input(message, { target: { value: "分开提交样式与说明" } });
    mocks.loadDiff.mockClear();
    await fireEvent.click(screen.getByRole("button", { name: /本次提交范围.*2 个/ }));
    const scope = within(await screen.findByRole("dialog", { name: "本次提交范围" }));
    await fireEvent.click(scope.getByRole("button", { name: "审阅已暂存差异" }));
    await scope.findByText("已审阅 0/2");
    await waitFor(() => expect(mocks.loadDiff.mock.calls.some((call) => call[2] === true)).toBe(true));
    expect(mocks.loadDiff.mock.calls.every((call) => call[2] === true)).toBe(true);
    await fireEvent.click(scope.getByRole("button", { name: "返回文件清单" }));
    expect(scope.getByText("src/app.css")).toBeTruthy();
    expect(scope.getByText("README.md")).toBeTruthy();
    await fireEvent.click(scope.getByRole("button", { name: "关闭" }));
    expect((message as HTMLTextAreaElement).value).toBe("分开提交样式与说明");
  });

  it("命令面板打开的任务弹窗：Esc 后焦点回到打开面板前的控件，不落到 body", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    mocks.tagState.mockResolvedValue({ generation: 4, tags: [], snapshot });
    mocks.stashState.mockResolvedValue({
      generation: 4,
      preview: {
        trackedCount: 2,
        untrackedCount: 0,
        ignoredCount: 0,
        trackedPaths: ["src/App.svelte", "src/app.css"],
        untrackedPaths: [],
        ignoredPaths: [],
        includeUntracked: false,
        canSave: true,
        summary: "将保存已跟踪的暂存和未暂存改动 2 个。",
      },
      records: [],
      snapshot,
    });
    render(App);
    await openRepo();
    const origin = document.querySelector<HTMLElement>(".file-list")!;
    origin.focus();
    expect(document.activeElement, "出发点是面板打开前的控件").toBe(origin);

    const entries: [RegExp, string][] = [
      [/^临时保存/, "stash"],
      [/^分支与标签/, "branch"],
      [/^本次提交范围/, "scope"],
      [/^分支合并/, "merge"],
      [/^设置/, "settings"],
    ];
    for (const [name, task] of entries) {
      const palette = await openPalette();
      await fireEvent.click(within(palette).getByRole("option", { name }));
      const modal = await waitFor(() => {
        const node = document.querySelector<HTMLElement>(`[data-task-modal="${task}"]`);
        expect(node, `${task}：面板要打开对应任务弹窗`).toBeTruthy();
        return node!;
      });
      expect(modal.contains(document.activeElement), `${task}：打开后焦点在弹窗内`).toBe(true);
      await fireEvent.keyDown(modal, { key: "Escape" });
      await waitFor(() => expect(document.querySelector("[data-task-modal]")).toBeNull());
      expect(document.activeElement, `${task}：Esc 后不落在 body`).not.toBe(document.body);
      expect(document.activeElement, `${task}：回到打开面板前的控件`).toBe(origin);
      origin.focus();
    }

    // 远程与克隆由 RepoDialogs 自己挂 Modal，不占任务槽位：Esc 之后同样不落 body。
    mocks.remoteState.mockResolvedValue({ generation: 4, remotes: [], snapshot });
    const fromPalette = async (name: RegExp, find: () => HTMLElement | null) => {
      const palette = await openPalette();
      await fireEvent.click(within(palette).getByRole("option", { name }));
      return waitFor(() => {
        const node = find();
        expect(node, `${name}：打开对应弹窗`).toBeTruthy();
        return node!;
      });
    };
    const remoteModal = () => document.querySelector<HTMLElement>('[data-task-modal="remote"]');
    const cloneModal = () => screen.queryByRole("dialog", { name: "克隆仓库" }) as HTMLElement | null;

    for (const [name, find, closed] of [
      [/^远程/, remoteModal, () => document.querySelector('[data-task-modal="remote"]')],
      [/^克隆仓库/, cloneModal, () => screen.queryByRole("dialog", { name: "克隆仓库" })],
    ] as [RegExp, () => HTMLElement | null, () => unknown][]) {
      // 一、面板打开前焦点在控件上：关闭后回到它。
      origin.focus();
      const modal = await fromPalette(name, find);
      expect(modal.contains(document.activeElement), `${name}：打开后焦点在弹窗内`).toBe(true);
      await fireEvent.keyDown(modal, { key: "Escape" });
      await waitFor(() => expect(closed(), `${name}：Esc 关闭弹窗`).toBeNull());
      await waitFor(() => expect(document.activeElement, `${name}：回到打开面板前的控件`).toBe(origin));

      // 二、面板之前焦点在 body（刚进界面就按 ⌘K）：落回主内容区，而不是留在 body。
      // 只靠命令面板自己还焦点时这里会停在 body，所以这一条能单独判别修复是否接上。
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement, `${name}：出发点是 body`).toBe(document.body);
      const second = await fromPalette(name, find);
      await fireEvent.keyDown(second, { key: "Escape" });
      await waitFor(() => expect(closed(), `${name}：第二次 Esc 关闭弹窗`).toBeNull());
      await waitFor(() => expect(document.activeElement, `${name}：焦点不可用时落到主内容区`).toBe(document.querySelector("main.content")));
      expect(document.activeElement, `${name}：后备也不是 body`).not.toBe(document.body);
    }
    origin.focus();

    // 面板打开前焦点不在任何控件（刚进界面就按 ⌘K）：走明确后备，同样不落回 body。
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    const palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /^设置/ }));
    const modal = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-task-modal="settings"]');
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.keyDown(modal, { key: "Escape" });
    await waitFor(() => expect(document.querySelector("[data-task-modal]")).toBeNull());
    expect(document.activeElement, "焦点不可用时落到主内容区").toBe(document.querySelector("main.content"));
    expect(document.activeElement, "后备也不是 body").not.toBe(document.body);
  });

  it("起始页命令面板打开克隆：克隆成功自动关窗后焦点不落在 body", async () => {
    const cloned = { summary: { name: "fresh", path: "/parent/fresh" }, generation: 1, snapshot, draft: "", watchDegraded: false };
    let finish: (value: unknown) => void = () => {};
    mocks.cloneRepository.mockReset();
    mocks.cloneRepository.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    mocks.pickDirectory.mockResolvedValue("/parent");
    render(App);
    await waitFor(() => expect(document.querySelector(".welcome")).toBeTruthy());
    // 起点是起始页，焦点还在 body：面板只能落到主内容区这个明确后备。
    expect(document.activeElement, "起始页没有可回的控件").toBe(document.body);
    const main = document.querySelector<HTMLElement>("main.content")!;

    const palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /^克隆仓库/ }));
    const dialog = await screen.findByRole("dialog", { name: "克隆仓库" });
    await fireEvent.input(within(dialog).getByLabelText("远程地址"), { target: { value: "https://e.com/fresh.git" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: /选择目录/ }));
    const start = within(dialog).getByRole("button", { name: /开始克隆/ });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    await fireEvent.click(start);
    await within(dialog).findByRole("button", { name: "在后台继续" });

    // 窗口还开着时克隆完成：外壳直接打开新仓库并自动关窗，这条收尾不走 onClose。
    finish({ path: "/parent/fresh", opened: cloned });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull());
    expect(screen.getByRole("button", { name: "当前仓库 fresh" }), "新仓库已打开").toBeTruthy();
    await waitFor(() => expect(document.activeElement, "自动关窗后不落 body").not.toBe(document.body));
    expect(document.activeElement, "回到面板打开前定下的落点：主内容区").toBe(main);
  });

  it("Git 不可用：入口可关闭、指向设置运行环境分区，起始页也接上了诊断（R10、R13）", async () => {
    mocks.getSettings.mockResolvedValue({
      theme: "dark",
      panelWidths: { sidebar: 256, files: 360 },
      git: {
        available: false,
        path: null,
        version: null,
        overridden: false,
        belowBaseline: false,
        message: "没有找到 Git",
      },
      recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
      settingsWarning: null,
    });
    render(App);

    // 起始页只有一处提示：通知条在打开仓库后才出现，同一句话不重复（R8、R12）。
    const welcomeEntry = await waitFor(() =>
      within(document.querySelector<HTMLElement>(".welcome")!).getByRole("button", { name: /没有找到 Git/ }),
    );
    expect(document.querySelector(".infobar.error"), "起始页不再叠一条通知").toBeNull();
    expect(document.querySelectorAll(".infobar, .welcome-diagnostic"), "同一句提示只有一处可见").toHaveLength(1);

    // 诊断动作打开设置 modal 的运行环境分区，并把焦点放进去
    welcomeEntry.focus();
    await fireEvent.click(welcomeEntry);
    const modal = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-task-modal="settings"]');
      expect(node, "诊断动作要打开设置 modal").toBeTruthy();
      return node!;
    });
    const runtime = modal.querySelector<HTMLElement>('[data-settings-section="runtime"]');
    expect(runtime, "设置 modal 要有运行环境分区锚点").toBeTruthy();
    expect(runtime!.contains(document.activeElement), "打开后焦点落在运行环境分区").toBe(true);
    expect(within(runtime!).getByRole("list", { name: "Git 诊断" }).textContent, "直接看到问题说明").toContain("没有找到 Git");
    expect(runtime!.querySelector("[data-git-next-step]")?.textContent, "下一步就在当前入口").toContain("安装 Git");
    expect(within(runtime!).getByRole("button", { name: "重新检测" })).toBeTruthy();
    expect(within(runtime!).getByRole("button", { name: "选择 Git" })).toBeTruthy();
    expect(runtime!.querySelector("details")?.open, "Git 缺失时说明默认展开").toBe(true);

    // Esc 关闭后焦点回到触发元素
    await fireEvent.keyDown(modal, { key: "Escape" });
    await waitFor(() => expect(document.querySelector('[data-task-modal="settings"]')).toBeNull());
    expect(document.activeElement, "关闭后焦点回到起始页的诊断入口").toBe(welcomeEntry);

    // 打开仓库后起始页不在了，诊断由通知条承担：一句结论 + 一个可关闭入口，长说明不堆在这里（R12、R13）。
    await openRepo();
    const bar = document.querySelector<HTMLElement>(".infobar.error");
    expect(bar, "打开仓库后要有诊断入口").toBeTruthy();
    expect(bar!.textContent).toContain("没有找到 Git");
    expect(bar!.querySelector("p"), "通知条里不再有说明段落").toBeNull();
    expect(bar!.textContent).not.toContain("git-scm.com");
    await fireEvent.click(within(bar!).getByRole("button", { name: "运行环境诊断" }));
    await waitFor(() => expect(document.querySelector('[data-settings-section="runtime"]')).toBeTruthy());
    await fireEvent.keyDown(document.querySelector('[data-task-modal="settings"]')!, { key: "Escape" });
    await waitFor(() => expect(document.querySelector('[data-task-modal="settings"]')).toBeNull());

    await fireEvent.click(within(bar!).getByRole("button", { name: "关闭 Git 诊断入口" }));
    await waitFor(() => expect(document.querySelector(".infobar.error")).toBeNull());
    expect(screen.queryByRole("button", { name: "关闭 Git 诊断入口" })).toBeNull();

    // 关闭只在「这次缺失」内记住：Git 恢复可用后重新武装，再缺一次通知照样回来。
    mocks.detectGit
      .mockResolvedValueOnce({
        available: true,
        path: "git",
        version: "2.49.0",
        overridden: false,
        belowBaseline: false,
        message: "Git 2.49.0 可用",
      })
      .mockResolvedValueOnce({
        available: false,
        path: null,
        version: null,
        overridden: false,
        belowBaseline: false,
        message: "没有找到 Git",
      });
    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const settings = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-task-modal="settings"]');
      expect(node, "设置 modal 要能从标题栏打开").toBeTruthy();
      return node!;
    });
    // 聚焦单分区模式：从标题栏打开默认在「外观」，点击侧栏「运行环境」切换到诊断分区
    await fireEvent.click(within(settings).getByRole("button", { name: "运行环境" }));
    const redetect = within(settings).getByRole("button", { name: "重新检测" });
    await fireEvent.click(redetect);
    await waitFor(() => expect(mocks.detectGit).toHaveBeenCalledTimes(1));
    expect(document.querySelector(".infobar.error"), "Git 可用时本来就不该有诊断通知").toBeNull();
    await fireEvent.click(redetect);
    await waitFor(() => expect(mocks.detectGit).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(document.querySelector(".infobar.error"), "恢复可用后重新武装，再缺失时通知要回来").toBeTruthy(),
    );
    await fireEvent.keyDown(document.querySelector('[data-task-modal="settings"]')!, { key: "Escape" });
    await waitFor(() => expect(document.querySelector('[data-task-modal="settings"]')).toBeNull());

    // 关掉通知条后回到起始页，入口仍在（R13 不因关闭而消失）。
    await fireEvent.click(screen.getByRole("button", { name: "关闭 Git 诊断入口" }));
    await waitFor(() => expect(document.querySelector(".infobar.error")).toBeNull());
    mocks.forgetRecent.mockResolvedValue([]);
    await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
    await fireEvent.click(await screen.findByRole("button", { name: /^从列表移除/ }));
    await waitFor(() => expect(document.querySelector(".welcome")).toBeTruthy());
    expect(
      within(document.querySelector<HTMLElement>(".welcome")!).getByRole("button", { name: /没有找到 Git/ }),
      "关掉通知条不影响起始页自己的诊断入口",
    ).toBeTruthy();
    expect(document.querySelector(".infobar.error"), "回到起始页也不重复通知条").toBeNull();
  });

  describe("后台克隆完成", () => {
    const clonedRepo = { summary: { name: "fresh", path: "/parent/fresh" }, generation: 1, snapshot, draft: "", watchDegraded: false };

    const dot = () => document.querySelector(".statusbar .sb-dot");

    /** 从仓库弹层开始克隆，窗口仍开着。 */
    async function startClone() {
      let finish: (value: unknown) => void = () => {};
      let fail: (reason: unknown) => void = () => {};
      mocks.cloneRepository.mockReset();
      mocks.cloneRepository.mockReturnValue(new Promise((resolve, reject) => ((finish = resolve), (fail = reject))));
      mocks.pickDirectory.mockResolvedValue("/parent");
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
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

    it("后台克隆仍可查看，取消与完成相遇时保留成功结果并停在原仓库", async () => {
      render(App);
      await openRepo();
      const clone = await startBackgroundClone();
      await fireEvent.click(await screen.findByRole("button", { name: "克隆任务 1" }));
      const detail = within(await screen.findByRole("dialog", { name: "克隆任务" }));
      await fireEvent.click(detail.getByRole("button", { name: "取消克隆" }));
      expect(mocks.cancelCloneTask).toHaveBeenCalledWith(`local:${mocks.cloneRepository.mock.lastCall?.[3]}`);
      clone.finish();
      await detail.findByText("克隆完成");
      expect(detail.getByRole("button", { name: "打开仓库" })).toBeTruthy();
      expect(mocks.cloneRepository).toHaveBeenCalledTimes(1);
      await fireEvent.click(detail.getByRole("button", { name: "关闭对话框" }));
      expect(screen.getByRole("button", { name: "当前仓库 demo" })).toBeTruthy();
    });

    it("克隆窗口还开着时完成后打开新仓库，不用接回监听", async () => {
      render(App);
      await openRepo();
      const clone = await startClone();
      const opens = mocks.openRepository.mock.calls.length;
      clone.finish();
      await waitFor(() => expect(screen.getByRole("button", { name: "当前仓库 fresh" })).toBeTruthy());
      expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull();
      expect(document.querySelector(".toast.ok")?.textContent).toContain("已克隆并打开 fresh");
      expect(mocks.openRepository.mock.calls.length).toBe(opens);
    });

    it("点过在后台继续：什么窗口都没开也不切换，草稿不动，加入最近仓库", async () => {
      render(App);
      await openRepo();
      const message = screen.getByRole("textbox", { name: "提交说明草稿" });
      await fireEvent.input(message, { target: { value: "写到一半的说明" } });
      const clone = await startBackgroundClone();
      clone.finish();
      await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));
      expect(document.querySelector(".toast.ok")?.textContent).toContain("仓库弹层");
      expect(screen.getByRole("button", { name: "当前仓库 demo" }), "仓库不切换").toBeTruthy();
      expect((screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLTextAreaElement).value).toBe("写到一半的说明");
      await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
      expect(await screen.findByRole("option", { name: /fresh/ }), "能从仓库弹层打开").toBeTruthy();
    });

    it("设置开着时不关窗口", async () => {
      render(App);
      await openRepo();
      const clone = await startBackgroundClone();
      await fireEvent.click(screen.getByRole("button", { name: "设置" }));
      await screen.findByRole("dialog", { name: "设置" });
      clone.finish();
      await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));
      expect(screen.getByRole("dialog", { name: "设置" }), "窗口不关").toBeTruthy();
    });

    it("起始页收到后台克隆完成时不打开，也不去接回监听", async () => {
      mocks.pickDirectory.mockResolvedValue("/parent");
      render(App);
      await waitFor(() => expect(document.querySelector(".welcome")).toBeTruthy());
      let finish: (value: unknown) => void = () => {};
      mocks.cloneRepository.mockReset();
      mocks.cloneRepository.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      await fireEvent.click(screen.getByRole("button", { name: /克隆远程仓库/ }));
      const dialog = await screen.findByRole("dialog", { name: "克隆仓库" });
      await fireEvent.input(within(dialog).getByLabelText("远程地址"), { target: { value: "https://e.com/fresh.git" } });
      await fireEvent.click(within(dialog).getByRole("button", { name: /选择目录/ }));
      const start = within(dialog).getByRole("button", { name: /开始克隆/ });
      await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
      await fireEvent.click(start);
      await fireEvent.click(await within(dialog).findByRole("button", { name: "在后台继续" }));
      finish({ path: "/parent/fresh", opened: clonedRepo });
      await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));
      expect(document.querySelector(".welcome")).toBeTruthy();
      expect(document.querySelector(".welcome-recent")?.textContent).toContain("fresh");
      expect(mocks.openRepository).not.toHaveBeenCalled();
    });

    it("接回期间发生写入：不应用旧快照，generation 不回退，接回后用当前 generation 刷新", async () => {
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
      await tick();
      expect(document.querySelector(".file-row"), "旧快照里的文件不回来").toBeNull();
    });

    it("接回期间切了仓库：不刷新旧仓库，把监听接到新仓库", async () => {
      render(App);
      await openRepo();
      const clone = await startBackgroundClone();
      let reopen: (value: unknown) => void = () => {};
      mocks.openRepository.mockReturnValueOnce(new Promise((resolve) => (reopen = resolve)));
      clone.finish();
      await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));

      mocks.openRepository.mockResolvedValueOnce(clonedRepo);
      await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
      await fireEvent.click(await screen.findByRole("option", { name: /fresh/ }));
      await waitFor(() => expect(screen.getByRole("button", { name: "当前仓库 fresh" })).toBeTruthy());

      mocks.refreshStatus.mockClear();
      mocks.openRepository.mockResolvedValueOnce(clonedRepo);
      reopen({ summary: { name: "demo", path: repoPath }, generation: 4, snapshot, draft: "", watchDegraded: false });
      await waitFor(() => expect(mocks.openRepository.mock.calls.at(-1)?.[0]).toBe("/parent/fresh"));
      await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
      expect(mocks.refreshStatus.mock.calls.every(([path]) => path === "/parent/fresh"), "旧仓库不刷新").toBe(true);
    });

    it("接回遇到 stale 时重试一次，成功后监听恢复", async () => {
      render(App);
      await openRepo();
      const clone = await startBackgroundClone();
      const opens = mocks.openRepository.mock.calls.length;
      mocks.openRepository.mockRejectedValueOnce({ code: "stale", message: "过期" });
      clone.finish();
      await waitFor(() => expect(mocks.openRepository.mock.calls.length).toBe(opens + 2));
      await waitFor(() => expect(mocks.refreshStatus).toHaveBeenCalled());
      expect(dot()?.classList.contains("stale"), "接回成功不算降级").toBe(false);
    });

    it("重试也失败才退回低频重读", async () => {
      render(App);
      await openRepo();
      const clone = await startBackgroundClone();
      const opens = mocks.openRepository.mock.calls.length;
      mocks.openRepository.mockRejectedValueOnce({ code: "stale", message: "过期" });
      mocks.openRepository.mockRejectedValueOnce({ code: "stale", message: "过期" });
      clone.finish();
      await waitFor(() => expect(dot()?.classList.contains("stale")).toBe(true));
      expect(mocks.openRepository.mock.calls.length).toBe(opens + 2);
    });

    it("不是 stale 的失败不重试，直接退回低频重读", async () => {
      render(App);
      await openRepo();
      const clone = await startBackgroundClone();
      const opens = mocks.openRepository.mock.calls.length;
      mocks.openRepository.mockRejectedValueOnce({ code: "unknown", message: "读不到" });
      clone.finish();
      await waitFor(() => expect(dot()?.classList.contains("stale")).toBe(true));
      expect(mocks.openRepository.mock.calls.length).toBe(opens + 1);
    });

    it("失败时通知原因，写锁释放", async () => {
      render(App);
      await openRepo();
      const clone = await startBackgroundClone();
      clone.fail({ code: "clone_failed", message: "认证失败" });
      await waitFor(() => expect(document.querySelector(".toast.error")?.textContent).toContain("认证失败"));
      expect(document.querySelector(".toast.error")?.textContent, "后台失败的通知也带下一步").toContain("下一步：");
      expect(screen.getByRole("button", { name: "当前仓库 demo" })).toBeTruthy();
    });
  });

  describe("HTTP 克隆认证引导", () => {
    it("认证失败时就地要用户名和密码，带凭据重试，成功后说明凭据去向", async () => {
      render(App);
      await openRepo();
      let fail: (reason: unknown) => void = () => {};
      let finish: (value: unknown) => void = () => {};
      mocks.cloneRepository.mockReset();
      mocks.cloneRepository.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
      mocks.pickDirectory.mockResolvedValue("/parent");
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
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
      await waitFor(() => expect(screen.getByRole("button", { name: "当前仓库 fresh" })).toBeTruthy());
      await waitFor(() => expect(document.body.textContent).toContain("凭据已交给系统凭据助手保存。"));
    });

    it("SSH 地址认证失败照常通知，不出现用户名密码表单", async () => {
      render(App);
      await openRepo();
      mocks.cloneRepository.mockReset();
      mocks.cloneRepository.mockRejectedValueOnce({ code: "auth", message: "认证失败，请检查 SSH agent。" });
      mocks.pickDirectory.mockResolvedValue("/parent");
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
      await fireEvent.click(await screen.findByRole("button", { name: "克隆远程仓库" }));
      const dialog = await screen.findByRole("dialog", { name: "克隆仓库" });
      await fireEvent.input(within(dialog).getByLabelText("远程地址"), { target: { value: "git@example.com:app.git" } });
      await fireEvent.click(within(dialog).getByRole("button", { name: /选择目录/ }));
      const start = within(dialog).getByRole("button", { name: /开始克隆/ });
      await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
      await fireEvent.click(start);
      await waitFor(() => expect(document.body.textContent).toContain("认证失败，请检查 SSH agent。"));
      expect(within(dialog).queryByLabelText("用户名")).toBeNull();
    });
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
      await waitFor(() => expect(screen.getByRole("button", { name: /^当前仓库 repo/ })).toBeTruthy());
      expect(document.querySelector("[data-remote-repository]"), "当前是远端仓库").toBeTruthy();
    }

    /** 从仓库弹层开始克隆，窗口停在「在后台继续」这个状态。 */
    async function startClone() {
      let finish: (value: unknown) => void = () => {};
      let fail: (reason: unknown) => void = () => {};
      mocks.cloneRepository.mockReset();
      mocks.cloneRepository.mockReturnValue(new Promise((resolve, reject) => ((finish = resolve), (fail = reject))));
      mocks.pickDirectory.mockResolvedValue("/parent");
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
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

    it("克隆失败：不结束当前远端会话，远端仓库仍然可用", async () => {
      await openRemoteRepo();
      const clone = await startClone();
      clone.fail({ code: "clone_destination", message: "目标目录已有内容。" });
      await waitFor(() => expect(document.body.textContent).toContain("目标目录已有内容。"));
      expect(mocks.closeRemoteRepository, "失败分支不结束远端会话").not.toHaveBeenCalled();
      // 克隆窗口还开着，标题栏在模态背后不可访问：直接看它在不在、仍是那个远端仓库。
      expect(document.querySelector('[aria-label="当前仓库 repo"]'), "当前仓库不变").toBeTruthy();
      expect(document.querySelector("[data-remote-repository]"), "远端仓库入口还在").toBeTruthy();
    });

    it("点过在后台继续：克隆完成也不结束远端会话", async () => {
      await openRemoteRepo();
      const clone = await startClone();
      await fireEvent.click(within(clone.dialog).getByRole("button", { name: "在后台继续" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull());
      clone.finish();
      await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("克隆完成：fresh"));
      expect(mocks.closeRemoteRepository, "后台继续不切换仓库").not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /^当前仓库 repo/ }), "当前仓库不变").toBeTruthy();
    });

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

    it("SSH 克隆丢失回执后，另一连接先发现原操作号时保留仍在握手的核对任务", async () => {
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
    });

    it.each([
      { outcome: "完成", reenabled: false },
      { outcome: "失败", reenabled: false },
      { outcome: "待核对", reenabled: false },
      { outcome: "完成", reenabled: true },
    ])("SSH 克隆丢失回执后从选择器重复提交只核对原任务，主机重新启用 $reenabled，最终$outcome", async ({ outcome, reenabled }) => {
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
    });

    it("SSH 主机上的克隆可从远端选择器继续在后台运行", async () => {
      await openRemoteRepo();
      let completeClone = () => {};
      mocks.openRemoteRepository.mockImplementationOnce((_location, options) => new Promise((resolve) => {
        options.onProgress({ phase: "provisioning" });
        completeClone = () => {
          expect(options.keepBackground()).toBe(true);
          resolve({
            kind: "background",
            key: "ssh://host-a/srv/fresh",
            host: "构建主机 A",
            path: "/srv/fresh",
          });
        };
      }));
      const palette = await openPalette();
      await fireEvent.click(within(palette).getByRole("option", { name: /^打开远端仓库/ }));
      const dialog = await screen.findByRole("dialog", { name: "打开远端仓库" });
      await within(dialog).findByRole("option", { name: /构建主机 A/ });
      const mode = within(dialog).getByLabelText<HTMLSelectElement>("远端仓库操作");
      mode.value = "clone";
      await fireEvent.change(mode);
      await fireEvent.input(within(dialog).getByLabelText("远端路径"), { target: { value: "/srv" } });
      await fireEvent.input(await within(dialog).findByLabelText("克隆地址"), { target: { value: "https://e.com/fresh.git" } });
      await fireEvent.click(within(dialog).getByRole("button", { name: "克隆并打开" }));
      await fireEvent.click(await within(dialog).findByRole("button", { name: "在后台继续" }));

      completeClone();
      await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("已克隆 构建主机 A：/srv/fresh"));
      expect(screen.queryByRole("dialog", { name: "打开远端仓库" })).toBeNull();
      expect(screen.getByRole("button", { name: /^当前仓库 repo/ })).toBeTruthy();
      expect(mocks.closeRemoteRepository).not.toHaveBeenCalled();
    });

    it("SSH 连接在首个回执前显示耗时，区分上传与安装确认，失败后丢弃旧进度", async () => {
      await openRemoteRepo();
      let progress!: (value: RemoteConnectionProgress) => void;
      let fail!: (reason: unknown) => void;
      mocks.openRemoteRepository.mockImplementationOnce((_location, options) => new Promise((_resolve, reject) => {
        progress = options.onProgress;
        fail = reject;
      }));
      const palette = await openPalette();
      await fireEvent.click(within(palette).getByRole("option", { name: /^打开远端仓库/ }));
      const dialog = within(await screen.findByRole("dialog", { name: "打开远端仓库" }));
      await dialog.findByRole("option", { name: /构建主机 A/ });
      const open = dialog.getByRole("button", { name: "打开仓库" });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
      try {
        let ready!: () => void;
        mocks.cancelReads.mockReturnValueOnce(new Promise<void>((resolve) => { ready = resolve; }));
        await fireEvent.click(open);
        expect(dialog.getByText("正在准备连接…")).toBeTruthy();
        expect(dialog.getByRole("button", { name: "关闭对话框" }).title).toContain("连接完成后才能关闭");
        ready();
        await vi.advanceTimersByTimeAsync(0);
        expect(dialog.getByText("正在连接主机…")).toBeTruthy();
        await vi.advanceTimersByTimeAsync(3000);
        expect(dialog.getByRole("timer").textContent).toContain("已等待 3 秒");
        progress({ phase: "installing", sentBytes: 1024, totalBytes: 2048 });
        await tick();
        expect(dialog.getByText(/50% · 已发送 1 KB \/ 2 KB/)).toBeTruthy();
        progress({ phase: "installing", sentBytes: 2048, totalBytes: 2048 });
        await tick();
        expect(dialog.getByText(/已发送 2 KB \/ 2 KB，等待远端确认安装/)).toBeTruthy();
        fail({ code: "ssh_failed", message: "远端安装失败" });
        await dialog.findByRole("alert");
        expect(dialog.queryByRole("timer")).toBeNull();
        progress({ phase: "opening" });
        await tick();
        expect(dialog.queryByText("正在打开远端工作树…")).toBeNull();
        expect(dialog.queryByText(/等待远端确认安装/)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("SSH 打开分阶段显示进度：连接中可取消且不切换当前仓库，失败标出阶段与下一步", async () => {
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
      expect(screen.getByRole("button", { name: /^当前仓库 repo/, hidden: true }), "取消不切换当前仓库").toBeTruthy();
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
      expect(screen.getByRole("button", { name: /^当前仓库 repo/, hidden: true })).toBeTruthy();
    });

    it("SSH 远端创建开始后不能取消，提示完成后才能关闭", async () => {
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
    });

    it("SSH 断线：状态栏显示正在重连并自动重连；不可重试码只保留手动重新连接", async () => {
      let notify: () => void = () => {};
      mocks.onRemoteStateChange.mockImplementation((listener: () => void) => {
        notify = listener;
        return () => undefined;
      });
      await openRemoteRepo();
      expect(document.querySelector("[data-remote-connection]")?.textContent).toContain("SSH 已连接");
      let state: { key: string; host: string; path: string; pending: boolean; reviewId: null; connected: boolean; disconnectCode: string | null; reconnecting: boolean; connectionId: string } = {
        key: remoteKey, host: "构建主机 A", path: "/srv/repo", pending: false, reviewId: null,
        connected: false, disconnectCode: "remote_disconnected", reconnecting: false, connectionId: "c1",
      };
      mocks.remoteRepositoryState.mockImplementation(() => state);
      let finishReconnect!: () => void;
      // 断线时在途的提交：重连后如实显示核对结果（这里是远端核实没有执行及原因）。
      const write = { op: "commit", state: "not_executed", message: "上一次远端操作（提交）没有执行：钩子拒绝了提交。", reason: "钩子拒绝了提交。" };
      mocks.reconnectRemoteRepository.mockReturnValueOnce(new Promise<unknown>((resolve) => (finishReconnect = () => resolve({ write }))));
      notify();
      await waitFor(() => expect(document.querySelector("[data-remote-connection]")?.getAttribute("data-remote-connection")).toBe("reconnecting"));
      expect(document.querySelector("[data-remote-connection]")?.textContent).toContain("SSH 正在重连");
      expect(document.querySelector("[data-remote-repository]")?.textContent).toContain("写入已暂停");
      await waitFor(() => expect(mocks.reconnectRemoteRepository).toHaveBeenCalledWith(remoteKey), { timeout: 2500 });
      state = { ...state, connected: true, disconnectCode: null, connectionId: "c2" };
      finishReconnect();
      notify();
      await waitFor(() => expect(document.querySelector("[data-remote-connection]")?.textContent).toContain("SSH 已连接"));
      await waitFor(() => expect(document.body.textContent).toContain("已重新连接 SSH 主机。上一次远端操作（提交）没有执行：钩子拒绝了提交。"));

      // 主机密钥不受信：不自动重连，状态栏与提示条保留“重新连接”。
      mocks.reconnectRemoteRepository.mockClear();
      state = { ...state, connected: false, disconnectCode: "ssh_host_key_untrusted" };
      notify();
      const manual = await screen.findByRole("button", { name: /^SSH 已断开.*重新连接$/ });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(mocks.reconnectRemoteRepository).not.toHaveBeenCalled();
      expect(document.querySelector("[data-remote-reconnect]")).toBeTruthy();
      mocks.reconnectRemoteRepository.mockRejectedValueOnce({ code: "ssh_host_key_untrusted", message: "主机密钥不受信" });
      await fireEvent.click(manual);
      await waitFor(() => expect(mocks.reconnectRemoteRepository).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(document.querySelector("[data-remote-repository]")?.textContent).toContain("主机密钥不受信"));
    });

    it("SSH 创建待确认时只核对旧操作，明确开始后保留确认至安装完成", async () => {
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
    });

    it("窗口还开着时完成：确认切换才结束远端会话", async () => {
      await openRemoteRepo();
      const clone = await startClone();
      clone.finish();
      await waitFor(() => expect(screen.getByRole("button", { name: "当前仓库 fresh" })).toBeTruthy());
      expect(mocks.closeRemoteRepository).toHaveBeenCalledWith(remoteKey);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull());
    });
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

    it("可按分支搜到 worktree；有改动时升级为强制删除确认，删除后移出列表", async () => {
      useWorktreeHeads();
      render(App);
      await openRepo();
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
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
    });

    it("删除工作区时可同时删除本地和远程分支，未合入的本地分支保留并说明原因", async () => {
      useWorktreeHeads();
      mocks.worktreeBranchPlan.mockResolvedValue({
        branch: "feature/x", branchMerged: false, remoteBranch: "origin/feature/x", remoteMerged: true, mergeBases: ["main", "origin/main"],
      });
      render(App);
      await openRepo();
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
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
    });

    it("当前打开的 worktree 不能删除，主仓库没有删除入口", async () => {
      useWorktreeHeads();
      mocks.repoHeads.mockResolvedValue([
        { path: repoPath, branch: "feature/x", detached: null, missing: false, worktree: true, mainPath: "/work/app" },
        { path: linked, branch: "main", detached: null, missing: false, worktree: false, mainPath: null },
      ]);
      render(App);
      await openRepo();
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
      const remove = await screen.findByRole("button", { name: "删除工作区 demo" });
      expect(remove.hasAttribute("disabled")).toBe(true);
      expect(screen.queryByRole("button", { name: "删除工作区 app-feature" })).toBeNull();
    });

    it("R7：可单独删除目录不存在的空 worktree（右键与行内按钮），不请求分支预览并在删除后立即刷新总览", async () => {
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
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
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
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
      await waitFor(() => expect(document.querySelector(`[data-worktree-path="${goneTwo}"]`)).toBeTruthy());
      expect(document.querySelector(`[data-worktree-path="${goneOne}"]`)).toBeNull();
    });

    it("R7：分组头批量清理失效 worktree 支持非当前仓 stale 自动重试预览，锁定空 worktree 拒绝删除", async () => {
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
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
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
    });

    it("R7：后端返回 worktree_locked 时停留在确认窗展示错误而不升级强删", async () => {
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
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
      await fireEvent.click(await screen.findByRole("button", { name: "删除空工作区 app-lock-err-wt" }));
      const confirm = await screen.findByRole("dialog", { name: "删除空工作区" });
      mocks.removeWorktree.mockRejectedValueOnce({
        code: "worktree_locked",
        message: "该工作区已被锁定（git worktree lock），未删除。请先解锁该工作区后再试。",
      });
      await fireEvent.click(within(confirm).getByRole("button", { name: "删除空工作区" }));
      await waitFor(() => expect(confirm.textContent).toContain("该工作区已被锁定"));
      expect(screen.queryByRole("dialog", { name: "强制删除工作区" })).toBeNull();
    });

    it("R7：同 SSH 主机双仓隔离——打开 A 仓时拒绝清理/删除 B 仓的空 worktree，打开同一仓时允许清理并持久化移除远端最近记录", async () => {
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
      await waitFor(() => expect(screen.getByRole("button", { name: /^当前仓库 repo-b/ })).toBeTruthy());

      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库 repo-b/ }));
      await screen.findByRole("button", { name: "删除空工作区 repo-b-wt" });

      // 切换到同主机的 A 仓。
      const optionA = document.querySelector<HTMLElement>(`[data-worktree-path="${repoA}"]`)!;
      await fireEvent.click(optionA);
      await waitFor(() => expect(screen.getByRole("button", { name: /^当前仓库 repo-a/ })).toBeTruthy());

      // 当前打开 A 仓时，尝试单独删除同主机 B 仓的空 worktree：必须拒绝，绝不对 A 仓调 worktreePrunePreview。
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库 repo-a/ }));
      await screen.findByRole("button", { name: "删除空工作区 repo-a-wt" });
      await fireEvent.click(await screen.findByRole("button", { name: "删除空工作区 repo-b-wt" }));
      const refusedSingle = await screen.findByRole("dialog", { name: "删除空工作区" });
      expect(refusedSingle.textContent).toContain("请先打开这台 SSH 主机上的同一仓库");
      expect(within(refusedSingle).getByRole("button", { name: "删除空工作区" }).getAttribute("aria-disabled")).toBe("true");
      expect(mocks.worktreePrunePreview).not.toHaveBeenCalled();
      expect(mocks.worktreePrune).not.toHaveBeenCalled();
      await fireEvent.click(within(refusedSingle).getByRole("button", { name: "取消" }));

      // 当前打开 A 仓时，尝试点击同主机 B 仓分组头的批量清理：同样拒绝，绝不对 A 仓发起预览或清理。
      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库 repo-a/ }));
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

      await fireEvent.click(screen.getByRole("button", { name: /^当前仓库 repo-a/ }));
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
    });
  });

  it("起始页仓库入口不可用时就地说明原因", async () => {
    let finish: (value: unknown) => void = () => {};
    render(App);
    await waitFor(() => expect(document.querySelector(".welcome")).toBeTruthy());
    expect(document.querySelector("[data-welcome-reason]"), "可用时不占位").toBeNull();
    for (const card of document.querySelectorAll<HTMLButtonElement>(".action-card")) expect(card.title).toBe("");

    mocks.openRepository.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
    const reason = await waitFor(() => {
      const node = document.querySelector<HTMLElement>("[data-welcome-reason]");
      expect(node, "禁用时要看得到原因").toBeTruthy();
      return node!;
    });
    expect(reason.textContent).toBe("正在读取，稍后再试");
    const cards = document.querySelectorAll<HTMLButtonElement>(".action-card");
    expect(cards).toHaveLength(4);
    for (const card of cards) {
      expect(card.disabled).toBe(true);
      expect(card.title).toBe("正在读取，稍后再试");
    }
    finish(undefined);
  });

  it("从起始页打开远端仓库选择器：远端仓库走主窗口，不再有独立的远端工作台", async () => {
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
    const remoteRepo = {
      summary: { name: "repo", path: "ssh://host-a/srv/repo", host: "构建主机 A", remotePath: "/srv/repo" },
      generation: 9,
      snapshot: { ...snapshot, generation: 9 },
      draft: "",
      watchDegraded: false,
    };
    mocks.openRemoteRepository.mockResolvedValueOnce({
      kind: "opened",
      repository: remoteRepo,
      key: "ssh://host-a/srv/repo",
      host: "构建主机 A",
      path: "/srv/repo",
      pending: null,
      reviewId: null,
    });
    mocks.remoteRepositoryState.mockReturnValue({
      key: "ssh://host-a/srv/repo",
      host: "构建主机 A",
      path: "/srv/repo",
      pending: false,
      reviewId: null,
      connected: true,
    });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /打开远端仓库/ }));
    const dialog = await screen.findByRole("dialog", { name: "打开远端仓库" });
    expect(within(dialog).getByLabelText("SSH 主机")).toBeTruthy();
    expect(within(dialog).getByLabelText("远端路径")).toBeTruthy();
    expect(mocks.openRepository).not.toHaveBeenCalled();
    // 主机列表读回来之后默认选中第一台可用主机，并带出它的默认目录。
    await within(dialog).findByRole("option", { name: /构建主机 A/ });
    const openButton = within(dialog).getByRole("button", { name: "打开仓库" }) as HTMLButtonElement;
    expect(openButton.disabled, "选好主机与路径后可以直接打开").toBe(false);
    await fireEvent.click(openButton);
    await tick();
    // 打开走远端端口：主机与远端路径分开传，仓库键由主机 + 远端路径组成。
    await waitFor(() =>
      expect(mocks.openRemoteRepository).toHaveBeenCalledWith(
        { kind: "ssh", hostId: "host-a", hostRevision: "a".repeat(64), path: "/srv/repo" },
        expect.objectContaining({ allowInstall: false }),
      ),
    );
    // 主窗口继续工作：常驻状态条显示真实主机与远端路径，旧弹层不再出现。
    await waitFor(() => expect(document.querySelector("[data-remote-repository]")).toBeTruthy());
    expect(screen.queryByRole("dialog", { name: "远端仓库" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Cliora 远端审查" })).toBeNull();
    expect(screen.getByText(/构建主机 A · \/srv\/repo/)).toBeTruthy();
  });

  describe("远端选择器里的浏览面板（R10）", () => {
    const hostA = {
      targetId: "host-a",
      targetRevision: "a".repeat(64),
      name: "构建主机 A",
      host: "builder-a.example",
      user: "dev",
      port: 22,
      authMethod: "key",
      defaultPath: "/srv/repo",
    };

    async function openPicker() {
      mocks.remoteTargets.mockResolvedValue([hostA]);
      mocks.openRemoteBrowse.mockResolvedValue({ kind: "browse", browseId: "b-1" });
      mocks.closeRemoteBrowse.mockResolvedValue(undefined);
      mocks.listRemoteDirectory.mockImplementation(async (_id: string, path: string | null) => ({
        path: path ?? "/home/dev",
        parent: "/",
        home: "/home/dev",
        isRepository: path === "/srv/repo",
        entries: [
          { name: "app", isDir: true, isRepository: true, readable: true },
          { name: "work", isDir: true, isRepository: false, readable: true },
        ],
        truncated: false,
        hiddenCount: 0,
        limit: 2000,
      }));
      render(App);
      await fireEvent.click(await screen.findByRole("button", { name: /打开远端仓库/ }));
      const dialog = within(await screen.findByRole("dialog", { name: "打开远端仓库" }));
      await dialog.findByRole("option", { name: /构建主机 A/ });
      return dialog;
    }

    it("浏览面板选中仓库可直接打开；手动输入的路径保留，关闭选择器即关闭浏览会话", async () => {
      const dialog = await openPicker();
      const path = dialog.getByLabelText<HTMLInputElement>("远端路径");
      await fireEvent.input(path, { target: { value: "/srv/typed" } });
      await fireEvent.click(dialog.getByRole("button", { name: "浏览…" }));
      await waitFor(() => expect(mocks.listRemoteDirectory).toHaveBeenCalled());
      expect(mocks.openRemoteBrowse).toHaveBeenCalledWith(
        { hostId: "host-a", hostRevision: "a".repeat(64) },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(path.value, "浏览不改动手动输入").toBe("/srv/typed");
      // 收起面板即关闭会话。
      await fireEvent.click(dialog.getByRole("button", { name: "收起浏览" }));
      await waitFor(() => expect(mocks.closeRemoteBrowse).toHaveBeenCalledWith("b-1"));
      expect(path.value).toBe("/srv/typed");

      await fireEvent.click(dialog.getByRole("button", { name: "浏览…" }));
      const list = await dialog.findByRole("list", { name: "远端目录" });
      mocks.openRemoteRepository.mockReturnValueOnce(new Promise(() => {}));
      await fireEvent.click(within(list).getByText("app"));
      await fireEvent.click(dialog.getByRole("button", { name: "打开此仓库" }));
      await waitFor(() =>
        expect(mocks.openRemoteRepository).toHaveBeenCalledWith(
          { kind: "ssh", hostId: "host-a", hostRevision: "a".repeat(64), path: "/srv/typed/app" },
          expect.objectContaining({ allowInstall: false }),
        ),
      );
      expect(mocks.listRemoteDirectory, "从手动输入的路径开始浏览").toHaveBeenCalledWith("b-1", "/srv/typed", false);
      expect(path.value).toBe("/srv/typed/app");
      expect(mocks.closeRemoteBrowse).toHaveBeenCalledTimes(2);
    });

    it("关闭选择器会关闭浏览会话", async () => {
      const dialog = await openPicker();
      await fireEvent.click(dialog.getByRole("button", { name: "浏览…" }));
      await dialog.findByRole("list", { name: "远端目录" });
      await fireEvent.click(dialog.getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "打开远端仓库" })).toBeNull());
      await waitFor(() => expect(mocks.closeRemoteBrowse).toHaveBeenCalledWith("b-1"));
    });

    it("克隆与新建选择父目录：克隆直接填父目录，新建填入父目录后等待输入目录名", async () => {
      const dialog = await openPicker();
      const mode = dialog.getByLabelText<HTMLSelectElement>("远端仓库操作");
      mode.value = "clone";
      await fireEvent.change(mode);
      await fireEvent.click(dialog.getByRole("button", { name: "浏览…" }));
      let list = await dialog.findByRole("list", { name: "远端目录" });
      expect(dialog.queryByRole("button", { name: "打开此仓库" })).toBeNull();
      await fireEvent.click(within(list).getByText("work"));
      await fireEvent.click(dialog.getByRole("button", { name: "选为父目录" }));
      const path = dialog.getByLabelText<HTMLInputElement>("远端路径");
      expect(path.value).toBe("/srv/repo/work");
      expect(mocks.openRemoteRepository).not.toHaveBeenCalled();

      mode.value = "create";
      await fireEvent.change(mode);
      await fireEvent.click(dialog.getByRole("button", { name: "浏览…" }));
      list = await dialog.findByRole("list", { name: "远端目录" });
      await fireEvent.click(dialog.getByRole("button", { name: "选为父目录" }));
      expect(path.value).toBe("/srv/repo/work/");
      expect(dialog.getByText("请在父目录后输入新仓库的目录名。")).toBeTruthy();
      expect((dialog.getByRole("button", { name: "创建并打开" }) as HTMLButtonElement).disabled).toBe(true);
      await fireEvent.input(path, { target: { value: "/srv/repo/work/fresh" } });
      expect((dialog.getByRole("button", { name: "创建并打开" }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("起始页空状态保留四个仓库入口", async () => {
    useRecent([]);
    render(App);
    await waitFor(() => expect(document.querySelector("[data-welcome-empty]")).toBeTruthy());
    expect(document.querySelectorAll(".action-card")).toHaveLength(4);
    expect(screen.queryByRole("textbox", { name: "搜索最近仓库" }), "没有仓库时不出现搜索").toBeNull();
    expect(document.querySelector("[data-welcome-empty]")?.textContent).toContain("还没有最近仓库");
    expect(document.querySelector("[data-welcome-empty-note]")).toBeNull();
    mocks.pickDirectory.mockResolvedValue(null);
    await fireEvent.click(screen.getByRole("button", { name: /打开本地仓库/ }));
    await waitFor(() => expect(mocks.pickDirectory).toHaveBeenCalledWith("添加已有仓库"));
  });

  it("起始页五个最近仓库全部列出且不显示搜索，点击即可继续", async () => {
    useRecent(
      Array.from({ length: 5 }, (_, index) => ({
        name: `repo-${index}`,
        path: `C:/work/repo-${index}`,
        openedAtMs: 1_700_000_000_000 + index,
      })),
    );
    render(App);
    await waitFor(() => expect(document.querySelectorAll(".welcome-recent > button")).toHaveLength(5));
    expect(screen.queryByRole("textbox", { name: "搜索最近仓库" }), "不超过五行时不用搜索也都在眼前").toBeNull();
    expect(document.querySelector("[data-welcome-count]")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /repo-1/ }));
    await waitFor(() => expect(mocks.openRepository).toHaveBeenCalledWith("C:/work/repo-1", expect.any(Number)));
  });

  it("最近 SSH 仓库显示传输阶段和耗时，切换或取消后忽略迟到进度", async () => {
    const first = "ssh://host-a/srv/first";
    const second = "ssh://host-b/srv/second";
    useRecent([{ name: "first", path: first, openedAtMs: 2 }, { name: "second", path: second, openedAtMs: 1 }]);
    const requests: RemoteOpenFeedback[] = [];
    mocks.openRepository.mockImplementation((_path, _id, feedback: RemoteOpenFeedback) => {
      requests.push(feedback);
      return new Promise(() => {});
    });
    render(App);
    const firstButton = await screen.findByRole("button", { name: /first/ });
    const secondButton = await screen.findByRole("button", { name: /second/ });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    try {
      await fireEvent.click(firstButton);
      await vi.advanceTimersByTimeAsync(2000);
      expect(screen.getByRole("timer").textContent).toContain("已等待 2 秒");
      requests[0].onProgress?.({ phase: "installing", sentBytes: 64, totalBytes: 256 });
      await tick();
      expect(screen.getByText(/已发送 64 B \/ 256 B/)).toBeTruthy();
      await fireEvent.click(secondButton);
      await vi.advanceTimersByTimeAsync(0);
      expect(requests[0].signal?.aborted).toBe(true);
      requests[0].onProgress?.({ phase: "opening" });
      requests[1].onProgress?.({ phase: "installing", sentBytes: 32, totalBytes: 32 });
      await tick();
      expect(screen.getByText(/32 B \/ 32 B，等待远端确认安装/)).toBeTruthy();
      expect(screen.queryByText("正在打开远端工作树…")).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "取消读取" }));
      expect(requests[1].signal?.aborted).toBe(true);
      requests[1].onProgress?.({ phase: "opening" });
      await tick();
      expect(screen.queryByRole("timer")).toBeNull();
      expect(screen.queryByText("正在打开远端工作树…")).toBeNull();
      await fireEvent.click(secondButton);
      await vi.advanceTimersByTimeAsync(0);
      requests[2].onAdopting?.();
      await tick();
      expect(screen.getByRole("button", { name: "取消读取" }).hasAttribute("disabled")).toBe(true);
      await fireEvent.click(firstButton);
      expect(requests[2].signal?.aborted).toBe(false);
      expect(requests).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("起始页数百个最近仓库默认显示前五个，搜索能发现列表外项目并区分同名路径", async () => {
    const many = Array.from({ length: 240 }, (_, index) => ({
      name: `repo-${index}`,
      path: `C:/work/repo-${index}`,
      openedAtMs: 1_700_000_000_000 + index,
    }));
    many[0] = { name: "demo", path: "C:/work/demo", openedAtMs: 1_700_000_000_001 };
    many[3] = { name: "demo", path: "D:/archive/2019/demo", openedAtMs: 1_700_000_000_002 };
    many[237] = { name: "needle-project", path: "E:/far/needle-project", openedAtMs: 1_700_000_000_003 };
    useRecent(many);
    render(App);

    const search = await screen.findByRole("textbox", { name: "搜索最近仓库" });
    expect(document.querySelectorAll(".welcome-recent > button")).toHaveLength(5);
    expect(document.querySelector("[data-welcome-count]")?.textContent).toContain("共 240 个");
    expect(document.querySelector("[data-welcome-limit]")?.textContent).toContain("显示前 5 个");

    await fireEvent.input(search, { target: { value: "needle" } });
    await waitFor(() => expect(document.querySelectorAll(".welcome-recent > button")).toHaveLength(1));
    expect(screen.getByRole("button", { name: /needle-project/ })).toBeTruthy();
    expect(document.querySelector("[data-welcome-count]")?.textContent).toContain("匹配 1 个");

    await fireEvent.input(search, { target: { value: "demo" } });
    await waitFor(() => expect(document.querySelectorAll(".welcome-recent > button")).toHaveLength(2));
    const shownPaths = [...document.querySelectorAll(".welcome-recent .repo-path-full bdi")].map((node) => node.textContent);
    expect(shownPaths, "同名仓库用完整路径区分").toEqual(["C:/work/demo", "D:/archive/2019/demo"]);
    expect(document.querySelector("[data-welcome-count]")?.textContent).toContain("匹配 2 个");

    await fireEvent.input(search, { target: { value: "没有这个仓库" } });
    await waitFor(() => expect(document.querySelector("[data-welcome-no-match]")).toBeTruthy());
    expect(document.querySelectorAll(".welcome-recent > button")).toHaveLength(0);

    await fireEvent.input(search, { target: { value: "needle" } });
    await waitFor(() => expect(document.querySelectorAll(".welcome-recent > button")).toHaveLength(1));
    await fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(mocks.openRepository).toHaveBeenCalledWith("E:/far/needle-project", expect.any(Number)));
  });

  it("克隆目标已有内容时就地给出原因和下一步，不弹重复通知也不覆盖", async () => {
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
    await waitFor(() => expect(screen.getByRole("button", { name: "当前仓库 demo-copy" })).toBeTruthy());
    expect(mocks.cloneRepository).toHaveBeenLastCalledWith("https://e.com/demo.git", "C:/work", "demo-copy", expect.any(Number), null);
    expect(screen.queryByRole("dialog", { name: "克隆仓库" })).toBeNull();
  });

  it("添加仓库：拖放与命令入口对无效路径给出同一原因，不初始化也不改写", async () => {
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
  });

  it("添加仓库：路径不存在时只说明原因，不创建目录也不改写文件", async () => {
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
  });

  it("Git 版本过低：起始页提示与设置运行环境给出同一原因和下一步", async () => {
    const message = "已检测到 Git 2.20.0，低于建议基线 2.48，仍会继续使用。";
    mocks.getSettings.mockResolvedValue({
      theme: "dark",
      panelWidths: { sidebar: 256, files: 360 },
      git: { available: true, path: "C:/Git/bin/git.exe", version: "2.20.0", overridden: false, belowBaseline: true, message },
      recent: [{ name: "demo", path: repoPath, openedAtMs: 1 }],
      settingsWarning: null,
    });
    render(App);
    const warn = await waitFor(() => {
      const node = document.querySelector<HTMLElement>(".infobar.warn");
      expect(node, "起始页也要看到版本过低的提示").toBeTruthy();
      return node!;
    });
    expect(warn.textContent).toContain("低于建议基线 2.48");

    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const settings = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-task-modal="settings"]');
      expect(node).toBeTruthy();
      return node!;
    });
    const runtime = settings.querySelector<HTMLElement>('[data-settings-section="runtime"]');
    expect(runtime).toBeTruthy();
    expect(runtime!.textContent).toContain("版本过低");
    expect(runtime!.textContent).toContain("低于建议基线 2.48");
    expect(runtime!.querySelector("[data-git-next-step]")?.textContent).toContain("2.48");
    expect(runtime!.querySelector("details")?.open, "版本过低时说明默认展开").toBe(true);
  });

  it("分叉拉取按设置预选方式，取消确认不开始且当前分支不动", async () => {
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
    await fireEvent.click(screen.getByRole("button", { name: /^拉取/ }));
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
  });

  it("获取失败标记上次计数过期，菜单保留上下游和核对时间，成功后清除提示", async () => {
    mocks.fetchRemote.mockRejectedValueOnce({ code: "network", message: "连接失败" }).mockResolvedValueOnce(snapshot);
    render(App);
    await openRepo();
    const fetch = screen.getByRole("button", { name: /^获取更新/ });
    const more = screen.getByRole("button", { name: /^更多同步/ });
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
  });

  it("后台自动获取：聚焦时超时补一次，失败只在同步按钮标记、不弹登录不弹通知，手动获取成功后清除", async () => {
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
      const fetchBtn = screen.getByRole("button", { name: /^获取更新/ });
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
  });

  it("分叉拉取并列两侧提交，标注与 pull.rebase 一致的方式，确认变基后才开始", async () => {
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
    await fireEvent.click(screen.getByRole("button", { name: /^拉取/ }));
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
  });

  it("推送被拒后提示里给出安全强推，预览两份清单，确认后只带预览的期望值", async () => {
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
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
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
  });

  it("安全强推遇到远程新提交时不覆盖：就地说明并要求重新预览", async () => {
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
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: /强制推送（安全）/ }));
    const dialog = await screen.findByRole("dialog", { name: "强制推送（安全）" });
    const confirm = await within(dialog).findByRole("button", { name: "确认强制推送" });
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    await fireEvent.click(confirm);
    const failure = await within(dialog).findByRole("alert");
    expect(failure.textContent).toContain("未覆盖");
    expect((within(dialog).getByRole("button", { name: "确认强制推送" }) as HTMLButtonElement).disabled, "旧期望值不能再用").toBe(true);
    expect(within(dialog).getByRole("button", { name: /重新预览/ })).toBeTruthy();
  });

  it("同步菜单展开待推送提交：短 Hash、摘要、作者，点一行到提交历史定位", async () => {
    const pendingCommit = { ...commits[0], oid: "4".repeat(40), summary: "待推送的提交", authorName: "Ada" };
    // 更新的提交说明里引用了这个 oid：按搜索定位会先选中它，精确定位必须选中目标本身。
    const decoy = { ...commits[0], oid: "5".repeat(40), summary: `Revert ${"4".repeat(40)}` };
    mocks.historyPage.mockImplementation(async (_path: string, query: string, offset: number, _g: number, _id: number, filters?: { scope?: string }) => ({
      generation: 4, query, offset, pageSize: 100, hasMore: false, state: "ok",
      commits: filters?.scope === "unpushed" ? [pendingCommit] : [decoy, pendingCommit, ...commits.slice(1)],
      scope: filters?.scope ?? "current", branches: ["main"], head: "main",
    }));
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^更多同步/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "查看 1 个待推送提交 短 Hash、摘要与作者；点一行到提交历史定位" }));
    const list = await screen.findByRole("group", { name: "待推送 1 个提交" });
    expect(mocks.historyPage).toHaveBeenCalledWith(repoPath, "", 0, 4, expect.any(Number), { scope: "unpushed" });
    const row = await within(list).findByRole("menuitem", { name: /待推送的提交/ });
    expect(row.textContent).toContain("4444444");
    expect(row.textContent).toContain("Ada");
    await fireEvent.click(row);
    await waitFor(() => {
      const selected = document.querySelector<HTMLElement>('.workbench-view[data-view-scope="history"] .history-row[aria-selected="true"]');
      expect(selected?.textContent).toContain("待推送的提交");
    });
    // 精确定位不经搜索框：历史读取不带 oid 查询。
    const historyReads = mocks.historyPage.mock.calls.filter((call) => (call[5] as { scope?: string } | undefined)?.scope !== "unpushed");
    expect(historyReads.every((call) => call[1] === "")).toBe(true);
  });

  it("没有拉取方式设置时分叉预选合并", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    mocks.pullFastForward.mockRejectedValue({
      code: "diverged",
      message: "本地和远程都有新提交，不能快进。当前分支没有移动。",
      generation: 4,
    });
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^拉取/ }));
    const dialog = await screen.findByRole("dialog", { name: "合并分支" });
    const merge = await within(dialog).findByRole("radio", { name: /创建合并提交/ });
    expect(merge.getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByRole("radio", { name: /变基/ }).getAttribute("aria-checked")).toBe("false");
    expect(mocks.startMerge).not.toHaveBeenCalled();
  });

  it("没有上游或游离 HEAD 时不打开方式选择", async () => {
    mocks.pullFastForward.mockRejectedValue({
      code: "no_upstream",
      message: "当前分支没有上游。请先发布，或只关联上游后再快进拉取。工作区没有改动。",
      generation: 4,
    });
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^拉取/ }));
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
    await fireEvent.click(screen.getByRole("button", { name: /^拉取/ }));
    const detachedAlert = await screen.findByRole("alert");
    expect(detachedAlert.textContent).toContain("游离");
    expect(screen.queryByRole("dialog", { name: "合并分支" })).toBeNull();
  });

  it("从分支与标签进入合并：关闭合并回到分支与标签；从标题栏进入时关闭就回到工作区", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    await fireEvent.click(await screen.findByRole("button", { name: "管理分支与标签" }));
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBeGreaterThan(0));
    const develop = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((row) => row.textContent?.includes("develop"));
    await fireEvent.contextMenu(develop!, { clientX: 40, clientY: 40 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /^合并到当前分支/ }));
    let merge = await screen.findByRole("dialog", { name: "合并分支" });
    await fireEvent.click(await within(merge).findByRole("button", { name: "返回分支与标签" }));
    expect(await screen.findByRole("dialog", { name: "分支与标签" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "合并分支" })).toBeNull();

    // 右上角关闭和 Esc 同样回到来源；回去之后再关就回到工作区，不会来回弹。
    const again = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((row) => row.textContent?.includes("develop"));
    await waitFor(() => expect(again).toBeTruthy());
    await fireEvent.contextMenu(again!, { clientX: 40, clientY: 40 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /^合并到当前分支/ }));
    merge = await screen.findByRole("dialog", { name: "合并分支" });
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(await screen.findByRole("dialog", { name: "分支与标签" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "合并分支" })).toBeNull());
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "分支与标签" })).toBeNull());

    // 标题栏分支弹层直接进入合并：没有来源 modal，按钮仍是「关闭」。
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    await fireEvent.click(await screen.findByRole("button", { name: "合并到当前分支" }));
    merge = await screen.findByRole("dialog", { name: "合并分支" });
    expect(within(merge).queryByRole("button", { name: "返回分支与标签" })).toBeNull();
    await fireEvent.click(within(merge).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "合并分支" })).toBeNull());
    expect(screen.queryByRole("dialog", { name: "分支与标签" })).toBeNull();
  });

  it("从其他分支变基时基底是所点分支，当前分支保持不动", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    await fireEvent.click(await screen.findByRole("button", { name: "管理分支与标签" }));
    await waitFor(() => expect(document.querySelectorAll(".branch-row").length).toBeGreaterThan(0));
    const develop = [...document.querySelectorAll<HTMLElement>(".branch-row")].find((row) => row.textContent?.includes("develop"));
    expect(develop).toBeTruthy();
    await fireEvent.contextMenu(develop!, { clientX: 40, clientY: 40 });
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "把当前分支变基到此分支…" }));
    const dialog = await screen.findByRole("dialog", { name: "合并分支" });
    const radio = await within(dialog).findByRole("radio", { name: /变基/ });
    expect(radio.getAttribute("aria-checked")).toBe("true");
    expect(dialog.textContent).toContain("将改写当前分支");
    await vi.waitFor(() => expect(mocks.mergePreview).toHaveBeenCalledWith(repoPath, "develop", null, 4, expect.any(Number)));
    expect(mocks.startMerge).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole("button", { name: "变基并改写当前分支" }));
    await fireEvent.click(within(await screen.findByRole("dialog", { name: "确认变基" })).getByRole("button", { name: "取消" }));
    expect(mocks.startMerge).not.toHaveBeenCalled();
    expect(document.querySelector(".branch-pill")?.textContent).toContain("main");
  });
});

describe("从改动进入文件树", () => {
  it("右键「在文件树中显示」切到文件视图并逐级读取目标路径", async () => {
    const dirEntry = (path: string, kind: "file" | "directory") => ({
      name: path.split("/").pop() ?? path,
      path,
      kind,
      ignored: false,
      size: kind === "file" ? 10 : null,
      error: null,
    });
    mocks.repositoryDirectory.mockImplementation((_repo: string, relative: string, _ignored: boolean, generation: number) =>
      Promise.resolve({
        generation,
        path: relative,
        entries: relative === "" ? [dirEntry("src", "directory")] : [dirEntry("src/App.svelte", "file")],
        errors: [],
      }),
    );
    mocks.repositoryFileContent.mockResolvedValue({
      generation: 4,
      path: "src/App.svelte",
      kind: "text",
      size: 10,
      offset: 0,
      lines: ["content"],
      nextOffset: 1,
      hasMore: false,
      truncated: false,
      message: null,
    });
    render(App);
    await openRepo();

    const row = [...document.querySelectorAll<HTMLElement>(".file-list .file-row")].find((item) =>
      item.getAttribute("title")?.includes("src/App.svelte"),
    );
    expect(row).toBeTruthy();
    await fireEvent.contextMenu(row!);
    const item = await screen.findByRole("menuitem", { name: "在文件树中显示" });
    await fireEvent.click(item);

    await waitFor(() =>
      expect(document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view")).toBe("files"),
    );
    await waitFor(() =>
      expect(mocks.repositoryDirectory.mock.calls.map((call) => call[1])).toEqual(expect.arrayContaining(["", "src"])),
    );
    await waitFor(() =>
      expect(mocks.repositoryFileContent).toHaveBeenCalledWith(repoPath, "src/App.svelte", 0, undefined, 4, expect.any(Number)),
    );
  });
});

describe("cliora 来源展示", () => {
  const reviewId = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
  const sessionId = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";
  const mergedOid = "c".repeat(40);

  beforeEach(() => {
    resetClioraReview();
    mocks.openRepository.mockResolvedValue({
      summary: { name: "demo", path: repoPath },
      generation: 4,
      snapshot,
      draft: "",
      watchDegraded: false,
    });
  });

  afterEach(() => resetClioraReview());

  it("独立打开别的仓库后清掉 cliora 来源，返回入口消失", async () => {
    beginClioraReview({
      reviewId,
      sessionId,
      worktreePath: "C:/work/other",
      baseline: null,
    });
    render(App);
    await openRepo();
    expect(screen.queryByRole("button", { name: /返回 cliora/ })).toBeNull();
    expect(screen.queryByText("cliora")).toBeNull();
  });

  it("进入文件视图浏览文件后来源仍在，返回 cliora 仍是 reviewed 且没有 Git 写入", async () => {
    beginClioraReview({ reviewId, sessionId, worktreePath: repoPath, baseline: null });
    mocks.repositoryDirectory.mockResolvedValue({
      generation: 4,
      path: "",
      entries: [{ name: "App.svelte", path: "App.svelte", kind: "file", ignored: false, size: 10, error: null }],
      errors: [],
    });
    mocks.repositoryFileContent.mockResolvedValue({
      generation: 4,
      path: "App.svelte",
      kind: "text",
      size: 10,
      offset: 0,
      lines: ["content"],
      nextOffset: 1,
      hasMore: false,
      truncated: false,
      message: null,
    });
    render(App);
    await openRepo();
    // 有来源时切换条出现「审查」项（返回入口在审查视图的完成栏）。
    await waitFor(() => expect(document.querySelector('.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="review"]')).toBeTruthy());

    await press("3");
    await waitFor(() =>
      expect(document.querySelector('.workbench-view[data-active="true"] [aria-current="page"]')?.getAttribute("data-view")).toBe("files"),
    );
    // 切换视图不清来源。
    expect(document.querySelector('.workbench-view[data-active="true"] nav[aria-label="视图"] [data-view="review"]')).toBeTruthy();

    const tree = await screen.findByRole("tree", { name: "仓库文件" });
    await fireEvent.click(await within(tree).findByRole("treeitem", { name: /App\.svelte/ }));
    await waitFor(() => expect(mocks.repositoryFileContent).toHaveBeenCalled());

    await clickReviewReturn();
    await waitFor(() => expect(mocks.clioraReviewReturn).toHaveBeenCalledWith(reviewId, sessionId, "reviewed", null));
    expect(mocks.stageFiles).not.toHaveBeenCalled();
    expect(mocks.commitChanges).not.toHaveBeenCalled();
  });

  it("同一 worktree 重新打开时保留来源与最新合入结果", async () => {
    beginClioraReview({ reviewId, sessionId, worktreePath: repoPath, baseline: null });
    recordClioraMerge(repoPath, mergedOid);
    render(App);
    await openRepo();
    await press("4");
    // 合入结果在审查视图完成栏，作为待 Cliora 复核的声明，与工作区状态分项。
    await waitFor(() =>
      expect(document.querySelector('.review-completion [data-status="git"]')?.textContent).toContain("已合入 " + mergedOid.slice(0, 7)),
    );
    expect(document.querySelector('.review-completion [data-completion-action="return"]')).toBeTruthy();
  });
});

/* ------------------------------------------------------------------ *
 * R5：外壳里的 Markdown 版本阅读。
 * 改动视图、堆叠多文件与历史都把真实来源交给同一个阅读窗口；
 * 阅读窗口与任务弹窗共用一个槽位，关闭后焦点回到触发控件，底下的差异选择不丢。
 * ------------------------------------------------------------------ */
describe("外壳里的 Markdown 版本阅读（R5）", () => {
  const mdPath = "README.md";
  const mdSides = {
    repository: repoPath,
    old: { revision: "index", path: mdPath },
    new: { revision: "worktree", path: mdPath },
  };

  function withMarkdownDiff() {
    const base = mocks.loadDiff.getMockImplementation();
    mocks.loadDiff.mockImplementation(async (repo: string, path: string, staged: boolean, ...rest: unknown[]) =>
      path === mdPath
        ? { ...diffFor(path, staged), document: mdSides }
        : base!(repo, path, staged, ...rest as []));
  }

  async function selectMarkdownDiff() {
    await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
    const row = [...document.querySelectorAll<HTMLElement>(".file-row")].find((item) => item.getAttribute("title") === mdPath);
    expect(row, "夹具里要有 README.md 的改动行").toBeTruthy();
    await fireEvent.click(row!);
    await waitFor(() => expect(document.querySelector(".diff-toolbar")).toBeTruthy());
  }

  it("从改动打开阅读窗口，显示真实来源与正文，关闭后回到触发控件且差异选择不变", async () => {
    withMarkdownDiff();
    render(App);
    await openRepo();
    await selectMarkdownDiff();
    const before = document.querySelectorAll("[data-diff-row]").length;

    const trigger = await screen.findByRole("button", { name: "阅读文档" });
    await fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "阅读文档" });
    expect(within(dialog).getAllByTitle("来源：工作区").length).toBeGreaterThan(0);
    expect(await within(dialog).findByRole("heading", { name: "worktree 版本" })).toBeTruthy();
    expect(mocks.repositoryDocument).toHaveBeenCalledWith(repoPath, { revision: "worktree", path: mdPath }, 4, expect.any(Number), "document");
    // 单槽：阅读窗口是当前唯一打开的任务弹窗。
    expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);
    expect(document.querySelector("[data-task-modal]")?.getAttribute("data-task-modal")).toBe("document");
    expect(mocks.stageFiles).not.toHaveBeenCalled();
    expect(mocks.commitChanges).not.toHaveBeenCalled();

    await fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "阅读文档" })).toBeNull());
    expect(document.activeElement, "焦点回到打开它的按钮").toBe(trigger);
    // 底下的差异还挂在那里：选择、内容与工具栏都没被阅读窗口带走。
    expect(document.querySelectorAll("[data-diff-row]").length).toBe(before);
    expect(document.querySelector('.file-row[title="README.md"]')?.getAttribute("aria-selected")).toBe("true");
  });

  it("删除侧只剩改动前版本时说明缘由，不伪造改动后正文", async () => {
    const base = mocks.loadDiff.getMockImplementation();
    mocks.loadDiff.mockImplementation(async (repo: string, path: string, staged: boolean, ...rest: unknown[]) =>
      path === "docs/start.md"
        ? { ...diffFor(path, staged), document: { repository: repoPath, old: { revision: "HEAD", path }, new: null } }
        : base!(repo, path, staged, ...rest as []));
    render(App);
    await openRepo();
    const row = [...document.querySelectorAll<HTMLElement>(".file-row")].find((item) => item.getAttribute("title") === "docs/start.md");
    await fireEvent.click(row!);
    const trigger = await screen.findByRole("button", { name: "阅读文档" });
    expect(trigger.getAttribute("title")).toContain("改动前");
    await fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "阅读文档" });
    expect(within(dialog).getByText("这个文件在改动后已经不存在，只保留改动前的版本。")).toBeTruthy();
    expect(within(dialog).queryByRole("group", { name: "文档版本" })).toBeNull();
    expect(mocks.repositoryDocument).not.toHaveBeenCalledWith(repoPath, expect.objectContaining({ revision: "worktree" }), expect.anything(), expect.anything(), expect.anything());
  });

  it("堆叠多文件的块标题也能读文档，非 Markdown 文件块没有入口", async () => {
    withMarkdownDiff();
    render(App);
    await openRepo();
    await waitFor(() => expect(document.querySelectorAll(".file-row").length).toBeGreaterThan(1));
    const rows = [...document.querySelectorAll<HTMLElement>(".file-row")];
    const mdRow = rows.find((item) => item.getAttribute("title") === mdPath)!;
    const otherRow = rows.find((item) => item.getAttribute("title") === "src/App.svelte")!;
    // 只选这两个文件：Cmd/Ctrl 点击逐个加入，不把整段范围都选上。
    await fireEvent.click(mdRow);
    await fireEvent.click(otherRow, { ctrlKey: true });
    await waitFor(() => expect(document.querySelector(".multi-stack")).toBeTruthy());
    // 差异要读完那一块才有 document 来源可交给阅读窗口。
    await waitFor(() => expect(document.querySelector('.multi-file[data-path="README.md"] [data-diff-row]')).toBeTruthy());

    const entry = await screen.findByRole("button", { name: `阅读 ${mdPath} 的文档` });    expect(screen.queryByRole("button", { name: "阅读 src/App.svelte 的文档" })).toBeNull();
    await fireEvent.click(entry);
    const dialog = await screen.findByRole("dialog", { name: "阅读文档" });
    expect(within(dialog).getAllByTitle("来源：工作区").length).toBeGreaterThan(0);
    await fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "阅读文档" })).toBeNull());
    // 阅读窗口不改变多选范围：两个文件仍然堆叠在同一份选择里。
    expect(document.querySelector(".multi-stack"), "多选状态没被阅读窗口改变").toBeTruthy();
    expect(document.querySelectorAll(".multi-file").length).toBe(2);
  });

  it("阅读窗口占层时 Ctrl/⌘+Enter 与 Alt+箭头都不落到背景，关闭后原选择与位置不变", async () => {
    withMarkdownDiff();
    render(App);
    await openRepo();
    await selectMarkdownDiff();
    // 先让「提交到本地」在按键前是真正可用的：README.md 已暂存，再把草稿填上。
    const draftBox = screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLTextAreaElement;
    await fireEvent.input(draftBox, { target: { value: "阅读窗口里按下的快捷键不该提交" } });
    await waitFor(() => expect(draftBox.value).toContain("不该提交"));
    const rowsBefore = document.querySelectorAll("[data-diff-row]").length;
    // 位置：差异滚动位置也是「原样恢复」的一部分。
    const scroller = document.querySelector<HTMLElement>(".diff-scroll")!;
    scroller.scrollTop = 96;

    const trigger = await screen.findByRole("button", { name: "阅读文档" });
    await fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "阅读文档" });
    expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);

    // 阅读窗口是任务级 modal 层：Ctrl/⌘+Enter 不能再经外壳创建一次本地提交。
    await press("Enter");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    await tick();
    expect(mocks.commitChanges, "阅读窗口写着只读，Ctrl+Enter 不能真的提交").not.toHaveBeenCalled();
    // Alt+←/→ 也不能改掉 inert 底下的差异选中文件。
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }));
    await tick();
    expect(document.querySelector('.file-row[title="README.md"]')?.getAttribute("aria-selected")).toBe("true");
    expect(dialog.isConnected, "快捷键没有把这一层换掉").toBe(true);
    expect(mocks.stageFiles).not.toHaveBeenCalled();

    // 关闭后焦点回到触发控件，底下的差异选择与内容位置都没有被这一层改过。
    await fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "阅读文档" })).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('.file-row[title="README.md"]')?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelectorAll("[data-diff-row]").length).toBe(rowsBefore);
    expect(document.querySelector<HTMLElement>(".diff-scroll")!.scrollTop).toBe(96);
  });

  it("阅读窗口打开后再打开任务弹窗：单槽只留一层，Esc 关闭后焦点回到阅读入口", async () => {
    withMarkdownDiff();
    render(App);
    await openRepo();
    await selectMarkdownDiff();
    const trigger = await screen.findByRole("button", { name: "阅读文档" });
    await fireEvent.click(trigger);
    const reader = await screen.findByRole("dialog", { name: "阅读文档" });
    expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);

    // 从标题栏进设置：openTask 先把阅读窗口从单槽收起，两层任务 modal 不会叠在一起。
    // 背景已被 Modal 设为 inert/aria-hidden，这里直接派发点击来验证槽位行为（真实点击被 inert 挡住）。
    const settingsEntry = document.querySelector<HTMLButtonElement>(".titlebar-settings")!;
    expect(settingsEntry, "标题栏的设置入口仍在文档里").toBeTruthy();
    await fireEvent.click(settingsEntry);
    await waitFor(() => expect(document.querySelector('[data-task-modal="settings"]')).toBeTruthy());
    expect(document.querySelectorAll("[data-task-modal]")).toHaveLength(1);
    expect(document.querySelector("[data-task-modal]")?.getAttribute("data-task-modal")).toBe("settings");
    expect(reader.isConnected, "阅读窗口已从单槽收起").toBe(false);
    expect(screen.queryByRole("dialog", { name: "阅读文档" })).toBeNull();

    const modal = document.querySelector<HTMLElement>('[data-task-modal="settings"]')!;
    // 收起阅读窗口不能把焦点丢在背景上：焦点要在新一层的卡片里。
    expect(modal.contains(document.activeElement), "焦点进入设置弹窗").toBe(true);
    await fireEvent.keyDown(modal, { key: "Escape" });
    await waitFor(() => expect(document.querySelector("[data-task-modal]")).toBeNull());
    // 被收起的那一层留下的来处就是归还目标：焦点回到「阅读文档」，不落到 body。
    expect(document.activeElement).toBe(trigger);
  });
});
/* ------------------------------------------------------------------ *
 * T3：任务范围的外部变化只撤销受影响路径，其他进度/草稿/真实暂存不变。
 * ------------------------------------------------------------------ */
describe("任务范围的外部变化与进度隔离（T3）", () => {
  const TASK_BASE = "b".repeat(40);
  const TASK_HEAD = "c".repeat(40);

  function taskFixture(generation = 4) {
    return {
      generation,
      worktree: repoPath,
      baselineRef: "main~2",
      baselineOid: TASK_BASE,
      headOid: TASK_HEAD,
      branch,
      commits: [],
      commitCount: 0,
      commitsTruncated: false,
      files: [
        { path: "src/App.svelte", originalPath: null, status: "modified", additions: 4, deletions: 1, binary: false, oldSize: null, newSize: null, untracked: false, unmerged: false, rebuilt: false },
        { path: "src/new.ts", originalPath: null, status: "added", additions: 6, deletions: 0, binary: false, oldSize: null, newSize: null, untracked: true, unmerged: false, rebuilt: false },
      ],
      filesTotal: 2,
      filesTruncated: false,
      additions: 10,
      deletions: 1,
      dirty: true,
      untrackedFiles: 1,
      conflicted: false,
      empty: false,
      rangeVersion: generation > 4 ? "range-2" : "range-1",
      message: "读取成功：最终净改动 2 个文件。",
    };
  }

  it("外部内容变化只撤销受影响路径的标记，其他进度、草稿与真实暂存不变", async () => {
    mocks.taskReview.mockImplementation(async () => taskFixture());
    let changedPath = "";
    mocks.taskReviewToken.mockImplementation(async (_worktree: string, _baseline: string, _head: string, path: string) => ({
      generation: 4,
      path,
      baselineOid: TASK_BASE,
      state: "current" as const,
      token: path === changedPath ? `tok:${path}:changed` : `tok:${path}`,
      status: "modified",
      untracked: false,
      unmerged: false,
      baselineVersion: "tree:abc",
      contentVersion: "worktree:def",
      truncated: false,
      message: "已确认这条路径的当前快照。",
    }));
    mocks.loadTaskDiff.mockImplementation(async (_worktree: string, _base: string, _head: string, relative: string) =>
      diffFor(relative, false),
    );
    render(App);
    await openRepo();
    const taskView = await enterTaskFromCliora(TASK_BASE);
    await within(taskView).findByRole("listbox", { name: "任务文件" });

    // 当前提交草稿：外部刷新与审阅失效都不能清掉它。
    const textarea = document.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    await fireEvent.input(textarea, { target: { value: "保留的提交草稿" } });

    const viewedBox = (path: string) => within(taskView).getAllByRole("checkbox", { name: `已看 ${path}` })[0] as HTMLInputElement;
    for (const path of ["src/App.svelte", "src/new.ts"]) {
      await fireEvent.click(viewedBox(path));
      await waitFor(() => expect(viewedBox(path).checked).toBe(true));
    }

    // 外部变化：只有 src/App.svelte 的内容换了，状态代次前进让任务页重读。
    changedPath = "src/App.svelte";
    mocks.refreshStatus.mockResolvedValue({ ...snapshot, generation: 5 });
    const focus = mocks.listenEvent.mock.calls.find(([name]) => name === "window-focused")![1];
    focus();
    await waitFor(() => expect(viewedBox("src/App.svelte").checked).toBe(false));
    // 另一条标记保留，理由是就地说明的。
    expect(viewedBox("src/new.ts").checked).toBe(true);
    expect(within(taskView).getByRole("alert").textContent).toContain("快照已变化");
    // 草稿、真实暂存范围与写入都没有被审阅失效波及。
    expect(document.querySelector<HTMLTextAreaElement>(".composer textarea")?.value).toBe("保留的提交草稿");
    expect(mocks.stageFiles).not.toHaveBeenCalled();
    expect(mocks.unstageFiles).not.toHaveBeenCalled();
    expect(mocks.commitChanges).not.toHaveBeenCalled();
  });
});


describe("worktree 总览（R3）", () => {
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
  const filterButton = (popover: HTMLElement, label: string) =>
    within(popover).getAllByRole("button").find((button) => (button.textContent ?? "").trim().startsWith(label))!;

  async function openSwitcher() {
    render(App);
    await openRepo();
    return openRepoSwitcher();
  }

  /** 已经渲染并打开仓库的前提下打开弹层：用来对比两次刷新前后的同一份列表。 */
  async function openRepoSwitcher() {
    await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
    return screen.findByRole("dialog", { name: "切换仓库" });
  }

  async function closeSwitcher(popover: HTMLElement) {
    await fireEvent.keyDown(within(popover).getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());
  }

  it("可搜索弹层有输入时第一次按 Esc 清空搜索词，再按一次才关闭弹层", async () => {
    const main = "C:/work/esc-clear";
    useRecent([{ name: "esc-clear", path: main, openedAtMs: 1 }]);
    mocks.repoHeads.mockResolvedValue([]);
    mocks.worktreeOverview.mockResolvedValue({ checkedAtMs: 1_700_001_000_000, items: [] });
    const popover = await openSwitcher();
    const search = within(popover).getByRole("combobox") as HTMLInputElement;
    await fireEvent.input(search, { target: { value: "esc-clear" } });
    expect(search.value).toBe("esc-clear");
    await fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe("");
    expect(screen.getByRole("dialog", { name: "切换仓库" })).toBe(popover);
    await fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());
  });

  it("扫描未完成时反复打开只读一次，完成后再打开仍刷新", async () => {
    const main = "C:/work/shared-scan";
    useRecent([{ name: "shared-scan", path: main, openedAtMs: 1 }]);
    let finish!: (value: unknown) => void;
    mocks.worktreeOverview.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    let popover = await openSwitcher();
    await closeSwitcher(popover);
    popover = await openRepoSwitcher();
    expect(mocks.worktreeOverview).toHaveBeenCalledTimes(1);
    finish({ checkedAtMs: 1_700_001_000_000, items: [item({ path: main, dirty: true, changed: 7 })] });
    await waitFor(() => expect(row(popover, main)?.textContent).toContain("有改动 7"));
    await closeSwitcher(popover);
    mocks.worktreeOverview.mockResolvedValueOnce({ checkedAtMs: 1_700_001_100_000, items: [item({ path: main })] });
    popover = await openRepoSwitcher();
    await waitFor(() => expect(row(popover, main)?.textContent).toContain("干净"));
    expect(mocks.worktreeOverview).toHaveBeenCalledTimes(2);
  });

  it("大工作区组关闭后只保留一批缓存，再打开能从最新总览恢复整组", async () => {
    const main = "C:/work/cache-budget";
    useRecent([{ name: "cache-budget", path: main, openedAtMs: 1 }]);
    const items = [item({ path: main }), ...Array.from({ length: 1500 }, (_, i) =>
      item({ path: main + "-" + i, mainPath: main, linked: true, recent: false }))];
    const overview = { items, checkedAtMs: 10 };
    mocks.worktreeOverview.mockResolvedValueOnce(overview);
    let popover = await openSwitcher();
    const groupSize = () => popover.querySelector(".rs-group-count")?.textContent;
    await waitFor(() => expect(groupSize()).toBe("1501 个工作区"));
    await closeSwitcher(popover);
    let finish!: (result: typeof overview) => void;
    mocks.worktreeOverview.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    popover = await openRepoSwitcher();
    expect(groupSize()).toBe("600 个工作区");
    finish(overview);
    await waitFor(() => expect(groupSize()).toBe("1501 个工作区"));
  });

  it("已关闭弹层的迟到响应不回写模块缓存", async () => {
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
  });

  it("按主仓库分组去重，同名仓库靠完整路径区分，缺失的最近项仍然保留", async () => {
    const main = "C:/work/app";
    const feature = "C:/work/app-feature";
    const twin = "D:/archive/app";
    const gone = "C:/work/gone";
    useRecent([
      { name: "app", path: main, openedAtMs: 4 },
      { name: "app", path: twin, openedAtMs: 3 },
      { name: "gone", path: gone, openedAtMs: 2 },
    ]);
    mocks.repoHeads.mockResolvedValue([
      { path: main, branch: "main", detached: null, missing: false, worktree: false, mainPath: null },
      { path: twin, branch: "main", detached: null, missing: false, worktree: false, mainPath: null },
      { path: gone, branch: null, detached: null, missing: true, worktree: false, mainPath: null },
    ]);
    mocks.worktreeOverview.mockResolvedValue({
      checkedAtMs: 1_700_000_000_500,
      items: [
        item({ path: main, branch: "main", mainPath: main, checkedAtMs: 1_700_000_000_500 }),
        item({ path: feature, branch: "feature/x", mainPath: main, linked: true, recent: false, dirty: true, changed: 2, checkedAtMs: 1_700_000_000_500 }),
        item({ path: twin, branch: "main", mainPath: twin, checkedAtMs: 1_700_000_000_500 }),
        item({ path: gone, mainPath: null, status: "missing", missing: true, dirty: null, changed: null, note: "目录已不存在" }),
      ],
    });

    const popover = await openSwitcher();
    await waitFor(() => expect(options(popover)).toHaveLength(5));
    // 打开中的 demo 也在最近列表里；同一路径只出现一次，枚举出来的 feature 补进主仓库那一组，
    // 缺失项按原路径保留。
    expect(options(popover).map((option) => option.dataset.worktreePath)).toEqual([repoPath, main, feature, twin, gone]);
    // 只有真有两个工作区的组才有分组头，且它不可选。
    const headers = [...popover.querySelectorAll<HTMLElement>("[data-group-row]")];
    expect(headers).toHaveLength(1);
    expect(headers[0].textContent).toContain("2 个工作区");
    expect(headers[0].textContent).toContain("C:/work/app");
    expect(headers[0].getAttribute("role")).toBe("presentation");
    // 同名仓库用完整路径，附属工作区标出归属。
    expect(row(popover, main)?.querySelector(".repo-path-full")?.textContent).toBe(main);
    expect(row(popover, twin)?.querySelector(".repo-path-full")?.textContent).toBe(twin);
    expect(row(popover, feature)?.querySelector(".repo-worktree")?.textContent).toContain("app");
    // 缺失项只剩「目录不存在 + 状态未知·目录缺失」，没有伪造的数字。
    const missing = row(popover, gone)!;
    expect(missing.querySelector(".repo-head.missing")?.textContent).toContain("目录不存在");
    expect(missing.querySelector('[data-worktree-state="missing"]')?.textContent).toContain("状态未知·目录缺失");
    expect(missing.textContent).toContain("目录已不存在");
    expect(missing.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("状态还在读取时也能搜索并直接切换", async () => {
    const busy = "C:/work/busy";
    const busyTwin = "D:/archive/busy";
    let finishOverview!: (value: unknown) => void;
    mocks.worktreeOverview.mockReturnValueOnce(new Promise((resolve) => (finishOverview = resolve)));
    useRecent([
      { name: "busy", path: busy, openedAtMs: 2 },
      { name: "busy", path: busyTwin, openedAtMs: 1 },
    ]);
    mocks.repoHeads.mockResolvedValue([]);

    const popover = await openSwitcher();
    expect(popover.textContent).toContain("正在读取各工作区的状态");
    const search = within(popover).getByRole("combobox") as HTMLInputElement;
    await fireEvent.input(search, { target: { value: "archive" } });
    await waitFor(() => expect(options(popover)).toHaveLength(1));
    await fireEvent.click(options(popover)[0]);
    await waitFor(() => expect(mocks.openRepository).toHaveBeenLastCalledWith(busyTwin, expect.any(Number)));
    finishOverview({ checkedAtMs: 1_700_000_000_950, items: [] });
  });

  it("筛选与搜索可组合，计数只认真实状态", async () => {
    const main = "C:/work/panel";
    const feature = "C:/work/panel-feature";
    const twin = "D:/archive/panel";
    useRecent([
      { name: "panel", path: main, openedAtMs: 2 },
      { name: "panel", path: twin, openedAtMs: 1 },
    ]);
    mocks.repoHeads.mockResolvedValue([]);
    mocks.worktreeOverview.mockResolvedValue({
      checkedAtMs: 1_700_000_000_900,
      items: [
        item({ path: main, branch: "main", mainPath: main, dirty: true, changed: 3, conflicted: 1, ahead: 1, checkedAtMs: 1_700_000_000_900 }),
        item({ path: feature, branch: "feature/x", mainPath: main, linked: true, recent: false, ahead: 2, checkedAtMs: 1_700_000_000_900 }),
        item({ path: twin, branch: "main", mainPath: twin, checkedAtMs: 1_700_000_000_900 }),
      ],
    });
    const reopened = await openSwitcher();
    await waitFor(() => expect(row(reopened, main)?.textContent).toContain("冲突 1"));
    expect(row(reopened, main)?.textContent).toContain("有改动 3");
    expect(row(reopened, main)?.textContent).toContain("待推送 1");
    // 远程没有被实时核对过：文案只能是「远程未核」，不能把本地 upstream 当远端真相。
    expect(row(reopened, main)?.textContent).toContain("远程未核");
    expect(row(reopened, main)?.querySelector('[data-worktree-remote="none"]')).toBeTruthy();
    expect(reopened.textContent).not.toContain("Agent");

    // 筛选条按真实状态计数：worktree 1、有改动 1、有冲突 1、同步待处理 2。
    expect(filterButton(reopened, "worktree").textContent).toContain("1");
    expect(filterButton(reopened, "有改动").textContent).toContain("1");
    expect(filterButton(reopened, "有冲突").textContent).toContain("1");
    expect(filterButton(reopened, "同步待处理").textContent).toContain("2");

    await fireEvent.click(filterButton(reopened, "有冲突"));
    await waitFor(() => expect(options(reopened)).toHaveLength(1));
    expect(options(reopened)[0].dataset.worktreePath).toBe(main);

    // 筛选与关键字叠加：分支/路径都能搜到附属工作区。
    await fireEvent.click(filterButton(reopened, "worktree"));
    const field = within(reopened).getByRole("combobox") as HTMLInputElement;
    await fireEvent.input(field, { target: { value: "feature" } });
    await waitFor(() => expect(options(reopened)).toHaveLength(1));
    expect(options(reopened)[0].dataset.worktreePath).toBe(feature);

    // 组合无结果与「读取失败」是两种不同文案。
    await fireEvent.input(field, { target: { value: "没有这个东西" } });
    await waitFor(() =>
      expect(reopened.querySelector("[data-worktree-empty]")?.textContent).toContain("没有符合当前搜索与筛选"),
    );
  });

  it("状态读取失败时保留上次结果并带上它自己的读取时间", async () => {
    const main = "C:/work/legacy";
    useRecent([{ name: "legacy", path: main, openedAtMs: 1 }]);
    mocks.repoHeads.mockResolvedValue([]);
    mocks.worktreeOverview.mockResolvedValueOnce({
      checkedAtMs: 1_700_000_111_000,
      items: [item({ path: main, branch: "main", mainPath: main, dirty: true, changed: 3, checkedAtMs: 1_700_000_111_000 })],
    });
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
    let popover = await screen.findByRole("dialog", { name: "切换仓库" });
    await waitFor(() => expect(row(popover, main)?.textContent).toContain("有改动 3"));
    await fireEvent.keyDown(within(popover).getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换仓库" })).toBeNull());

    mocks.worktreeOverview.mockRejectedValueOnce({ code: "status_failed", message: "无法读取仓库状态。" });
    await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
    popover = await screen.findByRole("dialog", { name: "切换仓库" });
    await waitFor(() =>
      expect(popover.querySelector('[data-worktree-status="failed"]')?.textContent).toContain("无法读取仓库状态"),
    );
    // 上次结果仍然在，且时间取自它自己被读取的那一刻。
    expect(row(popover, main)?.textContent).toContain("有改动 3");
    expect(row(popover, main)?.textContent).toContain("状态读取于");
    expect(popover.textContent).not.toContain("正在读取各工作区的状态");
  });

  it("状态读取失败后就地说明原因并给出重新读取，重试成功后说明行消失", async () => {
    const main = "C:/work/retry";
    useRecent([{ name: "retry", path: main, openedAtMs: 1 }]);
    mocks.repoHeads.mockResolvedValue([]);
    mocks.worktreeOverview.mockResolvedValueOnce({
      checkedAtMs: 1_700_000_333_000,
      items: [item({ path: main, branch: "main", mainPath: main, dirty: true, changed: 2, checkedAtMs: 1_700_000_333_000 })],
    });
    const first = await openSwitcher();
    await waitFor(() => expect(row(first, main)?.textContent).toContain("有改动 2"));
    await closeSwitcher(first);

    // 第二次打开读取失败：原因写在正文里（不靠 tooltip），并带一个点得到的恢复入口。
    mocks.worktreeOverview.mockRejectedValueOnce({ code: "status_failed", message: "无法读取仓库状态。" });
    const popover = await openRepoSwitcher();
    const note = await waitFor(() => {
      const found = popover.querySelector<HTMLElement>('[data-worktree-status="failed"]');
      expect(found?.textContent).toContain("无法读取仓库状态");
      return found!;
    });
    expect(note.textContent).toContain("状态读取失败");
    expect(note.querySelector("[data-worktree-status-retry]")).toBeTruthy();
    // 失败不等于清空：上次读到的结果仍在原处。
    expect(row(popover, main)?.textContent).toContain("有改动 2");

    mocks.worktreeOverview.mockResolvedValueOnce({
      checkedAtMs: 1_700_000_444_000,
      items: [item({ path: main, branch: "main", mainPath: main, dirty: true, changed: 5, checkedAtMs: 1_700_000_444_000 })],
    });
    await fireEvent.click(popover.querySelector<HTMLElement>("[data-worktree-status-retry]")!);
    await waitFor(() => expect(row(popover, main)?.textContent).toContain("有改动 5"));
    await waitFor(() => expect(popover.querySelector('[data-worktree-status="failed"]')).toBeNull());
    expect(mocks.worktreeOverview).toHaveBeenCalledTimes(3);
  });

  it("迟到的总览不会把已经不在最近列表里的路径放回来", async () => {
    const kept = "C:/work/kept";
    const orphan = "C:/work/orphan";
    let finishOverview!: (value: unknown) => void;
    mocks.worktreeOverview.mockReturnValueOnce(new Promise((resolve) => (finishOverview = resolve)));
    useRecent([{ name: "kept", path: kept, openedAtMs: 1 }]);
    mocks.repoHeads.mockResolvedValue([]);
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: /^当前仓库/ }));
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
  });

  it("键盘能选到枚举出来的工作区并按它的路径切换，删除保护不变", async () => {
    const main = "C:/work/team";
    const feature = "C:/work/team-feature";
    useRecent([{ name: "team", path: main, openedAtMs: 1 }]);
    mocks.repoHeads.mockResolvedValue([]);
    mocks.worktreeOverview.mockResolvedValue({
      checkedAtMs: 1_700_000_333_000,
      items: [
        item({ path: main, branch: "main", mainPath: main, locked: true, checkedAtMs: 1_700_000_333_000 }),
        item({ path: feature, branch: "team/feature", mainPath: main, linked: true, recent: false, checkedAtMs: 1_700_000_333_000 }),
      ],
    });
    const popover = await openSwitcher();
    // demo（当前打开）+ team 主仓库 + 枚举出来的附属工作区。
    await waitFor(() => expect(options(popover)).toHaveLength(3));
    expect(row(popover, main)?.textContent).toContain("已锁定");
    // 锁定项的删除入口仍交给后端拒绝，界面不隐藏也不需要新规则。
    expect(screen.getByRole("button", { name: "删除工作区 team-feature" })).toBeTruthy();

    const search = within(popover).getByRole("combobox");
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(popover.querySelector(".switcher-option.active")?.getAttribute("data-worktree-path")).toBe(feature);
    await fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(mocks.openRepository).toHaveBeenLastCalledWith(feature, expect.any(Number)));
  });

  it("项目切换器不显示已审阅统计：会话里有任务审阅记录也不出现计数或眼睛标记", async () => {
    const main = "C:/work/progress";
    useRecent([{ name: "progress", path: main, openedAtMs: 1 }]);
    mocks.repoHeads.mockResolvedValue([]);
    mocks.worktreeOverview.mockResolvedValue({
      checkedAtMs: 1_700_000_444_000,
      items: [item({ path: main, branch: "main", mainPath: main, checkedAtMs: 1_700_000_444_000 })],
    });
    // 本会话里真的在审查视图标记过两个文件：项目切换器仍然不报告审阅统计。
    markReviewedIn({ worktree: main, scope: taskReviewScope("a".repeat(40)) }, "src/a.ts", "tok-1");
    markReviewedIn({ worktree: main, scope: taskReviewScope("a".repeat(40)) }, "src/b.ts", "tok-2");

    const popover = await openSwitcher();
    await waitFor(() => expect(row(popover, main)).toBeTruthy());
    expect(row(popover, main)?.textContent).not.toContain("已审阅");
    expect(row(popover, main)?.getAttribute("aria-label") ?? "").not.toContain("已审阅");
    expect(popover.querySelector(".rs-chip.accent")).toBeNull();
    expect(popover.textContent).not.toContain("完成度");
    expect(popover.textContent).not.toContain("Agent");
  });

  it("附属工作区被删除后重开总览不再出现它，也不能再打开或删除", async () => {
    const main = "C:/work/gone-wt";
    const feature = "C:/work/gone-wt-feature";
    useRecent([{ name: "gone-wt", path: main, openedAtMs: 1 }]);
    mocks.repoHeads.mockResolvedValue([]);
    mocks.worktreeOverview.mockResolvedValueOnce({
      checkedAtMs: 1_700_000_500_000,
      items: [
        item({ path: main, branch: "main", mainPath: main, dirty: true, changed: 2, checkedAtMs: 1_700_000_500_000 }),
        item({
          path: feature,
          branch: "old-branch",
          mainPath: main,
          linked: true,
          recent: false,
          checkedAtMs: 1_700_000_500_000,
        }),
      ],
    });
    render(App);
    await openRepo();
    let popover = await openRepoSwitcher();
    await waitFor(() => expect(row(popover, feature)?.textContent).toContain("old-branch"));
    expect(screen.getByRole("button", { name: "删除工作区 gone-wt-feature" })).toBeTruthy();
    await closeSwitcher(popover);

    // 这个 worktree 已经在别处被删除：权威枚举只剩主仓库。
    mocks.worktreeOverview.mockResolvedValueOnce({
      checkedAtMs: 1_700_000_600_000,
      items: [item({ path: main, branch: "main", mainPath: main, checkedAtMs: 1_700_000_600_000 })],
    });
    popover = await openRepoSwitcher();
    await waitFor(() => expect(row(popover, main)?.textContent).toContain("干净"));
    // 旧分支、旧 dirty 与旧时间都不能继续出现，也不能还能打开或删除。
    await waitFor(() => expect(row(popover, feature)).toBeNull());
    expect(popover.textContent).not.toContain("old-branch");
    expect(options(popover)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "删除工作区 gone-wt-feature" })).toBeNull();
  });

  it("异步状态落地后键盘当前项按路径保持，不随下标漂移", async () => {
    const alpha = "C:/work/alpha";
    const beta = "C:/work/beta";
    const extra = "C:/work/alpha-extra";
    let finishOverview!: (value: unknown) => void;
    mocks.worktreeOverview.mockReturnValueOnce(new Promise((resolve) => (finishOverview = resolve)));
    useRecent([
      { name: "alpha", path: alpha, openedAtMs: 3 },
      { name: "beta", path: beta, openedAtMs: 2 },
    ]);
    mocks.repoHeads.mockResolvedValue([]);
    const popover = await openSwitcher();
    const search = within(popover).getByRole("combobox");
    // demo（当前打开）+ alpha + beta；默认项落在第一个能切过去的仓库上。
    await waitFor(() => expect(options(popover)).toHaveLength(3));
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(popover.querySelector(".switcher-option.active")?.getAttribute("data-worktree-path")).toBe(beta);

    // 总览落地：alpha 组多出一个附属工作区，新行插在当前项之前。
    finishOverview({
      checkedAtMs: 1_700_000_700_000,
      items: [
        item({ path: alpha, branch: "main", mainPath: alpha, checkedAtMs: 1_700_000_700_000 }),
        item({
          path: extra,
          branch: "extra-branch",
          mainPath: alpha,
          linked: true,
          recent: false,
          checkedAtMs: 1_700_000_700_000,
        }),
        item({ path: beta, branch: "main", mainPath: beta, checkedAtMs: 1_700_000_700_000 }),
      ],
    });
    await waitFor(() => expect(options(popover)).toHaveLength(4));
    // 当前项还是那个 beta：按路径找回，不跟着数字下标漂到新插入的行上。
    expect(popover.querySelector(".switcher-option.active")?.getAttribute("data-worktree-path")).toBe(beta);
  });

  it("这次刷新没有确认到的缓存项标过期，而不是继续冒充当前状态", async () => {
    const main = "C:/work/stale-wt";
    const feature = "C:/work/stale-wt-feature";
    useRecent([{ name: "stale-wt", path: main, openedAtMs: 1 }]);
    mocks.repoHeads.mockResolvedValue([]);
    mocks.worktreeOverview.mockResolvedValueOnce({
      checkedAtMs: 1_700_000_800_000,
      items: [
        item({ path: main, branch: "main", mainPath: main, checkedAtMs: 1_700_000_800_000 }),
        item({
          path: feature,
          branch: "feat",
          mainPath: main,
          linked: true,
          recent: false,
          dirty: true,
          changed: 1,
          checkedAtMs: 1_700_000_800_000,
        }),
      ],
    });
    render(App);
    await openRepo();
    let popover = await openRepoSwitcher();
    await waitFor(() => expect(row(popover, feature)?.textContent).toContain("有改动 1"));
    expect(popover.querySelector("[data-worktree-stale]")).toBeNull();
    await closeSwitcher(popover);

    // 这次主仓库只回未知：附属工作区没有被确认，不能继续当作当前状态。
    mocks.worktreeOverview.mockResolvedValueOnce({
      checkedAtMs: 1_700_000_900_000,
      items: [
        item({
          path: main,
          branch: "main",
          mainPath: main,
          status: "unknown",
          dirty: null,
          changed: null,
          note: "无法读取这个工作区的状态。",
          checkedAtMs: null,
        }),
      ],
    });
    popover = await openRepoSwitcher();
    await waitFor(() => expect(popover.querySelector('[data-worktree-stale="' + feature + '"]')).toBeTruthy());
    // 旧读数还在，但它带的是自己那次的时间，没有被刷新成当前。
    expect(row(popover, feature)?.textContent).toContain("状态读取于");
  });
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

  it("搜索文件内容：筛选框回车、命令面板的关键词与 Ctrl+Shift+F 都进入全文搜索", async () => {
    mocks.repositoryContentSearch.mockImplementation(async (_repo, query) => ({
      generation: 4,
      query,
      scope: "repository",
      scopePath: null,
      matches: [],
      filesScanned: 1,
      skipped: [],
      skippedFiles: 0,
      truncated: false,
      textTruncated: false,
      message: null,
    }));
    await openFilesView();
    const contentInput = () => document.getElementById("file-content-search") as HTMLInputElement | null;

    // 筛选框里的词回车后换成搜文件内容，同一个词带进去。
    const filter = screen.getByRole("textbox", { name: "过滤文件树" });
    await fireEvent.input(filter, { target: { value: "render" } });
    await fireEvent.keyDown(filter, { key: "Enter" });
    await waitFor(() => expect(contentInput()?.value).toBe("render"));
    await waitFor(() => expect(mocks.repositoryContentSearch.mock.calls.some((call) => call[1] === "render")).toBe(true));
    await fireEvent.click(screen.getByRole("button", { name: "关闭搜索" }));
    await screen.findByRole("tree", { name: "仓库文件" });

    // 命令面板：没有命令匹配时，「在文件内容中搜索」就是第一条，回车即搜。
    await press("k");
    const palette = await screen.findByRole("dialog", { name: "命令面板" });
    await fireEvent.input(within(palette).getByRole("combobox", { name: "搜索命令" }), { target: { value: "zq_marker" } });
    const options = within(palette).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[0].textContent).toContain("在文件内容中搜索“zq_marker”");
    await fireEvent.keyDown(palette, { key: "Enter" });
    await waitFor(() => expect(contentInput()?.value).toBe("zq_marker"));
    await waitFor(() => expect(mocks.repositoryContentSearch.mock.calls.some((call) => call[1] === "zq_marker")).toBe(true));
    await fireEvent.click(screen.getByRole("button", { name: "关闭搜索" }));
    await screen.findByRole("tree", { name: "仓库文件" });

    // Ctrl+Shift+F 直接打开全文搜索并把焦点放进输入框。
    (document.activeElement as HTMLElement | null)?.blur?.();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true, bubbles: true }));
    await waitFor(() => expect(document.activeElement?.id).toBe("file-content-search"));
  });

  it("新建文件成功后按原仓库的新代次刷新，并选中新目标", async () => {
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
  });

  it("失败保留表单与已填内容，不假装成功也不刷新", async () => {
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
  });

  it("写入在途时同一次提交不会发送两次", async () => {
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
  });

  it("跨视图和文件内使用同一组后退前进记录，新文件替换前进路径", async () => {
    serveDirectory(() => [directoryEntry("README.md"), directoryEntry("a.txt"), directoryEntry("b.txt")]);
    render(App);
    await openRepo();
    await press("3");
    const tree = await screen.findByRole("tree", { name: "仓库文件" });
    await fireEvent.click(await within(tree).findByRole("treeitem", { name: /README.md/ }));
    await fireEvent.click(row(tree, "a.txt"));
    const back = document.querySelector<HTMLButtonElement>('[data-navigate="back"]')!;
    const forward = document.querySelector<HTMLButtonElement>('[data-navigate="forward"]')!;
    await waitFor(() => expect(back.disabled).toBe(false));
    await fireEvent.click(back);
    await waitFor(() => expect(row(tree, "README.md").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(back.disabled).toBe(false));
    await fireEvent.click(back);
    await waitFor(() => expect(document.querySelector('[data-view-scope="changes"][data-active="true"]')).toBeTruthy());
    expect(back.disabled).toBe(true);
    await waitFor(() => expect(forward.disabled).toBe(false));
    await fireEvent.click(forward);
    await waitFor(() => expect(row(tree, "README.md").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(forward.disabled).toBe(false));
    await fireEvent.click(forward);
    await waitFor(() => expect(row(tree, "a.txt").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(back.disabled).toBe(false));
    await fireEvent.click(back);
    await waitFor(() => expect(row(tree, "README.md").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(forward.disabled).toBe(false));
    await fireEvent.click(row(tree, "b.txt"));
    expect(forward.disabled).toBe(true);
  });

  it("文件内的逐行追溯也能前进后退，回到文件内容时不会自动重新打开", async () => {
    mocks.blameView.mockResolvedValue({ generation: 4, text: [], blame: null });
    const tree = await openFilesView();
    await fireEvent.click(row(tree, "README.md"));
    await fireEvent.click(await screen.findByRole("button", { name: "追溯" }));
    await screen.findByLabelText("README.md 的逐行追溯");
    const back = document.querySelector<HTMLButtonElement>('[data-navigate="back"]')!;
    const forward = document.querySelector<HTMLButtonElement>('[data-navigate="forward"]')!;
    await fireEvent.click(back);
    await waitFor(() => expect(forward.disabled).toBe(false));
    expect(document.querySelector(".blame-pane")).toBeNull();
    expect(row(tree, "README.md").getAttribute("aria-selected")).toBe("true");
    await fireEvent.click(forward);
    await screen.findByLabelText("README.md 的逐行追溯");
    expect(mocks.blameView).toHaveBeenCalledTimes(2);
  });

  it("后退时取消离开未保存编辑，保留原草稿与导航记录", async () => {
    const tree = await openFilesView();
    await fireEvent.click(row(tree, "README.md"));
    await fireEvent.click(await screen.findByRole("button", { name: "编辑这个工作区文件" }));
    const text = await screen.findByLabelText("README.md 编辑内容") as HTMLTextAreaElement;
    await fireEvent.input(text, { target: { value: "# 保留草稿" } });
    const back = document.querySelector<HTMLButtonElement>('[data-navigate="back"]')!;
    await fireEvent.click(back);
    const dialog = await screen.findByRole("dialog", { name: "有未保存的编辑" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(back.disabled).toBe(false));
    expect(text.value).toBe("# 保留草稿");
    expect(document.querySelector('[data-view-scope="files"][data-active="true"]')).toBeTruthy();
  });

  it("目标有未保存草稿时移动与删除都被阻止，草稿、磁盘与 Git 状态不变", async () => {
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
  });

  it("删除成功后清掉指向目标的选中并回到可用的父目录上下文", async () => {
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
  });

  it("删除确认里取消勾选回收站后，同一个删除命令带上永久标记", async () => {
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
  });

  it("多选删除一次提交整批路径，不让每个文件各抢一次写锁", async () => {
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
  });

  it("成功后的旧代次快照迟到时不把文件树退回上一次的状态", async () => {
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
  });
});

describe("项目内跨仓阅读与提交草稿", () => {
  it("A→B→A 恢复选择、视图与提交草稿，并在取消旧读取后才打开目标", async () => {
    const other = "C:/work/other";
    useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: other, openedAtMs: 2 }]);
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
    const input = document.querySelector<HTMLTextAreaElement>(".composer textarea") ?? screen.getByRole("textbox", { name: /提交说明/ });
    await fireEvent.input(input, { target: { value: "只属于 A 的提交说明" } });
    async function switchTo(name: string, path: string) {
      await fireEvent.click(screen.getByRole("button", { name: /当前仓库/ }));
      const popover = await screen.findByRole("dialog", { name: "切换仓库" });
      await fireEvent.click(within(popover).getByRole("option", { name: new RegExp(name) }));
      await waitFor(() => expect(mocks.openRepository).toHaveBeenLastCalledWith(path, expect.any(Number)));
      await waitFor(() => expect(screen.getByRole("button", { name: `当前仓库 ${name}` })).toBeTruthy());
      await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());
    }
    await press("3");
    expect(document.querySelector<HTMLButtonElement>('[data-navigate="back"]')?.disabled).toBe(false);
    await press("1");
    await switchTo("other", other);
    expect(document.querySelector<HTMLButtonElement>('[data-navigate="back"]')?.disabled).toBe(true);
    expect((document.querySelector(".composer textarea") as HTMLTextAreaElement)?.value ?? "").not.toContain("只属于 A");
    expect(mocks.saveDraft).toHaveBeenCalledWith(repoPath, "只属于 A 的提交说明");
    await switchTo("demo", repoPath);
    await waitFor(() => expect((document.querySelector(".composer textarea") as HTMLTextAreaElement)?.value).toBe("只属于 A 的提交说明"));
    expect(document.querySelector('.file-row[aria-selected="true"]')?.getAttribute("title")).toBe("src/app.css");
    expect(mocks.cancelReads.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.openRepository.mock.invocationCallOrder.at(-1)!);
  });
});

it("重新打开时旧改动选择失效会说明原因，提交草稿仍保留", async () => {
  const other = "C:/work/other";
  useRecent([{ name: "demo", path: repoPath, openedAtMs: 1 }, { name: "other", path: other, openedAtMs: 2 }]);
  let aRemoved = false;
  const saved = new Map<string, string>();
  mocks.saveDraft.mockImplementation(async (path: string, message: string) => { saved.set(path, message); });
  mocks.openRepository.mockImplementation(async (path: string) => ({
    summary: { name: path === repoPath ? "demo" : "other", path }, generation: 4,
    snapshot: path === repoPath && aRemoved ? { ...snapshot, files: [] } : snapshot,
    draft: saved.get(path) ?? "", watchDegraded: false,
  }));
  render(App); await openRepo();
  await fireEvent.input(screen.getByRole("textbox", { name: "提交说明草稿" }), { target: { value: "保留说明" } });
  async function switchTo(name: string) {
    await fireEvent.click(screen.getByRole("button", { name: /当前仓库/ }));
    const menu = await screen.findByRole("dialog", { name: "切换仓库" });
    await fireEvent.click(within(menu).getByRole("option", { name: new RegExp(name) }));
    await waitFor(() => expect(screen.getByRole("button", { name: `当前仓库 ${name}` })).toBeTruthy());
  }
  await switchTo("other");
  aRemoved = true;
  await switchTo("demo");
  await waitFor(() => expect(document.body.textContent).toContain("上次选中的 src/App.svelte 已不在当前改动列表中"));
  expect((screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLTextAreaElement).value).toBe("保留说明");
});


it.each([0, 650])("返修：新草稿等待 %d 毫秒后忘记当前仓库并从项目重开，不被旧阅读缓存覆盖", async (delay) => {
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
    await fireEvent.click(screen.getByRole("button", { name: /当前仓库/ }));
    const menu = await screen.findByRole("dialog", { name: "切换仓库" });
    await fireEvent.click(menu.querySelector<HTMLElement>(`[data-worktree-path="${path}"]`)!);
    await waitFor(() => expect(screen.getByRole("button", { name: `当前仓库 ${name}` })).toBeTruthy());
  }
  const input = () => screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLTextAreaElement;
  await fireEvent.input(input(), { target: { value: "A-old" } });
  await switchTo(other, "other");
  await switchTo(repoPath, "demo");
  await fireEvent.input(input(), { target: { value: "A-new-preserve" } });
  if (delay) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    expect(saved.get(repoPath)).toBe("A-new-preserve");
  }
  await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
  await fireEvent.click(await screen.findByRole("button", { name: "从列表移除 demo" }));
  await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
  await fireEvent.click(document.querySelector<HTMLButtonElement>(".welcome-recent button")!);
  await waitFor(() => expect(screen.getByRole("button", { name: "当前仓库 other" })).toBeTruthy());
  await pickMenu("业务项目", projectId);
  await switchTo(repoPath, "demo");
  await waitFor(() => expect(input().value).toBe("A-new-preserve"));
  await switchTo(other, "other");
  expect(saved.get(repoPath)).toBe("A-new-preserve");
});

it("项目范围里点移除：从项目名单删掉这一行（目录已不存在也能删），不再只清最近记录", async () => {
  const gone = "C:/work/gone-worktree";
  const projectId = "22222222-2222-4222-8222-222222222222";
  const hostId = "11111111-1111-4111-8111-111111111111";
  const manifest = {
    schemaVersion: 1 as const, workspaceId: projectId, name: "项目 P", revision: 3,
    repositories: [
      { id: "repo-0", name: "demo", locations: [{ hostId, path: repoPath }] },
      { id: "repo-1", name: "gone-worktree", locations: [{ hostId, path: gone }] },
    ],
  };
  const project = (repositories: typeof manifest.repositories) => ({
    hostId, projects: [{ manifest: { ...manifest, repositories }, sourcePath: null, digest: null, error: null, favorites: [], bindings: {} }],
  });
  mocks.repoHeads.mockResolvedValue([]);
  mocks.workspaceList.mockResolvedValue(project(manifest.repositories));
  mocks.workspaceUpdate.mockImplementation(async (next: typeof manifest) => project(next.repositories));
  render(App);
  await openRepo();
  await pickMenu("业务项目", projectId);
  await fireEvent.click(screen.getByRole("button", { name: /当前仓库/ }));
  await fireEvent.click(await screen.findByRole("button", { name: "从项目移除 gone-worktree" }));
  await waitFor(() => expect(mocks.workspaceUpdate).toHaveBeenCalledTimes(1));
  const [sent, revision] = mocks.workspaceUpdate.mock.calls[0];
  expect(revision).toBe(3);
  expect(sent.repositories.map((repo: { id: string }) => repo.id)).toEqual(["repo-0"]);
  // 不在最近列表里的成员不必去清最近记录。
  expect(mocks.forgetRecent).not.toHaveBeenCalledWith(gone);
  await waitFor(() => expect(document.querySelector(`[data-worktree-path="${gone}"]`)).toBeNull());
});

it("当前检出直接属于所选项目时不再探测所有成员的 HEAD", async () => {
  const projectId = "22222222-2222-4222-8222-222222222222";
  const hostId = "11111111-1111-4111-8111-111111111111";
  const repositories = Array.from({ length: 400 }, (_, index) => ({
    id: `repo-${index}`, name: `成员 ${index}`, locations: [{ hostId, path: index === 399 ? repoPath : `/workspace/${index}` }],
  }));
  mocks.workspaceList.mockResolvedValue({ hostId, projects: [{ manifest: {
    schemaVersion: 1, workspaceId: projectId, name: "项目 P", revision: 1, repositories,
  }, sourcePath: null, digest: null, error: null, favorites: [], bindings: {} }] });
  render(App);
  await openRepo();
  mocks.repoHeads.mockClear();
  await pickMenu("业务项目", projectId);
  await waitFor(() => expect(document.querySelector(".project-context-path")?.textContent).toContain("成员 399"));
  expect(mocks.repoHeads).not.toHaveBeenCalled();
});

it("返修：名单待处理与项目外同时成立时，标题栏标签的配色按同一顺序判定（名单问题优先）", async () => {
  const projectId = "22222222-2222-4222-8222-222222222222";
  const hostId = "11111111-1111-4111-8111-111111111111";
  mocks.repoHeads.mockResolvedValue([]);
  // 项目名单读不到（error），当前仓库又不在留存名单里：两种异常同时成立。
  // 文字取「名单待处理」，配色也必须指向 broken；按 projectOutside 决定就会给出项目外的蓝色。
  mocks.workspaceList.mockResolvedValue({ hostId, projects: [{ manifest: {
    schemaVersion: 1, workspaceId: projectId, name: "项目 P", revision: 1,
    repositories: [{ id: "repo-0", name: "other", locations: [{ hostId, path: "C:/work/other" }] }],
  }, sourcePath: null, digest: null, error: "项目清单无法读取：源文件已移动", favorites: [], bindings: {} }] });
  render(App); await openRepo();
  await pickMenu("业务项目", projectId);
  const tag = await waitFor(() => {
    const found = document.querySelector<HTMLElement>(".project-chip-tag");
    if (!found) throw new Error("标题栏没有项目标签");
    return found;
  });
  expect(tag.textContent).toBe("名单待处理");
  expect(tag.dataset.projectScopeTag).toBe("broken");
  // 仓库弹层顶部的说明与标签同一判定：说明名单读不到，而不是「当前仓库不在项目里」。
  await fireEvent.click(screen.getByRole("button", { name: /当前仓库/ }));
  const hint = await waitFor(() => {
    const found = document.querySelector<HTMLElement>(".popover [data-project-scope]");
    if (!found) throw new Error("仓库弹层没有范围说明");
    return found;
  });
  expect(hint.dataset.projectScope).toBe("broken");
  expect(hint.textContent).toContain("项目名单待处理");
});

it("返修：忘记前保存失败会保留当前仓库和未保存草稿，重试成功才关闭", async () => {
  mocks.saveDraft.mockRejectedValue({ code: "state_write", message: "无法保存草稿，请重试" });
  mocks.forgetRecent.mockResolvedValue([]);
  render(App); await openRepo();
  const input = () => screen.getByRole("textbox", { name: "提交说明草稿" }) as HTMLTextAreaElement;
  await fireEvent.input(input(), { target: { value: "必须保留的未保存草稿" } });
  async function forgetCurrent() {
    if (!screen.queryByRole("dialog", { name: "切换仓库" })) {
      await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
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
});

it("返修：忘记等待在途保存，再串行保存更新的文本，不把新草稿写回旧值", async () => {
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
  await fireEvent.click(screen.getByRole("button", { name: "当前仓库 demo" }));
  await fireEvent.click(await screen.findByRole("button", { name: "从列表移除 demo" }));
  expect(mocks.saveDraft).toHaveBeenCalledTimes(1);
  expect(mocks.forgetRecent).not.toHaveBeenCalled();
  complete();
  await waitFor(() => expect(mocks.forgetRecent).toHaveBeenCalledWith(repoPath));
  expect(mocks.saveDraft).toHaveBeenLastCalledWith(repoPath, "newest-before-forget");
  expect(saved.get(repoPath)).toBe("newest-before-forget");
});

/* ------------------------------------------------------------------ *
 * 创建 MR / PR 的外壳接线：入口 → 对话框 → 准备失败提示，整条链路都可观察
 * ------------------------------------------------------------------ */

describe("创建 MR / PR 接线（R1、R2）", () => {
  it("分支弹层入口挂起对话框，prepare 失败的原因显示在正文里", async () => {
    mocks.getSettings.mockResolvedValue({ ...appSettings, changeRequestsEnabled: true });
    mocks.branchState.mockResolvedValue(branchFixture());
    mocks.prepareChangeRequest.mockRejectedValue({
      code: "change_request_source_missing",
      message: "当前来源分支 main 还没有推送到远程 origin。请先推送后重试；应用不会自动推送。",
      generation: 4,
    });
    render(App);
    await openRepo();

    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    const popover = await screen.findByRole("dialog", { name: "切换分支" });
    const entry = await waitFor(() => {
      const found = popover.querySelector<HTMLButtonElement>("[data-create-change-request]");
      if (!found) throw new Error("开关开启时应有创建入口");
      return found;
    });

    await fireEvent.click(entry);
    const dialog = await screen.findByRole("dialog", { name: "创建 MR / PR" });
    // 外壳把当前仓库交出去：prepare 拿到路径与 generation。
    await waitFor(() =>
      expect(mocks.prepareChangeRequest).toHaveBeenCalledWith(repoPath, null, 4, expect.any(Number)),
    );

    const failure = await waitFor(() => {
      const found = within(dialog).getByRole("alert");
      if (!found.textContent?.includes("还没有推送到远程")) throw new Error("准备失败原因没有显示");
      return found;
    });
    // 没有 prepared 时正文也不能是空的：这正是分支弹层之外最容易漏掉的一段。
    expect(failure.textContent).toContain("应用不会自动推送");
    expect(document.body.textContent ?? "").not.toContain("已在 GitHub 创建");
    expect(mocks.createChangeRequest).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "重新读取" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "再次创建" })).toBeNull();
    // 关闭对话框回到外壳，不留下创建请求。
    await fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "创建 MR / PR" })).toBeNull());
    expect(mocks.createChangeRequest).not.toHaveBeenCalled();
  });

  it("开关关闭时同一入口不存在，也不调用平台命令", async () => {
    mocks.branchState.mockResolvedValue(branchFixture());
    render(App);
    await openRepo();
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    const popover = await screen.findByRole("dialog", { name: "切换分支" });
    await waitFor(() => expect(within(popover).getAllByRole("option").length).toBeGreaterThan(0));
    expect(popover.querySelector("[data-create-change-request]")).toBeNull();
    expect(mocks.prepareChangeRequest).not.toHaveBeenCalled();
  });
});

describe("全局快捷键一览与最近分支切回", () => {
  it("非输入态按 ? 与 Ctrl+/ 唤起快捷键一览，输入态按 ? 不拦截，Esc 关闭并归还焦点", async () => {
    render(App);
    await openRepo();

    const searchInput = document.getElementById("file-search") as HTMLInputElement;
    searchInput.focus();
    await fireEvent.keyDown(searchInput, { key: "?", shiftKey: true });
    expect(screen.queryByRole("dialog", { name: "快捷键一览" })).toBeNull();

    const settingsBtn = screen.getByRole("button", { name: "设置" });
    settingsBtn.focus();
    await fireEvent.keyDown(settingsBtn, { key: "?", shiftKey: true });
    const dialog = await screen.findByRole("dialog", { name: "快捷键一览" });
    expect(dialog).toBeTruthy();

    await fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "快捷键一览" })).toBeNull());
    expect(document.activeElement).toBe(settingsBtn);

    await fireEvent.keyDown(window, { key: "/", ctrlKey: true });
    expect(await screen.findByRole("dialog", { name: "快捷键一览" })).toBeTruthy();
  });
});

describe("T5 外壳集成：对比弹窗、代码字号同步、多文件冲突与复制、起始页禁用态", () => {
  const mainOid = "a".repeat(40);
  const featureOid = "b".repeat(40);
  const tagOid = "c".repeat(40);

  function compareBranches() {
    return {
      generation: 4,
      branches: [
        { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null, targetOid: mainOid },
        { name: "develop", remote: false, current: false, upstream: null, worktree: null, targetOid: featureOid },
        { name: "origin/develop", remote: true, current: false, upstream: null, worktree: null, targetOid: featureOid },
      ],
      snapshot,
    };
  }

  function compareTags() {
    return {
      generation: 4,
      tags: [
        { name: "v1.2.0", targetOid: tagOid, message: "发布 1.2.0", createdAt: 1_700_000_000, local: true, remote: false },
      ],
      remotes: ["origin"],
      remoteChecked: false,
      snapshot,
    };
  }

  function compareDiffResponse(path: string): DiffResponse {
    const lines: DiffLine[] = [
      { kind: "hunk", text: "@@ -1,1 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
      { kind: "context", text: " const a = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
      { kind: "add", text: "+const b = 2;", oldNo: null, newNo: 2, hunkIndex: 0 },
    ];
    return {
      generation: 4,
      path,
      staged: false,
      binary: false,
      text: null,
      summary: "+1",
      additions: 1,
      deletions: 0,
      complete: true,
      truncated: false,
      snapshot: "cmp-snap",
      hunks: [{ index: 0, header: "@@ -1,1 +1,2 @@", complete: true, stageable: false, startLine: 0, lineCount: lines.length }],
      lines,
      offset: 0,
      totalLines: lines.length,
    };
  }

  it("命令面板与分支弹层打开 CompareModal，支持只读对比、远端 SSH 与统一复制反馈", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      mocks.branchState.mockResolvedValue(compareBranches());
      mocks.tagState.mockResolvedValue(compareTags());
      mocks.compareFiles.mockResolvedValue({
        generation: 4,
        base: mainOid,
        head: featureOid,
        files: [{ path: "src/compare.ts", originalPath: null, status: "modified", binary: false, additions: 1, deletions: 0 }],
      });
      mocks.compareFileDiff.mockImplementation(async (_repo: string, _base: string, _head: string, file: string) =>
        compareDiffResponse(file),
      );

      render(App);
      await openRepo();

      // 1) 命令面板打开对比弹窗：默认基线为当前分支，未预选目标
      const palette = await openPalette();
      await fireEvent.click(within(palette).getByRole("option", { name: /对比分支或标签/ }));
      const modal = await screen.findByRole("dialog", { name: "对比分支或标签" });
      await waitFor(() => expect(modal.querySelector("[data-compare-state='pick-refs']")).toBeTruthy());
      await fireEvent.click(within(modal).getByRole("button", { name: "关闭" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "对比分支或标签" })).toBeNull());

      // 2) 分支弹层右键非当前分支 → 与当前分支对比：预设目标并加载差异，右键复制走外壳统一反馈
      await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
      const popover = await screen.findByRole("dialog", { name: "切换分支" });
      const featureOption = await within(popover).findByRole("option", { name: /develop/ });
      await fireEvent.contextMenu(featureOption);
      const menu = rootMenu();
      await pickMenuItem(menu, /与当前分支对比/);

      const openedModal = await screen.findByRole("dialog", { name: "对比分支或标签" });
      await waitFor(() =>
        expect(mocks.compareFiles).toHaveBeenCalledWith(repoPath, mainOid, featureOid, 4, expect.any(Number)),
      );
      await waitFor(() =>
        expect(mocks.compareFileDiff).toHaveBeenCalledWith(repoPath, mainOid, featureOid, "src/compare.ts", 4, expect.any(Number), 0, 0),
      );
      const diffRow = await waitFor(() => {
        const found = openedModal.querySelector<HTMLElement>("[data-diff-row]");
        if (!found) throw new Error("对比差异行尚未渲染");
        return found;
      });
      await fireEvent.contextMenu(diffRow);
      await pickMenuItem(rootMenu(), "复制", /当前文件差异/);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("@@ -1,1 +1,2 @@")));
      await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("已复制"));
      await fireEvent.click(within(openedModal).getByRole("button", { name: "关闭" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "对比分支或标签" })).toBeNull());
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
    }
  });

  it("从分支与标签弹窗（含标签页）进入 CompareModal 后可返回原弹窗并恢复标签分区", async () => {
    mocks.branchState.mockResolvedValue(compareBranches());
    mocks.tagState.mockResolvedValue(compareTags());
    mocks.compareFiles.mockResolvedValue({
      generation: 4,
      base: mainOid,
      head: tagOid,
      files: [{ path: "CHANGELOG.md", originalPath: null, status: "modified", binary: false, additions: 1, deletions: 0 }],
    });
    mocks.compareFileDiff.mockImplementation(async (_repo: string, _base: string, _head: string, file: string) =>
      compareDiffResponse(file),
    );

    render(App);
    await openRepo();

    const palette = await openPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /分支与标签/ }));
    const branchModal = await screen.findByRole("dialog", { name: "分支与标签" });
    await fireEvent.click(within(branchModal).getByRole("tab", { name: /标签/ }));
    const moreTagBtn = await within(branchModal).findByRole("button", { name: "标签 v1.2.0 的更多操作" });
    await fireEvent.click(moreTagBtn);
    await pickMenuItem(rootMenu(), /与当前分支对比/);

    const compareModal = await screen.findByRole("dialog", { name: "对比分支或标签" });
    await waitFor(() =>
      expect(mocks.compareFiles).toHaveBeenCalledWith(repoPath, mainOid, tagOid, 4, expect.any(Number)),
    );
    const backBtn = within(compareModal).getByRole("button", { name: "返回分支与标签" });
    await fireEvent.click(backBtn);

    const returned = await screen.findByRole("dialog", { name: "分支与标签" });
    await waitFor(() =>
      expect(within(returned).getByRole("tab", { name: /标签/ }).getAttribute("aria-selected")).toBe("true"),
    );
  });

  it("改动视图多选冲突文件可通过 MultiFileDiff 直接打开冲突解决，且单/多文件 DiffView 复制走外壳反馈", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const conflictedFiles: FileChange[] = [
        change("src/App.svelte", "none", "modified"),
        change("src/conflict.ts", "none", "modified", { unmerged: true }),
      ];
      const conflictSnapshot: StatusSnapshot = { generation: 4, branch, files: conflictedFiles };
      mocks.openRepository.mockResolvedValue({
        summary: { name: "demo", path: repoPath },
        generation: 4,
        snapshot: conflictSnapshot,
        draft: "",
        watchDegraded: false,
      });
      mocks.mergeSession.mockResolvedValue({
        generation: 4,
        operation: "merge",
        canContinue: false,
        canAbort: true,
        source: "feature",
        target: "main",
        headOid: mainOid,
        conflicts: [{ path: "src/conflict.ts", kind: "UU", summary: "双方修改" }],
        unresolved: 1,
        note: "还有 1 个冲突需要解决。",
        snapshot: conflictSnapshot,
      });
      const side = { present: true, binary: false, truncated: false, text: "conflict\n", summary: "" };
      mocks.conflictView.mockResolvedValue({
        path: "src/conflict.ts",
        generation: 4,
        kind: "UU",
        editable: true,
        ours: side,
        theirs: side,
        result: side,
        note: "",
      });

      render(App);
      await openRepo();
      await waitFor(() => expect(document.querySelectorAll(".file-row")).toHaveLength(2));

      // 单文件 DiffView 右键复制当前文件差异走 App.copyText
      const singleRow = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-view-scope="changes"] [data-diff-row]');
        if (!found) throw new Error("单文件差异尚未加载");
        return found;
      });
      await fireEvent.contextMenu(singleRow);
      await pickMenuItem(rootMenu(), "复制", /当前文件差异/);
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(document.querySelector(".toast.ok")?.textContent).toContain("已复制"));

      // 多选普通文件 + 冲突文件 → MultiFileDiff 展示冲突块并可点击「解决此文件冲突」进入 MergeModal
      const rows = [...document.querySelectorAll<HTMLElement>(".file-row")];
      const normalRow = rows.find((item) => item.getAttribute("title") === "src/App.svelte")!;
      const conflictRow = rows.find((item) => item.getAttribute("title") === "src/conflict.ts")!;
      await fireEvent.click(normalRow);
      await fireEvent.click(conflictRow, { ctrlKey: true });
      await waitFor(() => expect(document.querySelector(".multi-stack")).toBeTruthy());

      const multiDiffRow = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('.multi-file[data-path="src/App.svelte"] [data-diff-row]');
        if (!found) throw new Error("多文件差异行尚未渲染");
        return found;
      });
      await fireEvent.contextMenu(multiDiffRow);
      await pickMenuItem(rootMenu(), "复制", /当前文件差异/);
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));

      const resolveBtn = await screen.findByRole("button", { name: "解决此文件冲突" });
      await fireEvent.click(resolveBtn);
      await screen.findByRole("dialog", { name: "合并分支" });
      await waitFor(() =>
        expect(mocks.conflictView).toHaveBeenCalledWith(repoPath, "src/conflict.ts", 4, expect.any(Number)),
      );
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
    }
  });

  it("App 启动与设置页调节代码字号时同步更新根元素 CSS 变量", async () => {
    setCodeFontSize(16);
    render(App);
    await openRepo();
    expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("16px");
    expect(document.documentElement.style.getPropertyValue("--code-gutter-font-size")).toBe("15px");
    expect(document.documentElement.style.getPropertyValue("--diff-row-height")).toBe("24px");
    expect(document.documentElement.style.getPropertyValue("--code-row-height")).toBe("26px");

    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const settings = await screen.findByRole("dialog", { name: "设置" });
    await fireEvent.click(within(settings).getByRole("button", { name: "增大代码字号" }));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("17px"));
    expect(document.documentElement.style.getPropertyValue("--code-gutter-font-size")).toBe("16px");
    expect(document.documentElement.style.getPropertyValue("--diff-row-height")).toBe("26px");
    expect(document.documentElement.style.getPropertyValue("--code-row-height")).toBe("28px");

    const codeFontGroup = settings.querySelector<HTMLElement>("[data-settings-code-font]")!;
    await fireEvent.click(within(codeFontGroup).getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue("--code-font-size")).toBe("12px"));
    expect(document.documentElement.style.getPropertyValue("--diff-row-height")).toBe("18px");
    expect(document.documentElement.style.getPropertyValue("--code-row-height")).toBe("20px");
  });

  it("起始页 SSH 连接阶段保持最近仓库可改切，进入 adoptingRemoteRead 后禁用最近仓库", async () => {
    const first = "ssh://host-a/srv/first";
    const second = "ssh://host-b/srv/second";
    useRecent([
      { name: "first", path: first, openedAtMs: 2 },
      { name: "second", path: second, openedAtMs: 1 },
    ]);
    const requests: RemoteOpenFeedback[] = [];
    mocks.openRepository.mockImplementation((_path, _id, feedback: RemoteOpenFeedback) => {
      requests.push(feedback);
      return new Promise(() => {});
    });

    render(App);
    const firstBtn = (await screen.findByRole("button", { name: /first/ })) as HTMLButtonElement;
    const secondBtn = (await screen.findByRole("button", { name: /second/ })) as HTMLButtonElement;
    const addBtn = screen.getByRole("button", { name: /打开本地仓库/ }) as HTMLButtonElement;

    // 连接阶段：顶部操作卡禁用，但 recentDisabled = switchBlocked(commandState) === false，允许改切另一仓库
    await fireEvent.click(firstBtn);
    await waitFor(() => expect(addBtn.disabled).toBe(true));
    expect(firstBtn.disabled).toBe(false);
    expect(secondBtn.disabled).toBe(false);

    await fireEvent.click(secondBtn);
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0].signal?.aborted).toBe(true);

    // 进入 adoptingRemoteRead：switchBlocked(commandState) 变为 true，最近仓库按钮同步禁用
    requests[1].onAdopting?.();
    await waitFor(() => expect(firstBtn.disabled).toBe(true));
    expect(secondBtn.disabled).toBe(true);
    await fireEvent.click(firstBtn);
    expect(requests).toHaveLength(2);
    expect(requests[1].signal?.aborted).toBe(false);
  });

  it("远端 SSH 仓库可通过 BranchSwitcher 打开 CompareModal 并桥接 compareFiles/compareFileDiff", async () => {
    const remoteRepoKey = "ssh://host-a/srv/remote-demo";
    mocks.openRepository.mockResolvedValue({
      summary: { name: "remote-demo", path: remoteRepoKey, host: "host-a", remotePath: "/srv/remote-demo" },
      generation: 7,
      snapshot: { ...snapshot, generation: 7 },
      draft: "",
      watchDegraded: false,
    });
    mocks.remoteRepositoryState.mockReturnValue({
      key: remoteRepoKey,
      host: "host-a",
      path: "/srv/remote-demo",
      connected: true,
      pending: false,
      connectionId: "conn-1",
    });
    mocks.branchState.mockResolvedValue({ ...compareBranches(), generation: 7 });
    mocks.tagState.mockResolvedValue({ ...compareTags(), generation: 7 });
    mocks.compareFiles.mockResolvedValue({
      generation: 7,
      base: mainOid,
      head: featureOid,
      files: [{ path: "remote/file.ts", originalPath: null, status: "modified", binary: false, additions: 1, deletions: 0 }],
    });
    mocks.compareFileDiff.mockImplementation(async (_repo: string, _base: string, _head: string, file: string) => ({
      ...compareDiffResponse(file),
      generation: 7,
    }));

    render(App);
    await openRepo();

    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
    const popover = await screen.findByRole("dialog", { name: "切换分支" });
    const featureOption = await within(popover).findByRole("option", { name: /develop/ });
    await fireEvent.contextMenu(featureOption);
    await pickMenuItem(rootMenu(), /与当前分支对比/);

    await screen.findByRole("dialog", { name: "对比分支或标签" });
    await waitFor(() =>
      expect(mocks.compareFiles).toHaveBeenCalledWith(remoteRepoKey, mainOid, featureOid, 7, expect.any(Number)),
    );
    await waitFor(() =>
      expect(mocks.compareFileDiff).toHaveBeenCalledWith(remoteRepoKey, mainOid, featureOid, "remote/file.ts", 7, expect.any(Number), 0, 0),
    );
  });

  it("终端展开时同步 data-terminal-open 与 --terminal-toast-offset，收起或卸载后清零移除", async () => {
    globalThis.localStorage?.setItem("twiglane.terminal.height", "260");
    mocks.terminalList.mockResolvedValue([]);
    mocks.terminalCreate.mockImplementation(() => new Promise(() => {}));
    try {
      render(App);
      await openRepo();
      expect(document.documentElement.hasAttribute("data-terminal-open")).toBe(false);
      expect(document.documentElement.style.getPropertyValue("--terminal-toast-offset")).toBe("");

      const toggle = document.querySelector<HTMLButtonElement>("[data-terminal-toggle]")!;
      await fireEvent.click(toggle);
      await waitFor(() => expect(document.documentElement.getAttribute("data-terminal-open")).toBe("true"));
      expect(document.documentElement.style.getPropertyValue("--terminal-toast-offset")).toBe("260px");

      const resizer = document.querySelector<HTMLElement>(".terminal-resizer")!;
      await fireEvent.keyDown(resizer, { key: "ArrowUp" });
      await waitFor(() => expect(document.documentElement.style.getPropertyValue("--terminal-toast-offset")).toBe("284px"));

      await fireEvent.click(toggle);
      await waitFor(() => expect(document.documentElement.hasAttribute("data-terminal-open")).toBe(false));
      expect(document.documentElement.style.getPropertyValue("--terminal-toast-offset")).toBe("");
    } finally {
      globalThis.localStorage?.removeItem("twiglane.terminal.height");
    }
  });
});

describe("R3/R4/R5 端到端集成回归", () => {
  it("R3：未开仓不渲染同步组；开仓后平铺获取/拉取/推送直达动作并展示计数", async () => {
    const syncSnapshot = { ...snapshot, branch: { ...branch, ahead: 2, behind: 1 } };
    mocks.openRepository.mockResolvedValueOnce({
      summary: { name: "demo", path: repoPath },
      generation: 4,
      snapshot: syncSnapshot,
      draft: "",
      watchDegraded: false,
    });
    mocks.fetchRemote.mockReset().mockResolvedValue(syncSnapshot);
    mocks.pullFastForward.mockReset().mockResolvedValue(syncSnapshot);
    mocks.pushBranch.mockReset().mockResolvedValue(syncSnapshot);
    render(App);
    await waitFor(() => expect(document.querySelector(".welcome-recent button")).toBeTruthy());
    expect(document.querySelector(".sync-group")).toBeNull();

    await openRepo();
    const group = screen.getByRole("group", { name: "同步" });
    expect(group.querySelector('[data-sync-action="pull"] [data-sync-count="pull"]')?.textContent?.trim()).toBe("1");
    expect(group.querySelector('[data-sync-action="push"] [data-sync-count="push"]')?.textContent?.trim()).toBe("2");

    await fireEvent.click(within(group).getByRole("button", { name: /^获取更新/ }));
    await waitFor(() => expect(mocks.fetchRemote).toHaveBeenCalledTimes(1));

    const pullBtn = within(group).getByRole("button", { name: /^拉取/ }) as HTMLButtonElement;
    await waitFor(() => expect(pullBtn.disabled).toBe(false));
    await fireEvent.click(pullBtn);
    await waitFor(() => expect(mocks.pullFastForward).toHaveBeenCalledTimes(1));

    const pushBtn = within(group).getByRole("button", { name: /^推送/ }) as HTMLButtonElement;
    await waitFor(() => expect(pushBtn.disabled).toBe(false));
    await fireEvent.click(pushBtn);
    await waitFor(() => expect(mocks.pushBranch).toHaveBeenCalledTimes(1));
  });

  it("R4：tagSort 默认按时间倒序、标签视图与标签弹窗共享持久化，写盘失败自动回滚", async () => {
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
    await fireEvent.click(screen.getByRole("button", { name: "当前分支 main" }));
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
  });

  it("R5：historyMenuMode 默认折叠并提升创建项，设置切为平铺后历史右键立即展开且写盘失败回滚", async () => {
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
    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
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
    await fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const reopened = await screen.findByRole("dialog", { name: "设置" });
    await fireEvent.click(reopened.querySelector<HTMLButtonElement>('[data-settings-nav="repository"]')!);
    const reopenedGroup = await within(reopened).findByRole("group", { name: "历史右键菜单模式" });
    await fireEvent.click(within(reopenedGroup).getByRole("button", { name: "折叠" }));
    await waitFor(() => expect(mocks.setHistoryMenuMode).toHaveBeenLastCalledWith("nested"));
    await waitFor(() => expect(document.querySelector(".toast.error .toast-text")?.textContent).toContain("无法保存菜单模式"));
    expect(within(reopenedGroup).getByRole("button", { name: "平铺" }).getAttribute("aria-pressed")).toBe("true");
  });
});
