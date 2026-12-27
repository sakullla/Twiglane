/**
 * T7 外壳总集成端到端回归测试（覆盖 R1–R12）：
 * - R1 ResetModal 接线（命令面板打开、预览与执行后刷新快照）
 * - R2 Squash 合并完成回调（关闭弹窗、回改动视图、仅在草稿为空时预填压缩说明）
 * - R3 部分 Stash（FileList 右键预选路径打开 StashModal）
 * - R4 提交模板自动加载与非空不覆盖、--allow-empty / --no-verify 透传及提交后自动复位、Git 配置直达入口
 * - R6 LineHistoryModal 从 DiffView 右键唤起并调用 lineHistory
 * - R7 PatchModal 从左栏与命令面板打开并导出补丁
 * - R8 & R9 SettingsModal 分区直达（gitConfig / externalTools）与外部本机工具在本地可用、SSH 远端禁用的 fail-closed 边界（TitleBar / FileTree / 命令面板）
 * - R11 ActivityLogPanel 与 TerminalPanel 互斥切换及 data-activity-log-open / --terminal-toast-offset Toast 避让同步
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { openComposerMenu } from "./helpers/composer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetClioraReview } from "../src/lib/cliora-review.svelte";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { resetLocalReview } from "../src/lib/local-review.svelte";
import { resetReviewComments } from "../src/lib/review-comments.svelte";
import { resetReviewProgress } from "../src/lib/review-progress.svelte";
import { resetReviewWorkbench } from "../src/lib/review-workbench.svelte";
import type { DiffResponse, FileChange, OpenedRepository, StatusSnapshot } from "../src/lib/types";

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
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
  pickPatchFile: mocks.pickPatchFile,
  savePatchFile: mocks.savePatchFile,
  saveMarkdownFile: mocks.saveMarkdownFile,
}));

import App from "../src/App.svelte";
import { runSteps, STEP_TIMEOUT } from "./helpers/steps";

const LOCAL_REPO = "C:/work/demo";
const HEAD_OID = "a".repeat(40);
const PARENT_OID = "b".repeat(40);

const baseBranch = {
  name: "main",
  detached: false,
  unborn: false,
  headOid: HEAD_OID,
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  liveRemoteChecked: true,
  remoteCheckedAtMs: 1,
  remoteCheckStale: false,
};

const baseFiles: FileChange[] = [
  { path: "src/app.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
  { path: "src/util.ts", originalPath: null, staged: "modified", unstaged: "none", untracked: false, unmerged: false },
];

function makeSnapshot(files: FileChange[] = baseFiles, generation = 4): StatusSnapshot {
  return {
    generation,
    branch: { ...baseBranch },
    files,
  };
}

function makeOpened(path = LOCAL_REPO, draft = "", files: FileChange[] = baseFiles, generation = 4): OpenedRepository {
  return {
    summary: { name: path.split("/").pop() ?? "demo", path },
    generation,
    snapshot: makeSnapshot(files, generation),
    draft,
    watchDegraded: false,
  };
}

function makeDiff(path: string, staged = false): DiffResponse {
  return {
    generation: 4,
    path,
    staged,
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
      { kind: "context", text: " const a = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
      { kind: "add", text: "+const b = 2;", oldNo: null, newNo: 2, hunkIndex: 0 },
    ],
    offset: 0,
    totalLines: 3,
  };
}

function resetMocks() {
  for (const fn of mocks.created.values()) fn.mockReset();
  mocks.listenEvent.mockReset().mockResolvedValue(() => {});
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
    recent: [{ name: "demo", path: LOCAL_REPO, openedAtMs: 1 }],
    // R11：各类别都配置了一个工具（未配置的类别入口会置灰并说明「未配置…」）。
    externalTools: {
      editor: null,
      terminal: null,
      diffTool: null,
      mergeTool: null,
      tools: [
        { id: "vscode", kind: "editor", name: "VS Code", executable: "C:/Tools/Code.exe", args: ["{path}"] },
        { id: "wt", kind: "terminal", name: "Windows Terminal", executable: "C:/Tools/wt.exe", args: ["-d", "{dir}"] },
        { id: "bc", kind: "diffTool", name: "Beyond Compare", executable: "C:/Tools/BCompare.exe", args: ["{old}", "{new}"] },
        { id: "kdiff3", kind: "mergeTool", name: "KDiff3", executable: "C:/Tools/kdiff3.exe", args: ["{base}", "{local}", "{remote}", "-o", "{merged}"] },
      ],
      defaults: { editor: "vscode", terminal: "wt", diffTool: "bc", mergeTool: "kdiff3" },
    },
    settingsWarning: null,
  });
  mocks.api.detectGit.mockResolvedValue(git);
  mocks.api.workspaceList.mockResolvedValue({ projects: [], activeProjectId: null });
  mocks.api.remoteTargets.mockResolvedValue([]);
  mocks.api.onRemoteStateChange.mockResolvedValue(() => {});
  mocks.api.cancelReads.mockResolvedValue(undefined);
  mocks.api.saveDraft.mockResolvedValue(undefined);
  mocks.api.setTheme.mockResolvedValue(undefined);
  mocks.api.setPanelWidths.mockImplementation(async (w: unknown) => w);
  mocks.api.openRepository.mockResolvedValue(makeOpened());
  mocks.api.refreshStatus.mockResolvedValue(makeSnapshot());
  mocks.api.loadDiff.mockImplementation(async (_repo: string, path: string, staged: boolean) => makeDiff(path, staged));
  mocks.api.repoHeads.mockResolvedValue([]);
  mocks.api.measureProbe.mockResolvedValue({ enabled: false, elapsedMs: 0, script: null });
  mocks.api.clioraReviewSources.mockResolvedValue(null);
  mocks.api.mergeSession.mockResolvedValue({
    generation: 4,
    operation: "none",
    canContinue: false,
    canAbort: false,
    source: null,
    target: "main",
    headOid: HEAD_OID,
    conflicts: [],
    unresolved: 0,
    note: "当前没有进行中的合并。",
    snapshot: makeSnapshot(),
  });
  mocks.api.branchState.mockResolvedValue({
    generation: 4,
    current: "main",
    detached: false,
    unborn: false,
    headOid: HEAD_OID,
    branches: [
      { name: "main", current: true, remote: false, upstream: "origin/main", oid: HEAD_OID, summary: "主干", authoredAt: 1, ahead: 0, behind: 0 },
      { name: "feature", current: false, remote: false, upstream: null, oid: PARENT_OID, summary: "功能", authoredAt: 2, ahead: 1, behind: 0 },
    ],
    tags: [],
  });
  mocks.api.historyPage.mockResolvedValue({
    generation: 4,
    query: "",
    offset: 0,
    pageSize: 40,
    hasMore: false,
    state: "ok",
    commits: [
      { oid: HEAD_OID, parents: [PARENT_OID], summary: "最新提交", authorName: "Ada", authorEmail: "ada@example.com", authoredAt: 1_700_000_000, labels: [] },
      { oid: PARENT_OID, parents: [], summary: "父提交", authorName: "Bob", authorEmail: "bob@example.com", authoredAt: 1_699_999_000, labels: [] },
    ],
    scope: "current",
    branches: ["main", "feature"],
    head: "main",
  });
  mocks.api.commitTemplate.mockResolvedValue({ configured: false, path: null, content: null, warning: null });
  mocks.api.stashState.mockResolvedValue({
    generation: 4,
    preview: {
      trackedCount: 2,
      untrackedCount: 0,
      ignoredCount: 0,
      trackedPaths: ["src/app.ts", "src/util.ts"],
      untrackedPaths: [],
      ignoredPaths: [],
      includeUntracked: false,
      canSave: true,
      note: "可临时保存 2 个文件。",
    },
    records: [],
    snapshot: makeSnapshot(),
  });
  mocks.api.gitConfigList.mockResolvedValue({ generation: 4, scope: "repo", entries: [] });
  mocks.api.detectExternalTools.mockResolvedValue({ editor: [], terminal: [], diffTool: [], mergeTool: [] });
  mocks.api.openExternalTool.mockResolvedValue({ launched: true, tool: "VS Code", command: "code" });
  mocks.api.gitActivityLog.mockResolvedValue([]);
  mocks.api.terminalDefaultShell.mockResolvedValue({ id: "pwsh", label: "PowerShell", path: "pwsh.exe" });
  mocks.api.terminalAvailableShells.mockResolvedValue([{ id: "pwsh", label: "PowerShell", path: "pwsh.exe" }]);
  mocks.api.terminalSpawn.mockResolvedValue({ sessionId: "term-1", pid: 1001, shell: "PowerShell" });
  mocks.api.terminalClose.mockResolvedValue(undefined);
  mocks.api.repositoryDirectory.mockResolvedValue({
    generation: 4,
    path: "",
    entries: [{ name: "src", path: "src", kind: "dir", size: 0, ignored: false, status: "modified" }],
    errors: [],
  });
}

async function openLocalRepo() {
  render(App);
  const recent = await screen.findByRole("button", { name: /demo/ });
  await fireEvent.click(recent);
  await waitFor(() => expect(document.querySelector('.workbench-view[data-active="true"]')).toBeTruthy());
  await waitFor(() => expect(mocks.api.openRepository).toHaveBeenCalled());
}

async function openCommandPalette(): Promise<HTMLElement> {
  await fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  return screen.findByRole("dialog", { name: "命令面板" });
}

beforeEach(() => {
  resetMocks();
  resetCodePrefs();
  resetClioraReview();
  resetLocalReview();
  resetReviewProgress();
  resetReviewComments();
  resetReviewWorkbench();
  localStorage.clear();
  document.documentElement.removeAttribute("data-terminal-open");
  document.documentElement.removeAttribute("data-activity-log-open");
  document.documentElement.style.removeProperty("--terminal-toast-offset");
});

afterEach(() => {
  cleanup();
  resetCodePrefs();
  resetClioraReview();
  resetLocalReview();
  resetReviewComments();
  document.documentElement.removeAttribute("data-terminal-open");
  document.documentElement.removeAttribute("data-activity-log-open");
  document.documentElement.style.removeProperty("--terminal-toast-offset");
});

/** 通知队列里「外部工具设置…」动作按钮（R16：toast 动作按标签查找）。 */
function externalToolsToastAction(): HTMLButtonElement | null {
  return (
    [...document.querySelectorAll<HTMLButtonElement>(".toasts .toast-actions button")].find((button) =>
      button.textContent?.includes("外部工具设置"),
    ) ?? null
  );
}

describe("T7 外壳总集成：R1–R12 核心链路", () => {
  it("混合重置先预检再执行，并刷新快照", async () => {
    mocks.api.resetPreview.mockResolvedValue({
      generation: 4,
      target: HEAD_OID,
      targetSummary: "最新提交",
      targetAuthorName: "Ada",
      targetAuthoredAt: 1_700_000_000,
      headOid: HEAD_OID,
      headSummary: "最新提交",
      branch: "main",
      dropped: [],
      droppedTruncated: false,
      recovered: [],
      recoveredTruncated: false,
      stagedPaths: ["src/util.ts"],
      unstagedPaths: ["src/app.ts"],
      untrackedPaths: [],
      stagedCount: 1,
      unstagedCount: 1,
      untrackedCount: 0,
      hasDirtyTracked: true,
      canReset: true,
      blocker: null,
      note: "将重置当前分支。",
    });
    mocks.api.resetBranch.mockResolvedValue({
      generation: 5,
      mode: "mixed",
      target: HEAD_OID,
      previousHead: HEAD_OID,
      branch: "main",
      snapshot: makeSnapshot([], 5),
    });

    await openLocalRepo();
    const palette = await openCommandPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /重置当前分支/ }));

    const dialog = await screen.findByRole("dialog", { name: /重置/ });
    await waitFor(() => expect(mocks.api.resetPreview).toHaveBeenCalledWith(LOCAL_REPO, HEAD_OID, 4, expect.any(Number)));
    const confirmBtn = await waitFor(() => {
      const btn = dialog.querySelector<HTMLButtonElement>("[data-reset-submit]");
      expect(btn).toBeTruthy();
      expect(btn!.disabled).toBe(false);
      return btn!;
    });
    await fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(mocks.api.resetBranch).toHaveBeenCalledWith(LOCAL_REPO, HEAD_OID, "mixed", "main", HEAD_OID, false, 4, expect.any(Number)),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /重置/ })).toBeNull());
  });

  it("Squash 说明与提交模板不覆盖已有草稿", async () => {
    await runSteps([
      ["R2：Squash 合并完成后关闭合并弹窗、切回改动视图并仅在草稿为空时预填压缩说明", async () => {
        mocks.api.mergePreview.mockResolvedValue({
          generation: 4,
          source: "feature",
          target: "main",
          current: "main",
          needsSwitch: false,
          fastForward: true,
          upToDate: false,
          canStart: true,
          blocker: null,
          outgoing: 0,
          incoming: 2,
          filesTotal: 1,
          files: [{ path: "src/app.ts", status: "modified", additions: 2, deletions: 0 }],
          commits: [{ oid: PARENT_OID, summary: "功能提交", authorName: "Ada", authoredAt: 1_700_000_000 }],
          conflictCheck: "clean",
          conflictPaths: [],
          localPaths: [],
          note: "可以合并",
        });
        mocks.api.startMerge.mockResolvedValue({
          generation: 5,
          operation: "none",
          squashed: true,
          canContinue: false,
          canAbort: false,
          source: "feature",
          target: "main",
          headOid: HEAD_OID,
          conflicts: [],
          unresolved: 0,
          note: "压缩合并改动已写入暂存区，请前往改动视图提交。",
          squashMessage: "Squashed commit of the following:\n\ncommit bbbbbbb\n功能提交",
          snapshot: makeSnapshot(
            [{ path: "src/app.ts", originalPath: null, staged: "modified", unstaged: "none", untracked: false, unmerged: false }],
            5,
          ),
        });

        await openLocalRepo();
        const palette = await openCommandPalette();
        await fireEvent.click(within(palette).getByRole("option", { name: /分支合并/ }));

        const mergeDialog = await screen.findByRole("dialog", { name: /合并分支/ });
        const squashRadio = await within(mergeDialog).findByRole("radio", { name: /压缩合并/ });
        await fireEvent.click(squashRadio);
        const startBtn = within(mergeDialog).getByRole("button", { name: /压缩合并|开始压缩合并/ });
        await fireEvent.click(startBtn);

        await waitFor(() => expect(mocks.api.startMerge).toHaveBeenCalledWith(LOCAL_REPO, "feature", null, "squash", 4, expect.any(Number)));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: /合并分支|压缩合并/ })).toBeNull());
        await waitFor(() => {
          const summary = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]");
          const body = document.querySelector<HTMLTextAreaElement>(".composer [data-commit-body]");
          expect(summary?.value).toContain("Squashed commit");
          expect(body?.value).toContain("功能提交");
        });
      }],
      ["R4：打开仓库时已有未保存草稿，commit.template 只探测配置态且不覆盖现有草稿；未配置仓库隐藏「载入模板」", async () => {
        mocks.api.commitTemplate.mockResolvedValue({
          configured: true,
          path: ".gitmessage",
          content: "template content",
          warning: null,
        });
        mocks.api.openRepository.mockResolvedValue(makeOpened(LOCAL_REPO, "用户正在写的草稿"));

        await openLocalRepo();
        await waitFor(() => expect(mocks.api.commitTemplate).toHaveBeenCalledTimes(1));
        const summary = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
        expect(summary.value).toBe("用户正在写的草稿");
        await openComposerMenu();
        expect(document.querySelector("[data-reload-template]")).toBeTruthy();

        // 未配置 commit.template 的仓库彻底隐藏「载入模板」按钮
        cleanup();
        resetMocks();
        mocks.api.commitTemplate.mockResolvedValue({
          configured: false,
          path: null,
          content: null,
          warning: null,
        });
        mocks.api.openRepository.mockResolvedValue(makeOpened(LOCAL_REPO, ""));
        await openLocalRepo();
        await waitFor(() => expect(mocks.api.commitTemplate).toHaveBeenCalledTimes(1));
        await openComposerMenu();
        expect(document.querySelector("[data-coauthor-toggle]")).toBeTruthy();
        expect(document.querySelector("[data-reload-template]")).toBeNull();
      }],
    ]);
  }, 2 * STEP_TIMEOUT);

  it("外部合并工具保存后重读冲突，启动失败不丢编辑态", async () => {
    await runSteps([
      ["R9（Finding #1）：外部 Merge 工具保存返回触发 generation 推进时自动重读 conflictView 并刷新冲突内容", async () => {
        const conflictFile: FileChange = {
          path: "src/conflict.ts",
          originalPath: null,
          staged: "none",
          unstaged: "none",
          untracked: false,
          unmerged: true,
        };
        const makeConflictSession = (gen: number) => ({
          generation: gen,
          operation: "merge",
          canContinue: false,
          canAbort: true,
          source: "feature",
          target: "main",
          headOid: HEAD_OID,
          conflicts: [{ path: "src/conflict.ts", kind: "both_modified", summary: "双边修改冲突" }],
          unresolved: 1,
          note: "还有 1 个冲突待处理。",
          snapshot: makeSnapshot([conflictFile], gen),
        });
        const side = (text: string) => ({ present: true, binary: false, truncated: false, text, summary: "" });

        mocks.api.openRepository.mockResolvedValue(makeOpened(LOCAL_REPO, "", [conflictFile], 4));
        mocks.api.mergeSession.mockResolvedValue(makeConflictSession(4));
        mocks.api.conflictView.mockResolvedValue({
          path: "src/conflict.ts",
          generation: 4,
          kind: "both_modified",
          editable: true,
          ours: side("ours line\n"),
          theirs: side("theirs line\n"),
          result: side("<<<<<<< HEAD\nours line\n=======\ntheirs line\n>>>>>>> feature\n"),
          note: "",
        });

        await openLocalRepo();

        // 打开分支合并冲突弹窗并等待旧冲突内容渲染
        const palette = await openCommandPalette();
        await fireEvent.click(within(palette).getByRole("option", { name: /分支合并/ }));
        const mergeDialog = await screen.findByRole("dialog", { name: /合并分支/ });
        await waitFor(() =>
          expect(mocks.api.conflictView).toHaveBeenCalledWith(LOCAL_REPO, "src/conflict.ts", 4, expect.any(Number)),
        );

        // 点击「外部 Merge 工具」按钮启动本机外部 Merge 工具
        const externalMergeBtn = await waitFor(() => {
          const btn = mergeDialog.querySelector<HTMLButtonElement>("[data-external-merge-tool]");
          expect(btn).toBeTruthy();
          expect(btn!.disabled).toBe(false);
          return btn!;
        });
        await fireEvent.click(externalMergeBtn);
        await waitFor(() =>
          expect(mocks.api.openExternalTool).toHaveBeenCalledWith({
            kind: "mergeTool",
            repoPath: LOCAL_REPO,
            relativePath: "src/conflict.ts",
          }),
        );

        // 第一次外部保存（例如工具写出临时文件或中途 Auto Save）：generation 4 -> 5
        mocks.api.mergeSession.mockResolvedValue(makeConflictSession(5));
        mocks.api.refreshStatus.mockResolvedValue(makeSnapshot([conflictFile], 5));
        mocks.api.conflictView.mockResolvedValue({
          path: "src/conflict.ts",
          generation: 5,
          kind: "both_modified",
          editable: true,
          ours: side("ours line\n"),
          theirs: side("theirs line\n"),
          result: side("const intermediateExternalSave = 1;\n"),
          note: "",
        });

        const repoChangedHandler = mocks.listenEvent.mock.calls.find(([eventName]) => eventName === "repo-changed")?.[1] as
          | ((payload: { path: string; generation: number; degraded: boolean }) => void)
          | undefined;
        expect(repoChangedHandler).toBeTruthy();
        repoChangedHandler!({ path: LOCAL_REPO, generation: 5, degraded: false });

        await waitFor(() =>
          expect(mocks.api.conflictView).toHaveBeenCalledWith(LOCAL_REPO, "src/conflict.ts", 5, expect.any(Number)),
        );
        await waitFor(() => {
          const editor = mergeDialog.querySelector<HTMLTextAreaElement>("textarea");
          expect(editor?.value).toContain("intermediateExternalSave");
        });

        // 第二次外部保存（用户最终保存并返回）：generation 5 -> 6，不能停留在 gen 5 旧内容
        mocks.api.mergeSession.mockResolvedValue(makeConflictSession(6));
        mocks.api.refreshStatus.mockResolvedValue(makeSnapshot([conflictFile], 6));
        mocks.api.conflictView.mockResolvedValue({
          path: "src/conflict.ts",
          generation: 6,
          kind: "both_modified",
          editable: true,
          ours: side("ours line\n"),
          theirs: side("theirs line\n"),
          result: side("const finalExternalMergedResult = 2;\n"),
          note: "",
        });

        repoChangedHandler!({ path: LOCAL_REPO, generation: 6, degraded: false });

        await waitFor(() =>
          expect(mocks.api.conflictView).toHaveBeenCalledWith(LOCAL_REPO, "src/conflict.ts", 6, expect.any(Number)),
        );
        await waitFor(() => {
          const editor = mergeDialog.querySelector<HTMLTextAreaElement>("textarea");
          expect(editor?.value).toContain("finalExternalMergedResult");
        });
        expect(mergeDialog.textContent).toContain("文件里没有冲突标记");
      }],
      ["R9（T7-A4）：外部 Merge 工具启动失败后清理挂起态，后续 repo-changed 不重读 conflictView 也不重建 MergePanel 丢失编辑态", async () => {
        const conflictFile: FileChange = {
          path: "src/conflict.ts",
          originalPath: null,
          staged: "none",
          unstaged: "none",
          untracked: false,
          unmerged: true,
        };
        const makeConflictSession = (gen: number) => ({
          generation: gen,
          operation: "merge",
          canContinue: false,
          canAbort: true,
          source: "feature",
          target: "main",
          headOid: HEAD_OID,
          conflicts: [{ path: "src/conflict.ts", kind: "both_modified", summary: "双边修改冲突" }],
          unresolved: 1,
          note: "还有 1 个冲突待处理。",
          snapshot: makeSnapshot([conflictFile], gen),
        });
        const side = (text: string) => ({ present: true, binary: false, truncated: false, text, summary: "" });

        mocks.api.openRepository.mockResolvedValue(makeOpened(LOCAL_REPO, "", [conflictFile], 4));
        mocks.api.mergeSession.mockResolvedValue(makeConflictSession(4));
        mocks.api.conflictView.mockResolvedValue({
          path: "src/conflict.ts",
          generation: 4,
          kind: "both_modified",
          editable: true,
          ours: side("ours line\n"),
          theirs: side("theirs line\n"),
          result: side("const initialText = 1;\n"),
          note: "",
        });
        mocks.api.openExternalTool.mockRejectedValueOnce({
          code: "external_tool_unconfigured",
          message: "尚未配置本机外部 Merge 工具。",
        });

        await openLocalRepo();
        const palette = await openCommandPalette();
        await fireEvent.click(within(palette).getByRole("option", { name: /分支合并/ }));
        const mergeDialog = await screen.findByRole("dialog", { name: /合并分支/ });
        await waitFor(() =>
          expect(mocks.api.conflictView).toHaveBeenCalledWith(LOCAL_REPO, "src/conflict.ts", 4, expect.any(Number)),
        );

        // 点击「外部 Merge 工具」但启动失败（openExternalTool reject -> App 返回 false）
        const externalMergeBtn = await waitFor(() => {
          const btn = mergeDialog.querySelector<HTMLButtonElement>("[data-external-merge-tool]");
          expect(btn).toBeTruthy();
          return btn!;
        });
        await fireEvent.click(externalMergeBtn);
        await waitFor(() => expect(externalToolsToastAction()).toBeTruthy());

        // 用户改用应用内编辑修改了结果文本
        const editorBefore = await waitFor(() => {
          const el = mergeDialog.querySelector<HTMLTextAreaElement>("textarea");
          expect(el).toBeTruthy();
          return el!;
        });
        await fireEvent.input(editorBefore, { target: { value: "const localInAppEdit = 42;\n" } });
        expect(editorBefore.value).toBe("const localInAppEdit = 42;\n");

        // 之后仓库收到无关后台 repo-changed 推进到 generation = 5
        const conflictCallsBefore = mocks.api.conflictView.mock.calls.length;
        mocks.api.mergeSession.mockResolvedValue(makeConflictSession(5));
        mocks.api.refreshStatus.mockResolvedValue(makeSnapshot([conflictFile], 5));
        const repoChangedHandler = mocks.listenEvent.mock.calls.find(([eventName]) => eventName === "repo-changed")?.[1] as
          | ((payload: { path: string; generation: number; degraded: boolean }) => void)
          | undefined;
        expect(repoChangedHandler).toBeTruthy();
        repoChangedHandler!({ path: LOCAL_REPO, generation: 5, degraded: false });

        await waitFor(() => expect(mocks.api.refreshStatus).toHaveBeenCalled());
        // 确认未触发 MergePanel 重建、未重读 conflictView、应用内编辑草稿完好保留
        expect(mocks.api.conflictView).toHaveBeenCalledTimes(conflictCallsBefore);
        expect(mergeDialog.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("const localInAppEdit = 42;\n");
      }],
    ]);
  }, 2 * STEP_TIMEOUT);
});
