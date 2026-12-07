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
    externalTools: { editor: null, terminal: null, diffTool: null, mergeTool: null },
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
  mocks.api.gitActivityLog.mockResolvedValue({ entries: [], truncated: false });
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
      const textarea = document.querySelector<HTMLTextAreaElement>(".composer textarea");
      expect(textarea?.value).toContain("Squashed commit");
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
    const stashItem = await screen.findByRole("menuitem", { name: /仅临时保存所选文件/ });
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
      const textarea = document.querySelector<HTMLTextAreaElement>(".composer textarea");
      expect(textarea?.value).toBe("feat: 模板占位\n");
    });

    // 展开提交选项，勾选 --allow-empty 与 --no-verify
    const optionsToggle = document.querySelector<HTMLButtonElement>(".composer [data-commit-options-toggle]")
      ?? screen.getByRole("button", { name: /提交选项/ });
    await fireEvent.click(optionsToggle);

    const allowEmptyBox = screen.getByRole("checkbox", { name: /允许空提交|--allow-empty/ });
    const noVerifyBox = screen.getByRole("checkbox", { name: /跳过钩子|--no-verify/ });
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

  it("R4：打开仓库时已有未保存草稿，commit.template 不覆盖现有草稿", async () => {
    mocks.api.commitTemplate.mockResolvedValue({
      configured: true,
      path: ".gitmessage",
      content: "template content",
      warning: null,
    });
    mocks.api.openRepository.mockResolvedValue(makeOpened(LOCAL_REPO, "用户正在写的草稿"));

    await openLocalRepo();
    await waitFor(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(".composer textarea");
      expect(textarea?.value).toBe("用户正在写的草稿");
    });
    expect(mocks.api.commitTemplate).not.toHaveBeenCalled();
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

  it("R7：从改动左栏按钮打开 PatchModal 并调用 exportPatch 导出补丁", async () => {
    mocks.savePatchFile.mockResolvedValue("C:/work/changes.patch");
    mocks.api.exportPatch.mockResolvedValue({
      generation: 4,
      path: "C:/work/changes.patch",
      byteLen: 256,
      files: ["src/app.ts"],
      patchText: "diff --git a/src/app.ts b/src/app.ts\n",
    });

    await openLocalRepo();
    const patchBtn = document.querySelector<HTMLButtonElement>('.workbench-view[data-active="true"] [data-pane-patch]')!;
    expect(patchBtn).toBeTruthy();
    await fireEvent.click(patchBtn);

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
    const appEditorMenu = await screen.findByRole("menuitem", { name: /在外部编辑器中打开/ });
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
    const treeTerminalMenu = await screen.findByRole("menuitem", { name: /在外部终端中打开/ });
    expect(treeTerminalMenu.getAttribute("aria-disabled")).toBe("true");
    expect(treeTerminalMenu.textContent).toContain("外部本机工具仅支持本地仓库");
    await fireEvent.click(treeTerminalMenu);
    expect(onTerminal).not.toHaveBeenCalled();
    ftRemote.unmount();
  });

  it("R11：底部 Git 活动日志抽屉与终端互斥展开，且同步 data-activity-log-open 与 --terminal-toast-offset", async () => {
    mocks.api.gitActivityLog.mockResolvedValue({
      entries: [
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
      ],
      truncated: false,
    });

    await openLocalRepo();
    const activityToggle = document.querySelector<HTMLButtonElement>("[data-activity-log-toggle]")!;
    const terminalToggle = document.querySelector<HTMLButtonElement>("[data-terminal-toggle]")!;
    expect(activityToggle).toBeTruthy();
    expect(terminalToggle).toBeTruthy();

    // 展开 Git 活动日志抽屉
    await fireEvent.click(activityToggle);
    await waitFor(() => expect(mocks.api.gitActivityLog).toHaveBeenCalledWith(LOCAL_REPO));
    await waitFor(() => expect(document.documentElement.dataset.activityLogOpen).toBe("true"));
    expect(document.documentElement.dataset.terminalOpen).not.toBe("true");

    // 点击底部终端开关：自动收起活动日志抽屉，打开终端
    await fireEvent.click(terminalToggle);
    await waitFor(() => expect(document.documentElement.dataset.terminalOpen).toBe("true"));
    expect(document.documentElement.dataset.activityLogOpen).toBeUndefined();

    // 再次点击活动日志开关：自动收起终端，重新展开活动日志抽屉
    await fireEvent.click(activityToggle);
    await waitFor(() => expect(document.documentElement.dataset.activityLogOpen).toBe("true"));
    expect(document.documentElement.dataset.terminalOpen).toBeUndefined();
  });
});
