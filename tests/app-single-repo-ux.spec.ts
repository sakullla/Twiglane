import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { openComposerMenu } from "./helpers/composer";
import { tick } from "svelte";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCodePrefs } from "../src/lib/code-prefs.svelte";
import { DEFAULT_CONTEXT_LINES, setContextLines } from "../src/lib/diff-prefs.svelte";
import { setChangesListMode } from "../src/lib/list-view-prefs.svelte";
import type {
  AutolinkRule,
  DiffLine,
  DiffResponse,
  FileChange,
  HistoryCommit,
  StashRecord,
  StatusSnapshot,
} from "../src/lib/types";

const repoPath = "C:/work/twiglane-ux";
const remoteRepoPath = "ssh://host-old/srv/app";
const HEAD_OID = "a".repeat(40);
const OLDER_OID = "b".repeat(40);
const STASH_OID = "c".repeat(40);

const defaultBranch = {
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

function makeChange(
  path: string,
  staged: FileChange["staged"],
  unstaged: FileChange["unstaged"],
  extra: Partial<FileChange> = {},
): FileChange {
  return { path, originalPath: null, staged, unstaged, untracked: false, unmerged: false, ...extra };
}

const defaultFiles: FileChange[] = [
  makeChange("src/lib/alpha.ts", "none", "modified"),
  makeChange("src/lib/beta.ts", "none", "modified"),
  makeChange("src/lib/conflict.ts", "none", "modified", { unmerged: true }),
  makeChange("README.md", "modified", "none"),
];

const defaultSnapshot: StatusSnapshot = {
  generation: 5,
  branch: defaultBranch,
  files: defaultFiles,
};

function makeDiff(path: string, staged: boolean): DiffResponse {
  const lines: DiffLine[] = [
    { kind: "context", text: " const a = 1;", oldNo: 1, newNo: 1, hunkIndex: 0 },
    { kind: "del", text: "-const b = 2;", oldNo: 2, newNo: null, hunkIndex: 0 },
    { kind: "add", text: "+const b = 3;", oldNo: null, newNo: 2, hunkIndex: 0 },
    { kind: "context", text: " export { a, b };", oldNo: 3, newNo: 3, hunkIndex: 0 },
  ];
  return {
    generation: 5,
    path,
    staged,
    binary: false,
    text: null,
    summary: "1 行新增，1 行删除。",
    additions: 1,
    deletions: 1,
    complete: true,
    truncated: false,
    snapshot: "snap-token-1",
    hunks: [
      {
        index: 0,
        header: "@@ -1,3 +1,3 @@",
        complete: true,
        stageable: true,
        startLine: 0,
        lineCount: lines.length,
      },
    ],
    lines,
    offset: 0,
    totalLines: lines.length,
  };
}

const historyCommits: HistoryCommit[] = [
  {
    oid: HEAD_OID,
    parents: [OLDER_OID],
    summary: "fix: resolve login crash (#42)",
    authorName: "Ada",
    authorEmail: "ada@example.com",
    authoredAt: 1_700_000_200,
    labels: [
      { name: "HEAD", kind: "head", current: true },
      { name: "main", kind: "local", current: true },
    ],
  },
  {
    oid: OLDER_OID,
    parents: [],
    summary: "chore: bootstrap repo",
    authorName: "Ada",
    authorEmail: "ada@example.com",
    authoredAt: 1_700_000_100,
    labels: [],
  },
];

const sampleStashRecords: StashRecord[] = [
  {
    oid: STASH_OID,
    parentOid: HEAD_OID,
    message: "WIP on main: quick save",
    committedAt: 1_700_000_250,
  },
  {
    oid: "d".repeat(40),
    parentOid: OLDER_OID,
    message: "WIP on main: earlier work",
    committedAt: 1_700_000_150,
  },
];

const remoteGates = vi.hoisted(() => ({
  features: new Map<string, Set<string>>(),
  capabilities: new Map<string, Set<string>>(),
}));

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  workspaceList: vi.fn(),
  workspaceUpdate: vi.fn(),
  openRepository: vi.fn(),
  remoteTargets: vi.fn(),
  openRemoteRepository: vi.fn(),
  openRemoteProjectRepository: vi.fn(),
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
  projectBatchSession: vi.fn(),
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
  discardHunks: vi.fn(),
  discardLines: vi.fn(),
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
  setDiffAlgorithm: vi.fn(),
  setExperimentalWorkbench: vi.fn(),
  setRepoAutolinks: vi.fn(),
  setPanelWidths: vi.fn(),
  cancelReads: vi.fn(),
  historyPage: vi.fn(),
  commitDetail: vi.fn(),
  commitFileDiff: vi.fn(),
  compareFiles: vi.fn(),
  compareFileDiff: vi.fn(),
  fileHistory: vi.fn(),
  discardChanges: vi.fn(),
  discardBackupsList: vi.fn(),
  discardBackupRestore: vi.fn(),
  undoCommit: vi.fn(),
  amendCommit: vi.fn(),
  detectGit: vi.fn(),
  setGitExecutable: vi.fn(),
  clearGitExecutable: vi.fn(),
  cloneRepository: vi.fn(),
  remoteState: vi.fn(),
  branchState: vi.fn(),
  branchTracking: vi.fn(),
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
  stashCount: vi.fn(),
  stashDetail: vi.fn(),
  stashFileDiff: vi.fn(),
  applyStash: vi.fn(),
  popStash: vi.fn(),
  stashBranch: vi.fn(),
  deleteStash: vi.fn(),
  exportPatch: vi.fn(),
  measureProbe: vi.fn(),
  measureSample: vi.fn(),
  measureFinish: vi.fn(),
  measureWait: vi.fn(),
  listenEvent: vi.fn(),
  pickDirectory: vi.fn(),
  pickFile: vi.fn(),
  pickPatchFile: vi.fn(),
  savePatchFile: vi.fn(),
  repositoryDirectory: vi.fn(),
  repositoryFileContent: vi.fn(),
  repositoryEditSnapshot: vi.fn(),
  repositoryEditSave: vi.fn(),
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
  gitConfigList: vi.fn(),
  identityProfilesGet: vi.fn(),
  gitActivityLog: vi.fn(),
  commitTemplate: vi.fn(),
  recentCommitAuthors: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: vi.fn(async () => null),
  onOpenUrl: vi.fn(async () => () => {}),
}));

vi.mock("../src/lib/api", () => ({
  api: { ...mocks, branchList: mocks.branchState },
  listenEvent: mocks.listenEvent,
  pickDirectory: mocks.pickDirectory,
  pickFile: mocks.pickFile,
  pickPatchFile: mocks.pickPatchFile,
  savePatchFile: mocks.savePatchFile,
  remoteHasFeature: (key: string, feature: string) => {
    const allowed = remoteGates.features.get(key);
    return allowed ? allowed.has(feature) : true;
  },
  remoteHasCapability: (key: string, cap: string) => {
    const allowed = remoteGates.capabilities.get(key);
    return allowed ? allowed.has(cap) : true;
  },
}));

import App from "../src/App.svelte";
import { fileEditor } from "../src/lib/file-editor.svelte";
import { toasts } from "../src/lib/toasts.svelte";
import { runSteps, STEP_TIMEOUT, type Step } from "./helpers/steps";

function configureDefaults(options?: {
  recent?: Array<{ name: string; path: string; host?: string; remotePath?: string; projectHostId?: string }>;
  remoteProjectHosts?: Array<{ workspaceHostId: string; targetId: string; host: string }>;
  diffAlgorithm?: "myers" | "histogram" | "patience" | "minimal";
  autolinks?: Record<string, AutolinkRule[]>;
  snapshot?: StatusSnapshot;
  stashCountResult?: { generation: number; count: number; records: StashRecord[] } | Error;
  remoteUrls?: string[];
  experimentalWorkbench?: boolean;
}) {
  const activeSnapshot = options?.snapshot ?? defaultSnapshot;
  const recent = options?.recent ?? [{ name: "twiglane-ux", path: repoPath }];

  mocks.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: { available: true, version: "2.45.0", executable: "git", message: "", belowBaseline: false },
    recent,
    remoteProjectHosts: options?.remoteProjectHosts ?? [],
    settingsWarning: null,
    pullIntegration: "merge",
    autoFetchMinutes: 0,
    branchGroups: true,
    filesView: true,
    tagsView: true,
    tagSort: "time",
    historyMenuMode: "nested",
    diffAlgorithm: options?.diffAlgorithm ?? "myers",
    autolinks: options?.autolinks ?? {},
    changeRequestsEnabled: false,
    experimentalWorkbench: options?.experimentalWorkbench ?? false,
    keybindings: {},
  });

  mocks.workspaceList.mockResolvedValue({ hostId: "local-host", projects: [] });
  mocks.openRepository.mockImplementation(async (path: string) => ({
    summary: { name: path.split("/").pop() ?? "demo", path },
    generation: activeSnapshot.generation,
    snapshot: activeSnapshot,
    draft: "",
    watchDegraded: false,
    abbrevLength: 7,
  }));
  mocks.openRemoteRepository.mockImplementation(async (hostId: string, remotePath: string) => ({
    summary: {
      name: remotePath.split("/").pop() ?? "remote",
      path: `ssh://${hostId}${remotePath}`,
      host: "old-box.example",
      remotePath,
    },
    generation: activeSnapshot.generation,
    snapshot: activeSnapshot,
    draft: "",
    watchDegraded: false,
    abbrevLength: 7,
  }));
  mocks.remoteTargets.mockResolvedValue([]);
  mocks.remoteRepositoryState.mockImplementation((key: string) =>
    key.startsWith("ssh://")
      ? {
          key,
          host: "old-box.example",
          path: "/srv/app",
          connected: true,
          reconnecting: false,
          disconnectCode: null,
          pending: false,
          pushContinuation: false,
          reviewId: null,
          features: [...(remoteGates.features.get(key) ?? [])],
        }
      : null,
  );
  mocks.onRemoteStateChange.mockReturnValue(() => {});
  mocks.listenEvent.mockResolvedValue(() => {});
  mocks.mergeSession.mockResolvedValue({
    generation: activeSnapshot.generation,
    operation: "none",
    canAbort: false,
    canContinue: false,
    conflicts: [],
  });
  mocks.submoduleList.mockResolvedValue({ generation: activeSnapshot.generation, submodules: [] });
  mocks.loadDiff.mockImplementation(async (_repo: string, rel: string, staged: boolean) => makeDiff(rel, staged));
  mocks.stageHunks.mockResolvedValue({ ...activeSnapshot, generation: activeSnapshot.generation + 1 });
  mocks.stageLines.mockResolvedValue({ ...activeSnapshot, generation: activeSnapshot.generation + 1 });
  mocks.discardHunks.mockResolvedValue({ ...activeSnapshot, generation: activeSnapshot.generation + 1 });
  mocks.discardLines.mockResolvedValue({ ...activeSnapshot, generation: activeSnapshot.generation + 1 });
  mocks.refreshStatus.mockResolvedValue(activeSnapshot);
  mocks.setDiffAlgorithm.mockResolvedValue(undefined);
  mocks.setExperimentalWorkbench.mockResolvedValue(undefined);
  mocks.setRepoAutolinks.mockImplementation(async (_repo: string, rules: AutolinkRule[]) => rules);
  mocks.amendCommit.mockResolvedValue({
    generation: activeSnapshot.generation,
    eligible: true,
    wrote: false,
    headOid: HEAD_OID,
    newOid: null,
    message: "fix: resolve login crash (#42)",
    files: [{ path: "README.md", originalPath: null, status: "modified", additions: 1, deletions: 0 }],
    stagedPaths: ["README.md"],
    stagedToken: "token-amend-1",
    note: "可修订最近一次未推送提交。",
    snapshot: activeSnapshot,
  });
  mocks.branchState.mockResolvedValue({
    generation: activeSnapshot.generation,
    branches: [
      { name: "main", remote: false, current: true, targetOid: HEAD_OID },
      { name: "feature/ui", remote: false, current: false, targetOid: OLDER_OID },
      { name: "origin/main", remote: true, current: false, targetOid: HEAD_OID },
    ],
    defaultBranch: "main",
    mergeBases: ["main"],
    snapshot: activeSnapshot,
  });
  mocks.tagState.mockResolvedValue({
    generation: activeSnapshot.generation,
    tags: [{ name: "v1.0.0", targetOid: HEAD_OID, annotated: true, message: "Release 1.0", taggedAt: 1_700_000_200 }],
    snapshot: activeSnapshot,
  });
  mocks.worktreeOverview.mockResolvedValue({ items: [] });
  mocks.stashDetail.mockResolvedValue({
    generation: activeSnapshot.generation,
    oid: STASH_OID,
    message: "WIP on main: quick save",
    committedAt: 1_700_000_250,
    parentOid: HEAD_OID,
    files: [{ path: "src/lib/alpha.ts", originalPath: null, status: "modified", additions: 2, deletions: 1, untracked: false }],
  });
  mocks.stashFileDiff.mockResolvedValue(makeDiff("src/lib/alpha.ts", false));
  mocks.mergePreview.mockResolvedValue({
    generation: activeSnapshot.generation,
    source: "feature/ui",
    target: "main",
    mode: "merge",
    commits: [],
    conflicts: [],
    note: "可安全合并",
  });
  mocks.repositoryEditSnapshot.mockResolvedValue({
    generation: activeSnapshot.generation,
    path: "src/lib/alpha.ts",
    editable: true,
    digest: "digest-alpha-1",
    text: "const a = 1;\n",
    lineEnding: "lf",
    bom: false,
    message: "",
  });
  mocks.repositoryEditSave.mockResolvedValue({
    generation: activeSnapshot.generation + 1,
    path: "src/lib/alpha.ts",
    editable: true,
    digest: "digest-alpha-2",
    text: "const a = 2;\n",
    lineEnding: "lf",
    bom: false,
    message: "",
  });
  mocks.remoteState.mockResolvedValue({
    generation: activeSnapshot.generation,
    remotes: (options?.remoteUrls ?? ["https://github.com/acme/twiglane.git"]).map((url, idx) => ({
      name: idx === 0 ? "origin" : `remote-${idx}`,
      fetchUrl: url,
      pushUrl: url,
    })),
  });
  mocks.branchState.mockResolvedValue({
    generation: activeSnapshot.generation,
    current: activeSnapshot.branch.name,
    defaultBranch: "main",
    mergeBases: ["main"],
    branches: [
      {
        name: "main",
        fullName: "refs/heads/main",
        remote: false,
        current: true,
        oid: HEAD_OID,
        targetOid: HEAD_OID,
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        merged: false,
        gone: false,
      },
      {
        name: "feature/ui",
        fullName: "refs/heads/feature/ui",
        remote: false,
        current: false,
        oid: OLDER_OID,
        targetOid: OLDER_OID,
        upstream: null,
        ahead: 0,
        behind: 0,
        merged: false,
        gone: false,
      },
      {
        name: "origin/main",
        fullName: "refs/remotes/origin/main",
        remote: true,
        current: false,
        oid: HEAD_OID,
        targetOid: HEAD_OID,
        upstream: null,
        ahead: 0,
        behind: 0,
        merged: false,
        gone: false,
      },
    ],
  });
  mocks.branchTracking.mockResolvedValue({ generation: activeSnapshot.generation, branches: [] });
  mocks.historyPage.mockResolvedValue({
    generation: activeSnapshot.generation,
    commits: activeSnapshot.branch.unborn ? [] : historyCommits,
    hasMore: false,
    nextOffset: historyCommits.length,
    headOid: activeSnapshot.branch.headOid,
  });
  mocks.commitDetail.mockImplementation(async (_repo: string, oid: string) => {
    const commit = historyCommits.find((item) => item.oid === oid) ?? historyCommits[0];
    return {
      generation: activeSnapshot.generation,
      commit,
      body: "Related to #42",
      root: commit.parents.length === 0,
      merge: commit.parents.length > 1,
      selectedParent: commit.parents[0] ?? null,
      files: [],
    };
  });
  mocks.stashState.mockResolvedValue({
    generation: activeSnapshot.generation,
    records: sampleStashRecords,
    files: [],
  });
  if (options?.stashCountResult instanceof Error) {
    mocks.stashCount.mockRejectedValue(options.stashCountResult);
  } else {
    mocks.stashCount.mockResolvedValue(
      options?.stashCountResult ?? {
        generation: activeSnapshot.generation,
        count: sampleStashRecords.length,
        records: sampleStashRecords,
      },
    );
  }
  mocks.stashDetail.mockResolvedValue({
    generation: activeSnapshot.generation,
    oid: STASH_OID,
    files: [{ path: "src/lib/alpha.ts", status: "modified", originalPath: null, untracked: false }],
  });
  mocks.exportPatch.mockResolvedValue({
    generation: activeSnapshot.generation,
    patchText: "diff --git a/src/lib/alpha.ts b/src/lib/alpha.ts\n",
    byteLen: 46,
    fileCount: 1,
    note: "已生成储藏补丁。",
  });
  mocks.discardChanges.mockImplementation(async (_repo: string, paths: string[]) => ({
    generation: activeSnapshot.generation,
    files: paths.map((path) => ({
      path,
      kind: "tracked" as const,
      staged: false,
      unstaged: true,
      summary: "还原工作区修改",
    })),
    backupSkipped: [],
  }));
  mocks.openDocumentUrl.mockResolvedValue(undefined);
  mocks.gitActivityLog.mockResolvedValue([]);
  mocks.commitTemplate.mockResolvedValue({ generation: activeSnapshot.generation, configured: false, template: null, warning: null });
  mocks.recentCommitAuthors.mockResolvedValue([]);
  mocks.gitConfigList.mockResolvedValue({ generation: activeSnapshot.generation, entries: [] });
  mocks.identityProfilesGet.mockResolvedValue({ profiles: [], promptDismissed: [] });
  mocks.terminalList.mockResolvedValue([]);
  mocks.terminalProfiles.mockResolvedValue([]);
  mocks.repoHeads.mockResolvedValue([]);
  mocks.measureProbe.mockResolvedValue({ enabled: false });
}

async function openInitialRepo(name = "twiglane-ux") {
  render(App);
  const recent = await waitFor(() => {
    const found = document.querySelector<HTMLElement>(".welcome-recent");
    if (!found) throw new Error("起始页还没有列出最近仓库");
    return found;
  });
  await fireEvent.click(await within(recent).findByRole("button", { name: new RegExp(name) }));
  await waitFor(() => {
    expect(mocks.loadDiff).toHaveBeenCalled();
  });
  await tick();
}

describe("单仓库高频体验增强与短板补齐 — App 外壳集成（T7）", () => {
  // 设置窗口按需加载：首次编译放在用例计时之外。
  beforeAll(async () => {
    await import("../src/lib/components/SettingsModal.svelte");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    remoteGates.features.clear();
    remoteGates.capabilities.clear();
    localStorage.clear();
    resetCodePrefs();
    setContextLines(DEFAULT_CONTEXT_LINES);
    setChangesListMode("flat");
    toasts.clear();
  });

  afterEach(() => {
    cleanup();
    toasts.clear();
  });

  it("放弃改动只用各自备份回执恢复，目录级放弃排除冲突文件", async () => {
    await runSteps([
      ["连续按块放弃只用各自回执恢复，旧组件不复用上次记录", async () => {
        configureDefaults();
        await openInitialRepo();
        const ids = ["backup-A", "backup-B"];
        mocks.discardBackupsList.mockResolvedValue({
          generation: 8,
          backups: [...ids].reverse().map((id) => ({
            id, createdAt: 1, expiresAt: Date.now() / 1000 + 3600,
            files: [{ path: "src/lib/alpha.ts", untracked: false, hasWorktree: true, hasIndex: false, size: 10 }],
          })),
        });
        mocks.discardBackupRestore.mockResolvedValue({
          generation: 9, restored: ["src/lib/alpha.ts"], conflicts: [], skipped: [], snapshot: { ...defaultSnapshot, generation: 9 },
        });
        for (const [index, backupId] of [...ids, undefined].entries()) {
          mocks.discardHunks.mockResolvedValueOnce({ ...defaultSnapshot, generation: 6 + index, backupId });
          const button = await screen.findByRole("button", { name: "放弃此块" });
          await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
          await fireEvent.click(button);
          const note = await screen.findByText(/放弃前备份整个文件/);
          const dialog = note.closest<HTMLElement>("[role=dialog], [role=alertdialog]")!;
          await fireEvent.click(within(dialog).getByRole("button", { name: "放弃此块" }));
          await waitFor(() => expect(mocks.discardHunks).toHaveBeenCalledTimes(index + 1));
        }
        await waitFor(() => expect(toasts.items.some((item) => item.message.includes("没有可核对的备份回执"))).toBe(true));
        const actions = toasts.items.filter((item) => item.dedupeKey?.startsWith("discard-restore-"));
        expect(actions.map((item) => item.dedupeKey)).toEqual(ids.map((id) => "discard-restore-" + id));
        await actions[0].actions[0].run();
        await waitFor(() => expect(mocks.discardBackupRestore).toHaveBeenCalledWith(repoPath, ids[0], null, [], 8, expect.any(Number)));
      }],
      ["R1：文件列表嵌套目录树下目录级放弃修改走统一确认对话框并排除冲突文件", async () => {
        configureDefaults();
        await openInitialRepo();

        // 切换到嵌套目录树模式
        const treeBtn = screen.getByRole("button", { name: "目录" });
        await fireEvent.click(treeBtn);

        const dirRow = await waitFor(() => {
          const el = document.querySelector<HTMLElement>('.file-dir[data-dir-key="unstaged:src/lib"]');
          expect(el).toBeTruthy();
          return el!;
        });

        await fireEvent.contextMenu(dirRow);
        const discardMenuItem = await screen.findByRole("menuitem", { name: /放弃此目录下改动/ });
        await fireEvent.click(discardMenuItem);

        // 应仅向 discardChanges 传入非冲突文件，并打开确认弹窗
        await waitFor(() => {
          expect(mocks.discardChanges).toHaveBeenCalledWith(
            repoPath,
            ["src/lib/alpha.ts", "src/lib/beta.ts"],
            false,
            5,
            expect.any(Number),
          );
        });
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByText(/src\/lib\/alpha\.ts/)).toBeTruthy();
      }],
    ]);
  }, 2 * STEP_TIMEOUT);
});

describe("T7 实验性工作台总装、无损切换、多仓标签、统一侧栏与提交修订接线", () => {
  const repoBPath = "C:/work/second-repo";

  beforeEach(() => {
    fileEditor.reset();
    localStorage.clear();
  });

  afterEach(() => {
    fileEditor.reset();
  });

  it("关闭或切换标签先打开接替仓库，失败不改状态，后台脏草稿拦截关闭", async () => {
    await runSteps([
      ["R2：默认保持旧架构；设置开启实验性架构保留提交草稿与终端并即时挂载标签栏/统一侧栏/宽画布历史；切回旧架构拦截后台脏标签草稿", async () => {
        configureDefaults({
          experimentalWorkbench: false,
          recent: [
            { name: "twiglane-ux", path: repoPath },
            { name: "second-repo", path: repoBPath },
          ],
        });
        render(App);
        await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
        await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());

        // 默认启动为旧架构：无标签栏、无统一侧栏、标题栏保留 .repo-switch
        expect(document.querySelector("[data-repo-tabbar]")).toBeNull();
        expect(document.querySelector("[data-workbench-sidebar]")).toBeNull();
        expect(document.querySelector(".titlebar .repo-switch")).toBeTruthy();

        // 输入提交摘要并展开终端
        const summaryInput = screen.getByLabelText("提交说明草稿") as HTMLInputElement;
        await fireEvent.input(summaryInput, { target: { value: "feat: preserve draft across mode switch" } });
        await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-terminal-toggle]")!);
        await waitFor(() => expect(document.documentElement.getAttribute("data-terminal-open")).toBe("true"));

        // 打开设置并开启「实验性新工作台架构」
        await fireEvent.click(screen.getByRole("button", { name: "设置" }));
        const settingsDialog = await screen.findByRole("dialog", { name: "设置" });
        const switchInput = within(settingsDialog).getByRole("checkbox", { name: /实验性新工作台架构/ }) as HTMLInputElement;
        expect(switchInput.checked).toBe(false);
        await fireEvent.click(switchInput);

        await waitFor(() => expect(mocks.setExperimentalWorkbench).toHaveBeenCalledWith(true));
        await waitFor(() => expect(document.querySelector("[data-repo-tabbar]")).toBeTruthy());
        expect(document.querySelector("[data-workbench-sidebar]")).toBeTruthy();
        expect(document.querySelector(".titlebar .repo-switch")).toBeNull();

        // 关闭设置：提交草稿与终端展开态完整保留
        await fireEvent.click(within(settingsDialog).getByRole("button", { name: "关闭对话框" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
        expect((screen.getByLabelText("提交说明草稿") as HTMLInputElement).value).toBe("feat: preserve draft across mode switch");
        expect(document.documentElement.getAttribute("data-terminal-open")).toBe("true");

        // 在 Repo A 制造一条内存未保存文件编辑草稿，然后打开 Repo B（实验性多标签不弹窗阻塞切换）
        await fileEditor.open(repoPath, "src/lib/alpha.ts", { generation: 5, nextId: () => 99 });
        fileEditor.input(repoPath, "src/lib/alpha.ts", "const a = 999;\n");
        expect(fileEditor.dirty(repoPath)).toHaveLength(1);

        await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-repo-tab-add]")!);
        const repoPopover = await screen.findByRole("dialog", { name: "切换仓库" });
        await fireEvent.click(within(repoPopover).getByRole("option", { name: /second-repo/ }));
        await waitFor(() => {
          const tabB = document.querySelector<HTMLElement>(`[data-repo-tab="${repoBPath}"]`);
          expect(tabB?.getAttribute("data-active")).toBe("true");
        });

        // Repo A 仍保持标签与未保存草稿红点
        expect(document.querySelector(`[data-repo-tab="${repoPath}"] [data-tab-dirty-edits]`)).toBeTruthy();
        expect(fileEditor.dirtyPathsExcluding(repoBPath)).toEqual([{ repository: repoPath, path: "src/lib/alpha.ts" }]);

        // 尝试关闭实验性架构：检测到非活动标签 Repo A 有未保存草稿，弹出确认框
        await fireEvent.click(screen.getByRole("button", { name: "设置" }));
        const settings2 = await screen.findByRole("dialog", { name: "设置" });
        const switchOff = within(settings2).getByRole("checkbox", { name: /实验性新工作台架构/ }) as HTMLInputElement;
        expect(switchOff.checked).toBe(true);
        await fireEvent.click(switchOff);

        const leaveDialog = await screen.findByRole("dialog", { name: "有未保存的编辑" });
        expect(leaveDialog.textContent).toContain("src/lib/alpha.ts");
        expect(leaveDialog.textContent).toContain("twiglane-ux");

        // 点击取消：维持实验性架构且不调用 setExperimentalWorkbench(false)，后台草稿保留
        await fireEvent.click(within(leaveDialog).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的编辑" })).toBeNull());
        expect(mocks.setExperimentalWorkbench).toHaveBeenCalledTimes(1);
        expect(fileEditor.dirty(repoPath)).toHaveLength(1);
        expect(document.querySelector("[data-repo-tabbar]")).toBeTruthy();

        // 再次点击关闭开关并选择「放弃修改」：清理后台草稿并切回旧架构
        await fireEvent.click(switchOff);
        const leaveDialog2 = await screen.findByRole("dialog", { name: "有未保存的编辑" });
        await fireEvent.click(within(leaveDialog2).getByRole("button", { name: "放弃修改" }));

        await waitFor(() => expect(mocks.setExperimentalWorkbench).toHaveBeenLastCalledWith(false));
        await waitFor(() => expect(document.querySelector("[data-repo-tabbar]")).toBeNull());
        expect(document.querySelector("[data-workbench-sidebar]")).toBeNull();
        expect(document.querySelector(".titlebar .repo-switch")).toBeTruthy();
        expect(fileEditor.dirty(repoPath)).toHaveLength(0);
      }],
      ...(["关闭本仓", "关闭其他"] as const).map((operation): Step => [`${operation} 先打开接替仓库，失败不修改标签、活动项和恢复栈`, async () => {
        await openWithTabs([repoPath, repoBPath]);
        mocks.openRepository.mockRejectedValueOnce({ code: "not_found", message: "目标目录不可用" });
        if (operation === "关闭本仓") {
          await fireEvent.click(document.querySelector(`[data-repo-tab="${repoPath}"] .repo-tab-close`)!);
        } else {
          await fireEvent.contextMenu(document.querySelector(`[data-repo-tab="${repoBPath}"] .repo-tab-main`)!);
          await fireEvent.click(await screen.findByRole("menuitem", { name: "关闭其他标签" }));
        }
        await waitFor(() => expect(mocks.openRepository).toHaveBeenCalledWith(repoBPath, expect.any(Number)));
        await waitFor(() => expect(toasts.items.some((toast) => toast.tone === "error")).toBe(true));
        expect(document.querySelector("[data-repo-tab][data-active]")?.getAttribute("data-repo-tab")).toBe(repoPath);
        expect(document.querySelectorAll("[data-repo-tab]")).toHaveLength(2);
        expect(document.querySelector("[data-repo-tab-reopen]")).toBeNull();
        expect(JSON.parse(localStorage.getItem("twiglane.openTabs")!)).toEqual([repoPath, repoBPath]);
        await fireEvent.click(document.querySelector(`[data-repo-tab="${repoPath}"] .repo-tab-close`)!);
        await waitFor(() => expect(document.querySelectorAll("[data-repo-tab]")).toHaveLength(1));
        expect(document.querySelector("[data-repo-tab][data-active]")?.getAttribute("data-repo-tab")).toBe(repoBPath);
        mocks.openRepository.mockRejectedValueOnce({ code: "cancelled", message: "已取消" });
        const restore = () => document.querySelector<HTMLButtonElement>("[data-repo-tab-reopen]");
        await fireEvent.click(restore()!);
        await waitFor(() => expect(mocks.openRepository).toHaveBeenCalledTimes(4));
        expect(restore()).toBeTruthy();
        expect(document.querySelectorAll("[data-repo-tab]")).toHaveLength(1);
        await fireEvent.click(restore()!);
        await waitFor(() => expect(document.querySelectorAll("[data-repo-tab]")).toHaveLength(2));
        expect(document.querySelector("[data-repo-tab]")?.getAttribute("data-repo-tab")).toBe(repoPath);
        expect(restore()).toBeNull();
      }]),
      ["关闭最后一个本机仓库不会连接相邻的 SSH 标签，退出后总览不显示已关闭仓库的快捷入口", async () => {
        await openWithTabs([repoPath, remoteRepoPath]);
        await fireEvent.click(document.querySelector(`[data-repo-tab="${repoPath}"] .repo-tab-close`)!);
        await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeTruthy());
        expect(mocks.openRepository).toHaveBeenCalledTimes(1);
        expect(mocks.closeRepository).toHaveBeenCalledOnce();
        expect(document.querySelector("[data-overview-return]")).toBeNull();
        expect(document.querySelector("[data-repo-tab]")?.getAttribute("data-repo-tab")).toBe(remoteRepoPath);
        expect(document.querySelector("[data-repo-tab][data-active]")).toBeNull();
      }],
      ["总览里关闭标签保留总览，最后一个仓库关闭失败时不清空工作区", async () => {
        await openWithTabs([repoPath, repoBPath]);
        await fireEvent.click(document.querySelector("[data-repo-tab-overview]")!);
        await fireEvent.click(document.querySelector(`[data-repo-tab="${repoBPath}"] .repo-tab-close`)!);
        await waitFor(() => expect(document.querySelectorAll("[data-repo-tab]")).toHaveLength(1));
        expect(document.querySelector("[data-workbench-overview]")).toBeTruthy();
        mocks.closeRepository.mockRejectedValueOnce(new Error("无法关闭仓库"));
        await fireEvent.click(document.querySelector(".repo-tab-close")!);
        await waitFor(() => expect(mocks.closeRepository).toHaveBeenCalledOnce());
        expect(document.querySelector("[data-overview-return]")).toBeTruthy();
        await fireEvent.click(document.querySelector(".repo-tab-close")!);
        await waitFor(() => expect(document.querySelectorAll("[data-repo-tab]")).toHaveLength(0));
        expect(document.querySelector("[data-workbench-overview]")).toBeTruthy();
        expect(document.querySelector("[data-overview-return]")).toBeNull();
      }],
      ["T7-A2 P2：selectRepoTab 打开目标仓库失败时不提前抢占活动标签，总览态与活动标签保持与 opened 同步", async () => {
        configureDefaults({
          experimentalWorkbench: true,
          snapshot: {
            generation: 5,
            branch: defaultBranch,
            files: [makeChange("README.md", "modified", "none")],
          },
          recent: [
            { name: "twiglane-ux", path: repoPath },
            { name: "second-repo", path: repoBPath },
          ],
        });
        render(App);
        await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
        await waitFor(() => expect(document.querySelector(`[data-repo-tab="${repoPath}"]`)).toBeTruthy());

        // 先打开 Repo B 让两个标签都存在于标签栏，再切回 Repo A
        await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-repo-tab-add]")!);
        const popover = await screen.findByRole("dialog", { name: "切换仓库" });
        await fireEvent.click(within(popover).getByRole("option", { name: /second-repo/ }));
        await waitFor(() =>
          expect(document.querySelector(`[data-repo-tab="${repoBPath}"]`)?.getAttribute("data-active")).toBe("true"),
        );
        await fireEvent.click(document.querySelector<HTMLButtonElement>(`[data-repo-tab="${repoPath}"] .repo-tab-main`)!);
        await waitFor(() =>
          expect(document.querySelector(`[data-repo-tab="${repoPath}"]`)?.getAttribute("data-active")).toBe("true"),
        );

        // 进入总览页，随后让打开 Repo B 失败
        await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-repo-tab-overview]")!);
        await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeTruthy());

        mocks.openRepository.mockRejectedValueOnce({ code: "not_found", message: "目录不存在" });
        await fireEvent.click(document.querySelector<HTMLButtonElement>(`[data-repo-tab="${repoBPath}"] .repo-tab-main`)!);

        await waitFor(() => expect(toasts.items.some((item) => item.tone === "error")).toBe(true));
        // 打开失败：总览页不被误关，Repo B 标签未误激活
        expect(document.querySelector("[data-workbench-overview]")).toBeTruthy();
        expect(document.querySelector(`[data-repo-tab="${repoBPath}"]`)?.getAttribute("data-active")).toBeNull();

        // 点击已打开的 Repo A 标签仍可快速退出总览并恢复活动态
        await fireEvent.click(document.querySelector<HTMLButtonElement>(`[data-repo-tab="${repoPath}"] .repo-tab-main`)!);
        await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeNull());
        expect(document.querySelector(`[data-repo-tab="${repoPath}"]`)?.getAttribute("data-active")).toBe("true");
      }],
    ]);
  }, 6 * STEP_TIMEOUT);

  describe("R11：筛选藏起已暂存文件时，提交按钮旁说明仍会提交", () => {
    const hint = () => document.querySelector<HTMLElement>("[data-commit-hidden-staged]")?.textContent?.trim() ?? null;
    const search = (value: string) => fireEvent.input(screen.getByLabelText("搜索改动文件"), { target: { value } });
    const files = [
      makeChange("src/app.ts", "none", "modified"),
      makeChange("docs/a.md", "modified", "none"),
      makeChange("docs/b.md", "added", "none"),
    ];

    it("筛选藏起已暂存文件时，提交按钮旁说明仍会提交", async () => {
      await runSteps([
        ...(["flat", "tree"] as const).map((mode): Step => [`${mode} 视图：部分、全部、无匹配与状态筛选都按隐藏的文件计数`, async () => {
          configureDefaults({ snapshot: { generation: 5, branch: defaultBranch, files } });
          setChangesListMode(mode);
          await openInitialRepo();
          expect(hint()).toBeNull();

          await search("docs");
          expect(hint()).toBeNull();
          await search("a.md");
          expect(hint()).toBe("另有 1 个已暂存文件在筛选外，也会提交");
          await search("app");
          expect(hint()).toBe("另有 2 个已暂存文件在筛选外，也会提交");
          await search("zzz");
          expect(hint()).toBe("另有 2 个已暂存文件在筛选外，也会提交");
          // 读屏聚焦提交按钮时也能听到。
          for (const name of ["提交到本地", "提交并推送"]) {
            const ids = (screen.getByRole("button", { name }).getAttribute("aria-describedby") ?? "").split(/\s+/);
            expect(ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ")).toContain("另有 2 个已暂存文件在筛选外");
          }

          await search("");
          expect(hint()).toBeNull();
          await fireEvent.click(screen.getByRole("button", { name: "按变更状态筛选" }));
          await fireEvent.click(screen.getByRole("menuitemradio", { name: "修改" }));
          expect(hint()).toBe("另有 1 个已暂存文件在筛选外，也会提交");
          await fireEvent.click(screen.getByRole("button", { name: "清除状态筛选" }));
          expect(hint()).toBeNull();
          // 折叠分组不是筛选：标题和数量仍在，不重复提示。
          await fireEvent.click(screen.getByRole("button", { name: /^已暂存（2）/ }));
          expect(hint()).toBeNull();
        }]),
      ]);
    }, 2 * STEP_TIMEOUT);
  });

  it("侧栏删除储藏持写锁，代次过期可重试，局部刷新失败保留清单", async () => {
    const cleanSnapshot: StatusSnapshot = {
      generation: 5,
      branch: defaultBranch,
      files: [makeChange("README.md", "modified", "none")],
    };
    configureDefaults({
      experimentalWorkbench: true,
      snapshot: cleanSnapshot,
      recent: [{ name: "twiglane-ux", path: repoPath }],
    });

    let resolveDelete: ((value: { snapshot: StatusSnapshot; records: StashRecord[] }) => void) | null = null;
    let deleteAttempt = 0;
    mocks.deleteStash.mockImplementation((_repo: string, _oid: string, _confirm: boolean, gen: number) => {
      deleteAttempt += 1;
      if (deleteAttempt === 1) {
        return Promise.reject({ code: "stale", message: "仓库状态已变化", generation: gen + 1 });
      }
      return new Promise((resolve) => {
        resolveDelete = resolve;
      });
    });

    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    await waitFor(() => expect(document.querySelector("[data-workbench-sidebar]")).toBeTruthy());

    // 等待侧栏初始分支与储藏就绪
    const stashBtn = await waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>("[data-workbench-sidebar] button")].find((el) =>
        el.textContent?.includes("WIP on main: quick save"),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    expect(document.querySelector("[data-branch-row='main']")).toBeTruthy();

    // 右键储藏 -> 删除储藏… -> 确认删除
    await fireEvent.contextMenu(stashBtn);
    const menu = await screen.findByRole("menu");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /删除储藏/ }));
    const confirmDialog = await screen.findByRole("dialog", { name: "删除储藏记录" });
    await fireEvent.click(within(confirmDialog).getByRole("button", { name: "删除储藏" }));

    // 首次返回 stale(6) 后自动使用 generation=6 重试，且写锁在途生效（写入期间不可修订/提交/切换架构）
    await waitFor(() => expect(mocks.deleteStash).toHaveBeenCalledTimes(2));
    expect(mocks.deleteStash).toHaveBeenNthCalledWith(1, repoPath, STASH_OID, true, 5, expect.any(Number));
    expect(mocks.deleteStash).toHaveBeenNthCalledWith(2, repoPath, STASH_OID, true, 6, expect.any(Number));
    await openComposerMenu();
    expect(document.querySelector<HTMLButtonElement>("[data-commit-amend]")?.disabled).toBe(true);

    // 模拟删除后的侧栏局部刷新：branchState 瞬时失败，但 tagState / stashCount 必须拿到合并后的新 generation=7
    mocks.branchState.mockRejectedValueOnce(new Error("transient branch read error"));
    mocks.tagState.mockClear();
    mocks.stashCount.mockClear();

    resolveDelete!({
      snapshot: { ...cleanSnapshot, generation: 7 },
      records: [sampleStashRecords[1]],
    });

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "删除储藏记录" })).toBeNull());
    await waitFor(() => expect(document.querySelector<HTMLButtonElement>("[data-commit-amend]")?.disabled).toBe(false));
    await waitFor(() => {
      expect(mocks.tagState).toHaveBeenCalledWith(repoPath, 7, expect.any(Number));
      expect(mocks.stashCount).toHaveBeenCalledWith(repoPath, 7, expect.any(Number));
    });

    // branchState 局部读取失败时保留上次已加载的分支列表，不被误覆写为空数组
    expect(document.querySelector("[data-branch-row='main']")).toBeTruthy();
  });

  async function openWithTabs(paths: string[]) {
    vi.clearAllMocks();
    localStorage.setItem("twiglane.openTabs", JSON.stringify(paths));
    configureDefaults({ experimentalWorkbench: true, recent: [
      { name: "twiglane-ux", path: repoPath }, { name: "second-repo", path: repoBPath },
    ] });
    render(App);
    await waitFor(() => expect(document.querySelectorAll("[data-repo-tab]")).toHaveLength(paths.length));
    await fireEvent.click(document.querySelector(`[data-repo-tab="${repoPath}"] .repo-tab-main`)!);
    await waitFor(() => expect(document.querySelector("[data-repo-tab][data-active]")?.getAttribute("data-repo-tab")).toBe(repoPath));
    await waitFor(() => expect(document.querySelector("[data-workbench-sidebar]")).toBeTruthy());
  }
});
