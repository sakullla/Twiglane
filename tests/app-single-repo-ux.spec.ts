import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { pickMenu } from "./select-menu-helpers";
import { toasts } from "../src/lib/toasts.svelte";

function configureDefaults(options?: {
  recent?: Array<{ name: string; path: string; host?: string; remotePath?: string }>;
  diffAlgorithm?: "myers" | "histogram" | "patience" | "minimal";
  autolinks?: Record<string, AutolinkRule[]>;
  snapshot?: StatusSnapshot;
  stashCountResult?: { generation: number; count: number; records: StashRecord[] } | Error;
  remoteUrls?: string[];
}) {
  const activeSnapshot = options?.snapshot ?? defaultSnapshot;
  const recent = options?.recent ?? [{ name: "twiglane-ux", path: repoPath }];

  mocks.getSettings.mockResolvedValue({
    theme: "dark",
    panelWidths: { sidebar: 256, files: 360 },
    git: { available: true, version: "2.45.0", executable: "git", message: "", belowBaseline: false },
    recent,
    remoteProjectHosts: [],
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
  mocks.setRepoAutolinks.mockImplementation(async (_repo: string, rules: AutolinkRule[]) => rules);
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
    branches: [
      {
        name: "main",
        fullName: "refs/heads/main",
        remote: false,
        current: true,
        oid: HEAD_OID,
        upstream: "origin/main",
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
  const repoBtn = await screen.findByRole("button", { name: new RegExp(name) });
  await fireEvent.click(repoBtn);
  await waitFor(() => {
    expect(mocks.loadDiff).toHaveBeenCalled();
  });
  await tick();
}

describe("单仓库高频体验增强与短板补齐 — App 外壳集成（T7）", () => {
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
    await fireEvent.click(screen.getByRole("button", { name: /设置/ }));
    const navRepo = await screen.findByRole("button", { name: "仓库" });
    await fireEvent.click(navRepo);

    await pickMenu("Diff 算法", "histogram");

    await waitFor(() => {
      expect(mocks.setDiffAlgorithm).toHaveBeenCalledWith("histogram");
    });

    // loadDiff 携带 histogram 重读
    await waitFor(() => {
      const histogramCall = mocks.loadDiff.mock.calls.find((call) => call[10] === "histogram");
      expect(histogramCall).toBeTruthy();
    });

    // 关闭设置并在 DiffView 执行按块暂存，验证 stageHunks 同样携带 histogram
    await fireEvent.click(screen.getByRole("button", { name: "关闭对话框" }));
    const stageHunkBtn = await screen.findByRole("button", { name: "暂存此块" });
    await fireEvent.click(stageHunkBtn);

    await waitFor(() => {
      expect(mocks.stageHunks).toHaveBeenCalled();
      const lastCall = mocks.stageHunks.mock.calls.at(-1);
      expect(lastCall?.[9]).toBe("histogram");
    });

    // 失败时回滚设置并提示错误
    mocks.setDiffAlgorithm.mockRejectedValueOnce({ code: "io_error", message: "写入设置失败" });
    await fireEvent.click(screen.getByRole("button", { name: /设置/ }));
    await fireEvent.click(await screen.findByRole("button", { name: "仓库" }));
    await pickMenu("Diff 算法", "patience");

    await waitFor(() => {
      expect(toasts.items.some((item) => item.tone === "error" && item.message.includes("写入设置失败"))).toBe(true);
    });
    expect((await screen.findByRole("button", { name: "Diff 算法" })).getAttribute("data-value")).toBe("histogram");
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
    await fireEvent.click(screen.getByRole("button", { name: /设置/ }));
    await fireEvent.click(await screen.findByRole("button", { name: "仓库" }));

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
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByText(/src\/lib\/alpha\.ts/)).toBeTruthy();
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
      const el = document.querySelector<HTMLButtonElement>(`[data-stash-export-patch="${STASH_OID}"]`);
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.click(exportBtn);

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
