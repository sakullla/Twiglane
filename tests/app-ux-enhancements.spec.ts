/**
 * T6 全应用外壳端到端回归测试（覆盖 R1–R9）：
 * - R1: BranchSwitcher 暂存并切换（含未保存编辑器草稿关卡、带回冲突转入 MergeModal）
 * - R2: HistoryPanel 历史文件恢复（未保存草稿拦截、预览确认、仅写工作区）与 CommitWorktreeDiffModal 只读对比
 * - R3: Bisect 自动探测接管、BisectBanner / StatusBar / HistoryPanel 联动、Good/Bad/Reset 脏工作区确认与启动向导
 * - R4: CleanModal 命令面板与溢出菜单入口、草稿冲突拦截与精确清理
 * - R5: QuickUndoModal 快捷撤销与 QuickCommitRewriteModal 单提交 Reword/Drop（冲突自动转 MergeModal）
 * - R6: 历史顶部未提交改动虚拟行跳转改动视图、储藏徽标直达 StashModal(initialOid)
 * - R7: 持久化自定义快捷键加载与生效、task.shortcuts 直达设置快捷键分区、全局 IME 组字隔离
 * - R8: CLI 冷启动 takeCliLaunch、单实例热唤起 cli-open-repo、草稿/弹窗守卫与非 Git 目录报错不初始化
 * - R9: 确认命令面板与设置不包含本轮明确排除项入口
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSubmenu, pickMenuItem, rootMenu } from "./helpers/menu";
import { resetClioraReview } from "../src/lib/cliora-review.svelte";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { fileEditor } from "../src/lib/file-editor.svelte";
import { resetLocalReview } from "../src/lib/local-review.svelte";
import { resetReviewComments } from "../src/lib/review-comments.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetReviewWorkbench } from "../src/lib/review-workbench.svelte";
import { loadShortcutOverrides } from "../src/lib/shortcut-bindings.svelte";
import type {
  BisectState,
  CommitDetail,
  DiffResponse,
  FileChange,
  HistoryCommit,
  OpenedRepository,
  StatusSnapshot,
} from "../src/lib/types";

const mocks = vi.hoisted(() => {
  const created = new Map<string, ReturnType<typeof vi.fn>>();
  const listeners = new Map<string, ((payload: unknown) => void)[]>();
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
    listeners,
    remoteHasCapability: vi.fn(() => true),
    listenEvent: vi.fn(async (eventName: string, handler: (payload: unknown) => void) => {
      const list = listeners.get(eventName) ?? [];
      list.push(handler);
      listeners.set(eventName, list);
      return () => {
        const cur = listeners.get(eventName);
        if (!cur) return;
        const idx = cur.indexOf(handler);
        if (idx >= 0) cur.splice(idx, 1);
      };
    }),
    emitEvent(eventName: string, payload: unknown) {
      for (const handler of [...(listeners.get(eventName) ?? [])]) handler(payload);
    },
    pickDirectory: vi.fn(),
    pickFile: vi.fn(),
    pickPatchFile: vi.fn(),
    savePatchFile: vi.fn(),
    saveMarkdownFile: vi.fn(),
  };
});

vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: vi.fn(async () => null),
  onOpenUrl: vi.fn(async () => () => {}),
}));

vi.mock("../src/lib/api", () => ({
  api: mocks.api,
  listenEvent: mocks.listenEvent,
  remoteHasCapability: mocks.remoteHasCapability,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
  pickPatchFile: mocks.pickPatchFile,
  savePatchFile: mocks.savePatchFile,
  saveMarkdownFile: mocks.saveMarkdownFile,
  appVersion: () => Promise.resolve("0.3.71"),
}));

import App from "../src/App.svelte";

const REPO_A = "/work/repo-a";
const REPO_B = "/work/repo-b";
const BASE_OID = "0".repeat(40);
const C1_OID = "1".repeat(40);
const C2_OID = "2".repeat(40);
const STASH_OID = "9".repeat(40);

const baseBranch = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: C2_OID,
  upstream: "origin/main",
  ahead: 2,
  behind: 0,
  liveRemoteChecked: true,
  remoteCheckedAtMs: 1,
  remoteCheckStale: false,
};

const baseFiles: FileChange[] = [
  { path: "src/app.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
  { path: "notes.tmp", originalPath: null, staged: "none", unstaged: "added", untracked: true, unmerged: false },
];

function makeSnapshot(files: FileChange[] = baseFiles, generation = 4, branchExtra: Partial<typeof baseBranch> = {}): StatusSnapshot {
  return {
    generation,
    branch: { ...baseBranch, ...branchExtra },
    files,
  };
}

function makeOpened(path = REPO_A, files: FileChange[] = baseFiles, generation = 4, branchExtra: Partial<typeof baseBranch> = {}): OpenedRepository {
  return {
    summary: { name: path.split("/").pop() ?? "demo", path },
    generation,
    snapshot: makeSnapshot(files, generation, branchExtra),
    draft: "",
    watchDegraded: false,
  };
}

const sampleCommits: HistoryCommit[] = [
  {
    oid: C2_OID,
    parents: [C1_OID],
    summary: "feat: second commit",
    authorName: "Ada",
    authorEmail: "ada@example.com",
    authoredAt: 1_700_000_200,
    labels: [{ name: "main", kind: "branch", current: true }],
  },
  {
    oid: C1_OID,
    parents: [BASE_OID],
    summary: "feat: first commit",
    authorName: "Ada",
    authorEmail: "ada@example.com",
    authoredAt: 1_700_000_100,
    labels: [],
  },
];

const sampleDiff: DiffResponse = {
  generation: 4,
  path: "src/app.ts",
  staged: false,
  binary: false,
  text: null,
  summary: "1 行修改",
  additions: 1,
  deletions: 1,
  complete: true,
  truncated: false,
  snapshot: "snap",
  hunks: [{ index: 0, header: "@@ -1,1 +1,1 @@", complete: true, stageable: true, startLine: 0, lineCount: 3 }],
  lines: [
    { kind: "hunk", text: "@@ -1,1 +1,1 @@", oldNo: null, newNo: null, hunkIndex: 0 },
    { kind: "del", text: "-const v = 1;", oldNo: 1, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+const v = 2;", oldNo: null, newNo: 1, hunkIndex: 0 },
  ],
  offset: 0,
  totalLines: 3,
};

function resetMocks() {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.listeners.clear();
  mocks.remoteHasCapability.mockReset().mockReturnValue(true);
  mocks.pickDirectory.mockReset().mockResolvedValue(null);
  mocks.pickFile.mockReset().mockResolvedValue(null);
  mocks.pickPatchFile.mockReset().mockResolvedValue(null);
  mocks.savePatchFile.mockReset().mockResolvedValue(null);
  mocks.saveMarkdownFile.mockReset().mockResolvedValue(null);

  const git = {
    available: true,
    path: "/usr/bin/git",
    version: "2.49.0",
    overridden: false,
    belowBaseline: false,
    message: "Git 2.49.0 可用",
  };
  mocks.api.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git,
    recent: [{ name: "repo-a", path: REPO_A, openedAtMs: 1 }],
    externalTools: { editor: null, terminal: null, diffTool: null, mergeTool: null },
    keybindings: {},
    settingsWarning: null,
  });
  mocks.api.detectGit.mockResolvedValue(git);
  mocks.api.measureProbe.mockResolvedValue({ enabled: false });
  mocks.api.workspaceList.mockResolvedValue({ hostId: "local", projects: [] });
  mocks.api.remoteTargets.mockResolvedValue([]);
  mocks.api.onRemoteStateChange.mockReturnValue(() => {});
  mocks.api.cancelReads.mockResolvedValue(undefined);
  mocks.api.saveDraft.mockResolvedValue(undefined);
  mocks.api.setTheme.mockResolvedValue(undefined);
  mocks.api.setPanelWidths.mockImplementation(async (w: unknown) => w);
  mocks.api.setKeybindings.mockImplementation(async (kb: unknown) => kb);
  mocks.api.takeCliLaunch.mockResolvedValue(null);
  mocks.api.openRepository.mockResolvedValue(makeOpened());
  mocks.api.addRepository.mockResolvedValue(makeOpened(REPO_B, []));
  mocks.api.refreshStatus.mockResolvedValue(makeSnapshot());
  mocks.api.loadDiff.mockResolvedValue(sampleDiff);
  mocks.api.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    headOid: C2_OID,
    source: null,
    target: null,
    canContinue: false,
    canAbort: false,
    conflicts: [],
    note: "",
    snapshot: makeSnapshot(),
  });
  mocks.api.bisectState.mockResolvedValue({
    active: false,
    generation: 4,
    originalRef: null,
    currentOid: null,
    currentSummary: null,
    badOid: null,
    goodOids: [],
    skipOids: [],
    remainingSteps: null,
    remainingCommits: null,
    culpritOid: null,
    culpritSummary: null,
    statusNote: "",
  } satisfies BisectState);
  mocks.api.clioraReviewSources.mockResolvedValue({ sources: [], expiredPending: 0 });
  mocks.api.submoduleList.mockResolvedValue({ generation: 4, entries: [] });
  mocks.api.commitTemplate.mockResolvedValue({ generation: 4, configured: false, content: null, warning: null });
  mocks.api.branchTracking.mockResolvedValue({ generation: 4, branches: [] });
  mocks.api.branchList.mockResolvedValue({
    generation: 4,
    branches: [
      { name: "main", remote: false, current: true, upstream: "origin/main", worktree: null },
      { name: "feature", remote: false, current: false, upstream: null, worktree: null },
    ],
  });
  mocks.api.stashState.mockResolvedValue({
    generation: 4,
    preview: {
      trackedCount: 1,
      untrackedCount: 1,
      ignoredCount: 0,
      trackedPaths: ["src/app.ts"],
      untrackedPaths: ["notes.tmp"],
      ignoredPaths: [],
      includeUntracked: false,
      willSaveCount: 1,
      willSavePaths: ["src/app.ts"],
      canSave: true,
      summary: "已跟踪 1 个",
    },
    records: [{ oid: STASH_OID, message: "WIP on main", committedAt: 1_700_000_150, parentOid: C2_OID }],
    snapshot: makeSnapshot(),
  });
  mocks.api.stashDetail.mockResolvedValue({
    generation: 4,
    oid: STASH_OID,
    message: "WIP on main",
    committedAt: 1_700_000_150,
    files: [{ path: "src/app.ts", originalPath: null, status: "modified", untracked: false, additions: 1, deletions: 0 }],
  });
  mocks.api.stashFileDiff.mockResolvedValue(sampleDiff);
  mocks.api.historyPage.mockResolvedValue({
    generation: 4,
    query: "",
    offset: 0,
    pageSize: 100,
    hasMore: false,
    state: "ok",
    commits: sampleCommits,
    scope: "current",
    branches: ["main", "feature"],
    head: "main",
  });
  mocks.api.commitDetail.mockResolvedValue({
    generation: 4,
    commit: sampleCommits[0],
    body: "feat: second commit",
    root: false,
    merge: false,
    selectedParent: C1_OID,
    files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 1 }],
  } satisfies CommitDetail);
  mocks.api.commitFileDiff.mockResolvedValue(sampleDiff);
  mocks.api.commitBranches.mockResolvedValue({ generation: 4, branches: ["main"] });
  mocks.api.remoteSshSettings.mockResolvedValue({ enabled: false, targets: [] });
  mocks.api.changeRequestInstances.mockResolvedValue([]);
  mocks.api.gitActivityLog.mockResolvedValue([]);
}

async function openDemoRepo() {
  const recentBtn = await screen.findByRole("button", { name: /repo-a/ });
  await fireEvent.click(recentBtn);
  await waitFor(() => expect(document.querySelector('[data-view-scope="changes"][data-active="true"]')).toBeTruthy());
}

async function openCommandPalette(): Promise<HTMLElement> {
  await fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  return screen.findByRole("dialog", { name: "命令面板" });
}

async function runPaletteCommand(labelPattern: RegExp) {
  const palette = await openCommandPalette();
  const option = within(palette).getByRole("option", { name: labelPattern });
  await fireEvent.click(option);
}

beforeEach(() => {
  localStorage.clear();
  loadShortcutOverrides({});
  resetClioraReview();
  resetCodePrefs();
  resetLocalReview();
  resetReviewComments();
  resetReviewProgress();
  resetReviewWorkbench();
  fileEditor.retainRepository("");
  resetMocks();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  fileEditor.retainRepository("");
  loadShortcutOverrides({});
  cleanup();
  document.body.innerHTML = "";
});

describe("T6 外壳端到端总集成回归（R1–R9）", () => {
  it("R1: BranchSwitcher 暂存并切换带回冲突时转入 MergeModal，且受未保存草稿关卡保护", async () => {
    mocks.api.switchBranch.mockRejectedValueOnce({
      code: "local_changes",
      message: "工作区存在未提交改动",
      generation: 4,
    });
    const conflictSnap = makeSnapshot(
      [{ path: "src/app.ts", originalPath: null, staged: "unmerged", unstaged: "unmerged", untracked: false, unmerged: true }],
      5,
      { name: "feature" },
    );
    mocks.api.switchBranchWithStash.mockResolvedValueOnce({
      generation: 5,
      branchState: { generation: 5, branches: [], snapshot: conflictSnap },
      snapshot: conflictSnap,
      stashOid: STASH_OID,
      mode: "apply",
      applied: true,
      kept: true,
      conflicted: true,
      conflictPaths: ["src/app.ts"],
      note: "已切换到 feature，带回改动出现冲突，原储藏已保留。",
    });
    mocks.api.repositoryEditSnapshot.mockResolvedValueOnce({
      generation: 4,
      path: "src/app.ts",
      state: "ready",
      editable: true,
      text: "old\n",
      digest: "d1",
      lineEnding: "lf",
      finalNewline: true,
      bom: false,
      size: 4,
      message: "",
    });

    render(App);
    await openDemoRepo();

    // 建立一个未保存的编辑器草稿，验证点击确认会先走草稿关卡且不会因 mousedown 关闭分支弹层
    await fileEditor.open(REPO_A, "src/app.ts", { generation: 4, nextId: () => 99 });
    fileEditor.input(REPO_A, "src/app.ts", "edited draft\n");

    const branchBtn = document.querySelector<HTMLButtonElement>(".titlebar .branch-pill")!;
    await fireEvent.click(branchBtn);
    await fireEvent.click(await screen.findByText("feature"));

    const card = await screen.findByRole("region", { name: "临时保存改动并切换分支" });
    await fireEvent.click(card.querySelector('[data-stash-switch-mode="apply"]') as HTMLInputElement);
    const confirmBtn = card.querySelector("[data-stash-switch-confirm]") as HTMLButtonElement;
    await waitFor(() => expect(confirmBtn.disabled).toBe(false));
    await fireEvent.click(confirmBtn);

    // 草稿关卡弹出，验证文案已统一为「临时保存改动并切换分支」，点击「放弃修改」后继续完成切换
    const leaveDialog = await screen.findByRole("dialog", { name: "有未保存的编辑" });
    expect(leaveDialog.textContent).toContain("临时保存改动并切换分支");
    expect(leaveDialog.textContent).not.toContain("暂存改动并切换分支");
    const discardBtn = within(leaveDialog).getByRole("button", { name: "放弃修改" });
    await fireEvent.mouseDown(discardBtn);
    await fireEvent.click(discardBtn);

    await waitFor(() => expect(mocks.api.switchBranchWithStash).toHaveBeenCalledTimes(1));
    const resolveBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-stash-switch-resolve]");
      expect(btn).toBeTruthy();
      return btn!;
    });
    await fireEvent.click(resolveBtn);
    await waitFor(() => expect(document.querySelector('[data-task-modal="merge"]')).toBeTruthy());
  });

  it("R2: 历史文件恢复拦截未保存草稿、支持预览确认写入，以及打开 CommitWorktreeDiffModal 只读对比", async () => {
    mocks.api.restoreCommitFilePreview.mockResolvedValue({
      generation: 4,
      commitOid: C2_OID,
      sourceOid: C2_OID,
      mode: "at",
      path: "src/app.ts",
      action: "write",
      worktreeExists: true,
      worktreeDirty: true,
      stagedDirty: false,
      willOverwriteWorktree: true,
      note: "将用提交中的内容覆盖工作区文件，不改动暂存区。",
    });
    mocks.api.restoreCommitFile.mockResolvedValue({
      generation: 5,
      commitOid: C2_OID,
      sourceOid: C2_OID,
      mode: "at",
      path: "src/app.ts",
      action: "write",
      note: "已恢复 src/app.ts 到工作区。",
      snapshot: makeSnapshot(baseFiles, 5),
    });
    mocks.api.commitWorktreeFileDiff.mockResolvedValue(sampleDiff);
    mocks.api.repositoryEditSnapshot.mockResolvedValueOnce({
      generation: 4,
      path: "src/app.ts",
      state: "ready",
      editable: true,
      text: "old\n",
      digest: "d1",
      lineEnding: "lf",
      finalNewline: true,
      bom: false,
      size: 4,
      message: "",
    });

    render(App);
    await openDemoRepo();

    // 切到历史视图
    await fireEvent.click(screen.getAllByRole("button", { name: /历史/ })[0]);
    const fileRow = await waitFor(() => {
      const row = document.querySelector<HTMLElement>(".history-files .file-row");
      expect(row).toBeTruthy();
      return row!;
    });

    // 1. 存在未保存编辑器草稿时先拦截并列出路径，禁用确认按钮
    await fileEditor.open(REPO_A, "src/app.ts", { generation: 4, nextId: () => 101 });
    fileEditor.input(REPO_A, "src/app.ts", "unsaved\n");

    await fireEvent.contextMenu(fileRow);
    await fireEvent.click(screen.getByRole("menuitem", { name: "恢复此文件到此版本…" }));
    await waitFor(() => expect(document.querySelector("[data-restore-draft-blocker]")).toBeTruthy());
    expect((document.querySelector("[data-restore-confirm]") as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.api.restoreCommitFile).not.toHaveBeenCalled();

    // 关闭弹窗并关闭草稿后重试
    await fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fileEditor.close(REPO_A, "src/app.ts");

    await fireEvent.contextMenu(fileRow);
    await fireEvent.click(screen.getByRole("menuitem", { name: "恢复此文件到此版本…" }));
    await waitFor(() => expect(mocks.api.restoreCommitFilePreview).toHaveBeenCalledTimes(1));
    const restoreConfirm = document.querySelector("[data-restore-confirm]") as HTMLButtonElement;
    await waitFor(() => expect(restoreConfirm.disabled).toBe(false));
    await fireEvent.click(restoreConfirm);
    await waitFor(() => expect(mocks.api.restoreCommitFile).toHaveBeenCalledTimes(1));

    // 2. 与当前工作区只读对比
    await fireEvent.contextMenu(fileRow);
    await fireEvent.click(screen.getByRole("menuitem", { name: "与当前工作区对比" }));
    await waitFor(() => expect(document.querySelector('[data-task-modal="commitWorktreeDiff"]')).toBeTruthy());
    await waitFor(() => expect(mocks.api.commitWorktreeFileDiff).toHaveBeenCalledTimes(1));
  });

  it("R3: 自动接管外部 Bisect，在横幅/状态栏联动并支持 Good/Reset（含脏工作区二次确认）", async () => {
    const activeBisect: BisectState = {
      active: true,
      generation: 4,
      originalRef: "main",
      currentOid: C1_OID,
      currentSummary: "feat: first commit",
      badOid: C2_OID,
      goodOids: [BASE_OID],
      skipOids: [],
      remainingSteps: 1,
      remainingCommits: 2,
      culpritOid: null,
      culpritSummary: null,
      statusNote: "二分排查进行中",
    };
    mocks.api.mergeSession.mockResolvedValue({
      generation: 4,
      operation: "bisect",
      headOid: C1_OID,
      source: null,
      target: null,
      canContinue: false,
      canAbort: false,
      conflicts: [],
      note: "bisect",
      snapshot: makeSnapshot([], 4),
    });
    mocks.api.bisectState.mockResolvedValue(activeBisect);
    mocks.api.bisectMark.mockResolvedValueOnce({
      generation: 5,
      bisectState: { ...activeBisect, generation: 5, culpritOid: C2_OID, culpritSummary: "feat: second commit", remainingSteps: 0 },
      snapshot: makeSnapshot([], 5),
      note: "已定位首个坏提交",
    });
    mocks.api.bisectReset
      .mockRejectedValueOnce({ code: "bisect_dirty", message: "工作区有未提交改动", generation: 5 })
      .mockResolvedValueOnce({
        generation: 6,
        bisectState: { ...activeBisect, active: false, generation: 6 },
        snapshot: makeSnapshot([], 6),
        note: "已结束二分排查并回到 main",
      });

    render(App);
    await openDemoRepo();

    // 自动探测接管并展示 BisectBanner，且 MergeBanner 不重复出现
    const banner = await waitFor(() => {
      const el = document.querySelector('.workbench-view[data-active="true"] [data-bisect-banner]');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(document.querySelector('.workbench-view[data-active="true"] [data-merge-banner]')).toBeNull();

    // 侧栏隐藏时 StatusBar 展示 Bisect 接替入口
    await fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    await waitFor(() => expect(document.querySelector("[data-bisect-status]")).toBeTruthy());
    await fireEvent.click(document.querySelector("[data-bisect-status]") as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('[data-view-scope="history"][data-active="true"]')).toBeTruthy());

    // 在历史视图顶部 BisectBanner 标记 Good -> 收敛找到 culprit
    const historyBanner = await waitFor(() => {
      const el = document.querySelector('[data-view-scope="history"][data-active="true"] .history-detail [data-bisect-banner]');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(banner).toBeTruthy();
    await fireEvent.click(historyBanner.querySelector('[data-bisect-action="good"]') as HTMLButtonElement);
    await waitFor(() => expect(mocks.api.bisectMark).toHaveBeenCalledWith(REPO_A, "good", null, 4, expect.any(Number)));
    await waitFor(() => expect(historyBanner.getAttribute("data-bisect-converged")).toBe("true"));

    // Reset 遇到 bisect_dirty 时就地展开二次确认，再确认后结束 bisect 并收起横幅
    const resetBtn = historyBanner.querySelector('[data-bisect-action="reset"]') as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    await fireEvent.click(resetBtn);
    await waitFor(() => expect(mocks.api.bisectReset).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(historyBanner.querySelector("[data-bisect-dirty-confirm]")).toBeTruthy());
    await fireEvent.click(historyBanner.querySelector("[data-bisect-confirm-dirty-reset]") as HTMLButtonElement);
    await waitFor(() => expect(mocks.api.bisectReset).toHaveBeenLastCalledWith(REPO_A, true, 5, expect.any(Number)));
    await waitFor(() => expect(document.querySelector('[data-view-scope="history"][data-active="true"] [data-bisect-banner]')).toBeNull());
  });

  it("R3 旧版 SSH 远端只读识别外部 Bisect 后，外部结束并刷新仓库会自动清除残留横幅并恢复菜单", async () => {
    mocks.api.mergeSession.mockResolvedValue({
      generation: 4,
      operation: "bisect",
      headOid: C1_OID,
      source: null,
      target: null,
      canContinue: false,
      canAbort: false,
      conflicts: [],
      note: "bisect",
      snapshot: makeSnapshot([], 4),
    });
    mocks.api.bisectState.mockRejectedValue({
      code: "remote_unsupported",
      message: "远端组件不支持 bisectState",
    });

    render(App);
    await openDemoRepo();

    // 旧版远端：mergeSession 报 bisect 且 bisectState 报 remote_unsupported -> 渲染合成只读横幅
    const initialBanner = await waitFor(() => {
      const el = document.querySelector('.workbench-view[data-active="true"] [data-bisect-banner]');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(initialBanner.textContent).toContain("只读识别");

    // 侧栏隐藏时 StatusBar 也呈现 Bisect 入口
    await fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    await waitFor(() => expect(document.querySelector("[data-bisect-status]")).toBeTruthy());

    // 切到历史视图并模拟外部在远端执行 git bisect reset 后刷新
    await fireEvent.click(document.querySelector("[data-bisect-status]") as HTMLButtonElement);
    await waitFor(() =>
      expect(document.querySelector('[data-view-scope="history"][data-active="true"] .history-detail [data-bisect-banner]')).toBeTruthy(),
    );

    mocks.api.mergeSession.mockResolvedValue({
      generation: 5,
      operation: "none",
      headOid: C2_OID,
      source: null,
      target: null,
      canContinue: false,
      canAbort: false,
      conflicts: [],
      note: "",
      snapshot: makeSnapshot([], 5),
    });
    mocks.api.refreshStatus.mockResolvedValue(makeSnapshot([], 5));
    await fireEvent.click(document.querySelector('.statusbar button[aria-label="刷新工作区"]') as HTMLButtonElement);

    // 合成的只读 bisectState 被清空：横幅消失、侧栏隐藏后状态栏也不再显示 Bisect 入口
    await waitFor(() => expect(document.querySelector("[data-bisect-banner]")).toBeNull());
    await fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(document.querySelector("[data-bisect-status]")).toBeNull();
    // 恢复侧栏后，历史右键快捷改写不再因残留 bisectState 被错误禁用（HEAD 不重复修改说明，检查非 HEAD 提交的改写历史子菜单）
    await fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    const commitRowsAfterReset = await waitFor(() => {
      const list = document.querySelectorAll<HTMLElement>('.workbench-view[data-active="true"] [role="listbox"] [role="option"]');
      expect(list.length).toBeGreaterThanOrEqual(2);
      return list;
    });
    await fireEvent.contextMenu(commitRowsAfterReset[1]);
    const rewriteSub = await openSubmenu(rootMenu(), "改写历史");
    const rewordItem = within(rewriteSub).getByRole("menuitem", { name: "修改此提交说明…" });
    expect(rewordItem.getAttribute("aria-disabled")).not.toBe("true");

    // 后续再次刷新不再重复调用不支持的 bisectState
    const bisectCallsBefore = mocks.api.bisectState.mock.calls.length;
    mocks.api.refreshStatus.mockResolvedValue(makeSnapshot([], 6));
    await fireEvent.click(document.querySelector('.statusbar button[aria-label="刷新工作区"]') as HTMLButtonElement);
    await waitFor(() => expect(mocks.api.refreshStatus).toHaveBeenCalledTimes(2));
    expect(mocks.api.bisectState.mock.calls.length).toBe(bisectCallsBefore);
  });

  it("R4 & R5: 命令面板触发 CleanModal、QuickUndoModal，历史右键触发 QuickCommitRewriteModal 并在变基冲突时转入 MergeModal", async () => {
    mocks.api.cleanPreview.mockResolvedValue({
      generation: 4,
      includeDirectories: false,
      includeIgnored: false,
      entries: [{ path: "notes.tmp", isDir: false, ignored: false }],
      totalCount: 1,
      truncated: false,
      note: "1 项",
    });
    mocks.api.cleanUntracked.mockResolvedValue({
      generation: 5,
      removedPaths: ["notes.tmp"],
      note: "已清理 1 项未跟踪文件",
      snapshot: makeSnapshot([baseFiles[0]], 5),
    });
    mocks.api.reflogList.mockResolvedValue({
      generation: 5,
      headOid: C2_OID,
      branch: "main",
      detached: false,
      entries: [
        { index: 0, oid: C2_OID, action: "commit", message: "commit: feat: second", at: 1_700_000_200, summary: "feat: second" },
        { index: 1, oid: C1_OID, action: "commit", message: "commit: feat: first", at: 1_700_000_100, summary: "feat: first" },
      ],
      truncated: false,
    });
    mocks.api.reflogRestorePreview.mockResolvedValue({
      generation: 5,
      target: C1_OID,
      headOid: C2_OID,
      branch: "main",
      dropped: [{ oid: C2_OID, summary: "feat: second", authorName: "Ada", authoredAt: 1 }],
      droppedTruncated: false,
      recovered: [],
      recoveredTruncated: false,
      canRestore: true,
      blocker: null,
      note: "可回退",
      localPaths: [],
    });
    mocks.api.reflogRestore.mockResolvedValue({
      generation: 6,
      previousHead: C2_OID,
      headOid: C1_OID,
      branch: "main",
      snapshot: makeSnapshot([], 6, { headOid: C1_OID }),
    });
    mocks.api.interactiveRebasePlan.mockResolvedValue({
      generation: 6,
      base: BASE_OID,
      headOid: C2_OID,
      branch: "main",
      commits: [
        { oid: C1_OID, summary: "feat: first commit", message: "feat: first commit", authorName: "Ada", authoredAt: 1 },
        { oid: C2_OID, summary: "feat: second commit", message: "feat: second commit", authorName: "Ada", authoredAt: 2 },
      ],
      published: false,
      publishedRefs: [],
      note: "",
    });
    mocks.api.interactiveRebaseStart.mockResolvedValue({
      generation: 7,
      completed: false,
      previousHead: C2_OID,
      headOid: null,
      branch: "main",
      note: "丢弃提交时后续提交产生冲突",
      snapshot: makeSnapshot([], 7),
    });

    render(App);
    await openDemoRepo();

    // 1. R4 CleanModal：从提交区「更多提交操作」打开弹窗时，焦点留在弹窗内（不被异步抢回），Esc 关闭后精准归还给触发按钮
    const moreBtn = screen.getByRole("button", { name: "更多提交操作" });
    moreBtn.focus();
    await fireEvent.click(moreBtn);
    const overflowMenu = await screen.findByRole("menu", { name: "更多提交操作" });
    await fireEvent.click(within(overflowMenu).getByRole("menuitem", { name: /清理未跟踪文件/ }));
    const cleanModal = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-task-modal="clean"]');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(screen.queryByRole("menu", { name: "更多提交操作" })).toBeNull();
    await waitFor(() => expect(cleanModal.contains(document.activeElement)).toBe(true));
    // 等待一轮微任务确认不会被滞后的 focus() 抢回背景按钮
    await Promise.resolve();
    expect(cleanModal.contains(document.activeElement)).toBe(true);
    await fireEvent.keyDown(cleanModal, { key: "Escape" });
    await waitFor(() => expect(document.querySelector('[data-task-modal="clean"]')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(moreBtn));

    // 重新通过命令面板打开并执行清理
    await runPaletteCommand(/清理未跟踪文件/);
    await waitFor(() => expect(document.querySelector('[data-task-modal="clean"]')).toBeTruthy());
    const cleanBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-clean-submit]");
      expect(btn && !btn.disabled).toBe(true);
      return btn!;
    });
    await fireEvent.click(cleanBtn);
    await waitFor(() => expect(mocks.api.cleanUntracked).toHaveBeenCalledWith(REPO_A, ["notes.tmp"], false, false, 4, expect.any(Number)));

    // 2. R5 QuickUndoModal
    await runPaletteCommand(/撤销上一步操作/);
    await waitFor(() => expect(document.querySelector('[data-task-modal="quickUndo"]')).toBeTruthy());
    const undoBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-quick-undo-submit]");
      expect(btn && !btn.disabled).toBe(true);
      return btn!;
    });
    await fireEvent.click(undoBtn);
    await waitFor(() => expect(mocks.api.reflogRestore).toHaveBeenCalledTimes(1));

    // 3. R5 QuickCommitRewriteModal（工作区此时已干净，右键历史提交 Drop 并冲突转 MergeModal）
    await fireEvent.click(screen.getAllByRole("button", { name: /历史/ })[0]);
    const commitRows = await waitFor(() => {
      const list = document.querySelectorAll<HTMLElement>('.workbench-view[data-active="true"] [role="listbox"] [role="option"]');
      expect(list.length).toBeGreaterThanOrEqual(2);
      return list;
    });
    await fireEvent.contextMenu(commitRows[1]);
    await pickMenuItem(rootMenu(), "改写历史", "丢弃此提交…");
    await waitFor(() => expect(document.querySelector('[data-task-modal="quickCommitRewrite"]')).toBeTruthy());
    const rewriteBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-quick-rewrite-submit]");
      expect(btn && !btn.disabled).toBe(true);
      return btn!;
    });
    await fireEvent.click(rewriteBtn);
    await waitFor(() => expect(mocks.api.interactiveRebaseStart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector('[data-task-modal="merge"]')).toBeTruthy());
  });

  it("R6: 历史顶部未提交改动虚拟行点击切回改动视图，储藏徽标直达 StashModal(initialOid)", async () => {
    render(App);
    await openDemoRepo();

    await fireEvent.click(screen.getAllByRole("button", { name: /历史/ })[0]);
    const uncommittedRow = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>("[data-history-uncommitted]");
      expect(el).toBeTruthy();
      return el!;
    });

    // 先点储藏徽标打开 StashModal 并定位到对应储藏
    const stashBadge = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(`[data-stash-badge="${STASH_OID}"]`);
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.click(stashBadge);
    await waitFor(() => expect(document.querySelector('[data-task-modal="stash"]')).toBeTruthy());
    await waitFor(() => expect(mocks.api.stashDetail).toHaveBeenCalledWith(REPO_A, STASH_OID, 4, expect.any(Number)));

    await fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(document.querySelector('[data-task-modal="stash"]')).toBeNull());

    // 点击未提交改动虚拟行直接跳转改动视图
    await fireEvent.click(uncommittedRow);
    await waitFor(() => expect(document.querySelector('[data-view-scope="changes"][data-active="true"]')).toBeTruthy());
  });

  it("R7 & R9: 启动加载持久化自定义快捷键、全局 IME 组字隔离、task.shortcuts 直达设置分区，且无 R9 排除项入口", async () => {
    mocks.api.getSettings.mockResolvedValue({
      theme: "dark",
      panelWidths: { sidebar: 256, files: 360 },
      git: { available: true, path: "/usr/bin/git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
      recent: [{ name: "repo-a", path: REPO_A, openedAtMs: 1 }],
      externalTools: { editor: null, terminal: null, diffTool: null, mergeTool: null },
      keybindings: { "view.history": "Mod+Shift+H" },
      settingsWarning: null,
    });

    render(App);
    await openDemoRepo();

    // IME 组字态按键（isComposing / keyCode 229）不触发自定义快捷键
    await fireEvent.keyDown(window, { key: "H", code: "KeyH", ctrlKey: true, shiftKey: true, isComposing: true });
    expect(document.querySelector('[data-view-scope="changes"][data-active="true"]')).toBeTruthy();

    // 旧快捷键 Ctrl+2 不再切到历史视图
    await fireEvent.keyDown(window, { key: "2", code: "Digit2", ctrlKey: true });
    expect(document.querySelector('[data-view-scope="changes"][data-active="true"]')).toBeTruthy();

    // 新自定义快捷键 Ctrl+Shift+H 立即切到历史视图
    await fireEvent.keyDown(window, { key: "H", code: "KeyH", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(document.querySelector('[data-view-scope="history"][data-active="true"]')).toBeTruthy());

    // R9 排除项校验：命令面板不得包含 LFS 锁/多标签/AI 聊天/git archive/子模块添加等排除项
    const palette = await openCommandPalette();
    const paletteText = palette.textContent ?? "";
    expect(paletteText).not.toMatch(/Git LFS|AI 聊天|git archive|--update-refs|添加子模块/i);

    // 通过命令面板进入「快捷键设置…」直达设置页快捷键分区
    await fireEvent.click(within(palette).getByRole("option", { name: /快捷键设置/ }));
    await waitFor(() => expect(document.querySelector('[data-task-modal="settings"]')).toBeTruthy());
    const shortcutsSection = document.querySelector<HTMLElement>('[data-settings-section="shortcuts"]')!;
    expect(shortcutsSection.hidden).toBe(false);
  });

  it("R8: CLI 冷启动 takeCliLaunch、单实例热唤起 cli-open-repo、草稿与弹窗关卡及非 Git 目录报错不初始化", async () => {
    mocks.api.takeCliLaunch.mockResolvedValueOnce({ kind: "openPath", path: REPO_B });
    mocks.api.addRepository.mockResolvedValueOnce(makeOpened(REPO_B, []));

    render(App);

    // 1. 冷启动自动消费 takeCliLaunch 并打开 REPO_B
    await waitFor(() => expect(mocks.api.addRepository).toHaveBeenCalledWith(REPO_B, expect.any(Number)));
    await waitFor(() => expect(document.querySelector(".titlebar .repo-switch")?.textContent).toContain("repo-b"));

    // 2. 热唤起遇到 error 载荷时仅提示错误，同时清空后端 PendingCliLaunch 槽位、保持当前仓库不变且不调用 createRepository
    const takeCallsBeforeHot = mocks.api.takeCliLaunch.mock.calls.length;
    mocks.emitEvent("cli-open-repo", { kind: "error", message: "仅支持本机文件路径，不支持 SSH 地址。" });
    await waitFor(() => expect(document.querySelector(".toast.error")?.textContent).toContain("不支持 SSH 地址"));
    expect(mocks.api.takeCliLaunch.mock.calls.length).toBe(takeCallsBeforeHot + 1);
    expect(mocks.api.createRepository).not.toHaveBeenCalled();
    expect(document.querySelector(".titlebar .repo-switch")?.textContent).toContain("repo-b");

    // 3. 热唤起目标为非 Git 目录时报错且不初始化、不替换当前仓库
    mocks.api.addRepository.mockRejectedValueOnce({ code: "not_repository", message: "所选目录不是 Git 仓库。" });
    mocks.emitEvent("cli-open-repo", { kind: "openPath", path: "/tmp/not-a-repo" });
    await waitFor(() => expect(document.querySelector(".toast.error")?.textContent).toContain("不是 Git 仓库"));
    expect(mocks.api.createRepository).not.toHaveBeenCalled();
    expect(document.querySelector(".titlebar .repo-switch")?.textContent).toContain("repo-b");

    // 4. 存在未保存编辑器草稿时先触发离开确认，取消则保持在 REPO_B
    mocks.api.repositoryEditSnapshot.mockResolvedValueOnce({
      generation: 4,
      path: "draft.ts",
      state: "ready",
      editable: true,
      text: "a\n",
      digest: "d2",
      lineEnding: "lf",
      finalNewline: true,
      bom: false,
      size: 2,
      message: "",
    });
    await fileEditor.open(REPO_B, "draft.ts", { generation: 4, nextId: () => 201 });
    fileEditor.input(REPO_B, "draft.ts", "modified\n");

    mocks.api.addRepository.mockClear();
    mocks.emitEvent("cli-open-repo", { kind: "openPath", path: REPO_A });
    const leaveDialog = await screen.findByRole("dialog", { name: "有未保存的编辑" });
    await fireEvent.click(within(leaveDialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的编辑" })).toBeNull());
    expect(mocks.api.addRepository).not.toHaveBeenCalled();
    expect(document.querySelector(".titlebar .repo-switch")?.textContent).toContain("repo-b");

    // 5. 存在活跃模态弹窗时拒绝热唤起切换，避免后台覆盖当前任务状态
    fileEditor.close(REPO_B, "draft.ts");
    await runPaletteCommand(/快捷键设置/);
    await waitFor(() => expect(document.querySelector('[data-task-modal="settings"]')).toBeTruthy());
    mocks.api.addRepository.mockClear();
    mocks.emitEvent("cli-open-repo", { kind: "openPath", path: REPO_A });
    await waitFor(() => expect(document.querySelector(".toast")?.textContent).toContain("请先关闭当前对话框"));
    expect(mocks.api.addRepository).not.toHaveBeenCalled();
    expect(document.querySelector(".titlebar .repo-switch")?.textContent).toContain("repo-b");
  });

  it("R8 极早期 cli-open-repo 热唤起等待 loadSettings 完成后串行执行，并清空后端 PendingCliLaunch 槽位", async () => {
    let resolveSettings!: (value: unknown) => void;
    const deferredSettings = new Promise((resolve) => {
      resolveSettings = resolve;
    });
    mocks.api.getSettings.mockReturnValueOnce(deferredSettings);
    mocks.api.addRepository.mockResolvedValueOnce(makeOpened(REPO_B, []));

    render(App);
    await waitFor(() => expect(mocks.listeners.get("cli-open-repo")?.length ?? 0).toBeGreaterThan(0));

    // 在 loadSettings() 尚未返回时收到热唤起：立即清空 takeCliLaunch 槽位，但排在 loadSettings 后再打开
    mocks.emitEvent("cli-open-repo", { kind: "openPath", path: REPO_B });
    expect(mocks.api.takeCliLaunch).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(mocks.api.addRepository).not.toHaveBeenCalled();

    // settings 返回后顺序执行热唤起，不再重复触发冷启动 takeCliLaunch
    resolveSettings({
      theme: "dark",
      panelWidths: { sidebar: 256, files: 360 },
      git: { available: true, path: "/usr/bin/git", version: "2.49.0", overridden: false, belowBaseline: false, message: "ok" },
      recent: [{ name: "repo-a", path: REPO_A, openedAtMs: 1 }],
      externalTools: { editor: null, terminal: null, diffTool: null, mergeTool: null },
      keybindings: {},
      settingsWarning: null,
    });
    await waitFor(() => expect(mocks.api.addRepository).toHaveBeenCalledWith(REPO_B, expect.any(Number)));
    await waitFor(() => expect(document.querySelector(".titlebar .repo-switch")?.textContent).toContain("repo-b"));
    expect(mocks.api.takeCliLaunch).toHaveBeenCalledTimes(1);
  });
});
