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
import FileTree from "../src/lib/components/FileTree.svelte";
import TitleBar from "../src/lib/components/TitleBar.svelte";
import { pickMenuItem, rootMenu } from "./helpers/menu";

const LOCAL_REPO = "C:/work/demo";
const REMOTE_REPO = "ssh://prod-host/srv/app";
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
  it("R1：通过命令面板 task.reset 打开 ResetModal，预检并执行混合重置后刷新快照", async () => {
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

  it("R2：Squash 合并完成后关闭合并弹窗、切回改动视图并仅在草稿为空时预填压缩说明", async () => {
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
  });

  it("R3：从文件列表右键「临时保存此文件…」打开 StashModal 并预选目标文件路径", async () => {
    await openLocalRepo();
    const row = await waitFor(() => {
      const el = [...document.querySelectorAll<HTMLElement>('.workbench-view[data-active="true"] .file-row')].find((node) =>
        node.textContent?.includes("app.ts"),
      );
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.contextMenu(row, { clientX: 60, clientY: 60 });
    const stashItem = await screen.findByRole("menuitem", { name: /临时保存此文件/ });
    await fireEvent.click(stashItem);

    const dialog = await screen.findByRole("dialog", { name: /临时保存/ });
    await waitFor(() => expect(mocks.api.stashState).toHaveBeenCalled());
    expect(dialog.textContent).toContain("src/app.ts");
  });

  it("R4：自动加载 commit.template、勾选 --allow-empty / --no-verify 提交后自动复位，且可直达 Git 配置分区", async () => {
    mocks.api.commitTemplate.mockResolvedValue({
      configured: true,
      path: ".gitmessage",
      content: "feat: 模板占位\n",
      warning: null,
    });
    mocks.api.openRepository.mockResolvedValue(makeOpened(LOCAL_REPO, "", [
      { path: "src/app.ts", originalPath: null, staged: "none", unstaged: "modified", untracked: false, unmerged: false },
    ]));
    mocks.api.commitChanges.mockResolvedValue({
      oid: "c".repeat(40),
      snapshot: makeSnapshot([], 5),
    });

    await openLocalRepo();
    // 草稿为空时自动载入模板
    await waitFor(() => {
      const summary = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]");
      expect(summary?.value).toBe("feat: 模板占位");
    });

    // 展开提交选项，勾选 --allow-empty 与 --no-verify
    const optionsToggle = document.querySelector<HTMLButtonElement>(".composer [data-commit-options-toggle]")
      ?? screen.getByRole("button", { name: /提交选项/ });
    await fireEvent.click(optionsToggle);

    const allowEmptyBox = screen.getByRole("checkbox", { name: /允许空提交/ });
    const noVerifyBox = screen.getByRole("checkbox", { name: /跳过提交钩子/ });
    await fireEvent.click(allowEmptyBox);
    await fireEvent.click(noVerifyBox);

    // 0 个已暂存文件也能提交，且第 5 参数携带 options
    const commitBtn = screen.getByRole("button", { name: /提交到本地/ });
    expect(commitBtn.hasAttribute("disabled")).toBe(false);
    await fireEvent.click(commitBtn);

    await waitFor(() =>
      expect(mocks.api.commitChanges).toHaveBeenCalledWith(
        LOCAL_REPO,
        "feat: 模板占位\n",
        4,
        expect.any(Number),
        expect.objectContaining({ allowEmpty: true, noVerify: true }),
      ),
    );

    // 提交成功后 --allow-empty 与 --no-verify 自动复位为关闭
    await waitFor(() => {
      expect((allowEmptyBox as HTMLInputElement).checked).toBe(false);
      expect((noVerifyBox as HTMLInputElement).checked).toBe(false);
    });

    // 通过命令面板 task.gitConfig 直达 SettingsModal 的 git-config 分区
    const palette = await openCommandPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /Git 配置/ }));
    const settingsDialog = await screen.findByRole("dialog", { name: /设置/ });
    expect(settingsDialog.querySelector('[data-settings-section="git-config"]')).toBeTruthy();
  });

  it("R4：打开仓库时已有未保存草稿，commit.template 只探测配置态且不覆盖现有草稿；未配置仓库隐藏「载入模板」", async () => {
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
    await fireEvent.focus(summary);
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
    await fireEvent.focus(document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!);
    expect(document.querySelector("[data-reload-template]")).toBeNull();
  });

  it("R6：从 DiffView 右键触发「查看此行历史」唤起 LineHistoryModal 并请求 lineHistory", async () => {
    mocks.api.lineHistory.mockResolvedValue({
      generation: 4,
      path: "src/app.ts",
      startLine: 2,
      endLine: 2,
      rev: null,
      hasMore: false,
      entries: [
        {
          commit: {
            oid: HEAD_OID,
            parents: [PARENT_OID],
            summary: "最新提交",
            authorName: "Ada",
            authorEmail: "ada@example.com",
            authoredAt: 1_700_000_000,
            labels: [],
          },
          filePath: "src/app.ts",
          patch: "@@ -1,1 +1,2 @@\n+const b = 2;",
          lines: [
            { kind: "hunk", text: "@@ -1,1 +1,2 @@", oldNo: null, newNo: null, hunkIndex: 0 },
            { kind: "add", text: "+const b = 2;", oldNo: null, newNo: 2, hunkIndex: 0 },
          ],
        },
      ],
    });

    await openLocalRepo();
    const diffLine = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('.workbench-view[data-active="true"] .diff-line.add');
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.contextMenu(diffLine, { clientX: 80, clientY: 80 });
    const lineHistoryItem = await screen.findByRole("menuitem", { name: /查看第 2 行历史/ });
    await fireEvent.click(lineHistoryItem);

    await screen.findByRole("dialog", { name: /行历史/ });
    await waitFor(() =>
      expect(mocks.api.lineHistory).toHaveBeenCalledWith(LOCAL_REPO, "src/app.ts", 2, 2, null, 20, 4, expect.any(Number)),
    );
  });

  it("R7：改动左栏顶条仅留临时保存与工作区工具菜单，通过工具菜单打开 PatchModal 并调用 exportPatch 导出补丁", async () => {
    mocks.savePatchFile.mockResolvedValue("C:/work/changes.patch");
    mocks.api.exportPatch.mockResolvedValue({
      generation: 4,
      path: "C:/work/changes.patch",
      byteLen: 256,
      files: ["src/app.ts"],
      patchText: "diff --git a/src/app.ts b/src/app.ts\n",
    });

    await openLocalRepo();
    expect(document.querySelector('.workbench-view[data-active="true"] [data-pane-local-review]')).toBeNull();
    expect(document.querySelector('.workbench-view[data-active="true"] [data-pane-patch]')).toBeNull();
    const toolsBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-pane-tools]')!;
    expect(toolsBtn).toBeTruthy();
    await fireEvent.click(toolsBtn);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "补丁导出与应用…" }));

    const dialog = await screen.findByRole("dialog", { name: /补丁/ });
    const exportTab = within(dialog).getByRole("tab", { name: /导出/ });
    await fireEvent.click(exportTab);
    const exportBtn = within(dialog).getByRole("button", { name: /导出为 \.patch|保存为 \.patch/ });
    await fireEvent.click(exportBtn);

    await waitFor(() => expect(mocks.api.exportPatch).toHaveBeenCalled());
  });

  it("R8 & R9：命令面板直达外部工具配置，本地仓库支持外部编辑器/终端，SSH 远端仓库禁用并说明原因", async () => {
    await openLocalRepo();

    // 1. 命令面板打开外部工具配置分区
    let palette = await openCommandPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /外部工具配置/ }));
    const settingsDialog = await screen.findByRole("dialog", { name: /设置/ });
    expect(settingsDialog.querySelector('[data-settings-section="external-tools"]')).toBeTruthy();
    await fireEvent.click(within(settingsDialog).getByRole("button", { name: "关闭对话框" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /设置/ })).toBeNull());

    // 2. 本地仓库：命令面板调用外部终端与外部编辑器均走 api.openExternalTool
    palette = await openCommandPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /在外部终端中打开/ }));
    await waitFor(() =>
      expect(mocks.api.openExternalTool).toHaveBeenCalledWith(expect.objectContaining({ kind: "terminal", repoPath: LOCAL_REPO })),
    );

    // 3. App 内真实 TitleBar 右键菜单：本地仓库可直接调用外部编辑器
    const appRepoSwitch = document.querySelector<HTMLButtonElement>(".titlebar .repo-switch")!;
    await fireEvent.contextMenu(appRepoSwitch, { clientX: 30, clientY: 20 });
    const appEditorMenu = await screen.findByRole("menuitem", { name: /在 VS Code 中打开/ });
    expect(appEditorMenu.getAttribute("aria-disabled")).not.toBe("true");
    await fireEvent.click(appEditorMenu);
    await waitFor(() =>
      expect(mocks.api.openExternalTool).toHaveBeenCalledWith(expect.objectContaining({ kind: "editor", repoPath: LOCAL_REPO })),
    );

    // 4. TitleBar 右键菜单（SSH 远端仓库）：外部工具条目禁用并说明原因
    const onEditor = vi.fn();
    const onTerminal = vi.fn();
    const tbRemote = render(TitleBar, {
      props: {
        repo: { name: "app", path: REMOTE_REPO },
        branch: "main",
        theme: "dark",
        onPalette: vi.fn(),
        onRepo: vi.fn(),
        onBranch: vi.fn(),
        onFetch: vi.fn(),
        onPull: vi.fn(),
        onPush: vi.fn(),
        onRemote: vi.fn(),
        onTheme: vi.fn(),
        onSettings: vi.fn(),
        onOpenExternalEditor: onEditor,
        onOpenExternalTerminal: onTerminal,
        externalToolsDisabledReason: "外部本机工具仅支持本地仓库",
      },
    });
    const repoSwitchRemote = tbRemote.container.querySelector<HTMLButtonElement>(".repo-switch")!;
    await fireEvent.contextMenu(repoSwitchRemote, { clientX: 30, clientY: 20 });
    const remoteEditorMenu = await screen.findByRole("menuitem", { name: /在外部编辑器中打开/ });
    const remoteTerminalMenu = await screen.findByRole("menuitem", { name: /在外部终端中打开/ });
    expect(remoteEditorMenu.getAttribute("aria-disabled")).toBe("true");
    expect(remoteEditorMenu.getAttribute("title")).toContain("外部本机工具仅支持本地仓库");
    expect(remoteTerminalMenu.getAttribute("aria-disabled")).toBe("true");
    expect(remoteTerminalMenu.textContent).toContain("外部本机工具仅支持本地仓库");
    await fireEvent.click(remoteEditorMenu);
    expect(onEditor).not.toHaveBeenCalled();
    tbRemote.unmount();

    // 5. FileTree 右键菜单：SSH 远端仓库禁用外部本机工具并给原因
    const treeNode = {
      path: "src/app.ts",
      name: "app.ts",
      kind: "file" as const,
      ignored: false,
      size: 120,
      error: null,
      children: null,
      expanded: false,
      loading: false,
      failure: null,
      split: false,
    };
    const ftRemote = render(FileTree, {
      props: {
        rows: [
          {
            node: treeNode,
            path: "src/app.ts",
            label: "app.ts",
            kind: "file",
            depth: 0,
            expanded: false,
            expandable: false,
            loading: false,
            failure: null,
            empty: false,
            chain: 1,
            splittable: false,
            segment: false,
            ignored: false,
            size: 120,
            error: null,
          },
        ],
        selectedPath: null,
        selectedPaths: new Set<string>(),
        loading: false,
        failure: null,
        query: "",
        includeIgnored: false,
        disabled: false,
        remote: true,
        onQuery: vi.fn(),
        onIncludeIgnored: vi.fn(),
        onToggle: vi.fn(),
        onSelect: vi.fn(),
        onSelectAll: vi.fn(),
        onClearSelection: vi.fn(),
        onSplit: vi.fn(),
        onRefresh: vi.fn(),
        onOpenExternalEditor: onEditor,
        onOpenExternalTerminal: onTerminal,
        externalEditorDisabledReason: "外部本机工具仅支持本地仓库",
        externalTerminalDisabledReason: "外部本机工具仅支持本地仓库",
      },
    });
    const treeRow = await waitFor(() => {
      const node = ftRemote.container.querySelector<HTMLElement>('[role="treeitem"]');
      expect(node).toBeTruthy();
      return node!;
    });
    await fireEvent.contextMenu(treeRow, { clientX: 40, clientY: 40 });
    const remoteMenu = await screen.findByRole("menu");
    // 远端仓库目录行不展示本地外部工具入口与设置项，保持菜单干净。
    expect(within(remoteMenu).queryByRole("menuitem", { name: /在外部终端中打开/ })).toBeNull();
    expect(within(remoteMenu).queryByRole("menuitem", { name: /外部工具设置/ })).toBeNull();
    expect(onTerminal).not.toHaveBeenCalled();
    ftRemote.unmount();
  });

  it("R11：状态栏默认隐藏活动日志按钮，通过工作区工具菜单展开后与终端互斥切换并同步 data-activity-log-open", async () => {
    mocks.api.gitActivityLog.mockResolvedValue([
      {
        id: 1,
        timestampMs: 1_700_000_000_000,
        source: "local",
        kind: "read",
        args: ["status", "--porcelain"],
        status: "ok",
        exitCode: 0,
        durationMs: 12,
        stdoutExcerpt: "",
        stderrExcerpt: "",
      },
    ]);

    await openLocalRepo();
    // 默认无错误且未展开时，状态栏不渲染常驻活动日志按钮
    expect(document.querySelector("[data-activity-log-toggle]")).toBeNull();
    const terminalToggle = document.querySelector<HTMLButtonElement>("[data-terminal-toggle]")!;
    expect(terminalToggle).toBeTruthy();

    // 从改动左栏「更多工作区工具」展开 Git 活动日志抽屉，状态栏随之浮现活动日志收起入口
    const toolsBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-pane-tools]')!;
    await fireEvent.click(toolsBtn);
    await fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Git 活动日志" }));
    await waitFor(() => expect(mocks.api.gitActivityLog).toHaveBeenCalledWith(LOCAL_REPO));
    await waitFor(() => expect(document.documentElement.dataset.activityLogOpen).toBe("true"));
    expect(document.documentElement.dataset.terminalOpen).not.toBe("true");
    expect(document.querySelector("[data-activity-log-toggle]")).toBeTruthy();

    // 点击底部终端开关：自动收起活动日志抽屉（且无失败计数时状态栏按钮随之隐藏），打开终端
    await fireEvent.click(terminalToggle);
    await waitFor(() => expect(document.documentElement.dataset.terminalOpen).toBe("true"));
    expect(document.documentElement.dataset.activityLogOpen).toBeUndefined();
    expect(document.querySelector("[data-activity-log-toggle]")).toBeNull();

    // 再次通过工作区工具菜单展开活动日志：自动收起终端，重新展开活动日志抽屉
    await fireEvent.click(toolsBtn);
    await fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Git 活动日志" }));
    await waitFor(() => expect(document.documentElement.dataset.activityLogOpen).toBe("true"));
    expect(document.documentElement.dataset.terminalOpen).toBeUndefined();
  });

  it("R11（T6-A2）：活动日志抽屉默认关闭期间发生 Git 失败，状态栏自动浮现失败计数入口并可点击展开", async () => {
    mocks.api.gitActivityLog.mockResolvedValue([]);
    await openLocalRepo();
    expect(document.querySelector("[data-activity-log-toggle]")).toBeNull();

    // 模拟在抽屉关闭状态下执行提交失败，后端活动日志新增 1 条 error 记录
    mocks.api.commitChanges.mockRejectedValueOnce({ code: "git", message: "提交钩子拒绝" });
    mocks.api.gitActivityLog.mockResolvedValue([
      {
        id: 2,
        timestampMs: 1_700_000_001_000,
        source: "local",
        kind: "write",
        args: ["commit", "-m", "feat: fail"],
        status: "error",
        exitCode: 1,
        durationMs: 25,
        stdoutExcerpt: "",
        stderrExcerpt: "hook declined",
      },
    ]);

    const summary = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
    await fireEvent.input(summary, { target: { value: "feat: fail" } });
    await fireEvent.click(screen.getByRole("button", { name: "提交到本地" }));

    // 抽屉仍关闭，但状态栏自动浮现活动日志按钮及失败计数 1
    const toggle = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-activity-log-toggle]");
      expect(btn).toBeTruthy();
      return btn!;
    });
    expect(document.querySelector("[data-activity-error-count]")?.textContent?.trim()).toBe("1");
    expect(document.documentElement.dataset.activityLogOpen).toBeUndefined();

    // 点击状态栏按钮即可直接展开活动日志抽屉
    await fireEvent.click(toggle);
    await waitFor(() => expect(document.documentElement.dataset.activityLogOpen).toBe("true"));
  });

  it("R11（T6-A3）：提交并推送部分失败（本地提交成功但推送失败）时，活动日志抽屉关闭期间也会刷新状态栏异常计数", async () => {
    mocks.api.gitActivityLog.mockResolvedValue([]);
    await openLocalRepo();
    expect(document.querySelector("[data-activity-log-toggle]")).toBeNull();

    const nextSnap = makeSnapshot([], 5);
    mocks.api.commitAndPush.mockResolvedValueOnce({
      oid: HEAD_OID,
      branch: "main",
      generation: 5,
      summary: "已提交到本地，但推送失败。",
      pushed: false,
      retryPush: true,
      pushUnconfirmed: false,
      pushError: "远端拒绝推送（non-fast-forward）",
      snapshot: nextSnap,
    });
    mocks.api.gitActivityLog.mockResolvedValue([
      {
        id: 3,
        timestampMs: 1_700_000_002_000,
        source: "local",
        kind: "write",
        args: ["push"],
        status: "error",
        exitCode: 1,
        durationMs: 40,
        stdoutExcerpt: "",
        stderrExcerpt: "non-fast-forward",
      },
    ]);

    const summary = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
    await fireEvent.input(summary, { target: { value: "feat: partial push fail" } });
    await fireEvent.click(screen.getByRole("button", { name: "提交并推送" }));

    const toggle = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-activity-log-toggle]");
      expect(btn).toBeTruthy();
      return btn!;
    });
    expect(document.querySelector("[data-activity-error-count]")?.textContent?.trim()).toBe("1");
    expect(document.documentElement.dataset.activityLogOpen).toBeUndefined();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("R9（Finding #1）：外部 Merge 工具保存返回触发 generation 推进时自动重读 conflictView 并刷新冲突内容", async () => {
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
  });

  it("R9（T7-A4）：外部 Merge 工具启动失败后清理挂起态，后续 repo-changed 不重读 conflictView 也不重建 MergePanel 丢失编辑态", async () => {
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
  });

  it("R9（Finding #3）：外部工具返回真实错误码（未配置/路径无效/启动失败）时在 .toasts 展示「外部工具设置…」直达按钮", async () => {
    mocks.api.openExternalTool.mockRejectedValueOnce({
      code: "external_tool_unconfigured",
      message: "尚未配置本机外部编辑器。",
    });

    await openLocalRepo();
    const palette = await openCommandPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /在外部编辑器中打开/ }));

    const settingsBtn = await waitFor(() => {
      const btn = externalToolsToastAction();
      expect(btn).toBeTruthy();
      return btn!;
    });
    expect(settingsBtn.textContent).toContain("外部工具设置");

    await fireEvent.click(settingsBtn);
    const settingsDialog = await screen.findByRole("dialog", { name: /设置/ });
    expect(settingsDialog.querySelector('[data-settings-section="external-tools"]')).toBeTruthy();
    await waitFor(() => expect(externalToolsToastAction()).toBeNull());
  });

  it("R4（Finding #4）：打开仓库后直接点击「+ 共同作者」即可看到近期提交作者候选并一键插入", async () => {
    await openLocalRepo();
    // 等待后台预热近期提交作者完成
    await waitFor(() => expect(mocks.api.historyPage).toHaveBeenCalled());

    // 聚焦提交说明框展开辅助条（未点开最近提交说明或 fixup!），直接点击「+ 共同作者」
    const summary = document.querySelector<HTMLInputElement>(".composer [data-commit-summary]")!;
    await fireEvent.focus(summary);
    const coAuthorBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(".composer [data-coauthor-toggle]");
      expect(btn).toBeTruthy();
      return btn!;
    });
    await fireEvent.click(coAuthorBtn);

    const panel = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-coauthor-panel]");
      expect(el).toBeTruthy();
      return el!;
    });
    const adaChip = within(panel).getByRole("button", { name: "Ada" });
    const bobChip = within(panel).getByRole("button", { name: "Bob" });
    expect(adaChip.getAttribute("title")).toContain("ada@example.com");
    expect(bobChip.getAttribute("title")).toContain("bob@example.com");

    await fireEvent.click(adaChip);
    const body = document.querySelector<HTMLTextAreaElement>(".composer [data-commit-body]");
    expect(body?.value).toContain("Co-authored-by: Ada <ada@example.com>");
  });

  it("R9（Finding #5）：改动视图选中已删除文件时，标题栏右键与 external.openEditor 均以仓库根目录（relativePath: null）打开", async () => {
    const deletedOnly: FileChange[] = [
      { path: "src/removed.ts", originalPath: null, staged: "none", unstaged: "deleted", untracked: false, unmerged: false },
    ];
    mocks.api.openRepository.mockResolvedValue(makeOpened(LOCAL_REPO, "", deletedOnly, 4));

    await openLocalRepo();
    await waitFor(() => expect(mocks.api.loadDiff).toHaveBeenCalled());
    expect(mocks.api.loadDiff.mock.calls[0][1]).toBe("src/removed.ts");

    // 1. 标题栏仓库右键「在外部编辑器中打开」始终打开仓库根目录（relativePath: null）
    const appRepoSwitch = document.querySelector<HTMLButtonElement>(".titlebar .repo-switch")!;
    await fireEvent.contextMenu(appRepoSwitch, { clientX: 30, clientY: 20 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: /在 VS Code 中打开/ }));
    await waitFor(() =>
      expect(mocks.api.openExternalTool).toHaveBeenLastCalledWith({
        kind: "editor",
        repoPath: LOCAL_REPO,
        relativePath: null,
      }),
    );

    // 2. 命令面板 external.openEditor 遇到工作区已删除文件时回退到 relativePath: null
    mocks.api.openExternalTool.mockClear();
    const palette = await openCommandPalette();
    await fireEvent.click(within(palette).getByRole("option", { name: /在外部编辑器中打开/ }));
    await waitFor(() =>
      expect(mocks.api.openExternalTool).toHaveBeenLastCalledWith({
        kind: "editor",
        repoPath: LOCAL_REPO,
        relativePath: null,
      }),
    );
  });

  it("R11/R14：历史详情文件行的外部对比显示工具名，「用…对比」选中的工具与两个版本一并交给 openExternalTool", async () => {
    const readSettings = mocks.api.getSettings as unknown as () => Promise<{ externalTools: { tools: unknown[] } & Record<string, unknown> } & Record<string, unknown>>;
    const settings = await readSettings();
    mocks.api.getSettings.mockResolvedValue({
      ...settings,
      externalTools: {
        ...settings.externalTools,
        tools: [
          ...settings.externalTools.tools,
          { id: "meld", kind: "diffTool", name: "Meld", executable: "C:/Tools/Meld.exe", args: ["{old}", "{new}"] },
        ],
      },
    });
    mocks.api.getSettings.mockClear();
    const historyCommit = { oid: HEAD_OID, parents: [PARENT_OID], summary: "最新提交", authorName: "Ada", authorEmail: "ada@example.com", authoredAt: 1_700_000_000, labels: [] };
    mocks.api.commitDetail.mockResolvedValue({
      generation: 4,
      commit: historyCommit,
      body: "",
      root: false,
      merge: false,
      selectedParent: PARENT_OID,
      files: [{ path: "src/app.ts", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    });
    mocks.api.commitFileDiff.mockResolvedValue(makeDiff("src/app.ts"));

    await openLocalRepo();
    const nav = () => document.querySelector<HTMLElement>('.workbench-view[data-active="true"] nav[aria-label="视图"]')!;
    await fireEvent.click(within(nav()).getByRole("button", { name: "提交历史" }));
    const row = await waitFor(
      () => {
        const node = document.querySelector<HTMLElement>(".history-files .file-row");
        expect(node).toBeTruthy();
        return node!;
      },
      { timeout: 5000 },
    );

    // 未选具体工具时不带 toolId：后端按「仓库默认 → 全局默认」解析。
    mocks.api.openExternalTool.mockClear();
    await fireEvent.contextMenu(row, { clientX: 30, clientY: 30 });
    await fireEvent.click(await screen.findByRole("menuitem", { name: "用 Beyond Compare 对比" }));
    await waitFor(() =>
      expect(mocks.api.openExternalTool).toHaveBeenLastCalledWith({
        kind: "diffTool",
        repoPath: LOCAL_REPO,
        relativePath: "src/app.ts",
        originalPath: null,
        oldRev: PARENT_OID,
        newRev: HEAD_OID,
      }),
    );

    await fireEvent.contextMenu(document.querySelector<HTMLElement>(".history-files .file-row")!, { clientX: 30, clientY: 30 });
    await fireEvent.click(within(rootMenu()).getByRole("menuitem", { name: "用 Meld 对比" }));
    await waitFor(() =>
      expect(mocks.api.openExternalTool).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "diffTool", relativePath: "src/app.ts", oldRev: PARENT_OID, newRev: HEAD_OID, toolId: "meld" }),
      ),
    );
  });
});
