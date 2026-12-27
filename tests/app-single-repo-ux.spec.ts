import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { openComposerMenu, useComposerItem } from "./helpers/composer";
import { tick } from "svelte";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { validateAutolinkRule } from "../src/lib/autolinks";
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
import WorkbenchSidebar from "../src/lib/components/WorkbenchSidebar.svelte";
import { fileEditor } from "../src/lib/file-editor.svelte";
import { pickMenu } from "./select-menu-helpers";
import { toasts } from "../src/lib/toasts.svelte";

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

/** 打开设置的「仓库」分区并返回设置窗口。只在各自区域里按角色查找，不反复扫描整个工作台。 */
async function openRepositorySettings(): Promise<HTMLElement> {
  await fireEvent.click(within(document.querySelector<HTMLElement>(".titlebar")!).getByRole("button", { name: /设置/ }));
  const nav = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('nav[aria-label="设置分区"]');
    if (!found) throw new Error("设置还没有打开");
    return found;
  });
  await fireEvent.click(within(nav).getByRole("button", { name: "仓库" }));
  return nav.closest<HTMLElement>('[role="dialog"]')!;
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

  it("连续按块放弃只用各自回执恢复，旧组件不复用上次记录", async () => {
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
  });

  it("R2：设置里切换 Diff 算法后持久化、重读 loadDiff、透传 stageHunks，且 DiffView 工具栏不出现独立算法按钮", async () => {
    configureDefaults();
    await openInitialRepo();

    // DiffView 工具栏上不得出现独立的 Diff 算法按钮
    const diffToolbar = document.querySelector(".diff-toolbar");
    expect(diffToolbar).toBeTruthy();
    expect(within(diffToolbar as HTMLElement).queryByRole("button", { name: /Diff 算法|Myers|Histogram/i })).toBeNull();

    // 打开设置并切到「仓库」分区
    const settings = await openRepositorySettings();
    const algorithmRow = settings.querySelector<HTMLElement>("[data-settings-diff-algorithm]")!;
    await pickMenu("Diff 算法", "histogram", algorithmRow);

    await waitFor(() => {
      expect(mocks.setDiffAlgorithm).toHaveBeenCalledWith("histogram");
    });

    // loadDiff 携带 histogram 重读
    await waitFor(() => {
      const histogramCall = mocks.loadDiff.mock.calls.find((call) => call[10] === "histogram");
      expect(histogramCall).toBeTruthy();
    });

    // 失败时回滚设置并提示错误。与上一步共用同一次打开的设置，不重复开关窗口。
    mocks.setDiffAlgorithm.mockRejectedValueOnce({ code: "io_error", message: "写入设置失败" });
    await pickMenu("Diff 算法", "patience", algorithmRow);
    await waitFor(() => {
      expect(toasts.items.some((item) => item.tone === "error" && item.message.includes("写入设置失败"))).toBe(true);
    });
    expect((await within(algorithmRow).findByRole("button", { name: "Diff 算法" })).getAttribute("data-value")).toBe("histogram");

    // 关闭设置并在 DiffView 执行按块暂存，验证 stageHunks 携带回滚后仍生效的 histogram
    await fireEvent.click(within(settings).getByRole("button", { name: "关闭对话框" }));
    const stageHunkBtn = await within(document.querySelector<HTMLElement>("section.diff")!).findByRole("button", { name: "暂存此块" });
    await fireEvent.click(stageHunkBtn);

    await waitFor(() => {
      expect(mocks.stageHunks).toHaveBeenCalled();
      const lastCall = mocks.stageHunks.mock.calls.at(-1);
      expect(lastCall?.[9]).toBe("histogram");
    });
  });

  it("R5：设置保存自动链接规则后在历史视图通过 AutolinkText 渲染，并拦截中键点击与多项式回溯正则", async () => {
    // 校验 T2 review 收紧的多项式回溯防护
    for (const bad of ["a+a+a+b", ".*.*.*X", ".*foo.*bar", "(a+)(a+)", "a+b?a+"]) {
      expect(validateAutolinkRule({ pattern: bad, urlTemplate: "https://example.com/{0}" }).valid, bad).toBe(false);
    }
    expect(validateAutolinkRule({ pattern: "([A-Z]+)-(\\d+)", urlTemplate: "https://example.com/{1}/{2}" }).valid).toBe(true);

    configureDefaults({
      remoteUrls: ["https://github.com/acme/twiglane.git"],
    });
    await openInitialRepo();

    // 打开设置 -> 仓库 -> 点击推荐预设并保存
    await openRepositorySettings();

    const presetBtn = await screen.findByRole("button", { name: "添加推荐规则" });
    await fireEvent.click(presetBtn);

    const saveBtn = await screen.findByRole("button", { name: /保存规则/ });
    await fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(mocks.setRepoAutolinks).toHaveBeenCalledWith(
        repoPath,
        expect.arrayContaining([
          expect.objectContaining({
            pattern: "#",
            urlTemplate: "https://github.com/acme/twiglane/issues/{num}",
            enabled: true,
          }),
        ]),
      );
    });

    await fireEvent.click(screen.getByRole("button", { name: "关闭对话框" }));

    // 切到历史视图，验证 #42 渲染为安全外链，且中键 auxclick 被拦截走 api.openDocumentUrl
    const changesScope = document.querySelector('[data-view-scope="changes"]') as HTMLElement;
    await fireEvent.click(within(changesScope).getByRole("button", { name: /历史/ }));
    const link = await waitFor(() => {
      const el = document.querySelector<HTMLAnchorElement>('a.autolink[data-autolink-url="https://github.com/acme/twiglane/issues/42"]');
      expect(el).toBeTruthy();
      return el!;
    });

    const auxEvent = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    link.dispatchEvent(auxEvent);
    expect(auxEvent.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(mocks.openDocumentUrl).toHaveBeenCalledWith("https://github.com/acme/twiglane/issues/42");
    });
  });

  it("R1：文件列表嵌套目录树下目录级放弃修改走统一确认对话框并排除冲突文件", async () => {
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
  });

  it("R4：储藏计数徽标按真实数量展示、复用给历史面板不重复调 stashState，且支持储藏导出 .patch", async () => {
    configureDefaults();
    await openInitialRepo();

    // count = 2 -> 展示 [data-stash-count="2"]
    const stashBtn = document.querySelector<HTMLButtonElement>("[data-pane-stash]")!;
    expect(stashBtn).toBeTruthy();
    await waitFor(() => {
      const badge = stashBtn.querySelector("[data-stash-count]");
      expect(badge?.textContent?.trim()).toBe("2");
      expect(badge?.getAttribute("data-stash-count")).toBe("2");
    });

    // 切到历史视图应复用外壳 stashRecords，不再调用 api.stashState
    const changesScope = document.querySelector('[data-view-scope="changes"]') as HTMLElement;
    await fireEvent.click(within(changesScope).getByRole("button", { name: /历史/ }));
    await waitFor(() => {
      expect(mocks.historyPage).toHaveBeenCalled();
    });
    expect(mocks.stashState).not.toHaveBeenCalled();

    // 回到改动视图，打开 StashModal，点击导出 .patch -> 打开 PatchModal 且以 kind: "stash" 导出
    const historyScope = document.querySelector('[data-view-scope="history"]') as HTMLElement;
    await fireEvent.click(within(historyScope).getByRole("button", { name: /改动/ }));
    await fireEvent.click(stashBtn);

    const exportBtn = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(`[data-stash-more="${STASH_OID}"]`);
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.click(exportBtn);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "导出为 .patch 补丁…" }));

    const previewBtn = await screen.findByRole("button", { name: /生成补丁预览/ });
    await fireEvent.click(previewBtn);

    await waitFor(() => {
      expect(mocks.exportPatch).toHaveBeenCalledWith(
        repoPath,
        { kind: "stash", oid: STASH_OID },
        null,
        5,
        expect.any(Number),
      );
    });
  });

  it("R4：stashCount 返回 0 或失败时隐藏徽标，绝不显示伪造的 0", async () => {
    // 场景 A：count = 0
    configureDefaults({
      stashCountResult: { generation: 5, count: 0, records: [] },
    });
    await openInitialRepo();
    await waitFor(() => {
      expect(mocks.stashCount).toHaveBeenCalled();
    });
    expect(document.querySelector("[data-pane-stash] [data-stash-count]")).toBeNull();
    cleanup();

    // 场景 B：stashCount 报错
    vi.clearAllMocks();
    configureDefaults({
      stashCountResult: new Error("stash unavailable"),
    });
    await openInitialRepo();
    await waitFor(() => {
      expect(mocks.stashCount).toHaveBeenCalled();
    });
    expect(document.querySelector("[data-pane-stash] [data-stash-count]")).toBeNull();
  });

  it("R6：命令面板执行 history.jumpHead 自动切到历史视图并定位 HEAD；空仓库时禁用", async () => {
    configureDefaults();
    await openInitialRepo();

    // 在改动视图按 Ctrl+K 打开命令面板并执行「定位到 HEAD」
    await fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const search = await screen.findByRole("combobox");
    await fireEvent.input(search, { target: { value: "定位到 HEAD" } });
    const option = await screen.findByRole("option", { name: /^定位到 HEAD/ });
    await fireEvent.click(option);

    await waitFor(() => {
      const historyScope = document.querySelector('[data-view-scope="history"]');
      expect(historyScope?.getAttribute("data-active")).toBe("true");
      expect(mocks.historyPage).toHaveBeenCalled();
    });
    await waitFor(() => {
      const selectedRow = document.querySelector<HTMLElement>('.history-row[aria-selected="true"]');
      expect(selectedRow?.textContent).toContain("fix: resolve login crash (#42)");
    });

    // 手动选中较早提交后，再次执行 history.jumpHead 应重新定位回 HEAD 提交
    const olderRow = [...document.querySelectorAll<HTMLElement>(".history-row")].find((el) =>
      el.textContent?.includes("chore: bootstrap repo"),
    );
    expect(olderRow).toBeTruthy();
    await fireEvent.click(olderRow!);
    await waitFor(() => {
      const selectedRow = document.querySelector<HTMLElement>('.history-row[aria-selected="true"]');
      expect(selectedRow?.textContent).toContain("chore: bootstrap repo");
    });

    await fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const searchAgain = await screen.findByRole("combobox");
    await fireEvent.input(searchAgain, { target: { value: "定位到 HEAD" } });
    await fireEvent.click(await screen.findByRole("option", { name: /^定位到 HEAD/ }));

    await waitFor(() => {
      const selectedRow = document.querySelector<HTMLElement>('.history-row[aria-selected="true"]');
      expect(selectedRow?.textContent).toContain("fix: resolve login crash (#42)");
    });

    // 空仓库（unborn HEAD）时命令应不可用并给出明确原因
    cleanup();
    vi.clearAllMocks();
    configureDefaults({
      snapshot: {
        generation: 1,
        branch: { ...defaultBranch, unborn: true, headOid: null },
        files: [],
      },
    });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    await tick();

    await fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const search2 = await screen.findByRole("combobox");
    await fireEvent.input(search2, { target: { value: "定位到 HEAD" } });
    const disabledOpt = await screen.findByRole("option", { name: /^定位到 HEAD/ });
    expect(disabledOpt.getAttribute("aria-disabled")).toBe("true");
    expect(disabledOpt.getAttribute("title")).toContain("当前仓库还没有提交");
  });

  it("R2/R4/R7：旧版 SSH 远端缺少 diff_options 与 stashCount 时平滑降级且不报错", async () => {
    remoteGates.features.set(remoteRepoPath, new Set());
    remoteGates.capabilities.set(remoteRepoPath, new Set());
    setContextLines(6);
    configureDefaults({
      diffAlgorithm: "histogram",
      recent: [{ name: "app", path: remoteRepoPath, host: "old-box.example", remotePath: "/srv/app" }],
    });

    await openInitialRepo("app");

    // loadDiff 不得下发非默认 context(6) 或 histogram
    const lastLoadCall = mocks.loadDiff.mock.calls.at(-1);
    expect(lastLoadCall).toBeTruthy();
    expect(lastLoadCall?.[8]).toBeUndefined();
    expect(lastLoadCall?.[10]).toBeUndefined();

    // 不调用 stashCount、不渲染徽标、无错误通知
    expect(mocks.stashCount).not.toHaveBeenCalled();
    expect(document.querySelector("[data-pane-stash] [data-stash-count]")).toBeNull();
    expect(toasts.items.some((item) => item.tone === "error")).toBe(false);

    // DiffView 更多差异工具中禁用非默认上下文档位并展示升级提示
    const toolsBtn = screen.getByRole("button", { name: /更多差异工具/ });
    await fireEvent.click(toolsBtn);
    expect(await screen.findByText(/远端组件版本过旧，请升级后使用/)).toBeTruthy();
  });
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

  it("多仓工作台：标题栏切换仓库，侧栏收起后分支、视图和同步仍在同一工具栏", async () => {
    configureDefaults({ experimentalWorkbench: true, recent: [{ name: "twiglane-ux", path: repoPath }] });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    await waitFor(() => expect(document.querySelector("[data-workbench-sidebar]")).toBeTruthy());

    expect(document.querySelector(".titlebar [data-repo-tabbar]")).toBeTruthy();
    const context = document.querySelector<HTMLElement>("[data-workbench-toolbar]")!;
    expect(context.querySelector("[data-branch-switch]")).toBeTruthy();
    expect(within(context).getByRole("button", { name: /^拉取/ })).toBeTruthy();
    expect(within(context).getByRole("button", { name: /^推送/ })).toBeTruthy();
    expect(document.querySelectorAll("[data-branch-switch]")).toHaveLength(1);
    expect(document.querySelectorAll('[data-sync-action="push"]')).toHaveLength(1);

    // 同步菜单随右侧工具栏入口定位，Esc 关闭并归还焦点。
    const more = context.querySelector<HTMLButtonElement>('[data-sync-action="more"]')!;
    await fireEvent.click(more);
    const menu = await screen.findByRole("menu", { name: "更多同步" });
    expect(menu.closest("[data-workbench-toolbar]")).toBe(context);
    await fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu", { name: "更多同步" })).toBeNull());
    expect(document.activeElement).toBe(more);

    const switcher = context.querySelector("[data-branch-switch]");
    const toggle = within(context).getByRole("button", { name: /侧栏/ });
    if (toggle.getAttribute("aria-expanded") === "false") await fireEvent.click(toggle);
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("[data-objects=hidden]")).toBeTruthy();
    expect(document.querySelectorAll("[data-branch-switch]")).toHaveLength(1);
    expect(context.querySelector("[data-branch-switch]")).toBe(switcher);
    expect(context.querySelector('[data-sync-action="more"]')).toBe(more);
    expect(context.querySelector('[data-view="changes"]')?.getAttribute("aria-current")).toBe("page");
    await fireEvent.click(within(context).getByRole("button", { name: "提交历史" }));
    await waitFor(() => expect(document.querySelector('[data-view-scope="history"][data-active="true"]')).toBeTruthy());
    expect(context.querySelector('[data-view="history"]')?.getAttribute("aria-current")).toBe("page");
    await fireEvent.click(context.querySelector<HTMLButtonElement>('[data-view="changes"]')!);
    expect(document.querySelector('[data-view-scope="changes"][data-active="true"]')).toBeTruthy();
    expect(document.querySelector('[data-view-scope="files"]')?.hasAttribute("inert")).toBe(true);
  });

  it("专注阅读临时收起两栏，Esc 先关闭菜单，查找恢复文件列表，切换视图不带走布局", async () => {
    configureDefaults({ experimentalWorkbench: true, recent: [{ name: "twiglane-ux", path: repoPath }] });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    // 入口在更多菜单，状态栏平时不占位。
    const enter = async () => {
      await fireEvent.click(document.querySelector("[data-workbench-toolbar] [data-pane-tools]")!);
      await fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "专注阅读" }));
    };
    await waitFor(() => expect(document.querySelector(".file-row")).toBeTruthy());
    expect(document.querySelector("[data-reading-toggle]")).toBeNull();
    const outer = document.querySelector<HTMLElement>(".workspace")!;
    const before = outer.dataset.objects;
    const pane = outer.querySelector<HTMLElement>(".pane.files")!;
    const toolbar = document.querySelector<HTMLElement>("[data-workbench-toolbar]")!;
    await enter();
    expect(outer.dataset).toMatchObject({ objects: "hidden", sidebar: "hidden", readingFocus: "changes" });
    expect(pane.inert).toBe(true);
    await fireEvent.click(document.querySelector("[data-reading-toggle]")!);
    expect(outer.dataset.readingFocus).toBeUndefined();
    await waitFor(() => expect(document.activeElement).toBe(toolbar.querySelector("[data-pane-tools]")));
    await enter();
    const more = toolbar.querySelector<HTMLButtonElement>('[data-sync-action="more"]')!;
    await fireEvent.click(more);
    await screen.findByRole("menu", { name: "更多同步" });
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(outer.dataset.readingFocus).toBe("changes");
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(outer.dataset.objects).toBe(before);
    expect(outer.dataset.sidebar).toBe("visible");
    expect(pane.inert).toBe(false);
    await fireEvent.keyDown(window, { key: "M", ctrlKey: true, shiftKey: true });
    expect(outer.dataset.readingFocus).toBe("changes");
    await fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    await waitFor(() => expect(document.activeElement?.id).toBe("file-search"));
    expect(outer.dataset.sidebar).toBe("visible");
    expect(outer.dataset.objects).toBe(before);
    await enter();
    await fireEvent.click(toolbar.querySelector('[data-view="files"]')!);
    expect(outer.dataset.readingFocus).toBeUndefined();
    expect(outer.dataset.sidebar).toBe("visible");
    await fireEvent.click(toolbar.querySelector('[data-view="changes"]')!);
    expect(outer.dataset.readingFocus).toBeUndefined();
  });

  it("折叠 Git 对象栏与隐藏内部文件列相互独立，隐藏视图的文件列不穿透", () => {
    const css = readFileSync("src/styles/layout.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.workspace\[data-objects="hidden"\]\s*>\s*\.workbench-sidebar-slot/);
    expect(css).not.toMatch(/data-objects="hidden"[^{}]*\.(?:changes|tags-layout|pane)\b/);
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (/visibility:\s*visible/.test(body)) {
        for (const selector of selectors.split(",")) expect(selector).toContain('.workbench-view[data-active="true"]');
      }
    }
  });

  it("R2：默认保持旧架构；设置开启实验性架构保留提交草稿与终端并即时挂载标签栏/统一侧栏/宽画布历史；切回旧架构拦截后台脏标签草稿", async () => {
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
  });

  it("R3/R4/R5/R8：实验性模式下支持总览页、储藏就地差异预览、侧栏引用联动宽画布历史、分支拖拽合并预览与脏标签关闭拦截", async () => {
    configureDefaults({
      experimentalWorkbench: true,
      snapshot: {
        generation: 5,
        branch: defaultBranch,
        files: [makeChange("src/lib/alpha.ts", "none", "modified"), makeChange("README.md", "modified", "none")],
      },
      recent: [
        { name: "twiglane-ux", path: repoPath },
        { name: "second-repo", path: repoBPath },
      ],
    });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    await waitFor(() => expect(document.querySelector("[data-workbench-sidebar]")).toBeTruthy());

    // 1. 点击「总览」在主区渲染 ProjectOverview(layout="workbench")，切回标签立即恢复且不重开仓库
    const openCallsBeforeOverview = mocks.openRepository.mock.calls.length;
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-repo-tab-overview]")!);
    await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeTruthy());
    expect(document.querySelector("[data-workbench-sidebar]")).toBeNull();
    await fireEvent.click(document.querySelector<HTMLButtonElement>(`[data-repo-tab="${repoPath}"] .repo-tab-main`)!);
    await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeNull());
    expect(mocks.openRepository.mock.calls.length).toBe(openCallsBeforeOverview);

    // 2. 点击侧栏储藏条在主区挂载 StashInlineView 就地预览差异
    const stashBtn = await waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>("[data-workbench-sidebar] button")].find((el) =>
        el.textContent?.includes("WIP on main: quick save"),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    await fireEvent.click(stashBtn);
    await waitFor(() => expect(document.querySelector("[data-workbench-stash-inline]")).toBeTruthy());
    expect(mocks.stashDetail).toHaveBeenCalledWith(repoPath, STASH_OID, 5, expect.any(Number));

    // 3. 展开斜杠分组 feature/ 并点击侧栏分支，在历史视图宽画布中聚焦筛选
    const featureGroupBtn = await waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>("[data-workbench-sidebar] button")].find((el) =>
        el.textContent?.includes("feature"),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    await fireEvent.click(featureGroupBtn);
    const featureBranchBtn = await waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>("[data-workbench-sidebar] button")].find((el) =>
        el.textContent?.includes("feature/ui") || el.title?.includes("feature/ui"),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    await fireEvent.click(featureBranchBtn);
    await waitFor(() => {
      expect(document.querySelector("[data-workbench-stash-inline]")).toBeNull();
      expect(document.querySelector('[data-view-scope="history"][data-active="true"]')).toBeTruthy();
      expect(document.querySelector('[data-wide-canvas="true"]')).toBeTruthy();
    });

    // 4. 侧栏拖拽 feature/ui 到当前分支 main：弹出合并/变基预览菜单而非静默写入
    const featureRow = document.querySelector<HTMLElement>("[data-branch-row='feature/ui']")!;
    const mainRow = document.querySelector<HTMLElement>("[data-branch-drop-target='current']")!;
    expect(featureRow).toBeTruthy();
    expect(mainRow).toBeTruthy();
    const dt = {
      effectAllowed: "none",
      dropEffect: "none",
      data: new Map<string, string>(),
      setData(type: string, value: string) {
        this.data.set(type, value);
      },
      getData(type: string) {
        return this.data.get(type) ?? "";
      },
    };
    await fireEvent.dragStart(featureRow, { dataTransfer: dt });
    await fireEvent.dragOver(mainRow, { dataTransfer: dt });
    await fireEvent.drop(mainRow, { dataTransfer: dt });
    const dropMenu = await screen.findByRole("menu");
    expect(mocks.startMerge).not.toHaveBeenCalled();
    await fireEvent.click(within(dropMenu).getByRole("menuitem", { name: /合并 feature\/ui 到 main/ }));
    await waitFor(() => expect(document.querySelector('[data-task-modal="merge"]')).toBeTruthy());
    await fireEvent.click(screen.getByRole("button", { name: "关闭对话框" }));
    await waitFor(() => expect(document.querySelector('[data-task-modal="merge"]')).toBeNull());

    // 5. 关闭含未保存草稿的标签被拦截，取消后标签保持打开
    await fileEditor.open(repoPath, "src/lib/alpha.ts", { generation: 5, nextId: () => 105 });
    fileEditor.input(repoPath, "src/lib/alpha.ts", "const a = 42;\n");
    await fireEvent.click(document.querySelector<HTMLButtonElement>(`[data-repo-tab="${repoPath}"] .repo-tab-close`)!);
    const closeLeave = await screen.findByRole("dialog", { name: "有未保存的编辑" });
    await fireEvent.click(within(closeLeave).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "有未保存的编辑" })).toBeNull());
    expect(document.querySelector(`[data-repo-tab="${repoPath}"]`)).toBeTruthy();
  });

  describe("R11：筛选藏起已暂存文件时，提交按钮旁说明仍会提交", () => {
    const hint = () => document.querySelector<HTMLElement>("[data-commit-hidden-staged]")?.textContent?.trim() ?? null;
    const search = (value: string) => fireEvent.input(screen.getByLabelText("搜索改动文件"), { target: { value } });
    const files = [
      makeChange("src/app.ts", "none", "modified"),
      makeChange("docs/a.md", "modified", "none"),
      makeChange("docs/b.md", "added", "none"),
    ];

    for (const mode of ["flat", "tree"] as const) {
      it(`${mode === "flat" ? "平铺" : "目录"}视图：部分、全部、无匹配与状态筛选都按隐藏的文件计数`, async () => {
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
      });
    }
  });

  it("R6：CommitDraft 头部「修订」入口接入 RecoveryActions 修订安全预检，且无冲突/有 HEAD 时可触发预览、冲突时禁用", async () => {
    // 1. 正常状态（无冲突、有 HEAD）点击「修订」触发 api.amendCommit 安全预检（confirm=false）
    configureDefaults({
      snapshot: {
        generation: 5,
        branch: defaultBranch,
        files: [makeChange("README.md", "modified", "none")],
      },
    });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());

    await useComposerItem("data-commit-amend");

    await waitFor(() =>
      expect(mocks.amendCommit).toHaveBeenCalledWith(repoPath, HEAD_OID, null, false, null, false, 5, expect.any(Number)),
    );
    expect(await screen.findByLabelText("修订后的提交说明")).toBeTruthy();
    expect(document.body.textContent).toContain("将改写上一次提交");

    // 2. 存在未解决冲突时，提交区「修订」入口禁用并说明原因
    cleanup();
    vi.clearAllMocks();
    configureDefaults({ snapshot: defaultSnapshot });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    await waitFor(() => expect(document.querySelector(".file-list")).toBeTruthy());

    await openComposerMenu();
    const blockedAmendBtn = document.querySelector<HTMLButtonElement>("[data-commit-amend]")!;
    expect(blockedAmendBtn.disabled).toBe(true);
    expect(blockedAmendBtn.title).toContain("合并或冲突处理进行中");
  });

  it("T7-A2 P1：侧栏删除储藏持写锁、支持 stale 重试、合并最新 snapshot/generation，且侧栏局部刷新失败保留已加载分组", async () => {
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

  it.each(["关闭本仓", "关闭其他"] as const)("%s 先打开接替仓库，失败不修改标签、活动项和恢复栈", async (operation) => {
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
  });

  it("关闭最后一个本机仓库不会连接相邻的 SSH 标签，退出后总览不显示已关闭仓库的快捷入口", async () => {
    await openWithTabs([repoPath, remoteRepoPath]);
    await fireEvent.click(document.querySelector(`[data-repo-tab="${repoPath}"] .repo-tab-close`)!);
    await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeTruthy());
    expect(mocks.openRepository).toHaveBeenCalledTimes(1);
    expect(mocks.closeRepository).toHaveBeenCalledOnce();
    expect(document.querySelector("[data-overview-return]")).toBeNull();
    expect(document.querySelector("[data-repo-tab]")?.getAttribute("data-repo-tab")).toBe(remoteRepoPath);
    expect(document.querySelector("[data-repo-tab][data-active]")).toBeNull();
  });

  it("总览里关闭标签保留总览，最后一个仓库关闭失败时不清空工作区", async () => {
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
  });

  it("底栏不重复当前文件，在总览时可以直接回到上次的仓库且不重新打开", async () => {
    configureDefaults({
      experimentalWorkbench: true,
      snapshot: {
        generation: 5, branch: defaultBranch, files: [makeChange("src/main.ts", "modified", "none")],
      },
    });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    await waitFor(() => expect(document.querySelector("[data-terminal-toggle]")).toBeTruthy());
    expect(document.querySelector(".statusbar")?.textContent).not.toContain("src/main.ts");
    await fireEvent.click(document.querySelector("[data-repo-tab-overview]")!);
    await waitFor(() => expect(document.querySelector("[data-overview-return]")).toBeTruthy());
    expect(document.querySelector(".sb-health, [data-terminal-toggle]")).toBeNull();
    await fireEvent.click(document.querySelector("[data-overview-return]")!);
    await waitFor(() => expect(document.querySelector("[data-terminal-toggle]")).toBeTruthy());
    expect(mocks.openRepository).toHaveBeenCalledTimes(1);
  });

  it("T7-A2 P2：selectRepoTab 打开目标仓库失败时不提前抢占活动标签，总览态与活动标签保持与 opened 同步", async () => {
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
  });

  it("T7-A2 P2：工作台总览补齐已绑定 SSH 主机并隔离未绑定独立 SSH 路径，绝不将 ssh:// 混入本机 worktreeOverview", async () => {
    const boundSshPath = "ssh://host-bound/srv/bound-app";
    const unboundSshPath = "ssh://host-unbound/srv/standalone-app";
    configureDefaults({
      experimentalWorkbench: true,
      snapshot: {
        generation: 5,
        branch: defaultBranch,
        files: [makeChange("README.md", "modified", "none")],
      },
      remoteProjectHosts: [{ workspaceHostId: "ws-bound-1", targetId: "host-bound", host: "bound.example" }],
      recent: [
        { name: "twiglane-ux", path: repoPath },
        { name: "bound-app", path: boundSshPath, host: "bound.example", remotePath: "/srv/bound-app" },
        { name: "standalone-app", path: unboundSshPath, host: "solo.example", remotePath: "/srv/standalone-app" },
      ],
    });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));
    await waitFor(() => expect(document.querySelector("[data-repo-tab-overview]")).toBeTruthy());

    mocks.worktreeOverview.mockClear();
    mocks.worktreeOverview.mockResolvedValue({
      items: [
        {
          path: repoPath,
          mainPath: repoPath,
          linked: false,
          branch: "main",
          detached: false,
          unborn: false,
          dirty: true,
          conflicted: false,
          ahead: 0,
          behind: 0,
          missing: false,
          status: "ready",
          note: "",
        },
      ],
    });

    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-repo-tab-overview]")!);
    const overviewEl = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-workbench-overview]");
      expect(el).toBeTruthy();
      return el!;
    });

    await waitFor(() => expect(mocks.worktreeOverview).toHaveBeenCalled());
    for (const call of mocks.worktreeOverview.mock.calls) {
      const paths = call[0] as string[];
      expect(paths).not.toContain(boundSshPath);
      expect(paths).not.toContain(unboundSshPath);
    }

    // 已绑定 SSH 显示「SSH 尚未核对」（按需连接），未绑定独立 SSH 显示「位置未关联」
    await waitFor(() => {
      expect(overviewEl.textContent).toContain("bound-app");
      expect(overviewEl.textContent).toContain("SSH 尚未核对");
      expect(overviewEl.textContent).toContain("standalone-app");
      expect(overviewEl.textContent).toContain("位置未关联");
    });
  });

  it("项目管理总览打开失败或取消后恢复查询、焦点和选择，成功后再关闭", async () => {
    configureDefaults({ experimentalWorkbench: true });
    mocks.workspaceList.mockResolvedValue({ hostId: "local-host", projects: [{
      manifest: { schemaVersion: 1, workspaceId: "test-workspace", revision: 1, name: "测试项目",
        repositories: [{ id: "second", name: "second-repo", locations: [{ hostId: "local-host", path: repoBPath }] }] },
      favorites: [], bindings: {}, sourcePath: null, digest: null, error: null,
    }] });
    mocks.worktreeOverview.mockImplementation(async (paths: string[]) => ({
      items: paths.map((path) => ({ path, branch: "main", status: "ready", missing: false,
        dirty: false, conflicted: 0, upstream: "origin/main", ahead: 0, behind: 0 })),
    }));
    render(App);
    await waitFor(() => expect(document.querySelector("[data-repo-tab-overview]")).toBeTruthy());
    await fireEvent.click(document.querySelector("[data-repo-tab-overview]")!);
    await fireEvent.click(await screen.findByRole("button", { name: "管理项目" }));
    await fireEvent.click(await screen.findByRole("button", { name: "总览与同步" }));
    const modal = () => within(screen.getByRole("dialog", { name: /总览与同步/ }));
    const search = () => modal().getByLabelText("搜索仓库或分支");
    const box = () => modal().getByLabelText(/选择 second-repo/);
    await waitFor(() => expect(box()).toHaveProperty("disabled", false));
    await fireEvent.input(search(), { target: { value: "second" } });
    await fireEvent.click(box());
    for (const code of ["not_found", "cancelled"]) {
      mocks.openRepository.mockRejectedValueOnce({ code, message: "打开未完成" });
      const field = search();
      await fireEvent.keyDown(field, { key: "Enter" });
      await waitFor(() => expect(search()).not.toBe(field));
      expect(search()).toHaveProperty("value", "second");
      expect(box()).toHaveProperty("checked", true);
      await waitFor(() => expect(document.activeElement).toBe(modal().getByRole("button", { name: /查看 second-repo/ })));
    }
    await fireEvent.keyDown(search(), { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /总览与同步/ })).toBeNull());
    await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeNull());
  });

  it("项目总览转入 SSH 组件安装流程后取消，仍回到原来的筛选和本机选择", async () => {
    configureDefaults({ experimentalWorkbench: true, remoteProjectHosts: [
      { workspaceHostId: "ws-bound-1", targetId: "host-bound", host: "bound.example" },
    ] });
    mocks.workspaceList.mockResolvedValue({ hostId: "local-host", projects: [{
      manifest: { schemaVersion: 1, workspaceId: "ws", revision: 1, name: "远程项目", repositories: [
        { id: "local", name: "local-app", locations: [{ hostId: "local-host", path: repoBPath }] },
        { id: "remote", name: "bound-app", locations: [{ hostId: "ws-bound-1", path: "/srv/bound-app" }] },
      ] }, favorites: [], bindings: {}, sourcePath: null, digest: null, error: null,
    }] });
    mocks.worktreeOverview.mockResolvedValue({ items: [{ path: repoBPath, branch: "main", status: "ready", dirty: false }] });
    mocks.openRemoteProjectRepository.mockRejectedValueOnce({ code: "remote_install_required", message: "需要安装组件" });
    render(App);
    await waitFor(() => expect(document.querySelector("[data-repo-tab-overview]")).toBeTruthy());
    await fireEvent.click(document.querySelector("[data-repo-tab-overview]")!);
    const nav = document.querySelector<HTMLElement>("[data-overview-navigation]")!;
    await fireEvent.click(within(nav).getByRole("button", { name: "管理项目" }));
    await fireEvent.click(await screen.findByRole("button", { name: "总览与同步" }));
    const modal = () => within(screen.getByRole("dialog", { name: /总览与同步/ }));
    const local = () => modal().getByLabelText(/选择 local-app/);
    await waitFor(() => expect(local()).toHaveProperty("disabled", false));
    await fireEvent.click(local());
    const search = modal().getByLabelText("搜索仓库或分支");
    await fireEvent.input(search, { target: { value: "bound-app" } });
    await fireEvent.keyDown(search, { key: "Enter" });
    const remote = await screen.findByRole("dialog", { name: "打开远端仓库" });
    expect(mocks.openRemoteProjectRepository).toHaveBeenCalledWith("ssh://host-bound/srv/bound-app", "ws-bound-1", expect.any(Object));
    expect(screen.queryByRole("dialog", { name: /总览与同步/ })).toBeNull();
    await fireEvent.click(within(remote).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(modal().getByLabelText("搜索仓库或分支")).toHaveProperty("value", "bound-app"));
    expect(modal().getByText(/已选 1 个位置 · 1 个在筛选外/)).toBeTruthy();
    expect(mocks.openRemoteRepository).not.toHaveBeenCalled();
  });

  it("多仓总览确认后锁定切换并连续处理两仓，返回时保留搜索，打开失败不离开", async () => {
    configureDefaults({ experimentalWorkbench: true, recent: [
      { name: "twiglane-ux", path: repoPath },
      { name: "second-repo", path: repoBPath },
    ] });
    mocks.worktreeOverview.mockImplementation(async (paths: string[]) => ({
      items: paths.map((path) => ({ path, branch: "main", status: "ready", missing: false,
        dirty: false, conflicted: 0, upstream: "origin/main", ahead: 0, behind: 0 })),
    }));
    let finish!: () => void;
    const first = new Promise<void>((resolve) => finish = resolve);
    const applied: string[] = [];
    mocks.projectBatchSession.mockImplementation(async (path: string) => ({
      preview: async () => ({ commonId: path, token: "preview", generation: 1 }),
      apply: async () => {
        applied.push(path);
        if (applied.length === 1) await first;
      },
      close: async () => {},
    }));
    render(App);
    const overview = () => document.querySelector<HTMLButtonElement>("[data-repo-tab-overview]")!;
    await waitFor(() => expect(overview()).toBeTruthy());
    await fireEvent.click(overview());
    const all = await screen.findByLabelText(/全选筛选内的 2 个可用位置/);
    await waitFor(() => expect(all).toHaveProperty("disabled", false));
    await fireEvent.click(all);
    await fireEvent.click(screen.getByRole("button", { name: "预览批量获取" }));
    await fireEvent.click(await screen.findByRole("button", { name: "确认获取 2 项" }));
    await waitFor(() => expect(applied).toHaveLength(1));
    const nav = document.querySelector<HTMLElement>("[data-overview-navigation]")!;
    expect(within(nav).getByRole("button", { name: /已打开/ })).toHaveProperty("disabled", true);
    finish();
    await screen.findByText(/成功 2 · 失败 0/);
    expect(applied).toEqual([repoPath, repoBPath]);
    await fireEvent.click(screen.getByRole("button", { name: "返回总览" }));
    const search = screen.getByLabelText("搜索仓库或分支");
    await fireEvent.input(search, { target: { value: "second-repo" } });
    mocks.openRepository.mockRejectedValueOnce({ code: "not_found", message: "目录不存在" });
    await fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(toasts.items.some((item) => item.tone === "error")).toBe(true));
    expect(document.querySelector("[data-workbench-overview]")).toBeTruthy();
    await fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeNull());
    await fireEvent.click(overview());
    expect(await screen.findByLabelText("搜索仓库或分支")).toHaveProperty("value", "second-repo");
  });

  it("T7-A2 P3：侧栏储藏右键「从储藏新建分支…」在同条储藏已预览时也能立即弹出建分支弹窗，普通点击不误弹", async () => {
    configureDefaults({
      experimentalWorkbench: true,
      snapshot: {
        generation: 5,
        branch: defaultBranch,
        files: [makeChange("README.md", "modified", "none")],
      },
      recent: [{ name: "twiglane-ux", path: repoPath }],
    });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));

    // 先点击储藏，让 StashInlineView 已挂载并预览同一条储藏
    const stashBtn = await waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>("[data-workbench-sidebar] button")].find((el) =>
        el.textContent?.includes("WIP on main: quick save"),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    await fireEvent.click(stashBtn);
    await waitFor(() => expect(document.querySelector("[data-workbench-stash-inline]")).toBeTruthy());
    expect(screen.queryByRole("dialog", { name: "从储藏新建分支" })).toBeNull();

    // 对同一条已预览的储藏右键 -> 「从储藏新建分支…」：立即弹出建分支弹窗
    await fireEvent.contextMenu(stashBtn);
    const menu = await screen.findByRole("menu");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /从储藏新建分支/ }));
    const branchDialog = await screen.findByRole("dialog", { name: "从储藏新建分支" });
    expect(branchDialog).toBeTruthy();

    // 关闭弹窗并普通点击另一条储藏：不应误触发建分支弹窗
    await fireEvent.click(within(branchDialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "从储藏新建分支" })).toBeNull());
    const secondStashBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-workbench-sidebar] button")].find(
      (el) => el.textContent?.includes("WIP on main: earlier work"),
    )!;
    await fireEvent.click(secondStashBtn);
    await tick();
    expect(screen.queryByRole("dialog", { name: "从储藏新建分支" })).toBeNull();

    // T7-A3：触发右键「从储藏新建分支…」后切换至历史视图（卸载 StashInlineView），再重新打开同条储藏不得残留误弹建分支弹窗
    await fireEvent.contextMenu(stashBtn);
    const menu2 = await screen.findByRole("menu");
    await fireEvent.click(within(menu2).getByRole("menuitem", { name: /从储藏新建分支/ }));
    const branchDialog2 = await screen.findByRole("dialog", { name: "从储藏新建分支" });
    await fireEvent.click(within(branchDialog2).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "从储藏新建分支" })).toBeNull());

    const historyNavBtn = document.querySelector<HTMLButtonElement>('[data-workbench-toolbar] [data-view="history"]');
    expect(historyNavBtn).toBeTruthy();
    await fireEvent.click(historyNavBtn!);
    await waitFor(() => expect(document.querySelector("[data-workbench-stash-inline]")).toBeNull());

    await fireEvent.click(stashBtn);
    await waitFor(() => expect(document.querySelector("[data-workbench-stash-inline]")).toBeTruthy());
    await tick();
    expect(screen.queryByRole("dialog", { name: "从储藏新建分支" })).toBeNull();
  });

  it("T7-A2 P2/P3：WorkbenchSidebar 展开/收起某分组不重置其他虚拟列表滚动；mock-api staged=true 图片 filePreview 区分新旧版本", async () => {
    const manyLocal = Array.from({ length: 90 }, (_, index) => ({
      name: index === 0 ? "main" : `branch-${String(index).padStart(3, "0")}`,
      fullName: index === 0 ? "refs/heads/main" : `refs/heads/branch-${String(index).padStart(3, "0")}`,
      remote: false,
      current: index === 0,
      oid: HEAD_OID,
      targetOid: HEAD_OID,
      upstream: null,
      ahead: 0,
      behind: 0,
      gone: false,
      worktree: null,
      lastCommitAt: 1_700_000_000 + index,
      lastCommitSummary: `commit ${index}`,
    }));
    const manyRemote = Array.from({ length: 5 }, (_, index) => ({
      name: `origin/r-${index}`,
      fullName: `refs/remotes/origin/r-${index}`,
      remote: true,
      current: false,
      oid: HEAD_OID,
      targetOid: HEAD_OID,
      upstream: null,
      ahead: 0,
      behind: 0,
      gone: false,
      worktree: null,
      lastCommitAt: 1_700_000_000 + index,
      lastCommitSummary: `remote ${index}`,
    }));

    const { container } = render(WorkbenchSidebar, {
      props: {
        currentRepoPath: repoPath,
        branchGroups: false,
        currentBranch: "main",
        defaultBranch: "main",
        mergeBases: ["main"],
        branches: [...manyLocal, ...manyRemote],
        stashes: [],
        tags: [],
        worktrees: [],
        submodules: [],
      },
    });

    const localList = container.querySelector<HTMLElement>('[data-sidebar-section="local"] [data-virtualized="true"]')!;
    expect(localList).toBeTruthy();
    localList.scrollTop = 280;
    await fireEvent.scroll(localList);
    expect(localList.scrollTop).toBe(280);

    // 切换远程分支分组的展开/收起，不应重置本地分支虚拟列表的 scrollTop
    const remoteToggle = container.querySelector<HTMLButtonElement>('[data-sidebar-section="remote"] .wb-section-toggle')!;
    await fireEvent.click(remoteToggle);
    await tick();
    expect(localList.scrollTop).toBe(280);
    await fireEvent.click(remoteToggle);
    await tick();
    expect(localList.scrollTop).toBe(280);

    // 验证 scripts/ui-preview/mock-api.ts 的 staged=true 图片预览返回不同的新旧版本图像与体积
    const mockApiPath = "../scripts/ui-preview/mock-api";
    const mockPreview = (await import(/* @vite-ignore */ mockApiPath)) as {
      api: {
        loadDiff: (repo: string, path: string, staged: boolean, gen: number) => Promise<DiffResponse>;
        filePreview: (
          repo: string,
          source: { revision?: string; path?: string } | null | undefined,
          gen: number,
        ) => Promise<{ size: number; dataUrl: string }>;
      };
    };
    const stagedDiff = await mockPreview.api.loadDiff(
      "C:/Users/dev/project/twiglane",
      "assets/logo.png",
      true,
      1,
    );
    expect(stagedDiff.preview?.old?.revision).toBe("HEAD");
    expect(stagedDiff.preview?.new?.revision).toBe("index:new");
    const oldPreview = await mockPreview.api.filePreview(
      "C:/Users/dev/project/twiglane",
      stagedDiff.preview?.old,
      1,
    );
    const newPreview = await mockPreview.api.filePreview(
      "C:/Users/dev/project/twiglane",
      stagedDiff.preview?.new,
      1,
    );
    expect(oldPreview.size).not.toBe(newPreview.size);
    expect(oldPreview.dataUrl).not.toBe(newPreview.dataUrl);
  });

  it("T7-A4 P2：FileList @container 窄栏隐藏规则位于基础规则之后且不挤压全选按钮；实验性顶栏储藏计数按钮具备横向胶囊样式", () => {
    const fileListSrc = readFileSync(
      path.resolve(__dirname, "../src/lib/components/FileList.svelte"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const styleMatch = fileListSrc.match(/<style>([\s\S]*?)<\/style>/);
    expect(styleMatch).toBeTruthy();
    const fileListCss = styleMatch![1].replace(/\/\*[\s\S]*?\*\//g, "");

    expect(fileListCss, "Space 常驻提示已移除").not.toContain("file-stage-keys");

    const toggleBlock = /\.file-stage-toggle\s*\{([^}]*)\}/.exec(fileListCss)?.[1] ?? "";
    expect(toggleBlock).toMatch(/\bflex:\s*none\b/);

    const componentsCss = readFileSync(
      path.resolve(__dirname, "../src/styles/components.css"),
      "utf8",
    )
      .replace(/\r\n/g, "\n")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const stashRule = /\.pane-head\s*>\s*\.pane-stash-btn\.has-stash\s*,\s*\.workbench-pane-bar\s*>\s*\.pane-stash-btn\.has-stash\s*\{([^}]*)\}/.exec(
      componentsCss,
    );
    expect(stashRule).toBeTruthy();
    expect(stashRule![1]).toMatch(/display:\s*inline-flex\b/);
    expect(stashRule![1]).toMatch(/width:\s*auto\b/);

    const layoutCss = readFileSync(
      path.resolve(__dirname, "../src/styles/layout.css"),
      "utf8",
    )
      .replace(/\r\n/g, "\n")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(layoutCss).toMatch(
      /\.pane-head\s*>\s*\.pane-stash-btn\.has-stash\s*,\s*\.workbench-pane-bar\s*>\s*\.pane-stash-btn\.has-stash\s*\{[^}]*padding:\s*0\s+var\(--space-4\)/,
    );
  });

  it("T7-A4 P3：实验性侧栏右键储藏建分支取消后切入总览再切回同一仓库标签不误弹建分支弹窗，且改动顶栏储藏按钮正确带 has-stash 与计数徽标", async () => {
    configureDefaults({
      experimentalWorkbench: true,
      snapshot: {
        generation: 5,
        branch: defaultBranch,
        files: [makeChange("README.md", "modified", "none")],
      },
      recent: [{ name: "twiglane-ux", path: repoPath }],
    });
    render(App);
    await fireEvent.click(await screen.findByRole("button", { name: /twiglane-ux/ }));

    // 实验性改动顶栏中的储藏按钮在 visibleStashCount > 0 时带 has-stash 与计数徽标
    await waitFor(() => {
      const barStashBtn = document.querySelector<HTMLButtonElement>(
        ".workbench-pane-bar > .pane-stash-btn.has-stash",
      );
      expect(barStashBtn).toBeTruthy();
      expect(barStashBtn?.querySelector(".stash-count-badge")?.textContent?.trim()).toBe(
        String(sampleStashRecords.length),
      );
    });

    const stashBtn = await waitFor(() => {
      const btn = [...document.querySelectorAll<HTMLButtonElement>("[data-workbench-sidebar] button")].find((el) =>
        el.textContent?.includes("WIP on main: quick save"),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });

    // 右键储藏 -> 「从储藏新建分支…」 -> 取消弹窗
    await fireEvent.contextMenu(stashBtn);
    const menu = await screen.findByRole("menu");
    await fireEvent.click(within(menu).getByRole("menuitem", { name: /从储藏新建分支/ }));
    const branchDialog = await screen.findByRole("dialog", { name: "从储藏新建分支" });
    await fireEvent.click(within(branchDialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "从储藏新建分支" })).toBeNull());

    // 点击标签栏「总览」卸载 StashInlineView，再切回同一仓库标签
    await fireEvent.click(document.querySelector<HTMLButtonElement>("[data-repo-tab-overview]")!);
    await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeTruthy());
    expect(document.querySelector("[data-workbench-stash-inline]")).toBeNull();

    await fireEvent.click(
      document.querySelector<HTMLButtonElement>(`[data-repo-tab="${repoPath}"] .repo-tab-main`)!,
    );
    await waitFor(() => expect(document.querySelector("[data-workbench-overview]")).toBeNull());
    await waitFor(() => expect(document.querySelector("[data-workbench-stash-inline]")).toBeTruthy());
    await tick();

    // 重新挂载的 StashInlineView 不得因残留 branchPromptSerial 再次误弹「从储藏新建分支」
    expect(screen.queryByRole("dialog", { name: "从储藏新建分支" })).toBeNull();
  });
});
